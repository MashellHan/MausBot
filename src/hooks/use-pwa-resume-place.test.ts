// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pwaLastPlaceStorageKey,
  readPwaLastPlaceSync,
  resetPwaCacheForTests,
  setActivePwaPrefs,
  writePwaLastPlaceSync,
  type PwaLastPlace,
} from "@/lib/pwa-cache";
import { makePwaOwnerKey } from "@/lib/pwa-config";
import { setActivePwaAuth, type PwaAuthRecord } from "@/lib/pwa-transport";
import type { Bot, Group } from "@/state/store";
import {
  deriveCurrentPwaLastPlace,
  resolveInitialPwaShellState,
  usePwaResumePlace,
} from "./use-pwa-resume-place";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type HookProps = Parameters<typeof usePwaResumePlace>[0];

const OWNER_A = makePwaOwnerKey("https://relay.example.com", "env-a", "ses-a");
const OWNER_B = makePwaOwnerKey("https://relay.example.com", "env-a", "ses-b");

const makeAuth = (ownerKey: string, sessionId: string): PwaAuthRecord => ({
  ownerKey,
  relayUrl: "https://relay.example.com",
  token: `tok_${sessionId}`,
  deviceId: "dev-1",
  environmentId: "env-a",
  sessionId,
  serverName: "Mac",
  scopes: ["client"],
  defaultBotId: "general",
  pairedAt: 1,
});

const makeBot = (id: string, opts: { threadId?: string; hidden?: boolean; taskThreads?: string[] } = {}): Pick<Bot, "id" | "hidden" | "threadId" | "tasks"> => {
  const threadId = opts.threadId ?? `t-${id}`;
  return {
    id,
    hidden: opts.hidden,
    threadId,
    tasks: [{ threadId, title: "Main", createdAt: 1 }, ...(opts.taskThreads ?? []).map((t, i) => ({ threadId: t, title: `Task ${i + 1}`, createdAt: i + 2 }))],
  };
};

const makeGroup = (id: string, threadId = `gt-${id}`, taskThreads: string[] = []): Pick<Group, "id" | "threadId" | "tasks"> => ({
  id,
  threadId,
  tasks: [{ threadId, title: "Main", createdAt: 1 }, ...taskThreads.map((t, i) => ({ threadId: t, title: `Thread ${i + 1}`, createdAt: i + 2 }))],
});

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

function HookHarness(props: HookProps) {
  usePwaResumePlace(props);
  return null;
}

let lsStore: Map<string, string>;
let root: Root;
let container: HTMLDivElement;

const baseProps = (overrides: Partial<HookProps> = {}): HookProps => ({
  remotePwa: true,
  phoneLayout: true,
  hydrated: true,
  cachedHydrated: false,
  bots: [makeBot("general"), makeBot("scout", { taskThreads: ["t-scout-2"] })],
  groups: [makeGroup("room-1", "gt-main", ["gt-2"])],
  activeView: "chat",
  requestedMiniAppId: null,
  drawerOpen: false,
  notificationsOpen: false,
  profileOpen: false,
  selectedId: "general",
  selectedThreadId: "t-general",
  openDrawer: vi.fn(),
  ...overrides,
});

const renderHook = (props: HookProps) => act(() => root.render(createElement(HookHarness, props)));

beforeEach(() => {
  lsStore = new Map<string, string>();
  vi.stubGlobal("localStorage", createFakeLocalStorage(lsStore));
  resetPwaCacheForTests();
  window.history.replaceState(null, "", "/");
  setActivePwaAuth(makeAuth(OWNER_A, "ses-a"));
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setActivePwaAuth(null);
  resetPwaCacheForTests();
  lsStore.clear();
  window.history.replaceState(null, "", "/");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  vi.unstubAllGlobals();
});

describe("resolveInitialPwaShellState", () => {
  const bots = [makeBot("general"), makeBot("hidden-bot", { hidden: true })];
  const groups = [makeGroup("room-1")];

  it("returns closed shell when remotePwa, phoneLayout, auth, or lastPlace are absent", () => {
    writePwaLastPlaceSync(OWNER_A, { kind: "home" }, 100);
    expect(resolveInitialPwaShellState({ remotePwa: false, phoneLayout: true, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: false, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });

    setActivePwaAuth(null);
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });

    setActivePwaAuth(makeAuth(OWNER_A, "ses-a"));
    lsStore.clear();
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });
  });

  it.each<[string, PwaLastPlace, { drawerOpen: boolean; profileOpen: boolean }]>([
    ["home", { kind: "home" }, { drawerOpen: true, profileOpen: false }],
    ["profile", { kind: "profile" }, { drawerOpen: false, profileOpen: true }],
    ["hidden bot fallback", { kind: "chat", selectedId: "hidden-bot" }, { drawerOpen: true, profileOpen: false }],
    ["deleted bot fallback", { kind: "chat", selectedId: "deleted-bot" }, { drawerOpen: true, profileOpen: false }],
    ["valid group chat", { kind: "chat", selectedId: "room-1" }, { drawerOpen: false, profileOpen: false }],
    ["mini-apps", { kind: "mini-apps", appId: "tracker" }, { drawerOpen: false, profileOpen: false }],
    ["notifications", { kind: "notifications" }, { drawerOpen: false, profileOpen: false }],
  ])("restores cold shell for %s", (_label, place, expected) => {
    writePwaLastPlaceSync(OWNER_A, place, 100);
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups, search: "" })).toEqual(expected);
  });

  it("never overrides explicit URL deep links with saved home or profile state", () => {
    for (const saved of [{ kind: "home" }, { kind: "profile" }] satisfies PwaLastPlace[]) {
      writePwaLastPlaceSync(OWNER_A, saved, 500);
      for (const search of ["?bot=general", "?thread=t-1", "?group=room-1", "?notificationId=n-1"]) {
        expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups, search })).toEqual({ drawerOpen: false, profileOpen: false });
      }
    }
  });

  it("degrades safely when stored lastPlace JSON or kind is corrupted", () => {
    lsStore.set(pwaLastPlaceStorageKey(OWNER_A), "{broken-json");
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });

    setActivePwaPrefs({
      ownerKey: OWNER_A,
      openPinnedOnLaunch: false,
      lastPlace: { kind: "unknown" } as unknown as PwaLastPlace,
      updatedAt: 900,
    });
    expect(resolveInitialPwaShellState({ remotePwa: true, phoneLayout: true, bots, groups })).toEqual({ drawerOpen: false, profileOpen: false });
  });
});

describe("deriveCurrentPwaLastPlace", () => {
  it.each<[string, Parameters<typeof deriveCurrentPwaLastPlace>[0], PwaLastPlace | null]>([
    ["profile overlay on phone", { phoneLayout: true, activeView: "mini-apps", requestedMiniAppId: "tracker", drawerOpen: true, notificationsOpen: true, profileOpen: true, selectedId: "general" }, { kind: "profile" }],
    ["notifications overlay on phone", { phoneLayout: true, activeView: "chat", drawerOpen: true, notificationsOpen: true, profileOpen: false, selectedId: "general" }, { kind: "notifications" }],
    ["mini-apps list (null appId)", { phoneLayout: true, activeView: "mini-apps", requestedMiniAppId: undefined, drawerOpen: false, notificationsOpen: false, profileOpen: false, selectedId: "general" }, { kind: "mini-apps", appId: null }],
    ["mini-apps runner on wide layout", { phoneLayout: false, activeView: "mini-apps", requestedMiniAppId: "tracker", drawerOpen: false, notificationsOpen: true, profileOpen: true, selectedId: "general" }, { kind: "mini-apps", appId: "tracker" }],
    ["chat with thread", { phoneLayout: true, activeView: "chat", drawerOpen: false, notificationsOpen: false, profileOpen: false, selectedId: "scout", selectedThreadId: "t-scout-2" }, { kind: "chat", selectedId: "scout", threadId: "t-scout-2" }],
    ["chat without thread", { phoneLayout: true, activeView: "chat", drawerOpen: false, notificationsOpen: false, profileOpen: false, selectedId: "general" }, { kind: "chat", selectedId: "general" }],
    ["home drawer on phone", { phoneLayout: true, activeView: "chat", drawerOpen: true, notificationsOpen: false, profileOpen: false, selectedId: "general" }, { kind: "home" }],
    ["empty selection on phone", { phoneLayout: true, activeView: "chat", drawerOpen: false, notificationsOpen: false, profileOpen: false, selectedId: "" }, { kind: "home" }],
    ["notifications on wide layout", { phoneLayout: false, activeView: "settings", drawerOpen: false, notificationsOpen: true, profileOpen: false, selectedId: "" }, { kind: "notifications" }],
    ["unsupported view on wide layout", { phoneLayout: false, activeView: "settings", drawerOpen: false, notificationsOpen: false, profileOpen: true, selectedId: "general" }, null],
  ])("maps %s", (_label, input, expected) => {
    expect(deriveCurrentPwaLastPlace(input)).toEqual(expected);
  });
});

describe("usePwaResumePlace", () => {
  it("does not persist before hydration or outside authenticated remote PWA mode", () => {
    renderHook(baseProps({ hydrated: false }));
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();

    renderHook(baseProps({ remotePwa: false, hydrated: true }));
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();

    setActivePwaAuth(null);
    renderHook(baseProps({ remotePwa: true, hydrated: true }));
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();
  });

  it("persists synchronously on hydration and view switches without clobbering on null place", () => {
    renderHook(baseProps({ selectedId: "scout", selectedThreadId: "t-scout-2" }));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "chat", selectedId: "scout", threadId: "t-scout-2" });

    renderHook(baseProps({ selectedId: "room-1", selectedThreadId: "gt-2" }));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "chat", selectedId: "room-1", threadId: "gt-2" });

    renderHook(baseProps({ activeView: "mini-apps", requestedMiniAppId: "tracker" }));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "mini-apps", appId: "tracker" });

    renderHook(baseProps({ phoneLayout: false, activeView: "settings", notificationsOpen: false, profileOpen: false }));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "mini-apps", appId: "tracker" });
  });

  it("opens Home drawer once on live hydrate when saved chat target was deleted, even across cached->live fallback", () => {
    writePwaLastPlaceSync(OWNER_A, { kind: "chat", selectedId: "deleted-bot", threadId: "t-gone" }, 1_000);
    const openDrawer = vi.fn();

    renderHook(baseProps({
      cachedHydrated: true,
      bots: [makeBot("general"), makeBot("deleted-bot", { threadId: "t-gone" })],
      selectedId: "deleted-bot",
      selectedThreadId: "t-gone",
      openDrawer,
    }));
    expect(openDrawer).not.toHaveBeenCalled();

    // Live hydrate removes deleted-bot and falls back selectedId to general simultaneously.
    renderHook(baseProps({ cachedHydrated: false, bots: [makeBot("general")], selectedId: "general", openDrawer }));
    expect(openDrawer).toHaveBeenCalledTimes(1);

    // Further re-renders do not re-trigger the one-shot removal check.
    renderHook(baseProps({ cachedHydrated: false, bots: [makeBot("general")], selectedId: "general", openDrawer }));
    expect(openDrawer).toHaveBeenCalledTimes(1);
  });

  it("treats hidden saved bots as removed, while keeping live groups intact", () => {
    writePwaLastPlaceSync(OWNER_A, { kind: "chat", selectedId: "scout" }, 1_000);
    const hiddenOpen = vi.fn();
    renderHook(baseProps({ bots: [makeBot("general"), makeBot("scout", { hidden: true })], openDrawer: hiddenOpen }));
    expect(hiddenOpen).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    root = createRoot(container);

    writePwaLastPlaceSync(OWNER_A, { kind: "chat", selectedId: "room-1" }, 2_000);
    const groupOpen = vi.fn();
    renderHook(baseProps({ selectedId: "room-1", selectedThreadId: "gt-main", openDrawer: groupOpen }));
    expect(groupOpen).not.toHaveBeenCalled();
  });

  it("suppresses deleted-target drawer fallback when a deep link is present or the user already navigated", () => {
    writePwaLastPlaceSync(OWNER_A, { kind: "chat", selectedId: "deleted-bot" }, 1_000);
    window.history.replaceState(null, "", "/?bot=general");
    const deepLinkOpen = vi.fn();
    renderHook(baseProps({ bots: [makeBot("general")], openDrawer: deepLinkOpen }));
    expect(deepLinkOpen).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState(null, "", "/");

    writePwaLastPlaceSync(OWNER_A, { kind: "chat", selectedId: "deleted-bot" }, 2_000);
    const navigatedOpen = vi.fn();
    renderHook(baseProps({ cachedHydrated: true, bots: [makeBot("general"), makeBot("scout")], openDrawer: navigatedOpen }));
    renderHook(baseProps({ cachedHydrated: true, bots: [makeBot("general"), makeBot("scout")], selectedId: "scout", selectedThreadId: "t-scout", openDrawer: navigatedOpen }));
    renderHook(baseProps({ cachedHydrated: false, bots: [makeBot("general"), makeBot("scout")], selectedId: "scout", selectedThreadId: "t-scout", openDrawer: navigatedOpen }));
    expect(navigatedOpen).not.toHaveBeenCalled();
  });

  it("flushes on visibilitychange(hidden) and pagehide, isolates ownerKey switches, and cleans up on unmount", () => {
    renderHook(baseProps({ activeView: "mini-apps", requestedMiniAppId: "app-a" }));
    lsStore.clear();

    document.dispatchEvent(new Event("visibilitychange"));
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "mini-apps", appId: "app-a" });

    lsStore.clear();
    window.dispatchEvent(new Event("pagehide"));
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "mini-apps", appId: "app-a" });

    setActivePwaAuth(makeAuth(OWNER_B, "ses-b"));
    renderHook(baseProps({ phoneLayout: true, profileOpen: true }));
    expect(readPwaLastPlaceSync(OWNER_B)?.place).toEqual({ kind: "profile" });
    expect(readPwaLastPlaceSync(OWNER_A)?.place).toEqual({ kind: "mini-apps", appId: "app-a" });

    act(() => root.unmount());
    lsStore.clear();
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pagehide"));
    expect(readPwaLastPlaceSync(OWNER_A)).toBeNull();
    expect(readPwaLastPlaceSync(OWNER_B)).toBeNull();
  });
});
