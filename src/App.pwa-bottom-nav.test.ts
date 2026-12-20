// @vitest-environment happy-dom
import { act, createElement, useReducer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "./lib/i18n";
import { setActivePwaAuth } from "./lib/pwa-transport";
import type { Action, AppState, Bot } from "./state/store";

let initial: AppState;
let current: AppState;
let send: ((action: Action) => void) | undefined;

vi.mock("./state/store", async (original) => {
  const store = await original<typeof import("./state/store")>();
  return {
    ...store,
    StoreProvider: ({ children }: { children: ReactNode }) => {
      const [state, dispatch] = useReducer(store.reducer, initial);
      current = state;
      send = dispatch;
      return createElement(store.BotEditorStore, {
        value: {
          state,
          dispatch,
          flushBotPatches: async () => null,
          refreshInstances: async () => {},
          refreshModels: async () => {},
        },
        children,
      });
    },
  };
});
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
vi.mock("./lib/use-media-query", async (original) => {
  const mod = await original<typeof import("./lib/use-media-query")>();
  return {
    ...mod,
    useMediaQuery: (query: string, fallback = false) =>
      query === mod.PHONE_LAYOUT ? true : query === mod.SIDEBAR_INLINE ? false : fallback,
  };
});

const { initialState } = await import("./state/store");
const { default: App } = await import("./App");

const bot: Bot = {
  id: "scout",
  threadId: "scout-thread",
  name: "Scout",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  busy: false,
  modelSelection: { instanceId: "test", model: "m" },
  messages: [],
};

const PWA_AUTH = {
  ownerKey: "https://relay.mxhan.com::env::s1",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_1",
  deviceId: "d1",
  environmentId: "env",
  sessionId: "s1",
  serverName: "Mac",
  scopes: ["client"],
  pairedAt: 1,
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  setActivePwaAuth(PWA_AUTH);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/mini-apps")) {
        return new Response(JSON.stringify({ apps: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/auth/session")) {
        return new Response(
          JSON.stringify({
            kind: "session",
            id: "s1",
            label: "Phone",
            scopes: ["client"],
            expiresAt: 9_999_999_999_999,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  initial = {
    ...initialState,
    connected: true,
    hydrated: true,
    bots: [bot],
    selectedId: bot.id,
    notifications: [
      {
        id: "n1",
        at: 1,
        read: false,
        kind: "done",
        botId: bot.id,
        botName: bot.name,
        threadId: bot.threadId,
        title: "Done",
        body: "Task complete",
      },
    ],
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  setActivePwaAuth(null);
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("App Remote PWA bottom tab navigation", () => {
  it("hides in chat and Mini App runner, and switches smoothly across Home, Mini Apps, Notifications, and Profile", async () => {
    flushSync(() => root.render(createElement(App)));

    // 1. Starts in chat: bottom nav hidden, back-to-home drawer button visible.
    expect(host.querySelector("[data-pwa-bottom-nav]")).toBeNull();
    const openHome = host.querySelector<HTMLButtonElement>('button[aria-label="Open bot list"]')!;
    expect(openHome).not.toBeNull();

    // 2. Back to Home: drawer opens, bottom nav shows with Home active.
    flushSync(() => openHome.click());
    expect(host.querySelector("[data-pwa-bottom-nav]")).not.toBeNull();
    expect(host.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector('[data-pwa-tab-badge]')?.textContent).toBe("1");

    // 3. Switch to Mini Apps grid: bottom nav stays visible with mini-apps active.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-pwa-tab="mini-apps"]')?.click());
    expect(current.activeView).toBe("mini-apps");
    expect(current.requestedMiniAppId).toBeNull();
    expect(host.querySelector('[data-pwa-tab="mini-apps"]')?.getAttribute("aria-current")).toBe("page");

    // 4. Enter Mini App runner: bottom nav hides; return to grid: bottom nav reappears.
    flushSync(() => send!({ type: "showMiniApps", appId: "app-1" }));
    expect(host.querySelector("[data-pwa-bottom-nav]")).toBeNull();
    flushSync(() => send!({ type: "showMiniApps", appId: null }));
    expect(host.querySelector('[data-pwa-tab="mini-apps"]')?.getAttribute("aria-current")).toBe("page");

    // 5. Switch to Notifications tab: full-screen Notifications page renders, bottom nav shows notifications active.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-pwa-tab="notifications"]')?.click());
    expect(current.notificationsOpen).toBe(true);
    expect(host.querySelector('[data-testid="pwa-notifications-view"]')).not.toBeNull();
    expect(host.querySelector('[data-pwa-tab="notifications"]')?.getAttribute("aria-current")).toBe("page");

    // 6. Switch to Profile tab: PwaProfileView renders, notifications closes, bottom nav shows profile active.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-pwa-tab="profile"]')?.click());
    expect(current.notificationsOpen).toBe(false);
    expect(host.querySelector('[data-testid="pwa-profile-view"]')).not.toBeNull();
    expect(host.querySelector('[data-pwa-tab="profile"]')?.getAttribute("aria-current")).toBe("page");

    // 7. Switch back to Home tab: returns to chat view with Home drawer open and bottom nav on Home.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-pwa-tab="home"]')?.click());
    expect(current.activeView).toBe("chat");
    expect(host.querySelector('[data-testid="pwa-profile-view"]')).toBeNull();
    expect(host.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();

    // 8. Clicking the bot row returns to Chat and hides the bottom nav.
    const botRow = host.querySelector<HTMLElement>(`[data-sidebar-bot-row="${bot.id}"]`);
    expect(botRow).not.toBeNull();
    flushSync(() => botRow!.click());
    expect(host.querySelector("[data-pwa-bottom-nav]")).toBeNull();
  });

  it("keeps Profile open without snapping back when tapped from Mini Apps, blocks drawer swipe on Profile/Notifications, and restores back button on Announcements", async () => {
    const swipeRight = (target: EventTarget) => {
      const mkList = (points: Array<{ identifier: number; clientX: number; clientY: number }>) =>
        Object.assign(points, { item: (i: number) => points[i] ?? null });
      const fire = (type: string, touches: Array<{ identifier: number; clientX: number; clientY: number }>, changed = touches) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: mkList(touches) });
        Object.defineProperty(event, "changedTouches", { value: mkList(changed) });
        target.dispatchEvent(event);
      };
      fire("touchstart", [{ identifier: 1, clientX: 20, clientY: 160 }]);
      fire("touchmove", [{ identifier: 1, clientX: 160, clientY: 162 }]);
      fire("touchend", [], [{ identifier: 1, clientX: 160, clientY: 162 }]);
    };

    await act(async () => {
      root.render(createElement(App));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Open bot list"]')?.click();
    });
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();
    expect(host.querySelector("[data-sidebar]")?.hasAttribute("inert")).toBe(false);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pwa-tab="mini-apps"]')?.click();
    });
    expect(current.activeView).toBe("mini-apps");

    // Tap Profile directly from Mini Apps: must switch activeView to chat and stay on Profile after effects flush.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pwa-tab="profile"]')?.click();
    });
    expect(current.activeView).toBe("chat");
    expect(host.querySelector('[data-testid="pwa-profile-view"]')).not.toBeNull();
    expect(host.querySelector('[data-pwa-tab="profile"]')?.getAttribute("aria-current")).toBe("page");

    // Swiping right on Profile full-screen view must not pull open the sidebar drawer.
    await act(async () => {
      swipeRight(host.querySelector('[data-testid="pwa-profile-view"]')!);
    });
    expect(host.querySelector('[data-pwa-tab="profile"]')?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector("[data-sidebar-root]")).toBeNull();
    expect(host.querySelector("[data-sidebar]")?.hasAttribute("inert")).toBe(true);

    // Swiping right on Notifications full-screen view must not pull open the sidebar drawer.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-pwa-tab="notifications"]')?.click();
    });
    expect(host.querySelector('[data-testid="pwa-notifications-view"]')).not.toBeNull();
    await act(async () => {
      swipeRight(host.querySelector('[data-testid="pwa-notifications-view"]')!);
    });
    expect(host.querySelector('[data-pwa-tab="notifications"]')?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector("[data-sidebar-root]")).toBeNull();
    expect(host.querySelector("[data-sidebar]")?.hasAttribute("inert")).toBe(true);

    // Navigating to Announcements hides bottom nav and shows the top-left back/menu trigger.
    await act(async () => {
      send!({ type: "toggleNotifications", open: false });
      send!({ type: "showAnnouncements" });
    });
    expect(current.activeView).toBe("announcements");
    expect(host.querySelector("[data-pwa-bottom-nav]")).toBeNull();
    expect(host.querySelector('button[aria-label="Open bot list"]')).not.toBeNull();
  });
});
