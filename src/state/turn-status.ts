// What each thread's running turn is doing right now, read from the live runtime frames: the engine's own report of a
// tool call (turn.progress), reasoning or reply text streaming, and the turn's end. Held per thread outside the app
// reducer, so a frame re-renders only the chat that shows that thread, and only when what it shows changes.
import { useSyncExternalStore } from "react";

import type { RuntimeEvent } from "../../shared/runtime-events";
import { isTurnAutomationAction, planKey, progressKey, type TurnAutomationAction, type TurnPlanStep, type TurnProgressActivity, type TurnProgressFields } from "../../shared/turn-progress";

export type LiveStatus =
  | ({ activity: TurnProgressActivity } & Omit<TurnProgressFields, "type" | "activity" | "automation" | "plan">)
  | { activity: "thinking" | "reply" | "connecting"; itemId?: undefined };

type StartedTool = { id: string; activity: TurnProgressActivity; name?: string };
function startTool(tools: readonly StartedTool[] | undefined, id: string, activity: TurnProgressActivity, name?: string): readonly StartedTool[] {
  const active = tools ?? [];
  const existing = active.find((tool) => tool.id === id);
  const resolvedName = name ?? existing?.name;
  if (existing?.activity === activity && existing.name === resolvedName) return active;
  return [...active.filter((tool) => tool.id !== id), { id, activity, ...(resolvedName ? { name: resolvedName } : {}) }];
}


export interface TurnLive {
  turnId?: string;
  requestMessageId?: string;
  startedTools?: readonly StartedTool[];
  automation?: readonly { id: string; action: TurnAutomationAction }[];
  recentAutomation?: { id: string; action: TurnAutomationAction; expiresAt: number };
  waiting?: "resource" | "retry";
  plan?: readonly TurnPlanStep[];
  /** The newest turn this thread showed has completed, failed or stopped. */
  ended: boolean;
  status: LiveStatus | null;
  /** Tool calls the current turn has started, for the live status line's step count. */
  toolSteps?: number;
}

const UNKNOWN: TurnLive = { ended: false, status: null };
const MAX_THREADS = 500;
const AUTOMATION_LABEL_MIN_MS = 500;
export const SILENCE_SHOWN_MS = 45_000;
const threads = new Map<string, TurnLive>();
const lastFrames = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
/** The tool calls each turn started, and when this window's clock says each last began to run. */
const toolTurnSeen = new Map<string, Map<string, number>>();
/** After missed frames a chat shows a call that has ended until its new copy arrives. */
const CATCH_UP_MS = 15_000;
let missedAt = -Infinity;
/** The turn each thread last started. Kept apart from the turn of the last frame, which a late frame of an earlier turn can change. */
const lastStartedTurn = new Map<string, string>();

function toolSeenKey(threadId: string, turnId: string | undefined): string {
  return turnId ? `${threadId}\0${turnId}` : threadId;
}

function bumpToolStep(threadId: string, turnId: string | undefined, itemId: string | undefined, current: number | undefined): number {
  if (!itemId) return current ?? 0;
  const key = toolSeenKey(threadId, turnId);
  let seen = toolTurnSeen.get(key);
  if (!seen) toolTurnSeen.set(key, (seen = new Map()));
  if (seen.has(itemId)) return current ?? 0;
  seen.set(itemId, Date.now());
  return (current ?? 0) + 1;
}

function clearToolSeen(threadId: string, keepTurnId?: string): void {
  const keep = keepTurnId === undefined ? undefined : toolSeenKey(threadId, keepTurnId);
  for (const key of toolTurnSeen.keys()) {
    if ((key === threadId || key.startsWith(`${threadId}\0`)) && key !== keep) toolTurnSeen.delete(key);
  }
}

function sameStatus(a: LiveStatus | null, b: LiveStatus | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return ("bytes" in a ? a.bytes : undefined) === ("bytes" in b ? b.bytes : undefined) && progressKey(a) === progressKey(b);
}

function samePlan(a: readonly TurnPlanStep[] | undefined, b: readonly TurnPlanStep[] | undefined): boolean {
  if (a === b) return true;
  return planKey(a) === planKey(b);
}

function put(threadId: string, next: TurnLive): void {
  const current = threads.get(threadId);
  if (current && current.turnId === next.turnId && current.ended === next.ended && (current.toolSteps ?? 0) === (next.toolSteps ?? 0) && sameStatus(current.status, next.status) &&
      current.requestMessageId === next.requestMessageId && current.startedTools === next.startedTools &&
      current.automation === next.automation && current.recentAutomation === next.recentAutomation &&
      current.waiting === next.waiting && samePlan(current.plan, next.plan)) return;
  threads.delete(threadId);
  threads.set(threadId, next);
  if (threads.size > MAX_THREADS) {
    const dropped = threads.keys().next().value!;
    threads.delete(dropped);
    clearToolSeen(dropped);
    lastStartedTurn.delete(dropped);
  }
  notify(threadId);
}

function notify(threadId: string): void {
  for (const listener of Array.from(listeners.get(threadId) ?? [])) listener();
}

/** One live runtime frame. A row in the chat supersedes the status it came from, except the row of the very tool call
 * the status describes: "Writing index.html · 14 KB" outlasts the call's own chip until the call finishes. */
export function noteTurnEvent(event: RuntimeEvent): void {
  const { threadId } = event;
  if (event.type !== "runtime.notice") {
    const before = lastFrames.get(threadId), at = Date.now();
    lastFrames.delete(threadId);
    lastFrames.set(threadId, at);
    if (lastFrames.size > MAX_THREADS) lastFrames.delete(lastFrames.keys().next().value!);
    if (before !== undefined && at - before >= SILENCE_SHOWN_MS) notify(threadId);
  }
  const current = threads.get(threadId);
  const sameTurn = current && (!event.turnId || event.turnId === current.turnId);
  const turnId = event.turnId ?? current?.turnId;
  const live: TurnLive = sameTurn && current ? current : { turnId, ended: false, status: null, toolSteps: toolTurnSeen.get(toolSeenKey(threadId, turnId))?.size ?? 0 };
  if (event.type !== "turn.started" && current?.turnId && event.turnId && !sameTurn && !current.ended) return;
  if (event.type !== "turn.started" && current?.ended) return;
  switch (event.type) {
    case "turn.started": {
      // The turn that started before this one keeps its counted calls, so a late frame of it does not restart from zero.
      // Before any turn.started was seen for the thread, the last observed turn is the best guess for the one that ended.
      const previousStarted = lastStartedTurn.get(threadId) ?? current?.turnId;
      clearToolSeen(threadId, previousStarted === turnId ? undefined : previousStarted);
      if (turnId) lastStartedTurn.set(threadId, turnId);
      else lastStartedTurn.delete(threadId);
      // A process started for this turn connects its tool servers before the model is asked.
      return put(threadId, { turnId, requestMessageId: event.requestMessageId, ended: false, status: event.engineStart === "cold" ? { activity: "connecting" } : null, toolSteps: 0 });
    }
    case "session.started":
      // The engine is up and the model has the message: thinking until it says something.
      if (!sameTurn || live.ended || (live.status && live.status.activity !== "connecting")) return;
      return put(threadId, { ...live, turnId, status: { activity: "thinking" } });
    case "turn.completed":
    case "cap.exhausted":
    case "session.exited":
      return put(threadId, { turnId, ended: true, status: null, toolSteps: live.toolSteps ?? 0 });
    case "runtime.error":
      if (event.terminal) put(threadId, { turnId, ended: true, status: null, toolSteps: live.toolSteps ?? 0 });
      return;
    case "turn.progress": {
      const { activity, tool, file, bytes, itemId, target, detail, quiet, tail, automation, plan } = event;
      if (automation) {
        if (!sameTurn || !event.turnId || !itemId || !isTurnAutomationAction(automation.action)) return;
        const actions = live.automation ?? [];
        const active = actions.find(({ id }) => id === itemId);
        if (automation.phase === "started" && !active) {
          const action = { id: itemId, action: automation.action };
          put(threadId, { ...live, automation: [...actions, action],
            recentAutomation: { ...action, expiresAt: Date.now() + AUTOMATION_LABEL_MIN_MS } });
        } else if (automation.phase === "finished" && active?.action === automation.action) {
          const remaining = actions.filter(({ id }) => id !== itemId);
          const recentAutomation = remaining.length && live.recentAutomation?.id === itemId ? undefined : live.recentAutomation;
          put(threadId, { ...live, automation: remaining, recentAutomation });
        }
        return;
      }
      if (plan?.length) {
        return put(threadId, { ...live, ended: false, plan });
      }
      const startedTools = itemId && event.toolState === "running" ? startTool(live.startedTools, itemId, activity, tool)
        : itemId && event.toolState === "pending" ? live.startedTools?.filter((step) => step.id !== itemId) : live.startedTools;
      const newTool = itemId && event.toolState === "running" && !live.startedTools?.some((step) => step.id === itemId);
      return put(threadId, { ...live, startedTools, recentAutomation: newTool ? undefined : live.recentAutomation, ended: false, toolSteps: live.toolSteps ?? 0, status: {
        activity, ...(tool ? { tool } : {}), ...(file ? { file } : {}), ...(bytes !== undefined ? { bytes } : {}), ...(itemId ? { itemId } : {}),
        ...(target ? { target } : {}), ...(detail ? { detail } : {}), ...(quiet ? { quiet } : {}), ...(tail?.length ? { tail } : {}),
      } });
    }
    case "content.delta": {
      const reply = event.streamKind === "assistant_text" && !event.synthetic;
      return put(threadId, { ...live, waiting: undefined, ended: false, toolSteps: live.toolSteps ?? 0, recentAutomation: reply ? undefined : live.recentAutomation,
        status: reply ? { activity: "reply" }
          : event.streamKind === "reasoning_text" ? { activity: "thinking" } : null });
    }
    case "item.started": {
      const status = live.status?.itemId && live.status.itemId === event.itemId ? live.status : null;
      if (event.itemType !== "tool") return put(threadId, { ...live, ended: false, status });
      const id = event.itemId ?? event.eventId;
      const activity = event.step?.activity ?? status?.activity ?? "tool";
      const toolName = event.title || status?.tool;
      const startedTools = event.toolState === "pending" ? live.startedTools?.filter((step) => step.id !== id)
        : startTool(live.startedTools, id, activity, toolName);
      const newTool = event.toolState !== "pending" && !live.startedTools?.some((step) => step.id === id);
      const toolSteps = event.toolState === "pending"
        ? live.toolSteps ?? 0
        : bumpToolStep(threadId, turnId, event.itemId, live.toolSteps);
      return put(threadId, { ...live, turnId, ended: false, status, waiting: undefined, startedTools, toolSteps,
        recentAutomation: newTool ? undefined : live.recentAutomation });
    }
    case "item.completed": {
      const startedTools = event.itemType !== "tool" ? live.startedTools
        : event.itemId ? live.startedTools?.filter((step) => step.id !== event.itemId) : undefined;
      return put(threadId, { ...live, status: null, startedTools,
        recentAutomation: event.itemType === "assistant_text" && !event.synthetic ? undefined : live.recentAutomation });
    }
    case "request.opened":
      return put(threadId, { ...live, status: null, startedTools: undefined, automation: undefined, recentAutomation: undefined, waiting: undefined });
    case "turn.wait_started":
      return put(threadId, { ...live, waiting: "resource", recentAutomation: undefined });
    case "turn.wait_ended": {
      const seen = toolTurnSeen.get(toolSeenKey(threadId, turnId));
      seen?.forEach((_, itemId) => seen.set(itemId, Date.now()));
      return put(threadId, { ...live, waiting: undefined });
    }
    case "turn.retrying":
      return put(threadId, { ...live, status: null, startedTools: undefined, automation: undefined, recentAutomation: undefined, plan: undefined, waiting: "retry" });
    case "request.resolved":
      // The wait for the person or for a computer was not the call running.
      if ((event as { blocking?: boolean }).blocking !== false) {
        const seen = toolTurnSeen.get(toolSeenKey(threadId, turnId));
        seen?.forEach((_, itemId) => seen.set(itemId, Date.now()));
      }
      if (live !== current) put(threadId, live);
      return;
    default:
      if (live !== current) put(threadId, live);
  }
}

export function turnLive(threadId: string | null | undefined): TurnLive {
  return (threadId && threads.get(threadId)) || UNKNOWN;
}

/** Live frames were missed, so no thread's silence is known: each counts again from now. */
export function forgetSilence(): void {
  lastFrames.clear();
  missedAt = Date.now();
  for (const threadId of listeners.keys()) notify(threadId);
}

/** When this thread last sent any live frame, or, before its first one, when this window first asked. */
export function silentSince(threadId: string): number {
  const at = lastFrames.get(threadId);
  if (at !== undefined) return at;
  const now = Date.now();
  lastFrames.set(threadId, now);
  return now;
}

/** Since when a tool call has been running, or undefined while that is not known. `at`: when its row was made, for a call
 * that started before this window opened. */
export function runningSince(threadId: string, call: { itemId: string; turnId?: string; at?: number }, now: number): number | undefined {
  if (now - missedAt < CATCH_UP_MS) return undefined;
  return toolTurnSeen.get(toolSeenKey(threadId, call.turnId))?.get(call.itemId) ?? call.at;
}

export function subscribeTurnLive(threadId: string | null | undefined, listener: () => void): () => void {
  if (!threadId) return () => {};
  let set = listeners.get(threadId);
  if (!set) listeners.set(threadId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(threadId);
  };
}

export function useTurnLive(threadId: string | null | undefined): TurnLive {
  return useSyncExternalStore(
    (listener) => subscribeTurnLive(threadId, listener),
    () => turnLive(threadId),
    () => turnLive(threadId),
  );
}

/** The live stream restarted without missed frames: drop stale turn state and notify each subscribed thread once. */
export function forgetTurnLive(): void {
  const affected = new Set<string>([...threads.keys(), ...lastFrames.keys(), ...listeners.keys()]);
  threads.clear();
  lastFrames.clear();
  missedAt = Date.now();
  toolTurnSeen.clear();
  lastStartedTurn.clear();
  for (const threadId of affected) notify(threadId);
}

/** Renders again for the frame that ends a silence long enough to be shown, never for each streamed word. */
export function useSilentSince(threadId: string): number {
  return useSyncExternalStore(
    (listener) => subscribeTurnLive(threadId, listener),
    () => silentSince(threadId),
    () => silentSince(threadId),
  );
}

/** Tests only. */
export function resetTurnLive(): void {
  threads.clear();
  lastFrames.clear();
  missedAt = -Infinity;
  toolTurnSeen.clear();
  lastStartedTurn.clear();
}
