// Cumulative elapsed timer helpers for task progress cards. All timestamps must come from real
// server/task fields; missing or invalid timestamps return null instead of fabricating a start time.
import type { HandoffStatusLine } from "../../shared/handoff-status";

export type WorkerTimerState = "working" | "waiting" | "queued" | "done" | "failed" | "cancelled";

export interface WorkerTimingInput {
  state: WorkerTimerState;
  handoff?: Pick<HandoffStatusLine, "state" | "startedAt" | "endedAt" | "at">;
  turnStartedAt?: number;
  openedAt?: number;
  endedAt?: number;
}

export interface ResolvedWorkerTiming {
  startedAt: number;
  endedAt?: number;
  frozen: boolean;
}

export function isValidEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Formats elapsed milliseconds as `MM:SS` under one hour (e.g. `00:05`, `12:34`) and `H:MM:SS` at
 * or above one hour (e.g. `1:02:34`). Non-finite or negative values clamp to `00:00`. */
export function formatTaskElapsedClock(ms: number): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function isTerminalWorkerState(state: WorkerTimerState): boolean {
  return state === "done" || state === "failed" || state === "cancelled";
}

/** Resolves real task start/end timestamps without inventing `Date.now()`. Returns null when no
 * valid server start timestamp exists or when a terminal worker has no real end timestamp. */
export function resolveWorkerTiming(worker: WorkerTimingInput): ResolvedWorkerTiming | null {
  const startedAt = isValidEpochMs(worker.handoff?.startedAt)
    ? worker.handoff.startedAt
    : isValidEpochMs(worker.turnStartedAt)
      ? worker.turnStartedAt
      : isValidEpochMs(worker.openedAt)
        ? worker.openedAt
        : null;
  if (startedAt === null) return null;

  const terminal = isTerminalWorkerState(worker.state)
    || worker.handoff?.state === "done"
    || worker.handoff?.state === "failed";
  if (!terminal) return { startedAt, frozen: false };

  const rawEnd = isValidEpochMs(worker.handoff?.endedAt)
    ? worker.handoff.endedAt
    : isValidEpochMs(worker.endedAt)
      ? worker.endedAt
      : worker.handoff && (worker.handoff.state === "done" || worker.handoff.state === "failed") && isValidEpochMs(worker.handoff.at)
        ? worker.handoff.at
        : null;
  if (rawEnd === null) return null;
  const endedAt = Math.max(startedAt, rawEnd);
  return { startedAt, endedAt, frozen: true };
}

/** Computes displayed elapsed ms for a resolved worker timing at `now`. */
export function elapsedMsForWorker(timing: ResolvedWorkerTiming, now: number): number {
  const end = timing.frozen && timing.endedAt !== undefined ? timing.endedAt : now;
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, end - timing.startedAt);
}
