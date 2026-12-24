import { describe, expect, it } from "vitest";

import { ROUTINE_PARTS } from "./package-parts.ts";
import { MAX_DATE_MS } from "./routine-intervals.ts";
import {
  checkAccountsShape,
  loadCheckAccounts,
  loadInstalledPackage,
  loadModelSelection,
  loadRequestReceipts,
  loadRoutine,
  loadRun,
  matchingRequestReceipt,
  rememberRequest,
  withCheckFields,
} from "./routine-load.ts";
import type { Routine, RoutinePackageStamp, RoutineRequestCommit, RoutineRequestReceipt, RoutineRun } from "./routines.ts";

const NOW = 1_760_000_000_000;
const HEX_32 = "a".repeat(32);
const HEX_64 = "b".repeat(64);
const HEX_64_ALT = "c".repeat(64);

const makeStamp = (overrides: Partial<RoutinePackageStamp> = {}): RoutinePackageStamp => ({
  installId: HEX_32,
  key: "routine-pkg",
  parts: Object.fromEntries(ROUTINE_PARTS.map((part) => [part, { r: HEX_64, w: HEX_64_ALT }])) as RoutinePackageStamp["parts"],
  ...overrides,
});

const makeRoutine = (overrides: Partial<Routine> = {}): Routine => ({
  id: "r-1",
  name: "Morning check",
  prompt: "Check inbox",
  target: "bot",
  botId: "bot-1",
  runOn: "maus",
  enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
  durationMinutes: 15,
  nextRunAt: NOW + 60_000,
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const makeRun = (overrides: Partial<RoutineRun> = {}): RoutineRun => ({
  id: "run-1",
  routineId: "r-1",
  routineName: "Morning check",
  target: "bot",
  botId: "bot-1",
  runOn: "maus",
  scheduledFor: NOW,
  status: "completed",
  manual: false,
  createdAt: NOW,
  ...overrides,
});

const makeCommit = (overrides: Partial<RoutineRequestCommit> = {}): RoutineRequestCommit => ({
  requestId: "req-1",
  messageId: "msg-1",
  botId: "bot-1",
  threadId: "thread-1",
  action: "create",
  fingerprintVersion: 1,
  fingerprint: HEX_64,
  ...overrides,
});

describe("loadInstalledPackage", () => {
  it("accepts valid 32-hex installId, key <= 80, and 64-hex hashes for all ROUTINE_PARTS", () => {
    const valid = makeStamp({ key: "k".repeat(80) });
    expect(loadInstalledPackage(valid)).toEqual(valid);
  });

  it("rejects non-objects, bad installId, empty or oversized key, and missing/invalid part hashes", () => {
    expect(loadInstalledPackage(null)).toBeUndefined();
    expect(loadInstalledPackage("stamp")).toBeUndefined();
    expect(loadInstalledPackage(makeStamp({ installId: "z".repeat(32) }))).toBeUndefined();
    expect(loadInstalledPackage(makeStamp({ installId: "a".repeat(31) }))).toBeUndefined();
    expect(loadInstalledPackage(makeStamp({ key: "" }))).toBeUndefined();
    expect(loadInstalledPackage(makeStamp({ key: "k".repeat(81) }))).toBeUndefined();
    const missingPart = makeStamp();
    delete (missingPart.parts as Record<string, unknown>).target;
    expect(loadInstalledPackage(missingPart)).toBeUndefined();
    const badHash = makeStamp();
    badHash.parts.name = { r: "short", w: HEX_64 };
    expect(loadInstalledPackage(badHash)).toBeUndefined();
  });
});

describe("checkAccountsShape, loadCheckAccounts, and withCheckFields", () => {
  it("validates account shapes and filters accounts whose check is not enabled", () => {
    expect(checkAccountsShape({ gmail: "acct_1", outlook: "acct-2", googlecalendar: "cal.3:ok" })).toBe(true);
    expect(checkAccountsShape({ slack: "acct_1" })).toBe(false);
    expect(checkAccountsShape({ gmail: "-bad" })).toBe(false);
    expect(checkAccountsShape([])).toBe(false);
    expect(loadCheckAccounts({ gmail: "g1", outlook: "o1", googlecalendar: "c1", unknown: "u1" }, ["mail"])).toEqual({ gmail: "g1", outlook: "o1" });
    expect(loadCheckAccounts({ googlecalendar: "c1" }, ["mail"])).toBeUndefined();
    expect(loadCheckAccounts({ gmail: "g1" }, undefined)).toBeUndefined();
  });

  it("keeps bot check fields and drops checks, accounts, deliver, and unknown values when target !== bot", () => {
    const bot = withCheckFields({ target: "bot" as const, checks: ["mail" as const, "bogus" as never], accounts: { gmail: "g1", googlecalendar: "c1" }, access: "read-and-draft" as const, deliver: "brief" as const });
    expect(bot).toEqual({ target: "bot", checks: ["mail"], accounts: { gmail: "g1" }, access: "read-and-draft", deliver: "brief" });

    const room = withCheckFields({ target: "room-goal" as const, checks: ["mail" as const], accounts: { gmail: "g1" }, access: "invalid" as never, deliver: "brief" as const });
    expect(room).toEqual({ target: "room-goal" });
    expect("checks" in room || "accounts" in room || "access" in room || "deliver" in room).toBe(false);
  });
});

describe("loadModelSelection", () => {
  it("trims instanceId/model and accepts effort or variant alone", () => {
    expect(loadModelSelection({ instanceId: " inst-1 ", model: " gpt-5 ", effort: "high" })).toEqual({ instanceId: "inst-1", model: "gpt-5", effort: "high" });
    expect(loadModelSelection({ instanceId: "inst-1", model: "gpt-5", variant: "fast" })).toEqual({ instanceId: "inst-1", model: "gpt-5", variant: "fast" });
  });

  it("rejects combined effort+variant, invalid effort/variant, blank strings, array, and null", () => {
    expect(loadModelSelection({ instanceId: "inst-1", model: "gpt-5", effort: "high", variant: "fast" })).toBeUndefined();
    expect(loadModelSelection({ instanceId: "inst-1", model: "gpt-5", effort: "turbo" })).toBeUndefined();
    expect(loadModelSelection({ instanceId: "inst-1", model: "gpt-5", variant: " bad\n" })).toBeUndefined();
    expect(loadModelSelection({ instanceId: "   ", model: "gpt-5" })).toBeUndefined();
    expect(loadModelSelection({ instanceId: "inst-1", model: "" })).toBeUndefined();
    expect(loadModelSelection([])).toBeUndefined();
    expect(loadModelSelection(null)).toBeUndefined();
  });
});

describe("loadRoutine and loadRun", () => {
  it("returns null on unloadable schedule and strips legacy streaks and undefined keys", () => {
    expect(loadRoutine(makeRoutine({ schedule: { type: "daily", time: "99:99", weekdays: [1] } }), NOW)).toBeNull();
    const loaded = loadRoutine(makeRoutine({
      target: "invalid" as never,
      groupId: " grp-1 ",
      failureStreak: 4,
      noStartStreak: 2,
      timeoutMinutes: 2,
      pushLine: "   ",
      modelSelection: { instanceId: "", model: "x" },
    }), NOW)!;
    expect(loaded.target).toBe("bot");
    expect(loaded.groupId).toBeUndefined();
    expect("failureStreak" in loaded || "noStartStreak" in loaded).toBe(false);
    expect("timeoutMinutes" in loaded || "pushLine" in loaded || "modelSelection" in loaded).toBe(false);
  });

  it("sanitizes target, goalStatus, groupId, laneId, checkKey, restartRetries, and 0..MAX_DATE_MS bounds", () => {
    const ok = loadRun(makeRun({
      target: "room-goal",
      goalStatus: "completed",
      groupId: " grp-9 ",
      laneId: `r-1:${"a".repeat(16)}`,
      checkKey: "mail_key-1",
      restartRetries: 10,
      busyMs: 0,
      workedMs: MAX_DATE_MS,
      wakeRetryUntil: NOW,
    }));
    expect(ok).toMatchObject({ target: "room-goal", goalStatus: "completed", groupId: "grp-9", laneId: `r-1:${"a".repeat(16)}`, checkKey: "mail_key-1", restartRetries: 10, busyMs: 0, workedMs: MAX_DATE_MS, wakeRetryUntil: NOW });

    const dropped = loadRun(makeRun({ target: "room-message", goalStatus: "completed", groupId: "   ", laneId: "other-prefix", checkKey: "bad key!", restartRetries: 11, busyMs: -1, workedMs: MAX_DATE_MS + 1, wakeRetryUntil: 1.5 }));
    expect(dropped.goalStatus).toBeUndefined();
    expect(dropped.groupId).toBeUndefined();
    for (const key of ["laneId", "checkKey", "restartRetries", "busyMs", "workedMs", "wakeRetryUntil"] as const) expect(Object.hasOwn(dropped, key)).toBe(false);
    expect(Object.hasOwn(loadRun(makeRun({ laneId: `r-1:${"x".repeat(17)}`, restartRetries: 0 })), "laneId")).toBe(false);
    expect(Object.hasOwn(loadRun(makeRun({ restartRetries: 0 })), "restartRetries")).toBe(false);
  });
});

describe("request receipt helpers", () => {
  it("drops malformed receipts, returns matching receipts, and throws on card mismatch", () => {
    const valid: RoutineRequestReceipt = { ...makeCommit(), resultId: "r-1", appliedAt: NOW };
    const loaded = loadRequestReceipts([valid, { ...valid, action: "drop" }, { ...valid, fingerprintVersion: 2 }, { ...valid, fingerprint: "bad" }, { ...valid, appliedAt: Number.NaN }, null]);
    expect(loaded).toEqual([valid]);
    expect(matchingRequestReceipt(loaded, makeCommit())).toEqual(valid);
    expect(matchingRequestReceipt(loaded, makeCommit({ requestId: "req-missing" }))).toBeNull();
    expect(() => matchingRequestReceipt(loaded, makeCommit({ fingerprint: HEX_64_ALT }))).toThrow("Routine request receipt does not match this confirmation card");
  });

  it("remembers newest-first, stays idempotent on identical resultId, and throws on conflicting resultId", () => {
    const receipts: RoutineRequestReceipt[] = [{ ...makeCommit({ requestId: "req-0" }), resultId: "r-0", appliedAt: NOW - 10 }];
    const commit = makeCommit();
    rememberRequest(receipts, commit, "r-1", NOW);
    rememberRequest(receipts, commit, "r-1", NOW + 1);
    expect(receipts.map((item) => item.requestId)).toEqual(["req-1", "req-0"]);
    expect(() => rememberRequest(receipts, commit, "r-2", NOW + 2)).toThrow("Routine request receipt has another result");
  });
});
