// @vitest-environment happy-dom
import { createElement, useReducer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import {
  closePwaSplitPreview,
  isPwaSplitPreviewActive,
  openPwaSplitPreview,
  useFilePanelOpener,
} from "@/lib/file-preview";
import type { Action, AppState, Bot } from "@/state/store";

let viewportMode: "phone" | "tablet" | "wide-tablet" = "tablet";
let initial: AppState;
let send: ((action: Action) => void) | undefined;

vi.mock("@/state/store", async (original) => {
  const store = await original<typeof import("@/state/store")>();
  return {
    ...store,
    StoreProvider: ({ children }: { children: ReactNode }) => {
      const [state, dispatch] = useReducer(store.reducer, initial);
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
    useMediaQuery: (query: string, fallback = false) => {
      if (query === mod.PHONE_LAYOUT) return viewportMode === "phone";
      if (query === mod.SIDEBAR_INLINE) return viewportMode !== "phone";
      if (query === mod.WIDE_TABLET_SPLIT) return viewportMode === "wide-tablet";
      if (query === mod.SIDEBAR_AND_PANEL_FIT) return viewportMode === "wide-tablet";
      return fallback;
    },
  };
});

const { initialState, StoreProvider } = await import("@/state/store");
const { default: App } = await import("@/App");
const { PwaSplitPreviewPane } = await import("./PwaSplitPreviewPane");

const botA: Bot = {
  id: "alpha",
  threadId: "alpha-thread",
  name: "Alpha",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  busy: false,
  modelSelection: { instanceId: "test", model: "m" },
  messages: [],
};

const botB: Bot = {
  ...botA,
  id: "beta",
  threadId: "beta-thread",
  name: "Beta",
  color: "blue",
};

const PWA_AUTH = {
  ownerKey: "https://relay.mxhan.com::env::s-tablet",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_tablet",
  deviceId: "d-tablet",
  environmentId: "env",
  sessionId: "s-tablet",
  serverName: "Mac",
  scopes: ["client"],
  pairedAt: 1,
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  sessionStorage.clear();
  setActivePwaAuth(PWA_AUTH);
  viewportMode = "tablet";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("# Hello\n\nPreview content", {
      status: 200,
      headers: { "content-type": "text/markdown; charset=utf-8" },
    })),
  );
  initial = {
    ...initialState,
    connected: true,
    hydrated: true,
    bots: [botA, botB],
    selectedId: botA.id,
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  closePwaSplitPreview();
  flushSync(() => root.unmount());
  host.remove();
  setActivePwaAuth(null);
  sessionStorage.clear();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("Remote PWA adaptive tablet split-view", () => {
  it("keeps persistent collapsible sidebar alongside chat on >=768px tablet without PwaBottomNav", () => {
    viewportMode = "tablet";
    flushSync(() => root.render(createElement(App)));

    const appRoot = host.querySelector<HTMLElement>('[data-look="app"]');
    expect(appRoot?.getAttribute("data-pwa-split-mode")).toBe("tablet-two-pane");
    expect(appRoot?.hasAttribute("data-pwa-tablet-split")).toBe(true);
    expect(host.querySelector("[data-pwa-bottom-nav]")).toBeNull();
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();
    expect(isPwaSplitPreviewActive()).toBe(false);

    // Selecting another bot keeps the sidebar persistent on tablet.
    const betaRow = host.querySelector<HTMLElement>(`[data-sidebar-bot-row="${botB.id}"]`);
    expect(betaRow).not.toBeNull();
    flushSync(() => betaRow!.click());
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();

    // Collapsing hides the sidebar and leaves an expand button; clicking expand restores it.
    const hideBtn = host.querySelector<HTMLButtonElement>("[data-pwa-tablet-sidebar-toggle]");
    expect(hideBtn?.getAttribute("aria-expanded")).toBe("true");
    flushSync(() => hideBtn!.click());
    expect(host.querySelector("[data-sidebar-root]")).toBeNull();

    const showBtn = host.querySelector<HTMLButtonElement>("[data-pwa-tablet-sidebar-toggle]");
    expect(showBtn?.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => showBtn!.click());
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();
  });

  it("mounts wide-tablet (>=1024px) side-by-side preview & diff pane and closes back to full-width chat in one click", async () => {
    viewportMode = "wide-tablet";
    flushSync(() => root.render(createElement(App)));

    const appRoot = host.querySelector<HTMLElement>('[data-look="app"]');
    expect(appRoot?.getAttribute("data-pwa-split-mode")).toBe("tablet-three-pane");
    expect(isPwaSplitPreviewActive()).toBe(true);
    expect(host.querySelector("[data-pwa-split-preview]")).toBeNull();

    // Open a diff preview in split pane alongside the active chat.
    flushSync(() => {
      const opened = openPwaSplitPreview({
        kind: "changes",
        path: "src/app.ts",
        name: "app.ts",
        botId: botA.id,
        nonce: 1,
        at: Date.now(),
        returnFocus: null,
        message: { threadId: botA.threadId, messageId: "m2" },
        original: { path: "src/app.ts", name: "app.ts", messageId: "m1" },
      });
      expect(opened).toBe(true);
    });

    await vi.waitFor(() => expect(host.querySelector<HTMLElement>("[data-pwa-split-preview]")).not.toBeNull());
    const pane = host.querySelector<HTMLElement>("[data-pwa-split-preview]");
    expect(pane).not.toBeNull();
    expect(pane?.getAttribute("data-pwa-split-preview-kind")).toBe("changes");
    // Sidebar and chat remain visible while split preview is open.
    expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();

    // One-click close returns to full-width chat.
    const closeBtn = host.querySelector<HTMLButtonElement>("[data-pwa-split-preview-close]");
    expect(closeBtn).not.toBeNull();
    flushSync(() => closeBtn!.click());
    expect(host.querySelector("[data-pwa-split-preview]")).toBeNull();

    // Switching away from the bot clears any open split preview cleanly.
    flushSync(() => {
      openPwaSplitPreview({
        kind: "markdown",
        path: "README.md",
        name: "README.md",
        botId: botA.id,
        nonce: 2,
        at: Date.now(),
        returnFocus: null,
        message: { threadId: botA.threadId, messageId: "m3" },
      });
    });
    expect(host.querySelector("[data-pwa-split-preview]")).not.toBeNull();
    flushSync(() => send!({ type: "select", id: botB.id }));
    expect(host.querySelector("[data-pwa-split-preview]")).toBeNull();
  });

  it("preserves phone (<768px) layout without tablet split markers or split preview", () => {
    viewportMode = "phone";
    flushSync(() => root.render(createElement(App)));

    const appRoot = host.querySelector<HTMLElement>('[data-look="app"]');
    expect(appRoot?.getAttribute("data-pwa-split-mode")).toBe("phone");
    expect(appRoot?.hasAttribute("data-pwa-tablet-split")).toBe(false);
    expect(host.querySelector("[data-pwa-tablet-sidebar-toggle]")).toBeNull();
    expect(isPwaSplitPreviewActive()).toBe(false);
  });

  it("routes useFilePanelOpener into split preview when Remote PWA wide-tablet pane is active", () => {
    let opener: ReturnType<typeof useFilePanelOpener> | null = null;
    function Harness() {
      opener = useFilePanelOpener();
      return createElement(PwaSplitPreviewPane, {
        enabled: true,
        botId: botA.id,
        threadId: botA.threadId,
      });
    }
    flushSync(() => root.render(createElement(StoreProvider, null, createElement(Harness))));

    const trigger = document.createElement("button");
    document.body.append(trigger);
    try {
      let opened = false;
      flushSync(() => {
        opened = opener!({ path: "notes.md", name: "notes.md", message: { threadId: botA.threadId, messageId: "m9" } }, trigger);
      });
      expect(opened).toBe(true);
      expect(host.querySelector("[data-pwa-split-preview]")).not.toBeNull();
    } finally {
      trigger.remove();
    }
  });
});
