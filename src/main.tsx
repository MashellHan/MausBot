import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  previewBrowserSignIn, rememberTeamSignIn, takeBrowserSignInFromLocation, takePairingCodeFromLocation, takeInvitedEmailFromLocation,
} from "./lib/session";
import { pairedDestination } from "./lib/paired-destination";
import { forgetSharedSession } from "./lib/session-reuse";
import { readSharedSessionState } from "./lib/shared-session";
import { bootstrapBrand, productName } from "./lib/brand";
import {
  attemptPwaStorageBootAutoHeal,
  bootstrapPwaConfig,
  hasPendingPwaPairHash,
  hasPwaPairedHint,
  isRemotePwaMode,
  isStaticPwaHost,
  remoteFetch,
  type PwaPairingBootResult,
} from "./lib/pwa-config";
import { knownLocales, resolveLocale, t } from "./lib/i18n";
import { loadPageLanguage, startupLocaleTag } from "./lib/language-preference";
import { loadLocaleCorePack } from "./locales";
import { applySkinChoice, readSkin, readSkinChoice, subscribeSkin } from "./lib/skins";
import { syncDocumentThemeColor } from "./lib/boot-shell-theme";
import { applyChatWidth, readChatWidth } from "./lib/chat-width";
import { applyChatTextSize, readChatTextSize } from "./lib/chat-text-size";
import { applyFont, readFont } from "./lib/fonts";
import { applySoftwareRendering } from "./lib/software-rendering";
import { settleInterfaceMode } from "./lib/new-look";
import { PairPage, TeamLeftPage } from "./pair/PairPage";
import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { PageBoundary } from "./components/PageBoundary";
import { clearPwaSnapshotCachePreservingAuth, preloadPwaBootCache, type PwaBootCache } from "./lib/pwa-cache";
import {
  flushPwaCrashLogQueue,
  initPwaCrashSentinel,
  installPwaGlobalCrashHandlers,
  markPwaBootSentinelPhase,
  recordPwaCrashBreadcrumb,
} from "./lib/pwa-crash-log";
import { beginPwaBootSentinel, markPwaBootHealthy } from "./lib/pwa-reload-guard";
import { bootstrapPwaPerf, pwaPerf } from "./lib/pwa-perf";
import { registerPwaServiceWorker } from "./lib/pwa-sw";
import {
  clearPwaBootRecoveryLocks,
  clearPwaShellCaches,
  installStaleModuleRecovery,
} from "./lib/stale-module-recovery";
import { retryDynamicImport } from "./lib/dynamic-import-retry";
import { forgetCachedInventory } from "./lib/connected-apps-cache";
import { endedBeforeReload, forgetEndedSession, tryTailnetPeerReauth, verifyActiveSession } from "./lib/session-ended";
import { startDesktopLaunchMarks } from "./lib/launch-marks";
import { startFirstSnapshot } from "./state/first-snapshot";
import { startStaleChunkGuard } from "./lib/stale-chunk";
import "./styles-boot.css";

bootstrapPwaPerf();
const pwaBootSentinel = beginPwaBootSentinel();
initPwaCrashSentinel({ bootStart: pwaBootSentinel });
installPwaGlobalCrashHandlers();

// Before first paint; settleInterfaceMode must run before applySkin writes omb-skin.
installStaleModuleRecovery();
settleInterfaceMode();
applySkinChoice(readSkinChoice());
syncDocumentThemeColor(readSkin());
subscribeSkin(() => syncDocumentThemeColor(readSkin()));
applyFont(readFont());
applySoftwareRendering();
applyChatWidth(readChatWidth());
applyChatTextSize(readChatTextSize());
const staticPwaHost = isStaticPwaHost(location.hostname);
const hasLocationAuthHash = /[#&](?:pair|signin|code)=/.test(location.hash) || hasPendingPwaPairHash();
const eagerThemeBoot = !staticPwaHost || hasPwaPairedHint() || hasLocationAuthHash || Boolean(window.ogb);
const themeRuntime = eagerThemeBoot
  ? import("./lib/theme/runtime").then((mod) => {
    mod.startTheme();
    return mod;
  }).catch(() => null)
  : null;
const bootSkin = readSkin();
const isElectronWindow = Boolean(window.ogb);
// Non-default skins and Electron desktop boot pages need the full stylesheet; preload before first render to prevent FOUC.
const fullStylesPreload = isElectronWindow || (bootSkin !== "midnight" && bootSkin !== "daylight")
  ? import("./styles.css").catch(() => undefined)
  : null;
// In Electron, preload PageFrame before first render so framed pages never unmount/remount across a Suspense boundary.
let resolvedDesktopPageFrame: ((props: { children: ReactNode }) => ReactNode) | null = null;
const desktopPageFramePreload = isElectronWindow
  ? import("./components/PageFrameBar").then((mod) => {
    resolvedDesktopPageFrame = mod.PageFrame;
    return mod.PageFrame;
  }).catch(() => null)
  : null;
const PAGE_LANGUAGE_BOOT_TIMEOUT_MS = 8_000;
try {
  (window as unknown as { __ombBootMainEntered?: boolean }).__ombBootMainEntered = true;
} catch {}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const done = (value: T) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => done(fallback), timeoutMs);
    promise.then(done, () => done(fallback));
  });
}

function disarmBootRecovery(): void {
  const win = window as unknown as { __ombBootMounted?: boolean; __ombDisarmBootRecovery?: () => void };
  win.__ombBootMounted = true;
  try { win.__ombDisarmBootRecovery?.(); } catch {}
  markPwaBootHealthy();
  markPwaBootSentinelPhase("root_render_called", "mounted");
}

function StorageAutoHealPending() {
  return (
    <div role="status" data-boot-auto-heal="" className="flex min-h-dvh flex-col items-center justify-center gap-3 px-6 text-center text-ink">
      <p className="text-sm text-ink-secondary">{t("pair.pwa.storageBusy")}</p>
      <button type="button" onClick={() => location.reload()} className="rounded-full border border-hairline px-4 py-2 text-sm font-medium text-ink">
        Reload
      </button>
    </div>
  );
}

const bootLocaleCode = resolveLocale(startupLocaleTag(), knownLocales());
const pageLanguage = raceWithTimeout(loadPageLanguage({ boot: true }), PAGE_LANGUAGE_BOOT_TIMEOUT_MS, "en");

// The app is its own chunk, so these pages don't parse it. Everywhere else its fetch starts now, alongside the session
// read, instead of after it. On an unpaired static PWA host (no paired hint and no pairing hash), defer loading the App
// chunk until IndexedDB confirms an existing paired session so cold first-time visits render PairPage immediately.
const PAGES_WITHOUT_THE_APP = new Set(["/home", "/pair", "/desktop-viewer"]);
// A chunk the server no longer serves (a redeploy mid-session) reloads the tab instead of leaving it on the error page.
startStaleChunkGuard();
const loadApp = async () => {
  const appPromise = retryDynamicImport(() => import("./App"));
  const corePromise = loadLocaleCorePack(bootLocaleCode).catch(() => undefined);
  const [mod] = await Promise.all([appPromise, corePromise]);
  return mod;
};
const withTheApp = !PAGES_WITHOUT_THE_APP.has(location.pathname);
const eagerLoadApp = withTheApp && (!staticPwaHost || hasPwaPairedHint() || hasLocationAuthHash);
// Asked before the app's scripts, so it isn't queued behind them on a browser's few connections per server.
if (withTheApp && !isRemotePwaMode() && !staticPwaHost) startFirstSnapshot();
let appPage: Promise<typeof import("./App")> | null = eagerLoadApp ? loadApp() : null;
function takeAppPage(): Promise<typeof import("./App")> {
  if (!appPage) appPage = loadApp();
  const current = appPage;
  return current.catch((error: unknown) => {
    if (appPage === current) appPage = null;
    throw error;
  });
}
if (appPage) {
  void appPage.catch(() => {
    appPage = null;
  });
  startDesktopLaunchMarks();
}

/** A team's name as its server describes itself to anyone (the descriptor's label), null when it can't say. */
const teamName = () => remoteFetch("/.well-known/openmausbot/environment").then((res) => res.json() as Promise<{ label?: unknown; capabilities?: { cloudTeam?: unknown } }>)
  .then((descriptor) => (descriptor.capabilities?.cloudTeam === true && typeof descriptor.label === "string" ? descriptor.label : null), () => null);

/** A page that stands in for the app in the desktop window (waking, signing in, pairing): it keeps the window frame's top
 * bar, so the places' tabs stay where the app's page had them. Outside Electron there is no desktop frame to render. */
const framed = (page: ReactNode): ReactNode => {
  const Frame = resolvedDesktopPageFrame;
  return Frame ? <Frame>{page}</Frame> : page;
};

async function chooseRoot(
  pwaBootPromise: Promise<PwaPairingBootResult>,
  pwaCachePromise: Promise<PwaBootCache | null>,
): Promise<ReactNode> {
  if (desktopPageFramePreload) await desktopPageFramePreload;
  const home = window.ogb?.home;
  if (location.pathname === "/home" && home) {
    const [{ HomeScreen }] = await Promise.all([import("./components/HomeScreen"), pageLanguage]);
    return framed(<HomeScreen bridge={home} manage={window.ogb?.cloudPlan?.manage} />);
  }
  const pwaBoot = await pwaBootPromise;
  pwaPerf.mark("pwa_config_ready", pwaBoot.status);
  recordPwaCrashBreadcrumb({ type: "boot_milestone", code: `pwa_config_${pwaBoot.status}` });
  if (pwaBoot.status === "existing" || pwaBoot.status === "paired") {
    void flushPwaCrashLogQueue();
    if (withTheApp && !appPage) void takeAppPage().catch(() => undefined);
  }
  if (pwaBoot.status === "storage-error") {
    if (attemptPwaStorageBootAutoHeal()) {
      return <StorageAutoHealPending />;
    }
    await pageLanguage;
    pwaPerf.setBootPath("pair");
    return framed(<PairPage initialCode={null} reason={t("pair.pwa.storageBusy")} storageRetry />);
  }
  if (pwaBoot.status === "dpop-key-missing") {
    await pageLanguage;
    pwaPerf.setBootPath("pair");
    return framed(<PairPage initialCode={null} reason={t("pair.pwa.signingKeyLost")} storageRetry />);
  }
  if (pwaBoot.status === "failed") {
    await pageLanguage;
    pwaPerf.setBootPath("pair");
    return framed(<PairPage initialCode={null} reason={pwaBoot.error} />);
  }
  if (pwaBoot.status === "confirm") {
    await pageLanguage;
    pwaPerf.setBootPath("pair");
    return framed(<PairPage initialCode={null} pendingPwaReplace={{ existing: pwaBoot.existing, payload: pwaBoot.payload }} />);
  }
  if (pwaBoot.status === "paired" && location.pathname === "/pair") {
    history.replaceState(null, "", pairedDestination(location.search));
  }
  if (location.pathname === "/pair") {
    pwaPerf.setBootPath("pair");
    const signIn = takeBrowserSignInFromLocation();
    if (signIn) {
      const preview = await previewBrowserSignIn(signIn);
      if (preview) {
        const [{ BrowserSignInPage }] = await Promise.all([import("./pair/BrowserSignInPage"), pageLanguage]);
        return framed(<BrowserSignInPage credential={signIn} owner={preview.owner} team={preview.team} />);
      }
      await pageLanguage;
      return framed(<PairPage initialCode={null} reason={t("pair.browser.signInFailed")} />);
    }
    await pageLanguage;
    return framed(<PairPage initialCode={takePairingCodeFromLocation()} initialEmail={takeInvitedEmailFromLocation()} />);
  }
  if (location.pathname !== "/desktop-viewer") {
    const cached = await pwaCachePromise;
    if (cached) {
      pwaPerf.mark("idb_cache_ready");
      pwaPerf.setBootPath("cached");
      forgetEndedSession();
      void verifyActiveSession();
      const { default: App } = await takeAppPage();
      void (themeRuntime ?? import("./lib/theme/runtime").then((mod) => {
        mod.startTheme();
        return mod;
      }).catch(() => null)).then((mod) => mod?.loadTheme());
      return <App />;
    }
  }
  if (staticPwaHost && !home && pwaBoot.status === "none" && !isRemotePwaMode() && location.pathname !== "/desktop-viewer") {
    await pageLanguage;
    pwaPerf.setBootPath("pair");
    return framed(
      <PairPage
        initialCode={takePairingCodeFromLocation()}
        initialEmail={takeInvitedEmailFromLocation()}
        reason={endedBeforeReload() ? t("pair.sessionEnded") : undefined}
      />,
    );
  }
  await pageLanguage;
  let session = await readSharedSessionState();
  if (session.kind === "unauthenticated" && await tryTailnetPeerReauth()) {
    forgetSharedSession();
    session = await readSharedSessionState();
  }
  if (session.kind === "unauthenticated") {
    forgetCachedInventory();
    if (session.errorKey === "serverError.auth.teamLeft" || session.error === TEAM_LEFT_REFUSAL) return framed(<TeamLeftPage team={await teamName()} />);
    const ended = endedBeforeReload();
    const pair = (
      <PairPage
        initialCode={null}
        reason={ended ? t("pair.sessionEnded") : session.error}
        reasonKey={ended ? undefined : session.errorKey}
      />
    );
    if (home) {
      const { SignedOutAtHome } = await import("./components/HomeScreen");
      return framed(<SignedOutAtHome bridge={home} fallback={pair} />);
    }
    return framed(pair);
  }
  if (session.kind === "unreachable" && !home && !isRemotePwaMode()) {
    const isStandalonePwaHost =
      session.error === "Invalid session response" ||
      (typeof window !== "undefined" &&
        ((typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches) ||
          Boolean((navigator as { standalone?: boolean } | undefined)?.standalone)));
    if (isStandalonePwaHost) {
      const reason = endedBeforeReload()
        ? t("pair.sessionEnded")
        : session.error === "Invalid session response"
          ? undefined
          : t("pair.pwa.offlineUnpaired");
      return framed(<PairPage initialCode={null} reason={reason} storageRetry={session.error !== "Invalid session response"} />);
    }
  }
  forgetEndedSession();
  if (session.kind === "session") rememberTeamSignIn(session.teamSignIn);
  if (session.kind === "loopback" && session.trust === "service") {
    return framed(<PairPage initialCode={null} reason={t("pair.serviceTrust")} />);
  }
  if (location.pathname === "/desktop-viewer") {
    const [{ DesktopViewer }] = await Promise.all([import("./components/DesktopViewer"), import("./styles.css")]);
    return <DesktopViewer />;
  }
  const { default: App } = await takeAppPage();
  pwaPerf.setBootPath("network");
  void (themeRuntime ?? import("./lib/theme/runtime").then((mod) => {
    mod.startTheme();
    return mod;
  }).catch(() => null)).then((mod) => mod?.loadTheme());
  return <App />;
}

// The window is named before the brand file is asked for: the answer only ever renames it.
document.title = productName();
const pwaBoot = window.ogb?.home && location.pathname === "/home"
  ? Promise.resolve<PwaPairingBootResult>({ status: "none" })
  : bootstrapPwaConfig().catch((error: unknown): PwaPairingBootResult => ({
    status: "failed",
    error: error instanceof Error ? error.message : String(error),
  }));
const pwaCache = pwaBoot.then((result) => {
  if (
    (result.status === "existing" || result.status === "paired") &&
    location.pathname !== "/pair" &&
    location.pathname !== "/desktop-viewer" &&
    !(window.ogb?.home && location.pathname === "/home")
  ) {
    if (pwaBootSentinel.safeMode) {
      // Bypass potentially poisoned IDB snapshot/lastPlace while preserving omb-pwa-auth-v1 pairing credentials.
      void clearPwaSnapshotCachePreservingAuth(result.auth.ownerKey).catch(() => {});
      return null;
    }
    return preloadPwaBootCache(result.auth).catch(() => null);
  }
  return null;
});
// Brand overrides are non-blocking: document.title is already set from productName() and brand updates apply asynchronously.
void pwaBoot.then(async (result) => {
  if (result.status === "storage-error" || result.status === "dpop-key-missing" || result.status === "confirm" || result.status === "failed") {
    return;
  }
  if (staticPwaHost && result.status === "none" && !isRemotePwaMode()) {
    return;
  }
  await pwaCache;
  void bootstrapBrand().catch(() => undefined);
});

const rootEl = document.getElementById("root")!;
let root: ReturnType<typeof createRoot> | null = null;
function draw(page: React.ReactNode): void {
  root ??= createRoot(rootEl);
  root.render(<StrictMode><PageBoundary frameError={framed}>{page}</PageBoundary></StrictMode>);
}

function recoverAndReload(): void {
  clearPwaBootRecoveryLocks();
  void clearPwaShellCaches().finally(() => {
    location.reload();
  });
}

function startupNotice(failed: boolean, error?: unknown): void {
  try {
    draw(framed(
      <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-app p-6 text-center text-sm text-ink">
        <p role={failed ? "alert" : "status"}>{t(failed ? "page.broken.title" : "cloudWork.longer")}</p>
        <button type="button" className="ui-button" onClick={recoverAndReload}>{t("page.broken.reload")}</button>
      </main>,
    ));
  } catch {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("role", failed ? "alert" : "status");
    wrapper.style.cssText = "min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;text-align:center;font-family:system-ui,sans-serif;";
    const box = document.createElement("div");
    const msg = document.createElement("p");
    const detail = failed && error !== undefined ? (error instanceof Error ? error.message : String(error)).trim() : "";
    msg.textContent = detail || t(failed ? "page.broken.title" : "cloudWork.longer");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = t("page.broken.reload");
    btn.style.cssText = "margin-top:12px;padding:8px 14px;border-radius:6px;border:1px solid currentColor;background:transparent;cursor:pointer;";
    btn.onclick = recoverAndReload;
    box.append(msg, btn);
    wrapper.append(box);
    rootEl.replaceChildren(wrapper);
  }
}

const slowStart = setTimeout(() => startupNotice(false), 12_000);
void Promise.all([
  chooseRoot(pwaBoot, pwaCache),
  pageLanguage.then((lang) => {
    pwaPerf.mark("locale_ready", lang);
    return lang;
  }).catch(() => "en"),
  fullStylesPreload ?? Promise.resolve(),
])
  .then(([page]) => {
    clearTimeout(slowStart);
    disarmBootRecovery();
    pwaPerf.mark("root_render_called");
    draw(page ?? <StorageAutoHealPending />);
    void registerPwaServiceWorker();
  })
  .catch((error: unknown) => {
    clearTimeout(slowStart);
    disarmBootRecovery();
    startupNotice(true, error);
  });
