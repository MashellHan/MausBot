// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARKS_METHOD,
  POINT_METHOD,
  POINT_LIMITS,
} from "../../../../../shared/app-frame/point";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../../../shared/mini-apps";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  bots: [] as Bot[],
  selectedId: null as string | null,
  backgroundThreadEvents: {} as Record<string, unknown[]>,
}));

vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({
    state: {
      bots: fixture.bots,
      selectedId: fixture.selectedId,
      backgroundThreadEvents: fixture.backgroundThreadEvents,
    },
    dispatch: fixture.dispatch,
  }),
}));

vi.mock("@/state/thread-navigation", () => ({
  openBotThread: vi.fn(),
}));

import { MiniAppExtensionsProvider, useMiniAppBridgeChannel } from "../host";
import type { MiniAppBridgeMountContext, MiniAppHostExtensionSnapshot } from "../types";
import {
  DEV_MODE_BRIDGE_EVENT_TOPIC,
  DEV_MODE_BRIDGE_SYNC_TOPIC,
  DEV_MODE_POINTING_TOPIC,
  DEV_MODE_PROBE_REGION_TOPIC,
} from "./bridge";
import { DevModeProvider, useDevMode, type DevModeContextValue } from "./state";

function makeBot(id: string, name: string, opts: Partial<Bot> = {}): Bot {
  return {
    id,
    name,
    color: "green",
    threadId: `${id}-main`,
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
    messages: [],
    tasks: [{ threadId: `${id}-main`, title: "Main", createdAt: 1 }],
    busy: false,
    ...opts,
  } as Bot;
}

const baseApp: MiniAppSummary = {
  id: "app-one",
  slug: "one",
  title: "App One",
  description: "First",
  status: "active",
  revision: 3,
  templateVersion: 2,
  publisherBotIds: ["bot-pub"],
  responsibleBotId: "bot-resp",
  createdAt: 1,
  updatedAt: 2,
};

const baseDoc: MiniAppDocument = {
  app: baseApp,
  html: "<!doctype html><html><body></body></html>",
  bindings: [],
  versions: [],
};

const baseState: MiniAppState = {
  appId: baseApp.id,
  revision: 3,
  templateVersion: 2,
  status: "active",
  data: [],
};

describe("DevModeProvider (state.tsx)", () => {
  let hostEl: HTMLDivElement;
  let root: Root;
  let latest: DevModeContextValue | null;
  let latestChannel: ReturnType<typeof useMiniAppBridgeChannel>;
  let postedToFrame: unknown[];

  function Probe() {
    latest = useDevMode();
    latestChannel = useMiniAppBridgeChannel();
    return null;
  }

  function renderProvider(overrides: Partial<Omit<MiniAppHostExtensionSnapshot, "supportsPointing">> = {}, registerFrame = true) {
    const host: Omit<MiniAppHostExtensionSnapshot, "supportsPointing"> = {
      app: baseApp,
      document: baseDoc,
      appState: baseState,
      canRestore: false,
      onRestorePrevious: vi.fn(),
      onRefresh: vi.fn(),
      ...overrides,
    };

    function FrameRegistrar() {
      return createElement(DevModeProvider, {
        host: { ...host, supportsPointing: registerFrame },
        children: createElement(Probe),
      });
    }

    return createElement(MiniAppExtensionsProvider, {
      host,
      children: createElement(FrameRegistrar),
    });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const storeMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v); },
      removeItem: (k: string) => { storeMap.delete(k); },
      clear: () => { storeMap.clear(); },
    });
    fixture.api.mockReset();
    fixture.dispatch.mockReset();
    fixture.bots = [
      makeBot("bot-resp", "Resp Bot"),
      makeBot("bot-pub", "Pub Bot"),
      makeBot("bot-active", "Active Bot"),
    ];
    fixture.selectedId = "bot-active";
    fixture.backgroundThreadEvents = {};
    latest = null;
    latestChannel = null;
    postedToFrame = [];
    hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    act(() => root.unmount());
    hostEl.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("defaults open to false even when localStorage has stale open=1 and prioritizes targetBot", async () => {
    localStorage.setItem("omb-mini-app-dev-mode-open", "1");
    await act(async () => root.render(renderProvider()));

    expect(latest?.open).toBe(false);
    expect(latest?.pointing).toBe(false);
    expect(latest?.popoverOpen).toBe(false);
    expect(latest?.targetBot?.id).toBe("bot-resp");

    await act(async () => root.render(renderProvider({
      app: { ...baseApp, responsibleBotId: null },
    })));
    expect(latest?.targetBot?.id).toBe("bot-pub");

    await act(async () => root.render(renderProvider({
      app: { ...baseApp, responsibleBotId: null, publisherBotIds: [] },
    })));
    expect(latest?.targetBot?.id).toBe("bot-active");
  });

  it("resets open and pointing on mausbot/point-ended when popover is closed, but keeps open if popover is open", async () => {
    await act(async () => root.render(renderProvider()));
    await act(async () => latest?.setOpen(true));
    expect(latest?.open).toBe(true);
    expect(latest?.pointing).toBe(true);

    // point-ended while popover is closed -> resets open to false
    await act(async () => {
      latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
        appId: baseApp.id,
        revision: baseApp.revision,
        event: { kind: "ended" },
      });
    });
    expect(latest?.pointing).toBe(false);
    expect(latest?.open).toBe(false);

    // point-ended while popover is open -> stops pointing, keeps popover open
    await act(async () => latest?.setOpen(true));
    await act(async () => latest?.setPopoverOpen(true));
    await act(async () => {
      latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
        appId: baseApp.id,
        revision: baseApp.revision,
        event: { kind: "ended" },
      });
    });
    expect(latest?.pointing).toBe(false);
    expect(latest?.popoverOpen).toBe(true);
    expect(latest?.open).toBe(true);
  });

  it("manages multi-pick chips, notes, removal, clearing, and stops pointing at perMessage limit", async () => {
    await act(async () => root.render(renderProvider()));
    let unregister: (() => void) | undefined;
    await act(async () => {
      unregister = latestChannel?.registerFrame({
        document: baseDoc,
        state: baseState,
        iframe: {} as HTMLIFrameElement,
        channel: latestChannel,
        getInitialized: () => true,
        postToFrame: (msg: unknown) => postedToFrame.push(msg),
      } as MiniAppBridgeMountContext);
    });

    await act(async () => latest?.setOpen(true));
    expect(postedToFrame).toContainEqual({ jsonrpc: "2.0", method: POINT_METHOD, params: { on: true } });

    // Point two distinct elements
    await act(async () => {
      latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
        appId: baseApp.id,
        revision: baseApp.revision,
        event: {
          kind: "pointed",
          part: {
            tag: "button",
            role: "button",
            text: "Save",
            selector: "#save",
            html: "<button id=\"save\">Save</button>",
            rect: { left: 10, top: 20, width: 60, height: 24 },
          },
        },
      });
      latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
        appId: baseApp.id,
        revision: baseApp.revision,
        event: {
          kind: "pointed",
          part: { tag: "h1", role: "heading", text: "Title", selector: "h1", html: "<h1>Title</h1>" },
        },
      });
    });

    expect(latest?.chips).toHaveLength(2);
    expect(latest?.popoverOpen).toBe(true);
    expect(latest?.anchorRect).toEqual({ left: 10, top: 20, width: 60, height: 24 });
    expect(postedToFrame.at(-1)).toEqual({ jsonrpc: "2.0", method: MARKS_METHOD, params: { selectors: ["#save", "h1"] } });

    // Add note, clip at POINT_LIMITS.note, then remove & clear
    const chipId = latest!.chips[0]!.id;
    await act(async () => latest?.setChipNote(chipId, "x".repeat(POINT_LIMITS.note + 20)));
    expect(Array.from(latest!.chips[0]!.note ?? "")).toHaveLength(POINT_LIMITS.note);
    await act(async () => latest?.removeChip(chipId));
    expect(latest?.chips).toHaveLength(1);
    await act(async () => latest?.clearChips());
    expect(latest?.chips).toHaveLength(0);

    // Hitting POINT_LIMITS.perMessage refuses extra chips without dropping existing ones
    for (let i = 0; i <= POINT_LIMITS.perMessage; i += 1) {
      await act(async () => {
        latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
          appId: baseApp.id,
          revision: baseApp.revision,
          event: {
            kind: "pointed",
            part: { tag: "div", role: "", text: `N${i}`, selector: `#n-${i}`, html: "<div></div>" },
          },
        });
      });
    }
    expect(latest?.chips).toHaveLength(POINT_LIMITS.perMessage);
    expect(latest?.chips.some((chip) => chip.selector === `#n-${POINT_LIMITS.perMessage}`)).toBe(false);
    unregister?.();
  });

  it("handles send errors, successful send + version pill reset, and probeRegion publishing", async () => {
    await act(async () => root.render(renderProvider()));
    const probed: unknown[] = [];
    const pointingEvents: unknown[] = [];
    const unsubProbe = latestChannel?.subscribe(DEV_MODE_PROBE_REGION_TOPIC, (p) => probed.push(p));
    const unsubPoint = latestChannel?.subscribe(DEV_MODE_POINTING_TOPIC, (p) => pointingEvents.push(p));

    await act(async () => latest?.setOpen(true));
    expect(pointingEvents.at(-1)).toBe(true);

    await act(async () => latest?.probeRegion({ left: 5, top: 6, width: 50, height: 40, viewportWidth: 400, viewportHeight: 300 }));
    expect(probed).toEqual([{ left: 5, top: 6, width: 50, height: 40, viewportWidth: 400, viewportHeight: 300 }]);

    // Failed send records sendError and keeps draft text
    fixture.api.mockRejectedValueOnce(new Error("network down"));
    await act(async () => latest?.setText("Fix alignment"));
    await act(async () => { await latest?.send(); });
    expect(latest?.sendError).toBe("network down");
    expect(latest?.text).toBe("Fix alignment");

    // Successful send clears text, closes popover/open, records localSent
    fixture.api.mockResolvedValueOnce({
      ok: true,
      threadId: "bot-resp-main",
      message: { id: "m-1", role: "user", kind: "text", text: "Fix alignment", at: 1 },
    });
    await act(async () => { await latest?.send(); });
    expect(latest?.sendError).toBe("");
    expect(latest?.text).toBe("");
    expect(latest?.open).toBe(false);
    expect(latest?.popoverOpen).toBe(false);
    expect(latest?.localSent).toHaveLength(1);
    expect(latest?.baselineVersion).toEqual({ revision: 3, templateVersion: 2 });

    // Dismissing version pill resets automatically when a new version lands
    await act(async () => latest?.dismissVersionPill());
    expect(latest?.versionPillDismissed).toBe(true);
    await act(async () => root.render(renderProvider({
      app: { ...baseApp, revision: 4, templateVersion: 3 },
      appState: { ...baseState, revision: 4, templateVersion: 3 },
    })));
    expect(latest?.versionPillDismissed).toBe(false);

    unsubProbe?.();
    unsubPoint?.();
  });

  it("clears point marks when Ask Bot exits, keeps them cleared on bridge sync while closed, and restores them on reopen", async () => {
    await act(async () => root.render(renderProvider()));
    let unregister: (() => void) | undefined;
    await act(async () => {
      unregister = latestChannel?.registerFrame({
        document: baseDoc,
        state: baseState,
        iframe: {} as HTMLIFrameElement,
        channel: latestChannel,
        getInitialized: () => true,
        postToFrame: (msg: unknown) => postedToFrame.push(msg),
      } as MiniAppBridgeMountContext);
    });

    const lastSelectors = () => ([...postedToFrame]
      .reverse()
      .find((m) => (m as { method?: string }).method === MARKS_METHOD) as { params?: { selectors?: string[] } } | undefined)?.params?.selectors;

    await act(async () => latest?.setOpen(true));
    await act(async () => {
      latestChannel?.publish(DEV_MODE_BRIDGE_EVENT_TOPIC, {
        appId: baseApp.id,
        revision: baseApp.revision,
        event: {
          kind: "pointed",
          part: { tag: "button", role: "button", text: "五粮液", selector: "#btn-1", html: "<button>五粮液</button>" },
        },
      });
    });
    expect(latest?.chips).toHaveLength(1);
    expect(lastSelectors()).toEqual(["#btn-1"]);

    // Exiting via setOpen(false) / toggleOpen() clears marks immediately while preserving draft chips
    await act(async () => latest?.toggleOpen());
    expect(latest?.open).toBe(false);
    expect(latest?.chips).toHaveLength(1);
    expect(lastSelectors()).toEqual([]);

    // Bridge resync while Ask Bot is closed must still send empty marks
    postedToFrame.length = 0;
    await act(async () => {
      latestChannel?.publish(DEV_MODE_BRIDGE_SYNC_TOPIC, {});
    });
    expect(lastSelectors()).toEqual([]);

    // Reopening Ask Bot restores marks for saved draft chips
    await act(async () => latest?.setOpen(true));
    expect(lastSelectors()).toEqual(["#btn-1"]);

    // Exiting via Escape clears marks again
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(latest?.open).toBe(false);
    expect(lastSelectors()).toEqual([]);

    unregister?.();
  });
});
