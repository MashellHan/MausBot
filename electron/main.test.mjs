import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCompanionCoordinator, installationDisplayName } from "./companion-main.mjs";
import { createCompanyBackupCoordinator } from "./company-backup-main.mjs";

const LOCAL_ID = "local";
const MAIN_SOURCE = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const tempDirs = [];

function makeTempDir(prefix = "omb-main-test-") {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sliceMain(startMarker, endMarker, { includeEnd = false } = {}) {
  const start = MAIN_SOURCE.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = MAIN_SOURCE.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return MAIN_SOURCE.slice(start, includeEnd ? end + endMarker.length : end);
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("electron/main.mjs page delivery and origin recovery", () => {
  function loadDelivery({
    homeOrigin = null,
    localOrigin = "http://127.0.0.1:8799",
    activeIsRemote = false,
    pendingPackage = null,
    pendingChat = null,
  } = {}) {
    const showHome = vi.fn(async () => {});
    const switchEnvironment = vi.fn(async () => {});
    const workspaceMenuAction = vi.fn((fn) => fn());
    const context = vm.createContext({
      LOCAL_ID,
      mainWindow: null,
      pendingPackageInstallUrl: pendingPackage,
      pendingChatLink: pendingChat,
      homeWindow: { cloudOrigin: () => homeOrigin },
      rendererOrigin: () => localOrigin,
      environmentsState: { environments: [], activeId: LOCAL_ID },
      activeRemote: () => activeIsRemote,
      showHome,
      workspaceMenuAction,
      switchEnvironment,
      URL,
    });
    const code = sliceMain("function sendToPage(", "\nlet openWindowForLink = null;");
    vm.runInContext(code, context);
    return {
      sendToPage: vm.runInContext("sendToPage", context),
      deliverPackageInstall: vm.runInContext("deliverPackageInstall", context),
      deliverChatLink: vm.runInContext("deliverChatLink", context),
      showHome,
      switchEnvironment,
    };
  }

  it("refuses destroyed or loading windows and delivers only to matching local or cloud origins", () => {
    const sent = [];
    const { sendToPage, deliverPackageInstall, deliverChatLink } = loadDelivery({
      pendingPackage: "openmausbot://package/demo",
      pendingChat: "openmausbot://chat/c1",
    });

    expect(sendToPage(null, "package:install", "x")).toBe(false);
    expect(sendToPage({ isDestroyed: () => true, webContents: { isLoadingMainFrame: () => false } }, "a", "b")).toBe(false);
    expect(sendToPage({ isDestroyed: () => false, webContents: { isLoadingMainFrame: () => true } }, "a", "b")).toBe(false);

    const localWin = {
      isDestroyed: () => false,
      webContents: {
        isLoadingMainFrame: () => false,
        getURL: () => "http://127.0.0.1:8799/chat",
        send: (channel, value) => sent.push([channel, value]),
      },
    };
    deliverPackageInstall(localWin);
    deliverPackageInstall(localWin);
    deliverChatLink(localWin);
    deliverChatLink(localWin);

    expect(sent).toEqual([
      ["package:install", "openmausbot://package/demo"],
      ["chat:open", "openmausbot://chat/c1"],
    ]);
  });

  it("recovers mismatched origins to Cloud home or local environment instead of delivering cross-origin", () => {
    const cloudHarness = loadDelivery({
      homeOrigin: "https://home.openmausbot.test",
      pendingPackage: "openmausbot://package/demo",
    });
    const wrongWin = {
      isDestroyed: () => false,
      webContents: {
        isLoadingMainFrame: () => false,
        getURL: () => "https://other.example.test/chat",
        send: vi.fn(),
      },
    };
    cloudHarness.deliverPackageInstall(wrongWin);
    expect(wrongWin.webContents.send).not.toHaveBeenCalled();
    expect(cloudHarness.showHome).toHaveBeenCalledWith({ place: "cloud" });

    const localHarness = loadDelivery({ activeIsRemote: true, pendingChat: "openmausbot://chat/c2" });
    localHarness.deliverChatLink(wrongWin);
    expect(wrongWin.webContents.send).not.toHaveBeenCalled();
    expect(localHarness.switchEnvironment).toHaveBeenCalledWith(LOCAL_ID);
  });
});

describe("electron/main.mjs data dir and utility server shutdown", () => {
  function loadServerLifecycle({ env = {}, home = "/home/tester" } = {}) {
    const utilityServerExits = new WeakMap();
    const context = vm.createContext({
      process: { env },
      path,
      app: { getPath: () => home },
      UTILITY_SERVER_STOP_TIMEOUT_MS: 50,
      utilityServerExits,
      Promise,
      setTimeout,
      clearTimeout,
    });
    const code = sliceMain("function desktopDataDir()", "\nlet companionE2E = null;");
    vm.runInContext(code, context);
    return {
      desktopDataDir: vm.runInContext("desktopDataDir", context),
      stopUtilityServer: vm.runInContext("stopUtilityServer", context),
      utilityServerExits,
    };
  }

  it("falls back to ~/.openmausbot when OMB_DATA_DIR is empty or unset", () => {
    expect(loadServerLifecycle({ env: { OMB_DATA_DIR: "" }, home: "/Users/test" }).desktopDataDir()).toBe(
      path.join("/Users/test", ".openmausbot"),
    );
    expect(loadServerLifecycle({ env: { OMB_DATA_DIR: "/custom/data" }, home: "/Users/test" }).desktopDataDir()).toBe(
      "/custom/data",
    );
  });

  it("handles null, untracked, exiting, and timed-out utility server processes", async () => {
    const { stopUtilityServer, utilityServerExits } = loadServerLifecycle();
    expect(await stopUtilityServer(null)).toBe(true);
    expect(await stopUtilityServer({ kill: vi.fn() })).toBe(false);

    let resolveExit;
    const exitingProc = {
      kill: vi.fn(() => resolveExit()),
    };
    utilityServerExits.set(exitingProc, new Promise((resolve) => { resolveExit = resolve; }));
    expect(await stopUtilityServer(exitingProc, 50)).toBe(true);
    expect(exitingProc.kill).toHaveBeenCalledTimes(1);

    const stalledProc = { kill: vi.fn() };
    utilityServerExits.set(stalledProc, new Promise(() => {}));
    expect(await stopUtilityServer(stalledProc, 15)).toBe(false);
    expect(stalledProc.kill).toHaveBeenCalledTimes(1);
  });
});

describe("electron/main.mjs credential storage, migration, and serialized updates", () => {
  function loadCredentialSlice({
    sessionOnly = false,
    privateFile = false,
    dataDir,
    userDataDir,
    readResult = { status: "ok", credentials: {} },
    asyncEncryptionAvailable = true,
    safeStorageThrowsOnEncrypt = false,
  } = {}) {
    const logs = [];
    const phoneSync = vi.fn();
    const privateWrite = vi.fn(async () => {});
    const readSecureCredentials = vi.fn(async () => readResult);
    const context = vm.createContext({
      fs,
      path,
      process: { pid: 4242, env: { OMB_DATA_DIR: dataDir } },
      app: { getPath: () => userDataDir },
      CREDENTIALS_FILE: path.join(userDataDir, "credentials.bin"),
      SESSION_CREDENTIALS: sessionOnly,
      PRIVATE_FILE_CREDENTIALS: privateFile,
      privateWorkspaceCredentials: {
        read: vi.fn(async () => {
          throw new Error("corrupt private store");
        }),
        write: privateWrite,
      },
      readSecureCredentials,
      safeStorage: {
        isAsyncEncryptionAvailable: vi.fn(async () => asyncEncryptionAvailable),
        encryptStringAsync: vi.fn(async (plain) => {
          if (safeStorageThrowsOnEncrypt) throw new Error("encrypt error");
          return Buffer.from(`enc:${plain}`, "utf8");
        }),
        decryptStringAsync: vi.fn(async (buf) => buf.toString("utf8").replace(/^enc:/, "")),
      },
      slog: (msg) => logs.push(msg),
      desktopDataDir: () => dataDir,
      secureCredentials: {},
      secureCredentialState: null,
      phonePushAccess: { sync: phoneSync },
      Promise,
      Object,
      JSON,
      Error,
      setTimeout,
    });

    const loadSaveAndMigrate = sliceMain(
      "let credentialStoreUnavailable = false;",
      "\nasync function secureWorkspaceConfig()",
    );
    const updateHook = sliceMain(
      "export async function updateSecureCredentialDocument(",
      "\nconst companion = createCompanionCoordinator(",
    ).replace("export async function updateSecureCredentialDocument(", "async function updateSecureCredentialDocument(");

    vm.runInContext(`${loadSaveAndMigrate}\n${updateHook}`, context);
    return {
      context,
      logs,
      phoneSync,
      privateWrite,
      readSecureCredentials,
      loadSecureCredentials: vm.runInContext("loadSecureCredentials", context),
      saveSecureCredentials: vm.runInContext("saveSecureCredentials", context),
      secureComposioConfig: vm.runInContext("secureComposioConfig", context),
      updateSecureCredentialDocument: vm.runInContext("updateSecureCredentialDocument", context),
      setSecureCredentialState: (state) => {
        context.secureCredentialState = state;
      },
    };
  }

  it("short-circuits in session mode and blocks writes when the credential store could not be read", async () => {
    const dir = makeTempDir();
    const sessionHarness = loadCredentialSlice({ sessionOnly: true, dataDir: dir, userDataDir: dir });
    expect(await sessionHarness.loadSecureCredentials()).toEqual({});
    await sessionHarness.saveSecureCredentials({ token: "ignored" });
    expect(sessionHarness.readSecureCredentials).not.toHaveBeenCalled();

    const unreadHarness = loadCredentialSlice({
      dataDir: dir,
      userDataDir: dir,
      readResult: { status: "unavailable", credentials: {}, error: "keychain locked" },
    });
    expect(await unreadHarness.loadSecureCredentials()).toEqual({});
    expect(unreadHarness.logs[0]).toContain("keychain locked");
    await expect(unreadHarness.saveSecureCredentials({ token: "overwrite-attempt" })).rejects.toThrow(
      "The desktop credential store could not be read this launch",
    );
  });

  it("refuses save when OS encryption is unavailable and writes mode-0600 atomic files when available", async () => {
    const dir = makeTempDir();
    const noEnc = loadCredentialSlice({ dataDir: dir, userDataDir: dir, asyncEncryptionAvailable: false });
    await expect(noEnc.saveSecureCredentials({ secret: "abc" })).rejects.toThrow(
      "The operating-system credential store is unavailable",
    );

    const userDataDir = path.join(dir, "userdata");
    const enc = loadCredentialSlice({ dataDir: dir, userDataDir });
    await enc.saveSecureCredentials({ composioApiKey: "ak_live_123" });
    const credPath = path.join(userDataDir, "credentials.bin");
    expect(readFileSync(credPath, "utf8")).toBe('enc:{"composioApiKey":"ak_live_123"}');
    if (process.platform !== "win32") expect(lstatSync(credPath).mode & 0o777).toBe(0o600);
  });

  it("migrates ak_ composio keys to secure storage and removes plaintext legacy fields", async () => {
    const dataDir = makeTempDir();
    const userDataDir = path.join(dataDir, "userdata");
    const configPath = path.join(dataDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        composio: {
          apiKey: "  ak_secret_key_999  ",
          key: "legacy-key",
          url: "https://legacy.invalid",
          keepSetting: true,
        },
      }),
    );

    const harness = loadCredentialSlice({ dataDir, userDataDir });
    await harness.secureComposioConfig();

    const migrated = JSON.parse(readFileSync(configPath, "utf8"));
    expect(migrated).toEqual({
      composio: {
        apiKey: "",
        keepSetting: true,
      },
    });
    expect(readFileSync(path.join(userDataDir, "credentials.bin"), "utf8")).toBe(
      'enc:{"composioApiKey":"ak_secret_key_999"}',
    );
  });

  it("enforces readiness and always syncs secureCredentials + phonePushAccess in updateSecureCredentialDocument", async () => {
    const dir = makeTempDir();
    const harness = loadCredentialSlice({ dataDir: dir, userDataDir: dir });

    await expect(harness.updateSecureCredentialDocument((doc) => doc)).rejects.toThrow(
      "Secure credentials are not ready",
    );

    let stored = { a: 1 };
    harness.setSecureCredentialState({
      read: () => stored,
      update: async (derive) => {
        stored = derive(stored);
        return stored;
      },
    });
    expect(await harness.updateSecureCredentialDocument((doc) => ({ ...doc, b: 2 }))).toEqual({ a: 1, b: 2 });
    expect(harness.phoneSync).toHaveBeenCalledTimes(1);

    stored = { a: 99 };
    harness.setSecureCredentialState({
      read: () => stored,
      update: async () => {
        throw new Error("disk full");
      },
    });
    await expect(harness.updateSecureCredentialDocument((doc) => doc)).rejects.toThrow("disk full");
    expect(harness.phoneSync).toHaveBeenCalledTimes(2);
  });
});

describe("electron/main.mjs companion state and hostname display", () => {
  function loadStatusHelpers({ connectorStatus = null, persistedAccess = null, hostname = "MyMac" } = {}) {
    const coordinator = createCompanionCoordinator({
      app: { isPackaged: true, getAppPath: () => "/tmp", getPath: () => "/tmp", getVersion: () => "1.0.0" },
      hostnameImpl: () => hostname,
      powerSaveBlocker: { start: () => 1, isStarted: () => false, stop: () => {} },
      getServerPort: () => 8799,
      getServerProc: () => null,
      getCompanionMutationToken: () => "mut",
      readSecureCredentials: () => ({}),
      getLatestSecureCredentials: () => ({}),
      updateSecureCredentialDocument: async () => {},
      getCompanionE2E: () => null,
      getTailnetShare: () => ({ state: () => ({}), apply: async () => {} }),
      getPhoneLinkRoutes: () => ({ touched: () => {} }),
      managedRemoteAccessRefusal: () => null,
      log: () => {},
      managedCompanionTunnelAccess: () => persistedAccess,
      resolveCloudflaredBinary: () => "/tmp/cloudflared",
      resolveManagedCompanionGuardian: () => "/tmp/guardian.mjs",
      createManagedCompanionTunnel: () => ({ getStatus: () => connectorStatus }),
    });
    if (connectorStatus) coordinator.ensureManagedConnector();
    return {
      publicManagedCompanionState: coordinator.publicManagedState,
      installationDisplayName: () => installationDisplayName(() => hostname),
    };
  }

  it("exposes live connector state or persisted stopped/unconfigured fallback", () => {
    expect(loadStatusHelpers().publicManagedCompanionState()).toEqual({
      status: "unconfigured",
      configured: false,
      ready: false,
    });
    expect(
      loadStatusHelpers({ persistedAccess: { endpoint: "https://relay.example.test" } }).publicManagedCompanionState(),
    ).toEqual({
      status: "stopped",
      configured: true,
      ready: false,
      url: "https://relay.example.test",
    });
    expect(
      loadStatusHelpers({
        connectorStatus: {
          status: "retrying",
          configured: true,
          ready: false,
          endpoint: "https://relay.example.test",
          retryInMs: 3000,
          error: "timeout",
        },
      }).publicManagedCompanionState(),
    ).toEqual({
      status: "retrying",
      configured: true,
      ready: false,
      url: "https://relay.example.test",
      retryInMs: 3000,
      error: "timeout",
    });
  });

  it("strips control characters, caps at 80 chars, and falls back when empty", () => {
    expect(loadStatusHelpers({ hostname: "  \u0000Studio\u0007-Mac\u007f  " }).installationDisplayName()).toBe(
      "Studio-Mac",
    );
    expect(loadStatusHelpers({ hostname: "\u0000\u001f\u007f   " }).installationDisplayName()).toBe(
      "This computer",
    );
    expect(loadStatusHelpers({ hostname: "x".repeat(120) }).installationDisplayName()).toHaveLength(80);
  });
});

describe("electron/main.mjs company backup IPC and loopback request guards", () => {
  function loadBackupGuards({
    localOrigin = "http://127.0.0.1:8799",
    serverProc = { pid: 10 },
    serverReady = true,
    desktopShutdownStarted = false,
    desktopRemoteAccess = null,
    scope = { key: "k1", generation: 1 },
    fetchFn = vi.fn(async () => ({ ok: true })),
  } = {}) {
    const context = {
      serverProc,
      serverReady,
      desktopShutdownStarted,
      desktopRemoteAccess,
      mainWindow: null,
      environmentsState: { environments: [], activeId: LOCAL_ID },
    };
    const coordinator = createCompanyBackupCoordinator({
      app: { getPath: () => "/tmp", getVersion: () => "0.0.0" },
      fetchImpl: fetchFn,
      desktopDataDir: () => "/tmp",
      getManagedDesktop: () => ({
        connection: () => (scope ? { portalOrigin: "https://company.test", organizationId: "org", email: "user@test", expiresAt: Date.now() + 60_000 } : null),
        state: () => (scope ? { status: "connected", cloudBackups: true } : { status: "signed-out" }),
        backupGeneration: () => scope?.generation ?? 0,
      }),
      ensureManagedDesktop: () => { throw new Error("unused"); },
      getServerProc: () => context.serverProc,
      isServerReady: () => context.serverReady,
      getServerPort: () => 8799,
      getDesktopRemoteAccess: () => context.desktopRemoteAccess,
      isDesktopShutdownStarted: () => context.desktopShutdownStarted,
      getMainWindow: () => context.mainWindow,
      getEnvironmentsState: () => context.environmentsState,
      rendererOrigin: () => localOrigin,
      activeEnvironment: () => null,
      activeRemote: () => null,
      workspaceSenderAllowed: (event, contents, _state, origin) =>
        Boolean(contents && event?.sender === contents && event?.senderFrame === contents.mainFrame && String(event.senderFrame?.url ?? "").startsWith(`${origin}/`)),
      desktopMutationHeader: "x-openmausbot-desktop-mutation",
      desktopMutationToken: "secret-desktop-token",
    });
    return {
      context,
      coordinator,
      fetchFn,
      receiveCompanyBackupClientState: coordinator.receiveClientState,
      localBackupRequest: coordinator.localRequest,
    };
  }

  it("enforces strict workspace backup route allowlist and injects mutation header", async () => {
    const proc = { pid: 10 };
    const fetchFn = vi.fn(async () => ({ ok: true }));
    const { localBackupRequest } = loadBackupGuards({ serverProc: proc, fetchFn });

    expect(() => localBackupRequest(null, "/api/workspace-backup/status")).toThrow();
    expect(() => localBackupRequest({ pid: 999 }, "/api/workspace-backup/status")).toThrow();
    expect(() => localBackupRequest(proc, "/api/config")).toThrow();
    expect(() => localBackupRequest(proc, "/api/workspace-backup/download/../secrets")).toThrow();
    expect(() => localBackupRequest(proc, "/api/workspace-backup/status?x=1")).toThrow();

    await localBackupRequest(proc, "/api/workspace-backup/download/backup_01-ok", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    expect(fetchFn).toHaveBeenCalledWith("http://127.0.0.1:8799/api/workspace-backup/download/backup_01-ok", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        "content-type": "application/json",
        "x-openmausbot-desktop-mutation": "secret-desktop-token",
      },
    });
  });

  it("validates sender, shape, and 2 MiB size limit in receiveCompanyBackupClientState", () => {
    const proc = { pid: 10 };
    const mainFrame = { url: "http://127.0.0.1:8799/chat" };
    const contents = { mainFrame };
    const win = { isDestroyed: () => false, webContents: contents };
    const finish = vi.fn();

    const harness = loadBackupGuards({ serverProc: proc });
    harness.context.mainWindow = win;
    const expectedScope = harness.coordinator.scope();
    harness.coordinator.setClientStateRequestForTest({
      requestId: "req-1",
      win,
      contents,
      frame: mainFrame,
      url: mainFrame.url,
      scope: expectedScope,
      proc,
      finish,
    });

    // Wrong frame/sender is silently ignored without resolving pending request
    harness.receiveCompanyBackupClientState(
      { sender: contents, senderFrame: { url: "http://evil.invalid" } },
      { requestId: "req-1", clientState: { theme: "light" } },
    );
    expect(finish).not.toHaveBeenCalled();

    // Non-string entry values reject with workspace_busy
    harness.receiveCompanyBackupClientState(
      { sender: contents, senderFrame: mainFrame },
      { requestId: "req-1", clientState: { bad: 123 } },
    );
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish.mock.calls[0][0]).toMatchObject({ code: "workspace_busy" });

    // Oversized (> 2 MiB) payload rejects with workspace_busy
    finish.mockClear();
    harness.receiveCompanyBackupClientState(
      { sender: contents, senderFrame: mainFrame },
      { requestId: "req-1", clientState: { huge: "a".repeat(2 * 1024 * 1024 + 10) } },
    );
    expect(finish.mock.calls[0][0]).toMatchObject({ code: "workspace_busy" });

    // Valid flat string map resolves cleanly
    finish.mockClear();
    harness.receiveCompanyBackupClientState(
      { sender: contents, senderFrame: mainFrame },
      { requestId: "req-1", clientState: { theme: "dark", sidebar: "open" } },
    );
    expect(finish).toHaveBeenCalledWith(null, { theme: "dark", sidebar: "open" });
  });
});

describe("electron/main.mjs local environment creation and purge symlink protection", () => {
  function loadEnvLifecycle({
    isPackaged = true,
    homeDir,
    dataDir,
    runningDataDir = null,
    localSwitchInFlight = false,
    initialState,
    browserSessionFetch = vi.fn(async () => ({ ok: true })),
    clearStorageData = vi.fn(async () => {}),
    uuidValues = ["12345678-aaaa-bbbb-cccc-111111111111", "87654321-aaaa-bbbb-cccc-222222222222"],
  }) {
    const logs = [];
    const navigateMainWindow = vi.fn();
    let uuidIdx = 0;
    const context = vm.createContext({
      fs,
      path,
      os: { homedir: () => homeDir },
      app: { isPackaged },
      randomUUID: () => uuidValues[uuidIdx++ % uuidValues.length],
      desktopDataDir: () => dataDir,
      runningDataDir,
      localSwitchInFlight,
      environmentsState: initialState ?? { environments: [], activeId: LOCAL_ID },
      withLocalEnvironment: (state, input, makeId) => ({
        ok: true,
        state: {
          ...state,
          environments: [...state.environments, { id: makeId(), kind: "local", name: input.name.trim(), dataDir: input.dataDir }],
        },
      }),
      withoutEnvironment: (state, id) => ({
        ...state,
        environments: state.environments.filter((entry) => entry.id !== id),
        activeId: state.activeId === id ? LOCAL_ID : state.activeId,
      }),
      persistEnvironments: (next) => {
        context.environmentsState = next;
      },
      activeOrigin: () => "http://127.0.0.1:8799",
      navigateMainWindow,
      sharingController: () => ({ forget: vi.fn() }),
      remoteMicrophoneRefused: new Set(),
      ownHome: null,
      browserSession: () => ({ fetch: browserSessionFetch, clearStorageData }),
      dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
      nativeT: (k) => k,
      slog: (m) => logs.push(m),
      AbortSignal,
    });
    const createCode = sliceMain("function createLocalEnvironment(", "\nconst organizationEntry = createOrganizationEntry(");
    const forgetCode = sliceMain("async function forgetEnvironment(", "\nfunction showContextMenu(");
    vm.runInContext(`${createCode}\n${forgetCode}`, context);
    return {
      context,
      logs,
      navigateMainWindow,
      browserSessionFetch,
      clearStorageData,
      createLocalEnvironment: vm.runInContext("createLocalEnvironment", context),
      forgetEnvironment: vm.runInContext("forgetEnvironment", context),
    };
  }

  it("validates packaged mode, names, reserved slugs, and normalized paths in createLocalEnvironment", () => {
    const root = makeTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(homeDir, ".openmausbot");
    mkdirSync(dataDir, { recursive: true });

    const devHarness = loadEnvLifecycle({ isPackaged: false, homeDir, dataDir });
    expect(devHarness.createLocalEnvironment("Work")).toMatchObject({ ok: false, error: "dev" });

    const prod = loadEnvLifecycle({ isPackaged: true, homeDir, dataDir });
    expect(prod.createLocalEnvironment("   ")).toMatchObject({ ok: false, error: "name" });
    expect(prod.createLocalEnvironment("Custom", "../escape")).toMatchObject({ ok: false, error: "path" });
    expect(prod.createLocalEnvironment("Custom", "/tmp/a//b")).toMatchObject({ ok: false, error: "path" });

    // Reserved slug "clean" must fall back to random UUID prefix instead of colliding with ~/.openmausbot-clean
    const createdClean = prod.createLocalEnvironment("Clean");
    expect(createdClean.ok).toBe(true);
    expect(createdClean.state.environments[0].dataDir).toBe(path.join(homeDir, ".openmausbot-12345678"));

    const createdWork = prod.createLocalEnvironment("Team Alpha");
    expect(createdWork.ok).toBe(true);
    expect(createdWork.state.environments[1].dataDir).toBe(path.join(homeDir, ".openmausbot-team-alpha"));
  });

  it("blocks active/busy purges, prevents symlink escapes into root dataDir, and purges valid directories", async () => {
    const root = makeTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(homeDir, ".openmausbot");
    const realExtraDir = path.join(homeDir, ".openmausbot-extra");
    const symlinkEscape = path.join(homeDir, ".openmausbot-escape");
    const nonPrefixedDir = path.join(homeDir, "custom-dir");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(realExtraDir, { recursive: true });
    mkdirSync(nonPrefixedDir, { recursive: true });
    writeFileSync(path.join(dataDir, "important.json"), "keep");
    writeFileSync(path.join(realExtraDir, "old.json"), "drop");
    writeFileSync(path.join(nonPrefixedDir, "user-files.txt"), "keep");
    symlinkSync(dataDir, symlinkEscape);

    const initialState = {
      activeId: "env-active",
      environments: [
        { id: "env-active", kind: "local", name: "Active", dataDir: path.join(homeDir, ".openmausbot-a") },
        { id: "env-escape", kind: "local", name: "Escape", dataDir: symlinkEscape },
        { id: "env-custom", kind: "local", name: "Custom", dataDir: nonPrefixedDir },
        { id: "env-extra", kind: "local", name: "Extra", dataDir: realExtraDir },
      ],
    };

    const busy = loadEnvLifecycle({ homeDir, dataDir, initialState, localSwitchInFlight: true });
    expect(await busy.forgetEnvironment("env-active", true, true)).toEqual({ ok: false, error: "active" });
    expect(await busy.forgetEnvironment("env-extra", true, true)).toEqual({ ok: false, error: "busy" });

    const harness = loadEnvLifecycle({ homeDir, dataDir, initialState });
    // Symlink resolving to root dataDir must NOT delete root dataDir
    expect(await harness.forgetEnvironment("env-escape", true, true)).toEqual({ ok: true });
    expect(readFileSync(path.join(dataDir, "important.json"), "utf8")).toBe("keep");
    expect(harness.logs.some((line) => line.includes("purge skipped"))).toBe(true);

    // Non-.openmausbot basename must NOT be recursively deleted
    expect(await harness.forgetEnvironment("env-custom", true, true)).toEqual({ ok: true });
    expect(readFileSync(path.join(nonPrefixedDir, "user-files.txt"), "utf8")).toBe("keep");

    // Safe .openmausbot-extra directory IS removed
    expect(await harness.forgetEnvironment("env-extra", true, true)).toEqual({ ok: true });
    expect(fs.existsSync(realExtraDir)).toBe(false);
  });

  it("logs out remote server and clears non-cookie site storage on confirmed forget", async () => {
    const root = makeTempDir();
    const harness = loadEnvLifecycle({
      homeDir: root,
      dataDir: path.join(root, ".openmausbot"),
      initialState: {
        activeId: "srv-1",
        environments: [{ id: "srv-1", kind: "remote", name: "Remote", origin: "https://srv.example.test" }],
      },
    });

    expect(await harness.forgetEnvironment("srv-1", false, true)).toEqual({ ok: true });
    expect(harness.navigateMainWindow).toHaveBeenCalledWith("http://127.0.0.1:8799");
    expect(harness.browserSessionFetch).toHaveBeenCalledWith(
      "https://srv.example.test/api/auth/logout",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    );
    expect(harness.clearStorageData).toHaveBeenCalledWith({
      origin: "https://srv.example.test",
      storages: ["localstorage", "indexdb", "serviceworkers", "cachestorage"],
    });
  });
});

describe("electron/main.mjs remote sender, relaunch, signal quit, and lease release", () => {
  function loadWindowAndShutdownHelpers() {
    const relaunch = vi.fn();
    const quit = vi.fn();
    const logs = [];
    const mainFrame = { id: "main-frame" };
    const mainWebContents = { mainFrame };
    const mainWindow = { isDestroyed: () => false, webContents: mainWebContents };
    const lease = { release: vi.fn() };

    const context = vm.createContext({
      desktopRemoteAccess: null,
      mainWindow,
      BrowserWindow: {
        fromWebContents: (wc) => (wc === mainWebContents ? mainWindow : null),
      },
      desktopShutdownStarted: false,
      signalQuitRequested: false,
      desktopDataDirLease: lease,
      app: { relaunch, quit },
      process: { argv: ["/Applications/MausBot", "--hidden"] },
      slog: (m) => logs.push(m),
      setTimeout: (fn) => {
        fn();
        return { unref: vi.fn() };
      },
      Error,
    });

    const remoteAndRelaunch = sliceMain("function publicDesktopRemoteState()", "\nipcMain.handle(\"desktop-remote:state\"");
    const signalQuit = sliceMain("const requestSignalQuit = () => {", "\nprocess.once(\"SIGINT\"");
    const releaseLease = sliceMain("function releaseDesktopDataDirLease() {", "\n// before-quit is too early");

    vm.runInContext(`${remoteAndRelaunch}\n${signalQuit}\n${releaseLease}`, context);
    return {
      context,
      relaunch,
      quit,
      logs,
      lease,
      mainWindow,
      mainFrame,
      mainWebContents,
      publicDesktopRemoteState: vm.runInContext("publicDesktopRemoteState", context),
      requireMainWindowSender: vm.runInContext("requireMainWindowSender", context),
      relaunchAfterDesktopRemoteChange: vm.runInContext("relaunchAfterDesktopRemoteChange", context),
      requestSignalQuit: vm.runInContext("requestSignalQuit", context),
      releaseDesktopDataDirLease: vm.runInContext("releaseDesktopDataDirLease", context),
    };
  }

  it("redacts desktop remote state and strictly checks main window + main frame sender", () => {
    const h = loadWindowAndShutdownHelpers();
    expect(h.publicDesktopRemoteState()).toEqual({ active: false });
    h.context.desktopRemoteAccess = {
      endpoint: "https://pair.example.test",
      serverName: "Office",
      deviceId: "dev-1",
      token: "never-expose",
    };
    expect(h.publicDesktopRemoteState()).toEqual({
      active: true,
      endpoint: "https://pair.example.test",
      serverName: "Office",
      deviceId: "dev-1",
    });

    expect(() => h.requireMainWindowSender({ sender: h.mainWebContents, senderFrame: h.mainFrame })).not.toThrow();
    expect(() => h.requireMainWindowSender({ sender: h.mainWebContents, senderFrame: { id: "iframe" } })).toThrow(
      "The desktop client window is unavailable",
    );
    expect(() => h.requireMainWindowSender({ sender: { mainFrame: h.mainFrame }, senderFrame: h.mainFrame })).toThrow(
      "The desktop client window is unavailable",
    );
  });

  it("deduplicates relaunch, deduplicates signal quit, and safely releases lease once", () => {
    const h = loadWindowAndShutdownHelpers();
    h.relaunchAfterDesktopRemoteChange();
    h.relaunchAfterDesktopRemoteChange();
    expect(h.relaunch).toHaveBeenCalledTimes(1);
    expect(h.relaunch).toHaveBeenCalledWith({ args: ["--hidden"] });
    expect(h.quit).toHaveBeenCalledTimes(1);

    h.requestSignalQuit();
    h.requestSignalQuit();
    expect(h.quit).toHaveBeenCalledTimes(2);

    h.releaseDesktopDataDirLease();
    h.releaseDesktopDataDirLease();
    expect(h.lease.release).toHaveBeenCalledTimes(1);

    const throwingLease = {
      release: vi.fn(() => {
        throw new Error("lock busy");
      }),
    };
    h.context.desktopDataDirLease = throwingLease;
    expect(() => h.releaseDesktopDataDirLease()).not.toThrow();
    expect(h.logs.some((line) => line.includes("lock busy"))).toBe(true);
  });
});
