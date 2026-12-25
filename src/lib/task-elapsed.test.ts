import { describe, expect, it } from "vitest";

import {
  elapsedMsForWorker,
  formatTaskElapsedClock,
  resolveWorkerTiming,
} from "./task-elapsed";

describe("formatTaskElapsedClock", () => {
  it("formats durations under one hour as MM:SS and one hour or longer as H:MM:SS", () => {
    expect(formatTaskElapsedClock(0)).toBe("00:00");
    expect(formatTaskElapsedClock(5_000)).toBe("00:05");
    expect(formatTaskElapsedClock(59_999)).toBe("00:59");
    expect(formatTaskElapsedClock(60_000)).toBe("01:00");
    expect(formatTaskElapsedClock((12 * 60 + 34) * 1000)).toBe("12:34");
    expect(formatTaskElapsedClock(3_600_000)).toBe("1:00:00");
    expect(formatTaskElapsedClock((3600 + 2 * 60 + 34) * 1000)).toBe("1:02:34");
    expect(formatTaskElapsedClock((12 * 3600 + 9 * 60 + 8) * 1000)).toBe("12:09:08");
  });

  it("clamps negative and non-finite inputs safely to 00:00", () => {
    expect(formatTaskElapsedClock(-5_000)).toBe("00:00");
    expect(formatTaskElapsedClock(Number.NaN)).toBe("00:00");
    expect(formatTaskElapsedClock(Number.POSITIVE_INFINITY)).toBe("00:00");
  });
});

describe("resolveWorkerTiming", () => {
  it("prefers handoff.startedAt, then turnStartedAt, then openedAt, and never fabricates missing timestamps", () => {
    expect(resolveWorkerTiming({
      state: "working",
      handoff: { state: "working", at: 2000, startedAt: 1000 },
      turnStartedAt: 1500,
      openedAt: 900,
    })).toEqual({ startedAt: 1000, frozen: false });

    expect(resolveWorkerTiming({
      state: "working",
      turnStartedAt: 1500,
      openedAt: 900,
    })).toEqual({ startedAt: 1500, frozen: false });

    expect(resolveWorkerTiming({
      state: "working",
      openedAt: 900,
    })).toEqual({ startedAt: 900, frozen: false });

    expect(resolveWorkerTiming({ state: "working" })).toBeNull();
    expect(resolveWorkerTiming({ state: "working", openedAt: 0 })).toBeNull();
    expect(resolveWorkerTiming({ state: "working", openedAt: -10, turnStartedAt: Number.NaN })).toBeNull();
  });

  it("freezes terminal states at real endedAt and clamps out-of-order end timestamps to startedAt", () => {
    const done = resolveWorkerTiming({
      state: "done",
      handoff: { state: "done", at: 80_000, startedAt: 10_000, endedAt: 75_000 },
    });
    expect(done).toEqual({ startedAt: 10_000, endedAt: 75_000, frozen: true });
    expect(elapsedMsForWorker(done!, 999_999)).toBe(65_000);

    const failed = resolveWorkerTiming({
      state: "failed",
      openedAt: 10_000,
      endedAt: 22_000,
    });
    expect(failed).toEqual({ startedAt: 10_000, endedAt: 22_000, frozen: true });
    expect(elapsedMsForWorker(failed!, 500_000)).toBe(12_000);

    const clamped = resolveWorkerTiming({
      state: "cancelled",
      openedAt: 50_000,
      endedAt: 40_000,
    });
    expect(clamped).toEqual({ startedAt: 50_000, endedAt: 50_000, frozen: true });
    expect(elapsedMsForWorker(clamped!, 900_000)).toBe(0);

    // Terminal state with no real end time returns null instead of inventing Date.now().
    expect(resolveWorkerTiming({ state: "done", openedAt: 10_000 })).toBeNull();
  });
});
