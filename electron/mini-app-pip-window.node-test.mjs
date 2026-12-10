import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createMiniAppPipController, createPipStateFile, clampPipBounds, resolveDailyXPipUrl } from "./mini-app-pip-window.mjs";

function makeFakeWindow(initialBounds) {
  const listeners = new Map();
  let bounds = { ...initialBounds };
  let destroyed = false;
  let loadedUrl = null;
  let visibleOnAllWorkspacesArgs = null;
  let openHandler = null;
  const wcListeners = new Map();
  let permCheckHandler = null;
  let permRequestHandler = null;

  return {
    get loadedUrl() { return loadedUrl; },
    get visibleOnAllWorkspacesArgs() { return visibleOnAllWorkspacesArgs; },
    webContents: {
      getURL: () => loadedUrl ?? "",
      session: {
        setPermissionCheckHandler: (fn) => { permCheckHandler = fn; },
        setPermissionRequestHandler: (fn) => { permRequestHandler = fn; },
      },
      setWindowOpenHandler: (fn) => { openHandler = fn; },
      on: (event, fn) => { wcListeners.set(event, fn); },
    },
    checkPermission: (perm, origin) => permCheckHandler?.(null, perm, origin),
    requestPermission: (perm, url) => new Promise((resolve) => permRequestHandler?.({ getURL: () => url }, perm, resolve, { requestingUrl: url })),
    triggerWindowOpen: (url) => openHandler?.({ url }),
    triggerNavigate: (eventName, url) => {
      let prevented = false;
      wcListeners.get(eventName)?.({ preventDefault: () => { prevented = true; } }, url);
      return !prevented;
    },
    isDestroyed: () => destroyed,
    getNormalBounds: () => ({ ...bounds }),
    setBounds: (next) => { bounds = { ...bounds, ...next }; },
    show: () => {},
    focus: () => {},
    setVisibleOnAllWorkspaces: (visible, opts) => { visibleOnAllWorkspacesArgs = { visible, opts }; },
    loadURL: async (url) => { loadedUrl = url; },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    emit: (event) => {
      for (const fn of listeners.get(event) ?? []) fn();
    },
    close: () => {
      for (const fn of listeners.get("close") ?? []) fn();
      destroyed = true;
      for (const fn of listeners.get("closed") ?? []) fn();
    },
  };
}

test("clampPipBounds clamps oversized or offscreen bounds inside display workArea", () => {
  const areas = [{ x: 0, y: 25, width: 1280, height: 800 }];
  const defaults = clampPipBounds(null, areas);
  assert.equal(defaults.width, 480);
  assert.equal(defaults.height, 640);
  assert.ok(defaults.x >= 0 && defaults.x + defaults.width <= 1280);

  const clamped = clampPipBounds({ width: 2000, height: 1500, x: -200, y: 900 }, areas);
  assert.equal(clamped.width, 1280);
  assert.equal(clamped.height, 800);
  assert.equal(clamped.x, 0);
  assert.equal(clamped.y, 25);
});

test("resolveDailyXPipUrl accepts valid Daily X URLs and falls back safely", () => {
  assert.equal(resolveDailyXPipUrl("https://mxhan.com/x/20261210/123456789012345/"), "https://mxhan.com/x/20261210/123456789012345/");
  assert.equal(resolveDailyXPipUrl("https://evil.example.com/x/"), "https://mxhan.com/x/");
  assert.equal(resolveDailyXPipUrl("javascript:alert(1)"), "https://mxhan.com/x/");
});

test("mini-app PiP controller remembers resized window size/position across close and reopen, and enforces security guards", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pip-win-test-"));
  const statePath = path.join(dir, "mini-app-pip-window-state.json");
  const stateFile = createPipStateFile({ file: () => statePath });
  const created = [];
  const externalCalls = [];
  const stateEvents = [];

  const controller = createMiniAppPipController({
    createWindow: (opts) => {
      const win = makeFakeWindow(opts);
      created.push({ opts, win });
      return win;
    },
    getWorkAreas: () => [{ x: 0, y: 0, width: 1440, height: 900 }],
    stateFile,
    openExternal: async (url) => externalCalls.push(url),
    onStateChanged: (next) => stateEvents.push(next),
    platform: "darwin",
  });

  try {
    assert.throws(() => controller.open({ kind: "unknown" }));
    assert.equal(controller.open({ kind: "daily-x", url: "https://mxhan.com/x/20261210/123456789012345/" }), true);
    assert.equal(controller.isOpen(), true);
    assert.equal(created.length, 1);
    const first = created[0];
    assert.equal(first.opts.alwaysOnTop, true);
    assert.equal(first.opts.resizable, true);
    assert.equal(first.opts.webPreferences.contextIsolation, true);
    assert.equal(first.opts.webPreferences.sandbox, true);
    assert.equal(first.opts.webPreferences.nodeIntegration, false);
    assert.equal(first.opts.webPreferences.preload, undefined);
    assert.equal(first.win.loadedUrl, "https://mxhan.com/x/20261210/123456789012345/");
    assert.deepEqual(first.win.visibleOnAllWorkspacesArgs, { visible: true, opts: { visibleOnFullScreen: true } });

    // Security checks: navigation, window.open, fullscreen permission
    assert.equal(first.win.triggerNavigate("will-navigate", "https://mxhan.com/x/topics/ai/"), true);
    assert.equal(first.win.triggerNavigate("will-navigate", "https://evil.example.com/"), false);
    assert.equal(first.win.triggerNavigate("will-redirect", "https://evil.example.com/"), false);
    assert.deepEqual(first.win.triggerWindowOpen("https://example.com/post"), { action: "deny" });
    assert.deepEqual(externalCalls, ["https://example.com/post"]);
    assert.equal(first.win.checkPermission("fullscreen", "https://mxhan.com"), true);
    assert.equal(first.win.checkPermission("geolocation", "https://mxhan.com"), false);
    assert.equal(await first.win.requestPermission("fullscreen", "https://mxhan.com/x/"), true);
    assert.equal(first.win.checkPermission("fullscreen", "https://mxhan.com.evil.com"), false);
    assert.equal(await first.win.requestPermission("fullscreen", "https://mxhan.com.evil.com/x/"), false);

    // Resize & move, then close -> flushed to disk
    first.win.setBounds({ width: 620, height: 780, x: 120, y: 90 });
    first.win.emit("resize");
    controller.close();
    assert.equal(controller.isOpen(), false);
    assert.deepEqual(stateFile.read(), { width: 620, height: 780, x: 120, y: 90 });

    // Reopen -> restores exact resized dimensions & position
    controller.open({ kind: "daily-x" });
    assert.equal(created.length, 2);
    assert.equal(created[1].opts.width, 620);
    assert.equal(created[1].opts.height, 780);
    assert.equal(created[1].opts.x, 120);
    assert.equal(created[1].opts.y, 90);
    assert.equal(created[1].win.loadedUrl, "https://mxhan.com/x/");
    assert.deepEqual(stateEvents, [{ open: true }, { open: false }, { open: true }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
