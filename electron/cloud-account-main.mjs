import { CHECKOUT_SOURCES, cloudMenuSublabel } from "./cloud-account.mjs";
import { cloudLinkOpensSheet, colorDotIcons, createCloudReadyNotice } from "./cloud-buy.mjs";
import { isCloudHomeEntry } from "./cloud-home.mjs";

/**
 * Coordinates MausBot Cloud offers brand probing, Cloud menu sublabels/options/refresh,
 * the "Add a Cloud..." sheet / Cloud deep-link / Cloud settings navigation flows,
 * Cloud-ready notifications, and `cloud-account:*` IPC handlers.
 */
export function createCloudMainCoordinator({
  app,
  nativeImage,
  Notification,
  fetchImpl = fetch,
  getServerPort,
  isServerReady,
  getDesktopRemoteAccess,
  getCloudAccount,
  ensureCloudAccount,
  cloudAccountRestored,
  getAccounts,
  getEnvironmentsState,
  getRememberedHome,
  getMainWindow,
  createWindow,
  getDesktopTray,
  appWindows,
  activateExistingWindow,
  activeRemote,
  withActive,
  persistEnvironments,
  LOCAL_ID,
  senderIsLocal,
  rendererOrigin,
  nativeText,
  nativeT,
  workspaceMenuAction,
  refreshApplicationMenu,
  getHomeWindow,
  showHome,
  connectCloudHome,
  getCloudBuy,
  getCloudLook,
}) {
  let brandedBuild = null;
  let cloudMenuKey = "";

  const menuDate = value =>
    new Intl.DateTimeFormat(nativeText.intlTag(), { day: "numeric", month: "short" }).format(new Date(value));
  const cloudColorDot = colorDotIcons(nativeImage);

  async function readOfferBrand() {
    if (brandedBuild !== null || !app.isPackaged || getDesktopRemoteAccess()) return;
    const status = await fetchImpl(`http://127.0.0.1:${getServerPort()}/api/brand`, {
      signal: AbortSignal.timeout(3_000),
    })
      .then(res => (res.ok ? res.json() : null))
      .catch(() => null);
    if (!status || brandedBuild !== null) return;
    brandedBuild = status.source === "file";
    refreshApplicationMenu();
  }

  function offersAllowed() {
    return app.isPackaged && !getDesktopRemoteAccess() && brandedBuild === false;
  }

  async function offersReady() {
    if (brandedBuild === null && isServerReady()) await readOfferBrand();
    return offersAllowed();
  }

  function homeEntry() {
    const homeOrigin = getCloudAccount()?.homeTarget()?.origin ?? null;
    return (
      getEnvironmentsState().environments.find(candidate =>
        isCloudHomeEntry(candidate, { homeOrigin, remembered: getRememberedHome() }),
      ) ?? null
    );
  }

  function menuSublabels() {
    const entry = homeEntry();
    const line = entry ? cloudMenuSublabel(getCloudAccount()?.state(), menuDate, nativeT) : null;
    return entry && line ? { [entry.id]: line } : {};
  }

  function menuOptions(source = "app_menu") {
    return {
      sublabels: menuSublabels(),
      iconFor: cloudColorDot,
      ...(offersAllowed() ? { onAddCloud: () => void workspaceMenuAction(() => openAdd(source)) } : {}),
    };
  }

  function refreshMenus() {
    const key = JSON.stringify([offersAllowed(), menuSublabels()]);
    if (key === cloudMenuKey) return;
    cloudMenuKey = key;
    refreshApplicationMenu();
  }

  /** Add a Cloud… is always the sheet on this computer's page, which says what is true now (setting up, one Cloud for now). */
  async function openAdd(source) {
    if (!offersAllowed() || !isServerReady()) return;
    await cloudAccountRestored();
    const envs = getEnvironmentsState();
    if (activeRemote(envs)) persistEnvironments(withActive(envs, LOCAL_ID));
    const currentWin = getMainWindow();
    const win = currentWin && !currentWin.isDestroyed() ? currentWin : createWindow({ deferNavigation: true });
    if (!getDesktopTray()?.show()) activateExistingWindow(appWindows());
    const action = source === "app_howto" ? "cloud-add-howto" : "cloud-add";
    if (!win.webContents.isLoadingMainFrame() && senderIsLocal({ sender: win.webContents })) {
      win.webContents.send("app:open-settings", action);
    } else {
      await win.loadURL(`${rendererOrigin()}/?desktop-settings=${action}`);
    }
  }

  async function openEntry() {
    if (!app.isPackaged) throw new Error("MausBot Cloud requires the installed desktop app.");
    if (getDesktopRemoteAccess()) {
      throw new Error("This app is connected to another computer. Disconnect it to use MausBot Cloud on this computer.");
    }
    if (!isServerReady()) throw new Error("This installation is unavailable. Restart the app and open My Cloud again.");
    await cloudAccountRestored();
    if ((await getHomeWindow().refresh()).kind !== "computer") {
      await showHome({ place: "cloud" });
      return true;
    }
    const envs = getEnvironmentsState();
    const active = activeRemote(envs);
    const account = getCloudAccount();
    const showingCloud = Boolean(active) && active.origin === account?.homeTarget()?.origin;
    if (active && !showingCloud) persistEnvironments(withActive(envs, LOCAL_ID));
    const currentWin = getMainWindow();
    const win = currentWin && !currentWin.isDestroyed() ? currentWin : createWindow({ deferNavigation: !showingCloud });
    if (showingCloud) return true;
    const action = cloudLinkOpensSheet(account?.state()) ? "cloud-add" : "cloud";
    void account?.refresh().catch(() => {});
    if (!win.webContents.isLoadingMainFrame() && senderIsLocal({ sender: win.webContents })) {
      win.webContents.send("app:open-settings", action);
    } else {
      await win.loadURL(`${rendererOrigin()}/?desktop-settings=${action}`);
    }
    return true;
  }

  async function openSettings() {
    if (!app.isPackaged || getDesktopRemoteAccess() || !isServerReady()) return;
    if (getHomeWindow().cloudOrigin()) {
      await showHome({ place: "cloud" });
      if (!getDesktopTray()?.show()) activateExistingWindow(appWindows());
      const currentWin = getMainWindow();
      if (currentWin && !currentWin.isDestroyed()) currentWin.webContents.send("app:open-settings", "cloud-settings");
      return;
    }
    const envs = getEnvironmentsState();
    if (activeRemote(envs)) persistEnvironments(withActive(envs, LOCAL_ID));
    const currentWin = getMainWindow();
    const win = currentWin && !currentWin.isDestroyed() ? currentWin : createWindow({ deferNavigation: true });
    if (!getDesktopTray()?.show()) activateExistingWindow(appWindows());
    if (!win.webContents.isLoadingMainFrame() && senderIsLocal({ sender: win.webContents })) {
      win.webContents.send("app:open-settings", "cloud-settings");
    } else {
      await win.loadURL(`${rendererOrigin()}/?desktop-settings=cloud-settings`);
    }
  }

  const announceReady = createCloudReadyNotice({
    Notification,
    focused: () => {
      const win = getMainWindow();
      return Boolean(win && !win.isDestroyed() && win.isFocused());
    },
    sheetOpen: () => getCloudBuy().sheetOpen(),
    name: () => getCloudLook().current().name,
    shown: () => getCloudAccount()?.checkoutDone(),
    t: nativeT,
    open: () => {
      if (!getDesktopTray()?.show()) activateExistingWindow(appWindows());
      void workspaceMenuAction(() => (getHomeWindow().cloudOrigin() ? showHome({ place: "cloud" }) : connectCloudHome()));
    },
  });

  function installIpc({ ipcMain, localWorkspaceOnly }) {
    // No renderer-supplied address, token, paid flag or callback can choose an account or activate Pro.
    for (const method of ["state", "begin", "signInAgain", "reopen", "cancel", "refresh", "signOut", "openDashboard", "offer", "resetSaved"]) {
      ipcMain.handle(`cloud-account:${method}`, localWorkspaceOnly(`cloud-account:${method}`, () =>
        (method === "signOut" ? getAccounts().signOutActive() : ensureCloudAccount()[method]()),
      ));
    }
    ipcMain.handle("cloud-account:checkout", localWorkspaceOnly("cloud-account:checkout", async (_event, plan, source) => {
      if (!(await offersReady())) throw new Error("MausBot Cloud isn't offered in this app.");
      const client = ensureCloudAccount();
      if (typeof plan !== "string" || !CHECKOUT_SOURCES.includes(source)) throw new Error("Choose a plan to continue.");
      const offer = await client.offer();
      if (!offer?.plans.some(entry => entry.tier === plan)) throw new Error("Choose a plan to continue.");
      return client.checkout(plan, source);
    }));
    // The machine and its code come from the verified session in main, never from the renderer.
    ipcMain.handle("cloud-account:connectHome", localWorkspaceOnly("cloud-account:connectHome", () => connectCloudHome()));
    ipcMain.handle("cloud-account:connectHomeForPhone", localWorkspaceOnly("cloud-account:connectHomeForPhone", () => connectCloudHome("phone")));
    // The page names a team only; the team and its Cloud come from the verified session, opened as the switcher opens it.
    ipcMain.handle("cloud-account:openTeam", localWorkspaceOnly("cloud-account:openTeam", async (_event, teamId) => {
      const current = ensureCloudAccount().state();
      const team = current.status === "connected" ? current.teams?.find(entry => entry.id === teamId) ?? null : null;
      if (!team) throw new Error("You're not in that team.");
      getHomeWindow().cancel();
      await showHome({ place: { team: team.id, name: team.name } });
    }));
    // Cancel trial / Cancel plan and Keep my plan: the page sends the survey's words only; the Cloud is the verified session's own.
    ipcMain.handle("cloud-account:cancelPlan", localWorkspaceOnly("cloud-account:cancelPlan", (_event, survey) => ensureCloudAccount().cancelPlan(survey)));
    ipcMain.handle("cloud-account:keepPlan", localWorkspaceOnly("cloud-account:keepPlan", () => ensureCloudAccount().keepPlan()));
  }

  return {
    readOfferBrand,
    offersAllowed,
    offersReady,
    homeEntry,
    menuSublabels,
    menuOptions,
    refreshMenus,
    openAdd,
    openEntry,
    openSettings,
    announceReady,
    installIpc,
  };
}
