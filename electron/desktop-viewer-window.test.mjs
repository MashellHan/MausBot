import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createDesktopViewerController } from "./desktop-viewer-window.mjs";

function makeOwner() {
  const sent = [];
  let destroyed = false;
  return {
    sent,
    destroy() {
      destroyed = true;
    },
    isDestroyed: () => destroyed,
    webContents: {
      isDestroyed: () => destroyed,
      send: (channel, payload) => sent.push([channel, payload]),
    },
  };
}

function makeFakeWindow(options, { rejectLoad = null } = {}) {
  const win = new EventEmitter();
  const webContents = new EventEmitter();
  let destroyed = false;
  let windowOpenHandler = null;
  let permCheck = null;
  let permReq = null;
  const loadedUrls = [];

  webContents.session = {
    setPermissionCheckHandler(fn) {
      permCheck = fn;
    },
    setPermissionRequestHandler(fn) {
      permReq = fn;
    },
  };
  webContents.focus = vi.fn();
  webContents.getURL = () => loadedUrls.at(-1) ?? "";
  webContents.setWindowOpenHandler = (fn) => {
    windowOpenHandler = fn;
  };

  Object.assign(win, {
    options,
    webContents,
    loadedUrls,
    show: vi.fn(),
    focus: vi.fn(),
    setTitle: vi.fn(),
    isDestroyed: () => destroyed,
    close: vi.fn(() => {
      if (destroyed) return;
      destroyed = true;
      win.emit("closed");
    }),
    loadURL: vi.fn(async (target) => {
      loadedUrls.push(target);
      if (rejectLoad && loadedUrls.length === 1) throw rejectLoad;
    }),
    getWindowOpenHandler: () => windowOpenHandler,
    getPermissionCheckHandler: () => permCheck,
    getPermissionRequestHandler: () => permReq,
  });
  return win;
}

function makeHarness(windowOpts) {
  const windows = [];
  const openExternal = vi.fn(async () => {});
  const nativeT = (key) => (key === "native.viewer.fallbackTitle" ? "Remote Desktop" : "No response");
  const controller = createDesktopViewerController({
    createWindow: (options) => {
      const win = makeFakeWindow(options, windowOpts?.(windows.length));
      windows.push(win);
      return win;
    },
    icon: "/app/icon.png",
    backgroundColor: () => "#111213",
    shell: { openExternal },
    errorPage: (message, retryUrl) =>
      `data:text/html;charset=utf-8,${encodeURIComponent(`${message}|${retryUrl}`)}`,
    nativeT,
  });
  return { controller, windows, openExternal };
}

describe("createDesktopViewerController", () => {
  it("opens a sandboxed viewer window, enforces title/navigation/permission guards, and notifies owner state", async () => {
    const { controller, windows, openExternal } = makeHarness();
    const owner = makeOwner();

    expect(() => controller.open(null, "https://desktop.example/vnc", "Desk", "ctx-1")).toThrow(/unavailable/);
    expect(controller.stateNow()).toEqual({ open: false, contextId: null });

    const longTitle = "  " + "A".repeat(100) + "  ";
    const ok = controller.open(owner, "https://desktop.example/vnc.html", longTitle, "ctx-1");
    expect(ok).toBe(true);
    expect(windows).toHaveLength(1);
    const viewer = windows[0];

    expect(viewer.options.title).toBe("A".repeat(80));
    expect(viewer.options.backgroundColor).toBe("#111213");
    expect(viewer.options.webPreferences).toEqual({
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: "openmausbot-desktop-viewer",
    });
    expect(owner.sent).toEqual([["desktop-viewer:state", { open: true, contextId: "ctx-1" }]]);
    expect(controller.stateNow()).toEqual({ open: true, contextId: "ctx-1" });

    viewer.emit("ready-to-show");
    expect(viewer.show).toHaveBeenCalledTimes(1);
    expect(viewer.focus).toHaveBeenCalledTimes(1);
    expect(viewer.webContents.focus).toHaveBeenCalledTimes(1);

    const titleEvent = { preventDefault: vi.fn() };
    viewer.emit("page-title-updated", titleEvent);
    expect(titleEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(viewer.setTitle).toHaveBeenCalledWith("A".repeat(80));

    // Permission handlers stay restricted to the viewer's origin.
    expect(viewer.getPermissionCheckHandler()(null, "keyboardLock", "https://desktop.example/vnc.html")).toBe(true);
    expect(viewer.getPermissionCheckHandler()(null, "keyboardLock", "https://other.example/vnc.html")).toBe(false);
    const permCallback = vi.fn();
    viewer.getPermissionRequestHandler()(viewer.webContents, "clipboard-read", permCallback, { requestingUrl: "https://desktop.example/vnc.html" });
    expect(permCallback).toHaveBeenCalledWith(true);

    // Same-origin navigation proceeds; cross-origin navigation is prevented and delegated externally if valid.
    const sameNav = { preventDefault: vi.fn() };
    viewer.webContents.emit("will-navigate", sameNav, "https://desktop.example/other");
    expect(sameNav.preventDefault).not.toHaveBeenCalled();

    const crossNav = { preventDefault: vi.fn() };
    viewer.webContents.emit("will-navigate", crossNav, "https://docs.example/help");
    expect(crossNav.preventDefault).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith("https://docs.example/help");

    // Window-open requests are always denied and valid HTTPS URLs open externally.
    expect(viewer.getWindowOpenHandler()({ url: "https://external.example/tab" })).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledWith("https://external.example/tab");
    expect(viewer.getWindowOpenHandler()({ url: "javascript:alert(1)" })).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledTimes(2);

    // Only the matching contextId may close the viewer.
    expect(controller.close("other-ctx")).toBe(false);
    expect(controller.stateNow().open).toBe(true);
    expect(controller.close("ctx-1")).toBe(true);
    expect(controller.stateNow()).toEqual({ open: false, contextId: null });
    expect(owner.sent).toEqual([
      ["desktop-viewer:state", { open: true, contextId: "ctx-1" }],
      ["desktop-viewer:state", { open: false, contextId: "ctx-1" }],
    ]);
  });

  it("closes a previous viewer and notifies its owner when replacing with a different context", () => {
    const { controller, windows } = makeHarness();
    const ownerA = makeOwner();
    const ownerB = makeOwner();

    controller.open(ownerA, "https://a.example/vnc", "", "ctx-a");
    expect(windows[0].options.title).toBe("Remote Desktop");

    controller.open(ownerB, "https://b.example/vnc", "Box B", "ctx-b");
    expect(windows[0].close).toHaveBeenCalledTimes(1);
    expect(ownerA.sent).toEqual([
      ["desktop-viewer:state", { open: true, contextId: "ctx-a" }],
      ["desktop-viewer:state", { open: false, contextId: "ctx-a" }],
    ]);
    expect(ownerB.sent).toEqual([["desktop-viewer:state", { open: true, contextId: "ctx-b" }]]);
    expect(controller.stateNow()).toEqual({ open: true, contextId: "ctx-b" });
  });

  it("loads the viewer error page on main-frame load failures and initial loadURL rejections, ignoring -3 aborts and data URLs", async () => {
    const { controller, windows } = makeHarness((idx) => (idx === 0 ? { rejectLoad: new Error("Connection reset") } : undefined));
    const owner = makeOwner();

    controller.open(owner, "https://desktop.example/vnc", "Box", null);
    await Promise.resolve();
    await Promise.resolve();

    const viewer = windows[0];
    expect(viewer.loadedUrls).toHaveLength(2);
    expect(viewer.loadedUrls[1]).toMatch(/^data:text\/html/);

    // Subframe failure, -3 abort, and data: URL failures are ignored.
    viewer.webContents.emit("did-fail-load", {}, -2, "ERR_FAILED", "https://desktop.example/sub", false);
    viewer.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "https://desktop.example/vnc", true);
    viewer.webContents.emit("did-fail-load", {}, -2, "ERR_FAILED", "data:text/html,err", true);
    expect(viewer.loadedUrls).toHaveLength(2);

    viewer.webContents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "https://desktop.example/vnc", true);
    expect(viewer.loadedUrls).toHaveLength(3);
    expect(viewer.loadedUrls[2]).toMatch(/^data:text\/html/);
  });
});
