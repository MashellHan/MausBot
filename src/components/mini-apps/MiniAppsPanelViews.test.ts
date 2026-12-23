// @vitest-environment happy-dom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type { DefaultMiniAppKind, MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { DAILY_X_APP_ID } from "./daily-x-host";
import { GITHUB_ACTIVITY_APP_ID } from "./github-activity-host";
import { hongguoText } from "./hongguo-copy";
import { MOJO_APP_ID } from "./mojo-host";

const mocked = vi.hoisted(() => ({
  frameProps: [] as Array<Record<string, unknown>>,
  dashboardProps: [] as Array<Record<string, unknown>>,
  hongguoProps: [] as Array<Record<string, unknown>>,
  mojoProps: [] as Array<Record<string, unknown>>,
  dailyXProps: [] as Array<Record<string, unknown>>,
  githubProps: [] as Array<Record<string, unknown>>,
  canRunFrame: false,
  isManagedHongguo: false,
  managedSite: undefined as string | undefined,
  managedSites: undefined as string[] | undefined,
  reorderState: {
    draggingId: null as string | null,
    dropTarget: null as { id: string; place: "before" | "after" } | null,
    dragPreview: null as { appId: string; clientX: number; clientY: number; offsetX: number; offsetY: number; width: number; height: number } | null,
    suppressClick: false,
    startPress: vi.fn(),
  },
  windowChrome: "native" as "mac-inset" | "win-caption" | "native",
}));

vi.mock("../DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: mocked.windowChrome } }),
}));

vi.mock("./MiniAppFrame", () => ({
  MiniAppFrame: (props: Record<string, unknown>) => {
    mocked.frameProps.push(props);
    return createElement("div", {
      "data-testid": "mock-mini-app-frame",
      "data-site": String(props.site ?? ""),
      "data-sites": Array.isArray(props.sites) ? props.sites.join(",") : "",
      "data-hongguo": String(Boolean(props.hongguo)),
    });
  },
}));

vi.mock("./MiniAppDashboard", () => ({
  MiniAppDashboard: (props: Record<string, unknown>) => {
    mocked.dashboardProps.push(props);
    return createElement("div", { "data-testid": "mock-mini-app-dashboard" });
  },
}));

vi.mock("./HongguoView", () => ({
  HongguoView: (props: Record<string, unknown>) => {
    mocked.hongguoProps.push(props);
    return createElement("div", { "data-testid": "mock-hongguo-view" });
  },
}));

vi.mock("./MojoWholePage", () => ({
  MojoWholePage: (props: Record<string, unknown>) => {
    mocked.mojoProps.push(props);
    return createElement("div", { "data-testid": "mock-mojo-whole-page" });
  },
}));

vi.mock("./DailyXWholePage", () => ({
  DailyXWholePage: (props: Record<string, unknown>) => {
    mocked.dailyXProps.push(props);
    return createElement("div", { "data-testid": "mock-daily-x-whole-page" });
  },
}));

vi.mock("./GitHubActivityWholePage", () => ({
  GitHubActivityWholePage: (props: Record<string, unknown>) => {
    mocked.githubProps.push(props);
    return createElement("div", { "data-testid": "mock-github-activity-whole-page" });
  },
}));

vi.mock("./native-frame-guard", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-frame-guard")>();
  return {
    ...actual,
    canRunMiniAppFrame: () => mocked.canRunFrame,
  };
});

vi.mock("./hongguo-frame-host", () => ({
  isManagedHongguoDocument: () => mocked.isManagedHongguo,
}));

vi.mock("./mini-app-site", () => ({
  managedMiniAppSite: () => mocked.managedSite,
  managedMiniAppSites: () => mocked.managedSites ?? (mocked.managedSite ? [mocked.managedSite] : []),
}));

vi.mock("./mini-app-reorder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mini-app-reorder")>();
  return {
    ...actual,
    useMiniAppLongPressReorder: () => ({
      draggingId: mocked.reorderState.draggingId,
      dropTarget: mocked.reorderState.dropTarget,
      dragPreview: mocked.reorderState.dragPreview,
      startPress: mocked.reorderState.startPress,
      consumeSuppressedClick: () => mocked.reorderState.suppressClick,
    }),
  };
});

import { MiniAppContent, MiniAppsEmptyState, MiniAppsHeader } from "./MiniAppsPanelViews";

function makeSummary(overrides: Partial<MiniAppSummary> = {}): MiniAppSummary {
  return {
    id: "app_one",
    slug: "app-one",
    title: "App One",
    description: "First app description",
    status: "active",
    revision: 2,
    templateVersion: 1,
    publisherBotIds: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    ...overrides,
  };
}

function makeDoc(appOverrides: Partial<MiniAppSummary> = {}, docOverrides: Partial<MiniAppDocument> = {}): MiniAppDocument {
  return {
    app: makeSummary(appOverrides),
    html: "<!doctype html><html><head></head><body>ok</body></html>",
    bindings: [],
    versions: [],
    ...docOverrides,
  };
}

function makeState(overrides: Partial<MiniAppState> = {}): MiniAppState {
  return {
    appId: "app_one",
    status: "active",
    revision: 2,
    templateVersion: 1,
    data: [],
    ...overrides,
  };
}

describe("MiniAppsPanelViews", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalOgb = (window as { ogb?: unknown }).ogb;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    mocked.frameProps = [];
    mocked.dashboardProps = [];
    mocked.hongguoProps = [];
    mocked.mojoProps = [];
    mocked.dailyXProps = [];
    mocked.githubProps = [];
    mocked.canRunFrame = false;
    mocked.isManagedHongguo = false;
    mocked.managedSite = undefined;
    mocked.reorderState.draggingId = null;
    mocked.reorderState.dropTarget = null;
    mocked.reorderState.suppressClick = false;
    mocked.reorderState.startPress.mockReset();
    document.documentElement.dir = "ltr";
    (window as { ogb?: unknown }).ogb = undefined;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    (window as { ogb?: unknown }).ogb = originalOgb;
    vi.restoreAllMocks();
  });

  async function render(node: ReturnType<typeof createElement>) {
    await act(async () => {
      root.render(node);
    });
  }

  describe("MiniAppsHeader", () => {
    it("renders tabs, actions, release metadata InfoHint, pin tooltip, and triggers callbacks", async () => {
      const appA = makeSummary({
        id: "app_a",
        title: "Alpha App",
        description: "Alpha desc",
        updatedAt: 1_700_000_100_000,
        release: {
          packageId: "pkg.alpha",
          appVersion: "1.4.2",
          sourceCommit: "abcdef1234567890",
          tag: "v1.4.2",
          requires: [],
          htmlSha256: "a".repeat(64),
          htmlBytes: 100,
          queriesSha256: "b".repeat(64),
          queriesBytes: 20,
        },
      });
      const appB = makeSummary({ id: "app_b", title: "Beta App", updatedAt: 0 });
      const choose = vi.fn();
      const toggleBar = vi.fn();
      const onTogglePinBot = vi.fn();
      const onAddArchived = vi.fn();
      const onRefresh = vi.fn();
      const onRestorePrevious = vi.fn();
      const tabListRef = createRef<HTMLDivElement>();

      await render(createElement(MiniAppsHeader, {
        apps: [appA, appB],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: { installedVersion: "1.4.2", status: "incompatible", available: null },
        barCollapsed: false,
        archivedKind: "bookkeeping",
        actionsBusy: false,
        checking: false,
        canRestore: true,
        canReorder: true,
        pinBotName: "Pepper",
        pinnedToBot: false,
        libraryPopover: createElement("div", { "data-testid": "library-popover" }),
        tabListRef,
        choose,
        toggleBar,
        onTogglePinBot,
        onAddArchived,
        onRefresh,
        onRestorePrevious,
      }));

      const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs).toHaveLength(2);
      expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
      expect(tabs[0]?.tabIndex).toBe(0);
      expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");
      expect(tabs[1]?.tabIndex).toBe(-1);

      // Clicking a tab calls choose unless long-press suppressed the click.
      await act(async () => { tabs[1]!.click(); });
      expect(choose).toHaveBeenCalledWith("app_b");

      mocked.reorderState.suppressClick = true;
      await act(async () => { tabs[0]!.click(); });
      expect(choose).toHaveBeenCalledTimes(1);
      mocked.reorderState.suppressClick = false;

      // Action buttons fire their callbacks.
      await act(async () => {
        host.querySelector<HTMLButtonElement>("[data-mini-app-add]")!.click();
        host.querySelector<HTMLButtonElement>("[data-mini-app-restore-version]")!.click();
        host.querySelector<HTMLButtonElement>(`button[aria-label="${t("computer.miniApps.refresh")}"]`)!.click();
        host.querySelector<HTMLButtonElement>("[data-mini-app-bar-toggle]")!.click();
      });
      expect(onAddArchived).toHaveBeenCalledTimes(1);
      expect(onRestorePrevious).toHaveBeenCalledTimes(1);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(toggleBar).toHaveBeenCalledTimes(1);

      // Pin button toggles and exposes a portal tooltip on hover/focus.
      const pinBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-pin-bot]")!;
      expect(pinBtn.getAttribute("aria-pressed")).toBe("false");
      await act(async () => {
        pinBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      const tooltip = document.querySelector<HTMLElement>("[data-mini-app-pin-tooltip]");
      expect(tooltip?.getAttribute("role")).toBe("tooltip");
      expect(tooltip?.textContent).toBe(t("computer.miniApps.pinToBot", { name: "Pepper" }));
      expect(pinBtn.getAttribute("aria-describedby")).toBe(tooltip?.id);

      await act(async () => { pinBtn.click(); });
      expect(onTogglePinBot).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(document.querySelector("[data-mini-app-pin-tooltip]")).toBeNull();

      // Open InfoHint popover to check version, short commit, and incompatible notice.
      const infoBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="Alpha App: ${t("app.info")}"]`)!;
      await act(async () => { infoBtn.click(); });
      expect(document.body.textContent).toContain("Alpha desc");
      expect(document.querySelector("[data-mini-app-release-version]")?.textContent).toContain("1.4.2");
      expect(document.querySelector("[data-mini-app-source-commit]")?.textContent).toContain("abcdef1");
      expect(document.body.textContent).toContain(t("computer.miniApps.update.incompatible"));
    });

    it("keeps a single tabIndex=0 entry in the tablist when selectedId is null or missing", async () => {
      const appA = makeSummary({ id: "app_a", title: "Alpha App" });
      const appB = makeSummary({ id: "app_b", title: "Beta App" });
      const tabListRef = createRef<HTMLDivElement>();
      const baseProps = {
        apps: [appA, appB],
        selected: null,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        libraryPopover: createElement("div"),
        tabListRef,
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
      };

      await render(createElement(MiniAppsHeader, { ...baseProps, selectedId: null }));
      let tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1]);

      await render(createElement(MiniAppsHeader, { ...baseProps, selectedId: "removed_id" }));
      tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1]);
    });

    it("supports keyboard navigation (Arrow/Home/End) and Alt+Arrow reordering in LTR and RTL", async () => {
      const appA = makeSummary({ id: "app_a", title: "A" });
      const appB = makeSummary({ id: "app_b", title: "B" });
      const appC = makeSummary({ id: "app_c", title: "C" });
      const choose = vi.fn();
      const onReorder = vi.fn();
      const tabListRef = createRef<HTMLDivElement>();

      await render(createElement(MiniAppsHeader, {
        apps: [appA, appB, appC],
        selected: appB,
        selectedId: appB.id,
        selectedUpdate: { installedVersion: null, status: "custom", available: null },
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        canReorder: true,
        libraryPopover: null,
        tabListRef,
        choose,
        toggleBar: vi.fn(),
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
        onReorder,
      }));

      const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      const press = async (target: HTMLElement, init: KeyboardEventInit) => {
        await act(async () => {
          target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
        });
      };

      await press(tabs[1]!, { key: "ArrowRight" });
      expect(choose).toHaveBeenLastCalledWith("app_c");

      await press(tabs[0]!, { key: "ArrowLeft" });
      expect(choose).toHaveBeenLastCalledWith("app_c");

      await press(tabs[1]!, { key: "Home" });
      expect(choose).toHaveBeenLastCalledWith("app_a");

      await press(tabs[0]!, { key: "End" });
      expect(choose).toHaveBeenLastCalledWith("app_c");

      // Alt+ArrowLeft moves app_b left in LTR; in RTL Alt+ArrowLeft moves right.
      await press(tabs[1]!, { key: "ArrowLeft", altKey: true });
      expect(onReorder).toHaveBeenLastCalledWith(["app_b", "app_a", "app_c"]);

      document.documentElement.dir = "rtl";
      await press(tabs[1]!, { key: "ArrowLeft", altKey: true });
      expect(onReorder).toHaveBeenLastCalledWith(["app_a", "app_c", "app_b"]);

      // Ctrl/Meta modifier ignores navigation.
      const prevCalls = choose.mock.calls.length;
      await press(tabs[1]!, { key: "ArrowRight", ctrlKey: true });
      expect(choose).toHaveBeenCalledTimes(prevCalls);
    });

    it("renders collapsed bar state, disabled busy controls, dragging/drop indicators, and empty apps list", async () => {
      const appA = makeSummary({ id: "app_a", title: "Collapsed App" });
      const toggleBar = vi.fn();
      const tabListRef = createRef<HTMLDivElement>();

      // Collapsed mode shows current app pill, popover in header, and collapsed aria-expanded=false.
      await render(createElement(MiniAppsHeader, {
        apps: [appA],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: null,
        barCollapsed: true,
        archivedKind: null,
        actionsBusy: true,
        checking: false,
        canRestore: true,
        pinBotName: "Pepper",
        pinnedToBot: true,
        libraryPopover: createElement("span", { "data-testid": "collapsed-lib" }),
        tabListRef,
        choose: vi.fn(),
        toggleBar,
        onTogglePinBot: vi.fn(),
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
      }));

      const currentPill = host.querySelector<HTMLButtonElement>("[data-mini-app-collapsed-current]")!;
      expect(currentPill.textContent).toContain("Collapsed App");
      expect(host.querySelector("[data-testid='collapsed-lib']")).not.toBeNull();
      expect(host.querySelector("#mini-apps-bar")).toBeNull();
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-bar-toggle]")?.getAttribute("aria-expanded")).toBe("false");
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-restore-version]")?.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>(`button[aria-label="${t("computer.miniApps.refresh")}"]`)?.disabled).toBe(true);
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-pin-bot]")?.getAttribute("aria-pressed")).toBe("true");
      await act(async () => { currentPill.click(); });
      expect(toggleBar).toHaveBeenCalledTimes(1);

      // Expanded with dragging + drop target sets data attributes, portal drag overlay, animated drop line, and hides InfoHint while dragging.
      mocked.reorderState.draggingId = "app_a";
      mocked.reorderState.dropTarget = { id: "app_b", place: "before" };
      mocked.reorderState.dragPreview = { appId: "app_a", clientX: 120, clientY: 40, offsetX: 20, offsetY: 10, width: 104, height: 72 };
      const appB = makeSummary({ id: "app_b", title: "Target App" });
      await render(createElement(MiniAppsHeader, {
        apps: [appA, appB],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: true,
        canRestore: false,
        canReorder: true,
        libraryPopover: null,
        tabListRef,
        choose: vi.fn(),
        toggleBar,
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
      }));
      expect(host.querySelector('[data-mini-app-item="app_a"]')?.getAttribute("data-mini-app-dragging")).toBe("true");
      expect(host.querySelector('[data-mini-app-item="app_b"]')?.getAttribute("data-mini-app-drop")).toBe("before");
      expect(host.querySelector('[data-mini-app-item="app_b"] .mini-app-drop-line')).not.toBeNull();
      expect(document.body.querySelector("[data-mini-app-drag-overlay]")).not.toBeNull();
      expect(host.querySelector(`button[aria-label="Collapsed App: ${t("app.info")}"]`)).toBeNull();

      // Empty apps array renders bar container without tablist; null apps hides toggle and bar.
      mocked.reorderState.draggingId = null;
      mocked.reorderState.dropTarget = null;
      mocked.reorderState.dragPreview = null;
      mocked.windowChrome = "native";
      await render(createElement(MiniAppsHeader, {
        apps: [],
        selected: null,
        selectedId: null,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        libraryPopover: createElement("span", { "data-testid": "empty-lib" }),
        tabListRef,
        choose: vi.fn(),
        toggleBar,
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
      }));
      expect(host.querySelector('[role="tablist"]')).toBeNull();
      expect(host.querySelector("[data-testid='empty-lib']")).not.toBeNull();

      await render(createElement(MiniAppsHeader, {
        apps: null,
        selected: null,
        selectedId: null,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        libraryPopover: null,
        tabListRef,
        choose: vi.fn(),
        toggleBar,
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
      }));
      expect(host.querySelector("[data-mini-app-bar-toggle]")).toBeNull();
      expect(host.querySelector("#mini-apps-bar")).toBeNull();
    });

    it("renders MiniAppsEmptyState with localized guidance and invokes onOpenLibrary", async () => {
      const onOpenLibrary = vi.fn();
      await render(createElement(MiniAppsEmptyState, { onOpenLibrary }));
      const empty = host.querySelector<HTMLElement>("[data-mini-apps-empty]")!;
      expect(empty).not.toBeNull();
      expect(empty.textContent).toContain(t("computer.miniApps.empty"));
      const openBtn = empty.querySelector<HTMLButtonElement>("[data-mini-apps-empty-open]")!;
      expect(openBtn.textContent).toBe(t("computer.miniApps.allApps"));
      await act(async () => { openBtn.click(); });
      expect(onOpenLibrary).toHaveBeenCalledTimes(1);
    });
  });

  describe("MiniAppContent", () => {
    function baseContentProps(overrides: Partial<Parameters<typeof MiniAppContent>[0]> = {}): Parameters<typeof MiniAppContent>[0] {
      const selected = overrides.selected ?? makeSummary();
      return {
        selected,
        document: makeDoc(selected),
        appState: makeState({ appId: selected.id, revision: selected.revision, templateVersion: selected.templateVersion }),
        owner: true,
        nativeGuard: true,
        currentHead: true,
        stale: false,
        storageKey: "env-1",
        frameEpoch: 0,
        refreshKey: 0,
        error: "",
        addDefault: vi.fn(async (_kind: DefaultMiniAppKind) => {}),
        revoked: vi.fn(),
        changed: vi.fn(),
        handleRuntimeReady: vi.fn(),
        ...overrides,
      };
    }

    it("renders loading status when document/state missing without error, and suppresses loader when error is present", async () => {
      await render(createElement(MiniAppContent, baseContentProps({ document: null, appState: null, error: "" })));
      const panel = host.querySelector('[role="tabpanel"]');
      expect(panel?.getAttribute("aria-labelledby")).toBe("mini-app-tab-app_one");
      expect(host.querySelector('[role="status"]')?.textContent).toContain(t("computer.miniApps.opening"));

      await render(createElement(MiniAppContent, baseContentProps({ document: null, appState: null, error: "Network down" })));
      expect(host.querySelector('[role="status"]')).toBeNull();
    });

    it("renders standard MiniAppFrame, desktop-required notice, and archived content notice", async () => {
      await render(createElement(MiniAppContent, baseContentProps()));
      expect(host.querySelector('[data-testid="mock-mini-app-frame"]')).not.toBeNull();

      await render(createElement(MiniAppContent, baseContentProps({ nativeGuard: false })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.desktopRequired"));

      await render(createElement(MiniAppContent, baseContentProps({ appState: makeState({ status: "archived" }) })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.archivedContent"));
    });

    it("routes managed sites and managed Hongguo through MiniAppFrame when local ownPage scope is active", async () => {
      (window as { ogb?: unknown }).ogb = { app: { ownPage: true }, remoteClient: { active: false } };
      mocked.managedSite = "daily-x";
      mocked.managedSites = undefined;
      await render(createElement(MiniAppContent, baseContentProps()));
      const frame = host.querySelector('[data-testid="mock-mini-app-frame"]');
      expect(frame?.getAttribute("data-site")).toBe("daily-x");
      expect(frame?.getAttribute("data-sites")).toBe("daily-x");

      mocked.managedSite = undefined;
      mocked.managedSites = ["daily-x", "github-activity"];
      await render(createElement(MiniAppContent, baseContentProps()));
      const dualFrame = host.querySelector('[data-testid="mock-mini-app-frame"]');
      expect(dualFrame?.getAttribute("data-site")).toBe("");
      expect(dualFrame?.getAttribute("data-sites")).toBe("daily-x,github-activity");

      mocked.managedSites = undefined;
      mocked.isManagedHongguo = true;
      const hongguoApp = makeSummary({ id: "hongguo_1", nativeIdentity: "hongguo", nativeKind: "hongguo" });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoApp,
        document: makeDoc(hongguoApp),
        appState: makeState({ appId: hongguoApp.id }),
      })));
      expect(host.querySelector('[data-testid="mock-mini-app-frame"]')?.getAttribute("data-hongguo")).toBe("true");
    });

    it("routes Hongguo native view, recovery reauthorize CTA (only on local desktop owner page), and changed/access-ended fallback statuses", async () => {
      const hongguoApp = makeSummary({ id: "hongguo_1", nativeIdentity: "hongguo", nativeKind: "hongguo" });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoApp,
        document: makeDoc(hongguoApp),
        appState: makeState({ appId: hongguoApp.id }),
      })));
      expect(host.querySelector('[data-testid="mock-hongguo-view"]')).not.toBeNull();

      const addDefault = vi.fn(async () => {});
      const hongguoRecoveryApp = makeSummary({ id: "hongguo_1", nativeIdentity: "hongguo" });
      // Without local desktop ownPage, recovery CTA is withheld and falls back to status text.
      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoRecoveryApp,
        document: makeDoc(hongguoRecoveryApp),
        appState: makeState({ appId: hongguoRecoveryApp.id }),
        addDefault,
      })));
      expect(host.querySelector('[data-testid="hongguo-recovery"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.changedDuringRead"));

      // On local desktop ownPage, recovery reauthorize CTA is rendered and calls addDefault("hongguo").
      (window as { ogb?: unknown }).ogb = { app: { ownPage: true }, remoteClient: { active: false } };
      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoRecoveryApp,
        document: makeDoc(hongguoRecoveryApp),
        appState: makeState({ appId: hongguoRecoveryApp.id }),
        addDefault,
      })));
      const recovery = host.querySelector('[data-testid="hongguo-recovery"]')!;
      expect(recovery.textContent).toContain(hongguoText("computer.miniApps.dashboard.recovery"));
      await act(async () => { recovery.querySelector("button")!.click(); });
      expect(addDefault).toHaveBeenCalledWith("hongguo");

      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoApp,
        document: makeDoc(hongguoApp),
        appState: makeState({ appId: hongguoApp.id }),
        owner: false,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.accessEnded"));

      await render(createElement(MiniAppContent, baseContentProps({
        selected: hongguoApp,
        document: makeDoc(hongguoApp),
        appState: makeState({ appId: hongguoApp.id }),
        currentHead: false,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.changedDuringRead"));
    });

    it("routes native dashboard, HTML dashboard frame, dashboard recovery CTA (local desktop owner only), and owner status fallbacks", async () => {
      const nativeDash = makeSummary({
        id: "dash_1",
        dashboardIdentity: "agent-team",
        dashboard: {
          kind: "agent-team",
          renderer: "native",
          htmlRole: "fallback-only",
          editableFields: ["title", "description"],
          resources: ["teams", "activity"],
        },
      });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: nativeDash,
        document: makeDoc(nativeDash),
        appState: makeState({ appId: nativeDash.id }),
      })));
      expect(host.querySelector('[data-testid="mock-mini-app-dashboard"]')).not.toBeNull();

      const htmlTeamDash = makeSummary({
        id: "dash_team_html",
        dashboardIdentity: "agent-team",
        dashboard: {
          kind: "agent-team",
          renderer: "html",
          htmlRole: "primary",
          editableFields: ["title", "description"],
          resources: ["teams", "activity"],
        },
      });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: htmlTeamDash,
        document: makeDoc(htmlTeamDash),
        appState: makeState({ appId: htmlTeamDash.id }),
      })));
      expect(host.querySelector('[data-testid="mock-mini-app-frame"]')).not.toBeNull();

      const addDefault = vi.fn(async () => {});
      const recoveryDash = makeSummary({ id: "dash_rec", dashboardIdentity: "usage" });
      // Tailnet-synced peer (trusted desktop page, not local ownPage) does not get local recovery reauthorize CTA.
      (window as { ogb?: unknown }).ogb = { app: { ownPage: false }, tailnetSync: {}, remoteClient: { active: false } };
      await render(createElement(MiniAppContent, baseContentProps({
        selected: recoveryDash,
        document: makeDoc(recoveryDash),
        appState: makeState({ appId: recoveryDash.id }),
        addDefault,
      })));
      expect(host.querySelector('[data-testid="dashboard-recovery"]')).toBeNull();
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.changedDuringRead"));

      // Local desktop ownPage gets dashboard recovery CTA.
      (window as { ogb?: unknown }).ogb = { app: { ownPage: true }, remoteClient: { active: false } };
      await render(createElement(MiniAppContent, baseContentProps({
        selected: recoveryDash,
        document: makeDoc(recoveryDash),
        appState: makeState({ appId: recoveryDash.id }),
        addDefault,
      })));
      const recovery = host.querySelector('[data-testid="dashboard-recovery"]')!;
      expect(recovery.textContent).toContain(t("computer.miniApps.dashboard.recovery"));
      await act(async () => { recovery.querySelector("button")!.click(); });
      expect(addDefault).toHaveBeenCalledWith("usage");

      await render(createElement(MiniAppContent, baseContentProps({
        selected: nativeDash,
        document: makeDoc(nativeDash),
        appState: makeState({ appId: nativeDash.id }),
        owner: null,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.opening"));

      await render(createElement(MiniAppContent, baseContentProps({
        selected: nativeDash,
        document: makeDoc(nativeDash),
        appState: makeState({ appId: nativeDash.id }),
        owner: false,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.accessEnded"));

      await render(createElement(MiniAppContent, baseContentProps({
        selected: nativeDash,
        document: makeDoc(nativeDash),
        appState: makeState({ appId: nativeDash.id }),
        currentHead: false,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.changedDuringRead"));
    });

    it("routes eligible Mojo, Daily X, and GitHub Activity whole-page views on trusted desktop pages and falls back when untrusted or stale", async () => {
      // Trusted desktop page via Tailnet sync enables whole-page hosts.
      (window as { ogb?: unknown }).ogb = { app: { ownPage: false }, tailnetSync: {}, remoteClient: { active: false } };

      const mojoApp = makeSummary({ id: MOJO_APP_ID, slug: "mojo", title: "Mojo" });
      const mojoDoc = makeDoc(mojoApp, {
        html: '<!doctype html><html><head><meta name="openmausbot:mojo-view" content="quotes-v1"></head><body></body></html>',
      });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: mojoApp,
        document: mojoDoc,
        appState: makeState({ appId: MOJO_APP_ID }),
      })));
      expect(host.querySelector('[data-testid="mock-mojo-whole-page"]')).not.toBeNull();

      // Remote client active is not a trusted desktop page -> falls back to MiniAppFrame.
      (window as { ogb?: unknown }).ogb = { app: { ownPage: true }, remoteClient: { active: true } };
      await render(createElement(MiniAppContent, baseContentProps({
        selected: mojoApp,
        document: mojoDoc,
        appState: makeState({ appId: MOJO_APP_ID }),
      })));
      expect(host.querySelector('[data-testid="mock-mini-app-frame"]')).not.toBeNull();

      (window as { ogb?: unknown }).ogb = { app: { ownPage: true }, remoteClient: { active: false } };
      await render(createElement(MiniAppContent, baseContentProps({
        selected: mojoApp,
        document: mojoDoc,
        appState: makeState({ appId: MOJO_APP_ID }),
        stale: true,
      })));
      expect(host.querySelector('[data-testid="mock-mini-app-frame"]')).not.toBeNull();

      const dailyXApp = makeSummary({
        id: DAILY_X_APP_ID,
        slug: "x-ai-digest",
        title: "Daily X",
        shippedTemplateKind: "x_ai_digest",
      });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: dailyXApp,
        document: makeDoc(dailyXApp),
        appState: makeState({ appId: DAILY_X_APP_ID }),
      })));
      expect(host.querySelector('[data-testid="mock-daily-x-whole-page"]')).not.toBeNull();

      const githubApp = makeSummary({
        id: GITHUB_ACTIVITY_APP_ID,
        slug: "github-activity",
        title: "GitHub Activity",
        shippedTemplateKind: "github_activity",
      });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: githubApp,
        document: makeDoc(githubApp),
        appState: makeState({ appId: GITHUB_ACTIVITY_APP_ID }),
      })));
      expect(host.querySelector('[data-testid="mock-github-activity-whole-page"]')).not.toBeNull();
    });

    it("shows Opening… while document or appState is still switching to a different selected app", async () => {
      const appA = makeSummary({ id: "app_a", title: "Alpha" });
      const appB = makeSummary({ id: "app_b", title: "Activities", dashboardIdentity: "usage" });
      await render(createElement(MiniAppContent, baseContentProps({
        selected: appB,
        document: makeDoc(appA),
        appState: makeState({ appId: appA.id }),
        currentHead: false,
      })));
      expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.miniApps.opening"));
    });
  });

  describe("MiniAppsHeader maximize and fullscreen controls", () => {
    it("renders maximize/fullscreen buttons and adds mac-inset left padding when maximized", async () => {
      mocked.windowChrome = "mac-inset";
      const onMaximize = vi.fn();
      const onFullscreen = vi.fn();
      const tabListRef = createRef<HTMLDivElement>();
      const baseProps = {
        apps: [makeSummary()],
        selected: makeSummary(),
        selectedId: "app_one",
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        libraryPopover: null,
        tabListRef,
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onAddArchived: vi.fn(),
        onRefresh: vi.fn(),
        onRestorePrevious: vi.fn(),
        onMaximize,
        onFullscreen,
      };

      await render(createElement(MiniAppsHeader, { ...baseProps, maximized: false, fullscreen: false }));
      const header = host.querySelector("header")!;
      expect(header.className).not.toContain("pl-[86px]");
      const maxBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-maximize]")!;
      const fsBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-fullscreen]")!;
      expect(maxBtn.getAttribute("aria-pressed")).toBe("false");
      expect(maxBtn.getAttribute("aria-label")).toBe(t("browser.panel.maximize"));
      expect(fsBtn.getAttribute("aria-pressed")).toBe("false");
      expect(fsBtn.getAttribute("aria-label")).toBe(t("browser.panel.fullscreen"));
      await act(async () => { maxBtn.click(); fsBtn.click(); });
      expect(onMaximize).toHaveBeenCalledTimes(1);
      expect(onFullscreen).toHaveBeenCalledTimes(1);

      await render(createElement(MiniAppsHeader, { ...baseProps, maximized: true, fullscreen: true }));
      expect(host.querySelector("header")!.className).toContain("pl-[86px]");
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-maximize]")!.getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-maximize]")!.getAttribute("aria-label")).toBe(t("browser.panel.restore"));
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-fullscreen]")!.getAttribute("aria-pressed")).toBe("true");
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-fullscreen]")!.getAttribute("aria-label")).toBe(t("browser.panel.exitFullscreen"));
    });

    it("mounts header tooltips inside portalContainer when provided and fires all header action callbacks", async () => {
      const portalContainer = document.createElement("div");
      document.body.appendChild(portalContainer);
      const onRefresh = vi.fn();
      const onMaximize = vi.fn();
      const onFullscreen = vi.fn();
      const onTogglePinBot = vi.fn();
      const toggleBar = vi.fn();
      const tabListRef = createRef<HTMLDivElement>();

      await render(createElement(MiniAppsHeader, {
        apps: [makeSummary()],
        selected: makeSummary(),
        selectedId: "app_one",
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        pinBotName: "Scout",
        pinnedToBot: false,
        maximized: true,
        fullscreen: true,
        portalContainer,
        libraryPopover: null,
        tabListRef,
        choose: vi.fn(),
        toggleBar,
        onTogglePinBot,
        onAddArchived: vi.fn(),
        onRefresh,
        onRestorePrevious: vi.fn(),
        onMaximize,
        onFullscreen,
      }));

      const pinBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-pin-bot]")!;
      const refreshBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t("computer.miniApps.refresh")}"]`)!;
      const maxBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-maximize]")!;
      const fsBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-fullscreen]")!;
      const collapseBtn = host.querySelector<HTMLButtonElement>("[data-mini-app-bar-toggle]")!;

      await act(async () => {
        pinBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        pinBtn.click();
        refreshBtn.click();
        maxBtn.click();
        fsBtn.click();
        collapseBtn.click();
      });

      expect(onTogglePinBot).toHaveBeenCalledTimes(1);
      expect(onRefresh).toHaveBeenCalledTimes(1);
      expect(onMaximize).toHaveBeenCalledTimes(1);
      expect(onFullscreen).toHaveBeenCalledTimes(1);
      expect(toggleBar).toHaveBeenCalledTimes(1);

      const pinTooltip = portalContainer.querySelector("[data-mini-app-pin-tooltip]");
      expect(pinTooltip).not.toBeNull();
      const infoBtn = host.querySelector<HTMLButtonElement>("[data-info-hint]")!;
      await act(async () => { infoBtn.click(); });
      expect(portalContainer.querySelector("[data-info-hint-content]")).not.toBeNull();
      portalContainer.remove();
    });

    it("renders the PiP toggle button in MiniAppsHeader when onTogglePip is provided and reflects pipOpen", async () => {
      const onTogglePip = vi.fn();
      const props = (pipOpen: boolean) => ({
        apps: [],
        selected: null,
        selectedId: null,
        selectedUpdate: null,
        barCollapsed: true,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        canReorder: false,
        maximized: false,
        fullscreen: false,
        pipOpen,
        libraryPopover: null,
        tabListRef: { current: null },
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onReorder: vi.fn(),
        onAddArchived: vi.fn(),
        onRestorePrevious: vi.fn(),
        onRefresh: vi.fn(),
        onTogglePip,
      });

      await act(async () => root.render(createElement(MiniAppsHeader, props(false))));
      const btn = host.querySelector<HTMLButtonElement>("[data-mini-app-pip]")!;
      expect(btn).not.toBeNull();
      expect(btn.getAttribute("aria-pressed")).toBe("false");

      await act(async () => btn.click());
      expect(onTogglePip).toHaveBeenCalledTimes(1);

      await act(async () => root.render(createElement(MiniAppsHeader, props(true))));
      expect(host.querySelector<HTMLButtonElement>("[data-mini-app-pip]")!.getAttribute("aria-pressed")).toBe("true");
    });

    it("keeps tab focus outline inset and tablist padded so focus-visible ring is not clipped", async () => {
      const appA = makeSummary({ id: "app_a", title: "Activities" });
      await render(createElement(MiniAppsHeader, {
        apps: [appA],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        canReorder: false,
        libraryPopover: null,
        tabListRef: createRef<HTMLDivElement>(),
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onReorder: vi.fn(),
        onAddArchived: vi.fn(),
        onRestorePrevious: vi.fn(),
        onRefresh: vi.fn(),
      }));
      const tablist = host.querySelector<HTMLElement>('[role="tablist"]')!;
      const tab = host.querySelector<HTMLButtonElement>('[role="tab"]')!;
      expect(tablist.className).toContain("p-0.5");
      expect(tab.className).toContain("focus-visible:outline-offset-[-2px]");
    });

    it("renders Back button on the left with ArrowLeft and uses PanelTopClose/PanelTopOpen on bar toggle", async () => {
      const appA = makeSummary({ id: "app_a", title: "Activities" });
      const onBack = vi.fn();
      await render(createElement(MiniAppsHeader, {
        apps: [appA],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: null,
        barCollapsed: false,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        canReorder: false,
        canGoBack: false,
        backLabel: "Back",
        onBack,
        libraryPopover: null,
        tabListRef: createRef<HTMLDivElement>(),
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onReorder: vi.fn(),
        onAddArchived: vi.fn(),
        onRestorePrevious: vi.fn(),
        onRefresh: vi.fn(),
      }));

      const backDisabled = host.querySelector<HTMLButtonElement>("[data-mini-app-back]")!;
      expect(backDisabled).not.toBeNull();
      expect(backDisabled.disabled).toBe(true);
      expect(backDisabled.querySelector("svg.lucide-arrow-left")).not.toBeNull();
      const toggleExpanded = host.querySelector<HTMLButtonElement>("[data-mini-app-bar-toggle]")!;
      expect(toggleExpanded.querySelector("svg.lucide-panel-top-close")).not.toBeNull();
      expect(toggleExpanded.querySelector("svg.lucide-chevron-up")).toBeNull();

      await render(createElement(MiniAppsHeader, {
        apps: [appA],
        selected: appA,
        selectedId: appA.id,
        selectedUpdate: null,
        barCollapsed: true,
        archivedKind: null,
        actionsBusy: false,
        checking: false,
        canRestore: false,
        canReorder: false,
        canGoBack: true,
        backLabel: "Back to Notes",
        onBack,
        libraryPopover: null,
        tabListRef: createRef<HTMLDivElement>(),
        choose: vi.fn(),
        toggleBar: vi.fn(),
        onReorder: vi.fn(),
        onAddArchived: vi.fn(),
        onRestorePrevious: vi.fn(),
        onRefresh: vi.fn(),
      }));

      const backEnabled = host.querySelector<HTMLButtonElement>("[data-mini-app-back]")!;
      expect(backEnabled.disabled).toBe(false);
      expect(backEnabled.getAttribute("aria-label")).toBe("Back to Notes");
      expect(backEnabled.getAttribute("title")).toBe("Back to Notes");
      await act(async () => backEnabled.click());
      expect(onBack).toHaveBeenCalledTimes(1);

      const toggleCollapsed = host.querySelector<HTMLButtonElement>("[data-mini-app-bar-toggle]")!;
      expect(toggleCollapsed.querySelector("svg.lucide-panel-top-open")).not.toBeNull();
      expect(toggleCollapsed.querySelector("svg.lucide-chevron-down")).toBeNull();
    });
  });
});
