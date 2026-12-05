import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createDisplayMediaGuard, invokeDisplayMediaCallback, selectCaptureSource } = require(
  "./screen-preview.cjs",
);

/**
 * Coordinates main-process screen capture, display-media preview intent gating,
 * and the two-pane desktop workspace manager (`desktop-workspace:*` IPC).
 *
 * Keeps renderer-initiated capture strictly bound to a one-shot same-frame intent
 * and owns the native child WebContentsView lifecycle so no secret-bearing noVNC
 * URL outlives a navigation, renderer crash, or owner window close.
 */
export function createScreenWorkspaceController({
  desktopCapabilities,
  createDesktopWorkspaceManager,
  createView,
  randomUUID,
  platform = process.platform,
  env = process.env,
  isPackaged,
  rendererOrigin,
  mainWindow,
  desktopCapturer,
  screen,
  consoleError = (...args) => console.error(...args),
  consoleWarn = (...args) => console.warn(...args),
}) {
  const displayMediaGuard = createDisplayMediaGuard();
  let displayMediaRequestCount = 0;
  let desktopWorkspaceManager = null;
  let desktopWorkspaceOwner = null;

  function respondToDisplayMediaRequest(callback, response) {
    const error = invokeDisplayMediaCallback(callback, response);
    if (error && response.video) {
      consoleError("[screen-preview] failed to deliver selected source:", error);
    }
  }

  function ensureDesktopWorkspace(owner) {
    if (!owner || owner.isDestroyed()) throw new Error("The MausBot window is unavailable");
    if (desktopWorkspaceManager) {
      if (desktopWorkspaceOwner !== owner) {
        throw new Error("The two-desktop view belongs to another app window");
      }
      return desktopWorkspaceManager;
    }

    desktopWorkspaceOwner = owner;
    const manager = createDesktopWorkspaceManager({
      owner,
      createView,
      partitionPrefix: `openmausbot-desktop-workspace-${randomUUID()}`,
      notify: (state) => {
        if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
          owner.webContents.send("desktop-workspace:state", state);
        }
      },
    });
    desktopWorkspaceManager = manager;

    // Native child views outlive the renderer DOM; close both panes so no secret-bearing noVNC URL survives.
    owner.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) manager.closeAll();
    });
    owner.webContents.on("render-process-gone", () => manager.closeAll());
    owner.once("closed", () => {
      manager.closeAll();
      if (desktopWorkspaceManager === manager) {
        desktopWorkspaceManager = null;
        desktopWorkspaceOwner = null;
      }
    });
    return manager;
  }

  function desktopWorkspaceForEvent(event, create = false) {
    const owner = mainWindow();
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents) {
      throw new Error("The two-desktop view is available only to the main app window");
    }
    if (desktopWorkspaceManager && desktopWorkspaceOwner !== owner) {
      throw new Error("The two-desktop view belongs to another app window");
    }
    return create ? ensureDesktopWorkspace(owner) : desktopWorkspaceManager;
  }

  function installIpc({ ipcMain, localOnly, localOnlySync }) {
    ipcMain.on("screen:preview-intent", localOnlySync("screen:preview-intent", (event) => {
      event.returnValue = displayMediaGuard.begin(event.senderFrame);
    }));

    // From main so macOS attributes the Screen Recording prompt to the app, not the server.
    ipcMain.handle("screen:frame", localOnly("screen:frame", async () => {
      if (platform !== "darwin" && platform !== "win32") return null;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 1280, height: 800 },
      });
      return sources[0]?.thumbnail.toDataURL() ?? null;
    }));

    // URL validation, sandboxing, session isolation and the one-interactive-pane rule stay here, not in the renderer.
    ipcMain.handle("desktop-workspace:open", localOnly("desktop-workspace:open", (event, input) =>
      desktopWorkspaceForEvent(event, true).open(input),
    ));
    ipcMain.handle("desktop-workspace:layout", localOnly("desktop-workspace:layout", (event, items) => {
      const manager = desktopWorkspaceForEvent(event);
      if (!manager) return false;
      return manager.layout(items);
    }));
    ipcMain.handle("desktop-workspace:set-interactive", localOnly("desktop-workspace:set-interactive", (event, contextId) => {
      const manager = desktopWorkspaceForEvent(event);
      if (!manager) return contextId == null;
      return manager.setInteractive(contextId);
    }));
    ipcMain.handle("desktop-workspace:close", localOnly("desktop-workspace:close", (event, contextId) => {
      const manager = desktopWorkspaceForEvent(event);
      if (!manager) return true;
      return manager.close(contextId);
    }));
  }

  // Display capture needs a one-shot renderer intent from the same frame/origin, no audio, and a user gesture.
  function installDisplayMediaHandler(browserSession) {
    if (platform !== "darwin" && platform !== "linux") return false;
    browserSession.setDisplayMediaRequestHandler(
      (request, callback) => {
        displayMediaRequestCount += 1;
        if (!displayMediaGuard.consume(request, rendererOrigin())) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        const capabilities = desktopCapabilities({
          platform,
          env,
          packaged: isPackaged(),
        });
        const captureHost = platform === "darwin" ? "darwin" : capabilities.host.session;
        if (!capabilities.screenPreview.available) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        desktopCapturer
          .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            const source = selectCaptureSource({
              sources,
              host: captureHost,
              primaryDisplayId:
                platform === "linux" && captureHost === "x11"
                  ? screen.getPrimaryDisplay().id
                  : null,
            });
            if (!source) {
              consoleWarn(
                `[screen-preview] rejected ${captureHost} source set (${sources.length} candidates)`,
              );
            }
            respondToDisplayMediaRequest(callback, source ? { video: source } : {});
          })
          .catch((error) => {
            consoleWarn("[screen-preview] source discovery failed:", error);
            respondToDisplayMediaRequest(callback, {});
          });
      },
      { useSystemPicker: false },
    );
    return true;
  }

  return {
    installIpc,
    installDisplayMediaHandler,
    getDisplayMediaRequestCount: () => displayMediaRequestCount,
  };
}
