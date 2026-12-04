import { createRequire } from "node:module";
import { desktopViewerPermissionAllowed } from "./desktop-viewer-permissions.mjs";
import { desktopViewerErrorPage } from "./error-pages.mjs";

const require = createRequire(import.meta.url);
const { desktopViewerUrl, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");

export function createDesktopViewerController({
  createWindow,
  icon,
  backgroundColor,
  shell,
  nativeText,
  nativeT,
}) {
  let desktopViewerWindow = null;
  let desktopViewerOwner = null;
  let desktopViewerContextId = null;

  function notifyDesktopViewer(open) {
    if (!desktopViewerOwner?.isDestroyed()) {
      desktopViewerOwner.send("desktop-viewer:state", {
        open,
        contextId: desktopViewerContextId,
      });
    }
  }

  function open(owner, rawUrl, rawTitle, contextId) {
    if (!owner || owner.isDestroyed()) throw new Error("The MausBot window is unavailable");
    const url = desktopViewerUrl(rawUrl);
    const titleCandidate = Object.prototype.toString.call(rawTitle) === "[object String]" ? rawTitle.trim() : "";
    const title = titleCandidate ? titleCandidate.slice(0, 80) : nativeT("native.viewer.fallbackTitle");

    const nextContextId =
      Object.prototype.toString.call(contextId) === "[object String]" ? contextId.slice(0, 120) : null;

    // Clear the ref first so the stale window's close handler no-ops; a token-bearing URL is never retained.
    if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) {
      const previous = desktopViewerWindow;
      const previousOwner = desktopViewerOwner;
      const previousContextId = desktopViewerContextId;
      desktopViewerWindow = null;
      previous.close();
      if (previousContextId !== nextContextId && previousOwner && !previousOwner.isDestroyed()) {
        previousOwner.send("desktop-viewer:state", { open: false, contextId: previousContextId });
      }
    }
    desktopViewerOwner = owner.webContents;
    desktopViewerContextId = nextContextId;

    const viewer = createWindow({
      width: 1220,
      height: 820,
      minWidth: 760,
      minHeight: 520,
      parent: owner,
      modal: false,
      show: false,
      title,
      icon,
      backgroundColor: backgroundColor(),
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        // Non-persistent partition: provider cookies stay out of the app renderer and die on exit.
        partition: "openmausbot-desktop-viewer",
      },
    });
    desktopViewerWindow = viewer;
    const viewerOrigin = url.origin;

    viewer.webContents.session.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
      desktopViewerPermissionAllowed(permission, requestingOrigin, viewerOrigin),
    );
    viewer.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) =>
      callback(desktopViewerPermissionAllowed(permission, details?.requestingUrl || webContents.getURL(), viewerOrigin)),
    );

    // A child window gets keystrokes only once focused; unfocused, typing lands in the app's composer.
    viewer.once("ready-to-show", () => {
      if (viewer.isDestroyed()) return;
      viewer.show();
      viewer.focus();
      viewer.webContents.focus();
    });
    viewer.on("closed", () => {
      if (desktopViewerWindow !== viewer) return;
      desktopViewerWindow = null;
      notifyDesktopViewer(false);
      desktopViewerOwner = null;
      desktopViewerContextId = null;
    });
    viewer.on("page-title-updated", (event) => {
      event.preventDefault();
      viewer.setTitle(title);
    });
    viewer.webContents.setWindowOpenHandler(({ url: target }) => {
      try {
        const external = desktopViewerUrl(target);
        void shell.openExternal(external.toString());
      } catch {
      }
      return { action: "deny" };
    });
    viewer.webContents.on("will-navigate", (event, target) => {
      if (sameDesktopViewerOrigin(target, viewerOrigin)) return;
      event.preventDefault();
      try {
        void shell.openExternal(desktopViewerUrl(target).toString());
      } catch {
      }
    });
    viewer.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3 || viewer.isDestroyed() || failedUrl.startsWith("data:")) return;
      void viewer.loadURL(desktopViewerErrorPage(description || nativeT("native.viewer.noResponse"), url.toString(), nativeText));
    });

    notifyDesktopViewer(true);
    void viewer.loadURL(url.toString()).catch((error) => {
      if (viewer.isDestroyed()) return;
      void viewer.loadURL(desktopViewerErrorPage(error?.message ?? nativeT("native.viewer.noResponse"), url.toString(), nativeText));
    });
    return true;
  }

  function close(contextId) {
    const scoped = Object.prototype.toString.call(contextId) === "[object String]" ? contextId : null;
    if (scoped !== desktopViewerContextId) return false;
    if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) desktopViewerWindow.close();
    return true;
  }

  function stateNow() {
    return {
      open: Boolean(desktopViewerWindow && !desktopViewerWindow.isDestroyed()),
      contextId: desktopViewerContextId,
    };
  }

  return { open, close, stateNow };
}
