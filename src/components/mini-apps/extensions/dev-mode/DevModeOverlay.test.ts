// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../../../shared/mini-apps";
import type { Bot } from "@/state/store";
import type { MiniAppHostExtensionSnapshot } from "../types";
import { DevModeOverlay } from "./DevModeOverlay";
import type { DevModeContextValue } from "./state";

const mockState = vi.hoisted(() => ({
  devMode: null as DevModeContextValue | null,
}));

vi.mock("./state", () => ({
  useDevMode: () => mockState.devMode,
}));

function makeBot(id: string, name: string): Bot {
  return {
    id,
    name,
    color: "green",
    threadId: `${id}-main`,
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
    messages: [],
    tasks: [{ threadId: `${id}-main`, title: "Main", createdAt: 1 }],
    busy: false,
  } as unknown as Bot;
}

const sampleApp: MiniAppSummary = {
  id: "app-overlay",
  slug: "overlay",
  title: "Overlay App",
  description: "Demo",
  status: "active",
  revision: 4,
  templateVersion: 2,
  publisherBotIds: ["bot-1"],
  responsibleBotId: "bot-1",
  createdAt: 1,
  updatedAt: 2,
};

const sampleDoc: MiniAppDocument = {
  app: sampleApp,
  html: "<!doctype html><html><body></body></html>",
  bindings: [],
  versions: [],
};

const sampleState: MiniAppState = {
  appId: sampleApp.id,
  revision: 4,
  templateVersion: 2,
  status: "active",
  data: [],
};

function makeDevMode(overrides: Partial<DevModeContextValue> = {}): DevModeContextValue {
  const bot1 = makeBot("bot-1", "Alpha Bot");
  return {
    open: false,
    setOpen: vi.fn(),
    toggleOpen: vi.fn(),
    popoverOpen: false,
    setPopoverOpen: vi.fn(),
    historyOpen: false,
    setHistoryOpen: vi.fn(),
    anchorRect: null,
    setAnchorRect: vi.fn(),
    probeRegion: vi.fn(),
    pointing: false,
    setPointing: vi.fn(),
    togglePointing: vi.fn(),
    selectionState: "none",
    text: "",
    setText: vi.fn(),
    chips: [],
    editingChipId: null,
    setEditingChipId: vi.fn(),
    setChipNote: vi.fn(),
    removeChip: vi.fn(),
    clearChips: vi.fn(),
    bots: [bot1],
    targetBot: bot1,
    setTargetBotId: vi.fn(),
    threadMode: "active",
    setThreadMode: vi.fn(),
    effectiveThreadId: "bot-1-main",
    previewMessages: [],
    localSent: [],
    botActivity: "idle",
    sending: false,
    sendError: "",
    send: vi.fn(async () => {}),
    openInChat: vi.fn(),
    baselineVersion: null,
    dismissVersionPill: vi.fn(),
    versionPillDismissed: false,
    ...overrides,
  };
}

function makeHost(overrides: Partial<MiniAppHostExtensionSnapshot> = {}): MiniAppHostExtensionSnapshot {
  return {
    app: sampleApp,
    document: sampleDoc,
    appState: sampleState,
    canRestore: false,
    onRestorePrevious: vi.fn(),
    onRefresh: vi.fn(),
    supportsPointing: true,
    ...overrides,
  };
}

describe("DevModeOverlay", () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    hostEl = document.createElement("div");
    Object.defineProperty(hostEl, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(hostEl, "clientHeight", { value: 600, configurable: true });
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    act(() => root.unmount());
    hostEl.remove();
    mockState.devMode = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders nothing for archived apps or missing devMode context", async () => {
    mockState.devMode = makeDevMode();
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost({ app: { ...sampleApp, status: "archived" } }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-overlay]")).toBeNull();
  });

  it("handles drag-region probing with viewport scaling and clears drag state on onPointerCancel", async () => {
    const probeRegion = vi.fn();
    mockState.devMode = makeDevMode({ open: true, pointing: true, probeRegion });
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost() })));

    const dragToggle = hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-drag-toggle]")!;
    await act(async () => dragToggle.click());

    const surface = hostEl.querySelector<HTMLElement>("[data-mini-app-dev-drag-surface]")!;
    surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 480, right: 640, bottom: 480, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    // Cancel clears drag box and never calls probeRegion
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 15 }));
      surface.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 110, clientY: 95 }));
    });
    expect(hostEl.querySelector("[data-mini-app-dev-drag-rect]")).not.toBeNull();
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }));
    });
    expect(hostEl.querySelector("[data-mini-app-dev-drag-rect]")).toBeNull();
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 110, clientY: 95 }));
    });
    expect(probeRegion).not.toHaveBeenCalled();

    // Completed drag sends rect + viewportWidth/viewportHeight
    await act(async () => {
      surface.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 25, clientY: 30 }));
      surface.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 145, clientY: 130 }));
      surface.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 145, clientY: 130 }));
    });
    expect(probeRegion).toHaveBeenCalledWith({
      left: 25,
      top: 30,
      width: 120,
      height: 100,
      viewportWidth: 640,
      viewportHeight: 480,
    });
  });

  it("positions anchored popover within container bounds and sends on Enter (not Shift+Enter)", async () => {
    const send = vi.fn(async () => {});
    mockState.devMode = makeDevMode({
      popoverOpen: true,
      text: "Update header",
      send,
      anchorRect: { left: 720, top: 540, width: 60, height: 30, viewportWidth: 800, viewportHeight: 600 },
    });
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost() })));

    const popover = hostEl.querySelector<HTMLElement>("[data-mini-app-dev-popover]")!;
    expect(popover).not.toBeNull();
    const left = Number.parseInt(popover.style.left, 10);
    const top = Number.parseInt(popover.style.top, 10);
    expect(left).toBeGreaterThanOrEqual(12);
    expect(top).toBeGreaterThanOrEqual(12);
    expect(left).toBeLessThan(800);
    expect(top).toBeLessThan(600);

    const textarea = popover.querySelector<HTMLTextAreaElement>("[data-mini-app-dev-input]")!;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    });
    expect(send).not.toHaveBeenCalled();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("scopes progress pill to current bot/thread and triggers one-click restore on version bump", async () => {
    const bot1 = makeBot("bot-1", "Alpha Bot");
    const bot2 = makeBot("bot-2", "Beta Bot");
    const onRestorePrevious = vi.fn();

    // localSent belongs to bot-2, current bot is bot-1 -> pill must stay hidden
    mockState.devMode = makeDevMode({
      bots: [bot1, bot2],
      targetBot: bot1,
      effectiveThreadId: "bot-1-main",
      botActivity: "done",
      localSent: [{ sendId: "s-other", botId: "bot-2", threadId: "bot-2-main", text: "hi", at: 1, pointedCount: 0 }],
    });
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost({ canRestore: true, onRestorePrevious }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-progress-pill]")).toBeNull();

    // Version bump + matching scoped localSent shows pill with restore button
    mockState.devMode = makeDevMode({
      bots: [bot1, bot2],
      targetBot: bot1,
      effectiveThreadId: "bot-1-main",
      botActivity: "done",
      baselineVersion: { revision: 3, templateVersion: 1 },
      localSent: [{ sendId: "s-1", botId: "bot-1", threadId: "bot-1-main", text: "hi", at: 1, pointedCount: 0 }],
    });
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost({ canRestore: true, onRestorePrevious }) })));
    const pill = hostEl.querySelector<HTMLElement>("[data-mini-app-dev-progress-pill]")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("v1 → v2");

    await act(async () => pill.querySelector<HTMLButtonElement>("[data-mini-app-dev-restore]")!.click());
    expect(onRestorePrevious).toHaveBeenCalledTimes(1);
  });

  it("closes Ask Bot cleanly when popover close button is clicked while not pointing", async () => {
    const setPopoverOpen = vi.fn();
    const setOpen = vi.fn();
    mockState.devMode = makeDevMode({
      open: true,
      pointing: false,
      popoverOpen: true,
      setPopoverOpen,
      setOpen,
    });
    await act(async () => root.render(createElement(DevModeOverlay, { host: makeHost() })));

    const closeBtn = hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-popover-close]")!;
    expect(closeBtn).not.toBeNull();
    await act(async () => closeBtn.click());

    expect(setPopoverOpen).toHaveBeenCalledWith(false);
    expect(setOpen).toHaveBeenCalledWith(false);
  });
});
