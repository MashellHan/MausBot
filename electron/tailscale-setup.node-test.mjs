import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import {
  createLoginUrlCapturer,
  createTailscaleSetup,
  extractTailscaleAuthUrl,
  findHomebrew,
  findTailscaleApp,
  findTailscaleCli,
  findWinget,
  installTailscaleSetupIpc,
  parseSha256Text,
  resolveDirectDownloadTarget,
  TAILSCALE_ADMIN_URLS,
  TAILSCALE_DOWNLOAD_URLS,
  TAILSCALE_LINUX_INSTALL_COMMAND,
  TAILSCALE_LINUX_OPERATOR_COMMAND,
  TAILSCALE_MAC_BREW_INSTALL_COMMAND,
  TAILSCALE_PACKAGES_BASE_URL,
  TAILSCALE_PACKAGES_FEED_URL,
  verifyWindowsAuthenticode,
  WINDOWS_TAILSCALE_SUBJECT_PATTERN,
} from "./tailscale-setup.mjs";

function makeFakeChild() {
  const child = new EventEmitter();
  const makePipe = () => {
    const pipe = new EventEmitter();
    pipe.destroyed = false;
    pipe.destroy = () => { pipe.destroyed = true; };
    return pipe;
  };
  child.stdout = makePipe();
  child.stderr = makePipe();
  child.killed = [];
  child.unrefCalled = false;
  child.kill = (signal = "SIGTERM") => { child.killed.push(signal); };
  child.unref = () => { child.unrefCalled = true; };
  return child;
}

const LOCAL = "http://127.0.0.1:18799";
const REMOTE = "https://remote.tail123.ts.net";

test("extractTailscaleAuthUrl accepts only official login.tailscale.com https URLs and respects terminator mode", () => {
  assert.equal(
    extractTailscaleAuthUrl("To authenticate, visit:\n\n\thttps://login.tailscale.com/a/12345abcde\n"),
    "https://login.tailscale.com/a/12345abcde",
  );
  assert.equal(
    extractTailscaleAuthUrl("https://login.tailscale.com/a/123", { requireTerminator: true }),
    null,
  );
  assert.equal(
    extractTailscaleAuthUrl("https://login.tailscale.com/a/12345abcde\n", { requireTerminator: true }),
    "https://login.tailscale.com/a/12345abcde",
  );
  assert.equal(extractTailscaleAuthUrl("Visit http://login.tailscale.com/a/123"), null);
  assert.equal(extractTailscaleAuthUrl("Visit https://evil.example.com/a/123"), null);
  assert.equal(extractTailscaleAuthUrl("Visit https://login.tailscale.com.evil.test/a/123"), null);
  assert.equal(extractTailscaleAuthUrl(""), null);
});

test("createLoginUrlCapturer buffers split chunks, destroys pipes, tracks a single child, and enforces lifetime", async () => {
  const spawned = [];
  const capturer = createLoginUrlCapturer({
    spawn: () => {
      const child = makeFakeChild();
      spawned.push(child);
      return child;
    },
    timeoutMs: 1_000,
    lifetimeMs: 50,
  });

  // Split URL across two chunks: must wait for whitespace/newline before settling.
  const firstPromise = capturer.capture("/usr/bin/tailscale");
  const first = spawned[0];
  let firstResolved = false;
  void firstPromise.then(() => { firstResolved = true; });
  first.stderr.emit("data", "To authenticate, visit:\n\thttps://login.tailscale.com/a/123");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(firstResolved, false);
  first.stderr.emit("data", "456xyz\n");
  const firstUrl = await firstPromise;
  assert.equal(firstUrl, "https://login.tailscale.com/a/123456xyz");
  assert.equal(first.stdout.destroyed, true);
  assert.equal(first.stderr.destroyed, true);
  assert.equal(first.unrefCalled, true);

  // A second capture immediately terminates the previous in-flight child so clicks never leak processes.
  const secondPromise = capturer.capture("/usr/bin/tailscale");
  const second = spawned[1];
  assert.deepEqual(first.killed, ["SIGTERM"]);
  // Without trailing whitespace, exit flushes the buffered URL.
  second.stdout.emit("data", "https://login.tailscale.com/a/end_on_exit");
  second.emit("exit", 0);
  const secondUrl = await secondPromise;
  assert.equal(secondUrl, "https://login.tailscale.com/a/end_on_exit");
  assert.equal(second.stdout.destroyed, true);
  assert.equal(second.stderr.destroyed, true);

  // Upper lifetime timer kills an unreferenced login child that never exits.
  const thirdPromise = capturer.capture("/usr/bin/tailscale");
  const third = spawned[2];
  third.stdout.emit("data", "https://login.tailscale.com/a/bounded\n");
  assert.equal(await thirdPromise, "https://login.tailscale.com/a/bounded");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(third.killed, ["SIGTERM"]);
});

test("platform detectors locate brew, winget, app bundle, and CLI without running anything", () => {
  const present = new Set([
    "/opt/homebrew/bin/brew",
    "/Applications/Tailscale.app",
    "/opt/homebrew/bin/tailscale",
  ]);
  const exists = (target) => present.has(target);
  assert.equal(findHomebrew({ exists, platform: "darwin", env: {} }), "/opt/homebrew/bin/brew");
  assert.equal(findHomebrew({ exists, platform: "linux", env: {} }), null);
  assert.equal(findTailscaleApp({ exists, platform: "darwin", home: "/Users/alice" }), "/Applications/Tailscale.app");
  assert.equal(findTailscaleCli({ exists, platform: "darwin", env: {} }), "/opt/homebrew/bin/tailscale");

  const winFiles = new Set([
    "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe",
    "C:\\Program Files\\Tailscale\\tailscale-ipn.exe",
    "C:\\Program Files\\Tailscale\\tailscale.exe",
  ]);
  const winExists = (target) => winFiles.has(target);
  assert.equal(
    findWinget({ exists: winExists, platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" } }),
    "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe",
  );
  assert.equal(findTailscaleApp({ exists: winExists, platform: "win32" }), "C:\\Program Files\\Tailscale\\tailscale-ipn.exe");
  assert.equal(findTailscaleCli({ exists: winExists, platform: "win32", env: {} }), "C:\\Program Files\\Tailscale\\tailscale.exe");

  const customWinFiles = new Set([
    "D:\\Apps\\Tailscale\\tailscale-ipn.exe",
    "C:\\Users\\alice\\AppData\\Local\\Tailscale\\tailscale.exe",
    "E:\\Tools\\tailscale.exe",
  ]);
  const customWinExists = (target) => customWinFiles.has(target);
  assert.equal(
    findTailscaleApp({ exists: customWinExists, platform: "win32", env: { ProgramFiles: "D:\\Apps" } }),
    "D:\\Apps\\Tailscale\\tailscale-ipn.exe",
  );
  assert.equal(
    findTailscaleCli({ exists: customWinExists, platform: "win32", env: { LocalAppData: "C:\\Users\\alice\\AppData\\Local" } }),
    "C:\\Users\\alice\\AppData\\Local\\Tailscale\\tailscale.exe",
  );
  assert.equal(
    findTailscaleCli({ exists: customWinExists, platform: "win32", env: { Path: "C:\\Windows\\System32;E:\\Tools" } }),
    "E:\\Tools\\tailscale.exe",
  );
});

const SAMPLE_MAC_SHA256 = "e6f0e0e1a51732bbc9ecacb37633eb7bf14cf2f5ee3478da5b7a69f1360716a5";
const SAMPLE_WIN_SHA256 = "96358f3daccafe57f6277e2a1da49d27e2e3442a152a3ce283e35f3db692010a";

test("macOS setup avoids non-interactive brew cask sudo, uses direct verified app zip install, and still exposes brew tailscale-app command", async () => {
  const files = new Set(["/opt/homebrew/bin/brew"]);
  const openedPaths = [];
  const ran = [];
  const setup = createTailscaleSetup({
    platform: "darwin",
    home: "/Users/alice",
    env: {},
    exists: (target) => files.has(target),
    check: async () => (files.has("/Applications/Tailscale.app") ? { state: "not-running" } : { state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return ""; },
    openExternal: async () => { throw new Error("should not open browser"); },
    tmpdir: () => "/tmp",
    mkdtemp: () => "/tmp/omb-tailscale-brew",
    rename: (from, to) => { files.delete(from); files.add(to); },
    rm: (target) => { files.delete(target); },
    writable: (dir) => dir === "/Applications",
    fetchImpl: async (url) => {
      if (url === TAILSCALE_PACKAGES_FEED_URL) {
        return new Response(JSON.stringify({ MacZips: { universal: "Tailscale-1.106.4-macos.zip" } }), { status: 200 });
      }
      if (url.endsWith(".sha256")) {
        return new Response(`${SAMPLE_MAC_SHA256}\n`, { status: 200 });
      }
      throw new Error(`unexpected url ${url}`);
    },
    download: async (_url, destination) => { files.add(destination); return { bytes: 1024, sha256: SAMPLE_MAC_SHA256 }; },
    verifyMacApp: async () => true,
    run: async (bin, args) => {
      ran.push({ bin, args });
      if (args[0] === "-xk") files.add("/tmp/omb-tailscale-brew/extracted/Tailscale.app");
      else files.add(args[1]);
      return { ok: true, code: null, stdout: "", stderr: "" };
    },
  });

  const before = await setup.status();
  assert.equal(before.state, "not-installed");
  assert.equal(before.canAutoInstall, true);
  assert.equal(before.installer, "direct");
  assert.equal(before.installCommand, TAILSCALE_MAC_BREW_INSTALL_COMMAND);
  assert.equal(before.downloadUrl, TAILSCALE_DOWNLOAD_URLS.darwin);

  const result = await setup.install();
  assert.equal(result.outcome, "installed");
  assert.equal(ran.some((entry) => entry.bin.includes("brew")), false);
  assert.deepEqual(openedPaths, ["/Applications/Tailscale.app"]);
});

test("Windows setup with winget runs single-flight install, launches Tailscale, and clears stale install-failed once installed", async () => {
  const wingetPath = "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe";
  const guiPath = "C:\\Program Files\\Tailscale\\tailscale-ipn.exe";
  const files = new Set([wingetPath]);
  const openedPaths = [];
  let ran = [];
  let releaseInstall;
  let shouldSucceed = false;
  const setup = createTailscaleSetup({
    platform: "win32",
    home: "C:\\Users\\alice",
    env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    exists: (target) => files.has(target),
    check: async () => (files.has(guiPath) ? { state: "not-running" } : { state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return ""; },
    openExternal: async () => {},
    run: async (bin, args) => {
      ran.push({ bin, args });
      await new Promise((resolve) => { releaseInstall = resolve; });
      if (shouldSucceed) files.add(guiPath);
      return { ok: shouldSucceed, code: shouldSucceed ? null : 1 };
    },
  });

  const before = await setup.status();
  assert.equal(before.state, "not-installed");
  assert.equal(before.canAutoInstall, true);
  assert.equal(before.installer, "winget");
  assert.equal(before.downloadUrl, TAILSCALE_DOWNLOAD_URLS.win32);

  // First install fails -> sets error = "install-failed".
  const failCall = setup.install();
  releaseInstall();
  const failed = await failCall;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.status.error, "install-failed");

  // If the user installs Tailscale manually, status() clears the stale install-failed error.
  files.add(guiPath);
  const recovered = await setup.status();
  assert.equal(recovered.state, "not-running");
  assert.equal(recovered.error, null);

  // Reset to not-installed and verify overlapping clicks coalesce into a single winget install.
  files.delete(guiPath);
  ran = [];
  shouldSucceed = true;
  const first = setup.install();
  const second = setup.install();
  const mid = await setup.status();
  assert.equal(mid.installing, true);
  releaseInstall();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0], {
    bin: wingetPath,
    args: ["install", "--id", "Tailscale.Tailscale", "-e", "--accept-package-agreements", "--accept-source-agreements"],
  });
  assert.equal(r1.outcome, "installed");
  assert.equal(r2.outcome, "installed");
  assert.equal(r1.status.state, "not-running");
  assert.equal(r1.status.installing, false);
  assert.deepEqual(openedPaths, [guiPath]);
});

test("resolveDirectDownloadTarget validates official macOS zip and Windows exe filenames and sha256 parsing", () => {
  assert.deepEqual(
    resolveDirectDownloadTarget({ MacZips: { universal: "Tailscale-1.106.4-macos.zip" } }, "darwin"),
    {
      filename: "Tailscale-1.106.4-macos.zip",
      url: `${TAILSCALE_PACKAGES_BASE_URL}Tailscale-1.106.4-macos.zip`,
      sha256Url: `${TAILSCALE_PACKAGES_BASE_URL}Tailscale-1.106.4-macos.zip.sha256`,
    },
  );
  assert.equal(resolveDirectDownloadTarget({ MacZips: { universal: "../evil.zip" } }, "darwin"), null);
  assert.deepEqual(
    resolveDirectDownloadTarget({ Exes: ["tailscale-setup-1.106.4.exe", "tailscale-setup-full-1.106.4.exe"] }, "win32"),
    {
      filename: "tailscale-setup-1.106.4.exe",
      url: `${TAILSCALE_PACKAGES_BASE_URL}tailscale-setup-1.106.4.exe`,
      sha256Url: `${TAILSCALE_PACKAGES_BASE_URL}tailscale-setup-1.106.4.exe.sha256`,
    },
  );
  assert.equal(resolveDirectDownloadTarget({ Exes: ["https://evil.test/a.exe"] }, "win32"), null);
  assert.equal(resolveDirectDownloadTarget({ MacZips: { universal: "Tailscale-1.106.4-macos.zip" } }, "linux"), null);
  assert.equal(parseSha256Text(`${SAMPLE_MAC_SHA256}  Tailscale-1.106.4-macos.zip\n`), SAMPLE_MAC_SHA256);
  assert.equal(parseSha256Text("not-a-hash"), null);
});

test("macOS setup without Homebrew verifies SHA-256 + codesign, atomically swaps Tailscale.app, and launches it", async () => {
  const files = new Set();
  const openedPaths = [];
  const downloads = [];
  const ran = [];
  const removed = [];
  const createdDirs = [];
  let releaseDownload;
  const setup = createTailscaleSetup({
    platform: "darwin",
    home: "/Users/alice",
    env: {},
    exists: (target) => files.has(target),
    check: async () => (files.has("/Users/alice/Applications/Tailscale.app") ? { state: "not-running" } : { state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return ""; },
    openExternal: async () => { throw new Error("should not open browser"); },
    tmpdir: () => "/tmp",
    mkdtemp: () => "/tmp/omb-tailscale-test",
    mkdir: (dir) => { createdDirs.push(dir); files.add(dir); },
    rename: (from, to) => { files.delete(from); files.add(to); },
    rm: (target) => { removed.push(target); files.delete(target); },
    writable: (dir) => dir !== "/Applications",
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
      if (url === TAILSCALE_PACKAGES_FEED_URL) {
        return new Response(JSON.stringify({ MacZips: { universal: "Tailscale-1.106.4-macos.zip" } }), { status: 200 });
      }
      if (url === `${TAILSCALE_PACKAGES_BASE_URL}Tailscale-1.106.4-macos.zip.sha256`) {
        return new Response(`${SAMPLE_MAC_SHA256}\n`, { status: 200 });
      }
      throw new Error(`unexpected url ${url}`);
    },
    download: async (url, destination) => {
      downloads.push({ url, destination });
      await new Promise((resolve) => { releaseDownload = resolve; });
      files.add(destination);
      return { bytes: 1024, sha256: SAMPLE_MAC_SHA256 };
    },
    run: async (bin, args) => {
      ran.push({ bin, args });
      if (bin === "/usr/bin/ditto" && args[0] === "-xk") {
        files.add("/tmp/omb-tailscale-test/extracted/Tailscale.app");
        return { ok: true, code: null, stdout: "", stderr: "" };
      }
      if (bin === "/usr/bin/codesign" && args[0] === "--verify") {
        return { ok: true, code: null, stdout: "", stderr: "" };
      }
      if (bin === "/usr/bin/codesign" && args[0] === "-dv") {
        return { ok: true, code: null, stdout: "", stderr: "TeamIdentifier=W5364U7YZB\n" };
      }
      if (bin === "/usr/bin/ditto") {
        files.add(args[1]);
        return { ok: true, code: null, stdout: "", stderr: "" };
      }
      return { ok: false, code: 1, stdout: "", stderr: "" };
    },
  });

  const before = await setup.status();
  assert.equal(before.canAutoInstall, true);
  assert.equal(before.installer, "direct");
  assert.equal(before.installPhase, "idle");

  const inflight = setup.install();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const during = await setup.status();
  assert.equal(during.installing, true);
  assert.equal(during.installPhase, "downloading");
  releaseDownload();

  const result = await inflight;
  assert.equal(result.outcome, "installed");
  assert.equal(result.status.state, "not-running");
  assert.equal(result.status.installing, false);
  assert.equal(result.status.installPhase, "idle");
  assert.deepEqual(downloads, [{
    url: `${TAILSCALE_PACKAGES_BASE_URL}Tailscale-1.106.4-macos.zip`,
    destination: "/tmp/omb-tailscale-test/Tailscale-1.106.4-macos.zip",
  }]);
  assert.deepEqual(createdDirs, ["/Users/alice/Applications"]);
  assert.equal(ran.some((entry) => entry.bin === "/usr/bin/codesign" && entry.args[0] === "--verify"), true);
  assert.equal(ran.some((entry) => entry.bin === "/usr/bin/codesign" && entry.args[0] === "-dv"), true);
  assert.deepEqual(openedPaths, ["/Users/alice/Applications/Tailscale.app"]);
  assert.equal(removed.includes("/tmp/omb-tailscale-test"), true);
});

test("macOS direct install rejects checksum mismatch or bad codesign without touching an existing Tailscale.app", async () => {
  const files = new Set(["/Applications/Tailscale.app"]);
  const openedPaths = [];
  const setup = createTailscaleSetup({
    platform: "darwin",
    home: "/Users/alice",
    env: {},
    exists: (target) => files.has(target),
    check: async () => ({ state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return ""; },
    tmpdir: () => "/tmp",
    mkdtemp: () => "/tmp/omb-tailscale-bad",
    rm: (target) => { files.delete(target); },
    writable: () => true,
    fetchImpl: async (url) => {
      if (url === TAILSCALE_PACKAGES_FEED_URL) {
        return new Response(JSON.stringify({ MacZips: { universal: "Tailscale-1.106.4-macos.zip" } }), { status: 200 });
      }
      return new Response(`${SAMPLE_MAC_SHA256}\n`, { status: 200 });
    },
    download: async (_url, destination) => {
      files.add(destination);
      return { bytes: 1024, sha256: "0".repeat(64) };
    },
  });

  const failed = await setup.install();
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.status.error, "install-failed");
  assert.equal(files.has("/Applications/Tailscale.app"), true, "existing app bundle stays intact");
  assert.deepEqual(openedPaths, []);
});

test("Windows setup without Winget verifies SHA-256 + Authenticode, opens installer, and cleans staging on launch error", async () => {
  const openedPaths = [];
  const downloads = [];
  const removed = [];
  let openReturn = "";
  const setup = createTailscaleSetup({
    platform: "win32",
    env: {},
    exists: () => false,
    check: async () => ({ state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return openReturn; },
    tmpdir: () => "C:\\Temp",
    mkdtemp: () => "C:\\Temp\\omb-tailscale-win",
    rm: (target) => { removed.push(target); },
    fetchImpl: async (url) => {
      if (url === TAILSCALE_PACKAGES_FEED_URL) {
        return new Response(JSON.stringify({ Exes: ["tailscale-setup-1.106.4.exe"] }), { status: 200 });
      }
      return new Response(`${SAMPLE_WIN_SHA256}\n`, { status: 200 });
    },
    download: async (url, destination) => {
      downloads.push({ url, destination });
      return { bytes: 2048, sha256: SAMPLE_WIN_SHA256 };
    },
    verifyWinExe: async () => true,
  });

  const before = await setup.status();
  assert.equal(before.canAutoInstall, true);
  assert.equal(before.installer, "direct");
  const result = await setup.install();
  assert.equal(result.outcome, "installed");
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].url, `${TAILSCALE_PACKAGES_BASE_URL}tailscale-setup-1.106.4.exe`);
  assert.equal(openedPaths.length, 1);
  assert.ok(openedPaths[0].endsWith("tailscale-setup-1.106.4.exe"));

  // Non-empty shell.openPath error fails closed and cleans up the staging directory.
  openReturn = "Access denied";
  const failedLaunch = await setup.install();
  assert.equal(failedLaunch.outcome, "failed");
  assert.equal(failedLaunch.status.error, "install-failed");
  assert.equal(removed.includes("C:\\Temp\\omb-tailscale-win"), true);
});

test("verifyWindowsAuthenticode builds an uncorrupted regex matching real Tailscale X.509 subjects", async () => {
  const regex = new RegExp(WINDOWS_TAILSCALE_SUBJECT_PATTERN, "i");
  assert.equal(regex.test("CN=Tailscale Inc., O=Tailscale Inc., L=Toronto, S=Ontario, C=CA"), true);
  assert.equal(regex.test('CN="Tailscale Inc.", O="Tailscale Inc.", C=CA'), true);
  assert.equal(regex.test("OU=Code Signing, CN=Tailscale Inc, C=CA"), true);
  assert.equal(regex.test("CN=Evil Tailscale Inc., O=Evil"), false);
  assert.equal(regex.test("CN=Tailscale Inc. Evil, O=Evil"), false);

  let captured = null;
  const ok = await verifyWindowsAuthenticode("C:\\Temp\\tailscale-setup-1.106.4.exe", {
    run: async (bin, args, opts) => {
      captured = { bin, args, opts };
      return { ok: true, code: null, stdout: "", stderr: "" };
    },
  });
  assert.equal(ok, true);
  assert.equal(captured.bin, "powershell.exe");
  assert.equal(captured.opts.env.OMB_TS_EXE, "C:\\Temp\\tailscale-setup-1.106.4.exe");
  const script = captured.args[captured.args.length - 1];
  assert.equal(script.includes(`-match '${WINDOWS_TAILSCALE_SUBJECT_PATTERN}'`), true);
  assert.equal(script.includes('\\"'), false, "must not double-escape quotes inside PowerShell single-quoted regex");
  assert.equal(script.includes("\\\\."), false, "must not double-escape dot inside PowerShell single-quoted regex");
});

test("setup without a package manager opens the official download URL and Linux exposes shell commands", async () => {
  const openedUrls = [];
  const setup = createTailscaleSetup({
    platform: "linux",
    env: {},
    exists: () => false,
    check: async () => ({ state: "not-installed" }),
    openExternal: async (url) => { openedUrls.push(url); },
  });
  const status = await setup.status();
  assert.equal(status.canAutoInstall, false);
  assert.equal(status.installer, null);
  assert.equal(status.installCommand, TAILSCALE_LINUX_INSTALL_COMMAND);
  assert.equal(status.permissionCommand, TAILSCALE_LINUX_OPERATOR_COMMAND);
  const result = await setup.install();
  assert.equal(result.outcome, "opened-download");
  assert.deepEqual(openedUrls, [TAILSCALE_DOWNLOAD_URLS.linux]);
});

test("signIn prefers CLI auth URL and falls back to opening Tailscale.app; openAdmin routes machines vs dns", async () => {
  const files = new Set(["/Applications/Tailscale.app", "/opt/homebrew/bin/tailscale"]);
  const openedUrls = [];
  const openedPaths = [];
  let authUrl = "https://login.tailscale.com/a/abc123";
  const setup = createTailscaleSetup({
    platform: "darwin",
    home: "/Users/alice",
    env: {},
    exists: (target) => files.has(target),
    check: async () => ({ state: "signed-out" }),
    openExternal: async (url) => { openedUrls.push(url); },
    openPath: async (target) => { openedPaths.push(target); return ""; },
    login: async () => authUrl,
  });

  const cliSignIn = await setup.signIn();
  assert.equal(cliSignIn.outcome, "opened-login");
  assert.deepEqual(openedUrls, ["https://login.tailscale.com/a/abc123"]);
  assert.deepEqual(openedPaths, []);

  authUrl = null;
  const appFallback = await setup.signIn();
  assert.equal(appFallback.outcome, "opened-app");
  assert.deepEqual(openedPaths, ["/Applications/Tailscale.app"]);

  await setup.openAdmin("machines");
  await setup.openAdmin("dns");
  assert.deepEqual(openedUrls.slice(-2), [TAILSCALE_ADMIN_URLS.machines, TAILSCALE_ADMIN_URLS.dns]);
});

test("installTailscaleSetupIpc guards every channel and preload exposes tailscaleSetup only on local pages", async () => {
  const handlers = new Map();
  let allowed = false;
  const calls = [];
  installTailscaleSetupIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    guard: (handler) => (event, ...args) => {
      if (!allowed) throw new Error("tailscale-setup is only available in this app");
      return handler(event, ...args);
    },
    setup: {
      status: async () => { calls.push("status"); return { state: "not-installed" }; },
      install: async () => { calls.push("install"); return { outcome: "opened-download" }; },
      open: async () => { calls.push("open"); return { outcome: "opened-app" }; },
      signIn: async () => { calls.push("sign-in"); return { outcome: "opened-login" }; },
      openDownload: async () => { calls.push("download"); return { outcome: "opened-download" }; },
      openAdmin: async (section) => { calls.push(`admin:${section}`); return { outcome: "opened-admin" }; },
    },
  });

  for (const channel of ["tailscale-setup:status", "tailscale-setup:install", "tailscale-setup:open", "tailscale-setup:sign-in", "tailscale-setup:download", "tailscale-setup:admin"]) {
    assert.throws(() => handlers.get(channel)({}), /only available/);
  }
  assert.deepEqual(calls, []);

  allowed = true;
  await handlers.get("tailscale-setup:status")({});
  await handlers.get("tailscale-setup:admin")({}, "machines");
  await handlers.get("tailscale-setup:admin")({}, "evil");
  assert.deepEqual(calls, ["status", "admin:machines", "admin:dns"]);

  const source = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  for (const origin of [LOCAL, REMOTE]) {
    let bridge;
    const invoked = [];
    vm.runInNewContext(source, {
      process: { platform: "darwin", argv: [`--omb-local-origin=${LOCAL}`] },
      location: { origin },
      navigator: {},
      TextEncoder,
      localStorage: { getItem: () => null },
      require: () => ({
        webUtils: {},
        contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
        ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: (...args) => { invoked.push(args); return Promise.resolve(null); } },
      }),
    });
    if (origin === REMOTE) {
      assert.equal(bridge.tailscaleSetup, undefined);
    } else {
      await bridge.tailscaleSetup.status();
      await bridge.tailscaleSetup.openAdmin("machines");
      await bridge.tailscaleSetup.openAdmin("anything-else");
      assert.deepEqual(invoked, [
        ["tailscale-setup:status"],
        ["tailscale-setup:admin", "machines"],
        ["tailscale-setup:admin", "dns"],
      ]);
    }
  }
});
