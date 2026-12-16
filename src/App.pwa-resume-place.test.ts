// @vitest-environment happy-dom
import { createElement, useReducer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { clearPwaAuth, makePwaOwnerKey } from "@/lib/pwa-config";
import {
  getActivePwaPrefs,
  readPwaLastPlaceSync,
  rememberPwaLastPlace,
  resetPwaCacheForTests,
  resolvePwaLaunchPlace,
  setBootPwaCache,
  writePwaLastPlaceSync,
  type PwaLastPlace,
} from "@/lib/pwa-cache";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import type { Action, AppState, Bot, Group } from "@/state/store";

let initial: AppState;
let current: AppState;
let send: ((action: Action) => void) | undefined;

vi.mock("@/state/store", async (original) => {
  const store = await original<typeof import("@/state/store")>();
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
vi.mock("@/lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
vi.mock("@/lib/use-media-query", async (original) => {
  const mod = await original<typeof import("@/lib/use-media-query")>();
  return {
    ...mod,
    useMediaQuery: (query: string, fallback = false) =>
      query === mod.PHONE_LAYOUT ? true : query === mod.SIDEBAR_INLINE ? false : fallback,
  };
});

const { initialState, reducer } = await import("@/state/store");
const { applyPwaResumeThreadOnHydrate, dispatchPwaResumeThread, initialStoreStateFromPwaCache, resolveLiveResumeThreadId } = await import("@/state/pwa-boot");
const { default: App } = await import("@/App");

function makeBot(id: string, threadId = `t-${id}`, extraTasks: Array<{ threadId: string; title: string }> = []): Bot {
  return {
    id,
    threadId,
    name: id,
    title: "",
    description: "",
    color: "green",
    notifications: true,
    unread: false,
    busy: false,
    modelSelection: { instanceId: "test", model: "m" },
    messages: [{ id: `m-${id}`, role: "bot", kind: "text", text: `hi ${id}`, at: 1 }],
    tasks: [
      { threadId, title: "Main", createdAt: 1, updatedAt: 1 },
      ...extraTasks.map((task, idx) => ({ ...task, createdAt: idx + 2, updatedAt: idx + 2 })),
    ],
  };
}

function makeGroup(id: string, threadId = `gt-${id}`, extraTasks: Array<{ threadId: string; title: string }> = []): Group {
  return {
    id,
    threadId,
    name: id,
    memberIds: ["scout"],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    createdAt: 1,
    unread: false,
    messages: [{ id: `gm-${id}`, role: "bot", kind: "text", text: `group ${id}`, at: 1 }],
    tasks: [
      { threadId, title: "Main", createdAt: 1, updatedAt: 1 },
      ...extraTasks.map((task, idx) => ({ ...task, createdAt: idx + 2, updatedAt: idx + 2 })),
    ],
  };
}

const OWNER_A = makePwaOwnerKey("https://relay.mxhan.com", "env-a", "ses-a");
const OWNER_B = makePwaOwnerKey("https://relay.mxhan.com", "env-a", "ses-b");

const AUTH_A = {
  ownerKey: OWNER_A,
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_a",
  deviceId: "d1",
  environmentId: "env-a",
  sessionId: "ses-a",
  serverName: "Mac",
  scopes: ["client"],
  defaultBotId: "general",
  pairedAt: 1,
};

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let lsStore: Map<string, string>;

function createFakeLocalStorage(store: Map<string, string>): Storage {
  return {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
}

beforeEach(() => {
  setLocale("en");
  lsStore = new Map<string, string>();
  vi.stubGlobal("localStorage", createFakeLocalStorage(lsStore));
  resetPwaCacheForTests();
  window.history.replaceState(null, "", "/");
  setActivePwaAuth(AUTH_A);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/mini-apps")) {
        return new Response(JSON.stringify({ apps: [{ id: "app-1", slug: "app-1", title: "Tracker", status: "active", revision: 1, templateVersion: 1 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-a", label: "Phone", scopes: ["client"], expiresAt: 9_999_999_999_999 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  setActivePwaAuth(null);
  resetPwaCacheForTests();
  lsStore?.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("PWA resume last view (lastPlace)", () => {
  it("synchronously persists and restores all 5 places across cold restart without flashing back to default chat", () => {
    const general = makeBot("general");
    const scout = makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }]);
    const room = makeGroup("team-room", "gt-main", [{ threadId: "gt-2", title: "Release" }]);

    const cases: Array<{
      name: string;
      place: PwaLastPlace;
      assertFirstFrame: () => void;
    }> = [
      {
        name: "home",
        place: { kind: "home" },
        assertFirstFrame: () => {
          expect(current.activeView).toBe("chat");
          expect(host!.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
          expect(host!.querySelector("[data-sidebar-root]")).not.toBeNull();
        },
      },
      {
        name: "chat (bot + thread)",
        place: { kind: "chat", selectedId: "scout", threadId: "t-scout-2" },
        assertFirstFrame: () => {
          expect(current.activeView).toBe("chat");
          expect(current.selectedId).toBe("scout");
          expect(current.bots.find((b) => b.id === "scout")?.threadId).toBe("t-scout-2");
          expect(host!.querySelector("[data-pwa-bottom-nav]")).toBeNull();
        },
      },
      {
        name: "chat (group + thread)",
        place: { kind: "chat", selectedId: "team-room", threadId: "gt-2" },
        assertFirstFrame: () => {
          expect(current.activeView).toBe("chat");
          expect(current.selectedId).toBe("team-room");
          expect(current.groups.find((g) => g.id === "team-room")?.threadId).toBe("gt-2");
          expect(host!.querySelector("[data-pwa-bottom-nav]")).toBeNull();
        },
      },
      {
        name: "mini-apps list",
        place: { kind: "mini-apps", appId: null },
        assertFirstFrame: () => {
          expect(current.activeView).toBe("mini-apps");
          expect(current.requestedMiniAppId).toBeNull();
          expect(host!.querySelector('[data-pwa-tab="mini-apps"]')?.getAttribute("aria-current")).toBe("page");
        },
      },
      {
        name: "mini-apps specific runner",
        place: { kind: "mini-apps", appId: "app-1" },
        assertFirstFrame: () => {
          expect(current.activeView).toBe("mini-apps");
          expect(current.requestedMiniAppId).toBe("app-1");
          expect(host!.querySelector("[data-pwa-bottom-nav]")).toBeNull();
        },
      },
      {
        name: "notifications",
        place: { kind: "notifications" },
        assertFirstFrame: () => {
          expect(current.notificationsOpen).toBe(true);
          expect(host!.querySelector('[data-testid="pwa-notifications-view"]')).not.toBeNull();
          expect(host!.querySelector('[data-pwa-tab="notifications"]')?.getAttribute("aria-current")).toBe("page");
        },
      },
      {
        name: "profile",
        place: { kind: "profile" },
        assertFirstFrame: () => {
          expect(host!.querySelector('[data-testid="pwa-profile-view"]')).not.toBeNull();
          expect(host!.querySelector('[data-pwa-tab="profile"]')?.getAttribute("aria-current")).toBe("page");
        },
      },
    ];

    for (const testCase of cases) {
      resetPwaCacheForTests();
      lsStore.clear();
      writePwaLastPlaceSync(OWNER_A, testCase.place, 2_000);

      setBootPwaCache({
        ownerKey: OWNER_A,
        queryBotId: null,
        defaultBotId: "general",
        prefs: {
          ownerKey: OWNER_A,
          pinnedBotId: "general",
          openPinnedOnLaunch: true,
          lastBotId: "general",
          lastPlace: testCase.place,
          updatedAt: 2_000,
        },
        snapshot: {
          ownerKey: OWNER_A,
          savedAt: 2_000,
          bots: [general, scout],
          groups: [room],
          sections: [],
          config: null,
        },
      });

      initial = initialStoreStateFromPwaCache(initialState);
      flushSync(() => root!.render(createElement(App)));
      testCase.assertFirstFrame();

      // Reconcile cachedHydrated -> live hydrate: restored view, drawer, Mini App, and thread stay intact.
      flushSync(() => {
        send!({
          type: "hydrate",
          bots: [makeBot("general"), makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }])],
          groups: [makeGroup("team-room", "gt-main", [{ threadId: "gt-2", title: "Release" }])],
          sections: [],
          computerControl: {},
          resumeId: current.selectedId,
          resumeThreadId: testCase.place.kind === "chat" ? testCase.place.threadId : undefined,
        });
      });
      expect(current.cachedHydrated).toBe(false);
      testCase.assertFirstFrame();

      flushSync(() => root!.unmount());
      root = createRoot(host!);
    }
  });

  it("flushes lastPlace synchronously on view switches, visibilitychange (hidden), and pagehide", () => {
    const general = makeBot("general");
    initial = {
      ...initialState,
      connected: true,
      hydrated: true,
      bots: [general],
      selectedId: "general",
    };

    flushSync(() => root!.render(createElement(App)));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({
      kind: "chat",
      selectedId: "general",
      threadId: "t-general",
    });

    // Open Home drawer -> persists home synchronously.
    const openHome = host!.querySelector<HTMLButtonElement>('button[aria-label="Open bot list"]')!;
    flushSync(() => openHome.click());
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "home" });

    // Switch to Profile tab -> persists profile synchronously.
    flushSync(() => host!.querySelector<HTMLButtonElement>('[data-pwa-tab="profile"]')?.click());
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "profile" });

    // Clear mirror manually, then fire visibilitychange(hidden) and pagehide to confirm lifecycle flush.
    lsStore.clear();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "profile" });

    lsStore.clear();
    window.dispatchEvent(new Event("pagehide"));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "profile" });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("isolates lastPlace by ownerKey and clears sync mirrors on clearPwaAuth", async () => {
    writePwaLastPlaceSync(OWNER_A, { kind: "notifications" }, 500);
    writePwaLastPlaceSync(OWNER_B, { kind: "mini-apps", appId: "app-b" }, 600);

    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "notifications" });
    expect(readPwaLastPlaceSync(OWNER_B)?.place).toEqual({ kind: "mini-apps", appId: "app-b" });
    expect(getActivePwaPrefs()?.lastPlace).toEqual({ kind: "notifications" });

    await clearPwaAuth();
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();
    expect(readPwaLastPlaceSync(OWNER_B)).toBeNull();
    expect(getActivePwaPrefs()).toBeNull();
  });

  it("gives explicit deep link (?bot=) priority over saved lastPlace, and falls back gracefully when saved chat target was deleted", () => {
    const general = makeBot("general");
    const scout = makeBot("scout");

    // Deep link beats saved profile/mini-apps/home place.
    expect(
      resolvePwaLaunchPlace({
        queryBotId: "scout",
        lastPlace: { kind: "profile" },
        lastBotId: "general",
        defaultBotId: "general",
        bots: [general, scout],
        groups: [],
        phoneLayout: true,
      }),
    ).toEqual({ kind: "chat", selectedId: "scout", source: "query" });

    // Deleted bot/group falls back to Home on phone layout (with default bot ready underneath).
    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "deleted-bot", threadId: "t-gone" },
        lastBotId: "deleted-bot",
        defaultBotId: "general",
        bots: [general, scout],
        groups: [],
        phoneLayout: true,
      }),
    ).toEqual({ kind: "home", selectedId: "general", source: "fallback-home" });

    // On wide layout (no phone drawer), deleted bot falls back to default conversation.
    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "deleted-group" },
        defaultBotId: "scout",
        bots: [general, scout],
        groups: [],
        phoneLayout: false,
      }),
    ).toEqual({ kind: "chat", selectedId: "scout", source: "default" });

    // Network-path live hydrate: if user had saved a deleted bot in cached boot, live hydrate opens Home drawer instead of trapping them.
    rememberPwaLastPlace(OWNER_A, { kind: "chat", selectedId: "deleted-bot", threadId: "t-gone" }, { syncOnly: true });
    initial = {
      ...initialState,
      hydrated: true,
      cachedHydrated: true,
      connected: false,
      bots: [general, makeBot("deleted-bot", "t-gone")],
      selectedId: "deleted-bot",
    };
    flushSync(() => root!.render(createElement(App)));
    expect(host!.querySelector("[data-pwa-bottom-nav]")).toBeNull();

    flushSync(() => {
      send!({
        type: "hydrate",
        bots: [general, scout],
        groups: [],
        sections: [],
        computerControl: {},
        resumeId: "general",
      });
    });
    expect(current.selectedId).toBe("general");
    expect(host!.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps restored Home drawer open across cachedHydrated -> live hydrate even when selectedId changes underneath", () => {
    const general = makeBot("general");
    const scout = makeBot("scout");
    writePwaLastPlaceSync(OWNER_A, { kind: "home" }, 3_000);
    initial = {
      ...initialState,
      hydrated: true,
      cachedHydrated: true,
      connected: false,
      bots: [general],
      selectedId: "general",
    };
    flushSync(() => root!.render(createElement(App)));
    expect(host!.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");

    // Live hydrate changes selectedId because general was deleted; Home drawer must stay open.
    flushSync(() => {
      send!({
        type: "hydrate",
        bots: [scout],
        groups: [],
        sections: [],
        computerControl: {},
        resumeId: "scout",
      });
    });
    expect(current.selectedId).toBe("scout");
    expect(host!.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
  });

  it("does not let live hydrate overwrite a restored thread when cached boot had a newer thread", () => {
    const scout = makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }]);
    const cached = reducer(initialState, {
      type: "hydrateFromCache",
      bots: [scout],
      groups: [],
      selectedId: "scout",
      threadId: "t-scout-2",
    });
    expect(cached.bots[0]?.threadId).toBe("t-scout-2");

    const live = reducer(cached, {
      type: "hydrate",
      bots: [makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }])],
      groups: [],
      computerControl: {},
      resumeId: "scout",
      resumeThreadId: "t-scout-2",
    });
    expect(live.cachedHydrated).toBe(false);
    expect(live.bots[0]?.threadId).toBe("t-scout-2");
    expect(live.bots[0]?.awaitingThreadSnapshot).toBe(true);
  });

  it("does not kick non-chat restored views (mini-apps, notifications, profile, home) back to chat on live hydrate when lastThreadId was a non-default bot thread", () => {
    const general = makeBot("general");
    const scout = makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }]);
    const nonChatPlaces: Array<{
      place: PwaLastPlace;
      assertRestored: () => void;
    }> = [
      {
        place: { kind: "mini-apps", appId: "app-1" },
        assertRestored: () => {
          expect(current.activeView).toBe("mini-apps");
          expect(current.requestedMiniAppId).toBe("app-1");
          expect(current.bots.find((b) => b.id === "scout")?.awaitingThreadSnapshot).toBeUndefined();
        },
      },
      {
        place: { kind: "notifications" },
        assertRestored: () => {
          expect(current.notificationsOpen).toBe(true);
          expect(host!.querySelector('[data-testid="pwa-notifications-view"]')).not.toBeNull();
          expect(current.bots.find((b) => b.id === "scout")?.awaitingThreadSnapshot).toBeUndefined();
        },
      },
      {
        place: { kind: "profile" },
        assertRestored: () => {
          expect(host!.querySelector('[data-testid="pwa-profile-view"]')).not.toBeNull();
          expect(host!.querySelector('[data-pwa-tab="profile"]')?.getAttribute("aria-current")).toBe("page");
          expect(current.bots.find((b) => b.id === "scout")?.awaitingThreadSnapshot).toBeUndefined();
        },
      },
      {
        place: { kind: "home" },
        assertRestored: () => {
          expect(host!.querySelector('[data-pwa-tab="home"]')?.getAttribute("aria-current")).toBe("page");
          expect(current.bots.find((b) => b.id === "scout")?.awaitingThreadSnapshot).toBeUndefined();
        },
      },
    ];

    for (const entry of nonChatPlaces) {
      resetPwaCacheForTests();
      lsStore.clear();
      writePwaLastPlaceSync(OWNER_A, entry.place, 4_000);
      setBootPwaCache({
        ownerKey: OWNER_A,
        queryBotId: null,
        defaultBotId: "general",
        prefs: {
          ownerKey: OWNER_A,
          openPinnedOnLaunch: false,
          lastBotId: "scout",
          lastThreadId: "t-scout-2",
          lastPlace: entry.place,
          updatedAt: 4_000,
        },
        snapshot: {
          ownerKey: OWNER_A,
          savedAt: 4_000,
          bots: [general, scout],
          groups: [],
          sections: [],
          config: null,
        },
      });

      initial = initialStoreStateFromPwaCache(initialState);
      flushSync(() => root!.render(createElement(App)));

      // Verify thread resume helper refuses to return a non-default bot thread when restoring a non-chat view.
      expect(
        resolveLiveResumeThreadId([general, scout], [], "scout", {
          activeView: current.activeView,
          notificationsOpen: current.notificationsOpen,
        }),
      ).toBeUndefined();

      // Even if a caller passes resumeThreadId directly to applyPwaResumeThreadOnHydrate while activeView is mini-apps, it must no-op.
      if (current.activeView !== "chat") {
        const applied = applyPwaResumeThreadOnHydrate([scout], [], "scout", "t-scout-2", current.activeView);
        expect(applied.bots[0]?.awaitingThreadSnapshot).toBeUndefined();
      }

      // Reconcile live hydrate (matching store.tsx's call to resolveLiveResumeThreadId) and assert view stays put.
      const liveResumeThreadId = resolveLiveResumeThreadId([general, scout], [], "scout", {
        activeView: current.activeView,
        notificationsOpen: current.notificationsOpen,
      });
      flushSync(() => {
        send!({
          type: "hydrate",
          bots: [makeBot("general"), makeBot("scout", "t-scout-main", [{ threadId: "t-scout-2", title: "Sprint" }])],
          groups: [],
          sections: [],
          computerControl: {},
          resumeId: "scout",
          resumeThreadId: liveResumeThreadId,
        });
      });
      expect(current.cachedHydrated).toBe(false);
      // Directly exercise the post-hydrate launch helper to guarantee switchTask/switchGroupTask never fires on non-chat views.
      const spyDispatch = vi.fn();
      dispatchPwaResumeThread(current, spyDispatch);
      expect(spyDispatch).not.toHaveBeenCalled();
      entry.assertRestored();

      flushSync(() => root!.unmount());
      root = createRoot(host!);
    }
  });
});
