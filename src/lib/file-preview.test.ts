// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Action, type AppState, type Bot } from "@/state/store";
import { StoreRefContext, type StoreRef } from "@/state/store-ref-context";
import * as computerPanelFocus from "./computer-panel-focus";
import { readComputerPanelView } from "./computer-panel-view";
import {
  closePwaSplitPreview,
  currentPwaSplitPreview,
  filePreviewKind,
  isPwaSplitPreviewActive,
  openPwaSplitPreview,
  setPwaSplitPreviewActive,
  subscribePwaSplitPreview,
  useChangesPanelOpener,
  useFilePanelOpener,
  useFilePreviewScope,
  usePanelFileRequest,
  type MessageFilePreview,
  type PanelFilePreview,
} from "./file-preview";
import { setActivePwaAuth, type PwaAuthRecord } from "./pwa-transport";

const PWA_AUTH: PwaAuthRecord = {
  ownerKey: "https://relay.example.test::env::s-preview",
  relayUrl: "https://relay.example.test",
  token: "omb_sess_preview",
  deviceId: "d-preview",
  environmentId: "env",
  sessionId: "s-preview",
  serverName: "Mac",
  scopes: ["client"],
  pairedAt: 1,
};

const makeBot = (patch: Partial<Bot> = {}): Bot => ({
  id: "scout",
  threadId: "thread-1",
  name: "Scout",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  busy: false,
  modelSelection: { instanceId: "claude", model: "m" },
  messages: [],
  ...patch,
});

const makeMessageFile = (patch: Partial<MessageFilePreview> = {}): MessageFilePreview => ({
  path: "/workspace/report.md",
  name: "report.md",
  message: { threadId: "thread-1", messageId: "msg-1" },
  ...patch,
});

const makePanelFile = (patch: Partial<PanelFilePreview> = {}): PanelFilePreview => ({
  ...makeMessageFile(),
  botId: "scout",
  nonce: 1,
  at: Date.now(),
  returnFocus: null,
  ...patch,
});

let root: Root;
let host: HTMLDivElement;
let savedStorage: Map<string, string>;
let originalOgb: typeof window.ogb;

function render(node: ReactNode): void {
  flushSync(() => root.render(node));
}

function makeStoreRef(state: AppState): { ref: StoreRef; dispatched: Action[] } {
  const dispatched: Action[] = [];
  return {
    dispatched,
    ref: {
      state: () => state,
      dispatch: (action) => { dispatched.push(action); },
    },
  };
}

function clearPendingScope(): void {
  function ScopeCleaner() {
    useFilePreviewScope(undefined, undefined, false);
    return null;
  }
  render(createElement(ScopeCleaner));
}

beforeEach(() => {
  savedStorage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => savedStorage.get(key) ?? null,
    setItem: (key: string, value: string) => { savedStorage.set(key, value); },
    removeItem: (key: string) => { savedStorage.delete(key); },
  });
  originalOgb = window.ogb;
  window.ogb = undefined as unknown as typeof window.ogb;
  setActivePwaAuth(null);
  setPwaSplitPreviewActive(false);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  clearPendingScope();
});

afterEach(() => {
  clearPendingScope();
  setPwaSplitPreviewActive(false);
  setActivePwaAuth(null);
  window.ogb = originalOgb;
  flushSync(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("filePreviewKind", () => {
  it.each([
    ["notes.md", "markdown"],
    ["notes.markdown", "markdown"],
    ["README.MD", "markdown"],
    ["data.csv", "table"],
    ["data.tsv", "table"],
    ["METRICS.CSV", "table"],
  ] as const)("classifies %s as %s", (name, expected) => {
    expect(filePreviewKind(name)).toBe(expected);
  });

  it("falls back to path when name lacks a supported extension, while letting name win", () => {
    expect(filePreviewKind("Weekly report", "/workspace/report.md")).toBe("markdown");
    expect(filePreviewKind("Export", "/workspace/export.tsv")).toBe("table");
    expect(filePreviewKind("summary.md", "/workspace/summary.csv")).toBe("markdown");
  });

  it.each([
    ["notes.txt", "/workspace/notes.txt"],
    ["page.mdx", "/workspace/page.mdx"],
    ["config.json", "/workspace/config.json"],
    ["", ""],
  ] as const)("returns null for unsupported input (%s, %s)", (name, path) => {
    expect(filePreviewKind(name, path)).toBeNull();
  });
});

describe("PWA split preview state machine", () => {
  it("rejects opening when inactive, accepts when active, and notifies active subscribers", () => {
    const seen: Array<PanelFilePreview | null> = [];
    const listener = vi.fn((file: PanelFilePreview | null) => { seen.push(file); });
    const unsubscribe = subscribePwaSplitPreview(listener);

    const file = makePanelFile({ nonce: 7 });
    expect(isPwaSplitPreviewActive()).toBe(false);
    expect(openPwaSplitPreview(file)).toBe(false);
    expect(currentPwaSplitPreview()).toBeNull();
    expect(listener).not.toHaveBeenCalled();

    setPwaSplitPreviewActive(true);
    expect(isPwaSplitPreviewActive()).toBe(true);
    expect(listener).not.toHaveBeenCalled();

    expect(openPwaSplitPreview(file)).toBe(true);
    expect(currentPwaSplitPreview()).toBe(file);
    expect(seen).toEqual([file]);

    unsubscribe();
    const second = makePanelFile({ nonce: 8, name: "second.md", path: "/workspace/second.md" });
    expect(openPwaSplitPreview(second)).toBe(true);
    expect(currentPwaSplitPreview()).toBe(second);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("clears the active file on setPwaSplitPreviewActive(false) and notifies only when changed", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePwaSplitPreview(listener);

    setPwaSplitPreviewActive(false);
    expect(listener).not.toHaveBeenCalled();

    setPwaSplitPreviewActive(true);
    setPwaSplitPreviewActive(false);
    expect(listener).not.toHaveBeenCalled();

    setPwaSplitPreviewActive(true);
    openPwaSplitPreview(makePanelFile());
    listener.mockClear();

    setPwaSplitPreviewActive(false);
    expect(isPwaSplitPreviewActive()).toBe(false);
    expect(currentPwaSplitPreview()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(null);

    setPwaSplitPreviewActive(false);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("restores focus on closePwaSplitPreview only when returnFocus is still connected", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePwaSplitPreview(listener);

    closePwaSplitPreview();
    expect(listener).not.toHaveBeenCalled();

    const connectedBtn = document.createElement("button");
    const otherBtn = document.createElement("button");
    document.body.append(connectedBtn, otherBtn);
    otherBtn.focus();

    setPwaSplitPreviewActive(true);
    openPwaSplitPreview(makePanelFile({ returnFocus: connectedBtn }));
    listener.mockClear();

    closePwaSplitPreview();
    expect(currentPwaSplitPreview()).toBeNull();
    expect(listener).toHaveBeenCalledWith(null);
    expect(document.activeElement).toBe(connectedBtn);

    const disconnectedBtn = document.createElement("button");
    const focusSpy = vi.spyOn(disconnectedBtn, "focus");
    otherBtn.focus();
    openPwaSplitPreview(makePanelFile({ returnFocus: disconnectedBtn }));

    closePwaSplitPreview();
    expect(currentPwaSplitPreview()).toBeNull();
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(otherBtn);

    connectedBtn.remove();
    otherBtn.remove();
    unsubscribe();
  });
});

describe("usePanelFileRequest and useFilePreviewScope", () => {
  it("delivers immediately to a mounted taker with matching botId and threadId", () => {
    const bot = makeBot();
    const { ref } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    const taken = vi.fn();
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function Harness() {
      opener = useFilePanelOpener();
      usePanelFileRequest(bot.id, bot.threadId, taken);
      return null;
    }

    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Harness)));

    const trigger = document.createElement("button");
    expect(opener(makeMessageFile(), trigger)).toBe(true);
    expect(taken).toHaveBeenCalledTimes(1);
    expect(taken.mock.calls[0]![0]).toMatchObject({
      botId: bot.id,
      name: "report.md",
      path: "/workspace/report.md",
      returnFocus: trigger,
    });
  });

  it("delivers a deferred request on mount within the 10s TTL and consumes it once", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T00:00:00.000Z"));

    const bot = makeBot();
    const { ref } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function OpenerOnly() {
      opener = useFilePanelOpener();
      return null;
    }

    function WithTaker({ onOpen }: { onOpen: (file: PanelFilePreview) => void }) {
      opener = useFilePanelOpener();
      usePanelFileRequest(bot.id, bot.threadId, onOpen);
      return null;
    }

    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(OpenerOnly)));
    const trigger = document.createElement("button");
    expect(opener(makeMessageFile(), trigger)).toBe(true);

    vi.advanceTimersByTime(10_000);
    const taken = vi.fn();
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(WithTaker, { onOpen: taken })));
    expect(taken).toHaveBeenCalledTimes(1);

    const secondTaken = vi.fn();
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(OpenerOnly)));
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(WithTaker, { onOpen: secondTaken })));
    expect(secondTaken).not.toHaveBeenCalled();
  });

  it("drops a deferred request once its age exceeds 10,000ms", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T00:00:00.000Z"));

    const bot = makeBot();
    const { ref } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function OpenerOnly() {
      opener = useFilePanelOpener();
      return null;
    }

    function WithTaker({ onOpen }: { onOpen: (file: PanelFilePreview) => void }) {
      usePanelFileRequest(bot.id, bot.threadId, onOpen);
      return null;
    }

    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(OpenerOnly)));
    expect(opener(makeMessageFile(), document.createElement("button"))).toBe(true);

    vi.advanceTimersByTime(10_001);
    const taken = vi.fn();
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(WithTaker, { onOpen: taken })));
    expect(taken).not.toHaveBeenCalled();
  });

  it.each([
    ["open becomes false", "scout", "thread-1", false, false],
    ["botId changes", "other", "thread-1", true, true],
    ["threadId changes", "scout", "thread-2", true, true],
  ] as const)("clears pending and scoped split preview when %s", (_label, nextBotId, nextThreadId, nextOpen, clearsSplit) => {
    const bot = makeBot();
    const { ref } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function ScopeHarness({ botId, threadId, open, mountTaker }: { botId: string; threadId: string; open: boolean; mountTaker: boolean }) {
      opener = useFilePanelOpener();
      useFilePreviewScope(botId, threadId, open);
      return mountTaker ? createElement(TakerChild, { botId: bot.id, threadId: bot.threadId }) : null;
    }

    const taken = vi.fn();
    function TakerChild({ botId, threadId }: { botId: string; threadId: string }) {
      usePanelFileRequest(botId, threadId, taken);
      return null;
    }

    render(createElement(
      StoreRefContext.Provider,
      { value: ref },
      createElement(ScopeHarness, { botId: bot.id, threadId: bot.threadId, open: true, mountTaker: false }),
    ));

    setPwaSplitPreviewActive(true);
    const splitFile = makePanelFile({ botId: bot.id, message: { threadId: bot.threadId, messageId: "msg-split" } });
    openPwaSplitPreview(splitFile);
    const splitListener = vi.fn();
    const unsubscribe = subscribePwaSplitPreview(splitListener);

    expect(opener(makeMessageFile(), document.createElement("button"))).toBe(true);

    render(createElement(
      StoreRefContext.Provider,
      { value: ref },
      createElement(ScopeHarness, { botId: nextBotId, threadId: nextThreadId, open: nextOpen, mountTaker: false }),
    ));

    if (clearsSplit) {
      expect(currentPwaSplitPreview()).toBeNull();
      expect(splitListener).toHaveBeenCalledWith(null);
    } else {
      expect(currentPwaSplitPreview()).toBe(splitFile);
      expect(splitListener).not.toHaveBeenCalled();
    }

    render(createElement(
      StoreRefContext.Provider,
      { value: ref },
      createElement(ScopeHarness, { botId: bot.id, threadId: bot.threadId, open: true, mountTaker: true }),
    ));
    expect(taken).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("useFilePanelOpener and useChangesPanelOpener", () => {
  it("rejects missing store, non-selected bot, mismatched threadId, and unsupported extensions", () => {
    const botA = makeBot({ id: "alpha", threadId: "thread-a" });
    const botB = makeBot({ id: "beta", threadId: "thread-b" });
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function Capture() {
      opener = useFilePanelOpener();
      return null;
    }

    render(createElement(Capture));
    expect(opener(makeMessageFile({ message: { threadId: botA.threadId, messageId: "m1" } }), document.createElement("button"))).toBe(false);

    const { ref, dispatched } = makeStoreRef({ ...initialState, bots: [botA, botB], selectedId: botA.id });
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Capture)));

    expect(opener(makeMessageFile({ message: { threadId: botB.threadId, messageId: "m1" } }), document.createElement("button"))).toBe(false);
    expect(opener(makeMessageFile({ message: { threadId: "unknown-thread", messageId: "m1" } }), document.createElement("button"))).toBe(false);
    expect(opener(makeMessageFile({
      name: "app.ts",
      path: "/workspace/app.ts",
      message: { threadId: botA.threadId, messageId: "m1" },
    }), document.createElement("button"))).toBe(false);
    expect(dispatched).toEqual([]);
  });

  it("allows unsupported extensions when kind is changes via useChangesPanelOpener", () => {
    const bot = makeBot();
    const { ref, dispatched } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    const taken = vi.fn();
    let openChanges!: ReturnType<typeof useChangesPanelOpener>;

    function Harness() {
      openChanges = useChangesPanelOpener();
      usePanelFileRequest(bot.id, bot.threadId, taken);
      return null;
    }

    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Harness)));

    const trigger = document.createElement("button");
    const original = { path: "/workspace/app.ts", name: "app.ts", messageId: "msg-0" };
    const opened = openChanges({
      path: "/workspace/app.ts",
      name: "app.ts",
      message: { threadId: bot.threadId, messageId: "msg-1" },
      original,
    }, trigger);

    expect(opened).toBe(true);
    expect(taken).toHaveBeenCalledTimes(1);
    expect(taken.mock.calls[0]![0]).toMatchObject({
      kind: "changes",
      botId: bot.id,
      name: "app.ts",
      path: "/workspace/app.ts",
      original,
      returnFocus: trigger,
    });
    expect(dispatched).toEqual([{ type: "toggleComputer", open: true }]);
  });

  it("routes Remote PWA mode to split preview when active and rejects when inactive without touching desktop panel", () => {
    const bot = makeBot();
    const { ref, dispatched } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    const rememberSpy = vi.spyOn(computerPanelFocus, "rememberComputerPanelOpen");
    const taken = vi.fn();
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function Harness() {
      opener = useFilePanelOpener();
      usePanelFileRequest(bot.id, bot.threadId, taken);
      return null;
    }

    setActivePwaAuth(PWA_AUTH);
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Harness)));

    const trigger = document.createElement("button");
    expect(opener(makeMessageFile(), trigger)).toBe(false);
    expect(currentPwaSplitPreview()).toBeNull();
    expect(taken).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
    expect(rememberSpy).not.toHaveBeenCalled();

    setPwaSplitPreviewActive(true);
    expect(opener(makeMessageFile(), trigger)).toBe(true);
    expect(currentPwaSplitPreview()).toMatchObject({
      botId: bot.id,
      name: "report.md",
      path: "/workspace/report.md",
      returnFocus: trigger,
    });
    expect(taken).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
    expect(rememberSpy).not.toHaveBeenCalled();
  });

  it("blocks opening when window.ogb.remoteClient.active is true", () => {
    const bot = makeBot();
    const { ref, dispatched } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function Capture() {
      opener = useFilePanelOpener();
      return null;
    }

    window.ogb = { remoteClient: { active: true } } as unknown as typeof window.ogb;
    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Capture)));

    expect(opener(makeMessageFile(), document.createElement("button"))).toBe(false);
    expect(dispatched).toEqual([]);
    expect(savedStorage.size).toBe(0);
  });

  it("increments nonce monotonically, writes files view, dispatches toggleComputer, and calls rememberComputerPanelOpen only outside [data-computer-panel]", () => {
    const bot = makeBot();
    const { ref, dispatched } = makeStoreRef({ ...initialState, bots: [bot], selectedId: bot.id });
    const rememberSpy = vi.spyOn(computerPanelFocus, "rememberComputerPanelOpen");
    const delivered: PanelFilePreview[] = [];
    let opener!: ReturnType<typeof useFilePanelOpener>;

    function Harness() {
      opener = useFilePanelOpener();
      usePanelFileRequest(bot.id, bot.threadId, (file) => { delivered.push(file); });
      return null;
    }

    render(createElement(StoreRefContext.Provider, { value: ref }, createElement(Harness)));

    const chatTrigger = document.createElement("button");
    document.body.append(chatTrigger);

    const panel = document.createElement("aside");
    panel.dataset.computerPanel = "true";
    const panelTrigger = document.createElement("button");
    panel.append(panelTrigger);
    document.body.append(panel);

    try {
      expect(opener(makeMessageFile({ name: "one.md", path: "/workspace/one.md" }), chatTrigger)).toBe(true);
      expect(rememberSpy).toHaveBeenCalledTimes(1);
      expect(rememberSpy).toHaveBeenCalledWith({ botId: bot.id, opener: chatTrigger, tabs: false });
      expect(readComputerPanelView(bot.id)).toBe("files");
      expect(dispatched).toEqual([{ type: "toggleComputer", open: true }]);

      rememberSpy.mockClear();
      expect(opener(makeMessageFile({ name: "two.csv", path: "/workspace/two.csv" }), panelTrigger)).toBe(true);
      expect(rememberSpy).not.toHaveBeenCalled();
      expect(readComputerPanelView(bot.id)).toBe("files");
      expect(dispatched).toEqual([
        { type: "toggleComputer", open: true },
        { type: "toggleComputer", open: true },
      ]);

      expect(delivered).toHaveLength(2);
      expect(delivered[1]!.nonce).toBeGreaterThan(delivered[0]!.nonce);
    } finally {
      chatTrigger.remove();
      panel.remove();
    }
  });
});
