import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROUTINE_SUPERSEDED } from "./routine-execution.ts";
import { ledgerPaths, type Occurrence } from "./routine-ledger.ts";
import {
  isOccurrenceRun,
  LATE_START_MS,
  LEASE_BEAT_MS,
  LEASE_MS,
  Occurrences,
  ROUTINE_TURN_GONE,
  UNRECORDED_START_PASSES,
} from "./routine-occurrences.ts";

type Scheduled = Parameters<Occurrences["observe"]>[0][number];
type Row = Parameters<Occurrences["observe"]>[1][number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-11-16T08:00:00Z");
const dirs: string[] = [];

function makeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-routine-occurrences-"));
  dirs.push(dir);
  return join(dir, "routines.json");
}

function makeRoutine(overrides: Partial<Scheduled> = {}): Scheduled {
  return {
    id: "routine-1",
    enabled: true,
    nextRunAt: START + HOUR,
    updatedAt: START,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Row> = {}): Row {
  return {
    id: "run-1",
    routineId: "routine-1",
    scheduledFor: START + HOUR,
    status: "queued",
    manual: false,
    createdAt: START + HOUR,
    ...overrides,
  };
}

function readLedgerRecords(routinesFile: string): Occurrence[] {
  const text = readFileSync(ledgerPaths(routinesFile).ledger, "utf8").trim();
  if (!text) return [];
  return text
    .split("\n")
    .map((line) => JSON.parse(line) as { o?: Occurrence })
    .flatMap((entry) => (entry.o ? [entry.o] : []));
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isOccurrenceRun", () => {
  it("recognizes scheduled occurrences and rejects manual, check, webhook, startup, and api runs", () => {
    expect(isOccurrenceRun({ manual: false })).toBe(true);
    expect(isOccurrenceRun({ manual: true, triggerSource: "schedule" })).toBe(true);

    expect(isOccurrenceRun({ manual: true })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "manual" })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "startup" })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "webhook" })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "api" })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "schedule", checkKey: "mail" })).toBe(false);
    expect(isOccurrenceRun({ manual: false, triggerSource: "schedule", webhookId: "wh-1" })).toBe(false);
  });
});

describe("Occurrences.observe lifecycle and write timing", () => {
  it("defers non-starting writes until the returned callback runs, and flushes starting transitions immediately", () => {
    const file = makeFile();
    let now = START + HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const queued = makeRun({ id: "run-1", status: "queued" });
    const flushQueued = occurrences.observe([routine], [queued]);
    expect(occurrences.ledger.size).toBe(0);
    flushQueued();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "queued",
      attempts: 0,
      runIds: ["run-1"],
    });

    now = START + HOUR + 2_000;
    const running = makeRun({ id: "run-1", status: "running", startedAt: now });
    const seqBeforeStart = occurrences.ledger.seq;
    const flushRunning = occurrences.observe([routine], [running]);
    expect(occurrences.ledger.seq).toBeGreaterThan(seqBeforeStart);
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "running",
      attempts: 1,
      startedAt: now,
      lastStartAt: now,
    });
    expect(readLedgerRecords(file).at(-1)).toMatchObject({ state: "running", attempts: 1 });

    const seqAfterStart = occurrences.ledger.seq;
    flushRunning();
    expect(occurrences.ledger.seq).toBe(seqAfterStart);

    now = START + HOUR + 30_000;
    const completed = makeRun({ id: "run-1", status: "completed", startedAt: START + HOUR + 2_000, finishedAt: now });
    const flushCompleted = occurrences.observe([routine], [completed]);
    expect(occurrences.ledger.get("routine-1", START + HOUR)?.state).toBe("running");
    flushCompleted();
    const finalRecord = occurrences.ledger.get("routine-1", START + HOUR);
    expect(finalRecord).toMatchObject({ state: "ran", attempts: 1, endedAt: now });
    expect(finalRecord?.reason).toBeUndefined();
    expect(finalRecord?.lease).toBeUndefined();
    expect(occurrences.counts).toEqual({ ran: 1, failed: 0, missed: 0, late: 0, retried: 0 });
  });

  it("ignores non-occurrence runs and skips redundant writes when signatures and routine fingerprint are unchanged", () => {
    const file = makeFile();
    let now = START + HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const manual = makeRun({ id: "run-manual", manual: true, status: "running", startedAt: now });
    const webhook = makeRun({ id: "run-wh", webhookId: "wh-1", status: "completed", startedAt: now, finishedAt: now });
    const check = makeRun({ id: "run-check", checkKey: "mail", status: "completed", startedAt: now, finishedAt: now });
    occurrences.observe([routine], [manual, webhook, check], false)();
    expect(occurrences.ledger.size).toBe(0);
    expect(occurrences.ledger.seq).toBe(0);

    const queued = makeRun({ id: "run-1", status: "queued" });
    occurrences.observe([routine], [queued])();
    const seqAfterQueued = occurrences.ledger.seq;

    occurrences.observe([routine], [queued])();
    expect(occurrences.ledger.seq).toBe(seqAfterQueued);

    now += MINUTE;
    const updatedRoutine = makeRoutine({ nextRunAt: START + 2 * HOUR, updatedAt: now });
    occurrences.observe([updatedRoutine], [queued], false)();
    expect(occurrences.ledger.seq).toBe(seqAfterQueued);

    const updatedAgain = makeRoutine({ nextRunAt: START + 3 * HOUR, updatedAt: now + 1_000 });
    occurrences.observe([updatedAgain], [queued], true)();
    expect(occurrences.ledger.seq).toBe(seqAfterQueued + 1);
  });

  it("gives non-skipped rows priority over skipped rows for the same occurrence and ignores duplicate rows", () => {
    const file = makeFile();
    const now = START + 2 * HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const skippedRow = makeRun({
      id: "run-skip",
      status: "missed",
      scheduledFor: START + HOUR,
      finishedAt: now,
      skipped: { count: 1, firstAt: START + HOUR, lastAt: START + HOUR, behind: "other-run" },
    });
    const ranRow = makeRun({
      id: "run-ran",
      status: "completed",
      scheduledFor: START + HOUR,
      startedAt: START + HOUR + 5_000,
      finishedAt: START + HOUR + 10_000,
    });
    const duplicateRow = makeRun({
      id: "run-dup",
      status: "queued",
      scheduledFor: START + HOUR,
    });

    occurrences.observe([routine], [skippedRow, ranRow, duplicateRow])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "ran",
      attempts: 1,
      runIds: ["run-ran"],
    });
    expect(occurrences.ledger.ofRun("run-skip")).toBeUndefined();
    expect(occurrences.ledger.ofRun("run-dup")).toBeUndefined();
  });

  it("handles disappeared active rows by removing unstarted records and failing started ones", () => {
    const file = makeFile();
    let now = START + HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const queued = makeRun({ id: "run-q", scheduledFor: START + HOUR, status: "queued" });
    const running = makeRun({ id: "run-r", scheduledFor: START + 2 * HOUR, status: "running", startedAt: now });
    occurrences.observe([routine], [queued, running])();
    expect(occurrences.ledger.size).toBe(2);

    now += MINUTE;
    occurrences.observe([routine], [])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toBeUndefined();
    const closed = occurrences.ledger.get("routine-1", START + 2 * HOUR);
    expect(closed).toMatchObject({
      state: "failed",
      reason: "cancelled",
      attempts: 1,
      endedAt: now,
    });
    expect(closed?.lease).toBeUndefined();
    expect(occurrences.counts.failed).toBe(1);
  });
});

describe("attempt tracking, refusals, and counters", () => {
  it("rolls back refused starts, tracks late boundaries, and counts retries accurately", () => {
    const file = makeFile();
    let now = START + HOUR + LATE_START_MS + 1;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const firstStart = makeRun({ id: "run-1", status: "running", startedAt: now });
    occurrences.observe([routine], [firstStart])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "running",
      attempts: 1,
      startedAt: now,
    });
    expect(occurrences.counts).toEqual({ ran: 0, failed: 0, missed: 0, late: 1, retried: 0 });

    now += 10_000;
    const refusedToQueue = makeRun({
      id: "run-1",
      status: "queued",
      startedAt: START + HOUR + LATE_START_MS + 1,
      attentionCode: "routines.server.waitingToStart",
    });
    occurrences.observe([routine], [refusedToQueue])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "queued",
      attempts: 0,
    });
    expect(occurrences.counts.late).toBe(0);

    const onBoundaryStart = START + HOUR + LATE_START_MS;
    now = onBoundaryStart;
    occurrences.observe([routine], [makeRun({ id: "run-1", status: "running", startedAt: now })])();
    expect(occurrences.counts.late).toBe(0);
    expect(occurrences.ledger.get("routine-1", START + HOUR)?.attempts).toBe(1);

    now += MINUTE;
    occurrences.observe([routine], [makeRun({ id: "run-1", status: "queued", startedAt: onBoundaryStart, retried: "restarted" })])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({ state: "running", attempts: 1 });

    now += MINUTE;
    occurrences.observe([routine], [makeRun({ id: "run-1", status: "running", startedAt: now, retried: "restarted" })])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "running",
      attempts: 2,
      startedAt: onBoundaryStart,
      lastStartAt: now,
    });
    expect(occurrences.counts.retried).toBe(1);
  });

  it("treats busy-only errors as zero attempts and counts initial retried rows as 2 attempts without inflating counters when counting=false", () => {
    const file = makeFile();
    const now = START + 3 * HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const busyMissed = makeRun({
      id: "run-busy",
      scheduledFor: START + HOUR,
      status: "missed",
      startedAt: START + HOUR + 1_000,
      finishedAt: START + HOUR + 2_000,
      errorCode: "routines.server.stillBusy",
    });
    const busyRefusal = makeRun({
      id: "run-started-then-busy",
      scheduledFor: START + 2 * HOUR,
      status: "running",
      startedAt: START + 2 * HOUR + 1_000,
    });
    const retriedOnBoot = makeRun({
      id: "run-retried-boot",
      scheduledFor: START + 3 * HOUR,
      status: "completed",
      startedAt: START + 3 * HOUR + 1_000,
      finishedAt: START + 3 * HOUR + 5_000,
      retried: "stalled",
    });

    occurrences.observe([routine], [busyMissed, busyRefusal, retriedOnBoot], false)();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "missed",
      reason: "bot-busy",
      attempts: 0,
    });
    expect(occurrences.ledger.get("routine-1", START + 3 * HOUR)).toMatchObject({
      state: "ran",
      attempts: 2,
    });
    expect(occurrences.counts).toEqual({ ran: 0, failed: 0, missed: 0, late: 0, retried: 0 });

    const refusedNow = makeRun({
      id: "run-started-then-busy",
      scheduledFor: START + 2 * HOUR,
      status: "missed",
      startedAt: START + 2 * HOUR + 1_000,
      finishedAt: now,
      errorCode: "routines.server.busyTooLong",
    });
    occurrences.observe([routine], [busyMissed, refusedNow, retriedOnBoot], true)();
    expect(occurrences.ledger.get("routine-1", START + 2 * HOUR)).toMatchObject({
      state: "missed",
      reason: "bot-busy",
      attempts: 0,
    });
    expect(occurrences.counts.missed).toBe(1);
  });
});

describe("state and reason classification", () => {
  const cases: Array<{
    name: string;
    run: Partial<Row>;
    expectedState: Occurrence["state"];
    expectedReason: Occurrence["reason"];
    expectedMissedDelta: number;
  }> = [
    {
      name: "skipped behind late:*",
      run: { status: "missed", skipped: { count: 2, firstAt: START + HOUR, lastAt: START + 2 * HOUR, behind: "late:sched" } },
      expectedState: "skipped",
      expectedReason: "scheduler-late",
      expectedMissedDelta: 0,
    },
    {
      name: "skipped behind no-start:*",
      run: { status: "missed", skipped: { count: 2, firstAt: START + HOUR, lastAt: START + 2 * HOUR, behind: "no-start:run-0" } },
      expectedState: "skipped",
      expectedReason: "computer-no-start",
      expectedMissedDelta: 2,
    },
    {
      name: "skipped behind down:cloud*",
      run: { status: "missed", skipped: { count: 1, firstAt: START + HOUR, lastAt: START + HOUR, behind: "down:cloud-restart" } },
      expectedState: "missed",
      expectedReason: "cloud-down",
      expectedMissedDelta: 1,
    },
    {
      name: "skipped behind down:*",
      run: { status: "missed", skipped: { count: 3, firstAt: START + HOUR, lastAt: START + 3 * HOUR, behind: "down:sleep" } },
      expectedState: "missed",
      expectedReason: "computer-off",
      expectedMissedDelta: 3,
    },
    {
      name: "skipped behind restored:*",
      run: { status: "missed", skipped: { count: 1, firstAt: START + HOUR, lastAt: START + HOUR, behind: "restored:backup" } },
      expectedState: "skipped",
      expectedReason: "restored",
      expectedMissedDelta: 1,
    },
    {
      name: "skipped behind previous active run",
      run: { status: "missed", skipped: { count: 1, firstAt: START + HOUR, lastAt: START + HOUR, behind: "run-prev" } },
      expectedState: "skipped",
      expectedReason: "previous-run-active",
      expectedMissedDelta: 1,
    },
    {
      name: "missedTooLate with heldUp",
      run: { status: "missed", errorCode: "routines.server.missedTooLate", errorParams: { why: "routines.server.part.heldUp" } },
      expectedState: "skipped",
      expectedReason: "scheduler-late",
      expectedMissedDelta: 0,
    },
    {
      name: "missedOne with cloudDown",
      run: { status: "missed", errorCode: "routines.server.missedOne", errorParams: { why: "routines.server.part.cloudDown" } },
      expectedState: "missed",
      expectedReason: "cloud-down",
      expectedMissedDelta: 1,
    },
    {
      name: "missedMany with computerOff",
      run: { status: "missed", errorCode: "routines.server.missedMany", errorParams: { why: "routines.server.part.computerOff" } },
      expectedState: "missed",
      expectedReason: "computer-off",
      expectedMissedDelta: 1,
    },
    {
      name: "overLimit after start",
      run: { status: "failed", startedAt: START + HOUR + 1_000, errorCode: "routines.server.overLimit" },
      expectedState: "failed",
      expectedReason: "run-limit",
      expectedMissedDelta: 0,
    },
    {
      name: "restored errorCode",
      run: { status: "missed", errorCode: "routines.server.restored" },
      expectedState: "missed",
      expectedReason: "restored",
      expectedMissedDelta: 1,
    },
    {
      name: "superseded error",
      run: { status: "failed", startedAt: START + HOUR + 1_000, error: ROUTINE_SUPERSEDED },
      expectedState: "failed",
      expectedReason: "superseded",
      expectedMissedDelta: 0,
    },
    {
      name: "turn-gone in errorParams.failure",
      run: { status: "failed", startedAt: START + HOUR + 1_000, errorParams: { failure: `stopped: ${ROUTINE_TURN_GONE}` } },
      expectedState: "failed",
      expectedReason: "turn-gone",
      expectedMissedDelta: 0,
    },
    {
      name: "cancelled before start",
      run: { status: "cancelled" },
      expectedState: "skipped",
      expectedReason: "cancelled",
      expectedMissedDelta: 1,
    },
    {
      name: "cancelled after start",
      run: { status: "cancelled", startedAt: START + HOUR + 1_000 },
      expectedState: "failed",
      expectedReason: "cancelled",
      expectedMissedDelta: 0,
    },
    {
      name: "generic failed before start",
      run: { status: "failed", error: "could not launch" },
      expectedState: "missed",
      expectedReason: "not-started",
      expectedMissedDelta: 1,
    },
    {
      name: "generic failed after start",
      run: { status: "failed", startedAt: START + HOUR + 1_000, error: "boom" },
      expectedState: "failed",
      expectedReason: "failed",
      expectedMissedDelta: 0,
    },
  ];

  it.each(cases)("classifies $name", ({ run, expectedState, expectedReason, expectedMissedDelta }) => {
    const file = makeFile();
    const now = START + 5 * HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const row = makeRun({
      id: "run-case",
      scheduledFor: START + HOUR,
      finishedAt: START + 4 * HOUR,
      ...run,
    });

    occurrences.observe([makeRoutine()], [row])();
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: expectedState,
      reason: expectedReason,
    });
    expect(occurrences.counts.missed).toBe(expectedMissedDelta);
  });
});

describe("duplicate suppression and cross-process sync", () => {
  it("suppresses duplicates via decided and startedElsewhere, and reloads changes written by another process", () => {
    const file = makeFile();
    const now = START + 3 * HOUR;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const procA = new Occurrences(file, () => now, "host-a");
    const procB = new Occurrences(file, () => now, "host-b");
    const routine = makeRoutine();

    const spanRow = makeRun({
      id: "run-span",
      status: "missed",
      scheduledFor: START + HOUR,
      finishedAt: now,
      skipped: { count: 2, firstAt: START + HOUR, lastAt: START + 2 * HOUR, behind: "down:sleep" },
    });
    procA.observe([routine], [spanRow])();

    expect(procB.decided("routine-1", START + HOUR)).toBe(true);
    expect(procB.decided("routine-1", START + 2 * HOUR)).toBe(true);
    expect(procB.decided("routine-1", START + 3 * HOUR)).toBe(false);
    expect(procB.duplicates).toBe(2);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    const startedRow = makeRun({
      id: "run-live",
      scheduledFor: START + 3 * HOUR,
      status: "running",
      startedAt: now,
    });
    procA.observe([routine], [spanRow, startedRow])();

    expect(procB.startedElsewhere(makeRun({ id: "run-manual", manual: true, scheduledFor: START + 3 * HOUR }))).toBe(false);
    expect(procB.startedElsewhere(startedRow)).toBe(false);
    expect(procB.startedElsewhere(makeRun({ id: "run-other", scheduledFor: START + 3 * HOUR, status: "queued" }))).toBe(true);
    expect(procB.duplicates).toBe(3);
  });

  it("treats an unstarted active record whose row vanished from rowIds as unclaimed", () => {
    const file = makeFile();
    const now = START + HOUR;
    const procA = new Occurrences(file, () => now, "host-a");
    const procB = new Occurrences(file, () => now, "host-b");

    procA.observe([makeRoutine()], [makeRun({ id: "run-unclaimed", status: "queued", scheduledFor: START + HOUR })])();

    expect(procB.decided("routine-1", START + HOUR)).toBe(false);
    expect(procB.startedElsewhere(makeRun({ id: "run-fresh", status: "queued", scheduledFor: START + HOUR }))).toBe(false);
    expect(procB.duplicates).toBe(0);
  });
});

describe("leases, heartbeats, close, and retryAfterBoot", () => {
  it("acquires, renews without raising seq, releases on close, and gates another machine via retryAfterBoot", () => {
    const file = makeFile();
    let now = START + HOUR;
    const procA = new Occurrences(file, () => now, "host/a with spaces!");
    const routine = makeRoutine();

    expect(procA.beatDueAt()).toBeNull();

    const running = makeRun({ id: "run-1", status: "running", startedAt: now });
    procA.observe([routine], [running])();
    const record = procA.ledger.get("routine-1", START + HOUR);
    expect(record?.lease).toEqual({
      machine: "host-a-with-spaces-",
      boot: expect.any(String),
      until: now + LEASE_MS,
    });
    expect(procA.beatDueAt()).toBe(now + LEASE_BEAT_MS);

    const seqAfterStart = procA.ledger.seq;
    now += LEASE_BEAT_MS - 1;
    procA.beat();
    expect(procA.ledger.get("routine-1", START + HOUR)?.lease?.until).toBe(START + HOUR + LEASE_MS);
    expect(procA.ledger.seq).toBe(seqAfterStart);

    now += 1;
    procA.beat();
    const renewedUntil = now + LEASE_MS;
    expect(procA.ledger.get("routine-1", START + HOUR)?.lease?.until).toBe(renewedUntil);
    expect(procA.ledger.seq).toBe(seqAfterStart);
    expect(procA.beatDueAt()).toBe(now + LEASE_BEAT_MS);

    const sameMachine = new Occurrences(file, () => now, "host/a with spaces!");
    expect(sameMachine.retryAfterBoot({ id: "run-1" })).toBeUndefined();

    const otherMachine = new Occurrences(file, () => now, "host-b");
    expect(otherMachine.retryAfterBoot({ id: "run-1" })).toBe(renewedUntil + 1_000);

    now = renewedUntil;
    expect(otherMachine.retryAfterBoot({ id: "run-1" })).toBeUndefined();

    procA.close();
    expect(procA.beatDueAt()).toBeNull();
    expect(procA.ledger.seq).toBe(seqAfterStart);
    expect(new Occurrences(file, () => now, "host-b").ledger.ofRun("run-1")?.lease).toBeUndefined();
  });

  it("falls back to 'local' when sanitized machine name would be empty", () => {
    const file = makeFile();
    const now = START + HOUR;
    const occurrences = new Occurrences(file, () => now, "");
    occurrences.observe([makeRoutine()], [makeRun({ id: "run-1", status: "waiting", startedAt: now })])();
    expect(occurrences.ledger.ofRun("run-1")?.lease?.machine).toBe("local");
  });
});

describe("clock-skew trimming", () => {
  it("cuts future-dated unstarted spans to now, voids fully future records, and re-cuts when asked about an earlier occurrence", () => {
    const file = makeFile();
    let now = START + 3 * HOUR;
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const futureSpan = makeRun({
      id: "run-skew-span",
      status: "missed",
      scheduledFor: START + HOUR,
      finishedAt: START + 4 * HOUR,
      skipped: { count: 4, firstAt: START + HOUR, lastAt: START + 4 * HOUR, behind: "down:sleep" },
    });
    const fullyFuture = makeRun({
      id: "run-future-only",
      status: "missed",
      scheduledFor: START + 5 * HOUR,
      finishedAt: START + 5 * HOUR,
      errorCode: "routines.server.missedOne",
      errorParams: { why: "routines.server.part.computerOff" },
    });
    occurrences.observe([routine], [futureSpan, fullyFuture])();

    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      dueAt: START + HOUR,
      lastAt: START + 3 * HOUR,
      count: 3,
      cut: START + 3 * HOUR,
      endedAt: START + 3 * HOUR,
    });
    expect(occurrences.ledger.get("routine-1", START + 5 * HOUR)).toMatchObject({
      dueAt: START + 5 * HOUR,
      cut: START + 3 * HOUR,
      void: true,
    });
    expect(occurrences.counts.missed).toBe(3);

    expect(occurrences.decided("routine-1", START + 5 * HOUR)).toBe(false);
    expect(occurrences.decided("routine-1", START + 2 * HOUR)).toBe(false);
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      dueAt: START + HOUR,
      cut: START + 2 * HOUR - 1,
    });
    expect(occurrences.ledger.get("routine-1", START + HOUR)?.count).toBeUndefined();
    expect(occurrences.ledger.get("routine-1", START + HOUR)?.lastAt).toBeUndefined();
  });

  it("brings back a started record's future endedAt without voiding its occurrence key", () => {
    const file = makeFile();
    let now = START + 3 * HOUR;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const occurrences = new Occurrences(file, () => now, "host-a");
    const routine = makeRoutine();

    const completed = makeRun({
      id: "run-ran",
      status: "completed",
      scheduledFor: START + HOUR,
      startedAt: START + HOUR,
      finishedAt: START + 3 * HOUR,
    });
    occurrences.observe([routine], [completed])();

    now = START + 2 * HOUR;
    expect(occurrences.decided("routine-1", START + HOUR)).toBe(true);
    expect(occurrences.ledger.get("routine-1", START + HOUR)).toMatchObject({
      state: "ran",
      attempts: 1,
      endedAt: START + 2 * HOUR,
    });
    expect(occurrences.ledger.get("routine-1", START + HOUR)?.void).toBeUndefined();
  });
});

describe("degraded ledger handling and sequence()", () => {
  it("holds scheduled starts for UNRECORDED_START_PASSES when unwritable, then enters degraded mode and recovers on write", () => {
    const file = makeFile();
    const now = START + HOUR;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const occurrences = new Occurrences(file, () => now, "host-a");
    const scheduled = makeRun({ id: "run-1", status: "queued" });
    const manual = makeRun({ id: "run-m", status: "queued", manual: true });

    const writableSpy = vi.spyOn(occurrences.ledger, "writable").mockReturnValue(false);
    expect(occurrences.ready(manual)).toBe(true);

    for (let pass = 1; pass <= UNRECORDED_START_PASSES; pass += 1) {
      expect(occurrences.ready(scheduled)).toBe(false);
      expect(occurrences.degraded).toBe(false);
    }

    expect(occurrences.ready(scheduled)).toBe(true);
    expect(occurrences.degraded).toBe(true);
    expect(occurrences.ready(scheduled)).toBe(true);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    writableSpy.mockReturnValue(true);
    occurrences.observe([makeRoutine()], [scheduled])();
    expect(occurrences.degraded).toBe(false);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it("marks degraded if a starting write throws, without throwing to the caller, and raises sequence only when unreadable flips", () => {
    const file = makeFile();
    const now = START + HOUR;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const occurrences = new Occurrences(file, () => now, "host-a");

    const writeSpy = vi.spyOn(occurrences.ledger, "write").mockImplementationOnce(() => {
      throw new Error("ENOSPC");
    });

    const running = makeRun({ id: "run-1", status: "running", startedAt: now });
    expect(() => occurrences.observe([makeRoutine()], [running])).not.toThrow();
    expect(occurrences.degraded).toBe(true);
    expect(errorSpy).toHaveBeenCalled();

    writeSpy.mockRestore();
    const seq0 = occurrences.sequence(false);
    expect(occurrences.sequence(false)).toBe(seq0);

    const seq1 = occurrences.sequence(true);
    expect(seq1).toBe(seq0 + 1);
    expect(occurrences.sequence(true)).toBe(seq1);

    const seq2 = occurrences.sequence(false);
    expect(seq2).toBe(seq1 + 1);
  });
});
