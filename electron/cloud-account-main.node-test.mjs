import assert from "node:assert/strict";
import test from "node:test";

import { createCloudMainCoordinator } from "./cloud-account-main.mjs";
import localOrigin from "./local-origin.cjs";
import environments from "./environments.cjs";
import nativeText from "./native-text.cjs";

const ORIGIN = "http://127.0.0.1:48995";
const CLOUD_ORIGIN = "https://omb-c-1.fly.dev";

function makeWindow({ loading = false, local = true, destroyed = false, focused = false } = {}) {
  const sent = [];
  const loaded = [];
  const frame = { url: local ? `${ORIGIN}/` : "https://remote.example.test/" };
  const webContents = {
    mainFrame: frame,
    isLoadingMainFrame: () => loading,
    send: (...args) => sent.push(args),
  };
  return {
    webContents,
    sent,
    loaded,
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    loadURL: async (url) => { loaded.push(url); },
  };
}

function makeHarness(overrides = {}) {
  let serverReady = overrides.serverReady ?? true;
  let desktopRemoteAccess = overrides.desktopRemoteAccess ?? null;
  let environmentsState = overrides.environmentsState ?? { activeId: "local", environments: [] };
  let mainWindow = overrides.mainWindow === undefined ? makeWindow() : overrides.mainWindow;
  let homeCloudOrigin = overrides.homeCloudOrigin ?? null;
  let homeKind = overrides.homeKind ?? "computer";
  let cloudAccount = overrides.cloudAccount ?? {
    homeTarget: () => ({ origin: CLOUD_ORIGIN }),
    state: () => ({ status: "connected", entitlement: { plan: "pro", status: "active" }, teams: [{ id: "t1", name: "Acme" }] }),
    refresh: async () => {},
    checkoutDone: () => {},
    offer: async () => ({ plans: [{ tier: "pro" }] }),
    checkout: async (...args) => { calls.push(["checkout", ...args]); return { outcome: "opened" }; },
    cancelPlan: (survey) => { calls.push(["cancelPlan", survey]); return { outcome: "cancelled" }; },
    keepPlan: () => { calls.push(["keepPlan"]); return { outcome: "kept" }; },
    begin: () => { calls.push(["begin"]); return { status: "connecting" }; },
    signInAgain: () => ({ status: "connecting" }),
    reopen: () => ({ status: "connecting" }),
    cancel: () => ({ status: "signed-out" }),
    openDashboard: () => ({}),
    resetSaved: () => ({}),
  };

  const calls = [];
  const persisted = [];
  const shownHomes = [];
  const createdWindows = [];
  const activated = [];
  let menuRefreshes = 0;

  const coordinator = createCloudMainCoordinator({
    app: { isPackaged: overrides.isPackaged ?? true },
    nativeImage: { createFromDataURL: () => ({ icon: true }) },
    Notification: class FakeNotification {
      static isSupported() { return false; }
    },
    fetchImpl: overrides.fetchImpl ?? (async () => new Response(JSON.stringify({ source: "default" }), { status: 200 })),
    getServerPort: () => 48995,
    isServerReady: () => serverReady,
    getDesktopRemoteAccess: () => desktopRemoteAccess,
    getCloudAccount: () => cloudAccount,
    ensureCloudAccount: () => cloudAccount,
    cloudAccountRestored: async () => { calls.push(["restored"]); },
    getAccounts: () => ({ signOutActive: () => { calls.push(["signOutActive"]); return { status: "signed-out" }; } }),
    getEnvironmentsState: () => environmentsState,
    getRememberedHome: () => overrides.rememberedHome ?? null,
    getMainWindow: () => mainWindow,
    createWindow: (opts) => {
      const created = makeWindow({ loading: true });
      createdWindows.push({ opts, win: created });
      mainWindow = created;
      return created;
    },
    getDesktopTray: () => null,
    appWindows: () => (mainWindow ? [mainWindow] : []),
    activateExistingWindow: (wins) => { activated.push(wins.length); },
    activeRemote: environments.activeRemote,
    withActive: environments.withActive,
    persistEnvironments: (next) => { environmentsState = next; persisted.push(next); },
    LOCAL_ID: environments.LOCAL_ID,
    senderIsLocal: (event) => event.sender.mainFrame.url.startsWith(`${ORIGIN}/`),
    rendererOrigin: () => ORIGIN,
    nativeText: nativeText.englishText,
    nativeT: nativeText.englishText.t,
    workspaceMenuAction: (fn) => fn(),
    refreshApplicationMenu: () => { menuRefreshes += 1; },
    getHomeWindow: () => ({
      cloudOrigin: () => homeCloudOrigin,
      refresh: async () => ({ kind: homeKind }),
      cancel: () => { calls.push(["homeCancel"]); },
    }),
    showHome: async (opts) => { shownHomes.push(opts); },
    connectCloudHome: async (mode) => { calls.push(["connectCloudHome", mode ?? null]); return { status: "connected" }; },
    getCloudBuy: () => ({ sheetOpen: () => false }),
    getCloudLook: () => ({ current: () => ({ name: "My Cloud" }) }),
  });

  return {
    coordinator,
    calls,
    persisted,
    shownHomes,
    createdWindows,
    activated,
    getMainWindow: () => mainWindow,
    setMainWindow: (w) => { mainWindow = w; },
    setServerReady: (v) => { serverReady = v; },
    setRemoteAccess: (v) => { desktopRemoteAccess = v; },
    setEnvironments: (v) => { environmentsState = v; },
    setHomeCloudOrigin: (v) => { homeCloudOrigin = v; },
    setHomeKind: (v) => { homeKind = v; },
    setCloudAccount: (v) => { cloudAccount = v; },
    getMenuRefreshes: () => menuRefreshes,
  };
}

test("readOfferBrand / offersReady caches brand source and deduplicates menu refreshes", async () => {
  let fetches = 0;
  const h = makeHarness({
    fetchImpl: async (url) => {
      fetches += 1;
      assert.equal(url, "http://127.0.0.1:48995/api/brand");
      return new Response(JSON.stringify({ source: "default" }), { status: 200 });
    },
  });

  assert.equal(h.coordinator.offersAllowed(), false);
  assert.equal(await h.coordinator.offersReady(), true);
  assert.equal(fetches, 1);
  assert.equal(h.getMenuRefreshes(), 1);
  // Cached: second call does not re-fetch.
  assert.equal(await h.coordinator.offersReady(), true);
  assert.equal(fetches, 1);

  // refreshMenus deduplicates identical keys.
  h.coordinator.refreshMenus();
  const countAfterFirst = h.getMenuRefreshes();
  h.coordinator.refreshMenus();
  assert.equal(h.getMenuRefreshes(), countAfterFirst);

  // File-branded builds disable Cloud offers.
  const branded = makeHarness({
    fetchImpl: async () => new Response(JSON.stringify({ source: "file" }), { status: 200 }),
  });
  assert.equal(await branded.coordinator.offersReady(), false);
  assert.equal(branded.coordinator.menuOptions().onAddCloud, undefined);
});

test("openAdd switches back from remote, sends settings action on local page, and loads URL when loading", async () => {
  const h = makeHarness({
    environmentsState: { activeId: "r1", environments: [{ id: "r1", kind: "remote", origin: "https://r1.test", name: "R1" }] },
  });
  // Before brand probe, openAdd is a no-op.
  await h.coordinator.openAdd("app_menu");
  assert.equal(h.calls.length, 0);

  await h.coordinator.offersReady();
  await h.coordinator.openAdd("app_howto");
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].activeId, "local");
  assert.deepEqual(h.getMainWindow().sent, [["app:open-settings", "cloud-add-howto"]]);

  // When no window exists, creates one with deferNavigation and loads query URL.
  h.setMainWindow(null);
  await h.coordinator.openAdd("app_menu");
  assert.equal(h.createdWindows.length, 1);
  assert.deepEqual(h.createdWindows[0].opts, { deferNavigation: true });
  assert.deepEqual(h.createdWindows[0].win.loaded, [`${ORIGIN}/?desktop-settings=cloud-add`]);
});

test("openEntry validates packaged/remote/server guards, honors homeWindow and already-showing cloud", async () => {
  const unpackaged = makeHarness({ isPackaged: false });
  await assert.rejects(unpackaged.coordinator.openEntry(), /installed desktop app/);

  const remote = makeHarness({ desktopRemoteAccess: { endpoint: "https://x.test" } });
  await assert.rejects(remote.coordinator.openEntry(), /connected to another computer/);

  const notReady = makeHarness({ serverReady: false });
  await assert.rejects(notReady.coordinator.openEntry(), /installation is unavailable/);

  // Non-computer home opens Cloud home directly.
  const cloudHome = makeHarness({ homeKind: "cloud" });
  assert.equal(await cloudHome.coordinator.openEntry(), true);
  assert.deepEqual(cloudHome.shownHomes, [{ place: "cloud" }]);

  // Already viewing active My Cloud stays on it without navigating away.
  const showing = makeHarness({
    environmentsState: { activeId: "c1", environments: [{ id: "c1", kind: "remote", origin: CLOUD_ORIGIN, name: "My Cloud" }] },
  });
  assert.equal(await showing.coordinator.openEntry(), true);
  assert.equal(showing.persisted.length, 0);
  assert.equal(showing.getMainWindow().sent.length, 0);

  // Computer mode opens settings sheet on local page.
  const local = makeHarness();
  assert.equal(await local.coordinator.openEntry(), true);
  assert.deepEqual(local.getMainWindow().sent, [["app:open-settings", "cloud"]]);
});

test("openSettings handles cloud-home vs local-window paths cleanly", async () => {
  const h = makeHarness({ homeCloudOrigin: CLOUD_ORIGIN });
  await h.coordinator.openSettings();
  assert.deepEqual(h.shownHomes, [{ place: "cloud" }]);
  assert.deepEqual(h.getMainWindow().sent, [["app:open-settings", "cloud-settings"]]);

  const local = makeHarness({
    environmentsState: { activeId: "r1", environments: [{ id: "r1", kind: "remote", origin: "https://r1.test", name: "R1" }] },
    mainWindow: makeWindow({ loading: true }),
  });
  await local.coordinator.openSettings();
  assert.equal(local.persisted[0].activeId, "local");
  assert.deepEqual(local.getMainWindow().loaded, [`${ORIGIN}/?desktop-settings=cloud-settings`]);
});

test("installIpc wires all cloud-account:* channels with localWorkspaceOnly and validates checkout/openTeam", async () => {
  localOrigin.setLocalOrigin(ORIGIN);
  const h = makeHarness();
  await h.coordinator.offersReady();
  const handlers = new Map();
  const mainWin = h.getMainWindow();
  const localWorkspaceOnly = (ch, fn) => localOrigin.localOnly(ch, (event, ...args) => {
    if (!environments.workspaceSenderAllowed(event, mainWin.webContents, { activeId: "local", environments: [] }, ORIGIN)) {
      throw new Error("These controls are only available in the main desktop window");
    }
    return fn(event, ...args);
  });
  h.coordinator.installIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    localWorkspaceOnly,
  });

  const page = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  const bad = { sender: mainWin.webContents, senderFrame: { url: "https://evil.test/" } };

  assert.throws(() => handlers.get("cloud-account:state")(bad), /only available/);
  await handlers.get("cloud-account:signOut")(page);
  await handlers.get("cloud-account:connectHome")(page);
  await handlers.get("cloud-account:connectHomeForPhone")(page);
  await handlers.get("cloud-account:checkout")(page, "pro", "app_card");
  await assert.rejects(handlers.get("cloud-account:checkout")(page, "unknown", "app_card"), /Choose a plan/);
  await assert.rejects(handlers.get("cloud-account:checkout")(page, "pro", "evil_source"), /Choose a plan/);
  await handlers.get("cloud-account:openTeam")(page, "t1");
  await assert.rejects(handlers.get("cloud-account:openTeam")(page, "missing"), /not in that team/);
  await handlers.get("cloud-account:cancelPlan")(page, { answer: "price" });
  await handlers.get("cloud-account:keepPlan")(page);

  assert.deepEqual(h.shownHomes, [{ place: { team: "t1", name: "Acme" } }]);
  assert.deepEqual(h.calls, [
    ["signOutActive"],
    ["connectCloudHome", null],
    ["connectCloudHome", "phone"],
    ["checkout", "pro", "app_card"],
    ["homeCancel"],
    ["cancelPlan", { answer: "price" }],
    ["keepPlan"],
  ]);
});
