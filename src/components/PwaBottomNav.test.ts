// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { PwaBottomNav, resolvePwaBottomTab, unreadNotificationCount, type PwaBottomTab } from "./PwaBottomNav";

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

describe("PwaBottomNav", () => {
  it("renders four tabs with safe-area bottom padding, touch targets, and active state", async () => {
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
    expect(nav.className).toContain("pb-[calc(var(--omb-safe-bottom,0px)*0.45)]");
    expect(nav.className).toContain("backdrop-blur");

    const tabs = [...nav.querySelectorAll<HTMLButtonElement>("[data-pwa-tab]")];
    expect(tabs.map((el) => el.dataset.pwaTab)).toEqual([
      "home",
      "mini-apps",
      "notifications",
      "profile",
    ]);
    for (const tab of tabs) {
      expect(tab.className).toContain("min-h-11");
    }
    expect(tabs[1]?.getAttribute("aria-current")).toBe("page");
    expect(tabs[0]?.getAttribute("aria-current")).toBeNull();
    expect(nav.querySelector("[data-pwa-tab-badge]")).toBeNull();
    for (const tab of tabs) {
      expect(tab.textContent).toBe("");
      expect(tab.getAttribute("aria-label")).toBeTruthy();
      expect(tab.querySelector("svg")?.getAttribute("width")).toBe("24");
    }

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
});
