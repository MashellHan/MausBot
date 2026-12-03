import { isRoutineProblemRun } from "../shared/routines.ts";
import type { Occurrence } from "./routine-ledger.ts";
import type { Routine, RoutineRun } from "./routines.ts";

/** However old they are, each automation keeps at least this many of its newest runs in the app's window. */
export const NEWEST_RUNS_PER_AUTOMATION = 5;

const ACTIVE = new Set<RoutineRun["status"]>(["queued", "running", "waiting"]);

/** The runs the app loads at start (`GET /api/routines?since=`): those scheduled since `since`, and, whatever their age,
 * every unfinished run, every failed or missed run not yet seen, and each automation's newest runs back to its newest
 * settled run that was no problem, so its status, its run of failures and its latest runs read as with every run loaded.
 * `newestFirst` is ordered by scheduledFor, newest first. */
export function appRunWindow(newestFirst: readonly RoutineRun[], since: number): RoutineRun[] {
  const reach = new Map<string, { count: number; settled: boolean }>();
  return newestFirst.filter((run) => {
    const own = reach.get(run.routineId) ?? { count: 0, settled: false };
    reach.set(run.routineId, own);
    const reached = own.count < NEWEST_RUNS_PER_AUTOMATION || !own.settled;
    own.count += 1;
    if (run.status !== "cancelled" && !ACTIVE.has(run.status) && !isRoutineProblemRun(run)) own.settled = true;
    return reached || run.scheduledFor >= since || ACTIVE.has(run.status) || (isRoutineProblemRun(run) && !run.seenAt);
  });
}

/** `since` asks for the app's window; `from` and `to` for exactly the runs scheduled in that range; `thread` for the
 * runs that worked in one conversation; nothing, for every run. `compact=1` omits large prompt copies and trims long
 * outputs so mobile PWA hydration stays within iOS WebKit's tight memory budget. */
export function routineRunsFor(listRuns: (from?: number, to?: number) => RoutineRun[], query: URLSearchParams): RoutineRun[] {
  const time = (name: string) => {
    const raw = query.get(name);
    const value = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const since = time("since"), thread = query.get("thread");
  const compact = query.get("compact") === "1";
  const selected = thread
    ? listRuns().filter((run) => run.threadId === thread)
    : since === undefined
      ? listRuns(time("from"), time("to"))
      : appRunWindow(listRuns(), since);
  if (!compact) return selected;
  const bounded = selected.length > 80
    ? (() => {
        const active = selected.filter((run) => ACTIVE.has(run.status));
        const kept = new Set(active.map((run) => run.id));
        const rest = selected.filter((run) => !kept.has(run.id)).slice(0, Math.max(0, 80 - active.length));
        return [...active, ...rest];
      })()
    : selected;
  return bounded.map((run) => {
    const { prompt: _prompt, ...rest } = run;
    if (typeof rest.output === "string" && rest.output.length > 600) {
      return { ...rest, output: `${rest.output.slice(0, 600)}…` };
    }
    return rest as RoutineRun;
  });
}

/** A scheduled occurrence as the app reads it: when it was due, how it ended and why, how often it started, and its run rows. */
export type RoutineOccurrence = Omit<Occurrence, "routineId" | "lastStartAt" | "lease">;

/** `history` names one routine: its scheduled occurrences from the ledger, newest first, beside the runs. Nothing for a
 * routine the asker may not see, or when no routine is named. */
export function routineHistoryFor(manager: { listRoutines(): Routine[]; occurrences(routineId: string): Occurrence[] }, query: URLSearchParams,
  visible: (routine: Routine) => boolean): { occurrences?: RoutineOccurrence[] } {
  const routine = manager.listRoutines().find((candidate) => candidate.id === query.get("history"));
  if (!routine || !visible(routine)) return {};
  return { occurrences: manager.occurrences(routine.id).map(({ routineId: _routineId, lastStartAt: _lastStartAt, lease: _lease, ...occurrence }) => occurrence) };
}
