import { describe, expect, it } from "vitest";

import { AFTER_RESET_MS } from "../shared/limit-reset.ts";
import { MAX_DATE_MS } from "./routine-intervals.ts";
import {
  ALL_DAYS,
  cleanDays,
  cleanSchedule,
  cloneSchedule,
  limitResetOccurrence,
  loadSchedule,
  mergeScheduleUpdate,
  nextOccurrence,
  noFutureResumeMessage,
  RoutineScheduleError,
  type RoutineIntervalSchedule,
  type RoutineIntervalScheduleInput,
  type RoutineSchedule,
  type RoutineScheduleInput,
} from "./routine-schedules.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BASE_LOCAL = new Date(2026, 10, 16, 8, 0, 0, 0).getTime(); // Monday, Nov 16, 2026 08:00 local

describe("cleanDays", () => {
  it("deduplicates, filters, and sorts valid weekdays", () => {
    expect(cleanDays([5, 1, 5, 3, -1, 7, 1.5, "2", null])).toEqual([1, 3, 5]);
  });

  it("falls back to ALL_DAYS for non-arrays or arrays with no valid weekdays", () => {
    expect(cleanDays(undefined)).toEqual(ALL_DAYS);
    expect(cleanDays("1,2")).toEqual(ALL_DAYS);
    expect(cleanDays([])).toEqual(ALL_DAYS);
    expect(cleanDays([-1, 7, Number.NaN, 2.5])).toEqual(ALL_DAYS);
  });
});

describe("cloneSchedule", () => {
  it("returns independent deep copies for all schedule types", () => {
    const once: RoutineSchedule = { type: "once", at: BASE_LOCAL + HOUR };
    expect(cloneSchedule(once)).toEqual(once);
    expect(cloneSchedule(once)).not.toBe(once);

    const daily: RoutineSchedule = { type: "daily", time: "09:30", weekdays: [1, 3, 5] };
    const dailyCopy = cloneSchedule(daily);
    expect(dailyCopy).toEqual(daily);
    if (dailyCopy.type === "daily") dailyCopy.weekdays.push(6);
    expect(daily.weekdays).toEqual([1, 3, 5]);

    const cron: RoutineSchedule = { type: "cron", expression: "0 9 * * 1-5", timeZone: "UTC" };
    expect(cloneSchedule(cron)).toEqual(cron);
    expect(cloneSchedule(cron)).not.toBe(cron);

    const limitReset: RoutineSchedule = { type: "limit_reset", engine: "claude", repeat: "every_reset", at: BASE_LOCAL + HOUR };
    expect(cloneSchedule(limitReset)).toEqual(limitReset);
    expect(cloneSchedule(limitReset)).not.toBe(limitReset);

    const interval: RoutineIntervalSchedule = {
      type: "interval",
      everyMinutes: 30,
      anchorAt: BASE_LOCAL,
      weekdays: [1, 2],
      window: { start: "09:00", end: "17:00" },
      endsAt: BASE_LOCAL + DAY,
    };
    const intervalCopy = cloneSchedule(interval);
    expect(intervalCopy).toEqual(interval);
    if (intervalCopy.type === "interval") {
      intervalCopy.weekdays?.push(3);
      if (intervalCopy.window) intervalCopy.window.start = "10:00";
    }
    expect(interval.weekdays).toEqual([1, 2]);
    expect(interval.window).toEqual({ start: "09:00", end: "17:00" });

    const bareInterval: RoutineIntervalSchedule = { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL };
    const bareCopy = cloneSchedule(bareInterval);
    expect(bareCopy).toEqual(bareInterval);
    expect("weekdays" in bareCopy).toBe(false);
    expect("window" in bareCopy).toBe(false);
    expect("endsAt" in bareCopy).toBe(false);
  });
});

describe("cleanSchedule and loadSchedule", () => {
  it("normalizes valid cron, limit_reset, once, daily, and interval schedules", () => {
    expect(
      cleanSchedule({ type: "cron", expression: "  0   9 * * 1-5 ", timeZone: " UTC " }, BASE_LOCAL),
    ).toEqual({ type: "cron", expression: "0 9 * * 1-5", timeZone: "UTC" });

    expect(
      cleanSchedule({ type: "limit_reset", engine: " claude:primary ", at: BASE_LOCAL + HOUR }, BASE_LOCAL),
    ).toEqual({ type: "limit_reset", engine: "claude:primary", repeat: "once", at: BASE_LOCAL + HOUR });

    expect(
      cleanSchedule({ type: "limit_reset", engine: "codex", repeat: "every_reset", at: 0 }, BASE_LOCAL),
    ).toEqual({ type: "limit_reset", engine: "codex", repeat: "every_reset", at: null });

    expect(cleanSchedule({ type: "once", at: BASE_LOCAL + HOUR }, BASE_LOCAL)).toEqual({
      type: "once",
      at: BASE_LOCAL + HOUR,
    });

    expect(cleanSchedule({ type: "daily", time: "23:59", weekdays: [5, 1, 5] }, BASE_LOCAL)).toEqual({
      type: "daily",
      time: "23:59",
      weekdays: [1, 5],
    });

    expect(
      cleanSchedule(
        {
          type: "interval",
          everyMinutes: 30,
          anchorAt: BASE_LOCAL,
          weekdays: [5, 1, 3],
          window: { start: "09:00", end: "17:00" },
          endsAt: BASE_LOCAL + DAY,
        },
        BASE_LOCAL,
      ),
    ).toEqual({
      type: "interval",
      everyMinutes: 30,
      anchorAt: BASE_LOCAL,
      weekdays: [1, 3, 5],
      window: { start: "09:00", end: "17:00" },
      endsAt: BASE_LOCAL + DAY,
    });

    const allDaysInterval = cleanSchedule(
      {
        type: "interval",
        everyMinutes: 5,
        anchorAt: BASE_LOCAL,
        weekdays: [6, 5, 4, 3, 2, 1, 0],
        window: null,
        endsAt: null,
      },
      BASE_LOCAL,
    );
    expect(allDaysInterval).toEqual({ type: "interval", everyMinutes: 5, anchorAt: BASE_LOCAL });
  });

  const invalidCases: Array<{ name: string; input: unknown; message: string }> = [
    {
      name: "unsupported schedule type",
      input: { type: "weekly" },
      message: "Choose a supported schedule",
    },
    {
      name: "invalid limit_reset engine",
      input: { type: "limit_reset", engine: "bad engine!" },
      message: "Choose which AI's limit to wait for",
    },
    {
      name: "invalid limit_reset repeat",
      input: { type: "limit_reset", engine: "claude", repeat: "daily" },
      message: "Choose once or every reset",
    },
    {
      name: "non-finite once timestamp",
      input: { type: "once", at: Number.NaN },
      message: "Choose a valid date and time",
    },
    {
      name: "out-of-range once timestamp",
      input: { type: "once", at: MAX_DATE_MS + 1 },
      message: "Choose a valid date and time",
    },
    {
      name: "malformed daily time",
      input: { type: "daily", time: "24:00", weekdays: [1] },
      message: "Time must use HH:MM",
    },
    {
      name: "interval below minimum minutes",
      input: { type: "interval", everyMinutes: 4, anchorAt: BASE_LOCAL },
      message: "Interval must be a whole number from 5 to 1440 minutes",
    },
    {
      name: "interval above maximum minutes",
      input: { type: "interval", everyMinutes: 1441, anchorAt: BASE_LOCAL },
      message: "Interval must be a whole number from 5 to 1440 minutes",
    },
    {
      name: "fractional interval minutes",
      input: { type: "interval", everyMinutes: 15.5, anchorAt: BASE_LOCAL },
      message: "Interval must be a whole number from 5 to 1440 minutes",
    },
    {
      name: "negative interval anchorAt",
      input: { type: "interval", everyMinutes: 15, anchorAt: -1 },
      message: "Choose a valid interval start time",
    },
    {
      name: "interval anchorAt exceeding MAX_DATE_MS",
      input: { type: "interval", everyMinutes: 15, anchorAt: MAX_DATE_MS + 1 },
      message: "Choose a valid interval start time",
    },
    {
      name: "empty interval weekdays",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, weekdays: [] },
      message: "Choose at least one valid interval day",
    },
    {
      name: "interval weekdays with invalid day number",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, weekdays: [0, 7] },
      message: "Interval days must be whole numbers from 0 to 6",
    },
    {
      name: "duplicate interval weekdays",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, weekdays: [2, 2] },
      message: "Choose each interval day only once",
    },
    {
      name: "non-object interval window",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, window: ["09:00", "17:00"] },
      message: "Choose a valid interval time window",
    },
    {
      name: "malformed interval window HH:MM",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, window: { start: "9:00", end: "17:00" } },
      message: "Interval window times must use HH:MM",
    },
    {
      name: "interval window starting at or after end",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, window: { start: "17:00", end: "17:00" } },
      message: "Interval window must start before it ends on the same day",
    },
    {
      name: "interval window shorter than everyMinutes",
      input: { type: "interval", everyMinutes: 60, anchorAt: BASE_LOCAL, window: { start: "09:00", end: "09:45" } },
      message: "Interval window must be at least as long as the interval",
    },
    {
      name: "interval endsAt before anchorAt",
      input: { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL, endsAt: BASE_LOCAL - 1 },
      message: "Choose a valid interval end time after its start",
    },
    {
      name: "impossible cron date",
      input: { type: "cron", expression: "0 0 31 2 *", timeZone: "UTC" },
      message: "This cron expression has no future runs. Choose dates that exist.",
    },
  ];

  it.each(invalidCases)("throws RoutineScheduleError (status 400) for $name and loadSchedule returns null", ({ input, message }) => {
    let caught: unknown;
    try {
      cleanSchedule(input as RoutineScheduleInput, BASE_LOCAL);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RoutineScheduleError);
    expect((caught as RoutineScheduleError).status).toBe(400);
    expect((caught as RoutineScheduleError).message).toBe(message);
    expect(loadSchedule(input, BASE_LOCAL)).toBeNull();
  });

  it("returns parsed schedule from loadSchedule for valid persisted values", () => {
    expect(loadSchedule({ type: "once", at: BASE_LOCAL + MINUTE }, BASE_LOCAL)).toEqual({
      type: "once",
      at: BASE_LOCAL + MINUTE,
    });
  });
});

describe("nextOccurrence", () => {
  it("handles once and limit_reset schedules with strict > after boundary", () => {
    const at = BASE_LOCAL + HOUR;
    expect(nextOccurrence({ type: "once", at }, at - 1)).toBe(at);
    expect(nextOccurrence({ type: "once", at }, at)).toBeNull();

    expect(nextOccurrence({ type: "limit_reset", engine: "claude", repeat: "once", at }, at - 1)).toBe(at);
    expect(nextOccurrence({ type: "limit_reset", engine: "claude", repeat: "once", at }, at)).toBeNull();
    expect(nextOccurrence({ type: "limit_reset", engine: "claude", repeat: "every_reset", at: null }, at)).toBeNull();
  });

  it("computes the next UTC cron occurrence", () => {
    const after = Date.UTC(2026, 10, 16, 8, 30, 0);
    expect(nextOccurrence({ type: "cron", expression: "0 9 * * *", timeZone: "UTC" }, after)).toBe(
      Date.UTC(2026, 10, 16, 9, 0, 0),
    );
  });

  it("computes daily occurrences on the same day or wraps to the next allowed weekday", () => {
    const mon0800 = new Date(2026, 10, 16, 8, 0, 0, 0).getTime();
    expect(nextOccurrence({ type: "daily", time: "09:15", weekdays: [1, 3] }, mon0800)).toBe(
      new Date(2026, 10, 16, 9, 15, 0, 0).getTime(),
    );

    const mon0915 = new Date(2026, 10, 16, 9, 15, 0, 0).getTime();
    expect(nextOccurrence({ type: "daily", time: "09:15", weekdays: [1, 3] }, mon0915)).toBe(
      new Date(2026, 10, 18, 9, 15, 0, 0).getTime(),
    );

    const fri1000 = new Date(2026, 10, 20, 10, 0, 0, 0).getTime();
    expect(nextOccurrence({ type: "daily", time: "09:15", weekdays: [1] }, fri1000)).toBe(
      new Date(2026, 10, 23, 9, 15, 0, 0).getTime(),
    );
  });

  it("computes unrestricted and restricted interval occurrences and stops after endsAt", () => {
    const mon0800 = new Date(2026, 10, 16, 8, 0, 0, 0).getTime();
    const unrestricted: RoutineIntervalSchedule = { type: "interval", everyMinutes: 30, anchorAt: mon0800 };
    expect(nextOccurrence(unrestricted, mon0800 - MINUTE)).toBe(mon0800);
    expect(nextOccurrence(unrestricted, mon0800)).toBe(mon0800 + 30 * MINUTE);
    expect(nextOccurrence(unrestricted, mon0800 + 45 * MINUTE)).toBe(mon0800 + 60 * MINUTE);

    const restricted: RoutineIntervalSchedule = {
      type: "interval",
      everyMinutes: 60,
      anchorAt: mon0800,
      weekdays: [1, 3], // Monday and Wednesday
      window: { start: "09:00", end: "11:00" }, // allows 09:00 and 10:00, excludes 11:00
      endsAt: new Date(2026, 10, 18, 9, 30, 0, 0).getTime(),
    };
    expect(nextOccurrence(restricted, mon0800)).toBe(new Date(2026, 10, 16, 9, 0, 0, 0).getTime());
    expect(nextOccurrence(restricted, new Date(2026, 10, 16, 10, 0, 0, 0).getTime())).toBe(
      new Date(2026, 10, 18, 9, 0, 0, 0).getTime(),
    );
    expect(nextOccurrence(restricted, new Date(2026, 10, 18, 9, 0, 0, 0).getTime())).toBeNull();
  });

  it("returns null when an interval schedule would overflow MAX_DATE_MS", () => {
    const nearMax: RoutineIntervalSchedule = {
      type: "interval",
      everyMinutes: 60,
      anchorAt: MAX_DATE_MS - 30 * MINUTE,
    };
    expect(nextOccurrence(nearMax, MAX_DATE_MS - 30 * MINUTE)).toBeNull();
  });
});

describe("mergeScheduleUpdate", () => {
  const currentInterval: RoutineIntervalSchedule = {
    type: "interval",
    everyMinutes: 30,
    anchorAt: BASE_LOCAL,
    weekdays: [1, 3, 5],
    window: { start: "09:00", end: "17:00" },
    endsAt: BASE_LOCAL + DAY,
  };

  it("preserves omitted interval restrictions as independent copies and honors explicit nulls/overrides", () => {
    const omitted: RoutineIntervalScheduleInput = {
      type: "interval",
      everyMinutes: 60,
      anchorAt: BASE_LOCAL + HOUR,
    };
    const merged = mergeScheduleUpdate(currentInterval, omitted);
    expect(merged).toEqual({
      type: "interval",
      everyMinutes: 60,
      anchorAt: BASE_LOCAL + HOUR,
      weekdays: [1, 3, 5],
      window: { start: "09:00", end: "17:00" },
      endsAt: BASE_LOCAL + DAY,
    });
    if (merged.type === "interval") {
      merged.weekdays?.push(6);
      if (merged.window) merged.window.end = "18:00";
    }
    expect(currentInterval.weekdays).toEqual([1, 3, 5]);
    expect(currentInterval.window).toEqual({ start: "09:00", end: "17:00" });

    const cleared: RoutineIntervalScheduleInput = {
      type: "interval",
      everyMinutes: 15,
      anchorAt: BASE_LOCAL,
      weekdays: null,
      window: null,
      endsAt: null,
    };
    expect(mergeScheduleUpdate(currentInterval, cleared)).toEqual(cleared);
  });

  it("returns incoming unchanged when either schedule is not an interval", () => {
    const daily: RoutineSchedule = { type: "daily", time: "09:00", weekdays: [1] };
    const incomingInterval: RoutineIntervalScheduleInput = { type: "interval", everyMinutes: 15, anchorAt: BASE_LOCAL };
    expect(mergeScheduleUpdate(daily, incomingInterval)).toBe(incomingInterval);
    expect(mergeScheduleUpdate(currentInterval, daily)).toBe(daily);
  });
});

describe("limitResetOccurrence", () => {
  it("adds AFTER_RESET_MS and suppresses duplicate runs at or before lastRunFor", () => {
    expect(limitResetOccurrence(null)).toBeNull();
    expect(limitResetOccurrence(Number.NaN)).toBeNull();
    expect(limitResetOccurrence(Number.POSITIVE_INFINITY)).toBeNull();

    const resetsAt = BASE_LOCAL + HOUR;
    const expected = resetsAt + AFTER_RESET_MS;
    expect(limitResetOccurrence(resetsAt)).toBe(expected);
    expect(limitResetOccurrence(resetsAt, expected - 1)).toBe(expected);
    expect(limitResetOccurrence(resetsAt, expected)).toBeNull();
    expect(limitResetOccurrence(resetsAt, expected + 1)).toBeNull();
  });
});

describe("noFutureResumeMessage", () => {
  it("returns tailored guidance for interval, once, and other schedules", () => {
    expect(noFutureResumeMessage({ type: "interval", everyMinutes: 30, anchorAt: BASE_LOCAL })).toContain(
      "interval routine has no future runs",
    );
    expect(noFutureResumeMessage({ type: "once", at: BASE_LOCAL })).toContain(
      "one-time routine's scheduled time has passed",
    );
    expect(noFutureResumeMessage({ type: "daily", time: "09:00", weekdays: [1] })).toContain(
      "routine has no future runs",
    );
    expect(noFutureResumeMessage({ type: "cron", expression: "0 9 * * *", timeZone: "UTC" })).toContain(
      "routine has no future runs",
    );
    expect(noFutureResumeMessage({ type: "limit_reset", engine: "claude", repeat: "once", at: null })).toContain(
      "routine has no future runs",
    );
  });
});
