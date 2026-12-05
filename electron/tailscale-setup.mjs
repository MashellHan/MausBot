// Guided, user-initiated Tailscale installation and setup helper for the desktop main process.
// Never installs, opens, or signs in Tailscale automatically — every mutating action runs only from an explicit click.
// Never logs raw Tailscale stdout/stderr or auth URLs.
import { execFile, spawn as spawnChild } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkTailscale, tailscaleCliCandidates, tailscaleEnvironment } from "./tailscale-check.mjs";
import { windowsTailscaleDirs } from "./tailnet.mjs";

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
export const TAILSCALE_PACKAGES_BASE_URL = "https://pkgs.tailscale.com/stable/";
export const TAILSCALE_PACKAGES_FEED_URL = "https://pkgs.tailscale.com/stable/?mode=json";

const BREW_PATHS = Object.freeze(["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]);
const MAC_APPS = (home) => ["/Applications/Tailscale.app", path.join(home, "Applications", "Tailscale.app")];
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const FEED_TIMEOUT_MS = 15_000;
const FEED_MAX_BYTES = 256 * 1024;
const SHA256_MAX_BYTES = 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_DOWNLOAD_BYTES = 180 * 1024 * 1024;
const CODESIGN_TIMEOUT_MS = 30_000;
const TAILSCALE_APPLE_TEAM_ID = "W5364U7YZB";
const LOGIN_URL_TIMEOUT_MS = 15_000;
const LOGIN_PROCESS_LIFETIME_MS = 10 * 60 * 1000;
const AUTH_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+/;
const COMPLETE_AUTH_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/_-]+(?=[\s"'<>])/;
const MAC_ZIP_NAME_PATTERN = /^Tailscale-[0-9]+(?:\.[0-9]+)+-macos\.zip$/;
const WIN_EXE_NAME_PATTERN = /^tailscale-setup-[0-9]+(?:\.[0-9]+)+\.exe$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

function readEnvValue(env, key, platform) {
  if (!env || typeof env !== "object") return "";
  if (platform !== "win32") return typeof env[key] === "string" ? env[key] : "";
  const lower = key.toLowerCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() === lower && typeof value === "string" && value) return value;
  }
  return "";
}

function findOnPath(name, env, exists, platform = process.platform) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  for (const rawDir of readEnvValue(env, "PATH", platform).split(pathDelimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = pathMod.join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function findHomebrew({ exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "darwin") return null;
  for (const candidate of BREW_PATHS) {
    if (exists(candidate)) return candidate;
  }
  return findOnPath("brew", env, exists, platform);
}

export function findWinget({ exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return null;
  const localAppData = readEnvValue(env, "LOCALAPPDATA", platform);
  if (localAppData) {
    const candidate = path.win32.join(localAppData, "Microsoft", "WindowsApps", "winget.exe");
    if (exists(candidate)) return candidate;
  }
  return findOnPath("winget.exe", env, exists, platform);
}

export function findTailscaleApp({ exists = fs.existsSync, env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (platform === "darwin") {
    for (const candidate of MAC_APPS(home)) {
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  if (platform === "win32") {
    for (const dir of windowsTailscaleDirs(env)) {
      const candidate = path.win32.join(dir, "tailscale-ipn.exe");
      if (exists(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

export function findTailscaleCli({ exists = fs.existsSync, env = process.env, platform = process.platform, candidates = tailscaleCliCandidates({ env, platform }) } = {}) {
  const fallbackName = platform === "win32" ? "tailscale.exe" : "tailscale";
  for (const candidate of candidates) {
    if (candidate === "tailscale" || candidate === "tailscale.exe") {
      const hit = findOnPath(fallbackName, env, exists, platform);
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
    execFile(file, args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, env, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, code: error?.code ?? null, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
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

export function resolveDirectDownloadTarget(feed, platform) {
  if (!feed || typeof feed !== "object" || Array.isArray(feed)) return null;
  if (platform === "darwin") {
    const filename = typeof feed.MacZips?.universal === "string" ? feed.MacZips.universal.trim() : "";
    if (!MAC_ZIP_NAME_PATTERN.test(filename)) return null;
    const url = `${TAILSCALE_PACKAGES_BASE_URL}${filename}`;
    return { filename, url, sha256Url: `${url}.sha256` };
  }
  if (platform === "win32") {
    const exes = Array.isArray(feed.Exes) ? feed.Exes : [];
    const filename = exes
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .find((entry) => WIN_EXE_NAME_PATTERN.test(entry));
    if (!filename) return null;
    const url = `${TAILSCALE_PACKAGES_BASE_URL}${filename}`;
    return { filename, url, sha256Url: `${url}.sha256` };
  }
  return null;
}

export function parseSha256Text(text) {
  const token = String(text ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return SHA256_HEX_PATTERN.test(token) ? token : null;
}

async function readBoundedText(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.();
    throw new Error("response exceeds limit");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("response exceeds limit");
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel?.();
        throw new Error("response exceeds limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

function isWritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function downloadBoundedFile(url, destination, { fetchImpl = fetch, timeoutMs = DOWNLOAD_TIMEOUT_MS, maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const response = await fetchImpl(url, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel?.();
    throw new Error(`download status ${response.status}`);
  }
  const declared = Number(response.headers?.get?.("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body.cancel?.();
    throw new Error("download exceeds limit");
  }
  const reader = response.body.getReader();
  const hash = crypto.createHash("sha256");
  const handle = await fs.promises.open(destination, "w", 0o600);
  let total = 0;
  let succeeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel?.();
        throw new Error("download exceeds limit");
      }
      hash.update(value);
      await handle.write(value);
    }
    succeeded = true;
    return { bytes: total, sha256: hash.digest("hex") };
  } catch (error) {
    try {
      await reader.cancel?.();
    } catch {}
    throw error;
  } finally {
    reader.releaseLock?.();
    await handle.close();
    if (!succeeded) {
      try {
        fs.rmSync(destination, { force: true });
      } catch {}
    }
  }
}

async function verifyMacCodesign(appPath, { run = runCommand, env = process.env } = {}) {
  const verified = await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], {
    timeoutMs: CODESIGN_TIMEOUT_MS,
    env: tailscaleEnvironment(env),
  });
  if (!verified.ok) return false;
  const info = await run("/usr/bin/codesign", ["-dv", "--verbose=4", appPath], {
    timeoutMs: CODESIGN_TIMEOUT_MS,
    env: tailscaleEnvironment(env),
  });
  if (!info.ok) return false;
  const output = `${info.stdout ?? ""}\n${info.stderr ?? ""}`;
  return new RegExp(`^TeamIdentifier=${TAILSCALE_APPLE_TEAM_ID}$`, "m").test(output);
}

export const WINDOWS_TAILSCALE_SUBJECT_PATTERN = String.raw`(?:^|,\s*)CN="?(?:Tailscale Inc\.?)"?(?:,|$)`;

export async function verifyWindowsAuthenticode(exePath, { run = runCommand, env = process.env } = {}) {
  const script =
    "$sig = Get-AuthenticodeSignature -LiteralPath $env:OMB_TS_EXE; " +
    `if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match '${WINDOWS_TAILSCALE_SUBJECT_PATTERN}') { exit 0 } else { exit 1 }`;
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeoutMs: CODESIGN_TIMEOUT_MS,
    env: { ...env, OMB_TS_EXE: exePath },
  });
  return result.ok;
}

/**
 * Controller for guided Tailscale detection and user-initiated setup actions.
 * `installing` is single-flight so duplicate clicks coalesce instead of launching concurrent installs.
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
  fetchImpl = fetch,
  tmpdir = os.tmpdir,
  mkdtemp = (prefix) => fs.mkdtempSync(prefix),
  mkdir = (target) => fs.mkdirSync(target, { recursive: true }),
  rename = (from, to) => fs.renameSync(from, to),
  rm = (target) => fs.rmSync(target, { recursive: true, force: true }),
  writable = isWritableDir,
  download = downloadBoundedFile,
  verifyMacApp,
  verifyWinExe,
  log = () => {},
} = {}) {
  const loginCapturer = login ? null : createLoginUrlCapturer();
  const runLogin = login ?? loginCapturer.capture;
  const checkMacApp = verifyMacApp ?? ((appPath) => verifyMacCodesign(appPath, { run, env }));
  const checkWinExe = verifyWinExe ?? ((exePath) => verifyWindowsAuthenticode(exePath, { run, env }));
  let installing = false;
  let installPhase = "idle";
  let installInflight = null;
  let lastError = null;

  function capabilities() {
    const brew = findHomebrew({ exists, env, platform });
    const winget = findWinget({ exists, env, platform });
    const appPath = findTailscaleApp({ exists, env, home, platform });
    const cliPath = findTailscaleCli({ exists, env, platform });
    // Homebrew's tailscale-app cask runs a .pkg via `sudo installer`, which fails without a TTY in Electron main;
    // macOS installs directly from Tailscale's official universal app zip (no sudo, no Homebrew required), while still
    // exposing the copyable Homebrew command when brew is present.
    const installer = winget
      ? "winget"
      : platform === "darwin" || platform === "win32"
        ? "direct"
        : null;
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
      installPhase,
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

  async function fetchDirectTarget() {
    const response = await fetchImpl(TAILSCALE_PACKAGES_FEED_URL, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return null;
    const raw = await readBoundedText(response, FEED_MAX_BYTES);
    let feed;
    try {
      feed = JSON.parse(raw);
    } catch {
      return null;
    }
    const target = resolveDirectDownloadTarget(feed, platform);
    if (!target) return null;
    const shaResponse = await fetchImpl(target.sha256Url, {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
    if (!shaResponse.ok) return null;
    const expectedSha256 = parseSha256Text(await readBoundedText(shaResponse, SHA256_MAX_BYTES));
    if (!expectedSha256) return null;
    return { ...target, expectedSha256 };
  }

  async function installDirectMac() {
    installPhase = "downloading";
    const target = await fetchDirectTarget();
    if (!target) return { ok: false, launchPath: null };
    const stageDir = mkdtemp(path.join(tmpdir(), "omb-tailscale-"));
    let targetStaging = null;
    let backupApp = null;
    try {
      const zipPath = path.join(stageDir, target.filename);
      const extractDir = path.join(stageDir, "extracted");
      log(`tailscale setup: downloading official macOS package ${target.filename}`);
      const downloaded = await download(target.url, zipPath, { fetchImpl, timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBytes: MAX_DOWNLOAD_BYTES });
      if (!downloaded || downloaded.sha256 !== target.expectedSha256) return { ok: false, launchPath: null };

      installPhase = "installing";
      const extracted = await run("/usr/bin/ditto", ["-xk", zipPath, extractDir], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        env: tailscaleEnvironment(env),
      });
      if (!extracted.ok) return { ok: false, launchPath: null };
      const stagedApp = path.join(extractDir, "Tailscale.app");
      if (!exists(stagedApp)) return { ok: false, launchPath: null };
      if (!(await checkMacApp(stagedApp))) return { ok: false, launchPath: null };

      const targetDir = writable("/Applications") ? "/Applications" : path.join(home, "Applications");
      if (!exists(targetDir)) mkdir(targetDir);
      const installedApp = path.join(targetDir, "Tailscale.app");
      const token = `${process.pid}-${Date.now()}`;
      targetStaging = path.join(targetDir, `.Tailscale.app.staging-${token}`);
      const copied = await run("/usr/bin/ditto", [stagedApp, targetStaging], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        env: tailscaleEnvironment(env),
      });
      if (!copied.ok) return { ok: false, launchPath: null };

      if (exists(installedApp)) {
        backupApp = path.join(targetDir, `.Tailscale.app.backup-${token}`);
        rename(installedApp, backupApp);
      }
      try {
        rename(targetStaging, installedApp);
        targetStaging = null;
      } catch {
        if (backupApp && exists(backupApp) && !exists(installedApp)) {
          try {
            rename(backupApp, installedApp);
            backupApp = null;
          } catch {}
        }
        return { ok: false, launchPath: null };
      }
      if (backupApp && exists(backupApp)) {
        try {
          rm(backupApp);
        } catch {}
        backupApp = null;
      }
      return { ok: true, launchPath: installedApp };
    } finally {
      if (targetStaging && exists(targetStaging)) {
        try {
          rm(targetStaging);
        } catch {}
      }
      if (backupApp && exists(backupApp)) {
        try {
          rm(backupApp);
        } catch {}
      }
      try {
        rm(stageDir);
      } catch {}
    }
  }

  async function installDirectWindows() {
    installPhase = "downloading";
    const target = await fetchDirectTarget();
    if (!target) return { ok: false, launchPath: null };
    const stageDir = mkdtemp(path.join(tmpdir(), "omb-tailscale-"));
    const installerPath = path.join(stageDir, target.filename);
    try {
      log(`tailscale setup: downloading official Windows installer ${target.filename}`);
      const downloaded = await download(target.url, installerPath, { fetchImpl, timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBytes: MAX_DOWNLOAD_BYTES });
      if (!downloaded || downloaded.sha256 !== target.expectedSha256) {
        rm(stageDir);
        return { ok: false, launchPath: null };
      }
      installPhase = "installing";
      if (!(await checkWinExe(installerPath))) {
        rm(stageDir);
        return { ok: false, launchPath: null };
      }
      // Intentionally retain stageDir after launch so Windows can execute the installer; clean up only if launch fails.
      return { ok: true, launchPath: installerPath, cleanupDir: stageDir };
    } catch {
      try {
        rm(stageDir);
      } catch {}
      return { ok: false, launchPath: null };
    }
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
    installPhase = caps.installer === "direct" ? "downloading" : "installing";
    installInflight = (async () => {
      let pendingCleanupDir = null;
      try {
        let launchPath = null;
        if (caps.installer === "direct") {
          const directResult = platform === "darwin"
            ? await installDirectMac()
            : await installDirectWindows();
          if (!directResult.ok) {
            lastError = "install-failed";
            installing = false;
            installPhase = "idle";
            return { outcome: "failed", status: await status() };
          }
          launchPath = directResult.launchPath;
          pendingCleanupDir = directResult.cleanupDir ?? null;
        } else {
          const [bin, args] = [caps.winget, ["install", "--id", "Tailscale.Tailscale", "-e", "--accept-package-agreements", "--accept-source-agreements"]];
          log(`tailscale setup: starting ${caps.installer} install`);
          const result = await run(bin, args, { timeoutMs: INSTALL_TIMEOUT_MS, env: tailscaleEnvironment(env, platform) });
          if (!result.ok) {
            lastError = "install-failed";
            installing = false;
            installPhase = "idle";
            return { outcome: "failed", status: await status() };
          }
          launchPath = capabilities().appPath;
        }

        installPhase = "launching";
        if (launchPath && typeof openPath === "function") {
          let openError = "";
          try {
            openError = String((await openPath(launchPath)) ?? "");
          } catch {
            openError = "launch-failed";
          }
          if (openError) {
            if (pendingCleanupDir) {
              try {
                rm(pendingCleanupDir);
              } catch {}
            }
            lastError = "install-failed";
            installing = false;
            installPhase = "idle";
            return { outcome: "failed", status: await status() };
          }
        }
        installing = false;
        installPhase = "idle";
        return { outcome: "installed", status: await status() };
      } catch {
        if (pendingCleanupDir) {
          try {
            rm(pendingCleanupDir);
          } catch {}
        }
        lastError = "install-failed";
        installing = false;
        installPhase = "idle";
        return { outcome: "failed", status: await status() };
      } finally {
        installing = false;
        installPhase = "idle";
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
      const authUrl = await runLogin(caps.cliPath, { env: tailscaleEnvironment(env, platform) });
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
