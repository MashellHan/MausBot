import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cloudTarget } from "./cloud-account.mjs";
import { myCloudOrigin, rememberedCloudHome, savedCloudHomeOrigin } from "./cloud-home.mjs";
import { cloudPageSenderAllowed } from "./cloud-home.mjs";
import { otherOwnClouds, ownCloud } from "./cloud-list.mjs";
import environments from "./environments.cjs";
import localOriginModule from "./local-origin.cjs";

const LOCAL = "http://127.0.0.1:8799";
const CLOUD = "https://home-7f3k2.fly.dev";
const OTHER = "https://bots.example.test";
const OWN = "https://omb-c-a.fly.dev";
const HOMELAB = "https://homelab-deb.example.test";
const UPDATE_CONFIG = "provider: github\nowner: MashellHan\nrepo: MausBot\nupdaterCacheDirName: openmausbot-updater\n";
const originalResourcesPath = process.resourcesPath;

const fixture = vi.hoisted(() => ({
  autoUpdater: null, handlers: new Map(), home: "", appListeners: new Map(), powerListeners: new Map(), battery: false,
  blocker: { start: vi.fn(() => 1), stop: vi.fn() },
}));

vi.mock("electron", () => ({
  app: { isPackaged: true, getPath: () => fixture.home, getVersion: () => "1.0.0", hide: vi.fn(),
    on: (event, listener) => fixture.appListeners.set(event, listener) },
  powerMonitor: { on: (event, listener) => fixture.powerListeners.set(event, listener), isOnBatteryPower: () => fixture.battery },
  powerSaveBlocker: fixture.blocker,
  clipboard: { writeText: vi.fn() },
  ipcMain: { handle: (name, handler) => fixture.handlers.set(name, handler) },
}));
vi.mock("node:module", () => ({
  createRequire: () => () => ({ autoUpdater: fixture.autoUpdater }),
}));

function page(origin) {
  const mainFrame = { url: `${origin}/` };
  const webContents = { mainFrame, send: vi.fn() };
  return { webContents, event: { sender: webContents, senderFrame: mainFrame } };
}

function mainRule({ sessionOnly = false, privateFile = false } = {}) {
  const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("function myCloud() {"), end = source.indexOf("const savedWorkspace = id =>", start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(source.includes("registerUpdaterIpc({ pageAllowed: updaterPageAllowed, serverPage: event => activePageOrigin(event), confirmRestart: "), "main.mjs wires the updater to updaterPageAllowed").toBe(true);
  const storeStart = source.indexOf("const cloudEncryption ="), storeEnd = source.indexOf("\nfunction ensureCloudAccount()", storeStart);
  const signInStart = source.indexOf("function ensureCloudAccount() {"), signInEnd = source.indexOf("\n}\n", signInStart) + 3;
  const ringStart = source.indexOf("const accountRing = createDesktopRing("), ringEnd = source.indexOf("; const accounts = installAccounts(", ringStart) + 1;
  expect(storeStart).toBeGreaterThanOrEqual(0);
  expect(storeEnd).toBeGreaterThan(storeStart);
  expect(signInStart).toBeGreaterThan(storeEnd);
  expect(ringStart).toBeGreaterThan(signInEnd);
  expect(ringEnd).toBeGreaterThan(ringStart);
  const window = { isDestroyed: () => false, webContents: null };
  const listeners = new Map();
  const signIn = { options: null, storeOptions: null, state: { status: "signed-out", message: "restoring" } };
  let ringOptions = null, placeFileCalls = 0;
  const privateStores = [];
  const botLink = { look: vi.fn(async () => {}) };
  const context = vm.createContext({
    ipcMain: { handle: () => {}, on: (channel, listener) => listeners.set(channel, listener) },
    senderIsLocal: localOriginModule.isLocalSender, workspaceSenderAllowed: environments.workspaceSenderAllowed, cloudPageSenderAllowed, myCloudOrigin, otherOwnClouds,
    activeEnvironment: environments.activeEnvironment, rendererOrigin: () => LOCAL, desktopRemoteAccess: false,
    persistEnvironments: () => {}, slog: () => {},
    mainWindow: window,
    environmentsState: { environments: [], activeId: environments.LOCAL_ID },
    cloudAccount: { homeTarget: () => ({ origin: CLOUD }), state: () => ({ status: "connected", account: { id: "a1" } }), isOwnCloud: () => false },
    ownHome: { home: () => ({ id: "homelab", origin: HOMELAB }) }, rememberedHome: null, savedCloudHomeOrigin, cloudSignInRestored: true,
    // ensureCloudAccount's world: a packaged app, and a sign-in client whose state the test sets.
    app: { isPackaged: true, getPath: () => "/unused", getVersion: () => "1.0.0" }, process: { platform: "darwin", env: {} }, cloudTarget,
    SESSION_CREDENTIALS: sessionOnly, PRIVATE_FILE_CREDENTIALS: privateFile,
    path: { join: (...parts) => parts.join("/") }, os: { hostname: () => "mac" }, shell: {}, safeStorage: {},
    createManagedDesktopStore: (options) => { signIn.storeOptions = options; return {}; },
    privateCredentialStore: (name) => { privateStores.push(name); return { name }; },
    chromeRail: { accountChanged: () => {} }, cloudSync: { accountChanged: () => {} }, accounts: { tell: () => {} }, rememberCloudHome: () => {}, rememberedCloudHome, computerSharing: null, updatesConsent: null, botLink,
    createDesktopRing: (options) => { ringOptions = options; return () => null; },
    jsonFile: () => { placeFileCalls++; return { read: () => null, write: () => {} }; },
    sendUpdaterState: () => {}, refreshCloudMenus: () => {}, announceCloudReady: () => {}, installCloudPlanIpc: () => {}, registerMiniAppSurfaceIpc: () => {},
    includedX: { onState: async () => {} }, includedPages: { onState: async () => {} }, cloudPower: { changed: () => {}, awaiting: () => false }, cloudLogins: { kick: () => {} },
    createCloudAccountClient: (options) => {
      signIn.options = options;
      return {
        homeTarget: () => (signIn.state.status === "connected" ? { origin: signIn.state.machine.origin } : null),
        state: () => signIn.state,
        isOwnCloud: (origin) => signIn.state.status === "connected" && (signIn.state.clouds ?? []).some(cloud => ownCloud(cloud) && cloud.origin === origin),
      };
    },
  });
  vm.runInContext(`${source.slice(storeStart, storeEnd)}\n${source.slice(start, end)}\n${source.slice(signInStart, signInEnd)}\n${source.slice(ringStart, ringEnd)}`, context);
  const show = (shown, activeId = environments.LOCAL_ID) => {
    window.webContents = shown.webContents;
    context.environmentsState = {
      environments: [{ id: "cloud", name: "My Cloud", origin: CLOUD }, { id: "vps", name: "VPS", origin: OTHER },
        { id: "own", name: "Client A", origin: OWN, cloud: { id: "c-a", role: "owner" } }, { id: "homelab", name: "homelab-deb", origin: HOMELAB, kind: "remote" }],
      activeId,
    };
  };
  const offered = (event) => {
    const asked = { ...event };
    listeners.get("update:offered")(asked);
    return asked.returnValue;
  };
  const launching = () => {
    context.cloudAccount = null;
    context.cloudSignInRestored = false;
    vm.runInContext("ensureCloudAccount()", context);
  };
  const signedIn = (state) => {
    signIn.state = state;
    context.cloudSignInRestored = true;
    signIn.options.onState(state);
  };
  return { context, window, show, offered, launching, signedIn, signIn, botLink, ringOptions, privateStores, placeFileCalls: () => placeFileCalls,
    pageAllowed: vm.runInContext("updaterPageAllowed", context), serverPage: (event) => vm.runInContext("activePageOrigin", context)(event) ?? null };
}

it("keeps Cloud account store mode tied to the App's selected credential lifetime", () => {
  const secure = mainRule();
  secure.launching();
  expect(secure.signIn.storeOptions.sessionOnly).toBe(false);
  secure.ringOptions.savedStore();
  expect(secure.signIn.storeOptions.sessionOnly).toBe(false);
  secure.ringOptions.stash();
  expect(secure.placeFileCalls()).toBe(1);
  const ephemeral = mainRule({ sessionOnly: true });
  ephemeral.launching();
  expect(ephemeral.signIn.storeOptions.sessionOnly).toBe(true);
  ephemeral.ringOptions.savedStore();
  expect(ephemeral.signIn.storeOptions.sessionOnly).toBe(true);
  const stash = ephemeral.ringOptions.stash();
  stash.write({ account: "session only" });
  expect(stash.read()).toEqual({ account: "session only" });
  expect(ephemeral.placeFileCalls()).toBe(0);
  const privateMode = mainRule({ privateFile: true });
  privateMode.launching();
  privateMode.ringOptions.savedStore();
  expect(privateMode.privateStores).toEqual(["cloud-account.json", "cloud-accounts.json"]);
  expect(privateMode.signIn.storeOptions).toBeNull();
});

async function load(pageAllowed, serverPage = undefined, confirmRestart = undefined) {
  vi.resetModules();
  fixture.handlers.clear();
  const autoUpdater = new EventEmitter();
  autoUpdater.checkForUpdates = vi.fn(async () => {
    autoUpdater.emit("checking-for-update");
    autoUpdater.emit("update-available", { version: "2.0.0" });
    return { isUpdateAvailable: true };
  });
  autoUpdater.downloadUpdate = vi.fn(async () => {
    autoUpdater.emit("download-progress", { percent: 50 });
    autoUpdater.emit("update-downloaded", { version: "2.0.0" });
    return ["/unused-staged-update.zip"];
  });
  autoUpdater.quitAndInstall = vi.fn();
  fixture.autoUpdater = autoUpdater;
  const updater = await import("./updater.mjs");
  updater.registerUpdaterIpc({ pageAllowed, ...(serverPage ? { serverPage, confirmRestart } : {}) });
  return { updater, autoUpdater, handlers: fixture.handlers };
}

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

beforeEach(() => {
  fixture.home = mkdtempSync(join(tmpdir(), "omb-updater-home-"));
  process.resourcesPath = fixture.home;
  writeFileSync(join(fixture.home, "app-update.yml"), UPDATE_CONFIG);
  localOriginModule.setLocalOrigin(LOCAL);
  fixture.appListeners.clear();
  fixture.powerListeners.clear();
  fixture.blocker.start.mockClear();
  fixture.blocker.stop.mockClear();
  fixture.battery = false;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  process.resourcesPath = originalResourcesPath;
  rmSync(fixture.home, { recursive: true, force: true });
});

it("offers only the personal manual release when a packaged local install has no update metadata", async () => {
  rmSync(join(fixture.home, "app-update.yml"));
  const { updater, autoUpdater, handlers } = await load(() => true);
  updater.startUpdater();
  expect(handlers.get("update:get-state")({})).toMatchObject({
    status: "idle", manualReleaseUrl: "https://github.com/MashellHan/MausBot/releases",
  });
  expect(await updater.updateForServerPage(async () => true)).toBe("unavailable");
  await vi.advanceTimersByTimeAsync(15_000);
  await handlers.get("update:check")({});
  expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
});

it.each(["\n", "\r\n"])("keeps a configured personal updater active with %j lines", async (lineEnding) => {
  writeFileSync(join(fixture.home, "app-update.yml"), `${UPDATE_CONFIG}channel: latest # personal stable channel\nreleaseType: release\n`.replaceAll("\n", lineEnding));
  const { updater, autoUpdater, handlers } = await load(() => true);
  updater.startUpdater();
  expect(handlers.get("update:get-state")({})).toMatchObject({ status: "idle", installMode: "restart" });
  expect(handlers.get("update:get-state")({})).not.toHaveProperty("manualReleaseUrl");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
});

it.each([
  "provider: github\nowner: milind-soni\nrepo: OpenMausBot\n",
  `${UPDATE_CONFIG}owner: milind-soni\n`,
  "provider: generic\nowner: MashellHan\nrepo: MausBot\n",
  `${UPDATE_CONFIG}channel: beta\n`,
  `${UPDATE_CONFIG}channel: beta # alternate channel\n`,
  `${UPDATE_CONFIG}channel: "beta"\n`,
  `${UPDATE_CONFIG}releaseType: prerelease\n`,
  `${UPDATE_CONFIG}host: updates.example.test\n`,
  `${UPDATE_CONFIG}protocol: http\n`,
  `${UPDATE_CONFIG}# ignored\rhost: updates.example.test\rprotocol: http\n`,
])("refuses an unsafe packaged update feed without making a provider request", async (config) => {
  writeFileSync(join(fixture.home, "app-update.yml"), config);
  const { updater, autoUpdater, handlers } = await load(() => true);
  updater.startUpdater();
  expect(handlers.get("update:get-state")({})).toMatchObject({
    status: "error", messageCode: "feed", retryable: false,
    manualReleaseUrl: "https://github.com/MashellHan/MausBot/releases",
  });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
});

function bridgeFor(origin, { clicked = false, rule = null } = {}) {
  let bridge;
  const invoked = [];
  const asked = [];
  const loading = page(origin);
  if (rule) rule.window.webContents = loading.webContents;
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "darwin", argv: [`--omb-local-origin=${LOCAL}`] },
    location: { origin }, navigator: { userActivation: { isActive: clicked } },
    TextEncoder, localStorage: { getItem: () => null },
    require: () => ({
      webUtils: {},
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: {
        on() {}, removeListener() {}, send() {},
        sendSync: (channel) => { asked.push(channel); return rule ? rule.offered(loading.event) : undefined; },
        invoke: (...args) => { invoked.push(args); return Promise.resolve({ status: "idle" }); },
      },
    }),
  });
  return { bridge, invoked, asked };
}

it("My Cloud's page gets the update bridge, and it restarts the app only on the person's click", async () => {
  const local = bridgeFor(LOCAL);
  expect(Object.keys(local.bridge.updater).sort()).toEqual(["check", "install", "onState", "seen"]);
  expect(local.asked, "this computer's page has the whole bridge without asking").toEqual([]);
  await local.bridge.updater.install();
  expect(local.invoked).toEqual([["update:install"]]);

  const rule = mainRule();
  rule.show(page(CLOUD), "cloud");
  const cloud = bridgeFor(CLOUD, { rule });
  expect(Object.keys(cloud.bridge.updater).sort()).toEqual(["check", "install", "onState", "seen"]);
  await expect(cloud.bridge.updater.install()).rejects.toThrow(/Restart to update/);
  await cloud.bridge.updater.check();
  cloud.bridge.updater.onState(() => {});
  expect(cloud.invoked).toEqual([["update:check"], ["update:get-state"]]);
  const clicked = bridgeFor(CLOUD, { clicked: true, rule });
  await clicked.bridge.updater.install();
  expect(clicked.invoked).toEqual([["update:install"]]);
});

it("another server's page never gets the update bridge; My Cloud's does, even while the sign-in restores", () => {
  const rule = mainRule();
  const has = (origin, activeId) => {
    rule.show(page(origin), activeId);
    return "updater" in bridgeFor(origin, { rule }).bridge;
  };
  expect(has(OTHER, "vps")).toBe(false);
  expect(has(CLOUD, "cloud")).toBe(true);
  rule.show(page(CLOUD), "cloud");
  expect(rule.offered({ sender: rule.window.webContents, senderFrame: { url: `${CLOUD}/` } })).toBe(false);

  rule.launching();
  expect(has(CLOUD, "cloud")).toBe(true);
  expect(has(OTHER, "vps")).toBe(false);

  rule.signedIn({ status: "signed-out" });
  expect(has(CLOUD, "cloud")).toBe(false);
  expect(rule.botLink.look, "a change of the sign-in is told to the bot link").toHaveBeenCalledTimes(1);

  rule.signedIn({ status: "connected", account: { id: "a1" }, machine: { origin: CLOUD, status: "ready" } });
  expect(has(CLOUD, "cloud")).toBe(true);
  rule.context.desktopRemoteAccess = { endpoint: "https://companion.example.test" };
  expect(has(CLOUD, "cloud")).toBe(false);
  rule.context.cloudSignInRestored = false;
  expect(has(CLOUD, "cloud")).toBe(false);

  expect("updater" in bridgeFor(CLOUD).bridge).toBe(false);
});

it("another Cloud of the person's own gets the update bridge as My Cloud's page does; a server only signed in with their account does not", () => {
  const rule = mainRule();
  const has = (origin, activeId) => {
    rule.show(page(origin), activeId);
    return "updater" in bridgeFor(origin, { rule }).bridge;
  };
  rule.show(page(CLOUD), "cloud");
  rule.launching();
  const cloud = (over) => ({ id: "c-a", name: "Client A", color: null, role: "owner", tier: "pro", runsOn: "cloud", status: "ready", origin: OWN, teamId: null, primary: false, managed: true, ...over });
  rule.signedIn({ status: "connected", account: { id: "a1" }, machine: { origin: CLOUD, status: "ready" }, clouds: [cloud({ id: "c-home", origin: CLOUD, primary: true }), cloud()] });
  expect(has(OWN, "own")).toBe(true);
  expect(has(OTHER, "vps")).toBe(false);
  rule.signedIn({ status: "connected", account: { id: "a1" }, machine: { origin: CLOUD, status: "ready" }, clouds: [cloud({ id: "c-home", origin: CLOUD, primary: true }), cloud({ runsOn: "server", managed: false })] });
  expect(has(OWN, "own")).toBe(false);
});

it("the self-hosted server this app made its own home gets the update bridge; another server, or a stray frame of it, does not", () => {
  const rule = mainRule();
  const has = (origin, activeId) => {
    rule.show(page(origin), activeId);
    return "updater" in bridgeFor(origin, { rule }).bridge;
  };
  rule.show(page(HOMELAB), "homelab");
  expect(rule.offered(page(HOMELAB).event)).toBe(false);
  const shown = page(HOMELAB);
  rule.show(shown, "homelab");
  expect(rule.offered(shown.event)).toBe(true);
  expect(rule.pageAllowed(shown.event)).toBe(true);
  expect(has(HOMELAB, "homelab")).toBe(true);
  expect(has(OTHER, "vps")).toBe(false);
  // Not the main frame of the shown page, or another page altogether.
  expect(rule.pageAllowed({ sender: shown.webContents, senderFrame: { url: `${HOMELAB}/` } })).toBe(false);
  expect(rule.pageAllowed(page(HOMELAB).event)).toBe(false);
  // The window shows the home server's origin only while it is the active server.
  rule.show(shown, "vps");
  expect(rule.pageAllowed(shown.event)).toBe(false);
});

it("a downloaded update installs when the app quits, except a system package, which is the person's to install", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const resourcesPath = process.resourcesPath;
  const appImage = process.env.APPIMAGE;
  const resources = mkdtempSync(join(tmpdir(), "omb-updater-package-"));
  try {
    writeFileSync(join(resources, "app-update.yml"), UPDATE_CONFIG);
    for (const [os, marker, image, installsOnQuit] of [
      ["darwin", null, null, true],
      ["win32", null, null, true],
      ["linux", null, "/home/a/OpenMausBot.AppImage", true],
      ["linux", "deb", null, false],
      ["linux", "rpm", null, false],
    ]) {
      Object.defineProperty(process, "platform", { ...platform, value: os });
      process.resourcesPath = resources;
      rmSync(join(resources, "package-type"), { force: true });
      if (marker) writeFileSync(join(resources, "package-type"), marker);
      if (image) process.env.APPIMAGE = image;
      else delete process.env.APPIMAGE;
      const { updater, autoUpdater } = await load(() => false);
      updater.startUpdater();
      expect(autoUpdater.autoInstallOnAppQuit, `${os} ${marker ?? image ?? ""}`).toBe(installsOnQuit);
      expect(autoUpdater.autoDownload).toBe(false);
    }
  } finally {
    Object.defineProperty(process, "platform", platform);
    process.resourcesPath = resourcesPath;
    if (appImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = appImage;
    rmSync(resources, { recursive: true, force: true });
  }
});

it("a .deb tree on a computer with no apt-get is told why, instead of a sudo command that cannot run", async () => {
  const path = process.env.PATH;
  const { updater } = await load(() => false);
  // Hand-off copies a command for the person to run. On Arch an unpacked .deb tree got `sudo apt-get install -y`, which
  // cannot exist there; the notice names the AppImage that replaces itself on Restart instead.
  process.env.PATH = join(tmpdir(), "omb-no-package-manager");
  try {
    await expect(updater.handOffDownloadedPackage("deb")(["/home/u/OpenMausBot.deb"])).rejects.toThrow(/has no apt-get/);
  } finally {
    process.env.PATH = path;
  }
});

it("a downloaded update installs by itself at a quiet moment on macOS and Windows, and Linux installs stay the person's", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const resourcesPath = process.resourcesPath;
  const appImage = process.env.APPIMAGE;
  const resources = mkdtempSync(join(tmpdir(), "omb-updater-quiet-"));
  const quiet = { locked: () => true, idleMs: () => 0, typedAt: () => 0, shown: () => true, busy: () => null, work: async () => null, watch: () => {} };
  try {
    writeFileSync(join(resources, "app-update.yml"), UPDATE_CONFIG);
    for (const [os, marker, image, installs] of [
      ["darwin", null, null, true],
      ["win32", null, null, true],
      ["linux", null, "/home/a/OpenMausBot.AppImage", false],
      ["linux", "deb", null, false],
      ["linux", "rpm", null, false],
    ]) {
      Object.defineProperty(process, "platform", { ...platform, value: os });
      process.resourcesPath = resources;
      rmSync(join(resources, "package-type"), { force: true });
      if (marker) writeFileSync(join(resources, "package-type"), marker);
      if (image) process.env.APPIMAGE = image;
      else delete process.env.APPIMAGE;
      const { updater, autoUpdater, handlers } = await load(() => true);
      updater.startUpdater(quiet);
      await vi.advanceTimersByTimeAsync(15_000);
      await settle();
      expect(autoUpdater.quitAndInstall, `${os} ${marker ?? image ?? ""} waits for a quiet moment`).not.toHaveBeenCalled();
      expect((await handlers.get("update:get-state")({})).installsByItself, os).toBe(installs ? true : undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(autoUpdater.quitAndInstall.mock.calls, `${os} ${marker ?? image ?? ""}`).toEqual(installs ? [[true, true]] : []);
    }
  } finally {
    Object.defineProperty(process, "platform", platform);
    process.resourcesPath = resourcesPath;
    if (appImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = appImage;
    rmSync(resources, { recursive: true, force: true });
  }
});

it("My Cloud's page hears \"Restart to update\" once the sign-in it loaded before is restored", async () => {
  const rule = mainRule();
  rule.launching();
  const { updater, autoUpdater, handlers } = await load(rule.pageAllowed);
  rule.context.sendUpdaterState = updater.sendUpdaterState;
  const cloud = page(CLOUD);
  rule.show(cloud, "cloud");
  updater.attachUpdaterWindow(rule.window);
  updater.startUpdater();

  await vi.advanceTimersByTimeAsync(15_000);
  await settle();
  expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  expect(() => handlers.get("update:get-state")(cloud.event)).toThrow(/only available/);
  expect(cloud.webContents.send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  // The staged 2.0.0 is still offered, so the hourly check looks again (quietly) for something newer; macOS stages
  // natively and is not re-checked.
  expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(process.platform === "darwin" ? 1 : 2);
  expect(cloud.webContents.send).not.toHaveBeenCalled();

  rule.signedIn({ status: "connected", account: { id: "a1" }, machine: { origin: CLOUD, status: "ready" } });
  expect(cloud.webContents.send).toHaveBeenLastCalledWith("update:state", expect.objectContaining({ status: "downloaded", version: "2.0.0" }));

  const other = page(OTHER);
  rule.show(other, "vps");
  rule.signedIn({ status: "connected", account: { id: "a1" }, machine: { origin: CLOUD, status: "ready" } });
  expect(other.webContents.send).not.toHaveBeenCalled();
});

it("a local build without app-update.yml never checks for updates, so it shows no update error", async () => {
  rmSync(join(fixture.home, "app-update.yml"));
  const rule = mainRule();
  const local = page(LOCAL);
  rule.show(local);
  const { updater, autoUpdater, handlers } = await load(rule.pageAllowed);
  updater.attachUpdaterWindow(rule.window);
  updater.startUpdater();

  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  await handlers.get("update:check")(local.event);
  await settle();

  expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  expect(handlers.get("update:get-state")(local.event).status).toBe("idle");
});

it("downloads an update by itself: the first check after launch starts it, and nothing restarts", async () => {
  const rule = mainRule();
  const local = page(LOCAL);
  rule.show(local);
  const { updater, autoUpdater } = await load(rule.pageAllowed);
  updater.attachUpdaterWindow(rule.window);
  updater.startUpdater();

  await vi.advanceTimersByTimeAsync(15_000);
  await settle();

  expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  const statuses = local.webContents.send.mock.calls.map(([, state]) => state.status);
  expect(statuses).not.toContain("available");
  expect(statuses.at(-1)).toBe("downloaded");
});


it("releases a stalled download's wake lock after an hour and releases a fresh one on quit", async () => {
  const { updater, autoUpdater } = await load(() => true);
  autoUpdater.downloadUpdate = vi.fn(() => new Promise(() => {}));
  updater.startUpdater();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");

  await vi.advanceTimersByTimeAsync(updater.DOWNLOAD_WAKE_LOCK_MAX_MS);
  expect(fixture.blocker.stop).toHaveBeenCalledExactlyOnceWith(1);
  autoUpdater.emit("download-progress", { percent: 60 });
  expect(fixture.blocker.start).toHaveBeenCalledTimes(1);

  const fresh = await load(() => true);
  fresh.autoUpdater.downloadUpdate = vi.fn(() => new Promise(() => {}));
  fresh.updater.startUpdater();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.blocker.start).toHaveBeenCalledTimes(2);
  fixture.appListeners.get("before-quit")();
  expect(fixture.blocker.stop).toHaveBeenCalledTimes(2);
});

it("lets the computer sleep while an update downloads on battery, and holds it awake once plugged in", async () => {
  const { updater, autoUpdater } = await load(() => true);
  autoUpdater.downloadUpdate = vi.fn(() => new Promise(() => {}));
  fixture.battery = true;
  updater.startUpdater();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(autoUpdater.downloadUpdate).toHaveBeenCalled();
  expect(fixture.blocker.start).not.toHaveBeenCalled();

  fixture.battery = false;
  fixture.powerListeners.get("on-ac")();
  expect(fixture.blocker.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");

  fixture.battery = true;
  fixture.powerListeners.get("on-battery")();
  expect(fixture.blocker.stop).toHaveBeenCalledExactlyOnceWith(1);
  autoUpdater.emit("download-progress", { percent: 60 });
  expect(fixture.blocker.start).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(updater.DOWNLOAD_WAKE_LOCK_MAX_MS / 2);
  fixture.battery = false;
  fixture.powerListeners.get("on-ac")();
  expect(fixture.blocker.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(updater.DOWNLOAD_WAKE_LOCK_MAX_MS / 2 + 15_000);
  expect(fixture.blocker.stop).toHaveBeenCalledTimes(2);
});

it("checks quietly after resume and respects the automatic updates switch", async () => {
  const { updater, autoUpdater, handlers } = await load(() => true);
  let automatic = true;
  updater.startUpdater(null, { autoUpdates: () => automatic });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(handlers.get("update:get-state")({})).toMatchObject({ status: "downloaded" });
  autoUpdater.checkForUpdates = vi.fn(async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); });
  fixture.powerListeners.get("resume")();
  await vi.advanceTimersByTimeAsync(updater.RESUME_UPDATE_CHECK_DELAY_MS);
  expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(process.platform === "darwin" ? 0 : 1);
  expect(handlers.get("update:get-state")({})).toMatchObject({ status: "downloaded", version: "2.0.0" });

  automatic = false;
  autoUpdater.checkForUpdates.mockClear();
  fixture.powerListeners.get("resume")();
  await vi.advanceTimersByTimeAsync(updater.RESUME_UPDATE_CHECK_DELAY_MS);
  expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
});

it("My Cloud's page reads and drives the update channels, and another server's page is refused", async () => {
  const rule = mainRule();
  const { handlers } = await load(rule.pageAllowed);
  expect([...handlers.keys()].sort()).toEqual(["update:check", "update:for-server-page", "update:get-state", "update:install", "update:seen"]);

  const cloud = page(CLOUD);
  rule.show(cloud, "cloud");
  const channels = [...handlers.keys()].filter((channel) => channel !== "update:for-server-page");
  for (const channel of channels) expect(() => handlers.get(channel)(cloud.event), channel).not.toThrow();
  rule.context.cloudAccount = { homeTarget: () => null, state: () => ({ status: "unavailable", account: { id: "a1" } }), isOwnCloud: () => false };
  rule.context.rememberedHome = { accountId: "a1", origin: CLOUD };
  expect(() => handlers.get("update:get-state")(cloud.event)).not.toThrow();
  rule.context.rememberedHome = { accountId: "someone-else", origin: CLOUD };
  expect(() => handlers.get("update:get-state")(cloud.event)).toThrow(/only available/);
  rule.context.cloudAccount = { homeTarget: () => ({ origin: CLOUD }), state: () => ({ status: "connected", account: { id: "a1" } }), isOwnCloud: () => false };

  rule.context.desktopRemoteAccess = { endpoint: "https://companion.example.test" };
  for (const channel of channels) expect(() => handlers.get(channel)(cloud.event), channel).toThrow(/only available/);
  rule.context.desktopRemoteAccess = false;

  const other = page(OTHER);
  rule.show(other, "vps");
  for (const channel of channels) expect(() => handlers.get(channel)(other.event), channel).toThrow(/only available/);
  expect(() => handlers.get("update:get-state")({ sender: other.webContents, senderFrame: { url: `${CLOUD}/` } })).toThrow(/only available/);
  rule.show(cloud, "cloud");
  expect(() => handlers.get("update:get-state")({ sender: cloud.webContents, senderFrame: { url: `${CLOUD}/` } })).toThrow(/only available/);

  const local = page(LOCAL);
  rule.show(local);
  for (const channel of channels) expect(() => handlers.get(channel)(local.event), channel).not.toThrow();
});

it("sends update news only to a page allowed to read it", async () => {
  const rule = mainRule();
  const { updater, autoUpdater, handlers } = await load(rule.pageAllowed);
  updater.attachUpdaterWindow(rule.window);
  updater.startUpdater();

  let finish;
  autoUpdater.downloadUpdate = vi.fn(() => new Promise((resolve) => { finish = resolve; }).then(() => {
    autoUpdater.emit("update-downloaded", { version: "2.0.0" });
    return ["/unused-staged-update.zip"];
  }));

  const other = page(OTHER);
  rule.show(other, "vps");
  await vi.advanceTimersByTimeAsync(15_000);
  await settle();
  expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  expect(other.webContents.send).not.toHaveBeenCalled();
  expect(() => handlers.get("update:get-state")(other.event)).toThrow(/only available/);

  const cloud = page(CLOUD);
  rule.show(cloud, "cloud");
  expect(handlers.get("update:get-state")(cloud.event)).toMatchObject({ status: "downloading", version: "2.0.0" });
  finish();
  await settle();
  expect(cloud.webContents.send).toHaveBeenLastCalledWith("update:state", expect.objectContaining({ status: "downloaded", version: "2.0.0" }));
  expect(other.webContents.send).not.toHaveBeenCalled();
});

it("sends updater progress to a reopened window without restarting the updater", async () => {
  const rule = mainRule();
  const first = page(LOCAL);
  rule.show(first);
  const { updater, autoUpdater, handlers } = await load(rule.pageAllowed);
  updater.attachUpdaterWindow({ webContents: first.webContents });
  updater.startUpdater();
  const listenerCount = autoUpdater.eventNames().reduce((count, name) => count + autoUpdater.listenerCount(name), 0);
  const timerCount = vi.getTimerCount();

  first.webContents.send.mockImplementation(() => { throw new Error("window destroyed"); });
  first.webContents.send.mockClear();
  const reopened = page(LOCAL);
  rule.show(reopened);
  updater.attachUpdaterWindow(rule.window);

  await handlers.get("update:check")(reopened.event);
  await settle();

  expect(first.webContents.send).not.toHaveBeenCalled();
  expect(reopened.webContents.send.mock.calls.map(([, state]) => state.status))
    .toEqual(["checking", "downloading", "downloading", ...(process.platform === "darwin" ? ["preparing"] : []), "downloaded"]);
  expect(autoUpdater.eventNames().reduce((count, name) => count + autoUpdater.listenerCount(name), 0)).toBe(listenerCount);
  expect(vi.getTimerCount()).toBe(timerCount);
});

it("a server's page the window shows may ask for the app's own update: it learns only what was done, and nothing restarts unless the person says so", async () => {
  const rule = mainRule();
  const other = page(OTHER);
  rule.show(other, "vps");
  expect(rule.serverPage(other.event)).toBe(OTHER);
  expect(rule.serverPage({ sender: other.webContents, senderFrame: { url: `${CLOUD}/` } })).toBeNull();
  expect(rule.serverPage({ sender: page(OTHER).webContents, senderFrame: { url: `${OTHER}/` } })).toBeNull();
  const answers = [];
  const confirmRestart = vi.fn(async (version) => { answers.push(version); return answers.length > 1; });
  const { updater, autoUpdater, handlers } = await load(rule.pageAllowed, rule.serverPage, confirmRestart);
  const ask = handlers.get("update:for-server-page");
  await expect(Promise.resolve().then(() => ask({ sender: page(OTHER).webContents, senderFrame: { url: `${OTHER}/` } }))).rejects.toThrow(/only available/);
  expect(await ask(other.event)).toBe("unavailable");
  updater.attachUpdaterWindow(rule.window);
  updater.startUpdater();
  // Checked and downloaded at the page's request; the person said Not now. Five asks at once open one dialog, which
  // names the asking server.
  vi.advanceTimersByTime(updater.SERVER_PAGE_ASK_COOLDOWN_MS);
  expect(await Promise.all([1, 2, 3, 4, 5].map(() => ask(other.event)))).toEqual(["later", "later", "later", "later", "later"]);
  expect(confirmRestart).toHaveBeenCalledTimes(1);
  expect(confirmRestart).toHaveBeenCalledWith("2.0.0", OTHER);
  expect(await ask(other.event)).toBe("later");
  expect(confirmRestart).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(updater.SERVER_PAGE_ASK_COOLDOWN_MS);
  expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  await settle();
  // Not the updater's state: the page never hears it, only what its own request did.
  expect(other.webContents.send).not.toHaveBeenCalled();
  expect(await ask(other.event)).toBe("installing");
  expect(confirmRestart).toHaveBeenLastCalledWith("2.0.0", OTHER);
  expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
});
