// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../../../shared/mini-apps";
import type { Bot, Message } from "@/state/store";
import type { MiniAppHostExtensionSnapshot } from "../types";
import { DevModeDrawer } from "./DevModeDrawer";
import type { DevModeContextValue, DevModePointedChip } from "./state";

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
  id: "app-drawer",
  slug: "drawer-app",
  title: "Drawer App",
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

function makeChip(overrides: Partial<DevModePointedChip> = {}): DevModePointedChip {
  return {
    id: "chip-1",
    appId: sampleApp.id,
    rev: 4,
    tag: "button",
    role: "button",
    text: "Submit Order",
    selector: "#submit-btn",
    html: "<button id=\"submit-btn\">Submit Order</button>",
    ...overrides,
  };
}

function makeDevMode(overrides: Partial<DevModeContextValue> = {}): DevModeContextValue {
  const bot1 = makeBot("bot-1", "Alpha Bot");
  return {
    open: true,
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

describe("DevModeDrawer", () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    hostEl = document.createElement("div");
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

  it("returns null when devMode is missing, closed, or host app is inactive/missing", async () => {
    mockState.devMode = null;
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();

    mockState.devMode = makeDevMode({ open: false });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();

    mockState.devMode = makeDevMode({ open: true });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ app: { ...sampleApp, status: "archived" } }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();

    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ app: null }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-drawer]")).toBeNull();
  });

  it("renders version diff badge when templateVersion or revision advances past baselineVersion", async () => {
    // No baseline -> static version badge
    mockState.devMode = makeDevMode({ baselineVersion: null });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector("[data-mini-app-dev-version]")?.textContent).toContain("v2");
    expect(hostEl.querySelector("[data-mini-app-dev-version-updated]")).toBeNull();

    // Template version bumped 1 -> 2
    mockState.devMode = makeDevMode({ baselineVersion: { revision: 4, templateVersion: 1 } });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector("[data-mini-app-dev-version-updated]")?.textContent).toContain("v1 → v2");

    // Revision bumped 3 -> 4 while templateVersion stayed 2
    mockState.devMode = makeDevMode({ baselineVersion: { revision: 3, templateVersion: 2 } });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector("[data-mini-app-dev-version-updated]")?.textContent).toContain("v3 → v4");
  });

  it("triggers header refresh, conditional restore, and close callbacks", async () => {
    const setOpen = vi.fn();
    const onRefresh = vi.fn();
    const onRestorePrevious = vi.fn();
    mockState.devMode = makeDevMode({ setOpen });

    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ canRestore: false, onRefresh, onRestorePrevious }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-restore]")).toBeNull();

    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ canRestore: true, onRefresh, onRestorePrevious }) })));
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-refresh]")!.click());
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-restore]")!.click());
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-close]")!.click());

    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRestorePrevious).toHaveBeenCalledTimes(1);
    expect(setOpen).toHaveBeenCalledWith(false);
  });

  it("handles pointing toggle, selectionState hints, and bot/thread controls", async () => {
    const togglePointing = vi.fn();
    const setThreadMode = vi.fn();
    const openInChat = vi.fn();

    mockState.devMode = makeDevMode({ pointing: false, togglePointing, setThreadMode, openInChat });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ supportsPointing: false }) })));
    expect(hostEl.querySelector("[data-mini-app-dev-point]")).toBeNull();

    mockState.devMode = makeDevMode({ pointing: true, selectionState: "too-long", togglePointing, setThreadMode, openInChat });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost({ supportsPointing: true }) })));

    const pointBtn = hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-point]")!;
    expect(pointBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => pointBtn.click());
    expect(togglePointing).toHaveBeenCalledTimes(1);

    const hint = hostEl.querySelector("[data-mini-app-dev-point-hint]")!;
    expect(hint.textContent).toMatch(/shorter|too long/i);

    await act(async () => hostEl.querySelector<HTMLButtonElement>('[data-mini-app-dev-thread-mode="dedicated"]')!.click());
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-jump-chat]")!.click());
    expect(setThreadMode).toHaveBeenCalledWith("dedicated");
    expect(openInChat).toHaveBeenCalledTimes(1);
  });

  it("manages pointed chips, inline note editing, and Enter/Escape dismissal", async () => {
    const setEditingChipId = vi.fn();
    const setChipNote = vi.fn();
    const removeChip = vi.fn();
    const clearChips = vi.fn();
    const chip = makeChip();

    mockState.devMode = makeDevMode({
      chips: [chip],
      editingChipId: chip.id,
      setEditingChipId,
      setChipNote,
      removeChip,
      clearChips,
    });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));

    const noteInput = hostEl.querySelector<HTMLInputElement>("[data-mini-app-dev-chip-note-input]")!;
    expect(noteInput).not.toBeNull();
    await act(async () => {
      noteInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(setEditingChipId).toHaveBeenCalledWith(null);

    await act(async () => hostEl.querySelector<HTMLButtonElement>(`[data-mini-app-dev-chip-note-toggle="${chip.id}"]`)!.click());
    expect(setEditingChipId).toHaveBeenCalledWith(null);

    await act(async () => hostEl.querySelector<HTMLButtonElement>(`[data-mini-app-dev-chip-remove="${chip.id}"]`)!.click());
    await act(async () => hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-clear-chips]")!.click());
    expect(removeChip).toHaveBeenCalledWith(chip.id);
    expect(clearChips).toHaveBeenCalledTimes(1);
  });

  it("scopes pendingLocal messages, deduplicates seen sendIds, and renders botActivity status", async () => {
    const bot1 = makeBot("bot-1", "Alpha Bot");
    const previewMessages = [
      { id: "m-1", kind: "text", role: "user", text: "Synced msg", sendId: "s-seen", at: 1 },
      { id: "m-2", kind: "activity", role: "bot", text: "", tool: { name: "patch_app", summary: "Patched layout" }, at: 2 },
    ] as unknown as Message[];

    mockState.devMode = makeDevMode({
      targetBot: bot1,
      effectiveThreadId: "bot-1-main",
      previewMessages,
      botActivity: "working",
      localSent: [
        { sendId: "s-seen", botId: "bot-1", threadId: "bot-1-main", text: "Synced msg", at: 1, pointedCount: 0 },
        { sendId: "s-other-bot", botId: "bot-2", threadId: "bot-2-main", text: "Other bot", at: 2, pointedCount: 0 },
        { sendId: "s-pending", botId: "bot-1", threadId: "bot-1-main", text: "Pending local", at: 3, pointedCount: 1 },
      ],
    });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));

    const preview = hostEl.querySelector("[data-mini-app-dev-preview]")!;
    expect(preview.textContent).toContain("Patched layout");
    expect(preview.textContent).toContain("Pending local");
    expect(preview.textContent).not.toContain("Other bot");
    expect(preview.querySelectorAll('[data-mini-app-dev-msg="user"]').length).toBe(2);
    expect(hostEl.querySelector('[data-mini-app-dev-status="working"]')).not.toBeNull();
  });

  it("enforces disabled/error states and sends on Cmd/Ctrl+Enter unless composing", async () => {
    const send = vi.fn(async () => {});

    // No targetBot -> input and send disabled
    mockState.devMode = makeDevMode({ targetBot: null, text: "hello", send });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector<HTMLTextAreaElement>("[data-mini-app-dev-input]")!.disabled).toBe(true);
    expect(hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-send]")!.disabled).toBe(true);

    // Whitespace text -> send disabled, error alert shown
    mockState.devMode = makeDevMode({ text: "   ", sendError: "Network timeout", send });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-send]")!.disabled).toBe(true);
    expect(hostEl.querySelector("[data-mini-app-dev-error]")?.textContent).toBe("Network timeout");

    // Sending state -> disabled
    mockState.devMode = makeDevMode({ text: "Fix spacing", sending: true, send });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));
    expect(hostEl.querySelector<HTMLTextAreaElement>("[data-mini-app-dev-input]")!.disabled).toBe(true);
    expect(hostEl.querySelector<HTMLButtonElement>("[data-mini-app-dev-send]")!.disabled).toBe(true);

    // Ready state -> plain Enter and composing Cmd+Enter ignored; Cmd+Enter and Ctrl+Enter send
    mockState.devMode = makeDevMode({ text: "Fix spacing", sending: false, send });
    await act(async () => root.render(createElement(DevModeDrawer, { host: makeHost() })));

    const textarea = hostEl.querySelector<HTMLTextAreaElement>("[data-mini-app-dev-input]")!;
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const composing = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true });
      Object.defineProperty(composing, "isComposing", { value: true });
      textarea.dispatchEvent(composing);
    });
    expect(send).not.toHaveBeenCalled();

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
