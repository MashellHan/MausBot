// @vitest-environment happy-dom
// Verifies that both ChatView and GroupView keep their topSentinel DOM node mounted across
// `olderPending` spinner transitions so IntersectionObserver never tears down and chain-loads.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, InstanceInfo, Message } from "@/state/store";

const mockStore = vi.hoisted(() => ({
  loadingOlder: {} as Record<string, true>,
}));

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } },
    ready: true,
  }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/cloud-guest")>(),
  useCanWriteIn: () => true,
  useReactor: () => "user",
  useSpeakerViewer: () => null,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const storeMod = await import("@/state/store");
const { StoreProvider, useStore } = storeMod;
const { useStoreSelector } = await import("@/state/store-select");
const { ChatView } = await import("./ChatView");
const { GroupView } = await import("./GroupView");

class FixtureEventSource {
  static current: FixtureEventSource;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() { FixtureEventSource.current = this; }
  close() {}
  send(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

const makeMessages = (count: number, prefix = "m"): Message[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    role: i % 2 === 0 ? "user" : "bot",
    kind: "text",
    at: 1_700_000_000_000 + i * 1000,
    text: `Message ${prefix}${i}`,
  }));

const makeBot = (messages: Message[]): Bot => ({
  id: "bot-sentinel",
  threadId: "thread-sentinel",
  name: "SentinelBot",
  title: "",
  description: "",
  notifications: false,
  unread: false,
  color: "green",
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "thread-sentinel", title: "Chat", createdAt: 1 }],
  messages,
  hasMore: true,
});

const makeGroup = (messages: Message[]): Group => ({
  id: "room-sentinel",
  threadId: "room-thread-sentinel",
  name: "SentinelRoom",
  memberIds: ["bot-sentinel"],
  defaultResponder: { kind: "member", botId: "bot-sentinel" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  setupCompletedAt: 1,
  tasks: [{ threadId: "room-thread-sentinel", title: "Room", createdAt: 1 }],
  messages,
  hasMore: true,
});

describe("topSentinelRef persistence across olderPending in ChatView and GroupView", () => {
  let root: Root;
  let container: HTMLDivElement;
  let dispatch!: ReturnType<typeof useStore>["dispatch"];
  let olderResolve: ((res: Response) => void) | null = null;

  beforeEach(() => {
    mockStore.loadingOlder = {};
    olderResolve = null;
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, String(value)); },
      removeItem: (key: string) => { stored.delete(key); },
      clear: () => stored.clear(),
    });
    vi.stubGlobal("EventSource", FixtureEventSource);
    vi.stubGlobal("fetch", (path: string) => {
      if (path.startsWith("/api/bots?")) {
        return Promise.resolve(new Response(JSON.stringify({
          bots: [makeBot(makeMessages(30, "b"))],
          groups: [makeGroup(makeMessages(30, "g"))],
        })));
      }
      if (path.includes("/messages?limit=")) {
        return new Promise<Response>((resolve) => { olderResolve = resolve; });
      }
      if (path === "/api/instances") {
        return Promise.resolve(new Response(JSON.stringify({
          instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" }, models: { options: [{ id: "m", label: "Model" }] } } as unknown as InstanceInfo],
        })));
      }
      if (path.startsWith("/api/routines")) {
        return Promise.resolve(new Response(JSON.stringify({ routines: [], runs: [] })));
      }
      if (path.startsWith("/api/webhooks")) {
        return Promise.resolve(new Response(JSON.stringify({ webhooks: [], attempts: [] })));
      }
      return Promise.resolve(new Response(JSON.stringify({})));
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it("keeps the exact same topSentinel DOM node in ChatView across olderPending true -> false", async () => {
    function Harness() {
      dispatch = useStore().dispatch;
      const bot = useStoreSelector((s) => s.bots.find((candidate) => candidate.id === "bot-sentinel"));
      return bot ? createElement(ChatView, { bot }) : null;
    }
    flushSync(() => root.render(createElement(StoreProvider, null, createElement(Harness))));
    flushSync(() => dispatch({
      type: "hydrate",
      bots: [makeBot(makeMessages(30, "b"))],
      groups: [makeGroup(makeMessages(30, "g"))],
      sections: [],
      computerControl: {},
    }));
    flushSync(() => dispatch({ type: "select", id: "bot-sentinel" }));
    await settle();

    const beforeNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]");
    expect(beforeNode).not.toBeNull();
    expect(beforeNode!.getAttribute("aria-hidden")).toBe("true");

    flushSync(() => dispatch({ type: "loadOlderMessages", threadId: "thread-sentinel" }));
    await vi.waitFor(() => expect(olderResolve).not.toBeNull());
    const pendingNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")!;
    expect(pendingNode).toBe(beforeNode);
    expect(pendingNode.getAttribute("aria-hidden")).toBe("false");

    olderResolve!(new Response(JSON.stringify({ messages: makeMessages(20, "older-b"), hasMore: false })));
    await vi.waitFor(() => expect(container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")?.getAttribute("aria-hidden")).toBe("true"));
    const afterNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")!;
    expect(afterNode).toBe(beforeNode);
    // When !olderPending && hiddenCount === 0 && !hasMore, the sentinel stays mounted but leaves flex flow so flex-gap adds 0px.
    expect(afterNode.className).toContain("absolute");
  });

  it("keeps the exact same topSentinel DOM node in GroupView across olderPending true -> false", async () => {
    function Harness() {
      dispatch = useStore().dispatch;
      const group = useStoreSelector((s) => s.groups.find((candidate) => candidate.id === "room-sentinel"));
      return group ? createElement(GroupView, { group }) : null;
    }
    flushSync(() => root.render(createElement(StoreProvider, null, createElement(Harness))));
    flushSync(() => dispatch({
      type: "hydrate",
      bots: [makeBot(makeMessages(30, "b"))],
      groups: [makeGroup(makeMessages(30, "g"))],
      sections: [],
      computerControl: {},
    }));
    flushSync(() => dispatch({ type: "select", id: "room-sentinel" }));
    await settle();

    const beforeNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]");
    expect(beforeNode).not.toBeNull();
    expect(beforeNode!.getAttribute("aria-hidden")).toBe("true");
    expect(beforeNode!.className).not.toContain("absolute");

    flushSync(() => dispatch({ type: "loadOlderMessages", threadId: "room-thread-sentinel" }));
    await vi.waitFor(() => expect(olderResolve).not.toBeNull());
    const pendingNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")!;
    expect(pendingNode).toBe(beforeNode);
    expect(pendingNode.getAttribute("aria-hidden")).toBe("false");

    olderResolve!(new Response(JSON.stringify({ messages: makeMessages(20, "older-g"), hasMore: false })));
    await vi.waitFor(() => expect(container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")?.getAttribute("aria-hidden")).toBe("true"));
    const afterNode = container.querySelector<HTMLElement>("[data-transcript-top-sentinel]")!;
    expect(afterNode).toBe(beforeNode);
    expect(afterNode.className).toContain("absolute");
  });
});
