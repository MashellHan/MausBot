import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import {
  createTailscaleSetup,
  extractTailscaleAuthUrl,
  findHomebrew,
  findTailscaleApp,
  findTailscaleCli,
  findWinget,
  installTailscaleSetupIpc,
  TAILSCALE_ADMIN_URLS,
  TAILSCALE_DOWNLOAD_URLS,
  TAILSCALE_LINUX_INSTALL_COMMAND,
  TAILSCALE_LINUX_OPERATOR_COMMAND,
} from "./tailscale-setup.mjs";

const LOCAL = "http://127.0.0.1:18799";
const REMOTE = "https://remote.tail123.ts.net";

test("extractTailscaleAuthUrl accepts only official login.tailscale.com https URLs", () => {
  assert.equal(
    extractTailscaleAuthUrl("To authenticate, visit:\n\n\thttps://login.tailscale.com/a/12345abcde\n"),
    "https://login.tailscale.com/a/12345abcde",
  );
  assert.equal(extractTailscaleAuthUrl("Visit http://login.tailscale.com/a/123"), null);
  assert.equal(extractTailscaleAuthUrl("Visit https://evil.example.com/a/123"), null);
  assert.equal(extractTailscaleAuthUrl("Visit https://login.tailscale.com.evil.test/a/123"), null);
  assert.equal(extractTailscaleAuthUrl(""), null);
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
});

test("macOS setup with Homebrew runs single-flight cask install and launches Tailscale.app", async () => {
  const files = new Set(["/opt/homebrew/bin/brew"]);
  const openedPaths = [];
  const openedUrls = [];
  let ran = [];
  let releaseInstall;
  const setup = createTailscaleSetup({
    platform: "darwin",
    home: "/Users/alice",
    env: {},
    exists: (target) => files.has(target),
    check: async () => (files.has("/Applications/Tailscale.app") ? { state: "not-running" } : { state: "not-installed" }),
    openPath: async (target) => { openedPaths.push(target); return ""; },
    openExternal: async (url) => { openedUrls.push(url); },
    run: async (bin, args) => {
      ran.push({ bin, args });
      await new Promise((resolve) => { releaseInstall = resolve; });
      files.add("/Applications/Tailscale.app");
      return { ok: true, code: null };
    },
  });

  const before = await setup.status();
  assert.equal(before.state, "not-installed");
  assert.equal(before.canAutoInstall, true);
  assert.equal(before.installer, "brew");
  assert.equal(before.downloadUrl, TAILSCALE_DOWNLOAD_URLS.darwin);

  // Two overlapping clicks coalesce into a single Homebrew install.
  const first = setup.install();
  const second = setup.install();
  const mid = await setup.status();
  assert.equal(mid.installing, true);
  releaseInstall();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0], { bin: "/opt/homebrew/bin/brew", args: ["install", "--cask", "tailscale"] });
  assert.equal(r1.outcome, "installed");
  assert.equal(r2.outcome, "installed");
  assert.equal(r1.status.state, "not-running");
  assert.equal(r1.status.installing, false);
  assert.deepEqual(openedPaths, ["/Applications/Tailscale.app"]);
  assert.deepEqual(openedUrls, []);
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
