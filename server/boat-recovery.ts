// A cloud computer that stopped answering: waited for while the provider is still restoring its disk, restarted once, then
// replaced (its deletion frees the plan's place, and the next use creates a new one) or, with automatic replacement off,
// left for the person. A bot's computer that keeps not waking is replaced the same way (within WAKE_REPLACEMENTS) and
// recreated for the turn or routine run. The bot and the person are told once. Nothing here asks the person anything.
import { join } from "node:path";

import * as boat from "./boat.ts";
import { BOAT_DELETING, BOAT_DELETION_FINISHED, getBoatDeletion } from "./boat-delete-journal.ts";
import { boatHealth, DEAD_COMPUTER, stalledProbe, type BoatHealth } from "./boat-health.ts";
import { boatReadiness, boatSignals, readBoat, READY_WAIT, type BoatReadiness } from "./boat-ready.ts";
import { createReplacements } from "./boat-replacements.ts";
import { createWakeHealing, movedOn, wakeReplaceLimited, type WakeHealAsker, type WakeHealingDeps } from "./boat-wake-heal.ts";
import { cloudComputerCounters } from "./cloud-computer-counters.ts";
import { eventLoopStalls } from "./event-loop-stalls.ts";
import { cloudFailureOf } from "./boat-limit.ts";
import { DATA_DIR, type AppConfig } from "./config.ts";
import type { MissRecord } from "./host/cloud-computer-lifecycle.ts";
import {
  CLOUD_COMPUTER_CAPPED, CLOUD_COMPUTER_DEAD_WAITING, CLOUD_COMPUTER_NEEDS_PERSON, CLOUD_COMPUTER_NOT_RESPONDING, CLOUD_COMPUTER_REPLACED,
  CLOUD_COMPUTER_REPLACED_BY_PERSON, CLOUD_COMPUTER_RESTARTED, CLOUD_COMPUTER_RESTARTING, CLOUD_COMPUTER_RESTARTING_UNANSWERED, CLOUD_COMPUTER_RESTORING,
  CLOUD_COMPUTER_STILL_RESTORING, CLOUD_COMPUTER_TEAM_NOT_RESPONDING, CLOUD_COMPUTER_UNREACHABLE, recoveryUnderWay,
  type CloudComputerPersonLine, type CloudComputerRecovery, type CloudComputerRecoveryState,
} from "../shared/cloud-computer-recovery.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const STOP_WAIT_MS = 90_000;
const WAKE_BUDGET_MS = 120_000;
const POLL_MS = 2_500;
/** A restart or replacement no longer running after this long has ended where the next start picks it up. */
const STALE_MS = 15 * 60_000;
/** How often a computer that is waited on before a restart (a disk restore, too short a silence, an unread state) is looked at again. */
const RECHECK_MS = 30_000;
/** With no other computer to compare against, a silent one is restarted only after this long without one answer. */
const SOLO_SILENCE_MS = 5 * 60_000;
/** A restart the person asked for answers the panel within this, however long the disk takes. */
const MANUAL_ANSWER_WAIT_MS = 3 * 60_000;
const READY = new Set(["idle", "ready", "running"]);

/** Whether a dead computer is deleted and replaced without the person. Off unless OMB_CLOUD_COMPUTER_AUTO_REPLACE is "1" or
 * config.json has `"features": {"cloudComputerAutoReplace": true}`; the environment, "1" or "0", wins. Off by default until
 * the provider confirms that deleting a computer whose host is unreachable is safe for the rest of the account. */
export function cloudComputerAutoReplace(cfg: Pick<AppConfig, "features">, env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.OMB_CLOUD_COMPUTER_AUTO_REPLACE?.trim();
  if (override === "1") return true;
  if (override === "0") return false;
  return cfg.features?.cloudComputerAutoReplace === true;
}

export interface WakeTimeoutContext {
  turn?: { threadId: string; generation: string };
  onRestarting?(): void;
  onReplacing?(): void;
}

export type WakeTimeoutOutcome = { kind: "answers" | "replaced" | "gone" } | { kind: "kept"; why: string };

export interface BoatRecoveryDeps {
  cfg(): AppConfig;
  /** Posts the person's line: in a bot's chat and Inbox, or for a team's computer where its admins see it (the Team map). */
  tell(owner: string, line: CloudComputerPersonLine): void;
  changed?(owner: string): void;
  log(line: string): void;
  /** Takes the owner's lifecycle lane while replacing a computer that never wakes; throws when it is already being changed. */
  claim?(owner: string): () => void;
  /** A turn other than `asking` is running on this bot now: never replace its computer from under it. */
  turnRunning?(owner: string, asking?: { threadId: string; generation: string }): boolean;
  /** Only a bot's own computer is ever restarted or deleted by itself; a team's shared one is only reported. */
  eligible?(owner: string): boolean;
  /** A person is driving or viewing this owner's desktop now. */
  personActive?(owner: string): boolean;
  /** Another bot's turn (not `asking`) holds this computer or machine now. */
  usedByOther?(owner: string, boxId: string, asking?: { threadId: string; generation: string }): boolean;
  /** A replacement computer was created for this owner (arms idle timer and fresh-wake wait). */
  created?(owner: string, boxId: string): void;
  /** Drops the lifecycle owner's wake-miss record for a computer that was replaced or is gone. */
  forgetWakes?(boxId: string): void;
  /** Lifecycle owner's wake-miss record, used by boat-wake-heal.ts to decide replaceIfStuck. */
  wakes?: WakeHealingDeps["lifecycle"];
  /** A turn's start is waiting on this computer to answer. */
  turnWaiting?(boxId: string): boolean;
  file?: string;
  now?: () => number;
  health?: BoatHealth;
  pollMs?: number;
  autoReplace?: () => boolean;
  readiness?: Pick<BoatReadiness, "awaitAnswer">;
  /** The provider's sandbox object, for its state and what it says about a disk restore; null when it could not be read. */
  read?(cfg: AppConfig, boxId: string): Promise<unknown>;
  recheckMs?: number;
  /** This process's event loop stalled between the two times. */
  stalled?(from: number, to: number): boolean;
}

/** Why a computer that is not answering was left as it is, for a run that waited on it. */
export type RecoveryVerdict = "restart-failed" | "person-busy" | "restart-limited" | "shared";

type Dead = { boxId: string; name: string };
type ReplaceOutcome = "confirmed" | "pending" | "kept" | "held" | "waiting" | "capped" | "failed";
const kept = (why: string): WakeTimeoutOutcome => ({ kind: "kept", why });

export function createBoatRecovery(deps: BoatRecoveryDeps) {
  const health = deps.health ?? boatHealth;
  const now = deps.now ?? Date.now;
  const file = deps.file ?? join(DATA_DIR, "boat-replacements.json");
  const pollMs = deps.pollMs ?? POLL_MS;
  const autoReplace = deps.autoReplace ?? (() => cloudComputerAutoReplace(deps.cfg()));
  const eligible = (owner: string) => deps.eligible?.(owner) ?? true;
  const readiness = deps.readiness ?? boatReadiness;
  const read = deps.read ?? readBoat;
  const stalls = deps.stalled ? null : eventLoopStalls();
  const stalled = deps.stalled ?? ((from: number, to: number) => stalls!.stalledBetween(from, to));
  /** When each computer was first seen not answering with its disk still being restored. */
  const restoringSince = new Map<string, number>();
  const recheckMs = deps.recheckMs ?? RECHECK_MS;
  const verdicts = new Map<string, { boxId: string; why: RecoveryVerdict; at: number }>();
  const judge = (owner: string, boxId: string, why: RecoveryVerdict) => verdicts.set(owner, { boxId, why, at: now() });
  const states = new Map<string, CloudComputerRecovery & { boxId: string }>();
  const lanes = new Map<string, Promise<unknown>>();
  const restarts = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const retired = new Set<string>();
  /** Lines already told about a computer still not answering, so a long outage is reported once. */
  const told = new Map<string, Set<CloudComputerPersonLine>>();
  const restartedOwners = new Set<string>();
  const restartToldAt = new Map<string, number>();
  /** When the provider's `error` was first seen for each computer. */
  const errorSeen = new Map<string, number>();
  let lastAutoRestartAt = -Infinity;
  let closed = false;

  const records = createReplacements({ file, now, log: deps.log });
  /** The replacements of computers that never woke now under way, by owner; each resolves once it ended. */
  const replacing = new Map<string, Promise<void>>();

  const set = (owner: string, boxId: string, state: CloudComputerRecoveryState, manual = false) => {
    states.set(owner, { state, at: now(), boxId, ...(manual ? { manual: true as const } : {}) });
    deps.changed?.(owner);
  };
  const clear = (owner: string, boxId: string) => {
    if (verdicts.get(owner)?.boxId === boxId) verdicts.delete(owner);
    restoringSince.delete(boxId);
    told.delete(boxId);
    errorSeen.delete(boxId);
    if (states.get(owner)?.boxId !== boxId) return;
    states.delete(owner);
    deps.changed?.(owner);
  };
  const tellOnce = (owner: string, boxId: string, state: CloudComputerRecoveryState, line: CloudComputerPersonLine) => {
    set(owner, boxId, state);
    const lines = told.get(boxId) ?? new Set<CloudComputerPersonLine>();
    told.set(boxId, lines);
    if (lines.has(line)) return;
    lines.add(line);
    deps.tell(owner, line);
  };
  const needsPerson = (owner: string, boxId: string) => {
    if (!eligible(owner)) judge(owner, boxId, "shared");
    tellOnce(owner, boxId, "needs-person", eligible(owner) ? "needsPerson" : "teamNotResponding");
  };
  const personBusy = (owner: string, boxId: string) =>
    deps.personActive?.(owner) === true || health.personUsedWithin(boxId, DEAD_COMPUTER.personGraceMs);
  /** The provider's `error`, seen now: true once it was also seen at least DEAD_COMPUTER.deadConfirmMs earlier. */
  const deadConfirmed = (boxId: string) => {
    const first = errorSeen.get(boxId);
    if (first === undefined) errorSeen.set(boxId, now());
    return first !== undefined && now() - first >= DEAD_COMPUTER.deadConfirmMs;
  };

  /** One recovery at a time per owner, in the order asked. */
  function lane<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const started = (lanes.get(owner) ?? Promise.resolve()).catch(() => undefined).then(work);
    const settled = started.finally(() => { if (lanes.get(owner) === settled) lanes.delete(owner); });
    lanes.set(owner, settled);
    return started;
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function restart(owner: string, boxId: string, manual = false): Promise<"answers" | "no-answer" | "refused"> {
    const cfg = deps.cfg();
    set(owner, boxId, "restarting", manual);
    restarts.set(boxId, now());
    const started = now();
    try {
      const stopped = await boat.boatFetch(cfg, `/sandboxes/${boxId}/stop`, { method: "POST", signal: AbortSignal.timeout(30_000) });
      await stopped.body?.cancel().catch(() => undefined);
      if (!stopped.ok && stopped.status !== 409) return "refused";
    } catch {
      return "refused";
    }
    for (const deadline = Date.now() + STOP_WAIT_MS; Date.now() < deadline && !closed;) {
      const seen = await boat.inspectBoatIdentity(cfg, boxId);
      const state = seen.identity?.state;
      if (seen.available && (!seen.identity || state === "error" || (state && boat.SLEEPING_BOAT_STATES.has(state) && state !== "archiving"))) break;
      await wait(pollMs);
    }
    const woken = await boat.readyBoat(cfg, owner, WAKE_BUDGET_MS).catch(() => null);
    if (!woken || woken.id !== boxId) return "no-answer";
    // The provider reports a resumed computer ready before it answers, so one probe right after the resume proves nothing.
    const answer = await readiness.awaitAnswer(cfg, boxId, { woke: true, ...(manual ? { deadline: now() + MANUAL_ANSWER_WAIT_MS } : {}) });
    cloudComputerCounters.count(boxId, "restarts", now() - started);
    if (!answer.ok) return "no-answer";
    health.answered(boxId);
    return "answers";
  }

  const listWorks = async (cfg: AppConfig) => {
    try {
      const listed = await boat.boatFetch(cfg, "/sandboxes?limit=1", { signal: AbortSignal.timeout(20_000) });
      await listed.body?.cancel().catch(() => undefined);
      return listed.ok;
    } catch {
      return false;
    }
  };

  function unreachable(owner: string, boxId: string): void {
    tellOnce(owner, boxId, "unreachable", "unreachable");
    deps.log(`cloud computer ${owner}: ${boxId} is not responding, and the provider can't be shown to be up; nothing was deleted`);
  }

  /** `dead` is the provider's word that the machine is gone; otherwise this computer only stopped answering. */
  async function replace(owner: string, target: Dead, opts: { manual?: boolean; dead?: boolean; wake?: boolean; onReplacing?: () => void } = {}): Promise<ReplaceOutcome> {
    const cfg = deps.cfg();
    const recorded = records.current(target.boxId);
    // Only a delete already fenced on disk is finished without asking again.
    const fenced = Boolean(recorded && getBoatDeletion(target.boxId));
    if (!opts.manual) {
      if (!eligible(owner)) { needsPerson(owner, target.boxId); return "held"; }
      if (records.unreadable()) { needsPerson(owner, target.boxId); return "held"; }
      if (!fenced && !opts.wake && health.answeredWithin(target.boxId, DEAD_COMPUTER.answeredGraceMs)) { clear(owner, target.boxId); return "kept"; }
      if (!autoReplace()) {
        needsPerson(owner, target.boxId);
        deps.log(`cloud computer ${owner}: ${target.boxId} is ${opts.dead ? "dead" : opts.wake ? "not waking" : "not responding"}; automatic replacement is off, so it waits for the person`);
        return "held";
      }
      if (!fenced) {
        if (personBusy(owner, target.boxId)) { needsPerson(owner, target.boxId); return "held"; }
        if (opts.dead && !deadConfirmed(target.boxId)) { needsPerson(owner, target.boxId); return "waiting"; }
        if (!opts.wake && !(await listWorks(cfg))) { unreachable(owner, target.boxId); return "held"; }
        const automatic = records.all().filter((entry) => !entry.manual && !entry.unchanged && entry.boxId !== target.boxId && now() - entry.at < HOUR_MS);
        if (automatic.filter((entry) => entry.owner === owner).length >= DEAD_COMPUTER.replacementsPerHour) {
          tellOnce(owner, target.boxId, "capped", "capped");
          deps.log(`cloud computer ${owner}: ${target.boxId} was already replaced in the last hour; left as it is`);
          return "capped";
        }
        if (automatic.length >= DEAD_COMPUTER.installationDeletesPerHour) {
          needsPerson(owner, target.boxId);
          deps.log(`cloud computer ${owner}: ${target.boxId} left for the person: this installation already deleted a computer by itself in the last hour`);
          return "held";
        }
      }
    }
    set(owner, target.boxId, "replacing", opts.manual);
    opts.onReplacing?.();
    if (!recorded) records.put({ owner, boxId: target.boxId, at: now(), ...(opts.manual ? { manual: true as const } : {}), ...(opts.wake ? { wake: true as const } : {}) });
    retired.add(target.boxId);
    let outcome: ReplaceOutcome;
    try {
      const deleted = await boat.requestRecordedBoatDeletion(cfg, { boxId: target.boxId, name: target.name, ownerBotId: owner });
      outcome = deleted === "confirmed" ? "confirmed" : "pending";
    } catch (error) {
      deps.log(`cloud computer ${owner}: deleting ${target.boxId} was not confirmed; its next start finishes it: ${error instanceof Error ? error.message : String(error)}`);
      outcome = "failed";
    }
    boat.forgetBoatId(target.boxId);
    health.forget(target.boxId);
    if (outcome === "failed") {
      if (!getBoatDeletion(target.boxId)) {
        retired.delete(target.boxId);
        if (opts.wake) records.update(target.boxId, { unchanged: true, refusedAt: now() });
      }
      return outcome;
    }
    set(owner, target.boxId, "replaced", opts.manual);
    if (!opts.manual) {
      deps.tell(owner, "replaced");
      records.update(target.boxId, { toldPerson: true });
    }
    deps.log(`cloud computer ${owner}: replaced ${target.boxId} (${opts.manual ? "asked for" : opts.dead ? "the provider reports it in error" : opts.wake ? "never woke" : "not responding"})`);
    return outcome;
  }

  /** A bot's own computer that keeps not waking (boat-wake-heal.ts decided so, `why`, on its waits, the `last` of them):
   * replaced through the existing delete+recreate path within every automatic replacement guard and WAKE_REPLACEMENTS,
   * and only while the provider still reports it asleep as that wait left it. `kept` says why not, for the operators' log. */
  async function neverWakes(owner: string, boxId: string, ctx: WakeHealAsker & { why: string; last?: MissRecord }): Promise<WakeTimeoutOutcome> {
    if (!eligible(owner)) return kept("a team's shared computer is never replaced by itself");
    // A new computer on a person's own provider key would be made, and paid, on their own account: never by itself.
    if (boat.boatAccount(deps.cfg())?.included !== true) return kept("a computer on the person's own provider key is never replaced by itself for not waking");
    if (records.unreadable()) return kept("the record of earlier replacements could not be read");
    const refused = () => !autoReplace() ? "automatic replacement is off"
      : ctx.signal?.aborted ? "the run that asked for it was stopped"
      : personBusy(owner, boxId) || deps.usedByOther?.(owner, boxId, ctx.turn) === true || deps.turnRunning?.(owner, ctx.turn) === true ? "a person or a turn is using it"
      : wakeReplaceLimited(records.all(), owner, boxId, now());
    const early = refused();
    if (early) return kept(early);
    let release: () => void;
    try { release = deps.claim?.(owner) ?? (() => {}); } catch { return kept("it is being changed"); }
    let ended = () => {};
    replacing.set(owner, new Promise((resolve) => { ended = resolve; }));
    try {
      const cfg = deps.cfg();
      if (!(await listWorks(cfg))) return kept("the provider's list does not answer");
      const seen = await boat.inspectBoatIdentity(cfg, boxId);
      if (!seen.available) return kept("its state could not be read");
      if (!seen.identity || !(await boat.boatNameMatchesBot(owner, seen.identity.name))) return { kind: "gone" };
      const moved = movedOn(await read(cfg, boxId), boxId, ctx.last);
      if (moved) return moved;
      const late = refused();
      if (late) return kept(late);
      deps.log(`cloud computer ${owner}: ${boxId} did not wake (${ctx.why}); replacing it with a new one`);
      const outcome = await replace(owner, seen.identity, { wake: true, onReplacing: ctx.onReplacing });
      if (outcome !== "confirmed" && outcome !== "pending") return kept(`it was not replaced (${outcome})`);
      if (outcome === "confirmed") {
        try {
          const made = await boat.provisionBoat(cfg, owner, owner);
          if (typeof made?.boxId === "string") deps.created?.(owner, made.boxId);
        } catch (error) {
          deps.log(`cloud computer ${owner}: deleted stuck ${boxId}, and the next start will finish creating the new one: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { kind: "replaced" };
    } finally {
      replacing.delete(owner);
      release();
      ended();
    }
  }

  /** A fresh probe that got no answer, with the provider's list working; false when that is not so (the outcome is
   * reported). `witness`: before a delete, another computer of this installation must have answered as well. A restart
   * keeps the files, so the provider's own list answering is enough for it: an installation with one computer in use has
   * no witness, and would otherwise never be restarted. */
  async function stillDown(owner: string, boxId: string, cfg: AppConfig, witness = true): Promise<{ down: boolean } | null> {
    const sent = now();
    const probe = await boat.probeBoat(cfg, boxId);
    if (probe !== false) {
      if (probe) health.answered(boxId);
      clear(owner, boxId);
      return { down: false };
    }
    const sample = { elapsedMs: now() - sent, timeoutMs: DEAD_COMPUTER.probeTimeoutMs };
    if (stalledProbe(sample) || stalled(sent, now())) {
      deps.log(`cloud computer ${owner}: ${boxId} probe was held up here; recovery waits before deciding`);
      return null;
    }
    if (!(await listWorks(cfg))) { unreachable(owner, boxId); return { down: false }; }
    // An installation whose other computers do not answer either cannot tell a dead machine from its own outage.
    if (witness && !health.otherAnsweredWithin(boxId, DEAD_COMPUTER.witnessMs)) { needsPerson(owner, boxId); return { down: false }; }
    return { down: true };
  }

  /** After the restart: replaced once the provider says the machine is gone, or after DEAD_COMPUTER.replaceAfterMs of no
   * answers while another computer of this installation answers (else the provider itself may be down). */
  async function decide(owner: string, boxId: string): Promise<void> {
    timers.delete(owner);
    const cfg = deps.cfg();
    const since = health.notRespondingSince(boxId);
    const seen = await boat.inspectBoatIdentity(cfg, boxId);
    if (!seen.available) return unreachable(owner, boxId);
    if (!seen.identity || !(await boat.boatNameMatchesBot(owner, seen.identity.name))) return clear(owner, boxId);
    if (seen.identity.state === "error") return void await replace(owner, seen.identity, { dead: true });
    if (since === null || !READY.has(seen.identity.state)) return clear(owner, boxId);
    const left = since + DEAD_COMPUTER.replaceAfterMs - now();
    if (left > 0) {
      set(owner, boxId, "not-responding");
      const timer = setTimeout(() => void lane(owner, () => decide(owner, boxId)).catch((error) => deps.log(`cloud computer ${owner}: ${String(error)}`)), left);
      timer.unref?.();
      timers.set(owner, timer);
      return;
    }
    const probe = await stillDown(owner, boxId, cfg);
    if (probe?.down === false) return;
    if (probe === null) {
      deps.log(`cloud computer ${owner}: ${boxId} recovery probe was held up by this process; looking again later`);
      set(owner, boxId, "not-responding");
      const timer = setTimeout(() => {
        timers.delete(owner);
        if (!closed) void lane(owner, () => decide(owner, boxId)).catch((error) => deps.log(`cloud computer ${owner}: ${String(error)}`));
      }, recheckMs);
      timer.unref?.();
      timers.set(owner, timer);
      return;
    }
    await replace(owner, seen.identity);
  }

  async function notResponding(owner: string, boxId: string): Promise<void> {
    const cfg = deps.cfg();
    set(owner, boxId, "not-responding");
    const seen = await boat.inspectBoatIdentity(cfg, boxId);
    if (!seen.available) return unreachable(owner, boxId);
    if (!seen.identity || !(await boat.boatNameMatchesBot(owner, seen.identity.name))) return clear(owner, boxId);
    if (seen.identity.state === "error") return void await replace(owner, seen.identity, { dead: true });
    if (!READY.has(seen.identity.state)) {
      health.forget(boxId);
      return clear(owner, boxId);
    }
    const since = Math.min(health.notRespondingSince(boxId) ?? now(), restoringSince.get(boxId) ?? now());
    restoringSince.set(boxId, since);
    /** Looks again shortly instead of restarting now. */
    const later = (state: "restoring" | "not-responding") => {
      set(owner, boxId, state);
      const timer = setTimeout(() => {
        timers.delete(owner);
        if (!closed) void lane(owner, () => notResponding(owner, boxId)).catch((error) => deps.log(`cloud computer ${owner}: ${String(error)}`));
      }, recheckMs);
      timer.unref?.();
      timers.set(owner, timer);
    };
    // Every guard before a stop: it closes the person's programs, and three failed probes can be this home's own outage.
    const probe = await stillDown(owner, boxId, cfg, false);
    if (probe?.down === false) return;
    if (probe === null) {
      deps.log(`cloud computer ${owner}: ${boxId} is not being restarted while this process may have held up its probes`);
      return later("not-responding");
    }
    // The provider's command gateway can fail for every computer while its API still calls each one ready. Then a
    // restart helps nobody and stops work that is still running, so one is made only when this computer alone is silent.
    const witnessed = health.otherAnsweredWithin(boxId, DEAD_COMPUTER.witnessMs);
    if (!witnessed && health.othersSilentWithin(boxId, DEAD_COMPUTER.witnessMs)) {
      deps.log(`cloud computer ${owner}: ${boxId} is not responding, and neither are this installation's other computers; nothing was restarted`);
      return unreachable(owner, boxId);
    }
    const box = await read(cfg, boxId);
    const state = box && typeof box === "object" ? (box as { state?: unknown }).state : undefined;
    // A state that could not be read is unknown, never a reason to restart.
    if (typeof state !== "string" || !READY.has(state)) return now() - since < DEAD_COMPUTER.replaceAfterMs ? later("not-responding") : decide(owner, boxId);
    if (boatSignals(box).restoring === true && now() - since < READY_WAIT.restorePatienceMs) return later("restoring");
    if (!witnessed && now() - since < SOLO_SILENCE_MS) return later("not-responding");
    const lastRestart = restarts.get(boxId);
    const limited = (lastRestart !== undefined && now() - lastRestart < HOUR_MS) || now() - lastAutoRestartAt < DEAD_COMPUTER.restartGapMs;
    if (limited || personBusy(owner, boxId)) {
      // A restart that just failed stays the reason: it says more than the limit that restart itself set off.
      const failed = verdicts.get(owner);
      if (!(limited && failed?.boxId === boxId && failed.why === "restart-failed")) judge(owner, boxId, limited ? "restart-limited" : "person-busy");
      deps.log(`cloud computer ${owner}: ${boxId} is not responding and was not restarted: ${limited ? "a restart was made too recently" : "a person is using it"}`);
    } else {
      lastAutoRestartAt = now();
      deps.log(`cloud computer ${owner}: ${boxId} is not responding though the provider reports it ready; restarting it`);
      const restarted = await restart(owner, boxId);
      if (restarted === "answers") {
        set(owner, boxId, "restarted");
        told.delete(boxId);
        if (now() - (restartToldAt.get(boxId) ?? -Infinity) >= DAY_MS) {
          restartToldAt.set(boxId, now());
          deps.tell(owner, "restarted");
        }
        restartedOwners.add(owner);
        return;
      }
      judge(owner, boxId, "restart-failed");
      deps.log(`cloud computer ${owner}: ${boxId} still does not answer after a restart`);
    }
    return decide(owner, boxId);
  }

  const unsubscribe = health.onNotResponding((boxId) => {
    const owner = boat.boatOwnerOf(boxId);
    if (!owner || closed) return;
    if (!eligible(owner)) return needsPerson(owner, boxId);
    if (lanes.has(owner) || timers.has(owner)) return;
    set(owner, boxId, "not-responding");
    void lane(owner, () => notResponding(owner, boxId)).catch((error) => deps.log(`cloud computer ${owner}: recovery failed: ${String(error)}`));
  });

  boat.onDeadBoat(async (_cfg, owner, dead): Promise<never> => {
    if (!eligible(owner)) {
      needsPerson(owner, dead.boxId);
      throw Object.assign(new Error(CLOUD_COMPUTER_TEAM_NOT_RESPONDING), { status: 409 });
    }
    const outcome = await lane(owner, () => replace(owner, dead, { dead: true }));
    if (outcome === "capped") {
      throw Object.assign(new Error("it stopped working within an hour of being replaced, and MausBot replaces it at most once an hour; Replace computer in the computer panel tries once more"), { status: 409 });
    }
    if (outcome === "kept") throw Object.assign(new Error(CLOUD_COMPUTER_NOT_RESPONDING), { status: 409 });
    if (outcome === "waiting") throw Object.assign(new Error(CLOUD_COMPUTER_DEAD_WAITING), { status: 409 });
    if (outcome === "held") throw Object.assign(new Error(CLOUD_COMPUTER_NEEDS_PERSON), { status: 409 });
    throw Object.assign(new Error("the previous cloud computer deletion finished — retry to create a new computer"),
      { status: 409, code: outcome === "confirmed" ? BOAT_DELETION_FINISHED : BOAT_DELETING });
  });

  const healing = deps.wakes ? createWakeHealing({ lifecycle: deps.wakes, lane, replace: neverWakes, now }) : null;

  return {
    /** What the computer panel shows; ended states for an hour. */
    status(owner: string): CloudComputerRecovery | null {
      const found = states.get(owner);
      if (!found) return null;
      const age = now() - found.at;
      const over = recoveryUnderWay(found.state)
        ? !lanes.has(owner) && !timers.has(owner) && age >= STALE_MS
        : age >= HOUR_MS || (["unreachable", "capped", "needs-person"].includes(found.state) && health.answeredWithin(found.boxId, age));
      if (over) {
        clear(owner, found.boxId);
        return null;
      }
      return { state: found.state, at: found.at, ...(found.manual ? { manual: true as const } : {}) };
    },
    /** In place of a computer call: `before` it runs, while the computer is being restarted or replaced; `after` it got no
     * answer, what is known about why. */
    refusal(boxId: string, phase: "before" | "after"): string | null {
      if (retired.has(boxId)) return CLOUD_COMPUTER_NOT_RESPONDING;
      const owner = boat.boatOwnerOf(boxId);
      const found = owner ? states.get(owner) : undefined;
      if (found?.boxId === boxId && found.state === "restarting") return phase === "before" ? CLOUD_COMPUTER_RESTARTING : CLOUD_COMPUTER_RESTARTING_UNANSWERED;
      if (found?.boxId === boxId && found.state === "restoring") return phase === "before" ? CLOUD_COMPUTER_RESTORING : CLOUD_COMPUTER_STILL_RESTORING;
      if (found?.boxId === boxId && recoveryUnderWay(found.state)) return CLOUD_COMPUTER_NOT_RESPONDING;
      if (phase === "before") return null;
      if (found?.boxId === boxId && found.state === "unreachable") return CLOUD_COMPUTER_UNREACHABLE;
      if (found?.boxId === boxId && found.state === "capped") return CLOUD_COMPUTER_CAPPED;
      if (found?.boxId === boxId && found.state === "needs-person") return eligible(owner!) ? CLOUD_COMPUTER_NEEDS_PERSON : CLOUD_COMPUTER_TEAM_NOT_RESPONDING;
      return health.notRespondingSince(boxId) === null ? null : CLOUD_COMPUTER_NOT_RESPONDING;
    },
    neverWakes: (owner: string, boxId: string, ctx: Parameters<typeof neverWakes>[2]): Promise<WakeTimeoutOutcome> => lane(owner, () => neverWakes(owner, boxId, ctx)),
    /** boat-wake-heal.ts's rule on the recorded waits, then neverWakes when it says so (the routine gate and a turn's start ask). */
    replaceIfStuck: (owner: string, boxId: string, asker?: WakeHealAsker) => healing?.replaceIfStuck(owner, boxId, asker) ?? Promise.resolve({ next: false, why: "no wait is recorded here", quiet: true as const }),
    /** The replacement of this owner's computer for never waking that is under way (it holds `claim`), resolved once it ended. */
    replacing: (owner: string): Promise<void> | null => replacing.get(owner) ?? null,
    /** Told once, with the first call on the owner's computer after a replacement or a restart. */
    notice(boxId: string): string | null {
      const owner = boat.boatOwnerOf(boxId);
      if (!owner) return null;
      if (restartedOwners.delete(owner)) return CLOUD_COMPUTER_RESTARTED;
      const owed = records.all().filter((entry) => entry.owner === owner && entry.boxId !== boxId && !entry.toldBot && !entry.undone && !entry.unchanged);
      if (!owed.length) return null;
      for (const entry of owed) records.update(entry.boxId, { toldBot: true, toldPerson: true });
      if (owed.some((entry) => !entry.toldPerson && !entry.manual)) deps.tell(owner, "replaced");
      return owed.every((entry) => entry.manual) ? CLOUD_COMPUTER_REPLACED_BY_PERSON : CLOUD_COMPUTER_REPLACED;
    },
    /** A start the Admin turned away for computers at once, right after this owner's computer was replaced: the old one's
     * place is still being given back. */
    claimSentence(owner: string, error: unknown): string | undefined {
      const recent = records.all().some((entry) => entry.owner === owner && !entry.unchanged && now() - entry.at < 15 * 60_000);
      return recent && cloudFailureOf(error).limit?.reason === "at_once" ? CLOUD_COMPUTER_NOT_RESPONDING : undefined;
    },
    /** Its computer is dead at the provider, has stopped answering, or is being handled here: what lets the person act
     * during a turn. A computer that came back (restarted, or already replaced) is not stuck. */
    stuck(owner: string): boolean {
      const box = boat.boatIdOf(owner), state = states.get(owner)?.state;
      return (state !== undefined && state !== "restarted" && state !== "replaced") || boat.deadBoatOf(owner) !== null
        || (box !== null && health.notRespondingSince(box) !== null);
    },
    /** Why this owner's computer, not answering, was left as it is; null while that is not decided, once it answers, or
     * when it was decided before `since`. Written before the state moves to one that has ended. */
    verdict: (owner: string, since = -Infinity): RecoveryVerdict | null => {
      const found = verdicts.get(owner);
      return found && found.at >= since ? found.why : null;
    },
    /** The panel's Restart computer: the same restart the automatic path tries first. */
    async restart(owner: string): Promise<{ answers: boolean }> {
      const found = await boat.findBoat(deps.cfg(), owner);
      if (!found) throw Object.assign(new Error(boat.deadBoatOf(owner) ? "This computer can't be restarted; replace it instead." : "This bot has no cloud computer to restart."), { status: 409 });
      const outcome = await lane(owner, () => restart(owner, found.id, true));
      if (outcome === "answers") {
        set(owner, found.id, "restarted", true);
        return { answers: true };
      }
      clear(owner, found.id);
      return { answers: false };
    },
    /** The panel's Replace computer, confirmed by the person: the same deletion the automatic path makes, with no hourly limit. */
    async replace(owner: string): Promise<{ replaced: boolean }> {
      const found = (await boat.findBoat(deps.cfg(), owner)) ?? boat.deadBoatOf(owner);
      if (!found) throw Object.assign(new Error("This bot has no cloud computer to replace."), { status: 409 });
      const target = "boxId" in found ? found as Dead : { boxId: String(found.id), name: String(found.name) };
      const outcome = await lane(owner, () => replace(owner, target, { manual: true }));
      if (outcome === "failed") throw Object.assign(new Error("The old computer's deletion was not confirmed. Try again in a minute."), { status: 503 });
      return { replaced: true };
    },
    close(): void {
      closed = true;
      unsubscribe();
      boat.onDeadBoat(null);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
  };
}

export type BoatRecovery = ReturnType<typeof createBoatRecovery>;
