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

export const TAILSCALE_MAC_BREW_INSTALL_COMMAND = "brew install --cask tailscale-app";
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
const LOGIN_PROCESS_LIFETIME_MS = 10 * 60 * 1000;
const AUTH_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+/;
const COMPLETE_AUTH_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+(?=[\s"'<>])/;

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

/** Extracts a verified official Tailscale browser login URL from `tailscale login` output; null for anything else.
 * When `requireTerminator` is true, only matches once whitespace/delimiter ends the URL so split stdout chunks never truncate it. */
export function extractTailscaleAuthUrl(text, { requireTerminator = false } = {}) {
  const pattern = requireTerminator ? COMPLETE_AUTH_URL_PATTERN : AUTH_URL_PATTERN;
  const match = pattern.exec(String(text ?? ""));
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

function stopChild(child) {
  if (!child) return;
  try {
    child.stdout?.destroy?.();
  } catch {}
  try {
    child.stderr?.destroy?.();
  } catch {}
  try {
    child.kill?.("SIGTERM");
  } catch {}
}

export function createLoginUrlCapturer({
  spawn = spawnChild,
  timeoutMs = LOGIN_URL_TIMEOUT_MS,
  lifetimeMs = LOGIN_PROCESS_LIFETIME_MS,
} = {}) {
  let activeChild = null;
  let activeLifetimeTimer = null;

  const clearActive = (target = activeChild) => {
    if (!target || target !== activeChild) return;
    if (activeLifetimeTimer) {
      clearTimeout(activeLifetimeTimer);
      activeLifetimeTimer = null;
    }
    activeChild = null;
  };

  const cleanup = () => {
    const child = activeChild;
    clearActive(child);
    stopChild(child);
  };

  const capture = (cli, { env = tailscaleEnvironment(), timeoutMs: callTimeoutMs = timeoutMs } = {}) => {
    cleanup();
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cli, ["login"], { stdio: ["ignore", "pipe", "pipe"], env, windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
      activeChild = child;
      let settled = false;
      let buffer = "";
      const detachPipes = () => {
        child.stdout?.removeListener?.("data", inspect);
        child.stderr?.removeListener?.("data", inspect);
        child.stdout?.off?.("data", inspect);
        child.stderr?.off?.("data", inspect);
        try {
          child.stdout?.destroy?.();
        } catch {}
        try {
          child.stderr?.destroy?.();
        } catch {}
      };
      const finish = (url) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachPipes();
        if (url && activeChild === child) {
          // Leave `tailscale login` unreferenced for the browser callback, bounded by an upper lifetime limit.
          child.unref?.();
          activeLifetimeTimer = setTimeout(() => {
            if (activeChild === child) cleanup();
          }, lifetimeMs);
          activeLifetimeTimer.unref?.();
        } else {
          clearActive(child);
          stopChild(child);
        }
        resolve(url);
      };
      const inspect = (chunk) => {
        if (settled) return;
        buffer = (buffer + String(chunk ?? "")).slice(-4096);
        const found = extractTailscaleAuthUrl(buffer, { requireTerminator: true });
        if (found) finish(found);
      };
      child.stdout?.on("data", inspect);
      child.stderr?.on("data", inspect);
      child.once("error", () => {
        clearActive(child);
        finish(null);
      });
      child.once("exit", () => {
        clearActive(child);
        finish(extractTailscaleAuthUrl(buffer, { requireTerminator: false }));
      });
      const timer = setTimeout(() => finish(null), callTimeoutMs);
      timer.unref?.();
    });
  };

  return { capture, cleanup };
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
  login,
  log = () => {},
} = {}) {
  const loginCapturer = login ? null : createLoginUrlCapturer();
  const runLogin = login ?? loginCapturer.capture;
  let installing = false;
  let installInflight = null;
  let lastError = null;

  function capabilities() {
    const brew = findHomebrew({ exists, env, platform });
    const winget = findWinget({ exists, env, platform });
    const appPath = findTailscaleApp({ exists, home, platform });
    const cliPath = findTailscaleCli({ exists, env, platform });
    // Homebrew's tailscale-app cask runs a .pkg via `sudo installer`, which fails without a TTY in Electron main;
    // guide macOS users via the official download page and copyable Homebrew command instead of non-interactive brew.
    const installer = winget ? "winget" : null;
    const installCommand = platform === "linux"
      ? TAILSCALE_LINUX_INSTALL_COMMAND
      : platform === "darwin" && brew
        ? TAILSCALE_MAC_BREW_INSTALL_COMMAND
        : null;
    return { brew, winget, appPath, cliPath, installer, installCommand };
  }

  async function status() {
    const checked = await check();
    if (checked.state !== "not-installed" && lastError === "install-failed") {
      lastError = null;
    }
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
      installCommand: caps.installCommand,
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
        return { outcome: "opened-download", status: await status() };
      }
      return { outcome: "unavailable", status: await status() };
    }

    installing = true;
    installInflight = (async () => {
      try {
        const [bin, args] = [caps.winget, ["install", "--id", "Tailscale.Tailscale", "-e", "--accept-package-agreements", "--accept-source-agreements"]];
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
      const authUrl = await runLogin(caps.cliPath, { env: tailscaleEnvironment(env) });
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

  function cleanup() {
    loginCapturer?.cleanup();
  }

  return { status, install, open, signIn, openDownload, openAdmin, cleanup };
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
