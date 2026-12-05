import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createScreenWorkspaceController } from "./screen-workspace-main.mjs";

function makeWindow() {
  const win = new EventEmitter();
  win.destroyed = false;
  win.isDestroyed = () => win.destroyed;
  const webContents = new EventEmitter();
  webContents.sent = [];
  webContents.destroyed = false;
  webContents.isDestroyed = () => webContents.destroyed;
  webContents.send = (channel, payload) => webContents.sent.push([channel, payload]);
  win.webContents = webContents;
  return win;
}

function makeHarness(overrides = {}) {
  const win = overrides.win === undefined ? makeWindow() : overrides.win;
  const ipcHandlers = new Map();
  const ipcOnHandlers = new Map();
  const warnings = [];
  const errors = [];
  const createdManagers = [];
  let displayMediaHandler = null;
  let displayMediaOpts = null;

  const ipcMain = {
    handle: (channel, fn) => ipcHandlers.set(channel, fn),
    on: (channel, fn) => ipcOnHandlers.set(channel, fn),
  };
  const localOnly = (_channel, fn) => fn;
  const localOnlySync = (_channel, fn) => fn;

  const desktopCapturer = overrides.desktopCapturer ?? {
    getSources: async () => [{ id: "screen:1", display_id: "10", thumbnail: { toDataURL: () => "data:image/png;base64,abc" } }],
  };
  const screen = overrides.screen ?? {
    getPrimaryDisplay: () => ({ id: 10 }),
  };

  let currentWin = win;
  const controller = createScreenWorkspaceController({
    desktopCapabilities: overrides.desktopCapabilities ?? (() => ({
      host: { session: "x11" },
      screenPreview: { available: true },
    })),
    createDesktopWorkspaceManager: (opts) => {
      const calls = [];
      const manager = {
        opts,
        calls,
        open: (input) => { calls.push(["open", input]); return { opened: input }; },
        layout: (items) => { calls.push(["layout", items]); return true; },
        setInteractive: (contextId) => { calls.push(["setInteractive", contextId]); return contextId !== "deny"; },
        close: (contextId) => { calls.push(["close", contextId]); return true; },
        closeAll: () => { calls.push(["closeAll"]); },
      };
      createdManagers.push(manager);
      return manager;
    },
    createView: (opts) => ({ viewOpts: opts }),
    randomUUID: () => "11111111-2222-4333-8444-555555555555",
    platform: overrides.platform ?? "darwin",
    env: overrides.env ?? {},
    isPackaged: () => overrides.packaged ?? true,
    rendererOrigin: () => overrides.origin ?? "http://127.0.0.1:8799",
    mainWindow: () => currentWin,
    desktopCapturer,
    screen,
    consoleError: (...args) => errors.push(args),
    consoleWarn: (...args) => warnings.push(args),
  });

  controller.installIpc({ ipcMain, localOnly, localOnlySync });
  const browserSession = {
    setDisplayMediaRequestHandler: (fn, opts) => {
      displayMediaHandler = fn;
      displayMediaOpts = opts;
    },
  };

  return {
    controller,
    win,
    setMainWindow: (next) => { currentWin = next; },
    ipcHandlers,
    ipcOnHandlers,
    warnings,
    errors,
    createdManagers,
    browserSession,
    getDisplayMediaHandler: () => displayMediaHandler,
    getDisplayMediaOpts: () => displayMediaOpts,
  };
}

test("screen:frame returns screenshot data URL on darwin/win32 and null on linux", async () => {
  const mac = makeHarness({ platform: "darwin" });
  assert.equal(await mac.ipcHandlers.get("screen:frame")({}), "data:image/png;base64,abc");

  const win32 = makeHarness({
    platform: "win32",
    desktopCapturer: { getSources: async () => [] },
  });
  assert.equal(await win32.ipcHandlers.get("screen:frame")({}), null);

  let called = false;
  const linux = makeHarness({
    platform: "linux",
    desktopCapturer: { getSources: async () => { called = true; return []; } },
  });
  assert.equal(await linux.ipcHandlers.get("screen:frame")({}), null);
  assert.equal(called, false);
});

test("desktop-workspace IPC enforces main-window ownership, lazy creation, and safe teardown on navigation/crash/close", async () => {
  const h = makeHarness();
  const mainEvent = { sender: h.win.webContents };
  const foreignEvent = { sender: makeWindow().webContents };

  // Before open, non-creating calls return safe defaults without allocating a manager.
  assert.equal(await h.ipcHandlers.get("desktop-workspace:layout")(mainEvent, []), false);
  assert.equal(await h.ipcHandlers.get("desktop-workspace:set-interactive")(mainEvent, null), true);
  assert.equal(await h.ipcHandlers.get("desktop-workspace:set-interactive")(mainEvent, "ctx-1"), false);
  assert.equal(await h.ipcHandlers.get("desktop-workspace:close")(mainEvent, "ctx-1"), true);
  assert.equal(h.createdManagers.length, 0);

  // Foreign sender is rejected.
  assert.throws(
    () => h.ipcHandlers.get("desktop-workspace:open")(foreignEvent, { contextId: "c1" }),
    /only to the main app window/,
  );

  // Opening allocates one manager bound to mainWindow with a UUID partition prefix and state forwarding.
  assert.deepEqual(
    h.ipcHandlers.get("desktop-workspace:open")(mainEvent, { contextId: "c1" }),
    { opened: { contextId: "c1" } },
  );
  assert.equal(h.createdManagers.length, 1);
  const manager = h.createdManagers[0];
  assert.equal(manager.opts.partitionPrefix, "openmausbot-desktop-workspace-11111111-2222-4333-8444-555555555555");

  manager.opts.notify({ panes: ["c1"] });
  assert.deepEqual(h.win.webContents.sent, [["desktop-workspace:state", { panes: ["c1"] }]]);

  // Delegated operations hit the existing manager without creating another.
  assert.equal(h.ipcHandlers.get("desktop-workspace:layout")(mainEvent, [{ contextId: "c1" }]), true);
  assert.equal(h.ipcHandlers.get("desktop-workspace:set-interactive")(mainEvent, "c1"), true);
  assert.equal(h.ipcHandlers.get("desktop-workspace:close")(mainEvent, "c1"), true);
  assert.equal(h.createdManagers.length, 1);

  // Switching mainWindow while an old manager is still alive rejects cross-window reuse.
  const secondWin = makeWindow();
  h.setMainWindow(secondWin);
  assert.throws(
    () => h.ipcHandlers.get("desktop-workspace:open")({ sender: secondWin.webContents }, { contextId: "c2" }),
    /belongs to another app window/,
  );

  // In-place or subframe navigations do not close panes; top-level cross-document navigation and crash do.
  h.win.webContents.emit("did-start-navigation", {}, "http://127.0.0.1:8799/#hash", true, true);
  h.win.webContents.emit("did-start-navigation", {}, "http://127.0.0.1:8799/frame", false, false);
  assert.equal(manager.calls.filter(([name]) => name === "closeAll").length, 0);

  h.win.webContents.emit("did-start-navigation", {}, "http://127.0.0.1:8799/next", false, true);
  h.win.webContents.emit("render-process-gone");
  assert.equal(manager.calls.filter(([name]) => name === "closeAll").length, 2);

  // Closing the owner window tears down and releases ownership so a new main window can create its own manager.
  h.win.emit("closed");
  assert.equal(manager.calls.filter(([name]) => name === "closeAll").length, 3);
  h.ipcHandlers.get("desktop-workspace:open")({ sender: secondWin.webContents }, { contextId: "c2" });
  assert.equal(h.createdManagers.length, 2);
});

test("display media handler gates on one-shot preview intent, checks capabilities, selects source, and tracks counts", async () => {
  const win32 = makeHarness({ platform: "win32" });
  assert.equal(win32.controller.installDisplayMediaHandler(win32.browserSession), false);
  assert.equal(win32.getDisplayMediaHandler(), null);

  const linux = makeHarness({
    platform: "linux",
    desktopCapturer: {
      getSources: async () => [
        { id: "screen:secondary", display_id: "20" },
        { id: "screen:primary", display_id: "10" },
      ],
    },
  });
  assert.equal(linux.controller.installDisplayMediaHandler(linux.browserSession), true);
  assert.deepEqual(linux.getDisplayMediaOpts(), { useSystemPicker: false });
  const handler = linux.getDisplayMediaHandler();

  const frame = { processId: 7, routingId: 42 };
  const validRequest = {
    frame,
    securityOrigin: "http://127.0.0.1:8799/",
    userGesture: true,
    videoRequested: true,
    audioRequested: false,
  };

  // Without prior preview intent, request is denied with empty response.
  const responses = [];
  handler(validRequest, (res) => responses.push(res));
  assert.deepEqual(responses, [{}]);
  assert.equal(linux.controller.getDisplayMediaRequestCount(), 1);

  // Registering one-shot intent allows the next matching request and picks the primary X11 display.
  const intentEvent = { senderFrame: frame, returnValue: null };
  linux.ipcOnHandlers.get("screen:preview-intent")(intentEvent);
  assert.equal(intentEvent.returnValue, true);

  await new Promise((resolve) => {
    handler(validRequest, (res) => {
      responses.push(res);
      resolve();
    });
  });
  assert.deepEqual(responses[1], { video: { id: "screen:primary", display_id: "10" } });
  assert.equal(linux.controller.getDisplayMediaRequestCount(), 2);

  // Intent was consumed: immediate replay is denied.
  handler(validRequest, (res) => responses.push(res));
  assert.deepEqual(responses[2], {});
  assert.equal(linux.controller.getDisplayMediaRequestCount(), 3);
});

test("display media handler handles unavailable capabilities, rejected sources, discovery failure, and callback throws", async () => {
  const frame = { processId: 3, routingId: 9 };
  const req = {
    frame,
    securityOrigin: "http://127.0.0.1:8799/",
    userGesture: true,
    videoRequested: true,
    audioRequested: false,
  };

  // Screen preview unavailable -> denies immediately.
  const unavailable = makeHarness({
    platform: "darwin",
    desktopCapabilities: () => ({ host: { session: "darwin" }, screenPreview: { available: false } }),
  });
  unavailable.controller.installDisplayMediaHandler(unavailable.browserSession);
  unavailable.ipcOnHandlers.get("screen:preview-intent")({ senderFrame: frame, returnValue: null });
  const denied = [];
  unavailable.getDisplayMediaHandler()(req, (res) => denied.push(res));
  assert.deepEqual(denied, [{}]);

  // Ambiguous Wayland sources -> warns and denies.
  const ambiguous = makeHarness({
    platform: "linux",
    desktopCapabilities: () => ({ host: { session: "wayland" }, screenPreview: { available: true } }),
    desktopCapturer: { getSources: async () => [{ id: "a" }, { id: "b" }] },
  });
  ambiguous.controller.installDisplayMediaHandler(ambiguous.browserSession);
  ambiguous.ipcOnHandlers.get("screen:preview-intent")({ senderFrame: frame, returnValue: null });
  const waylandRes = await new Promise((resolve) => {
    ambiguous.getDisplayMediaHandler()(req, resolve);
  });
  assert.deepEqual(waylandRes, {});
  assert.equal(ambiguous.warnings.length, 1);
  assert.match(ambiguous.warnings[0][0], /rejected wayland source set/);

  // Source discovery failure -> warns and denies.
  const failing = makeHarness({
    platform: "darwin",
    desktopCapturer: { getSources: async () => { throw new Error("TCC denied"); } },
  });
  failing.controller.installDisplayMediaHandler(failing.browserSession);
  failing.ipcOnHandlers.get("screen:preview-intent")({ senderFrame: frame, returnValue: null });
  const failRes = await new Promise((resolve) => {
    failing.getDisplayMediaHandler()(req, resolve);
  });
  assert.deepEqual(failRes, {});
  assert.equal(failing.warnings.length, 1);
  assert.match(failing.warnings[0][0], /source discovery failed/);

  // Callback throwing on non-empty video delivery is caught and logged via consoleError.
  const throwing = makeHarness({ platform: "darwin" });
  throwing.controller.installDisplayMediaHandler(throwing.browserSession);
  throwing.ipcOnHandlers.get("screen:preview-intent")({ senderFrame: frame, returnValue: null });
  await new Promise((resolve) => {
    throwing.getDisplayMediaHandler()(req, () => {
      resolve();
      throw new Error("renderer closed");
    });
  });
  assert.equal(throwing.errors.length, 1);
  assert.match(throwing.errors[0][0], /failed to deliver selected source/);
});
