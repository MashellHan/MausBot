import { hasHiddenRoutineBots, routineForViewer, routineRunVisible, routineVisible, type VisibleSet } from "../bot-visibility.ts";
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import { standInAmong } from "../host/stand-in-guard.ts";
import type { createTeamRoutines } from "../host/team-routines.ts";
import type { RequestAuth } from "../request-auth.ts";
import { routineModelRefusal, type RoutineModelChecks } from "../routine-input.ts";
import { routineLendRefusal } from "../routine-lending.ts";
import { routineRunLimits } from "../routine-run-limits.ts";
import { routineHistoryFor, routineRunsFor } from "../routine-run-window.ts";
import type { Routine, RoutineManager } from "../routines.ts";
import { PASS, type RouteHandler } from "./table.ts";

type RoutineAuthors = ReturnType<typeof createCloudRoutineAuthors>;

export interface RoutineRouteDeps {
  routines(): Pick<
    RoutineManager,
    "listRoutines" | "listRuns" | "occurrences" | "create" | "wakeHold" | "runNow" | "update" | "remove" | "markAllSeen" | "cancelRun" | "markSeen"
  > | null;
  visibleFor(auth: RequestAuth): VisibleSet;
  hiddenRoutineTarget(body: unknown, visible: VisibleSet): string | null;
  teamRoutines: Pick<ReturnType<typeof createTeamRoutines>, "bodyRefusal" | "justMe">;
  standIns(): Parameters<typeof standInAmong>[0];
  routineModelChecks: RoutineModelChecks;
  withRoutineWriter<T>(writer: string, work: () => T): T;
  actorKey(auth: RequestAuth): string;
  cloudHome: boolean;
  cloudTeam: boolean;
  cloudOwnerKey: string | null;
  cloudOwnerSession(auth: RequestAuth): boolean;
  cloudOwnerPerson(person: string): boolean;
  ownerOrAdmin(auth: RequestAuth): boolean;
  ownHomeOwner?(auth: RequestAuth): boolean;
  routineLending?(): boolean;
  cloudRoutineAuthors: Pick<RoutineAuthors, "record" | "wrote" | "writer" | "recorded" | "authored" | "forget" | "remove"> | null;
  phoneRoutineAuthors: Pick<RoutineAuthors, "record" | "authored" | "remove"> | null;
  phoneRoutineEdited(auth: RequestAuth, routine: Routine, ownersAgain: boolean): void;
  moveFrozen(): boolean;
  /** Bots of this place are at work now (server/bots-working.ts). */
  botsWorking(): boolean;
  ownerStartedRoutineRuns: Set<string>;
}

export function createRoutineRoutes(deps: RoutineRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const routines = deps.routines();
    if (!routines) return PASS;

    const visible = deps.visibleFor(auth);
    const routineBodyRefusal = (body: unknown, existing?: Routine): { status: number; error: string } | null => {
      // Every bot a routine runs for passes the checks its first bot does.
      const named = (body as { botIds?: unknown } | null)?.botIds;
      // Trimmed as cleanRoutineBots stores them; a hidden extra bot is refused before any stand-in detail.
      const others = (Array.isArray(named) ? named : []).map((botId: unknown) => ({ botId: typeof botId === "string" ? botId.trim() : botId }));
      const hiddenOther = others.map((one) => deps.hiddenRoutineTarget(one, visible)).find(Boolean);
      if (hiddenOther) return { status: 404, error: hiddenOther };
      const hidden = deps.hiddenRoutineTarget(body, visible);
      const notYours = [body, ...others].map((one) => deps.teamRoutines.bodyRefusal(auth, one)).find(Boolean);
      const elsewhere = standInAmong(deps.standIns(), [(body as { botId?: unknown } | null)?.botId, ...others.map((one) => one.botId)]);
      if (elsewhere) return { status: 409, error: elsewhere.error };
      return hidden ? { status: 404, error: hidden } : notYours ?? routineLendRefusal(body, existing, deps.ownHomeOwner?.(auth) ?? false, deps.routineLending?.() ?? false) ?? routineModelRefusal(body, deps.routineModelChecks, existing);
    };

    if (path === "/api/routines" && method === "GET") {
      return json(res, 200, {
        routines: routines.listRoutines().filter((routine) => routineVisible(routine, visible)).map((routine) => routineForViewer(routine, visible)),
        runs: routineRunsFor((from, to) => routines.listRuns(from, to), url.searchParams).filter((run) => routineRunVisible(run, visible)),
        ...routineHistoryFor(routines, url.searchParams, (routine) => routineVisible(routine, visible)),
        runLimits: routineRunLimits(),
      });
    }
    if (path === "/api/routines" && method === "POST") {
      const body = await readBody(req);
      const refused = routineBodyRefusal(body);
      if (refused) return json(res, refused.status, { error: refused.error });
      const writer = auth.kind === "session" ? deps.actorKey(auth) : CLOUD_NOBODY_KEY;
      const routine = deps.withRoutineWriter(writer, () => routines.create(deps.teamRoutines.justMe(auth, body)));
      if (deps.cloudRoutineAuthors && deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.record(routine.id, routine);
      deps.cloudRoutineAuthors?.wrote(routine.id, writer);
      if (deps.ownerOrAdmin(auth)) deps.phoneRoutineAuthors?.record(routine.id, routine);
      return json(res, 201, { routine });
    }

    if (path === "/api/routines/wake" && method === "GET") {
      return json(res, 200, deps.moveFrozen() ? { hold: false } : deps.botsWorking() ? { hold: true, reason: "running" } : routines.wakeHold());
    }
    const routineById = (id: string) => routines.listRoutines().find((candidate) => candidate.id === id);
    const readOnly = (routine: Routine | undefined) => routine && hasHiddenRoutineBots(routine, visible);
    const refuseChange = () => json(res, 403, { error: "This routine is read-only." });

    let routineMatch = path.match(/^\/api\/routines\/([\w-]+)\/run$/);
    if (routineMatch && method === "POST") {
      if (readOnly(routineById(routineMatch[1]!))) return refuseChange();
      const run = routines.runNow(routineMatch[1]!);
      if (run && (deps.cloudHome ? deps.cloudOwnerSession(auth) : deps.ownerOrAdmin(auth))) {
        if (deps.ownerStartedRoutineRuns.size >= 2_000) {
          deps.ownerStartedRoutineRuns.delete(deps.ownerStartedRoutineRuns.values().next().value!);
        }
        deps.ownerStartedRoutineRuns.add(run.id);
      }
      return run ? json(res, 201, { run }) : json(res, 404, { error: "no such routine" });
    }

    routineMatch = path.match(/^\/api\/routines\/([\w-]+)$/);
    if (routineMatch && method === "PATCH") {
      const routineId = routineMatch[1]!;
      const body = await readBody(req);
      const before = routineById(routineId);
      if (readOnly(before)) return refuseChange();
      const refused = routineBodyRefusal(body, before);
      if (refused) return json(res, refused.status, { error: refused.error });
      const authors = deps.cloudRoutineAuthors ?? deps.phoneRoutineAuthors;
      const wasOwners = Boolean(before && authors?.authored(before.id, before));
      const previous = deps.cloudRoutineAuthors?.writer(routineId);
      // Security invariant: a fingerprint mismatch means someone else changed what the routine runs; only the owner rewriting its instructions renews it.
      const ownerWriterOnly = deps.cloudOwnerKey !== null && previous === deps.cloudOwnerKey && !deps.cloudRoutineAuthors?.recorded(routineId);
      const promptEdited = Boolean(body && typeof body === "object" && "prompt" in body);
      const ownerAuthors = deps.cloudOwnerSession(auth) && (wasOwners || ownerWriterOnly || promptEdited);
      const writer = ownerAuthors && deps.cloudOwnerKey ? deps.cloudOwnerKey
        : previous === CLOUD_OUTSIDE_KEY && !promptEdited ? previous
        : auth.kind === "session" && (!deps.cloudOwnerSession(auth) || (deps.cloudTeam && previous === CLOUD_OUTSIDE_KEY)) ? deps.actorKey(auth)
          : previous && !deps.cloudOwnerPerson(previous) ? previous : CLOUD_NOBODY_KEY;
      const routine = deps.withRoutineWriter(writer, () => routines.update(routineId, deps.teamRoutines.justMe(auth, body, routineId)));
      if (routine) deps.phoneRoutineEdited(auth, routine, wasOwners || promptEdited);
      if (routine && deps.cloudRoutineAuthors) {
        if (!deps.cloudOwnerSession(auth)) deps.cloudRoutineAuthors.forget(routine.id);
        else if (ownerAuthors) deps.cloudRoutineAuthors.record(routine.id, routine);
        deps.cloudRoutineAuthors.wrote(routine.id, writer);
      }
      return routine ? json(res, 200, { routine }) : json(res, 404, { error: "no such routine" });
    }

    if (routineMatch && method === "DELETE") {
      const routineId = routineMatch[1]!;
      if (readOnly(routineById(routineId))) return refuseChange();
      const removed = routines.remove(routineId);
      if (removed) (deps.cloudRoutineAuthors ?? deps.phoneRoutineAuthors)?.remove(routineId);
      return removed ? json(res, 200, { ok: true }) : json(res, 404, { error: "no such routine" });
    }

    if (path === "/api/routine-runs/seen-all" && method === "POST") {
      return json(res, 200, { runs: routines.markAllSeen((run) => routineVisible(run, visible)) });
    }

    const runMatch = path.match(/^\/api\/routine-runs\/([\w-]+)\/(cancel|seen)$/);
    if (runMatch && method === "POST") {
      if (runMatch[2] === "cancel") {
        const saved = routines.listRuns().find((candidate) => candidate.id === runMatch[1]!);
        if (saved && readOnly(routineById(saved.routineId))) return refuseChange();
      }
      const run = runMatch[2] === "cancel"
        ? await routines.cancelRun(runMatch[1]!)
        : routines.markSeen(runMatch[1]!);
      return run ? json(res, 200, { run }) : json(res, 404, { error: "no such active run" });
    }

    return PASS;
  };
}
