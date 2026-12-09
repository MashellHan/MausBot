// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MARKS_METHOD,
  POINT_ENDED_METHOD,
  POINT_METHOD,
  POINTED_METHOD,
  PROBE_REGION_METHOD,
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

import { openBotThread } from "@/state/thread-navigation";
import { MiniAppFrame } from "../../MiniAppFrame";
import {
  MiniAppExtensionsProvider,
  MiniAppFrameDrawerSlot,
  MiniAppHeaderActionsSlot,
} from "../index";
import { resolveDevModeTargetBot } from "./target-bot";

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
  id: "app-budget",
  slug: "budget",
  title: "Budget Tracker",
  description: "Expenses",
  status: "active",
  revision: 4,
  templateVersion: 2,
  publisherBotIds: ["bot-pub"],
  responsibleBotId: "bot-resp",
  createdAt: 1,
  updatedAt: 2,
};

const baseDoc: MiniAppDocument = {
  app: baseApp,
  html: "<!doctype html><html><body><button id=\"add\">Add</button></body></html>",
  bindings: [],
  versions: [{ version: 1, createdAt: 1, title: "Budget Tracker" }, { version: 2, createdAt: 2, title: "Budget Tracker" }],
};

const baseState: MiniAppState = {
  appId: baseApp.id,
  revision: 4,
  templateVersion: 2,
  status: "active",
  data: [],
};

describe("resolveDevModeTargetBot", () => {
  const hidden = makeBot("bot-hidden", "Hidden", { hidden: true });
  const resp = makeBot("bot-resp", "Finance Bot");
  const pub = makeBot("bot-pub", "Publisher Bot");
  const active = makeBot("bot-active", "Active Bot");
  const fallback = makeBot("bot-fallback", "Fallback Bot");

  it("prioritizes responsibleBotId -> publisherBotIds -> activeBotId -> first visible bot", () => {
    expect(resolveDevModeTargetBot(baseApp, [hidden, fallback, active, pub, resp], "bot-active")?.id).toBe("bot-resp");
    expect(resolveDevModeTargetBot({ ...baseApp, responsibleBotId: "missing" }, [hidden, fallback, active, pub], "bot-active")?.id).toBe("bot-pub");
    expect(resolveDevModeTargetBot({ ...baseApp, responsibleBotId: null, publisherBotIds: ["missing"] }, [hidden, fallback, active], "bot-active")?.id).toBe("bot-active");
    expect(resolveDevModeTargetBot({ ...baseApp, responsibleBotId: null, publisherBotIds: [] }, [hidden, fallback], "missing")?.id).toBe("bot-fallback");
    expect(resolveDevModeTargetBot(baseApp, [hidden], "bot-hidden")).toBeNull();
  });
});

describe("DevModeDrawer & Pointing interactions", () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("ogb", { platform: "darwin", app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true } });
    const storeMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storeMap.set(k, v); },
      removeItem: (k: string) => { storeMap.delete(k); },
      clear: () => { storeMap.clear(); },
    });
    fixture.api.mockReset();
    fixture.dispatch.mockReset();
    vi.mocked(openBotThread).mockReset();
    fixture.bots = [
      makeBot("bot-resp", "Finance Bot"),
      makeBot("bot-pub", "Publisher Bot"),
      makeBot("bot-maus", "MausBot"),
    ];
    fixture.selectedId = "bot-maus";
    fixture.backgroundThreadEvents = {};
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

  function renderHost({
    app = baseApp,
    doc = baseDoc,
    appState = baseState,
    withFrame = true,
    canRestore = false,
  }: {
    app?: MiniAppSummary;
    doc?: MiniAppDocument;
    appState?: MiniAppState;
    withFrame?: boolean;
    canRestore?: boolean;
  } = {}) {
    return createElement<Parameters<typeof MiniAppExtensionsProvider>[0]>(
      MiniAppExtensionsProvider,
      {
        host: {
          app,
          document: doc,
          appState,
          canRestore,
          onRestorePrevious: vi.fn(),
          onRefresh: vi.fn(),
        },
        children: createElement(
          "div",
          { className: "@container/mini-apps" },
          createElement("header", null, createElement(MiniAppHeaderActionsSlot)),
          createElement(
            "div",
            null,
            withFrame
              ? createElement(MiniAppFrame, { document: doc, state: appState, onRevoked: vi.fn() })
              : createElement("div", { "data-testid": "native-hongguo-placeholder" }, "Native view"),
            createElement(MiniAppFrameDrawerSlot),
          ),
        ),
      },
    );
  }

  it("opens anchored Ask Bot popover directly for non-HTML views without pushing a side drawer", async () => {
    await act(async () => root.render(renderHost({ withFrame: false })));
    const toggle = hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-toggle]")!;
    expect(toggle).not.toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-popover]")).toBeNull();

    await act(async () => toggle.click());
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-popover]")).not.toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-point]")).toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-input]")).not.toBeNull();
  });

  it("enters in-page selection directly, anchors popover on click/drag-region, sends on Enter, collapses to progress pill, and bumps version", async () => {
    await act(async () => root.render(renderHost({ canRestore: true })));
    const iframe = hostEl.querySelector<HTMLIFrameElement>("iframe[data-app-frame]")!;
    const postedToFrame: unknown[] = [];
    const fakeIframeWin = {
      postMessage: (msg: unknown) => postedToFrame.push(msg),
    };
    Object.defineProperty(iframe, "contentWindow", { value: fakeIframeWin, configurable: true });

    // Clicking Ask Bot enters selection mode directly even if stale localStorage had open=1
    localStorage.setItem("omb-mini-app-dev-mode-open", "1");
    expect(hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-toggle]")!.getAttribute("aria-pressed")).toBe("false");
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-toggle]")!.click());
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-overlay]")).not.toBeNull();
    expect(hostEl.querySelector("[data-mini-app-dev-point-hint]")).not.toBeNull();
    expect(postedToFrame).toContainEqual({ jsonrpc: "2.0", method: POINT_METHOD, params: { on: true } });

    // Unauthorized source is rejected
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: window as unknown as MessageEventSource,
        data: { jsonrpc: "2.0", method: POINTED_METHOD, params: { tag: "div", role: "", text: "Hijack", selector: "#evil", html: "<div>Hijack</div>" } },
      }));
    });
    expect(hostEl.querySelector("[data-mini-app-dev-popover]")).toBeNull();

    // Valid pointed pick with rect -> opens anchored popover + numbered chip + mausbot/marks synced
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeIframeWin as unknown as MessageEventSource,
        data: {
          jsonrpc: "2.0",
          method: POINTED_METHOD,
          params: {
            tag: "button",
            role: "button",
            text: "Add",
            selector: "#add",
            html: "<button id=\"add\">Add</button>",
            rect: { left: 40, top: 60, width: 100, height: 32, viewportWidth: 800, viewportHeight: 600 },
          },
        },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeIframeWin as unknown as MessageEventSource,
        data: { jsonrpc: "2.0", method: POINTED_METHOD, params: { tag: "h1", role: "heading", text: "Total", selector: "h1", html: "<h1>Total</h1>" } },
      }));
    });

    const popover = hostEl.querySelector<HTMLElement>("[data-mini-app-dev-popover]")!;
    expect(popover).not.toBeNull();
    expect(popover.querySelectorAll("[data-mini-app-dev-chip]")).toHaveLength(2);
    expect(postedToFrame.at(-1)).toEqual({ jsonrpc: "2.0", method: MARKS_METHOD, params: { selectors: ["#add", "h1"] } });

    // Add optional short note to chip #1
    const chipNoteBtn = popover.querySelector<HTMLButtonElement>("[data-mini-app-dev-chip-note-toggle]")!;
    await act(async () => chipNoteBtn.click());
    const noteInput = popover.querySelector<HTMLInputElement>("[data-mini-app-dev-chip-note-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(noteInput, "Make wider");
      noteInput.dispatchEvent(new Event("input", { bubbles: true }));
      noteInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      noteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(popover.querySelector("[data-mini-app-dev-chip-note-input]")).toBeNull();

    // Remove chip #2 -> marks update to ["#add"]
    const removeButtons = popover.querySelectorAll<HTMLButtonElement>("[data-mini-app-dev-chip-remove]");
    await act(async () => removeButtons[1]!.click());
    expect(popover.querySelectorAll("[data-mini-app-dev-chip]")).toHaveLength(1);
    expect(postedToFrame.at(-1)).toEqual({ jsonrpc: "2.0", method: MARKS_METHOD, params: { selectors: ["#add"] } });

    // Drag-region toggle sends mausbot/probe-region to iframe when dragged
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-drag-toggle]")!.click());
    const dragSurface = hostEl.querySelector<HTMLElement>("[data-mini-app-dev-drag-surface]")!;
    dragSurface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    await act(async () => {
      dragSurface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      dragSurface.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 120, clientY: 90 }));
      dragSurface.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 120, clientY: 90 }));
    });
    expect(postedToFrame).toContainEqual({
      jsonrpc: "2.0",
      method: PROBE_REGION_METHOD,
      params: { left: 20, top: 20, width: 100, height: 70, viewportWidth: 800, viewportHeight: 600 },
    });

    // Switch target bot manually to MausBot + switch to dedicated thread mode
    const botSelect = popover.querySelector<HTMLSelectElement>("[data-mini-app-dev-bot-select]")!;
    expect(botSelect.value).toBe("bot-resp");
    await act(async () => {
      botSelect.value = "bot-maus";
      botSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(botSelect.value).toBe("bot-maus");

    await act(async () => popover.querySelector<HTMLButtonElement>('[data-mini-app-dev-thread-mode="dedicated"]')!.click());

    // Enter sends directly -> creates dedicated thread, posts miniAppContext, collapses popover, shows progress pill
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bots/bot-maus/tasks") {
        return {
          bot: makeBot("bot-maus", "MausBot", {
            tasks: [
              { threadId: "bot-maus-main", title: "Main", createdAt: 1 },
              { threadId: "t-dedicated", title: "Mini App: Budget Tracker", createdAt: 2 },
            ],
          }),
          task: { threadId: "t-dedicated", title: "Mini App: Budget Tracker", createdAt: 2 },
        };
      }
      if (path === "/api/bots/bot-maus/messages") {
        return {
          ok: true,
          threadId: "t-dedicated",
          message: { id: "m-1", role: "user", kind: "text", text: "Adjust button", at: 10 },
        };
      }
      return { messages: [] };
    });

    const textarea = popover.querySelector<HTMLTextAreaElement>("[data-mini-app-dev-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Adjust button");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(fixture.api).toHaveBeenCalledWith(
      "/api/bots/bot-maus/tasks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ title: "Mini App: Budget Tracker", select: false }),
      }),
    );
    const msgCall = fixture.api.mock.calls.find(([path]) => path === "/api/bots/bot-maus/messages");
    expect(msgCall).toBeDefined();
    const sentPayload = JSON.parse(msgCall![1].body as string);
    expect(sentPayload).toMatchObject({
      text: "Adjust button",
      threadId: "t-dedicated",
      miniAppContext: {
        appId: "app-budget",
        slug: "budget",
        title: "Budget Tracker",
        revision: 4,
        templateVersion: 2,
        responsibleBotId: "bot-resp",
        pointed: [{
          tag: "button",
          selector: "#add",
          text: "Add",
          rect: { left: 40, top: 60, width: 100, height: 32, viewportWidth: 800, viewportHeight: 600 },
          note: "Make wider",
        }],
      },
    });
    // Popover collapses after send
    expect(hostEl.querySelector("[data-mini-app-dev-popover]")).toBeNull();

    // Live version update surfaces progress/version pill with one-click restore
    const bumpedApp = { ...baseApp, revision: 5, templateVersion: 3 };
    const bumpedDoc = { ...baseDoc, app: bumpedApp };
    const bumpedState = { ...baseState, revision: 5, templateVersion: 3 };
    await act(async () => root.render(renderHost({ app: bumpedApp, doc: bumpedDoc, appState: bumpedState, canRestore: true })));
    const pill = hostEl.querySelector("[data-mini-app-dev-progress-pill]")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("v2 → v3");
    expect(pill.querySelector("[data-mini-app-dev-restore]")).not.toBeNull();

    // Clicking pill opens floating history sheet and jump-to-chat opens exact bot + thread
    await act(async () => pill.querySelector<HTMLButtonElement>("[data-mini-app-dev-pill-open]")!.click());
    const historySheet = hostEl.querySelector("[data-mini-app-dev-history]")!;
    expect(historySheet).not.toBeNull();
    await act(async () => historySheet.querySelector<HTMLButtonElement>("[data-mini-app-dev-jump-chat]")!.click());
    expect(openBotThread).toHaveBeenCalledWith(fixture.dispatch, expect.objectContaining({ id: "bot-maus" }), "t-dedicated", true);

    // point-ended from iframe clears selection mode cleanly
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: fakeIframeWin as unknown as MessageEventSource,
        data: { jsonrpc: "2.0", method: POINT_ENDED_METHOD, params: {} },
      }));
    });
    expect(hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-toggle]")!.getAttribute("aria-pressed")).toBe("false");
  });
});
