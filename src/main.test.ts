// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TEAM_LEFT_REFUSAL } from "../shared/cloud-hints";
import { setLocale, t } from "./lib/i18n";
import type { PwaPairingBootResult } from "./lib/pwa-config";
import type { SessionState } from "./lib/session";

const mocks = vi.hoisted(() => ({
  renderCalls: [] as Array<{ rootEl: Element; node: ReactNode }>,
  createRootImpl: null as ((rootEl: Element) => { render: (node: ReactNode) => void }) | null,
  attemptPwaStorageBootAutoHeal: vi.fn(() => false),
  bootstrapPwaConfig: vi.fn<() => Promise<PwaPairingBootResult>>(async () => ({ status: "none" })),
  hasPendingPwaPairHash: vi.fn(() => false),
  hasPwaPairedHint: vi.fn(() => false),
  isRemotePwaMode: vi.fn(() => false),
  isStaticPwaHost: vi.fn(() => false),
  remoteFetch: vi.fn(async () => ({
    json: async () => ({ capabilities: { cloudTeam: true }, label: "Acme Team" }),
  })),
  preloadPwaBootCache: vi.fn(async () => null as unknown),
  clearPwaSnapshotCachePreservingAuth: vi.fn(async () => {}),
  beginPwaBootSentinel: vi.fn(() => ({ bootId: "b-test", previousDirty: false, dirtyCount: 0, safeMode: false })),
  markPwaBootHealthy: vi.fn(),
  bootstrapBrand: vi.fn(async () => {}),
  productName: vi.fn(() => "MausBot"),
  loadPageLanguage: vi.fn(async () => "en"),
  loadLocaleCorePack: vi.fn(async () => ({})),
  startupLocaleTag: vi.fn(() => "en"),
  canSkipBlockingLocaleLoad: vi.fn(() => true),
  syncDocumentThemeColor: vi.fn(),
  readSessionState: vi.fn<() => Promise<SessionState>>(async () => ({ kind: "loopback" })),
  rememberTeamSignIn: vi.fn(),
  previewBrowserSignIn: vi.fn(async () => null as { owner: string; team: string } | null),
  takeBrowserSignInFromLocation: vi.fn(() => null as string | null),
  takePairingCodeFromLocation: vi.fn(() => null as string | null),
  takeInvitedEmailFromLocation: vi.fn(() => null as string | null),
  pairedDestination: vi.fn(() => "/"),
  endedBeforeReload: vi.fn(() => false),
  forgetEndedSession: vi.fn(),
  tryTailnetPeerReauth: vi.fn(async () => false),
  verifyActiveSession: vi.fn(async () => {}),
  registerPwaServiceWorker: vi.fn(async () => {}),
  installStaleModuleRecovery: vi.fn(),
  settleInterfaceMode: vi.fn(),
  applySkinChoice: vi.fn(),
  readSkin: vi.fn(() => "midnight"),
  readSkinChoice: vi.fn(() => "system"),
  subscribeSkin: vi.fn(() => () => {}),
  applyFont: vi.fn(),
  readFont: vi.fn(() => "sans"),
  applySoftwareRendering: vi.fn(),
  applyChatWidth: vi.fn(),
  readChatWidth: vi.fn(() => "standard"),
  applyChatTextSize: vi.fn(),
  readChatTextSize: vi.fn(() => "default"),
  loadTheme: vi.fn(async () => {}),
  startTheme: vi.fn(),
  bootstrapPwaPerf: vi.fn(),
  pwaPerfMark: vi.fn(),
  pwaPerfSetBootPath: vi.fn(),
  startDesktopLaunchMarks: vi.fn(),
  lastRenderedTag: null as string | null,
  lastRenderedProps: null as Record<string, unknown> | null,
}));

vi.mock("react-dom/client", () => ({
  createRoot: (rootEl: Element) => {
    if (mocks.createRootImpl) return mocks.createRootImpl(rootEl);
    return {
      render: (node: ReactNode) => {
        mocks.renderCalls.push({ rootEl, node });
      },
    };
  },
}));

vi.mock("./styles.css", () => ({}));
vi.mock("./styles-boot.css", () => ({}));

vi.mock("./lib/session", () => ({
  previewBrowserSignIn: mocks.previewBrowserSignIn,
  readSessionState: mocks.readSessionState,
  rememberTeamSignIn: mocks.rememberTeamSignIn,
  takeBrowserSignInFromLocation: mocks.takeBrowserSignInFromLocation,
  takePairingCodeFromLocation: mocks.takePairingCodeFromLocation,
  takeInvitedEmailFromLocation: mocks.takeInvitedEmailFromLocation,
}));

vi.mock("./lib/paired-destination", () => ({
  pairedDestination: mocks.pairedDestination,
}));
vi.mock("./lib/phone-pairing", () => ({
  pairedDestination: mocks.pairedDestination,
}));

vi.mock("./lib/brand", () => ({
  bootstrapBrand: mocks.bootstrapBrand,
  productName: mocks.productName,
}));

vi.mock("./lib/pwa-config", () => ({
  attemptPwaStorageBootAutoHeal: mocks.attemptPwaStorageBootAutoHeal,
  bootstrapPwaConfig: mocks.bootstrapPwaConfig,
  hasPendingPwaPairHash: mocks.hasPendingPwaPairHash,
  hasPwaPairedHint: mocks.hasPwaPairedHint,
  isRemotePwaMode: mocks.isRemotePwaMode,
  isStaticPwaHost: mocks.isStaticPwaHost,
  remoteFetch: mocks.remoteFetch,
}));

vi.mock("./lib/language-preference", () => ({
  loadPageLanguage: mocks.loadPageLanguage,
  startupLocaleTag: mocks.startupLocaleTag,
}));

vi.mock("./locales", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./locales")>();
  return {
    ...actual,
    loadLocaleCorePack: mocks.loadLocaleCorePack,
  };
});

vi.mock("./lib/skins", () => ({
  applySkinChoice: mocks.applySkinChoice,
  readSkin: mocks.readSkin,
  readSkinChoice: mocks.readSkinChoice,
  subscribeSkin: mocks.subscribeSkin,
}));

vi.mock("./lib/boot-shell-theme", () => ({
  canSkipBlockingLocaleLoad: mocks.canSkipBlockingLocaleLoad,
  syncDocumentThemeColor: mocks.syncDocumentThemeColor,
}));

vi.mock("./lib/chat-width", () => ({
  applyChatWidth: mocks.applyChatWidth,
  readChatWidth: mocks.readChatWidth,
}));

vi.mock("./lib/chat-text-size", () => ({
  applyChatTextSize: mocks.applyChatTextSize,
  readChatTextSize: mocks.readChatTextSize,
}));

vi.mock("./lib/fonts", () => ({
  applyFont: mocks.applyFont,
  readFont: mocks.readFont,
}));

vi.mock("./lib/software-rendering", () => ({
  applySoftwareRendering: mocks.applySoftwareRendering,
}));

vi.mock("./lib/theme/runtime", () => ({
  loadTheme: mocks.loadTheme,
  startTheme: mocks.startTheme,
}));

vi.mock("./lib/new-look", () => ({
  settleInterfaceMode: mocks.settleInterfaceMode,
}));

vi.mock("./lib/pwa-cache", () => ({
  preloadPwaBootCache: mocks.preloadPwaBootCache,
  clearPwaSnapshotCachePreservingAuth: mocks.clearPwaSnapshotCachePreservingAuth,
}));

vi.mock("./lib/pwa-reload-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/pwa-reload-guard")>();
  return {
    ...actual,
    beginPwaBootSentinel: mocks.beginPwaBootSentinel,
    markPwaBootHealthy: mocks.markPwaBootHealthy,
  };
});

vi.mock("./lib/pwa-perf", () => ({
  bootstrapPwaPerf: mocks.bootstrapPwaPerf,
  readPwaBootBreadcrumbs: () => [],
  pwaPerf: {
    mark: mocks.pwaPerfMark,
    setBootPath: mocks.pwaPerfSetBootPath,
  },
}));

vi.mock("./lib/pwa-sw", () => ({
  registerPwaServiceWorker: mocks.registerPwaServiceWorker,
}));

vi.mock("./lib/stale-module-recovery", () => ({
  installStaleModuleRecovery: mocks.installStaleModuleRecovery,
  clearPwaShellCaches: vi.fn(async () => {}),
  clearPwaBootRecoveryLocks: vi.fn(),
}));

vi.mock("./lib/session-ended", () => ({
  endedBeforeReload: mocks.endedBeforeReload,
  forgetEndedSession: mocks.forgetEndedSession,
  tryTailnetPeerReauth: mocks.tryTailnetPeerReauth,
  verifyActiveSession: mocks.verifyActiveSession,
}));

vi.mock("./lib/launch-marks", () => ({
  startDesktopLaunchMarks: mocks.startDesktopLaunchMarks,
}));

function stubComponent(tag: string) {
  return function Stub(props: Record<string, unknown>) {
    mocks.lastRenderedTag = tag;
    mocks.lastRenderedProps = props;
    return createElement("div", { "data-stub": tag });
  };
}

const AppStub = stubComponent("App");
const DesktopViewerStub = stubComponent("DesktopViewer");
const HomeScreenStub = stubComponent("HomeScreen");
const SignedOutAtHomeStub = stubComponent("SignedOutAtHome");
const PairPageStub = stubComponent("PairPage");
const TeamLeftPageStub = stubComponent("TeamLeftPage");
const BrowserSignInPageStub = stubComponent("BrowserSignInPage");
const PageFrameStub = ({ children }: { children?: ReactNode }) => children ?? null;

vi.mock("./App", () => ({ default: AppStub }));
vi.mock("./components/DesktopViewer", () => ({ DesktopViewer: DesktopViewerStub }));
vi.mock("./components/HomeScreen", () => ({
  HomeScreen: HomeScreenStub,
  SignedOutAtHome: SignedOutAtHomeStub,
}));
vi.mock("./pair/PairPage", () => ({
  PairPage: PairPageStub,
  TeamLeftPage: TeamLeftPageStub,
}));
vi.mock("./pair/BrowserSignInPage", () => ({
  BrowserSignInPage: BrowserSignInPageStub,
}));
vi.mock("./components/PageFrameBar", () => ({
  PageFrame: PageFrameStub,
}));
vi.mock("./components/PageBoundary", () => ({
  PageBoundary: ({ children }: { children?: ReactNode }) => children ?? null,
}));

const originalOgb = (window as unknown as { ogb?: unknown }).ogb;

function setPath(path: string) {
  window.history.replaceState(null, "", path);
}

function setOgb(value: Record<string, unknown> | undefined) {
  (window as unknown as { ogb?: unknown }).ogb = value;
}

function unwrapRenderedChild(node: ReactNode): { type: unknown; props: Record<string, unknown> } {
  const strict = node as { props: { children: { props: { children: { type: unknown; props: Record<string, unknown> } } } } };
  const child = strict.props.children.props.children;
  return child.type === PageFrameStub ? (child.props.children as { type: unknown; props: Record<string, unknown> }) : child;
}

async function bootMain() {
  vi.resetModules();
  await import("./main");
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  setLocale("en");
  document.body.innerHTML = '<div id="root"></div>';
  setPath("/");
  setOgb(undefined);
  mocks.renderCalls.length = 0;
  mocks.createRootImpl = null;
  mocks.attemptPwaStorageBootAutoHeal.mockReset().mockReturnValue(false);
  mocks.bootstrapPwaConfig.mockReset().mockResolvedValue({ status: "none" });
  mocks.isRemotePwaMode.mockReset().mockReturnValue(false);
  mocks.remoteFetch.mockReset().mockResolvedValue({
    json: async () => ({ capabilities: { cloudTeam: true }, label: "Acme Team" }),
  });
  mocks.preloadPwaBootCache.mockReset().mockResolvedValue(null);
  mocks.clearPwaSnapshotCachePreservingAuth.mockReset().mockResolvedValue(undefined);
  mocks.beginPwaBootSentinel.mockReset().mockReturnValue({ bootId: "b-test", previousDirty: false, dirtyCount: 0, safeMode: false });
  mocks.markPwaBootHealthy.mockReset();
  mocks.bootstrapBrand.mockReset().mockResolvedValue(undefined);
  mocks.productName.mockReset().mockReturnValue("MausBot");
  mocks.loadPageLanguage.mockReset().mockResolvedValue("en");
  mocks.loadLocaleCorePack.mockReset().mockResolvedValue({});
  mocks.startupLocaleTag.mockReset().mockReturnValue("en");
  mocks.canSkipBlockingLocaleLoad.mockReset().mockReturnValue(true);
  mocks.syncDocumentThemeColor.mockReset();
  mocks.readSessionState.mockReset().mockResolvedValue({ kind: "loopback" });
  mocks.rememberTeamSignIn.mockReset();
  mocks.previewBrowserSignIn.mockReset().mockResolvedValue(null);
  mocks.takeBrowserSignInFromLocation.mockReset().mockReturnValue(null);
  mocks.takePairingCodeFromLocation.mockReset().mockReturnValue(null);
  mocks.takeInvitedEmailFromLocation.mockReset().mockReturnValue(null);
  mocks.pairedDestination.mockReset().mockReturnValue("/");
  mocks.endedBeforeReload.mockReset().mockReturnValue(false);
  mocks.forgetEndedSession.mockReset();
  mocks.tryTailnetPeerReauth.mockReset().mockResolvedValue(false);
  mocks.verifyActiveSession.mockReset().mockResolvedValue(undefined);
  mocks.registerPwaServiceWorker.mockReset().mockResolvedValue(undefined);
  mocks.installStaleModuleRecovery.mockReset();
  mocks.settleInterfaceMode.mockReset();
  mocks.applySkinChoice.mockReset();
  mocks.readSkin.mockReset().mockReturnValue("midnight");
  mocks.readSkinChoice.mockReset().mockReturnValue("system");
  mocks.subscribeSkin.mockReset().mockReturnValue(() => {});
  mocks.applyFont.mockReset();
  mocks.readFont.mockReset().mockReturnValue("sans");
  mocks.applySoftwareRendering.mockReset();
  mocks.applyChatWidth.mockReset();
  mocks.readChatWidth.mockReset().mockReturnValue("standard");
  mocks.applyChatTextSize.mockReset();
  mocks.readChatTextSize.mockReset().mockReturnValue("default");
  mocks.loadTheme.mockReset().mockResolvedValue(undefined);
  mocks.startTheme.mockReset();
  mocks.bootstrapPwaPerf.mockReset();
  mocks.pwaPerfMark.mockReset();
  mocks.pwaPerfSetBootPath.mockReset();
  mocks.startDesktopLaunchMarks.mockReset();
  mocks.lastRenderedTag = null;
  mocks.lastRenderedProps = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  (window as unknown as { ogb?: unknown }).ogb = originalOgb;
});

describe("src/main.tsx bootstrap and routing", () => {
  it("runs pre-paint initialization, loads App on normal session, remembers team sign-in, and registers service worker", async () => {
    mocks.readSessionState.mockResolvedValue({
      kind: "session",
      id: "sess-1",
      label: "Laptop",
      scopes: ["admin"],
      expiresAt: Date.now() + 60_000,
      teamSignIn: "https://cloud.example.test/team",
    });

    await bootMain();

    expect(document.title).toBe("MausBot");
    expect(mocks.bootstrapPwaPerf).toHaveBeenCalledTimes(1);
    expect(mocks.installStaleModuleRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.settleInterfaceMode).toHaveBeenCalledTimes(1);
    expect(mocks.applySkinChoice).toHaveBeenCalledWith("system");
    expect(mocks.syncDocumentThemeColor).toHaveBeenCalledWith("midnight");
    expect(mocks.applyFont).toHaveBeenCalledWith("sans");
    expect(mocks.applySoftwareRendering).toHaveBeenCalledTimes(1);
    expect(mocks.applyChatWidth).toHaveBeenCalledWith("standard");
    expect(mocks.applyChatTextSize).toHaveBeenCalledWith("default");
    expect(mocks.startTheme).toHaveBeenCalledTimes(1);
    expect(mocks.startDesktopLaunchMarks).toHaveBeenCalledTimes(1);
    expect(mocks.forgetEndedSession).toHaveBeenCalledTimes(1);
    expect(mocks.rememberTeamSignIn).toHaveBeenCalledWith("https://cloud.example.test/team");
    expect(mocks.loadTheme).toHaveBeenCalledTimes(1);
    expect(mocks.pwaPerfSetBootPath).toHaveBeenCalledWith("network");
    expect(mocks.registerPwaServiceWorker).toHaveBeenCalledTimes(1);

    expect(mocks.renderCalls).toHaveLength(1);
    const child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(AppStub);
  });

  it("renders HomeScreen directly on /home with window.ogb.home without calling bootstrapPwaConfig", async () => {
    const homeBridge = { open: vi.fn() };
    const manageFn = vi.fn();
    setOgb({ home: homeBridge, cloudPlan: { manage: manageFn } });
    setPath("/home");

    await bootMain();

    expect(mocks.bootstrapPwaConfig).not.toHaveBeenCalled();
    expect(mocks.startDesktopLaunchMarks).not.toHaveBeenCalled();
    const child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(HomeScreenStub);
    expect(child.props).toEqual({ bridge: homeBridge, manage: manageFn });
  });

  it("attempts one-shot auto-heal with visible Reload fallback on storage-error and falls back to PairPage when cooldown blocks reload", async () => {
    const disarmSpy = vi.fn();
    (window as unknown as { __ombBootMounted?: boolean; __ombDisarmBootRecovery?: () => void }).__ombDisarmBootRecovery = disarmSpy;
    mocks.attemptPwaStorageBootAutoHeal.mockReturnValueOnce(true);
    mocks.bootstrapPwaConfig.mockResolvedValue({ status: "storage-error", error: "IDB locked" });
    await bootMain();
    expect(mocks.attemptPwaStorageBootAutoHeal).toHaveBeenCalledTimes(1);
    expect(disarmSpy).toHaveBeenCalledTimes(1);
    expect((window as unknown as { __ombBootMounted?: boolean }).__ombBootMounted).toBe(true);
    // Auto-heal renders a lightweight status + manual Reload placeholder instead of a blank null screen.
    const autoHealChild = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(autoHealChild).not.toBeNull();
    expect(typeof autoHealChild.type).toBe("function");

    // When cooldown blocks reload, PairPage with storageRetry is shown instead of looping.
    mocks.renderCalls.length = 0;
    mocks.attemptPwaStorageBootAutoHeal.mockReturnValueOnce(false);
    await bootMain();
    const child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ initialCode: null, reason: t("pair.pwa.storageBusy"), storageRetry: true });
  });

  it("does not hang boot indefinitely when non-English pageLanguage chunk stalls on a slow network", async () => {
    vi.useFakeTimers();
    try {
      mocks.canSkipBlockingLocaleLoad.mockReturnValue(false);
      mocks.loadPageLanguage.mockReturnValue(new Promise<string>(() => {}));
      vi.resetModules();
      await import("./main");
      await vi.advanceTimersByTimeAsync(8_100);
      expect(mocks.renderCalls).toHaveLength(1);
      expect(unwrapRenderedChild(mocks.renderCalls[0]!.node).type).toBe(AppStub);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles PWA boot outcomes: storage-error, dpop-key-missing, failed, confirm, and cached fast-path", async () => {
    mocks.bootstrapPwaConfig.mockResolvedValue({ status: "storage-error", error: "IDB locked" });
    await bootMain();
    let child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ initialCode: null, reason: t("pair.pwa.storageBusy"), storageRetry: true });
    expect(mocks.bootstrapBrand).not.toHaveBeenCalled();

    mocks.renderCalls.length = 0;
    mocks.bootstrapPwaConfig.mockResolvedValue({
      status: "dpop-key-missing",
      auth: { token: "t" },
      code: "dpop_key_missing",
    } as unknown as PwaPairingBootResult);
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ reason: t("pair.pwa.signingKeyLost"), storageRetry: true });

    mocks.renderCalls.length = 0;
    mocks.bootstrapPwaConfig.mockRejectedValue(new Error("Bad pairing link"));
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ reason: "Bad pairing link" });

    mocks.renderCalls.length = 0;
    const confirmBoot = {
      status: "confirm",
      existing: { url: "https://old.example" },
      payload: { url: "https://new.example" },
    } as unknown as PwaPairingBootResult;
    mocks.bootstrapPwaConfig.mockResolvedValue(confirmBoot);
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({
      pendingPwaReplace: { existing: { url: "https://old.example" }, payload: { url: "https://new.example" } },
    });

    mocks.renderCalls.length = 0;
    mocks.pwaPerfSetBootPath.mockClear();
    mocks.bootstrapPwaConfig.mockResolvedValue({ status: "existing", auth: { token: "t" } } as unknown as PwaPairingBootResult);
    mocks.preloadPwaBootCache.mockResolvedValue({ snapshot: true });
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(AppStub);
    expect(mocks.pwaPerfSetBootPath).toHaveBeenCalledWith("cached");
    expect(mocks.verifyActiveSession).toHaveBeenCalledTimes(1);
    expect(mocks.readSessionState).not.toHaveBeenCalled();
  });

  it("handles /pair redirects when paired, browser sign-in preview, and pairing code fallback", async () => {
    setPath("/pair?next=/chat");
    mocks.pairedDestination.mockReturnValue("/chat");
    mocks.bootstrapPwaConfig.mockResolvedValue({ status: "paired", auth: { token: "t" } } as unknown as PwaPairingBootResult);
    await bootMain();
    expect(window.location.pathname).toBe("/chat");
    expect(unwrapRenderedChild(mocks.renderCalls[0]!.node).type).toBe(AppStub);

    mocks.renderCalls.length = 0;
    setPath("/pair");
    mocks.bootstrapPwaConfig.mockResolvedValue({ status: "none" });
    mocks.takeBrowserSignInFromLocation.mockReturnValue("cred-1");
    mocks.previewBrowserSignIn.mockResolvedValue({ owner: "Ada", team: "Acme" });
    await bootMain();
    let child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(BrowserSignInPageStub);
    expect(child.props).toEqual({ credential: "cred-1", owner: "Ada", team: "Acme" });

    mocks.renderCalls.length = 0;
    mocks.previewBrowserSignIn.mockResolvedValue(null);
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ reason: t("pair.browser.signInFailed") });

    mocks.renderCalls.length = 0;
    mocks.takeBrowserSignInFromLocation.mockReturnValue(null);
    mocks.takePairingCodeFromLocation.mockReturnValue("123456");
    mocks.takeInvitedEmailFromLocation.mockReturnValue("ada@example.test");
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toEqual({ initialCode: "123456", initialEmail: "ada@example.test" });
  });

  it("routes unauthenticated team-left, signed-out at home, tailnet reauth, service trust, unreachable standalone PWA, and /desktop-viewer", async () => {
    // Tailnet reauth recovers an initially unauthenticated session.
    mocks.readSessionState
      .mockResolvedValueOnce({ kind: "unauthenticated", error: "expired" })
      .mockResolvedValueOnce({ kind: "loopback" });
    mocks.tryTailnetPeerReauth.mockResolvedValueOnce(true);
    await bootMain();
    expect(unwrapRenderedChild(mocks.renderCalls[0]!.node).type).toBe(AppStub);

    // Team left refusal renders TeamLeftPage with team name from environment descriptor.
    mocks.renderCalls.length = 0;
    mocks.readSessionState.mockResolvedValue({ kind: "unauthenticated", error: TEAM_LEFT_REFUSAL });
    await bootMain();
    let child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(TeamLeftPageStub);
    expect(child.props).toEqual({ team: "Acme Team" });

    // Signed out on desktop home wraps PairPage inside SignedOutAtHome.
    mocks.renderCalls.length = 0;
    const homeBridge = { open: vi.fn() };
    setOgb({ home: homeBridge });
    mocks.endedBeforeReload.mockReturnValue(true);
    mocks.readSessionState.mockResolvedValue({ kind: "unauthenticated", error: "nope", errorKey: "serverError.auth.expired" });
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(SignedOutAtHomeStub);
    expect(child.props.bridge).toBe(homeBridge);
    expect((child.props.fallback as { type: unknown; props: Record<string, unknown> }).props).toMatchObject({
      reason: t("pair.sessionEnded"),
      reasonKey: undefined,
    });

    // Unreachable session with invalid response falls back to PairPage when not remote PWA.
    mocks.renderCalls.length = 0;
    setOgb(undefined);
    mocks.endedBeforeReload.mockReturnValue(false);
    mocks.readSessionState.mockResolvedValue({ kind: "unreachable", error: "Invalid session response" });
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ reason: undefined, storageRetry: false });

    // Service-trust loopback shows PairPage with serviceTrust reason.
    mocks.renderCalls.length = 0;
    mocks.readSessionState.mockResolvedValue({ kind: "loopback", trust: "service" });
    await bootMain();
    child = unwrapRenderedChild(mocks.renderCalls[0]!.node);
    expect(child.type).toBe(PairPageStub);
    expect(child.props).toMatchObject({ reason: t("pair.serviceTrust") });

    // /desktop-viewer renders DesktopViewer directly.
    mocks.renderCalls.length = 0;
    setPath("/desktop-viewer");
    mocks.readSessionState.mockResolvedValue({ kind: "loopback" });
    await bootMain();
    expect(unwrapRenderedChild(mocks.renderCalls[0]!.node).type).toBe(DesktopViewerStub);
  });

  it("renders DOM alert fallback if both chooseRoot and createRoot fail, without registering SW on failed boot", async () => {
    mocks.readSessionState.mockRejectedValue(new Error("Fatal boot crash"));
    mocks.createRootImpl = () => {
      throw new Error("React root unavailable");
    };

    await bootMain();

    const alert = document.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Fatal boot crash");
    expect(alert?.querySelector("button")?.textContent).toBe("Reload");
    expect(mocks.registerPwaServiceWorker).not.toHaveBeenCalled();
  });

  it("skips preloadPwaBootCache and clears only snapshot cache (preserving auth) when Crash-Loop Safe Mode is active", async () => {
    mocks.beginPwaBootSentinel.mockReturnValueOnce({
      bootId: "b-safe",
      previousDirty: true,
      dirtyCount: 2,
      safeMode: true,
    });
    mocks.bootstrapPwaConfig.mockResolvedValue({
      status: "existing",
      auth: {
        relayUrl: "https://relay.mxhan.com",
        environmentId: "env-1",
        sessionId: "ses-1",
        deviceId: "dev-1",
        serverName: "Mac",
        scopes: ["read", "write"],
        token: "tok",
        ownerKey: "https://relay.mxhan.com::env-1::ses-1",
        pairedAt: 1,
      },
    });
    mocks.readSessionState.mockResolvedValue({ kind: "loopback" });

    await bootMain();

    expect(mocks.preloadPwaBootCache).not.toHaveBeenCalled();
    expect(mocks.clearPwaSnapshotCachePreservingAuth).toHaveBeenCalledWith("https://relay.mxhan.com::env-1::ses-1");
    expect(mocks.markPwaBootHealthy).toHaveBeenCalledTimes(1);
    expect(unwrapRenderedChild(mocks.renderCalls[0]!.node).type).toBe(AppStub);
  });
});
