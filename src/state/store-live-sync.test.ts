// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import { createAppStore } from "./app-store";
import { startStoreLiveSync } from "./store-live-sync";
import { initialState, reducer, runtimeFrameAction, type Action, type AppState, type Bot } from "./store";

class MockEventSource {
  static current: MockEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;
  constructor() {
    MockEventSource.current = this;
  }
  close() {
    this.closed = true;
  }
  send(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const sampleBot: Bot = {
  id: "bot-sync-1",
  threadId: "thread-sync-1",
  name: "SyncBot",
  title: "",
  description: "",
  notifications: false,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "fake", model: "fake" },
  messages: [],
  activeLeafId: null,
};

const json = (value: unknown) => new Response(JSON.stringify(value));

function makeHarness() {
  const store = createAppStore<AppState, Action, ServerFrame>(
    reducer,
    initialState,
    (flush) => {
      const id = setTimeout(flush, 0);
      return () => clearTimeout(id);
    },
  );
  const stateRef = { current: store.getState() };
  const unsubscribe = store.subscribe(() => {
    stateRef.current = store.getState();
  });
  const dispatchCalls: Action[] = [];
  const cancelCalls: string[] = [];
  const overlayByBot = new Map<string, Partial<Bot>>();
  const stop = startStoreLiveSync({
    store,
    rawDispatch: (action) => {
      store.dispatch(action);
      stateRef.current = store.getState();
    },
    dispatch: (action) => {
      dispatchCalls.push(action);
      store.dispatch(action);
      stateRef.current = store.getState();
    },
    stateRef,
    selectionRevision: { current: 0 },
    showThreadsRef: { current: true },
    botPatchQueue: {
      cancel: (botId) => cancelCalls.push(botId),
      overlayFor: (botId) => overlayByBot.get(botId) ?? {},
    },
    withTaskWrites: (bot) => bot,
    runtimeFrameAction,
  });
  return {
    store,
    stateRef,
    dispatchCalls,
    cancelCalls,
    overlayByBot,
    cleanup: () => {
      stop();
      unsubscribe();
    },
  };
}

describe("startStoreLiveSync", () => {
  const requests: string[] = [];
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    requests.length = 0;
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        storage.delete(key);
      },
      clear: () => {
        storage.clear();
      },
    });
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = String(input);
      requests.push(path);
      if (path.startsWith("/api/bots?")) return json({ bots: [sampleBot], groups: [], sections: ["Ops"] });
      if (path === "/api/instances") return json({ instances: [] });
      if (path === "/api/config") return json({ vps: { configured: false, sshAlias: "" }, rooms: { turnTimeoutMinutes: 10 }, composio: { configured: false }, box: { configured: false } });
      if (path.startsWith("/api/routines?")) return json({ routines: [], runs: [] });
      if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
      if (path === "/api/notifications") return json({ notifications: [] });
      if (path === "/api/live/call") return json({ call: null });
      return json({});
    }));
  });

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("hydrates chat and peripheral snapshots on hello, tracks connection state, and applies live frames", async () => {
    const harness = makeHarness();
    cleanup = harness.cleanup;

    MockEventSource.current.onopen?.();
    expect(harness.store.getState().connected).toBe(true);

    MockEventSource.current.send({ kind: "hello", resumed: false, cursor: "sync:0" });
    await vi.waitFor(() => {
      expect(harness.store.getState().hydrated).toBe(true);
      expect(harness.store.getState().bots).toHaveLength(1);
    });
    expect(harness.store.getState().sections).toEqual(["Ops"]);
    expect(requests.some((path) => path.startsWith("/api/bots?"))).toBe(true);
    expect(requests).toContain("/api/instances");
    expect(requests).toContain("/api/config");
    expect(requests).toContain("/api/webhooks");
    expect(requests).toContain("/api/notifications");

    // Live message and sections frames apply after hydration
    MockEventSource.current.send({
      kind: "message",
      threadId: sampleBot.threadId,
      message: { id: "msg-live-1", parentId: null, at: 10, role: "user", kind: "text", text: "Hello sync" },
    });
    MockEventSource.current.send({ kind: "sections", sections: ["Ops", "Design"] });
    MockEventSource.current.send({ kind: "computer", botId: sampleBot.id, state: "starting", place: "cloud" });
    await vi.waitFor(() => {
      expect(harness.store.getState().bots[0]?.messages.map((message) => message.id)).toContain("msg-live-1");
      expect(harness.store.getState().sections).toEqual(["Ops", "Design"]);
      expect(harness.store.getState().computerStarts[sampleBot.id]).toEqual({ state: "starting", place: "cloud" });
    });

    // Screen frame clears computerStarts
    MockEventSource.current.send({ kind: "screen", botId: sampleBot.id, png: "ignored" });
    await vi.waitFor(() => {
      expect(harness.store.getState().computerStarts[sampleBot.id]).toBeUndefined();
    });

    // Disconnecting updates connected flag
    MockEventSource.current.onerror?.();
    expect(harness.store.getState().connected).toBe(false);
  });

  it("overlays pending bot patches on bot frames and cancels patches on bot.deleted", async () => {
    const harness = makeHarness();
    cleanup = harness.cleanup;
    harness.overlayByBot.set(sampleBot.id, { name: "OptimisticName" });

    MockEventSource.current.send({ kind: "hello", resumed: false, cursor: "sync:0" });
    await vi.waitFor(() => expect(harness.store.getState().hydrated).toBe(true));

    MockEventSource.current.send({
      kind: "bot",
      bot: { ...sampleBot, name: "ServerName" },
    });
    await vi.waitFor(() => {
      expect(harness.store.getState().bots[0]?.name).toBe("OptimisticName");
    });

    MockEventSource.current.send({ kind: "bot.deleted", botId: sampleBot.id });
    await vi.waitFor(() => {
      expect(harness.store.getState().bots).toHaveLength(0);
    });
    expect(harness.cancelCalls).toEqual([sampleBot.id]);
  });

  it("stops the live stream cleanly on dispose", () => {
    const harness = makeHarness();
    harness.cleanup();
    expect(MockEventSource.current.closed).toBe(true);
  });
});
