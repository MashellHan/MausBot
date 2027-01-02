// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";

type Page = { messages?: Message[]; activeLeafId?: string | null };
type ApiCall = {
  url: string;
  options?: { background?: boolean; signal?: AbortSignal };
  resolve: (page: Page) => void;
  reject: (err: unknown) => void;
};

const apiMock = vi.hoisted(() => vi.fn());

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (...args: unknown[]) => apiMock(...args),
  };
});

const {
  forgetConversationLines,
  latestLines,
  lineKey,
  useRecentMessages,
  useSidebarRecentMessages,
} = await import("./recent-messages");

function makeBot(threadId = "open-thread", messages: Message[] = []): Bot {
  return {
    id: "bot-1",
    threadId,
    name: "TestBot",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    messages,
  } as unknown as Bot;
}

const msg = (id: string, text: string): Message =>
  ({ id, role: "bot", kind: "text", text, at: 1_700_000_000_000 }) as Message;

function queueDeferredApi(): ApiCall[] {
  const calls: ApiCall[] = [];
  apiMock.mockImplementation((url: string, options?: { background?: boolean; signal?: AbortSignal }) => {
    let resolve!: (page: Page) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<Page>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    calls.push({ url, options, resolve, reject });
    return promise;
  });
  return calls;
}

async function flushMicrotasks() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

let containers: { el: HTMLDivElement; root: Root }[] = [];

function mount<T>(useHook: () => T) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  containers.push({ el, root });
  let latest!: T;
  function Probe() {
    latest = useHook();
    return null;
  }
  const rerender = () => flushSync(() => root.render(createElement(Probe)));
  const unmount = () => flushSync(() => root.unmount());
  rerender();
  return { get: () => latest, rerender, unmount };
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

beforeEach(() => {
  apiMock.mockReset();
  forgetConversationLines();
  setVisibility("visible");
  containers = [];
});

afterEach(() => {
  for (const { el, root } of containers) {
    flushSync(() => root.unmount());
    el.remove();
  }
  containers = [];
  forgetConversationLines();
  setVisibility("visible");
  vi.useRealTimers();
});

describe("recent-messages cache keys and useRecentMessages", () => {
  it("builds deterministic lineKey values and enforces generation isolation in latestLines", async () => {
    expect(lineKey({ threadId: "t1", updatedAt: 200, createdAt: 100 }, 3)).toBe('["t1",200,3]');
    expect(lineKey({ threadId: "t1", updatedAt: Number.NaN, createdAt: 100 }, 0)).toBe('["t1",100,0]');
    expect(lineKey({ threadId: "t1" }, 1)).toBe('["t1",0,1]');
    expect(latestLines(undefined)).toBeUndefined();
    expect(latestLines(lineKey({ threadId: "missing", updatedAt: 1 }, 0))).toBeUndefined();

    const openMsg = msg("open-1", "live chat message");
    const bot = makeBot("open-thread", [openMsg]);
    const calls = queueDeferredApi();

    let threads = [
      { threadId: "open-thread", updatedAt: 10 },
      { threadId: "thread/with space", updatedAt: 100 },
    ];
    let gens: Record<string, number> = { "thread/with space": 1 };

    const hook = mount(() => useRecentMessages(bot, threads, gens));
    expect(hook.get()("open-thread")).toEqual([openMsg]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/threads/thread%2Fwith%20space/messages?limit=8");
    expect(calls[0]!.options).toEqual({ background: true });

    calls[0]!.resolve({ messages: [msg("m1", "first snapshot")] });
    await flushMicrotasks();
    hook.rerender();

    expect(hook.get()("thread/with space", true)).toEqual([msg("m1", "first snapshot")]);

    // Same generation, newer updatedAt: non-exact falls back to latestLines, exact returns undefined
    threads = [
      { threadId: "open-thread", updatedAt: 10 },
      { threadId: "thread/with space", updatedAt: 200 },
    ];
    hook.rerender();
    expect(hook.get()("thread/with space", false)).toEqual([msg("m1", "first snapshot")]);
    expect(hook.get()("thread/with space", true)).toBeUndefined();
    expect(latestLines(lineKey({ threadId: "thread/with space", updatedAt: 999 }, 1))).toEqual([msg("m1", "first snapshot")]);
    expect(latestLines(lineKey({ threadId: "thread/with space", updatedAt: 999 }, 2))).toBeUndefined();

    // Branch generation change must not leak prior branch lines
    gens = { "thread/with space": 2 };
    hook.rerender();
    expect(hook.get()("thread/with space", false)).toBeUndefined();
    expect(hook.get()("thread/with space", true)).toBeUndefined();
  });

  it("ignores older out-of-order responses, evicts beyond 200 cached threads, and drops stale post-reset responses", async () => {
    const bot = makeBot("open-thread");
    const calls = queueDeferredApi();

    let threads = [{ threadId: "t-race", updatedAt: 100 }];
    const hook = mount(() => useRecentMessages(bot, threads, {}));
    threads = [{ threadId: "t-race", updatedAt: 200 }];
    hook.rerender();

    expect(calls).toHaveLength(2);
    // Newer response arrives first, older response arrives second and must not overwrite newer
    calls[1]!.resolve({ messages: [msg("new", "newer line")] });
    await flushMicrotasks();
    calls[0]!.resolve({ messages: [msg("old", "older line")] });
    await flushMicrotasks();
    hook.rerender();

    expect(hook.get()("t-race", false)).toEqual([msg("new", "newer line")]);
    expect(latestLines(lineKey({ threadId: "t-race", updatedAt: 200 }, 0))).toEqual([msg("new", "newer line")]);

    // Post-reset response must be ignored when generation advances
    threads = [{ threadId: "t-reset", updatedAt: 1 }];
    hook.rerender();
    const pendingResetCall = calls.at(-1)!;
    forgetConversationLines();
    pendingResetCall.resolve({ messages: [msg("stale", "after reset")] });
    await flushMicrotasks();
    expect(latestLines(lineKey({ threadId: "t-reset", updatedAt: 1 }, 0))).toBeUndefined();

    // Evicts oldest cached conversation once fetched exceeds MAX_CACHED (200)
    apiMock.mockImplementation((url: string) => {
      const id = decodeURIComponent(url.split("/")[3]!);
      return Promise.resolve({ messages: [msg(id, `line-${id}`)] });
    });
    const manyThreads = Array.from({ length: 202 }, (_, index) => ({
      threadId: `bulk-${index}`,
      updatedAt: index + 1,
    }));
    threads = manyThreads;
    hook.rerender();
    await flushMicrotasks();

    expect(latestLines(lineKey({ threadId: "bulk-0", updatedAt: 1 }, 0))).toBeUndefined();
    expect(latestLines(lineKey({ threadId: "bulk-1", updatedAt: 2 }, 0))).toBeUndefined();
    expect(latestLines(lineKey({ threadId: "bulk-2", updatedAt: 3 }, 0))).toEqual([msg("bulk-2", "line-bulk-2")]);
    expect(latestLines(lineKey({ threadId: "bulk-201", updatedAt: 202 }, 0))).toEqual([msg("bulk-201", "line-bulk-201")]);
  });
});

describe("useSidebarRecentMessages scheduling, cancellation, and promotion", () => {
  it("caps sidebar concurrency at 4, defers while hidden, and aborts after 15s timeout", async () => {
    vi.useFakeTimers();
    const bot = makeBot("open-thread");
    const calls = queueDeferredApi();

    // Offscreen and open thread do not fetch
    mount(() => useSidebarRecentMessages(bot, { threadId: "offscreen", updatedAt: 1 }, false, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "open-thread", updatedAt: 1 }, true, 0));
    expect(calls).toHaveLength(0);

    // Hidden document defers fetches until visibility returns
    setVisibility("hidden");
    mount(() => useSidebarRecentMessages(bot, { threadId: "s1", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "s2", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "s3", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "s4", updatedAt: 1 }, true, 0));
    const fifth = mount(() => useSidebarRecentMessages(bot, { threadId: "s5", updatedAt: 1 }, true, 0));
    expect(calls).toHaveLength(0);

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.options?.signal && !call.options.signal.aborted)).toBe(true);

    // Completing one frees a slot for the 5th queued thread
    calls[0]!.resolve({ messages: [msg("s1", "one")] });
    await flushMicrotasks();
    expect(calls).toHaveLength(5);
    expect(calls[4]!.url).toContain("/s5/messages");

    calls[4]!.resolve({ messages: [msg("s5", "five")] });
    await flushMicrotasks();
    fifth.rerender();
    expect(fifth.get()).toEqual([msg("s5", "five")]);

    // Remaining stuck requests abort at 15_000ms
    vi.advanceTimersByTime(15_000);
    await flushMicrotasks();
    expect(calls[1]!.options?.signal?.aborted).toBe(true);
    expect(calls[2]!.options?.signal?.aborted).toBe(true);
    expect(calls[3]!.options?.signal?.aborted).toBe(true);
    // Reject the aborted promises so finally() releases all sidebar slots cleanly
    calls[1]!.reject(new Error("aborted"));
    calls[2]!.reject(new Error("aborted"));
    calls[3]!.reject(new Error("aborted"));
    await flushMicrotasks();
  });

  it("aborts unmounted sidebar requests, retries cleanly after abort, and promotes shared panel requests", async () => {
    const bot = makeBot("open-thread");
    const calls = queueDeferredApi();

    // Unmounting the sole sidebar listener aborts its in-flight fetch
    const transient = mount(() => useSidebarRecentMessages(bot, { threadId: "abort-me", updatedAt: 10 }, true, 0));
    expect(calls).toHaveLength(1);
    const firstSignal = calls[0]!.options?.signal;
    expect(firstSignal?.aborted).toBe(false);

    transient.unmount();
    expect(firstSignal?.aborted).toBe(true);

    // Subscribing again while the aborted entry is still settling retries with a fresh request
    const retried = mount(() => useSidebarRecentMessages(bot, { threadId: "abort-me", updatedAt: 10 }, true, 0));
    calls[0]!.reject(new Error("aborted"));
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve({ messages: [msg("r2", "recovered")] });
    await flushMicrotasks();
    retried.rerender();
    expect(retried.get()).toEqual([msg("r2", "recovered")]);

    // Promotion: panel useRecentMessages reuses an active sidebar request, frees its concurrency slot,
    // and keeps the request alive even if the sidebar listener unmounts
    const s1 = mount(() => useSidebarRecentMessages(bot, { threadId: "promo-1", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "promo-2", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "promo-3", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "promo-4", updatedAt: 1 }, true, 0));
    mount(() => useSidebarRecentMessages(bot, { threadId: "promo-5", updatedAt: 1 }, true, 0));
    expect(calls).toHaveLength(6); // 2 prior + 4 active sidebar slots

    const panel = mount(() => useRecentMessages(bot, [{ threadId: "promo-1", updatedAt: 1 }], {}));
    // Promoting promo-1 releases a sidebar slot so promo-5 starts immediately without duplicating promo-1
    expect(calls).toHaveLength(7);
    expect(calls[6]!.url).toContain("/promo-5/messages");

    const promoCall = calls[2]!;
    s1.unmount();
    expect(promoCall.options?.signal?.aborted).toBe(false);

    promoCall.resolve({ messages: [msg("p1", "promoted payload")] });
    await flushMicrotasks();
    panel.rerender();
    expect(panel.get()("promo-1", true)).toEqual([msg("p1", "promoted payload")]);

    // Settle remaining pending sidebar calls so sidebarRunning drains cleanly before next test
    for (const pending of calls.slice(3)) pending.resolve({ messages: [] });
    await flushMicrotasks();
  });
});
