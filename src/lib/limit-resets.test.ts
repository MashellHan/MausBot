import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => vi.fn());
const unlessRefusedMock = vi.hoisted(() =>
  vi.fn(async <T,>(_path: string, request: () => Promise<T>, _fallback: T): Promise<T> => request()),
);

vi.mock("@/state/store", () => ({
  api: apiMock,
}));

vi.mock("@/lib/admin-scope", () => ({
  asAdmin: unlessRefusedMock,
  unlessRefused: unlessRefusedMock,
}));

import type { Routine } from "@/lib/routines";
import {
  AFTER_RESET_MS,
  dueBeforeReset,
  engineName,
  limitLine,
  limitResetWhen,
  limitsCheckedAt,
  loadLimits,
  NEAR_LIMIT_PERCENT,
  nearLimitEngines,
  releaseLimit,
  rememberLimits,
  reportsUsage,
  resetMarkers,
  resetTime,
  timesEngineReset,
  USAGE_BARS,
  usageBars,
  usageRows,
  usageTone,
  windowLabel,
  type EngineLimit,
} from "./limit-resets";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 10, 16, 10, 0, 0, 0).getTime();

function makeLimit(overrides: Partial<EngineLimit> = {}): EngineLimit {
  return {
    engine: "claude",
    name: "Claude",
    driver: "claude",
    window: "5-hour",
    usedPercent: 40,
    resetsAt: NOW + 2 * HOUR,
    blocked: false,
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "r-1",
    name: "Morning brief",
    prompt: "Check inbox",
    target: "bot",
    botId: "bot-1",
    runOn: "maus",
    enabled: true,
    schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
    durationMinutes: 15,
    nextRunAt: NOW + HOUR,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    ...overrides,
  };
}

beforeEach(() => {
  apiMock.mockReset();
  unlessRefusedMock.mockClear();
  rememberLimits(null);
});

describe("engineName, rememberLimits, limitsCheckedAt, loadLimits, and releaseLimit", () => {
  it("capitalizes unknown engine ids and remembers names and checkedAt from reports", () => {
    expect(limitsCheckedAt()).toBe(0);
    expect(engineName("codex")).toBe("Codex");

    rememberLimits({
      checkedAt: NOW,
      engines: [makeLimit({ engine: "claude-team", name: "Claude Team" })],
    });
    expect(limitsCheckedAt()).toBe(NOW);
    expect(engineName("claude-team")).toBe("Claude Team");

    rememberLimits(undefined);
    expect(limitsCheckedAt()).toBe(0);
  });

  it("deduplicates concurrent background loadLimits calls and bypasses deduplication on refresh", async () => {
    let resolveFirst: ((value: { checkedAt: number; engines: EngineLimit[] }) => void) | undefined;
    apiMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const p1 = loadLimits();
    const p2 = loadLimits();
    expect(p1).toBe(p2);
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock).toHaveBeenCalledWith("/api/limit-resets", { background: true });

    resolveFirst!({ checkedAt: NOW + 1_000, engines: [makeLimit({ engine: "grok", name: "Grok Pro" })] });
    await p1;
    expect(limitsCheckedAt()).toBe(NOW + 1_000);
    expect(engineName("grok")).toBe("Grok Pro");

    apiMock.mockResolvedValueOnce({ checkedAt: NOW + 2_000, engines: [makeLimit({ engine: "codex", name: "Codex Max" })] });
    await loadLimits(true);
    expect(apiMock).toHaveBeenLastCalledWith("/api/limit-resets?refresh=1");
    expect(limitsCheckedAt()).toBe(NOW + 2_000);
    expect(engineName("codex")).toBe("Codex Max");
  });

  it("swallows network errors in loadLimits and posts engine id in releaseLimit", async () => {
    apiMock.mockRejectedValueOnce(new Error("offline"));
    await expect(loadLimits(true)).resolves.toBeUndefined();
    expect(limitsCheckedAt()).toBe(0);

    apiMock.mockResolvedValueOnce({ checkedAt: NOW + 5_000, engines: [makeLimit({ engine: "claude", name: "Claude" })] });
    await releaseLimit("claude");
    expect(apiMock).toHaveBeenLastCalledWith("/api/limit-resets/release", {
      method: "POST",
      body: JSON.stringify({ engine: "claude" }),
    });
    expect(limitsCheckedAt()).toBe(NOW + 5_000);
  });
});

describe("formatting helpers: resetTime, limitLine, windowLabel, and limitResetWhen", () => {
  it("formats same-day times without weekday and later-day times with weekday", () => {
    const sameDay = new Date(2026, 10, 16, 15, 40, 0, 0).getTime();
    const nextDay = new Date(2026, 10, 17, 15, 40, 0, 0).getTime();

    const todayText = resetTime(sameDay, NOW);
    const tomorrowText = resetTime(nextDay, NOW);
    expect(todayText).toContain("40");
    expect(tomorrowText.length).toBeGreaterThan(todayText.length);
  });

  it("formats limitLine for used, blocked, metered, custom separator, and past/null resetsAt", () => {
    const futureReset = NOW + 2 * HOUR;
    expect(limitLine(makeLimit({ usedPercent: 91.6, resetsAt: futureReset }), NOW)).toBe(
      `Claude: 92% used · resets ${resetTime(futureReset, NOW)}`,
    );

    expect(limitLine(makeLimit({ blocked: true, resetsAt: futureReset }), NOW, ", ")).toBe(
      `Claude: at its limit, resets ${resetTime(futureReset, NOW)}`,
    );

    expect(
      limitLine(makeLimit({ name: "Antigravity", meter: "Gemini", usedPercent: 55, resetsAt: null }), NOW),
    ).toBe("Antigravity (Gemini): 55% used");

    expect(limitLine(makeLimit({ usedPercent: null, resetsAt: NOW - MINUTE }), NOW)).toBe("Claude: 0% used");
  });

  it("formats windowLabel with and without meter and formats limitResetWhen", () => {
    expect(windowLabel("5-hour")).toBe("5-hour");
    expect(windowLabel("weekly")).toBe("Weekly");
    expect(windowLabel("other")).toBe("Usage");
    expect(windowLabel("5-hour", "Gemini")).toBe("Gemini 5-hour");
    expect(windowLabel("weekly", "Gemini")).toBe("Gemini weekly");
    expect(windowLabel("other", "Gemini")).toBe("Usage");

    rememberLimits({ checkedAt: NOW, engines: [makeLimit({ engine: "claude", name: "Claude Pro" })] });
    expect(limitResetWhen({ engine: "claude", repeat: "once" })).toBe("When your Claude Pro limit resets");
    expect(limitResetWhen({ engine: "gemini", repeat: "every_reset" })).toBe("Each time your Gemini limit resets");
  });
});

describe("classification and metering: timesEngineReset, nearLimitEngines, reportsUsage, usageTone, usageBars, usageRows", () => {
  it("filters metered engines out of timesEngineReset and nearLimitEngines", () => {
    const ok = makeLimit({ engine: "claude", usedPercent: 50 });
    const near = makeLimit({ engine: "codex", name: "Codex", driver: "codex", usedPercent: NEAR_LIMIT_PERCENT });
    const blocked = makeLimit({ engine: "grok", name: "Grok", driver: "grok", usedPercent: 10, blocked: true });
    const meteredNear = makeLimit({
      engine: "antigravity",
      name: "Antigravity",
      driver: "antigravity",
      meter: "Gemini",
      usedPercent: 95,
    });

    expect(timesEngineReset(ok)).toBe(true);
    expect(timesEngineReset(meteredNear)).toBe(false);
    expect(nearLimitEngines([ok, near, blocked, meteredNear]).map((item) => item.engine)).toEqual(["codex", "grok"]);
  });

  it("computes reportsUsage, usageTone, and usageBars across thresholds", () => {
    expect(USAGE_BARS).toBe(4);
    expect(reportsUsage(undefined)).toBe(false);
    expect(reportsUsage(makeLimit({ usedPercent: null, blocked: false }))).toBe(false);
    expect(reportsUsage(makeLimit({ usedPercent: null, blocked: true }))).toBe(true);
    expect(reportsUsage(makeLimit({ usedPercent: 0, blocked: false }))).toBe(true);

    expect(usageTone({ usedPercent: 20, blocked: false })).toBe("fine");
    expect(usageTone({ usedPercent: NEAR_LIMIT_PERCENT, blocked: false })).toBe("near");
    expect(usageTone({ usedPercent: 100, blocked: false })).toBe("out");
    expect(usageTone({ usedPercent: 15, blocked: true })).toBe("out");

    expect(usageBars({ usedPercent: 100, blocked: false })).toBe(0);
    expect(usageBars({ usedPercent: 10, blocked: true })).toBe(0);
    expect(usageBars({ usedPercent: 95, blocked: false })).toBe(1);
    expect(usageBars({ usedPercent: 80, blocked: false })).toBe(2); // 20% left <= 40%
    expect(usageBars({ usedPercent: 50, blocked: false })).toBe(3); // 50% left > 40% and <= 70%
    expect(usageBars({ usedPercent: 20, blocked: false })).toBe(4); // 80% left > 70%
  });

  it("builds usageRows from reported windows, fallback single window, and blocked deciding-window override", () => {
    expect(usageRows(makeLimit({ usedPercent: null, blocked: false, windows: [] }))).toEqual([]);

    expect(
      usageRows(
        makeLimit({
          window: null,
          usedPercent: 45.4,
          resetsAt: NOW + HOUR,
          windows: undefined,
        }),
      ),
    ).toEqual([{ window: "other", left: 55, resetsAt: NOW + HOUR, tone: "fine" }]);

    const holdReset = NOW + 3 * HOUR;
    const multiWindow = makeLimit({
      window: "weekly",
      usedPercent: 30,
      resetsAt: holdReset,
      blocked: true,
      windows: [
        { window: "5-hour", usedPercent: 25, resetsAt: NOW + HOUR },
        { window: "weekly", usedPercent: 60, resetsAt: NOW + 2 * DAY },
      ],
    });
    expect(usageRows(multiWindow)).toEqual([
      { window: "5-hour", left: 75, resetsAt: NOW + HOUR, tone: "fine" },
      { window: "weekly", left: 0, resetsAt: holdReset, tone: "out" },
    ]);

    const unmatchedDeciding = makeLimit({
      window: "other",
      resetsAt: holdReset,
      blocked: true,
      windows: [{ window: "5-hour", usedPercent: 12, resetsAt: NOW + HOUR }],
    });
    expect(usageRows(unmatchedDeciding)).toEqual([
      { window: "5-hour", left: 0, resetsAt: holdReset, tone: "out" },
    ]);
  });
});

describe("resetMarkers and dueBeforeReset", () => {
  it("returns actionable non-metered reset markers inside [max(from, now), to)", () => {
    const engines: EngineLimit[] = [
      makeLimit({ engine: "claude", name: "Claude", resetsAt: NOW + HOUR }),
      makeLimit({ engine: "codex", name: "Codex", driver: "codex", resetsAt: NOW - MINUTE }),
      makeLimit({ engine: "grok", name: "Grok", driver: "grok", resetsAt: NOW + 4 * HOUR }),
      makeLimit({ engine: "stale", name: "Stale", resetsAt: NOW + 2 * HOUR, checkedAt: NOW - 10 * MINUTE }),
      makeLimit({ engine: "held", name: "Held", resetsAt: NOW + 2 * HOUR, checkedAt: NOW - 10 * MINUTE, held: true }),
      makeLimit({ engine: "antigravity", name: "Antigravity", driver: "antigravity", meter: "Gemini", resetsAt: NOW + HOUR }),
    ];

    expect(resetMarkers(engines, NOW - HOUR, NOW + 4 * HOUR, NOW)).toEqual([
      { engine: "claude", name: "Claude", at: NOW + HOUR },
      { engine: "held", name: "Held", at: NOW + 2 * HOUR },
    ]);

    expect(resetMarkers(engines, NOW + 90 * MINUTE, NOW + 4 * HOUR, NOW)).toEqual([
      { engine: "held", name: "Held", at: NOW + 2 * HOUR },
    ]);
  });

  it("selects enabled non-limit_reset routines due before resetsAt + AFTER_RESET_MS for the matching engine", () => {
    const resetAt = NOW + 2 * HOUR;
    const limit = makeLimit({ engine: "claude", resetsAt: resetAt });
    const botEngine = (botId: string) => (botId === "bot-claude" ? "claude" : "codex");

    const eligible = makeRoutine({ id: "r-ok", botId: "bot-claude", nextRunAt: resetAt + AFTER_RESET_MS - 1 });
    const atBoundary = makeRoutine({ id: "r-boundary", botId: "bot-claude", nextRunAt: resetAt + AFTER_RESET_MS });
    const disabled = makeRoutine({ id: "r-disabled", botId: "bot-claude", enabled: false, nextRunAt: NOW + MINUTE });
    const alreadyLimitReset = makeRoutine({
      id: "r-lr",
      botId: "bot-claude",
      schedule: { type: "limit_reset", engine: "claude", repeat: "once", at: resetAt + AFTER_RESET_MS },
      nextRunAt: NOW + MINUTE,
    });
    const noNextRun = makeRoutine({ id: "r-null", botId: "bot-claude", nextRunAt: null });
    const otherEngine = makeRoutine({ id: "r-other", botId: "bot-codex", nextRunAt: NOW + MINUTE });

    const routines = [eligible, atBoundary, disabled, alreadyLimitReset, noNextRun, otherEngine];
    expect(dueBeforeReset(routines, botEngine, limit, NOW).map((r) => r.id)).toEqual(["r-ok"]);

    expect(dueBeforeReset(routines, botEngine, makeLimit({ resetsAt: NOW }), NOW)).toEqual([]);
    expect(
      dueBeforeReset(routines, botEngine, makeLimit({ resetsAt: resetAt, checkedAt: NOW - MINUTE }), NOW),
    ).toEqual([]);
    expect(
      dueBeforeReset(routines, botEngine, makeLimit({ resetsAt: resetAt, checkedAt: NOW - MINUTE, held: true }), NOW).map(
        (r) => r.id,
      ),
    ).toEqual(["r-ok"]);
  });
});
