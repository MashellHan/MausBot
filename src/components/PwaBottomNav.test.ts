// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, type HTMLAttributes } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { initialState, StoreContext } from "@/state/store";
import { GlassBar, GlassScrollFrame, GlassScroller } from "./GlassScrollFrame";
import { PwaMiniAppsView } from "./lazy-screens";
import { NotificationsPanel } from "./NotificationsPanel";
import {
  PwaBottomNav,
  resolvePwaBottomTab,
  scrollActivePwaTabToTop,
  unreadNotificationCount,
  type PwaBottomTab,
} from "./PwaBottomNav";
import { PwaProfileView } from "./PwaProfileView";
import {
  createRestMotionState,
  evaluateBottomNavMotion,
  pillClipPath,
  startMotionTransition,
} from "./pwa-bottom-nav-motion";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("resolvePwaBottomTab", () => {
  const base = {
    remotePwa: true,
    phoneLayout: true,
    activeView: "chat",
    requestedMiniAppId: null,
    drawerOpen: false,
    notificationsOpen: false,
    profileOpen: false,
    calendarFocus: false,
  };

  it("hides outside Remote PWA phone mode or during calendar focus", () => {
    expect(resolvePwaBottomTab({ ...base, remotePwa: false, drawerOpen: true }).visible).toBe(false);
    expect(resolvePwaBottomTab({ ...base, phoneLayout: false, drawerOpen: true }).visible).toBe(false);
    expect(resolvePwaBottomTab({ ...base, calendarFocus: true, activeView: "routines" }).visible).toBe(false);
  });

  it("hides inside a chat conversation and inside a running Mini App", () => {
    expect(resolvePwaBottomTab(base)).toEqual({ visible: false, activeTab: "home" });
    expect(
      resolvePwaBottomTab({ ...base, activeView: "mini-apps", requestedMiniAppId: "app-1" }),
    ).toEqual({ visible: false, activeTab: "mini-apps" });
  });

  it("shows on Home drawer, Mini Apps grid, Notifications tab, and Profile tab", () => {
    expect(resolvePwaBottomTab({ ...base, drawerOpen: true })).toEqual({
      visible: true,
      activeTab: "home",
    });
    expect(resolvePwaBottomTab({ ...base, activeView: "mini-apps" })).toEqual({
      visible: true,
      activeTab: "mini-apps",
    });
    expect(resolvePwaBottomTab({ ...base, activeView: "mini-apps", drawerOpen: true })).toEqual({
      visible: true,
      activeTab: "home",
    });
    expect(resolvePwaBottomTab({ ...base, notificationsOpen: true })).toEqual({
      visible: true,
      activeTab: "notifications",
    });
    expect(resolvePwaBottomTab({ ...base, profileOpen: true })).toEqual({
      visible: true,
      activeTab: "profile",
    });
  });

  it("hides on secondary non-chat views like announcements unless the Home drawer is open", () => {
    expect(resolvePwaBottomTab({ ...base, activeView: "announcements" })).toEqual({
      visible: false,
      activeTab: "home",
    });
    expect(resolvePwaBottomTab({ ...base, activeView: "announcements", drawerOpen: true })).toEqual({
      visible: true,
      activeTab: "home",
    });
  });
});

describe("unreadNotificationCount", () => {
  it("counts unread entries", () => {
    expect(unreadNotificationCount([])).toBe(0);
    expect(unreadNotificationCount([{ read: true }, { read: false }, {}])).toBe(2);
  });
});

describe("pwa-bottom-nav-motion", () => {
  const config = { count: 4, baseUnit: 1, expandUnit: 1.05, travelDurationSec: 0.28, settleDurationSec: 0.52 };

  it("preserves mid-flight weights across rapid interruptible taps and settles to 0 rAF", () => {
    const rest = createRestMotionState(4, 0);
    const frame0 = evaluateBottomNavMotion(rest, 0, config, false);
    expect(frame0.running).toBe(false);
    expect(frame0.weights).toEqual([1, 0, 0, 0]);

    // Tap 0 -> 3, interrupt at t = 140ms (mid-flight) with tap -> 1.
    const to3 = startMotionTransition(frame0, 3, 100, false, 4);
    const mid = evaluateBottomNavMotion(to3, 240, config, false);
    expect(mid.running).toBe(true);
    expect(mid.weights[0]).toBeGreaterThan(0.1);
    expect(mid.weights[3]).toBeGreaterThan(0.1);
    expect(mid.weights[0]! + mid.weights[3]!).toBeCloseTo(1, 5);

    const to1 = startMotionTransition(mid, 1, 240, false, 4);
    expect(to1.startWeights[0]).toBeCloseTo(mid.weights[0]!, 5);
    expect(to1.startWeights[3]).toBeCloseTo(mid.weights[3]!, 5);

    const earlyTo1 = evaluateBottomNavMotion(to1, 310, config, false);
    expect(earlyTo1.running).toBe(true);
    expect(earlyTo1.weights[1]).toBeGreaterThan(0);
    expect(earlyTo1.weights[3]).toBeGreaterThan(0);

    // Damped ring appears right after landing, then stops cleanly with running = false.
    const landing = evaluateBottomNavMotion(to1, 540, config, false);
    expect(Math.abs(landing.ring)).toBeGreaterThan(0);

    const settled = evaluateBottomNavMotion(to1, 1_400, config, false);
    expect(settled.running).toBe(false);
    expect(settled.weights).toEqual([0, 1, 0, 0]);
    expect(settled.ring).toBe(0);
    expect(settled.hit).toBe(0);
    expect(pillClipPath(settled.pill)).toMatch(/^inset\(0% \d+\.\d{3}% 0% \d+\.\d{3}% round 9999px\)$/);
  });

  it("jumps directly to target without running frames when reducedMotion is enabled", () => {
    const frame0 = evaluateBottomNavMotion(createRestMotionState(4, 0), 0, config, true);
    const next = startMotionTransition(frame0, 2, 100, true, 4);
    expect(next.active).toBe(false);
    const evaluated = evaluateBottomNavMotion(next, 100, config, true);
    expect(evaluated.running).toBe(false);
    expect(evaluated.weights).toEqual([0, 0, 1, 0]);
  });
});

describe("PwaBottomNav", () => {
  it("renders four semantic tabs with safe-area padding, 48px touch targets, touch-action: pan-y, inline SVG, and expanding pill label", async () => {
    const onSelectTab = vi.fn<(tab: PwaBottomTab) => void>();
    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "mini-apps",
          unreadNotifications: 0,
          onSelectTab,
        }),
      ),
    );
    const nav = container.querySelector<HTMLElement>("[data-pwa-bottom-nav]")!;
    expect(nav).not.toBeNull();
    expect(nav.tagName).toBe("NAV");
    expect(nav.dataset.pwaNavStyle).toBe("expanding-pill-label");
    expect(nav.className).toContain("pb-[max(12px,var(--omb-safe-bottom,env(safe-area-inset-bottom,0px)))]");
    expect(nav.className).toContain("touch-pan-y");
    expect(nav.querySelector("canvas")).toBeNull();
    expect(nav.querySelector("feGaussianBlur")).toBeNull();

    const pill = nav.querySelector<HTMLElement>("[data-pwa-nav-pill]");
    const invertedLayer = nav.querySelector<HTMLElement>("[data-pwa-nav-inverted-layer]");
    expect(pill).not.toBeNull();
    expect(invertedLayer?.getAttribute("aria-hidden")).toBe("true");
    expect(invertedLayer?.className).toContain("pointer-events-none");

    const tabs = [...nav.querySelectorAll<HTMLButtonElement>("[data-pwa-tab]")];
    expect(tabs.map((el) => el.dataset.pwaTab)).toEqual([
      "home",
      "mini-apps",
      "notifications",
      "profile",
    ]);
    for (const tab of tabs) {
      expect(tab.className).toContain("min-h-12");
      expect(tab.className).toContain("touch-pan-y");
      expect(tab.getAttribute("aria-label")).toBeTruthy();
      expect(tab.querySelector("svg")).not.toBeNull();
    }
    expect(tabs[1]?.getAttribute("aria-current")).toBe("page");
    expect(tabs[0]?.getAttribute("aria-current")).toBeNull();
    expect(tabs[1]?.querySelector('[data-pwa-tab-label="mini-apps"]')?.textContent).toBe("Mini Apps");
    expect(tabs[0]?.querySelector("[data-pwa-tab-label]")).toBeNull();
    expect(nav.querySelector("[data-pwa-tab-badge]")).toBeNull();

    await act(async () => tabs[0]?.click());
    await act(async () => tabs[2]?.click());
    await act(async () => tabs[3]?.click());
    expect(onSelectTab.mock.calls.map(([tab]) => tab)).toEqual(["home", "notifications", "profile"]);
  });

  it("renders unread badge and caps display at 99+", async () => {
    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "home",
          unreadNotifications: 4,
          onSelectTab: () => {},
        }),
      ),
    );
    const notifTab = container.querySelector<HTMLButtonElement>('[data-pwa-tab="notifications"]')!;
    expect(notifTab.getAttribute("aria-label")).toBe("Notifications, 4 unread");
    expect(container.querySelector("[data-pwa-tab-badge]")?.textContent).toBe("4");

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "notifications",
          unreadNotifications: 142,
          onSelectTab: () => {},
        }),
      ),
    );
    expect(container.querySelector("[data-pwa-tab-badge]")?.textContent).toBe("99+");
    expect(
      container.querySelector('[data-pwa-tab="notifications"]')?.getAttribute("aria-current"),
    ).toBe("page");
  });

  it("runs rAF during transition, stops at rest (0 idle rAF), and halts on visibilitychange hidden", async () => {
    let clock = 1_000;
    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      callbacks.delete(id);
    });

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "home",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    // Zero rAF scheduled at rest.
    expect(callbacks.size).toBe(0);

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "profile",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    expect(callbacks.size).toBe(1);

    // Advance mid-flight, then interrupt by switching to mini-apps.
    clock += 120;
    await act(async () => {
      const [id, cb] = [...callbacks.entries()][0]!;
      callbacks.delete(id);
      cb(clock);
    });
    expect(callbacks.size).toBe(1);

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "mini-apps",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    expect(callbacks.size).toBe(1);

    // Backgrounding the page immediately stops all pending rAF frames.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(callbacks.size).toBe(0);

    // Restore visible and verify normal completion stops rAF once settled.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "notifications",
          unreadNotifications: 2,
          onSelectTab: () => {},
        }),
      ),
    );
    expect(callbacks.size).toBe(1);
    clock += 1_500;
    await act(async () => {
      const [id, cb] = [...callbacks.entries()][0]!;
      callbacks.delete(id);
      cb(clock);
    });
    expect(callbacks.size).toBe(0);
  });

  it("skips rAF transitions completely under prefers-reduced-motion: reduce", async () => {
    const raf = vi.fn(() => 1);
    vi.stubGlobal("requestAnimationFrame", raf);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "home",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "profile",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    expect(raf).not.toHaveBeenCalled();
    expect(container.querySelector('[data-pwa-tab-label="profile"]')?.textContent).toBe("Profile");
  });

  it("invokes onReselectTab or scrolls active container to top when tapping the already-active tab", async () => {
    const onSelectTab = vi.fn<(tab: PwaBottomTab) => void>();
    const onReselectTab = vi.fn<(tab: PwaBottomTab) => void>();

    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "home",
          unreadNotifications: 0,
          onSelectTab,
          onReselectTab,
        }),
      ),
    );
    const homeBtn = container.querySelector<HTMLButtonElement>('[data-pwa-tab="home"]')!;
    await act(async () => homeBtn.click());
    expect(onReselectTab).toHaveBeenCalledExactlyOnceWith("home");
    expect(onSelectTab).not.toHaveBeenCalled();

    // Default fallback without onReselectTab scrolls the visible scroll container back to top.
    const scroller = document.createElement("main");
    scroller.scrollTop = 240;
    const scrollToSpy = vi.fn();
    scroller.scrollTo = scrollToSpy;
    document.body.append(scroller);
    try {
      scrollActivePwaTabToTop();
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    } finally {
      scroller.remove();
    }
  });

  it("preloads PwaMiniAppsView on pointerDown and touchStart of the Mini Apps bottom tab", async () => {
    const preloadSpy = vi.spyOn(PwaMiniAppsView, "preload").mockResolvedValue(() => null);
    await act(async () =>
      root.render(
        createElement(PwaBottomNav, {
          activeTab: "home",
          unreadNotifications: 0,
          onSelectTab: () => {},
        }),
      ),
    );
    const miniAppsTab = container.querySelector<HTMLButtonElement>('[data-pwa-tab="mini-apps"]')!;
    const homeTab = container.querySelector<HTMLButtonElement>('[data-pwa-tab="home"]')!;
    await act(async () => {
      homeTab.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(preloadSpy).not.toHaveBeenCalled();
    await act(async () => {
      miniAppsTab.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      miniAppsTab.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
    expect(preloadSpy).toHaveBeenCalledTimes(2);
  });
});

describe("scrollActivePwaTabToTop", () => {
  function mountFixedShell(
    tag: "aside" | "main",
    attrs: Record<string, string> = {},
    innerAttrs: Record<string, string> = {},
  ) {
    const shell = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) shell.setAttribute(k, v);
    shell.scrollTop = 0;
    const shellScrollTo = vi.fn();
    shell.scrollTo = shellScrollTo;

    const inner = document.createElement("div");
    inner.setAttribute("data-pwa-scroll-container", "");
    for (const [k, v] of Object.entries(innerAttrs)) inner.setAttribute(k, v);
    inner.scrollTop = 320;
    const innerScrollTo = vi.fn();
    inner.scrollTo = innerScrollTo;

    shell.append(inner);
    document.body.append(shell);
    return { shell, shellScrollTo, inner, innerScrollTo };
  }

  it.each<
    { label: string; tab: PwaBottomTab; shellTag: "aside" | "main"; attrs: Record<string, string> }
  >([
    { label: "Home (Sidebar GlassScroller)", tab: "home", shellTag: "aside", attrs: { "data-sidebar": "" } },
    { label: "Mini Apps (PwaMiniAppsView)", tab: "mini-apps", shellTag: "main", attrs: { "data-testid": "pwa-mini-apps-view" } },
    { label: "Notifications (NotificationsPanel)", tab: "notifications", shellTag: "main", attrs: { "data-testid": "pwa-notifications-view" } },
    { label: "Profile (PwaProfileView)", tab: "profile", shellTag: "main", attrs: { "data-testid": "pwa-profile-view" } },
  ])("re-tapping active tab scrolls the inner container to top for $label", async ({ tab, shellTag, attrs }) => {
    const { shell, shellScrollTo, innerScrollTo } = mountFixedShell(shellTag, attrs);
    try {
      await act(async () =>
        root.render(
          createElement(PwaBottomNav, {
            activeTab: tab,
            unreadNotifications: 0,
            onSelectTab: () => {},
          }),
        ),
      );
      const activeBtn = container.querySelector<HTMLButtonElement>(`[data-pwa-tab="${tab}"]`)!;
      await act(async () => activeBtn.click());
      expect(innerScrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "smooth" });
      expect(shellScrollTo).not.toHaveBeenCalled();
    } finally {
      shell.remove();
    }
  });

  it("uses behavior: auto under prefers-reduced-motion: reduce", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const { shell, innerScrollTo } = mountFixedShell("main", { "data-testid": "pwa-profile-view" });
    try {
      scrollActivePwaTabToTop();
      expect(innerScrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "auto" });
    } finally {
      shell.remove();
    }
  });

  it("prefers [data-pwa-scroll-container] over an earlier outer main/aside shell with scrollTop > 0", () => {
    const outerAside = document.createElement("aside");
    outerAside.scrollTop = 180;
    const outerScrollTo = vi.fn();
    outerAside.scrollTo = outerScrollTo;
    document.body.append(outerAside);

    const { shell, innerScrollTo } = mountFixedShell("main", { "data-testid": "pwa-mini-apps-view" });
    try {
      scrollActivePwaTabToTop();
      expect(innerScrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "smooth" });
      expect(outerScrollTo).not.toHaveBeenCalled();
    } finally {
      outerAside.remove();
      shell.remove();
    }
  });

  it("skips inert, hidden, aria-hidden, display: none, and visibility: hidden containers even when earlier in DOM order", () => {
    const inertSidebar = mountFixedShell("aside", { "data-sidebar": "", inert: "" });
    const hiddenView = mountFixedShell("main", { hidden: "" });
    const ariaHiddenView = mountFixedShell("main", { "aria-hidden": "true" });
    const displayNoneView = mountFixedShell("main", { style: "display: none" });
    const visibilityHiddenView = mountFixedShell("main", { style: "visibility: hidden" });
    const activeView = mountFixedShell("main", { "data-testid": "pwa-notifications-view" });
    try {
      scrollActivePwaTabToTop();
      expect(inertSidebar.innerScrollTo).not.toHaveBeenCalled();
      expect(hiddenView.innerScrollTo).not.toHaveBeenCalled();
      expect(ariaHiddenView.innerScrollTo).not.toHaveBeenCalled();
      expect(displayNoneView.innerScrollTo).not.toHaveBeenCalled();
      expect(visibilityHiddenView.innerScrollTo).not.toHaveBeenCalled();
      expect(activeView.innerScrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "smooth" });
    } finally {
      inertSidebar.shell.remove();
      hiddenView.shell.remove();
      ariaHiddenView.shell.remove();
      displayNoneView.shell.remove();
      visibilityHiddenView.shell.remove();
      activeView.shell.remove();
    }
  });

  it("emits data-pwa-scroll-container from real PWA view components", () => {
    const glassProps = { "data-pwa-scroll-container": "", children: "Rows" } as HTMLAttributes<HTMLDivElement> & {
      children: string;
    };
    const glassHtml = renderToStaticMarkup(
      createElement(GlassScrollFrame, {
        fade: true,
        children: [
          createElement(GlassBar, { key: "bar", edge: "top", children: "Header" }),
          createElement(GlassScroller, { key: "scroller", ...glassProps }),
        ],
      }),
    );
    expect(glassHtml).toContain('data-pwa-scroll-container=""');
    expect(glassHtml).toMatch(/class="h-full overflow-y-auto" data-pwa-scroll-container=""/);

    const sidebarSource = readFileSync(resolve(process.cwd(), "src/components/Sidebar.tsx"), "utf8");
    expect(sidebarSource).toMatch(/<GlassScroller\b[^>]*data-pwa-scroll-container=""/);

    const notifHtml = renderToStaticMarkup(
      createElement(
        StoreContext.Provider,
        { value: { state: initialState, dispatch: vi.fn() } as never },
        createElement(NotificationsPanel, { mode: "page" }),
      ),
    );
    expect(notifHtml).toContain('data-testid="pwa-notifications-view"');
    expect(notifHtml).toMatch(/<div data-pwa-scroll-container="" class="min-h-0 flex-1 overflow-y-auto">/);

    const profileHtml = renderToStaticMarkup(
      createElement(
        StoreContext.Provider,
        { value: { state: initialState, dispatch: vi.fn() } as never },
        createElement(PwaProfileView),
      ),
    );
    expect(profileHtml).toContain('data-testid="pwa-profile-view"');
    expect(profileHtml).toContain('data-pwa-profile-content="" data-pwa-scroll-container=""');

    const miniAppsSource = readFileSync(
      resolve(process.cwd(), "src/components/mini-apps/PwaMiniAppsView.tsx"),
      "utf8",
    );
    expect(miniAppsSource).toContain('<div data-pwa-scroll-container="" className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4">');
  });
});
