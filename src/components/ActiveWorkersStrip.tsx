// Live parallel worker progress strip shown inside a parent chat whenever child worker threads
// opened from this conversation are actively running, queued, or waiting on input.
import { useId, useState } from "react";
import { ChevronDown, Square } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { activePlanSummary } from "@/lib/chat-live-status";
import { useRawPresentation } from "@/lib/raw-presentation";
import { useShowThreads } from "@/lib/thread-preferences";
import { api, openThread, type Bot, type Task } from "@/state/store";
import { useStoreRef } from "@/state/store-ref";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useTurnLive } from "@/state/turn-status";
import { handoffStatusText } from "./HandoffStatusChip";
import { NowCard } from "./NowCard";

export interface ActiveWorkerItem {
  botId: string;
  botName: string;
  own: boolean;
  threadId: string;
  title: string;
  state: "working" | "waiting" | "queued";
  handoff?: Task["handoff"];
  openedAt: number;
}

const ACTIVE_HANDOFF_STATES = new Set(["claimed", "working", "waiting"]);

function workerState(task: Task): ActiveWorkerItem["state"] | null {
  if (task.closedBy) return null;
  if (task.activity === "waiting-on-you" || task.handoff?.state === "waiting") return "waiting";
  if (task.busy || task.activity === "working" || task.handoff?.state === "working") return "working";
  if (task.handoff?.state === "claimed") return "queued";
  return null;
}

/** Collect all currently active child worker threads opened from `parentThreadId` (both self-threads and teammates). */
export function selectActiveWorkers(bots: readonly Bot[], parentBotId: string, parentThreadId: string): ActiveWorkerItem[] {
  if (!parentThreadId) return [];
  const items: ActiveWorkerItem[] = [];
  for (const candidate of bots) {
    for (const task of candidate.tasks ?? []) {
      if (task.threadId === parentThreadId) continue;
      const opener = task.openedBy;
      if (!opener) continue;
      const matchesParent = opener.threadId === parentThreadId || opener.parentThreadId === parentThreadId;
      if (!matchesParent) continue;
      const state = workerState(task);
      if (!state && !(task.handoff && ACTIVE_HANDOFF_STATES.has(task.handoff.state))) continue;
      items.push({
        botId: candidate.id,
        botName: candidate.name,
        own: candidate.id === parentBotId,
        threadId: task.threadId,
        title: task.title,
        state: state ?? "working",
        handoff: task.handoff,
        openedAt: opener.at ?? task.createdAt,
      });
    }
  }
  items.sort((a, b) => a.openedAt - b.openedAt);
  return items;
}

const DOT_TONE: Record<ActiveWorkerItem["state"], string> = {
  working: "bg-accent animate-pulse motion-reduce:animate-none",
  waiting: "bg-warning",
  queued: "bg-ink-tertiary",
};

function sameHandoff(a: Task["handoff"], b: Task["handoff"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.state === b.state && a.why === b.why && a.at === b.at
    && a.waitingOn?.kind === b.waitingOn?.kind && a.waitingOn?.name === b.waitingOn?.name
    && a.forPerson?.name === b.forPerson?.name && a.forPerson?.private === b.forPerson?.private;
}

export function sameActiveWorkers(a: readonly ActiveWorkerItem[], b: readonly ActiveWorkerItem[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index]!;
    return item.botId === other.botId && item.botName === other.botName && item.own === other.own
      && item.threadId === other.threadId && item.title === other.title && item.state === other.state
      && item.openedAt === other.openedAt && sameHandoff(item.handoff, other.handoff);
  });
}

function WorkerRow({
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
  const live = useTurnLive(worker.threadId);
  const planId = useId();
  const [expanded, setExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);

  const plan = live.ended ? undefined : live.plan;
  const planSummary = activePlanSummary(plan);
  const fallbackStatus = worker.handoff
    ? handoffStatusText(worker.handoff)
    : worker.state === "queued"
      ? t("chat.workers.queued")
      : t("chat.workers.working");
  const statusText = planSummary?.text ?? fallbackStatus;
  const hasPlan = Boolean(plan && plan.length > 0);

  const handleOpen = () => {
    openThread(dispatch, { botId: worker.botId, threadId: worker.threadId }, storeRef.state(), showThreads);
  };

  const handleStop = () => {
    if (stopping) return;
    setStopping(true);
    const req = worker.handoff?.id
      ? api(`/api/threads/${encodeURIComponent(parentThreadId)}/job/${encodeURIComponent(worker.handoff.id)}/stop`, { method: "POST" })
      : api(`/api/bots/${encodeURIComponent(worker.botId)}/interrupt`, {
          method: "POST",
          body: JSON.stringify({ threadId: worker.threadId }),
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
        {canStop && (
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
  const live = useTurnLive(worker.threadId);
  const plan = live.ended ? undefined : live.plan;
  const planSummary = activePlanSummary(plan);
  const fallbackStatus = worker.handoff
    ? handoffStatusText(worker.handoff)
    : worker.state === "queued"
      ? t("chat.workers.queued")
      : t("chat.workers.working");
  const title = worker.own ? worker.title : `${worker.botName} · ${worker.title}`;
  return (
    <span dir="auto" data-active-workers-summary-detail className="min-w-0 flex-1 truncate text-[12px] text-ink-secondary">
      {planSummary?.text ? `${title} · ${planSummary.text}` : `${title} · ${fallbackStatus}`}
    </span>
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
  const listId = useId();
  const workers = useStoreSelector(
    (state) => selectActiveWorkers(state.bots, botId, threadId),
    sameActiveWorkers,
  );
  if (workers.length === 0) return null;
  const heading = workersHeading(workers);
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
