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
});
