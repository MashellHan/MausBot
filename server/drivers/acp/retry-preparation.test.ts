import { describe, expect, it, vi } from "vitest";
import type { DeliveredOutputCollector } from "./delivered-output.ts";
import {
  AcpRetryPreparation,
  raceAbort,
  runBeforeSpawn,
  type AcpTurnOwner,
} from "./retry-preparation.ts";

describe("server/drivers/acp/retry-preparation", () => {
  it("registers as active owner, preserves carried compaction/delivered state, and hands off via take()", () => {
    const active = new Map<string, AcpTurnOwner>();
    const cleanup = vi.fn();
    const complete = vi.fn();
    const stopHook = vi.fn();
    const delivered = { record: vi.fn() } as unknown as DeliveredOutputCollector;

    const prep = new AcpRetryPreparation(active, "t-1", "turn-1", cleanup, complete, {
      delivered,
      compacted: true,
    });
    expect(active.get("t-1")).toBe(prep);
    expect(prep.turnId).toBe("turn-1");
    expect(prep.delivered).toBe(delivered);
    expect(prep.compacted).toBe(true);
    expect(() => prep.check()).not.toThrow();

    prep.onStop(stopHook);
    const nextOwner: AcpTurnOwner = {
      turnId: "turn-1",
      asks: new Map(),
      stop: vi.fn(),
      interrupt: vi.fn(),
    };
    prep.take(nextOwner);

    expect(active.get("t-1")).toBe(nextOwner);
    expect(() => prep.check()).toThrow("turn stopped");
    // Once ownership moved on, stop/fail become no-ops and never fire old stopHook/cleanup/complete
    prep.stop();
    prep.fail(new Error("late"));
    expect(stopHook).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(active.get("t-1")).toBe(nextOwner);
  });

  it("stops or interrupts exactly once, invoking onStop, cleanup, and cancelled completion", () => {
    const active = new Map<string, AcpTurnOwner>();
    const order: string[] = [];
    const prep = new AcpRetryPreparation(
      active,
      "t-2",
      "turn-2",
      () => order.push("cleanup"),
      (end) => order.push(`complete:${end.ok}:${end.stopReason}`),
    );
    expect(prep.compacted).toBe(false);
    prep.onStop(() => order.push("onStop"));

    prep.interrupt();
    prep.stop();
    prep.fail(new Error("ignored after cancel"));

    expect(active.has("t-2")).toBe(false);
    expect(order).toEqual(["onStop", "cleanup", "complete:true:cancelled"]);
  });

  it("reports failure details and flags from fail() and run(), including non-Error throws", async () => {
    const active = new Map<string, AcpTurnOwner>();
    const cleanup = vi.fn();
    const complete = vi.fn();
    const prep = new AcpRetryPreparation(active, "t-3", "turn-3", cleanup, complete);

    prep.fail("quota hit", "setup_error", { setup: true, unsent: true });
    expect(complete).toHaveBeenCalledWith({
      ok: false,
      stopReason: "setup_error",
      message: "quota hit",
      setup: true,
      unsent: true,
    });
    expect(cleanup).toHaveBeenCalledTimes(1);

    const completeRun = vi.fn();
    const prep2 = new AcpRetryPreparation(active, "t-4", "turn-4", vi.fn(), completeRun);
    await prep2.run(async () => {
      throw new Error("spawn failed");
    });
    expect(completeRun).toHaveBeenCalledWith({
      ok: false,
      stopReason: "rpc_error",
      message: "spawn failed",
    });

    // Stale owner in run() does not invoke start() or complete()
    const startSpy = vi.fn();
    const completeStale = vi.fn();
    const prep3 = new AcpRetryPreparation(active, "t-5", "turn-5", vi.fn(), completeStale);
    active.delete("t-5");
    await prep3.run(startSpy);
    expect(startSpy).not.toHaveBeenCalled();
    expect(completeStale).not.toHaveBeenCalled();
  });

  it("raceAbort rejects immediately when already aborted or when signal aborts mid-flight, and removes listener on settle", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const neverStarted = vi.fn(async () => "ok");
    await expect(raceAbort(neverStarted, preAborted.signal)).rejects.toThrow("turn stopped");
    expect(neverStarted).not.toHaveBeenCalled();

    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const val = await raceAbort(async () => "done", controller.signal);
    expect(val).toBe("done");
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    const midController = new AbortController();
    const lateReject = raceAbort(
      (sig) =>
        new Promise<string>((_resolve, reject) => {
          sig.addEventListener("abort", () => {
            setTimeout(() => reject(new Error("late rejection swallowed")), 5);
          });
        }),
      midController.signal,
    );
    midController.abort();
    await expect(lateReject).rejects.toThrow("turn stopped");
  });

  it("runBeforeSpawn guards concurrent thread owners, propagates work errors, and routes stop through onStopped", async () => {
    const active = new Map<string, AcpTurnOwner>();
    active.set("busy", { turnId: "old", asks: new Map(), stop: vi.fn(), interrupt: vi.fn() });

    await expect(
      runBeforeSpawn(active, "busy", "new", undefined, async () => "x", () => {
        throw new Error("stopped-sentinel");
      }),
    ).rejects.toThrow("a turn is already running on this thread");

    // Fresh non-retry owner cleans itself up after success and after work error
    const okVal = await runBeforeSpawn(active, "free", "turn-a", undefined, async () => {
      expect(active.get("free")?.turnId).toBe("turn-a");
      return 42;
    }, () => {
      throw new Error("stopped-sentinel");
    });
    expect(okVal).toBe(42);
    expect(active.has("free")).toBe(false);

    await expect(
      runBeforeSpawn(active, "free", "turn-b", undefined, async () => {
        throw new Error("work boom");
      }, () => {
        throw new Error("stopped-sentinel");
      }),
    ).rejects.toThrow("work boom");
    expect(active.has("free")).toBe(false);

    // Stopping the temporary owner triggers onStopped()
    await expect(
      runBeforeSpawn(
        active,
        "cancel-thread",
        "turn-c",
        undefined,
        async (signal) => {
          active.get("cancel-thread")?.stop();
          expect(signal.aborted).toBe(true);
          return "should-not-return";
        },
        () => {
          throw new Error("stopped-sentinel");
        },
      ),
    ).rejects.toThrow("stopped-sentinel");
    expect(active.has("cancel-thread")).toBe(false);
  });

  it("runBeforeSpawn attaches to AcpRetryPreparation, clears onStop on success, and invokes onStopped on retry cancel", async () => {
    const active = new Map<string, AcpTurnOwner>();
    const complete = vi.fn();
    const prep = new AcpRetryPreparation(active, "t-r1", "turn-r1", vi.fn(), complete);

    const res = await runBeforeSpawn(active, "t-r1", "turn-r1", prep, async () => "prepared", () => {
      throw new Error("stopped-sentinel");
    });
    expect(res).toBe("prepared");
    expect(active.get("t-r1")).toBe(prep);

    // Cancelling during retry work aborts signal, completes prep as cancelled, and invokes onStopped()
    let capturedSignal: AbortSignal | undefined;
    await expect(
      runBeforeSpawn(
        active,
        "t-r1",
        "turn-r1",
        prep,
        (signal) => {
          capturedSignal = signal;
          return new Promise<string>(() => {
            queueMicrotask(() => prep.stop());
          });
        },
        () => {
          throw new Error("retry-stopped-sentinel");
        },
      ),
    ).rejects.toThrow("retry-stopped-sentinel");

    expect(capturedSignal?.aborted).toBe(true);
    expect(complete).toHaveBeenCalledWith({ ok: true, stopReason: "cancelled" });
    expect(active.has("t-r1")).toBe(false);
  });
});
