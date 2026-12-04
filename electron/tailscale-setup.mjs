// Guided, user-initiated Tailscale installation and setup helper for the desktop main process.
// Never installs, opens, or signs in Tailscale automatically — every mutating action runs only from an explicit click.
// Never logs raw Tailscale stdout/stderr or auth URLs.
import { execFile, spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkTailscale, TAILSCALE_CLI_PATHS, tailscaleEnvironment } from "./tailscale-check.mjs";

export const TAILSCALE_DOWNLOAD_URLS = Object.freeze({
  darwin: "https://tailscale.com/download/mac",
  win32: "https://tailscale.com/download/windows",
  linux: "https://tailscale.com/download/linux",
  default: "https://tailscale.com/download",
});

export const TAILSCALE_ADMIN_URLS = Object.freeze({
  machines: "https://login.tailscale.com/admin/machines",
  dns: "https://login.tailscale.com/admin/dns",
});

export const TAILSCALE_LINUX_INSTALL_COMMAND = "curl -fsSL https://tailscale.com/install.sh | sh";
export const TAILSCALE_LINUX_OPERATOR_COMMAND = "sudo tailscale set --operator=$USER";

const BREW_PATHS = Object.freeze(["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
const MAC_APPS = (home) => ["/Applications/Tailscale.app", path.join(home, "Applications", "Tailscale.app")];
const WIN_GUI_PATHS = Object.freeze([
  "C:\\Program Files\\Tailscale\\tailscale-ipn.exe",
  "C:\\Program Files (x86)\\Tailscale\\tailscale-ipn.exe",
]);
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_URL_TIMEOUT_MS = 15_000;
const AUTH_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+/;

function findOnPath(name, env, exists) {
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function findHomebrew({ exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "darwin") return null;
  for (const candidate of BREW_PATHS) {
    if (exists(candidate)) return candidate;
  }
  return findOnPath("brew", env, exists);
}

export function findWinget({ exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return null;
  const localAppData = env.LOCALAPPDATA ?? "";
  if (localAppData) {
    const candidate = path.win32.join(localAppData, "Microsoft", "WindowsApps", "winget.exe");
    if (exists(candidate)) return candidate;
  }
  return findOnPath("winget.exe", env, exists);
}

export function findTailscaleApp({ exists = fs.existsSync, home = os.homedir(), platform = process.platform } = {}) {
  if (platform === "darwin") {
    for (const candidate of MAC_APPS(home)) {
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  if (platform === "win32") {
    for (const candidate of WIN_GUI_PATHS) {
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

export function findTailscaleCli({ exists = fs.existsSync, env = process.env, platform = process.platform, candidates = TAILSCALE_CLI_PATHS } = {}) {
  const name = platform === "win32" ? "tailscale.exe" : "tailscale";
  for (const candidate of candidates) {
    if (candidate === "tailscale") {
      const hit = findOnPath(name, env, exists);
      if (hit) return hit;
    } else if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function tailscaleDownloadUrl(platform = process.platform) {
  return TAILSCALE_DOWNLOAD_URLS[platform] ?? TAILSCALE_DOWNLOAD_URLS.default;
}

/** Extracts a verified official Tailscale browser login URL from `tailscale login` output; null for anything else. */
export function extractTailscaleAuthUrl(text) {
  const match = AUTH_URL_PATTERN.exec(String(text ?? ""));
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    if (parsed.protocol !== "https:" || parsed.hostname !== "login.tailscale.com") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function runCommand(file, args, { timeoutMs, env = tailscaleEnvironment() }) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env, windowsHide: true }, (error) => {
      resolve({ ok: !error, code: error?.code ?? null });
    });
  });
}

function captureLoginUrl(cli, { spawn = spawnChild, timeoutMs = LOGIN_URL_TIMEOUT_MS, env = tailscaleEnvironment() } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cli, ["login"], { stdio: ["ignore", "pipe", "pipe"], env, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    let buffer = "";
    const finish = (url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (url) {
        // Leave `tailscale login` unreferenced so the daemon keeps listening for the browser callback, or end if stuck.
        child.unref?.();
      } else {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
      resolve(url);
    };
    const inspect = (chunk) => {
      if (settled) return;
      buffer = (buffer + String(chunk ?? "")).slice(-4096);
      const found = extractTailscaleAuthUrl(buffer);
      if (found) finish(found);
    };
    child.stdout?.on("data", inspect);
    child.stderr?.on("data", inspect);
    child.once("error", () => finish(null));
    child.once("exit", () => finish(extractTailscaleAuthUrl(buffer)));
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
  });
}

/**
 * Controller for guided Tailscale detection and user-initiated setup actions.
 * `installing` is single-flight so duplicate clicks coalesce instead of launching concurrent package manager installs.
 */
export function createTailscaleSetup({
  check = checkTailscale,
  platform = process.platform,
  exists = fs.existsSync,
  env = process.env,
  home = os.homedir(),
  openExternal,
  openPath,
  run = runCommand,
  login = captureLoginUrl,
  log = () => {},
} = {}) {
  let installing = false;
  let installInflight = null;
  let lastError = null;

  function capabilities() {
    const brew = findHomebrew({ exists, env, platform });
    const winget = findWinget({ exists, env, platform });
    const appPath = findTailscaleApp({ exists, home, platform });
    const cliPath = findTailscaleCli({ exists, env, platform });
    const installer = brew ? "brew" : winget ? "winget" : null;
    return { brew, winget, appPath, cliPath, installer };
  }

  async function status() {
    const checked = await check();
    const caps = capabilities();
    return {
      state: checked.state,
      name: checked.state === "ready" ? checked.name : null,
      https: checked.state === "ready" ? Boolean(checked.https) : false,
      platform,
      installing,
      canAutoInstall: caps.installer !== null,
      installer: caps.installer,
      canOpenApp: caps.appPath !== null,
      canCliLogin: caps.cliPath !== null,
      downloadUrl: tailscaleDownloadUrl(platform),
      adminUrl: checked.state === "needs-approval" ? TAILSCALE_ADMIN_URLS.machines : TAILSCALE_ADMIN_URLS.dns,
      installCommand: platform === "linux" ? TAILSCALE_LINUX_INSTALL_COMMAND : null,
      permissionCommand: platform === "linux" ? TAILSCALE_LINUX_OPERATOR_COMMAND : null,
      error: lastError,
    };
  }

  async function install() {
    lastError = null;
    if (installInflight) return installInflight;
    const caps = capabilities();
    if (!caps.installer) {
      if (typeof openExternal === "function") {
        await openExternal(tailscaleDownloadUrl(platform));
      }
      return { outcome: "opened-download", status: await status() };
    }

    installing = true;
    installInflight = (async () => {
      try {
        const [bin, args] = caps.installer === "brew"
          ? [caps.brew, ["install", "--cask", "tailscale"]]
          : [caps.winget, ["install", "--id", "Tailscale.Tailscale", "-e", "--accept-package-agreements", "--accept-source-agreements"]];
        log(`tailscale setup: starting ${caps.installer} install`);
        const result = await run(bin, args, { timeoutMs: INSTALL_TIMEOUT_MS, env: tailscaleEnvironment(env) });
        installing = false;
        if (!result.ok) {
          lastError = "install-failed";
          return { outcome: "failed", status: await status() };
        }
        const postCaps = capabilities();
        if (postCaps.appPath && typeof openPath === "function") {
          try {
            await openPath(postCaps.appPath);
          } catch {}
        }
        return { outcome: "installed", status: await status() };
      } finally {
        installing = false;
        installInflight = null;
      }
    })();
    return installInflight;
  }

  async function open() {
    lastError = null;
    const caps = capabilities();
    if (caps.appPath && typeof openPath === "function") {
      const errorText = await openPath(caps.appPath);
      if (!errorText) return { outcome: "opened-app", status: await status() };
    }
    if (typeof openExternal === "function") {
      await openExternal(tailscaleDownloadUrl(platform));
      return { outcome: "opened-download", status: await status() };
    }
    return { outcome: "unavailable", status: await status() };
  }

  async function signIn() {
    lastError = null;
    const caps = capabilities();
    if (caps.cliPath) {
      const authUrl = await login(caps.cliPath, { env: tailscaleEnvironment(env) });
      if (authUrl && typeof openExternal === "function") {
        await openExternal(authUrl);
        return { outcome: "opened-login", status: await status() };
      }
    }
    return open();
  }

  async function openDownload() {
    lastError = null;
    if (typeof openExternal === "function") {
      await openExternal(tailscaleDownloadUrl(platform));
      return { outcome: "opened-download", status: await status() };
    }
    return { outcome: "unavailable", status: await status() };
  }

  async function openAdmin(section = "dns") {
    lastError = null;
    const target = section === "machines" ? TAILSCALE_ADMIN_URLS.machines : TAILSCALE_ADMIN_URLS.dns;
    if (typeof openExternal === "function") {
      await openExternal(target);
      return { outcome: "opened-admin", status: await status() };
    }
    return { outcome: "unavailable", status: await status() };
  }

  return { status, install, open, signIn, openDownload, openAdmin };
}

/** Installs local-only IPC channels for guided Tailscale setup. */
export function installTailscaleSetupIpc({ ipcMain, guard, setup }) {
  ipcMain.handle("tailscale-setup:status", guard(() => setup.status()));
  ipcMain.handle("tailscale-setup:install", guard(() => setup.install()));
  ipcMain.handle("tailscale-setup:open", guard(() => setup.open()));
  ipcMain.handle("tailscale-setup:sign-in", guard(() => setup.signIn()));
  ipcMain.handle("tailscale-setup:download", guard(() => setup.openDownload()));
  ipcMain.handle("tailscale-setup:admin", guard((_event, section) => setup.openAdmin(section === "machines" ? "machines" : "dns")));
}
