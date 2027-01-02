// contextIsolation stays on: the renderer sees only window.ogb, never Node or ipcRenderer.
const { contextBridge, ipcRenderer, webFrame, webUtils } = require("electron");

// Sandboxed preloads get Electron's restricted `require`, which cannot load sibling CommonJS files.
const desktopRemoteClient = process.argv.includes("--openmausbot-remote-client");

let pendingPackageInstallUrl = null;
const packageInstallListeners = new Set();
ipcRenderer.on("package:install", (_event, url) => {
  if (typeof url !== "string") return;
  pendingPackageInstallUrl = url;
  for (const listener of packageInstallListeners) listener(url);
});

let pendingChatLink = null;
const chatLinkListeners = new Set();
ipcRenderer.on("chat:open", (_event, link) => {
  if (typeof link !== "string") return;
  if (!chatLinkListeners.size) {
    pendingChatLink = link;
    return;
  }
  for (const listener of chatLinkListeners) listener(link);
});

// A new bot asked for from the person's other place is made only by a page that is listening soon after: held for a
// page still starting, then forgotten, so a sign-in document or an older page never makes one later.
const NEW_BOT_HELD_MS = 10_000;
let pendingNewBotAt = null;
const newBotListeners = new Set();
const hearNewBot = () => {
  pendingNewBotAt = null;
  void ipcRenderer.invoke("places-together:new-bot-heard").catch(() => {});
  for (const listener of newBotListeners) listener();
};
ipcRenderer.on("places-together:new-bot", () => {
  if (!newBotListeners.size) { pendingNewBotAt = Date.now(); return; }
  hearNewBot();
});
ipcRenderer.on("places-together:new-bot-cancel", () => { pendingNewBotAt = null; });
let pendingNotificationOpen = null;
const notificationDenyListeners = new Set();
ipcRenderer.on("desktop-notifications:deny", (_event, target) => {
  for (const listener of notificationDenyListeners) listener(target);
});
const notificationOpenListeners = new Set();
ipcRenderer.on("desktop-notifications:open", (_event, target) => {
  if (!notificationOpenListeners.size) {
    pendingNotificationOpen = target;
    return;
  }
  for (const listener of notificationOpenListeners) listener(target);
});

// Only fixed actions are retained, never a destination supplied by a renderer.
const FIXED_SETTINGS_ACTIONS = new Set(["organization", "cloud", "cloud-settings", "cloud-add", "cloud-add-howto",
  "overview", "phone", "ai", "bots", "desktops", "vault", "usage", "transfer", "data", "people", "installations", "account", "plan", "app", "general", "appearance"]);
let pendingSettingsAction = null;
const appSettingsListeners = new Set();
ipcRenderer.on("app:open-settings", (_event, section) => {
  const fixedSection = FIXED_SETTINGS_ACTIONS.has(section) ? section : undefined;
  if (fixedSection && !appSettingsListeners.size) pendingSettingsAction = fixedSection;
  if (!appSettingsListeners.size) return;
  pendingSettingsAction = null;
  for (const listener of appSettingsListeners) listener(fixedSection);
});

const miniAppReloadListeners = new Set();
ipcRenderer.on("mini-app:reload-active", () => {
  for (const listener of miniAppReloadListeners) listener();
});
if (typeof window !== "undefined" && typeof document !== "undefined" && (!window.top || window.self === window.top)) {
  let lastMiniAppSurfaceActive = null;
  const inMiniAppSurface = (node) => {
    const surface = node?.closest?.('[data-mini-app-surface="true"]');
    return Boolean(surface && !surface.closest("[hidden],[inert]"));
  };
  const reportMiniAppSurface = (active, force = false) => {
    const next = Boolean(active);
    if (!force && next === lastMiniAppSurfaceActive) return;
    lastMiniAppSurfaceActive = next;
    try { ipcRenderer.send("mini-app:surface-active", next); } catch {}
  };
  const updateSurfaceFromEvent = (event, force = false) => {
    const target = event?.target ?? document.activeElement;
    reportMiniAppSurface(inMiniAppSurface(target) || (event?.type === "keydown" && inMiniAppSurface(document.activeElement)), force);
  };
  for (const type of ["pointerdown", "mousedown", "contextmenu", "focusin", "keydown"]) {
    document.addEventListener(type, (event) => updateSurfaceFromEvent(event, type === "contextmenu"), true);
  }
}

// The full bridge goes only to the local server's UI; a remote page gets the safe subset, and main enforces the same rule.
const localOrigin = process.argv.find((arg) => arg.startsWith("--omb-local-origin="))?.slice("--omb-local-origin=".length) ?? null;
const isLocalPage = !localOrigin || location.origin === localOrigin;
// The look of the page beside the window's rail, kept for the rail's page if it listens after main told it.
const railLookOf = (look) => (look && typeof look === "object" && typeof look.skin === "string" ? look : null);
let railLook = null;
if (isLocalPage) ipcRenderer.on("rail:look", (_event, look) => { railLook = railLookOf(look) ?? railLook; });
function hearRailLook(cb) {
  const handler = (_event, look) => { const told = railLookOf(look); if (told) cb(told); };
  ipcRenderer.on("rail:look", handler);
  // Main tells the look once the page loads, which can be before the page listens.
  if (railLook) cb(railLook);
  return () => ipcRenderer.removeListener("rail:look", handler);
}
// Likewise the page beside's news dot, for the rail's foot: null until that page says (main, electron/chrome-rail.mjs).
const railNews = (unread) => (typeof unread === "boolean" ? unread : null);
let railUnread = null;
if (isLocalPage) ipcRenderer.on("rail:unread", (_event, unread) => { railUnread = railNews(unread); });
// Where the rail's places sit as tabs in the top bar of the page beside, in the window's points: null at its left edge.
const tabsRoomOf = (room) => (room && typeof room === "object" ? { x: Number(room.x), width: Number(room.width), height: Number(room.height) } : null);
let railTabs = null;
if (isLocalPage) ipcRenderer.on("rail:tabs", (_event, room) => { railTabs = tabsRoomOf(room); });

// The window's own rail of places stands at its left edge (electron/chrome-rail.mjs): main says how wide, and every page
// beside it, whatever server it comes from, moves over by that much, at any zoom (a zoom change resizes the page). The
// page reads how far in `--rail-beside`, which changes with the move itself. The room it leaves shows the page's own
// frame colour (its sidebar's while it draws no frame), so the rail, which paints nothing of its own, is one surface
// with that page: an inset shadow, which leaves the page's own background as it was.
let railBeside = 0, railFramed = true, railRoom = null;
function leaveRailRoom() {
  if (typeof document === "undefined" || !document.documentElement) return;
  const zoom = Number(webFrame?.getZoomFactor?.()) || 1;
  if (!railBeside) { railRoom?.remove(); railRoom = null; return; }
  railRoom ??= document.createElement("style");
  const room = `${Math.round((railBeside / zoom) * 100) / 100}px`;
  const ground = railFramed ? "var(--color-frame, var(--color-panel))" : "var(--color-panel)";
  railRoom.textContent = `html { box-sizing: border-box !important; padding-left: ${room} !important; --rail-beside: ${room}; box-shadow: inset ${room} 0 0 0 ${ground} !important; }`;
  if (!railRoom.isConnected) (document.head ?? document.documentElement).append(railRoom);
}
// Electron's did-stop-loading can precede the first React commit while the new place reads its session.
let cancelPaint;
ipcRenderer.on("rail:check-paint", (_event, ticket) => {
  cancelPaint?.();
  const root = document.getElementById("root");
  let observer, frame;
  const stop = () => {
    observer?.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    cancelPaint = undefined;
  };
  const timer = setTimeout(stop, 30_000);
  cancelPaint = stop;
  const ready = () => {
    if (root && !root.firstElementChild) return;
    observer?.disconnect();
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        stop();
        ipcRenderer.send("rail:painted", ticket);
      });
    });
  };
  if (root && !root.firstElementChild) {
    observer = new MutationObserver(ready);
    observer.observe(root, { childList: true });
  } else ready();
});
const RAIL_ACTIONS = new Set(["team-map", "plan", "announcements", "shortcuts", "about", "usage"]);
const railState = (state) => ({ available: state?.available === true, hidden: state?.hidden === true });
ipcRenderer.on("rail:beside", (_event, width, framed) => {
  railBeside = Math.max(0, Math.min(200, Number(width) || 0));
  railFramed = framed !== false;
  leaveRailRoom();
});
// The rail's own page keeps its size whatever the zoom of this app's page: Chromium gives every page of a host the same
// zoom, the rail's included, so the rail takes it back out and stays as wide as its strip.
function railKeepsItsSize() {
  if (!isLocalPage || location.pathname !== "/rail" || typeof document === "undefined" || !document.documentElement) return;
  const zoom = Number(webFrame?.getZoomFactor?.()) || 1;
  document.documentElement.style.zoom = zoom === 1 ? "" : String(Math.round((1 / zoom) * 10000) / 10000);
}
if (typeof window !== "undefined") {
  for (const type of ["resize", "DOMContentLoaded"]) window.addEventListener(type, () => { leaveRailRoom(); railKeepsItsSize(); });
}
const REMOTE_SAFE = new Set(["platform", "app", "getCapabilities", "onCapabilitiesChanged", "applySkin", "setUnreadCount", "permStatus", "workspaces", "rail", "cloudAdd", "cloudPlan", "cloudSendPage", "placesTogether", "accountSheet", "desktopNotices", "desktopNotifications", "desktopAnalytics", "desktopLanguage", "updatesConsent", "windowControls", "onOpenAppSettings", "onMiniAppReload", "windowFrame", "softwareRendering", "appUpdate"]);
/** My Cloud's own page once it is the person's home (main checks the sender again): it is this app's page then. */
const HOME_PAGE = ["home", "onChatLink", "onPackageInstall", "exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive", "retryDelay"];
function updaterOffered() {
  try { return ipcRenderer.sendSync("update:offered") === true; } catch { return false; }
}
function tailnetSyncOffered() {
  try { return ipcRenderer.sendSync("tailnet-sync:offered") === true; } catch { return false; }
}
/** The self-hosted server chosen as home (main checks the sender again): its page is this app's too, for the app-level keys only. */
const OWN_HOME_PAGE = ["exportDiagnostics", "openLogsFolder", "openAtLogin", "callActive", "retryDelay"];
function ownHomeProbe() {
  try { return ipcRenderer.sendSync("own-home:page") === true; } catch { return false; }
}
function homePage() {
  try { return ipcRenderer.sendSync("home:page") === true; } catch { return false; }
}
function reloadedForUpdate() {
  try { return ipcRenderer.sendSync("home:updating") === true; } catch { return false; }
}
function savedAnalyticsChoice() {
  try { const saved = ipcRenderer.sendSync("desktop-analytics:read"); return typeof saved === "boolean" ? saved : null; } catch { return null; }
}
let analyticsChoice;
function savedLanguageChoice() {
  try { const saved = ipcRenderer.sendSync("desktop-language:read"); return typeof saved === "string" ? saved : null; } catch { return null; }
}
let languageChoice;
const languageListeners = new Set();
ipcRenderer.on("desktop-language:changed", (_event, language) => {
  if (typeof language !== "string") return;
  languageChoice = language;
  for (const listener of languageListeners) listener(language);
});
const onHomePage = !isLocalPage && homePage();
const onOwnHomePage = !isLocalPage && !onHomePage && ownHomeProbe();
const remoteKeys = isLocalPage ? REMOTE_SAFE : new Set([...REMOTE_SAFE, ...(updaterOffered() ? ["updater"] : []), ...(tailnetSyncOffered() ? ["tailnetSync"] : []), ...(onHomePage ? HOME_PAGE : onOwnHomePage ? OWN_HOME_PAGE : [])]);

// Keep in parity with shared/workspace-backup-client.ts (a sandboxed preload cannot import it).
const COMPANY_BACKUP_CLIENT_KEYS = [
  "omb-drafts", "omb-draft-attachments", "omb-draft-send-ids", "omb-draft-channel-modes",
  "omb-skin", "omb-show-threads", "omb-show-run-card", "omb-send-key", "omb-color-user-bubbles", "omb-chat-width", "openmausbot.sidebarDensity",
  "openmausbot.sidebarToolsLayout",
  "openmausbot.sidebarCollapsedSections.v1", "openmausbot.sidebarSectionOrder.v1",
  "omb-analytics-opt-out", "openmausbot.remote-voice.v1",
];
if (isLocalPage && !desktopRemoteClient && process.argv.includes("--omb-company-desktop=1")) {
  ipcRenderer.on("company-backups:collect-client-state", (_event, request) => {
    if (!request || typeof request.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(request.requestId)) return;
    try {
      // Check the origin again; a later navigation must not export remote data.
      if (!localOrigin || location.origin !== localOrigin) throw new Error("Not the local workspace");
      const clientState = {};
      for (const key of COMPANY_BACKUP_CLIENT_KEYS) {
        const value = localStorage.getItem(key);
        if (value !== null) clientState[key] = value;
      }
      if (new TextEncoder().encode(JSON.stringify(clientState)).byteLength > 2 * 1024 ** 2) throw new Error("Browser state too large");
      ipcRenderer.send("company-backups:client-state", { requestId: request.requestId, clientState });
    } catch {
      ipcRenderer.send("company-backups:client-state", { requestId: request.requestId, unavailable: true });
    }
  });
}

// main passes app.getVersion(): a server's page carries that server's version, so About asks this for the app's own.
const appVersion = (process.argv.find((arg) => arg.startsWith("--omb-app-version="))?.slice("--omb-app-version=".length) ?? "").slice(0, 64);

/** ipcRenderer wraps a main-process throw in "Error invoking remote method"; the page shows the text verbatim. */
function invokeWithPlainError(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    const message = String(error?.message ?? error);
    throw new Error(message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, ""));
  });
}

/** A page's listener on one of main's channels, and the function that stops it. The page hears the one value main sends,
 * shaped by `take`, or nothing at all when `take` is null. */
function hear(channel, take = (value) => value) {
  return (cb) => {
    const handler = take === null ? () => cb() : (_event, value) => cb(take(value));
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  };
}

const bridge = {
  platform: process.platform,
  retryDelay: (ms) => ipcRenderer.invoke("desktop:retry-delay", ms),
  /** Linux without a GPU (electron/linux-gpu.mjs): the page drops its backdrop blurs. */
  softwareRendering: process.argv.includes("--omb-software-rendering=1"),
  /** This app's version, and whether this page is this app's own (served by this computer, not a server from the Server menu). */
  app: { version: appVersion, ownPage: isLocalPage, ownHomePage: onOwnHomePage, blocksOpaqueFrameNavigation: process.argv.includes("--omb-opaque-frame-navigation=1") },
  // Safe on a cloud page: the person chooses in a native menu, or a circle of the rail main listed (only for this app's
  // page and a hosted Cloud's, never addresses), and only from their click; no saved-list reads, host files or secrets.
  workspaces: {
    warm: (action, key, value) => {
      if (typeof action !== "string" || action.length > 16 || (key != null && (typeof key !== "string" || key.length > 64)) ||
          (value != null && (typeof value !== "string" || value.length > 1048576))) return Promise.resolve(null);
      return ipcRenderer.invoke("workspaces:warm", action, key, value);
    },
    state: () => ipcRenderer.invoke("workspaces:state"),
    menu: (options) => ipcRenderer.invoke("workspaces:menu", ...(options?.from === "howto" ? ["howto"] : [])),
    line: () => ipcRenderer.invoke("workspaces:line"),
    places: () => ipcRenderer.invoke("workspaces:places"),
    open: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:open", String(id)) : Promise.reject(new Error("Choose a place to open it.")),
    add: (choice, link, code) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:add", String(choice), ...(typeof link === "string" ? [link, ...(typeof code === "string" ? [code] : [])] : [])) : Promise.reject(new Error("Choose what to add.")),
    probe: (address, code) => ipcRenderer.invoke("workspaces:probe", String(address ?? ""), String(code ?? "")),
    tailnetPeers: (force) => ipcRenderer.invoke("workspaces:tailnet-peers", force === true),
    // Back to This computer, from a saved server's sign-in page: one fixed place, only from the person's click.
    thisComputer: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:this-computer") : Promise.reject(new Error("Choose This computer.")),
    // The colour of the place this page is (never another's): read, and changed only from the person's click.
    look: () => ipcRenderer.invoke("workspaces:look"),
    color: (swatch) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:color", swatch === null ? null : String(swatch)) : Promise.reject(new Error("Choose a color.")),
    // The colour of a place the window's rail lists, from a click on the rail's own page (main refuses any other page).
    recolor: (id, swatch) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:recolor", String(id), swatch === null ? null : String(swatch)) : Promise.reject(new Error("Choose a color.")),
    // Remove from list, for a Cloud the window's rail lists as removable, from a click on the rail's own page (main refuses any other page).
    remove: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:remove", String(id)) : Promise.reject(new Error("Choose Remove from list.")),
    // Rename a server saved by hand, from a click on the rail's own page (main refuses any other page).
    rename: (id, name) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:rename", String(id), String(name)) : Promise.reject(new Error("Choose Rename.")),
    // Make a server of the person's own their bots' home, from a click on the rail's own page (main refuses any other page).
    makeHome: (id) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("workspaces:make-home", String(id)) : Promise.reject(new Error("Choose Make my home.")),
    onChanged: hear("workspaces:changed", null),
    // A workspace of this computer's own, from a click on the rail's page or this computer's own page (main refuses any
    // other): a new one by its name and colour, and a name, colour or removal for one the rail lists.
    local: {
      create: (name, color) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-new", String(name), color === null || color === undefined ? null : String(color)) : Promise.reject(new Error("Choose a name.")),
      edit: (id, changes) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-edit", String(id), typeof changes?.name === "string" ? { name: changes.name } : { color: changes?.color === null || changes?.color === undefined ? null : String(changes.color) })
        : Promise.reject(new Error("Choose a change.")),
      remove: (id) => isLocalPage || navigator.userActivation?.isActive === true
        ? ipcRenderer.invoke("workspaces:local-remove", String(id)) : Promise.reject(new Error("Choose Remove.")),
    },
    // The Server menu's New workspace on this computer, for this computer's own page to ask its name.
    onNewLocal: hear("workspaces:new-local", null),
  },
  // The window's own rail (this app's page at /rail, beside every place's page): while a sheet of its own is open it
  // covers the window; the look of the page beside it comes from main, and whether that page draws the window's frame.
  // The page beside it, from whichever server, offers the button that hides and shows it, and learns only whether there
  // is one to hide, never its places; it says when it draws the frame, so main puts the traffic lights in its top bar.
  rail: {
    state: () => ipcRenderer.invoke("rail:offer").then(railState),
    drawsFrame: (drawn, height) => ipcRenderer.invoke("rail:draws-frame", drawn !== false, ...(typeof height === "number" ? [height] : [])),
    tabs: (room) => ipcRenderer.invoke("rail:tabs", tabsRoomOf(room)),
    setHidden: (hidden) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("rail:hide", hidden === true).then(railState) : Promise.reject(new Error("Choose to hide or show your computers.")),
    onState: hear("rail:state", railState),
    // "Switch to This computer" on a Cloud's settings: only from the person's click, and only a settings page's name.
    openComputer: (page) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("rail:open-computer", typeof page === "string" && /^[a-z-]{1,32}$/.test(page) ? page : "")
      : Promise.reject(new Error("Choose Switch to This computer.")),
    onAct: (cb) => {
      const handler = (_event, action) => { if (RAIL_ACTIONS.has(action)) cb(action); };
      ipcRenderer.on("rail:act", handler);
      return () => ipcRenderer.removeListener("rail:act", handler);
    },
    setUnread: (unread) => ipcRenderer.invoke("rail:unread", unread === true),
    showLook: (look) => ipcRenderer.send("rail:look", look),
    ...(isLocalPage ? {
      act: (action) => navigator.userActivation?.isActive === true && RAIL_ACTIONS.has(action)
        ? ipcRenderer.invoke("rail:act", action) : Promise.reject(new Error("Choose what to open.")),
      onUnread: (cb) => {
        const handler = (_event, unread) => cb(railNews(unread));
        ipcRenderer.on("rail:unread", handler);
        // The foot loads after the rail's page, and main may have told it already.
        if (railUnread !== null) cb(railUnread);
        return () => ipcRenderer.removeListener("rail:unread", handler);
      },
      expand: (on) => ipcRenderer.invoke("rail:expand", on === true),
      onTabs: (cb) => {
        const handler = (_event, room) => cb(tabsRoomOf(room));
        ipcRenderer.on("rail:tabs", handler);
        cb(railTabs);
        return () => ipcRenderer.removeListener("rail:tabs", handler);
      },
      onLook: hearRailLook,
      // The older name, for a rail page of an earlier release: the skin of that look alone.
      onSkin: (cb) => hearRailLook((look) => cb(look.skin)),
      onFramed: hear("rail:framed", (framed) => framed === true),
    } : {}),
  },
  // The window's own frame, this desktop's choice for every page of its window; a server's page changes it only from the
  // person's click.
  windowFrame: {
    state: () => ipcRenderer.invoke("window-frame:state"),
    set: (on) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("window-frame:set", on === true) : Promise.reject(new Error("Choose to turn the window frame on or off.")),
  },
  // Buying another Cloud from the rail's ＋, on this app's page or a hosted Cloud's: plain words in, what the sheet says
  // out; the account, the token and the checkout page stay in main. Only from the person's click where it opens anything.
  cloudAdd: {
    state: () => ipcRenderer.invoke("cloud-add:state"),
    start: (tier, name, color, source) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:start", String(tier), String(name), color === null ? null : String(color), ...(source == null ? [] : [String(source)]))
      : Promise.reject(new Error("Choose Continue to checkout.")),
    reopen: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:reopen") : Promise.reject(new Error("Choose Reopen checkout.")),
    copyLink: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:copy-link") : Promise.reject(new Error("Choose Copy link.")),
    open: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:open") : Promise.reject(new Error("Choose Open to open it.")),
    interest: () => ipcRenderer.invoke("cloud-add:interest"),
    sheet: (open) => ipcRenderer.invoke("cloud-add:sheet", open === true),
    organization: (name, color) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-add:organization", String(name), color === null ? null : String(color)) : Promise.reject(new Error("Choose Create organization.")),
  },
  getCapabilities: () => ipcRenderer.invoke("desktop:capabilities"),
  onCapabilitiesChanged: hear("desktop:capabilities-changed"),
  /** The bearer stays in the main process and is never returned over this bridge. */
  remoteClient: {
    active: desktopRemoteClient,
    state: () => ipcRenderer.invoke("desktop-remote:state"),
    pair: (endpoint, code) => ipcRenderer.invoke("desktop-remote:pair", endpoint, code),
    disconnect: () => ipcRenderer.invoke("desktop-remote:disconnect"),
  },
  companion: {
    state: () => ipcRenderer.invoke("companion:state"),
    start: (routes) => ipcRenderer.invoke("companion:start", Array.isArray(routes) ? routes.filter((route) => typeof route === "string") : undefined),
    stop: () => ipcRenderer.invoke("companion:stop"),
    keepAwake: (enabled) => ipcRenderer.invoke("companion:keep-awake", enabled),
    refreshTailscale: () => ipcRenderer.invoke("companion:refresh-tailscale"),
    setTailscale: (on) => ipcRenderer.invoke("companion:tailscale", on === true),
    setTailscaleComputers: (on) => ipcRenderer.invoke("companion:tailscale-computers", on === true),
    setRoute: (route, on) => ipcRenderer.invoke("companion:route", String(route), on === true),
    dismissNotice: (route) => ipcRenderer.invoke("companion:notice-dismiss", String(route)),
    pairing: (open, expectedToken) => ipcRenderer.invoke("companion:pairing", open, expectedToken),
    cloudDesktop: (deviceId, allowed) => ipcRenderer.invoke("companion:cloud-desktop", deviceId, allowed),
    browserControl: (deviceId, allowed) => ipcRenderer.invoke("companion:browser-control", deviceId, allowed),
    revoke: (deviceId) => ipcRenderer.invoke("companion:revoke", deviceId),
    renewPairing: (expectedToken) => ipcRenderer.invoke("companion:pairing-renew", expectedToken),
    routes: (deviceId, routes) => ipcRenderer.invoke("companion:routes", deviceId, routes),
  },
  tailscaleFunnel: { status: () => ipcRenderer.invoke("tailscale-funnel:status") },
  tailscaleSetup: {
    status: () => ipcRenderer.invoke("tailscale-setup:status"),
    install: () => ipcRenderer.invoke("tailscale-setup:install"),
    open: () => ipcRenderer.invoke("tailscale-setup:open"),
    signIn: () => ipcRenderer.invoke("tailscale-setup:sign-in"),
    openDownload: () => ipcRenderer.invoke("tailscale-setup:download"),
    openAdmin: (section) => ipcRenderer.invoke("tailscale-setup:admin", section === "machines" ? "machines" : "dns"),
  },
  routines: {
    wakeState: () => ipcRenderer.invoke("routines:wake-state"),
    keepAwake: (enabled) => ipcRenderer.invoke("routines:keep-awake", enabled),
  },
  /** Secrets stay in the main process; the renderer sees only status and narrow actions. */
  companionAccount: {
    state: () => ipcRenderer.invoke("companion-account:state"),
    requestCode: (email) => ipcRenderer.invoke("companion-account:request-code", email),
    verifyCode: (email, code) => ipcRenderer.invoke("companion-account:verify-code", email, code),
    retry: () => ipcRenderer.invoke("companion-account:retry"),
    prepare: () => ipcRenderer.invoke("companion-account:prepare"),
    signOut: () => ipcRenderer.invoke("companion-account:sign-out"),
  },
  /** Full/Custom never go through the loopback API, only the embedded server's private utilityProcess port. */
  approvals: {
    setMode: (botId, mode, options) => ipcRenderer.invoke("approvals:set-trusted-mode", botId, mode, options),
  },
  localControl: {
    status: () => ipcRenderer.invoke("cua:linux-status"),
    enable: () => ipcRenderer.invoke("cua:linux-enable"),
    disable: () => ipcRenderer.invoke("cua:linux-disable"),
    retry: () => ipcRenderer.invoke("cua:linux-retry"),
    permissionPrompts: () => ipcRenderer.invoke("cua:permission-prompts-get"),
    setPermissionPromptsDisabled: (disabled) => ipcRenderer.invoke("cua:permission-prompts-set", disabled === true),
  },
  /** Arms exactly one display-media request from the current renderer frame. */
  beginScreenPreviewIntent: () => ipcRenderer.sendSync("screen:preview-intent"),
  screenFrame: () => ipcRenderer.invoke("screen:frame"),
  /** Physical USB devices only; network ADB is deliberately excluded. */
  androidDevice: {
    status: () => ipcRenderer.invoke("android-device:status"),
    frame: (serial) => ipcRenderer.invoke("android-device:frame", serial),
    input: (serial, payload) =>
      ipcRenderer.invoke("android-device:input", serial, payload).then(() => undefined),
  },
  speechStart: (options) => ipcRenderer.invoke("speech:start", options),
  speechStop: () => ipcRenderer.invoke("speech:stop"),
  speechFinish: () => ipcRenderer.invoke("speech:finish"),
  onSpeechTranscript: hear("speech:transcript"),
  onSpeechEnd: hear("speech:end"),
  talkShortcut: {
    state: () => ipcRenderer.invoke("talk-shortcut:state"),
    set: (change) => ipcRenderer.invoke("talk-shortcut:set", {
      ...(typeof change?.enabled === "boolean" ? { enabled: change.enabled } : {}),
      ...(typeof change?.key === "string" ? { key: change.key } : {}),
    }),
  },
  callActive: (active) => ipcRenderer.invoke("call:active", active === true).then(() => undefined),
  onOpenAppSettings: (cb) => {
    appSettingsListeners.add(cb);
    queueMicrotask(() => {
      const section = pendingSettingsAction;
      if (!section || !appSettingsListeners.size) return;
      pendingSettingsAction = null;
      for (const listener of appSettingsListeners) listener(section);
    });
    return () => appSettingsListeners.delete(cb);
  },
  onMiniAppReload: (cb) => {
    miniAppReloadListeners.add(cb);
    return () => miniAppReloadListeners.delete(cb);
  },
  openMiniAppPip: (options) => ipcRenderer.invoke("mini-app-pip:open", options),
  closeMiniAppPip: () => ipcRenderer.invoke("mini-app-pip:close"),
  onMiniAppPipState: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on("mini-app-pip:state", handler);
    return () => ipcRenderer.removeListener("mini-app-pip:state", handler);
  },
  /** A chat of this computer's page in a window of its own: the chat without the sidebar (openmausbot://thread/<id>?bot=<id>). */
  chatPopout: {
    open: (link) => ipcRenderer.invoke("chat-popout:open", link),
  },
  /** Electron 32 removed File.path, and only the preload can ask. */
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  /** No screen field: macOS 15+ caches that status per process, so it would lie after a grant. */
  permStatus: () => ipcRenderer.invoke("perm:status"),
  permRequestMic: () => ipcRenderer.invoke("perm:request-mic"),
  permOpenSettings: (pane) => ipcRenderer.invoke("perm:open-settings", pane),
  relaunch: () => ipcRenderer.invoke("desktop:relaunch"),

  openInstallTerminal: (command) => ipcRenderer.invoke("engine:open-terminal", command),
  copyText: (text) => ipcRenderer.invoke("clipboard:write-text", text),
  /** Unlike window.open, this still works after an asynchronous API request. */
  openExternal: (url) => ipcRenderer.invoke("desktop:open-external", url),
  applySkin: (skin) => ipcRenderer.invoke("desktop:skin", skin),
  windowControls: {
    minimize: () => ipcRenderer.invoke("window:minimize"),
    toggleMaximize: () => ipcRenderer.invoke("window:toggle-maximize"),
    close: () => ipcRenderer.invoke("window:close"),
    state: () => ipcRenderer.invoke("window:state"),
    onMaximizedChanged: hear("window:maximized-changed"),
  },
  onPackageInstall: (cb) => {
    packageInstallListeners.add(cb);
    if (pendingPackageInstallUrl) cb(pendingPackageInstallUrl);
    return () => packageInstallListeners.delete(cb);
  },
  onChatLink: (cb) => {
    chatLinkListeners.add(cb);
    if (pendingChatLink) {
      const link = pendingChatLink;
      pendingChatLink = null;
      cb(link);
    }
    return () => chatLinkListeners.delete(cb);
  },
  setUnreadCount: (count) => ipcRenderer.send("desktop:unread-count", count),
  desktopViewer: {
    open: (url, title, contextId) => ipcRenderer.invoke("desktop-viewer:open", url, title, contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-viewer:close", contextId),
    currentState: () => ipcRenderer.invoke("desktop-viewer:state-now"),
    onState: hear("desktop-viewer:state"),
  },
  desktopWorkspace: {
    open: (input) => ipcRenderer.invoke("desktop-workspace:open", input),
    layout: (items) => ipcRenderer.invoke("desktop-workspace:layout", items),
    setInteractive: (contextId) => ipcRenderer.invoke("desktop-workspace:set-interactive", contextId),
    close: (contextId) => ipcRenderer.invoke("desktop-workspace:close", contextId),
    onState: hear("desktop-workspace:state"),
  },
  // This computer's page only: where a bot's Browser panel shows its native browser view.
  browserPane: {
    show: (input) => ipcRenderer.invoke("browser-pane:show", input),
  },
  // This computer's page only: a site's sign-in from the person's own browsers into a bot's, which they start themselves.
  browserCookies: {
    sources: () => ipcRenderer.invoke("browser-cookies:sources"),
    offer: (input) => ipcRenderer.invoke("browser-cookies:offer", input),
    import: (input) => ipcRenderer.invoke("browser-cookies:import", input),
  },
  pickFolder: (current) => ipcRenderer.invoke("desktop:pick-folder", current),
  pickSkillFolder: () => ipcRenderer.invoke("desktop:pick-skill-folder"),
  exportDiagnostics: () => ipcRenderer.invoke("desktop:export-diagnostics"),
  saveFile: (filePath) => invokeWithPlainError("desktop:save-file", filePath),
  openMessageMedia: (route) => ipcRenderer.invoke("desktop:open-message-media", route),
  revealInFolder: (filePath) => ipcRenderer.invoke("desktop:reveal-file", filePath),
  openFolder: (folderPath) => ipcRenderer.invoke("desktop:open-folder", folderPath),
  openHtmlInBrowser: (source, name) => invokeWithPlainError("desktop:open-html", source, name),
  openHtmlFile: (filePath) => ipcRenderer.invoke("desktop:open-html-file", filePath),
  // This app's own logs folder (server.log, desktop-crashes.log, updater.log); the page names no path.
  openLogsFolder: () => ipcRenderer.invoke("desktop:open-logs"),
  // A server's page (My Cloud's or a self-hosted home's) switches it either way only from the person's click.
  openAtLogin: {
    state: () => ipcRenderer.invoke("open-at-login:state"),
    set: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("open-at-login:set", on === true) : Promise.reject(new Error("Use the switch to change whether MausBot opens at login.")),
  },
  setCredential: (name, value, options) => ipcRenderer.invoke("credential:set", name, value, options),
  credentialMode: () => ipcRenderer.sendSync("credential-mode:read"),
  // Saved keys this launch could not read, and "Reset saved keys" (main asks the person first, then restarts).
  credentialStore: {
    unreadable: () => ipcRenderer.invoke("credential-store:unreadable"),
    reset: () => ipcRenderer.invoke("credential-store:reset"),
  },

  // A server's page from the Server menu, once that server is newer than this app, asks for this app's own update from
  // the person's click. It learns only what was done; main asks in a dialog of its own before anything restarts.
  appUpdate: {
    request: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("update:for-server-page") : Promise.reject(new Error("Choose Update app.")),
  },

  updater: {
    check: () => ipcRenderer.invoke("update:check"),
    install: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("update:install") : Promise.reject(new Error("Choose Restart to update.")),
    seen: () => ipcRenderer.invoke("update:seen"),
    onState: (cb) => {
      ipcRenderer
        .invoke("update:get-state")
        .then((s) => cb(s))
        .catch(() => {});
      const handler = (_event, s) => cb(s);
      ipcRenderer.on("update:state", handler);
      return () => ipcRenderer.removeListener("update:state", handler);
    },
  },

  /** MausBot, the Chrome extension, signing in through this app: this app's own page only (never REMOTE_SAFE; main checks
   * the sender again). `connect(id, code)`: the person typed MausBot's code for waiting request `id`; main has the server
   * check it, then gathers its grants and allows it. */
  extensionLogin: {
    connect: (id, code) => ipcRenderer.invoke("extension-login:connect", String(id), String(code ?? "")),
  },

  /** A remote page may read the list but never change where this window goes. */
  environments: {
    state: () => ipcRenderer.invoke("environments:state"),
    switch: (id) => ipcRenderer.invoke("environments:switch", id),
    addFromLink: (link, name) => ipcRenderer.invoke("environments:add-from-link", link, name),
    create: (name, dataDir) => ipcRenderer.invoke("environments:create", name, dataDir),
    pickDir: () => ipcRenderer.invoke("environments:pick-dir"),
    forget: (id, purge) => ipcRenderer.invoke("environments:forget", id, purge === true),
    status: () => ipcRenderer.invoke("environments:status"),
    retry: (id) => ipcRenderer.invoke("environments:retry", ...(typeof id === "string" ? [id] : [])),
    onStatus: hear("environments:status-changed", null),
    onOpenSettings: hear("workspaces:open-settings"),
  },
  cloudAccount: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("cloud-account:state"),
    begin: () => ipcRenderer.invoke("cloud-account:begin"),
    signInAgain: () => ipcRenderer.invoke("cloud-account:signInAgain"),
    reopen: () => ipcRenderer.invoke("cloud-account:reopen"),
    cancel: () => ipcRenderer.invoke("cloud-account:cancel"),
    refresh: () => ipcRenderer.invoke("cloud-account:refresh"),
    signOut: () => ipcRenderer.invoke("cloud-account:signOut"),
    openDashboard: () => ipcRenderer.invoke("cloud-account:openDashboard"),
    offer: () => ipcRenderer.invoke("cloud-account:offer"),
    checkout: (plan, source) => ipcRenderer.invoke("cloud-account:checkout", String(plan), String(source)),
    // The buying sheet: plain text in, outcomes out; the attempt, the token and the checkout page stay in main.
    signInStart: email => ipcRenderer.invoke("cloud-account:signInStart", String(email)),
    signInVerify: code => ipcRenderer.invoke("cloud-account:signInVerify", String(code)),
    signInCancel: () => ipcRenderer.invoke("cloud-account:signInCancel"),
    resetSaved: () => ipcRenderer.invoke("cloud-account:resetSaved"),
    reopenCheckout: (plan, source) => ipcRenderer.invoke("cloud-account:reopenCheckout", String(plan), String(source)),
    copyCheckoutLink: () => ipcRenderer.invoke("cloud-account:copyCheckoutLink"),
    interest: () => ipcRenderer.invoke("cloud-account:interest"),
    look: () => ipcRenderer.invoke("cloud-account:look"),
    setLook: (name, color) => ipcRenderer.invoke("cloud-account:setLook", String(name), String(color)),
    sheet: open => ipcRenderer.invoke("cloud-account:sheet", open === true),
    readySeen: () => ipcRenderer.invoke("cloud-account:readySeen"),
    connectHome: () => ipcRenderer.invoke("cloud-account:connectHome"),
    connectHomeForPhone: () => ipcRenderer.invoke("cloud-account:connectHomeForPhone"),
    openTeam: teamId => ipcRenderer.invoke("cloud-account:openTeam", String(teamId)),
    // Cancel trial / Cancel plan and Keep my plan: the survey's words only; main names the Cloud from the verified session.
    cancelPlan: survey => ipcRenderer.invoke("cloud-account:cancelPlan", survey ?? null),
    keepPlan: () => ipcRenderer.invoke("cloud-account:keepPlan"),
    onState: hear("cloud-account:state-changed"),
    files: {
      state: () => ipcRenderer.invoke("files:state"),
      pickFolder: () => ipcRenderer.invoke("files:pick"),
      checkFolders: paths => ipcRenderer.invoke("files:check", paths),
      share: token => ipcRenderer.invoke("files:share", token),
      stopSharing: folderId => ipcRenderer.invoke("files:stop", folderId),
      answerDeletes: (folderId, remove) => ipcRenderer.invoke("files:deletes", folderId, remove),
      locate: folderId => ipcRenderer.invoke("files:locate", folderId),
      setOutputs: enabled => ipcRenderer.invoke("files:outputs", enabled),
      open: target => ipcRenderer.invoke("files:open", target),
      moreSpace: () => ipcRenderer.invoke("files:more-space"),
      onState: hear("files:state-changed"),
    },
  } : undefined,
  // Either page: the one-time move's line.
  cloudSendPage: process.argv.includes("--omb-company-desktop=1") ? {
    notice: () => ipcRenderer.invoke("cloud-send:notice"),
    dismiss: signature => ipcRenderer.invoke("cloud-send:dismiss", String(signature)),
    moveRetry: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-retry") : Promise.reject(new Error("Choose Try again to move.")),
    // My Cloud's page: a bot of its moving into one of its person's teams.
    teams: () => ipcRenderer.invoke("cloud-send:teams"),
    moveToTeam: (botId, teamId, name) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-move", String(botId), String(teamId), String(name ?? "")) : Promise.reject(new Error("Choose Move to move the bot.")),
    moveToTeamCoded: (botId, teamId, name) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-move-coded", String(botId), String(teamId), String(name ?? "")) : Promise.reject(new Error("Choose Move to move the bot.")),
    teamRetry: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-retry") : Promise.reject(new Error("Choose Try again to move.")),
    openTeam: teamId => ipcRenderer.invoke("cloud-send:team-open", String(teamId)),
    // A team's own page: its person's bots on My Cloud, and one moved in once they agree in main's own confirm.
    teamBring: () => ipcRenderer.invoke("cloud-send:team-bring"),
    teamBringMove: botId => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:team-bring-move", String(botId)) : Promise.reject(new Error("Choose Move to move the bot.")),
    teamBringStatus: () => ipcRenderer.invoke("cloud-send:team-bring-status"),
    // Which of this computer's bots move to My Cloud: asked on either page, and only from the person's click on My Cloud's.
    botMoveState: () => ipcRenderer.invoke("cloud-send:bot-move-state"),
    botChoices: () => ipcRenderer.invoke("cloud-send:bot-choices"),
    moveBots: ids => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-bots", Array.isArray(ids) ? ids.map(String) : []) : Promise.reject(new Error("Choose which bots move.")),
    moveEverything: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-send:move-everything") : Promise.reject(new Error("Choose which bots move.")),
    botMoveRetry: () => ipcRenderer.invoke("cloud-send:bot-move-retry"),
    openMyCloud: () => ipcRenderer.invoke("cloud-send:open-my-cloud"),
    // Settings → MausBot Cloud, Advanced: "Keep this computer's bots on this computer".
    keepHere: () => ipcRenderer.invoke("one-home:keep"),
    setKeepHere: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("one-home:keep-set", on === true) : Promise.reject(new Error("Turn the switch to keep this computer's bots here.")),
    onNotice: hear("cloud-send:notice-changed"),
  } : undefined,
  // This computer's page and My Cloud's own page (main refuses any other): the other one's bots, listed beside this one's.
  placesTogether: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("places-together:state"),
    set: on => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:set", on === true) : Promise.reject(new Error("Turn the switch to list both places' bots.")),
    open: botId => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:open", String(botId)) : Promise.reject(new Error("Choose a bot to open it.")),
    onChanged: hear("places-together:changed", null),
    newBotChoice: () => ipcRenderer.invoke("places-together:new-bot-choice"),
    newBot: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("places-together:new-bot") : Promise.reject(new Error("Choose where the new bot lives.")),
    onNewBot: cb => {
      newBotListeners.add(cb);
      if (pendingNewBotAt !== null && Date.now() - pendingNewBotAt <= NEW_BOT_HELD_MS) hearNewBot();
      pendingNewBotAt = null;
      return () => newBotListeners.delete(cb);
    },
  } : undefined,
  tailnetSync: {
    state: () => ipcRenderer.invoke("tailnet-sync:state"),
    refresh: () => ipcRenderer.invoke("tailnet-sync:refresh"),
    openBot: (peerId, botId) => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("tailnet-sync:open-bot", String(peerId), String(botId))
      : Promise.reject(new Error("Choose a bot to open it.")),
    onChanged: (cb) => {
      const handler = () => cb();
      ipcRenderer.on("tailnet-sync:changed", handler);
      return () => ipcRenderer.removeListener("tailnet-sync:changed", handler);
    },
  },
  // This computer's page only (never in REMOTE_SAFE, and main refuses any other): bots in two places, brought together on one.
  twoPlaces: {
    state: () => ipcRenderer.invoke("two-places:state"),
    accept: key => ipcRenderer.invoke("two-places:accept", String(key)),
    dismiss: key => ipcRenderer.invoke("two-places:dismiss", String(key)),
    onChanged: hear("two-places:changed", null),
  },
  // Who is signed in on this device: this app's own pages only (main checks the sender). No token ever comes through here.
  accounts: process.argv.includes("--omb-company-desktop=1") ? {
    list: () => ipcRenderer.invoke("accounts:list"),
    signOut: id => ipcRenderer.invoke("accounts:sign-out", String(id)),
    addStart: email => ipcRenderer.invoke("accounts:add-start", String(email)),
    addVerify: code => ipcRenderer.invoke("accounts:add-verify", String(code)),
    addBrowser: () => ipcRenderer.invoke("accounts:add-browser"),
    addReopen: () => ipcRenderer.invoke("accounts:add-reopen"),
    addResult: () => ipcRenderer.invoke("accounts:add-result"),
    addCancel: () => ipcRenderer.invoke("accounts:add-cancel"),
    sheetPending: () => ipcRenderer.invoke("accounts:sheet-pending"),
    sheetClosed: () => ipcRenderer.invoke("accounts:sheet-closed"),
    onChanged: hear("accounts:changed", null),
    onOpenSheet: hear("accounts:open-sheet", (request) => request && typeof request === "object" ? request : {}),
  } : undefined,
  // Any place's page: opens the accounts sheet on the rail's page, from the person's click. The page learns nothing of them.
  accountSheet: process.argv.includes("--omb-company-desktop=1") ? {
    offered: () => ipcRenderer.invoke("accounts:offered"),
    who: () => ipcRenderer.invoke("accounts:who"),
    open: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("accounts:open") : Promise.reject(new Error("Choose your account to open it.")),
  } : undefined,
  cloudPlan: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("cloud-plan:state"),
    manage: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:manage") : Promise.reject(new Error("Choose Manage to open your Plan page.")),
    signIn: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("home:sign-in") : Promise.reject(new Error("Choose Sign in to sign in again.")),
    noticeSeen: () => ipcRenderer.invoke("cloud-plan:notice-seen"),
    // The usage meter's Upgrade: both only from the person's click (Upgrade, then the confirm's Upgrade), never by themselves.
    upgradePreview: (plan, source) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:upgrade-preview", String(plan), String(source)) : Promise.reject(new Error("Choose Upgrade to see the price.")),
    upgrade: (plan, source) => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:upgrade", String(plan), String(source)) : Promise.reject(new Error("Choose Upgrade to change your plan.")),
    // Cancel trial / Cancel plan and Keep my plan: only from the person's click; the survey's words only, main names the Cloud.
    cancel: survey => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:cancel", survey ?? null) : Promise.reject(new Error("Choose Cancel to cancel your plan.")),
    keep: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:keep") : Promise.reject(new Error("Choose Keep my plan to keep it.")),
    // The room card's Not now, and Restart now after its upgrade: only from the person's click.
    roomNotNow: id => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:room-not-now", String(id)) : Promise.reject(new Error("Choose Not now.")),
    restartNow: () => navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("cloud-plan:restart-now") : Promise.reject(new Error("Choose Restart now to restart the Cloud.")),
  } : undefined,
  organization: process.argv.includes("--omb-company-desktop=1") ? {
    settingsOpened: () => ipcRenderer.invoke("organization:settings-opened"),
    state: () => ipcRenderer.invoke("organization:state"),
    begin: input => ipcRenderer.invoke("organization:begin", input),
    reopen: () => ipcRenderer.invoke("organization:reopen"),
    cancelEnrollment: () => ipcRenderer.invoke("organization:cancel"),
    refresh: () => ipcRenderer.invoke("organization:refresh"),
    disconnect: () => ipcRenderer.invoke("organization:disconnect"),
    onState: hear("organization:state-changed"),
  } : undefined,
  companyBackups: process.argv.includes("--omb-company-desktop=1") ? {
    state: () => ipcRenderer.invoke("company-backups:state"),
    list: () => ipcRenderer.invoke("company-backups:list"),
    create: input => ipcRenderer.invoke("company-backups:create", input),
    configureSchedule: input => ipcRenderer.invoke("company-backups:configure-schedule", input),
    prepareRestore: input => ipcRenderer.invoke("company-backups:preview", input),
    restore: input => ipcRenderer.invoke("company-backups:restore", input),
    delete: input => ipcRenderer.invoke("company-backups:delete", input),
    cancel: () => ipcRenderer.invoke("company-backups:cancel"),
    onState: hear("company-backups:state-changed"),
  } : undefined,
  computerSharing: {
    state: id => ipcRenderer.invoke("sharing:state", id),
    chooseFolder: () => ipcRenderer.invoke("sharing:folder"),
    save: (id, grant) => ipcRenderer.invoke("sharing:save", id, grant),
    revoke: id => ipcRenderer.invoke("sharing:revoke", id),
    activity: id => ipcRenderer.invoke("sharing:activity", id),
    servers: () => ipcRenderer.invoke("sharing:servers"),
    allow: id => ipcRenderer.invoke("sharing:allow", id),
    pause: () => ipcRenderer.invoke("sharing:pause"),
    resume: () => ipcRenderer.invoke("sharing:resume"),
  },
  confirm: message => ipcRenderer.invoke("dialog:confirm", message),
  /** The window onto My Cloud once it is the person's home: this computer's screen while My Cloud can't be opened, and
   * on My Cloud's own page a new session when its own has ended. */
  home: {
    state: () => ipcRenderer.invoke("home:state"),
    onState: hear("home:state-changed"),
    // `pressed`: Try again's own press (only this computer's screen may ask), never its looks as it opens, comes online or
    // comes to the front.
    retry: pressed => ipcRenderer.invoke("home:retry", pressed === true || (pressed === "focus" ? "focus" : false)),
    remove: () => ipcRenderer.invoke("home:remove"), useHere: () => ipcRenderer.invoke("home:use-here"),
    signIn: () => isLocalPage || navigator.userActivation?.isActive === true
      ? ipcRenderer.invoke("home:sign-in") : Promise.reject(new Error("Choose Sign in to sign in again.")),
    repair: () => ipcRenderer.invoke("home:repair"),
    updating: onHomePage && reloadedForUpdate(),
    power: onHomePage ? (recent) => ipcRenderer.invoke("home:power", recent === true) : undefined,
  },
  updatesConsent: {
    state: () => ipcRenderer.invoke("updates-consent:state"),
    choose: choice => ipcRenderer.invoke("updates-consent:choose", {
      status: String(choice?.status),
      ...(typeof choice?.email === "string" ? { email: choice.email } : {}),
    }),
  },
  desktopProfile: {
    systemName: () => ipcRenderer.invoke("desktop-profile:system-name"),
  },
  desktopNotices: {
    state: () => ipcRenderer.invoke("desktop-notices:state"),
    seen: id => ipcRenderer.invoke("desktop-notices:seen", String(id)),
    // A Cloud or server page on 0.1.135 or older calls this as its Cloud Pro popup opens, and the whole page went blank
    // when it was missing. Nothing asks main any more: never the first showing today, so that page reports nothing.
    shown: () => Promise.resolve(false),
  },
  // A bot's notification, shown by main so its click outlives this page; older apps have no such key and the page shows its own.
  desktopNotifications: {
    show: (note) => ipcRenderer.invoke("desktop-notifications:show", note),
    keepChoices: (choices) => ipcRenderer.invoke("desktop-notifications:choices", choices),
    status: () => ipcRenderer.invoke("desktop-notifications:status"),
    test: (note) => ipcRenderer.invoke("desktop-notifications:test", note),
    openSettings: () => ipcRenderer.invoke("desktop-notifications:open-settings"),
    onDeny: (cb) => {
      notificationDenyListeners.add(cb);
      return () => notificationDenyListeners.delete(cb);
    },
    onOpen: (cb) => {
      notificationOpenListeners.add(cb);
      if (pendingNotificationOpen) {
        const target = pendingNotificationOpen;
        pendingNotificationOpen = null;
        cb(target);
      }
      return () => notificationOpenListeners.delete(cb);
    },
  },
  desktopAnalytics: {
    enabled: () => {
      if (analyticsChoice === undefined) analyticsChoice = savedAnalyticsChoice();
      return analyticsChoice;
    },
    ...(isLocalPage ? { set: enabled => { analyticsChoice = enabled === true; return ipcRenderer.invoke("desktop-analytics:set", analyticsChoice); } } : {}),
  },
  desktopLanguage: {
    choice: () => {
      if (languageChoice === undefined) languageChoice = savedLanguageChoice();
      return languageChoice;
    },
    set: language => {
      languageChoice = String(language);
      return ipcRenderer.invoke("desktop-language:set", languageChoice);
    },
    onChange: listener => {
      languageListeners.add(listener);
      return () => { languageListeners.delete(listener); };
    },
    shown: language => { ipcRenderer.send("desktop-language:shown", String(language)); },
  },
};

contextBridge.exposeInMainWorld(
  "ogb",
  isLocalPage ? bridge : Object.fromEntries(Object.entries(bridge).filter(([key]) => remoteKeys.has(key))),
);
