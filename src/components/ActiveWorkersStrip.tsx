// Live parallel worker progress strip shown inside a parent chat whenever child worker threads
// opened from this conversation are actively running, queued, or waiting on input.
import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Square } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { activePlanSummary } from "@/lib/chat-live-status";
import { useRawPresentation } from "@/lib/raw-presentation";
import {
  elapsedMsForWorker,
  formatTaskElapsedClock,
  isTerminalWorkerState,
  isValidEpochMs,
  resolveWorkerTiming,
  type ResolvedWorkerTiming,
  type WorkerTimerState,
} from "@/lib/task-elapsed";
import { useShowThreads } from "@/lib/thread-preferences";
import { api, openThread, type Bot, type Task } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTurnLive } from "@/state/turn-status";
import { handoffStatusText } from "./HandoffStatusChip";
import { NowCard } from "./NowCard";
import { isArchived } from "./SidebarThreadRow";

export interface ActiveWorkerTarget {
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  state: WorkerTimerState;
  handoff?: Task["handoff"];
}

export interface ActiveWorkerItem {
  botId: string;
  botName: string;
  own: boolean;
  threadId: string;
  title: string;
  state: WorkerTimerState;
  waitingOnTeammate?: boolean;
  /** True when surfaced via same-bot teammateWait fallback rather than direct child ownership. */
  elsewhere?: boolean;
  /** Active grandchild teammate thread spawned by this child worker; clicking prioritizes jumping straight to it. */
  downstream?: ActiveWorkerTarget;
  handoff?: Task["handoff"];
  turnStartedAt?: number;
  openedAt?: number;
  endedAt?: number;
}

const ACTIVE_HANDOFF_STATES = new Set(["claimed", "working", "waiting"]);

function workerState(task: Task): ActiveWorkerItem["state"] | null {
  if (task.closedBy || isArchived(task)) return null;
  if (task.activity === "waiting-on-you" || task.handoff?.state === "waiting") return "waiting";
  if (task.busy || task.activity === "working" || task.handoff?.state === "working") return "working";
  if (task.handoff?.state === "claimed") return "queued";
  if (task.waitingForTeammates === true) return "waiting";
  return null;
}

function downstreamPriority(state: WorkerTimerState): number {
  if (state === "waiting") return 0;
  if (state === "working") return 1;
  if (state === "queued") return 2;
  return 3;
}

function isDirectChildOf(task: Task, parentThreadId: string): boolean {
  const opener = task.openedBy;
  if (!opener) return false;
  return opener.threadId === parentThreadId || opener.parentThreadId === parentThreadId;
}

function findActiveDownstream(
  bots: readonly Bot[],
  childThreadId: string,
  excludeIds: ReadonlySet<string>,
): ActiveWorkerTarget | undefined {
  let best: (ActiveWorkerTarget & { rank: number; openedAt: number }) | undefined;
  for (const candidate of bots) {
    for (const task of candidate.tasks ?? []) {
      if (task.threadId === childThreadId || excludeIds.has(task.threadId)) continue;
      if (!isDirectChildOf(task, childThreadId)) continue;
      const state = workerState(task);
      if (!state && !(task.handoff && ACTIVE_HANDOFF_STATES.has(task.handoff.state))) continue;
      const resolvedState = state ?? "working";
      const rank = downstreamPriority(resolvedState);
      const openedAt = isValidEpochMs(task.openedBy?.at) ? task.openedBy!.at : (task.createdAt ?? 0);
      if (!best || rank < best.rank || (rank === best.rank && openedAt < best.openedAt)) {
        best = {
          botId: candidate.id,
          botName: candidate.name,
          threadId: task.threadId,
          title: task.title,
          state: resolvedState,
          handoff: task.handoff,
          rank,
          openedAt,
        };
      }
    }
  }
  if (!best) return undefined;
  const { rank: _rank, openedAt: _openedAt, ...target } = best;
  return target;
}

function buildWorkerItem(
  candidate: Bot,
  task: Task,
  parentBotId: string,
  state: WorkerTimerState,
  extra: { elsewhere?: boolean; downstream?: ActiveWorkerTarget } = {},
): ActiveWorkerItem {
  const opener = task.openedBy;
  const realOpenedAt = isValidEpochMs(opener?.at)
    ? opener.at
    : isValidEpochMs(task.createdAt)
      ? task.createdAt
      : undefined;
  const realTurnStartedAt = isValidEpochMs(task.turnStartedAt) ? task.turnStartedAt : undefined;
  const realEndedAt = isValidEpochMs(task.closedBy?.at) ? task.closedBy.at : undefined;
  return {
    botId: candidate.id,
    botName: candidate.name,
    own: candidate.id === parentBotId,
    threadId: task.threadId,
    title: task.title,
    state,
    ...(task.waitingForTeammates === true ? { waitingOnTeammate: true } : {}),
    ...(extra.elsewhere ? { elsewhere: true } : {}),
    ...(extra.downstream ? { downstream: extra.downstream } : {}),
    handoff: task.handoff,
    ...(realTurnStartedAt !== undefined ? { turnStartedAt: realTurnStartedAt } : {}),
    ...(realOpenedAt !== undefined ? { openedAt: realOpenedAt } : {}),
    ...(realEndedAt !== undefined ? { endedAt: realEndedAt } : {}),
  };
}

/** Collect all currently active child worker threads opened from `parentThreadId` (both self-threads and teammates),
 * plus a restrained fallback when another open thread of the same bot is waiting on a teammate so the sidebar spinner
 * and chat strip stay in sync. */
export function selectActiveWorkers(bots: readonly Bot[], parentBotId: string, parentThreadId: string): ActiveWorkerItem[] {
  if (!parentThreadId) return [];
  const items: ActiveWorkerItem[] = [];
  const seenThreads = new Set<string>([parentThreadId]);

  for (const candidate of bots) {
    for (const task of candidate.tasks ?? []) {
      if (seenThreads.has(task.threadId) || task.routineRunId) continue;
      if (!isDirectChildOf(task, parentThreadId)) continue;
      const state = workerState(task);
      const downstream = task.closedBy || isArchived(task)
        ? undefined
        : findActiveDownstream(bots, task.threadId, seenThreads);
      if (!state && !downstream && !(task.handoff && ACTIVE_HANDOFF_STATES.has(task.handoff.state))) continue;
      seenThreads.add(task.threadId);
      if (downstream) seenThreads.add(downstream.threadId);
      const resolvedState = downstream?.state === "waiting" ? "waiting" : (state ?? downstream?.state ?? "working");
      items.push(buildWorkerItem(candidate, task, parentBotId, resolvedState, { downstream }));
    }
  }

  if (items.length === 0) {
    const parentBot = bots.find((candidate) => candidate.id === parentBotId);
    for (const task of parentBot?.tasks ?? []) {
      if (seenThreads.has(task.threadId) || task.routineRunId) continue;
      if (task.closedBy || isArchived(task)) continue;
      if (task.waitingForTeammates !== true) continue;
      const downstream = findActiveDownstream(bots, task.threadId, seenThreads);
      seenThreads.add(task.threadId);
      if (downstream) seenThreads.add(downstream.threadId);
      const resolvedState = downstream?.state === "waiting" ? "waiting" : "waiting";
      items.push(buildWorkerItem(parentBot!, task, parentBotId, resolvedState, { elsewhere: true, downstream }));
    }
  }

  items.sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
  return items;
}

const DOT_TONE: Record<ActiveWorkerItem["state"], string> = {
  working: "bg-accent animate-pulse motion-reduce:animate-none",
  waiting: "bg-warning",
  queued: "bg-ink-tertiary",
  done: "bg-success",
  failed: "bg-danger",
  cancelled: "bg-ink-tertiary",
};

function sameHandoff(a: Task["handoff"], b: Task["handoff"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.state === b.state && a.why === b.why && a.at === b.at
    && a.startedAt === b.startedAt && a.endedAt === b.endedAt
    && a.waitingOn?.kind === b.waitingOn?.kind && a.waitingOn?.name === b.waitingOn?.name
    && a.forPerson?.name === b.forPerson?.name && a.forPerson?.private === b.forPerson?.private;
}

function sameDownstream(a: ActiveWorkerTarget | undefined, b: ActiveWorkerTarget | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.botId === b.botId && a.botName === b.botName && a.threadId === b.threadId
    && a.title === b.title && a.state === b.state && sameHandoff(a.handoff, b.handoff);
}

export function sameActiveWorkers(a: readonly ActiveWorkerItem[], b: readonly ActiveWorkerItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index]!;
    return item.botId === other.botId && item.botName === other.botName && item.own === other.own
      && item.threadId === other.threadId && item.title === other.title && item.state === other.state
      && item.waitingOnTeammate === other.waitingOnTeammate && item.elsewhere === other.elsewhere
      && item.turnStartedAt === other.turnStartedAt && item.openedAt === other.openedAt
      && item.endedAt === other.endedAt && sameHandoff(item.handoff, other.handoff)
      && sameDownstream(item.downstream, other.downstream);
  });
}

/** Leaf elapsed timer that writes directly to its DOM node once per second so parent rows and the
 * surrounding chat transcript never re-render on timer ticks. Freezes with no interval on terminal states. */
export function WorkerElapsedTimer({
  timing,
  threadId,
  className,
}: {
  timing: ResolvedWorkerTiming | null;
  threadId: string;
  className?: string;
}) {
  const nodeRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!timing) return;
    const renderAt = (now: number) => {
      const formatted = formatTaskElapsedClock(elapsedMsForWorker(timing, now));
      const label = t("chat.workers.elapsed", { time: formatted });
      const el = nodeRef.current;
      if (!el) return;
      el.textContent = label;
      el.title = label;
      el.setAttribute("aria-label", label);
    };
    renderAt(Date.now());
    if (timing.frozen) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      renderAt(Date.now());
    };
    const timer = setInterval(tick, 1000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") renderAt(Date.now());
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [timing?.startedAt, timing?.endedAt, timing?.frozen]);

  if (!timing) return null;
  const initial = t("chat.workers.elapsed", {
    time: formatTaskElapsedClock(elapsedMsForWorker(timing, Date.now())),
  });
  return (
    <span
      ref={nodeRef}
      data-active-worker-timer={threadId}
      data-timer-frozen={timing.frozen ? "true" : undefined}
      title={initial}
      aria-label={initial}
      className={cn("shrink-0 whitespace-nowrap text-[12px] tabular-nums text-ink-tertiary", className)}
    >
      {initial}
    </span>
  );
}

function workerFallbackStatus(worker: ActiveWorkerItem): string {
  if (worker.downstream) {
    const dsStatus = worker.downstream.handoff
      ? handoffStatusText(worker.downstream.handoff)
      : worker.downstream.state === "waiting"
        ? t("task.waiting")
        : worker.downstream.state === "queued"
          ? t("chat.workers.queued")
          : t("chat.workers.working");
    return t("chat.workers.waitingOnTarget", {
      name: worker.downstream.botName,
      status: dsStatus,
    });
  }
  if (worker.handoff) return handoffStatusText(worker.handoff);
  if (worker.waitingOnTeammate) return t("task.waitingOnTeammate");
  if (worker.state === "done") return t("chat.handoff.done");
  if (worker.state === "failed") return t("chat.handoff.failed");
  if (worker.state === "cancelled") return t("chat.workers.cancelled");
  if (worker.state === "queued") return t("chat.workers.queued");
  return t("chat.workers.working");
}

export function WorkerRow({
  worker,
  parentThreadId,
  canStop,
}: {
  worker: ActiveWorkerItem;
  parentThreadId: string;
  canStop: boolean;
}) {
  const dispatch = useStoreDispatch();
  const storeRef = useStoreRef();
  const showThreads = useShowThreads();
  const live = useTurnLive(worker.downstream?.threadId ?? worker.threadId);
  const planId = useId();
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);

  const terminal = isTerminalWorkerState(worker.state);
  const timing = resolveWorkerTiming(worker);
  const plan = terminal || live.ended ? undefined : live.plan;
  const planSummary = activePlanSummary(plan);
  const fallbackStatus = workerFallbackStatus(worker);
  const statusText = planSummary?.text ?? fallbackStatus;
  const hasPlan = Boolean(plan && plan.length > 0);
  const jumpTarget = worker.downstream ?? worker;

  const handleOpen = () => {
    openThread(dispatch, { botId: jumpTarget.botId, threadId: jumpTarget.threadId }, storeRef.state(), showThreads);
  };

  const handleStop = () => {
    if (stopping) return;
    setStopping(true);
    const req = worker.handoff?.id
      ? api(`/api/threads/${encodeURIComponent(parentThreadId)}/job/${encodeURIComponent(worker.handoff.id)}/stop`, { method: "POST" })
      : api(`/api/bots/${encodeURIComponent(jumpTarget.botId)}/interrupt`, {
          method: "POST",
          body: JSON.stringify({ threadId: jumpTarget.threadId }),
        });
    void req.catch(() => {}).finally(() => setStopping(false));
  };

  return (
    <li data-active-worker={worker.threadId} className="flex flex-col rounded-lg px-2 py-1.5 transition-colors motion-reduce:transition-none hover:bg-ink/[0.03]">
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", DOT_TONE[worker.state])} />
        <button
          type="button"
          data-active-worker-open={worker.threadId}
          aria-label={t("chat.workers.open", { title: worker.title })}
          onClick={handleOpen}
          className="flex min-w-0 flex-1 items-baseline gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-focus"
        >
          <span dir="auto" className="max-w-[42%] shrink-0 truncate text-[13px] font-medium text-ink">
            {worker.own ? worker.title : `${worker.botName} · ${worker.title}`}
          </span>
          <span dir="auto" data-active-worker-status={worker.threadId} className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary">
            {statusText}
          </span>
        </button>
        <WorkerElapsedTimer timing={timing} threadId={worker.threadId} />
        {hasPlan && (
          <button
            type="button"
            data-active-worker-toggle={worker.threadId}
            aria-expanded={expanded}
            aria-controls={planId}
            aria-label={t(expanded ? "chat.workers.collapse" : "chat.workers.expand", { title: worker.title })}
            onClick={() => setExpanded((open) => !open)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          >
            <ChevronDown size={13} className={cn("transition-transform motion-reduce:transition-none", expanded && "rotate-180")} aria-hidden="true" />
          </button>
        )}
        {canStop && !terminal && (
          <button
            type="button"
            data-active-worker-stop={worker.threadId}
            aria-label={t("chat.workers.stop", { title: worker.title })}
            title={t("chat.workers.stop", { title: worker.title })}
            disabled={stopping}
            onClick={handleStop}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-tertiary hover:bg-danger/10 hover:text-danger focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
          >
            <Square size={11} className="fill-current" aria-hidden="true" />
          </button>
        )}
      </div>
      {expanded && hasPlan && (
        <div id={planId} className="mt-1.5 pl-3.5" data-active-worker-plan={worker.threadId}>
          <NowCard plan={plan} steps={[]} />
        </div>
      )}
    </li>
  );
}

export function workersHeading(workers: readonly ActiveWorkerItem[]): string {
  if (workers.length > 0 && workers.every((w) => w.elsewhere)) {
    return workers.length === 1
      ? t("chat.workers.elsewhereOne")
      : t("chat.workers.elsewhereCount", { count: workers.length });
  }
  const working = workers.filter((w) => w.state === "working").length;
  const waiting = workers.filter((w) => w.state === "waiting").length;
  const queued = workers.filter((w) => w.state === "queued").length;

  if (workers.length === 1) {
    if (working === 1) return t("chat.workers.headingOne");
    if (waiting === 1) return t("chat.workers.headingOneWaiting");
    return t("chat.workers.headingOneQueued");
  }
  if (working === workers.length) {
    return t("chat.workers.heading", { count: working });
  }
  const parts: string[] = [];
  if (working > 0) parts.push(t("chat.workers.countRunning", { count: working }));
  if (waiting > 0) parts.push(t("chat.workers.countWaiting", { count: waiting }));
  if (queued > 0) parts.push(t("chat.workers.countQueued", { count: queued }));
  return parts.join(" · ");
}

function RawSummaryStatus({ worker }: { worker: ActiveWorkerItem }) {
  const live = useTurnLive(worker.downstream?.threadId ?? worker.threadId);
  const terminal = isTerminalWorkerState(worker.state);
  const timing = resolveWorkerTiming(worker);
  const plan = terminal || live.ended ? undefined : live.plan;
  const planSummary = activePlanSummary(plan);
  const fallbackStatus = workerFallbackStatus(worker);
  const title = worker.own ? worker.title : `${worker.botName} · ${worker.title}`;
  return (
    <>
      <span dir="auto" data-active-workers-summary-detail className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary">
        {planSummary?.text ? `${title} · ${planSummary.text}` : `${title} · ${fallbackStatus}`}
      </span>
      <WorkerElapsedTimer timing={timing} threadId={worker.threadId} />
    </>
  );
}

export function ActiveWorkersStrip({
  botId,
  threadId,
  canStop = true,
}: {
  botId: string;
  threadId: string;
  canStop?: boolean;
}) {
  const raw = useRawPresentation();
  const [rawExpanded, setRawExpanded] = useState(false);
  const [elsewhereExpanded, setElsewhereExpanded] = useState(false);
  const listId = useId();
  const workers = useStoreSelector(
    (state) => selectActiveWorkers(state.bots, botId, threadId),
    sameActiveWorkers,
  );
  if (workers.length === 0) return null;
  const heading = workersHeading(workers);
  const elsewhereOnly = workers.every((w) => w.elsewhere);
  if (elsewhereOnly && !raw) {
    const primary = workers[0]!;
    return (
      <section
        data-active-workers-strip={threadId}
        data-active-workers-elsewhere=""
        aria-label={heading}
        className="pointer-events-auto mx-auto mb-2 w-full max-w-[var(--chat-column-max,48rem)] px-4"
      >
        <div className="rounded-xl border border-hairline/70 bg-card/95 px-2.5 py-1.5 shadow-sm backdrop-blur">
          <button
            type="button"
            data-active-workers-elsewhere-toggle
            aria-expanded={elsewhereExpanded}
            aria-controls={listId}
            onClick={() => setElsewhereExpanded((open) => !open)}
            className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors motion-reduce:transition-none hover:bg-ink/[0.03] focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", DOT_TONE[primary.state])} />
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">{heading}</span>
            <ChevronDown
              size={13}
              aria-hidden="true"
              className={cn("shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none", elsewhereExpanded && "rotate-180")}
            />
          </button>
          <ul id={listId} hidden={!elsewhereExpanded} className="mt-0.5 flex flex-col gap-0.5">
            {elsewhereExpanded && workers.map((worker) => (
              <WorkerRow key={worker.threadId} worker={worker} parentThreadId={threadId} canStop={canStop} />
            ))}
          </ul>
        </div>
      </section>
    );
  }
  if (raw) {
    const primary = workers.find((w) => w.state === "working") ?? workers[0]!;
    return (
      <section
        data-active-workers-strip={threadId}
        data-active-workers-raw=""
        aria-label={heading}
        className="pointer-events-auto mx-auto mb-1.5 w-full max-w-[var(--chat-column-max,48rem)] px-4"
      >
        <div className={cn(
          "rounded-xl border border-hairline/55 bg-panel/90 px-2 py-1 backdrop-blur",
          rawExpanded && "bg-card/95 py-1.5",
        )}>
          {workers.length === 1 ? (
            <ul className="flex flex-col">
              <WorkerRow worker={primary} parentThreadId={threadId} canStop={canStop} />
            </ul>
          ) : (
            <>
              <button
                type="button"
                data-active-workers-raw-toggle
                aria-expanded={rawExpanded}
                aria-controls={listId}
                onClick={() => setRawExpanded((open) => !open)}
                className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors motion-reduce:transition-none hover:bg-ink/[0.03] focus-visible:outline-2 focus-visible:outline-focus"
              >
                <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", DOT_TONE[primary.state])} />
                <span className="shrink-0 text-[12px] font-medium text-ink">{heading}</span>
                {!rawExpanded && <RawSummaryStatus worker={primary} />}
                <ChevronDown
                  size={13}
                  aria-hidden="true"
                  className={cn("ml-auto shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none", rawExpanded && "rotate-180")}
                />
              </button>
              <ul id={listId} hidden={!rawExpanded} className="mt-0.5 flex flex-col gap-0.5">
                {rawExpanded && workers.map((worker) => (
                  <WorkerRow key={worker.threadId} worker={worker} parentThreadId={threadId} canStop={canStop} />
                ))}
              </ul>
            </>
          )}
        </div>
      </section>
    );
  }
  return (
    <section
      data-active-workers-strip={threadId}
      aria-label={heading}
      className="pointer-events-auto mx-auto mb-2 w-full max-w-[var(--chat-column-max,48rem)] px-4"
    >
      <div className="rounded-xl border border-hairline/70 bg-card/95 px-2.5 py-2 shadow-sm backdrop-blur">
        <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium text-ink-tertiary">
          <span>{heading}</span>
        </div>
        <ul className="flex flex-col gap-0.5">
          {workers.map((worker) => (
            <WorkerRow key={worker.threadId} worker={worker} parentThreadId={threadId} canStop={canStop} />
          ))}
        </ul>
      </div>
    </section>
  );
}
