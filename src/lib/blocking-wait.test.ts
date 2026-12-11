import { describe, expect, it } from "vitest";
import { botHasBlockingWait, isBlockingWait } from "./blocking-wait";

describe("blocking wait predicate", () => {
  it("treats active waiting-on-you turns as blocking and ignores finished resting cards (busy: false)", () => {
    expect(isBlockingWait({ activity: "waiting-on-you", busy: true })).toBe(true);
    expect(isBlockingWait({ activity: "waiting-on-you" })).toBe(true);
    expect(isBlockingWait({ activity: "waiting-on-you", busy: false })).toBe(false);
    expect(isBlockingWait({ activity: "working", busy: true })).toBe(false);
    expect(isBlockingWait({ activity: "idle", busy: false })).toBe(false);
    expect(isBlockingWait(undefined)).toBe(false);
  });

  it("checks tasks on a bot and ignores non-busy resting cards and routine runs", () => {
    expect(botHasBlockingWait({
      activity: "waiting-on-you",
      busy: false,
      tasks: [{ activity: "waiting-on-you", busy: false }],
    })).toBe(false);

    expect(botHasBlockingWait({
      activity: "waiting-on-you",
      busy: true,
      tasks: [{ activity: "waiting-on-you", busy: true }],
    })).toBe(true);

    expect(botHasBlockingWait({
      activity: "waiting-on-you",
      busy: true,
      tasks: [{ activity: "waiting-on-you", busy: true, routineRunId: "r1" }],
    })).toBe(false);

    // Room turn blocked on the person sets aggregate bot activity without marking a direct task.
    expect(botHasBlockingWait({
      activity: "waiting-on-you",
      busy: true,
      tasks: [{ activity: "idle", busy: false }],
    })).toBe(true);
  });
});
