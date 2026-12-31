import { afterEach, describe, expect, it, vi } from "vitest";
import { createLongTests, orPending } from "./mcp-long-test.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("mcp-long-test lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("orPending unrefs its deadline timer and resolves to pending after 8 seconds", async () => {
    vi.useFakeTimers();
    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) =>
      Object.assign(realSetTimeout(...args), { unref })) as unknown as typeof setTimeout);
    const race = orPending(deferred<string>().promise);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7_999);
    let settled = false;
    void race.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await race).toBe("pending");
  });

  it("returns pending without calling start or disturbing an active run when closed is already aborted", async () => {
    const longTest = createLongTests<string>();
    const aborted = new AbortController();
    aborted.abort();
    const neverStart = vi.fn(async () => "never");
    expect(await longTest("idle", aborted.signal, neverStart)).toBe("pending");
    expect(neverStart).not.toHaveBeenCalled();

    const work = deferred<string>();
    let runSignal!: AbortSignal;
    const start = vi.fn((signal: AbortSignal) => { runSignal = signal; return work.promise; });
    const firstClosed = new AbortController();
    const first = longTest("active", firstClosed.signal, start);
    expect(await longTest("active", aborted.signal, start)).toBe("pending");
    expect(start).toHaveBeenCalledTimes(1);
    expect(runSignal.aborted).toBe(false);

    firstClosed.abort();
    expect(runSignal.aborted).toBe(true);
    work.resolve("late");
    expect(await first).toBe("late");
  });

  it("aborts and forgets the run when the single waiter closes", async () => {
    const longTest = createLongTests<string>();
    const firstWork = deferred<string>();
    let firstSignal!: AbortSignal;
    const start = vi.fn((signal: AbortSignal) => {
      if (!firstSignal) { firstSignal = signal; return firstWork.promise; }
      return Promise.resolve("fresh");
    });
    const closed = new AbortController();
    const pending = longTest("srv", closed.signal, start);
    expect(firstSignal.aborted).toBe(false);
    closed.abort();
    expect(firstSignal.aborted).toBe(true);
    expect(await longTest("srv", new AbortController().signal, start)).toBe("fresh");
    expect(start).toHaveBeenCalledTimes(2);
    firstWork.resolve("stale");
    expect(await pending).toBe("stale");
  });

  it("keeps a multi-waiter run alive on partial abort and aborts only once every waiter leaves", async () => {
    const longTest = createLongTests<string>();
    const work = deferred<string>();
    let runSignal!: AbortSignal;
    const start = vi.fn((signal: AbortSignal) => { runSignal = signal; return work.promise; });
    const waiterA = new AbortController();
    const waiterB = new AbortController();
    const first = longTest("partial", waiterA.signal, start);
    const second = longTest("partial", waiterB.signal, start);
    expect(start).toHaveBeenCalledTimes(1);
    waiterA.abort();
    expect(runSignal.aborted).toBe(false);
    work.resolve("connected");
    expect(await first).toBe("connected");
    expect(await second).toBe("connected");
    expect(runSignal.aborted).toBe(false);

    const work2 = deferred<string>();
    let signal2!: AbortSignal;
    const start2 = vi.fn((signal: AbortSignal) => { signal2 = signal; return work2.promise; });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = longTest("all-leave", c1.signal, start2);
    const p2 = longTest("all-leave", c2.signal, start2);
    c1.abort();
    expect(signal2.aborted).toBe(false);
    c2.abort();
    expect(signal2.aborted).toBe(true);
    work2.resolve("cancelled");
    expect(await p1).toBe("cancelled");
    expect(await p2).toBe("cancelled");
  });

  it("keeps an uncollected result for 10 seconds after pending timeout, then expires it", async () => {
    vi.useFakeTimers();
    const longTest = createLongTests<string>();
    const firstWork = deferred<string>();
    const start = vi.fn()
      .mockImplementationOnce(() => firstWork.promise)
      .mockImplementationOnce(() => Promise.resolve("second-run"));
    const first = longTest("srv", new AbortController().signal, start);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await first).toBe("pending");
    firstWork.resolve("first-result");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(await longTest("srv", new AbortController().signal, start)).toBe("first-result");
    expect(start).toHaveBeenCalledTimes(1);

    const expiringWork = deferred<string>();
    const startExpiring = vi.fn()
      .mockImplementationOnce(() => expiringWork.promise)
      .mockImplementationOnce(() => Promise.resolve("after-expiry"));
    const slow = longTest("expiring", new AbortController().signal, startExpiring);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await slow).toBe("pending");
    expiringWork.resolve("uncollected");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await longTest("expiring", new AbortController().signal, startExpiring)).toBe("after-expiry");
    expect(startExpiring).toHaveBeenCalledTimes(2);
  });

  it("cleans up a rejected start() so a subsequent call starts a fresh run", async () => {
    const longTest = createLongTests<string>();
    const start = vi.fn()
      .mockRejectedValueOnce(new Error("spawn failed"))
      .mockResolvedValueOnce("recovered");
    await expect(longTest("srv", new AbortController().signal, start)).rejects.toThrow("spawn failed");
    expect(await longTest("srv", new AbortController().signal, start)).toBe("recovered");
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("aborts an unpolled background run after abandonAfterMs and removes it from active runs", async () => {
    vi.useFakeTimers();
    const longTest = createLongTests<string>({ abandonAfterMs: 1_500 });
    const firstWork = deferred<string>();
    let firstSignal!: AbortSignal;
    const start = vi.fn()
      .mockImplementationOnce((signal: AbortSignal) => { firstSignal = signal; return firstWork.promise; })
      .mockImplementationOnce(() => Promise.resolve("fresh-after-abandon"));

    const first = longTest("key:notes", new AbortController().signal, start, "notes");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await first).toBe("pending");
    expect(firstSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1_499);
    expect(firstSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(firstSignal.aborted).toBe(true);

    expect(await longTest("key:notes", new AbortController().signal, start, "notes")).toBe("fresh-after-abandon");
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("cancels the abandon timer when a follow-up request joins the in-flight run", async () => {
    vi.useFakeTimers();
    const longTest = createLongTests<string>({ abandonAfterMs: 1_500 });
    const work = deferred<string>();
    let runSignal!: AbortSignal;
    const start = vi.fn((signal: AbortSignal) => { runSignal = signal; return work.promise; });

    const first = longTest("key:notes", new AbortController().signal, start, "notes");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await first).toBe("pending");

    await vi.advanceTimersByTimeAsync(1_000);
    const second = longTest("key:notes", new AbortController().signal, start, "notes");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runSignal.aborted).toBe(false);

    work.resolve("joined-ok");
    expect(await second).toBe("joined-ok");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("cancel(name) aborts matching runs immediately without disturbing other servers", async () => {
    vi.useFakeTimers();
    const longTest = createLongTests<string>({ abandonAfterMs: 15_000 });
    const notesWork = deferred<string>();
    const otherWork = deferred<string>();
    let notesSignal!: AbortSignal;
    let otherSignal!: AbortSignal;
    const startNotes = vi.fn((signal: AbortSignal) => { notesSignal = signal; return notesWork.promise; });
    const startOther = vi.fn((signal: AbortSignal) => { otherSignal = signal; return otherWork.promise; });

    const notesFirst = longTest('["notes",{"command":"npx"}]', new AbortController().signal, startNotes, "notes");
    const otherFirst = longTest('["other",{"command":"npx"}]', new AbortController().signal, startOther, "other");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await notesFirst).toBe("pending");
    expect(await otherFirst).toBe("pending");

    longTest.cancel("notes");
    expect(notesSignal.aborted).toBe(true);
    expect(otherSignal.aborted).toBe(false);

    const restartNotes = vi.fn(async () => "restarted");
    expect(await longTest('["notes",{"command":"npx"}]', new AbortController().signal, restartNotes, "notes")).toBe("restarted");
    expect(restartNotes).toHaveBeenCalledTimes(1);

    otherWork.resolve("other-done");
    await Promise.resolve();
    expect(await longTest('["other",{"command":"npx"}]', new AbortController().signal, startOther, "other")).toBe("other-done");
    expect(startOther).toHaveBeenCalledTimes(1);
  });
});
