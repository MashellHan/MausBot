// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_ROUTES } from "../../shared/data-surface";
import type { ServerFrame } from "../../shared/wire";
import { createAppStore } from "./app-store";
import {
  createStoreDispatch,
  dataSheetFromResponse,
  dataTablesFromResponse,
  SWITCH_MESSAGE_COUNT,
  type PendingTaskWrite,
} from "./store-dispatch";
import { initialState, reducer, type Action, type AppState, type Bot } from "./store";

const sampleBot: Bot = {
  id: "bot-dispatch-1",
  threadId: "thread-dispatch-1",
  name: "DispatchBot",
  title: "",
  description: "",
  notifications: false,
  color: "green",
  unread: true,
  modelSelection: { instanceId: "inst-1", model: "m-1" },
  messages: [],
  activeLeafId: null,
  tasks: [{ threadId: "thread-dispatch-1", title: "Main", createdAt: 1 }],
};

const json = (value: unknown) => new Response(JSON.stringify(value));

function makeHarness(seed: Partial<AppState> = {}) {
  const store = createAppStore<AppState, Action, ServerFrame>(reducer, {
    ...initialState,
    bots: [sampleBot],
    selectedId: sampleBot.id,
    ...seed,
  });
  const stateRef = { current: store.getState() };
  const selectionRevision = { current: 0 };
  const taskWrites = new Map<string, PendingTaskWrite>();
  const enqueue = vi.fn();
  const flush = vi.fn(async () => null);
  const cancel = vi.fn();
  const overlayFor = vi.fn(() => ({}));
  const dispatch = createStoreDispatch({
    store,
    rawDispatch: (action) => {
      store.dispatch(action);
      queueMicrotask(() => {
        stateRef.current = store.getState();
      });
    },
    stateRef,
    selectionRevision,
    showThreadsRef: { current: true },
    taskWrites,
    withTaskWrites: (bot) => bot,
    botPatchQueue: { enqueue, flush, cancel, overlayFor },
  });
  return { store, stateRef, selectionRevision, enqueue, flush, cancel, dispatch };
}

describe("store-dispatch response helpers", () => {
  it("extracts valid tables and falls back cleanly on malformed responses", () => {
    expect(dataTablesFromResponse({ tables: [{ name: "leads" }, { bad: true }, null] })).toEqual([{ name: "leads" }]);
    expect(dataTablesFromResponse(null)).toEqual([]);
  });

  it("normalizes data sheet responses from wrapped and direct payloads", () => {
    const wrapped = dataSheetFromResponse({ sheet: { version: 1, botId: "", cards: [], sources: undefined, updatedAt: "2026-01-01T00:00:00.000Z" } }, "bot-x");
    expect(wrapped.botId).toBe("bot-x");
    expect(wrapped.sources).toEqual([]);

    const fallback = dataSheetFromResponse("invalid", "bot-y");
    expect(fallback).toEqual({
      version: 1,
      botId: "bot-y",
      cards: [],
      sources: [],
      updatedAt: new Date(0).toISOString(),
    });
  });

  it("exports SWITCH_MESSAGE_COUNT = 80", () => {
    expect(SWITCH_MESSAGE_COUNT).toBe(80);
  });
});

describe("createStoreDispatch", () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });
      if (url === `/api/bots/${sampleBot.id}/read`) return json({ ok: true });
      if (url === `/api/bots/${sampleBot.id}/messages`) {
        return json({
          threadId: sampleBot.threadId,
          message: { id: "msg-server-1", parentId: null, role: "user", kind: "text", text: "Hello", sendId: "send-fixed", at: 50 },
        });
      }
      if (url === `/api/bots/${sampleBot.id}/queue/q-1`) return json({ ok: true });
      if (url === DATA_ROUTES.sheet(sampleBot.id)) {
        return json({
          sheet: { version: 1, botId: sampleBot.id, cards: [], sources: [], updatedAt: "2026-01-01T00:00:00.000Z" },
          tables: [{ name: "orders" }],
        });
      }
      return json({});
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("bumps selectionRevision and marks unread bot read on select", async () => {
    const harness = makeHarness();
    harness.dispatch({ type: "select", id: sampleBot.id });

    expect(harness.selectionRevision.current).toBe(1);
    expect(harness.store.getState().bots[0]?.unread).toBe(false);
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        url: `/api/bots/${sampleBot.id}/read`,
        method: "POST",
        body: JSON.stringify({ threadId: sampleBot.threadId }),
      });
    });
  });

  it("flushes bot settings, posts message, and reconciles optimistic send", async () => {
    const harness = makeHarness();
    harness.dispatch({ type: "send", botId: sampleBot.id, text: "Hello", sendId: "send-fixed" });

    expect(harness.store.getState().bots[0]?.messages).toHaveLength(1);
    await vi.waitFor(() => {
      expect(harness.store.getState().bots[0]?.messages[0]?.id).toBe("msg-server-1");
    });
    expect(harness.flush).toHaveBeenCalledWith(sampleBot.id);
  });

  it("enqueues bot profile updates through botPatchQueue", () => {
    const harness = makeHarness();
    harness.dispatch({ type: "updateBot", botId: sampleBot.id, patch: { name: "Renamed" } });

    expect(harness.store.getState().bots[0]?.name).toBe("Renamed");
    expect(harness.enqueue).toHaveBeenCalledWith(sampleBot.id, { name: "Renamed" }, sampleBot);
  });

  it("defers cancelQueued reducer update until DELETE succeeds and loads data sheets", async () => {
    const onCancelled = vi.fn();
    const harness = makeHarness({
      pendingQueued: { [sampleBot.threadId]: [{ queueId: "q-1", text: "Queued" }] },
    });

    harness.dispatch({ type: "cancelQueued", botId: sampleBot.id, queueId: "q-1", onCancelled });
    // Not removed synchronously before server DELETE confirms
    expect(harness.store.getState().pendingQueued[sampleBot.threadId]).toHaveLength(1);

    await vi.waitFor(() => {
      expect(harness.store.getState().pendingQueued[sampleBot.threadId]).toBeUndefined();
      expect(onCancelled).toHaveBeenCalledTimes(1);
    });

    harness.dispatch({ type: "loadDataSheet", botId: sampleBot.id });
    await vi.waitFor(() => {
      expect(harness.store.getState().dataTables[sampleBot.id]).toEqual([{ name: "orders" }]);
    });
  });
});
