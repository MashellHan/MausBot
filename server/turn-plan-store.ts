// Tracks each active thread's latest normalized TurnPlanStep[] in memory so a Router bot's
// outstanding-work prompt and list_threads calls can report live worker progress without polling.
import type { TurnPlanStep } from "../shared/turn-progress.ts";
import type { RuntimeEvent } from "./contracts.ts";

const MAX_TRACKED_THREADS = 500;

export interface TurnPlanTracker {
  set(threadId: string, steps: readonly TurnPlanStep[]): void;
  clear(threadId: string): void;
  get(threadId: string): readonly TurnPlanStep[] | undefined;
  summary(threadId: string): string | undefined;
  noteEvent(event: Pick<RuntimeEvent, "type" | "threadId"> & { plan?: readonly TurnPlanStep[]; terminal?: boolean }): void;
}

/** Concise one-line progress summary for a worker thread's current plan (e.g. "2/5 · Review Guangxi photos"). */
export function formatPlanProgress(steps: readonly TurnPlanStep[] | undefined): string | undefined {
  if (!steps?.length) return undefined;
  const total = steps.length;
  const completed = steps.filter((step) => step.status === "completed").length;
  const inProgress = steps.find((step) => step.status === "in_progress");
  const current = inProgress ?? steps.find((step) => step.status === "pending") ?? steps[total - 1];
  if (!current) return undefined;
  const doneCount = inProgress ? Math.min(completed + 1, total) : completed;
  const label = inProgress ? (inProgress.activeLabel ?? inProgress.label) : current.label;
  return `${doneCount}/${total} · ${label}`;
}

export function createTurnPlanTracker(): TurnPlanTracker {
  const plans = new Map<string, readonly TurnPlanStep[]>();

  const set = (threadId: string, steps: readonly TurnPlanStep[]) => {
    if (!steps.length) {
      plans.delete(threadId);
      return;
    }
    plans.delete(threadId);
    plans.set(threadId, steps);
    if (plans.size > MAX_TRACKED_THREADS) {
      const oldest = plans.keys().next().value;
      if (oldest !== undefined) plans.delete(oldest);
    }
  };

  const clear = (threadId: string) => {
    plans.delete(threadId);
  };

  const get = (threadId: string) => plans.get(threadId);

  const summary = (threadId: string) => formatPlanProgress(plans.get(threadId));

  const noteEvent: TurnPlanTracker["noteEvent"] = (event) => {
    switch (event.type) {
      case "turn.started":
      case "turn.completed":
      case "turn.retrying":
      case "cap.exhausted":
      case "session.exited":
        plans.delete(event.threadId);
        return;
      case "runtime.error":
        if (event.terminal) plans.delete(event.threadId);
        return;
      case "turn.progress":
        if (event.plan?.length) set(event.threadId, event.plan);
        return;
    }
  };

  return { set, clear, get, summary, noteEvent };
}
