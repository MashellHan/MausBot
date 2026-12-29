import { isInternalWaitMarker, stripLeakedSystemHarnessMessages } from "../../../shared/system-message-guard.ts";
import { stripThoughtTags } from "../../../shared/thought-tags.ts";
import type { PromptSplitReceipt } from "../prompt-split.ts";
import { extractUpdateOutput } from "./turn-end-output.ts";
import type { AcpSession, AcpTurn } from "./turn-state.ts";

/** Options controlling post-`end_turn` async tool drain for Antigravity CLI 1.5.x, which can
 *  resolve `session/prompt` with `stopReason: "end_turn"` while an async `run_command` is still
 *  `in_progress`, then stream the tool completion and final `agent_message_chunk` afterward. */
export interface AsyncToolDrainConfig {
  /** Idle window after a post-end_turn reply finishes (usage_update or last chunk). */
  replyQuietMs?: number;
  /** Wait window for the model to think between a post-end_turn tool completion and its next update. */
  modelWaitMs?: number;
  /** Short probe window when the turn already produced visible text before end_turn. */
  textedProbeMs?: number;
  /** Hard cap for waiting on an open tool or post-end_turn continuation. */
  maxWaitMs?: number;
}

export type AsyncToolDrainOption = boolean | AsyncToolDrainConfig;

/** Lightweight streaming tracker for `<thought>` / `<thinking>` tags in post-`end_turn` chunks so
 *  monologue inside `<thought>...</thought>` does not mark visible reply text as arrived prematurely. */
export function hasVisibleReplyAfterThoughtTags(
  chunk: string,
  state: { inThoughtTag: "thought" | "thinking" | null; carry: string },
): boolean {
  let data = state.carry + chunk;
  state.carry = "";
  let pos = 0;
  let visible = false;
  while (pos < data.length) {
    if (state.inThoughtTag) {
      const closeIdx = data.toLowerCase().indexOf(`</${state.inThoughtTag}`, pos);
      if (closeIdx === -1) {
        const tailStart = Math.max(pos, data.length - (`</${state.inThoughtTag}>`.length + 4));
        state.carry = data.slice(tailStart);
        return visible;
      }
      const closeRe = new RegExp(`^<\\/\\s*${state.inThoughtTag}\\s*>`, "i");
      const m = closeRe.exec(data.slice(closeIdx));
      if (!m) {
        const rest = data.slice(closeIdx);
        if (!rest.includes(">") && !rest.includes("\n") && rest.length < 32) {
          state.carry = rest;
          return visible;
        }
        pos = closeIdx + 1;
        continue;
      }
      state.inThoughtTag = null;
      pos = closeIdx + m[0].length;
      continue;
    }
    const lt = data.indexOf("<", pos);
    if (lt === -1) {
      if (data.slice(pos).trim().length > 0) visible = true;
      return visible;
    }
    if (data.slice(pos, lt).trim().length > 0) visible = true;
    const rest = data.slice(lt);
    const openMatch = /^<\s*(thought|thinking)\b[^>]*>/i.exec(rest);
    if (openMatch) {
      state.inThoughtTag = openMatch[1]!.toLowerCase() as "thought" | "thinking";
      pos = lt + openMatch[0].length;
      continue;
    }
    const compact = rest.toLowerCase().replace(/^<\s+/, "<");
    if (!rest.includes(">") && !rest.includes("\n") && rest.length < 64) {
      if ("<thought".startsWith(compact) || "<thinking".startsWith(compact) || /^<(?:thought|thinking)\s[^>]*$/i.test(compact)) {
        state.carry = rest;
        return visible;
      }
    }
    // Literal `<` that cannot start `<thought>` / `<thinking>` is visible text.
    visible = true;
    pos = lt + 1;
  }
  return visible;
}

export async function drainPostEndTurnAsyncTools(
  option: AsyncToolDrainOption | undefined,
  session: AcpSession,
  current: AcpTurn,
  promptIdleMs: number,
): Promise<void> {
  const { state } = current;
  if (!option || current.runningTools.size === 0 || state.stopped || session.closing || state.settled) return;
  const drainCfg = typeof option === "object" ? option : {};
  const replyQuietMs = drainCfg.replyQuietMs ?? 2_000;
  const modelWaitMs = drainCfg.modelWaitMs ?? Math.min(60_000, promptIdleMs);
  const maxWaitMs = drainCfg.maxWaitMs ?? promptIdleMs;
  const visibleBeforeEnd = stripThoughtTags(stripLeakedSystemHarnessMessages(state.text));
  const hasTextBeforeEnd = state.repliedText || (visibleBeforeEnd.trim().length > 0 && !isInternalWaitMarker(visibleBeforeEnd));
  const initialToolWaitMs = hasTextBeforeEnd ? Math.min(drainCfg.textedProbeMs ?? 5_000, maxWaitMs) : maxWaitMs;
  await new Promise<void>((resolve) => {
    let done = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;
    let sawPostEndUpdate = false;
    let sawPostEndReplyText = false;
    const thoughtState: { inThoughtTag: "thought" | "thinking" | null; carry: string } = {
      inThoughtTag: null,
      carry: "",
    };
    const finish = () => {
      if (done) return;
      done = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (capTimer) clearTimeout(capTimer);
      if (current.onPostEndActivity === onActivity) current.onPostEndActivity = undefined;
      resolve();
    };
    const armIdleWait = (lastKind?: string) => {
      if (idleTimer) clearTimeout(idleTimer);
      if (state.settled || state.stopped || session.closing) { finish(); return; }
      let waitMs: number;
      if (current.runningTools.size > 0) {
        waitMs = sawPostEndUpdate ? maxWaitMs : initialToolWaitMs;
      } else if (sawPostEndReplyText) {
        // Antigravity emits usage_update right after the last agent_message_chunk.
        waitMs = lastKind === "usage_update" ? Math.min(500, replyQuietMs) : replyQuietMs;
      } else {
        waitMs = modelWaitMs;
      }
      idleTimer = setTimeout(finish, waitMs);
      idleTimer.unref?.();
    };
    const onActivity = (u?: Record<string, any>) => {
      if (state.settled || state.stopped || session.closing) { finish(); return; }
      const kind = typeof u?.sessionUpdate === "string" ? u.sessionUpdate : undefined;
      if (kind === "tool_call" || kind === "tool_call_update" || kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "agent_message" || kind === "agent_thought") {
        sawPostEndUpdate = true;
      }
      if (kind === "tool_call") {
        sawPostEndReplyText = false;
      } else if (kind === "agent_message_chunk" || kind === "agent_message") {
        const text = extractUpdateOutput(u, "text").text;
        if (text.length > 0 && hasVisibleReplyAfterThoughtTags(text, thoughtState) && !isInternalWaitMarker(state.text)) {
          sawPostEndReplyText = true;
        }
      }
      armIdleWait(kind);
    };
    capTimer = setTimeout(finish, maxWaitMs);
    capTimer.unref?.();
    current.onPostEndActivity = onActivity;
    armIdleWait();
  });
}

export interface PostEndTurnSettlement {
  reason: unknown;
  final: any;
  threadId: string;
  session: AcpSession;
  current: AcpTurn;
  promptIdleMs: number;
  drainOption: AsyncToolDrainOption | undefined;
  displayName: string;
  turnId: string;
  base: (threadId: string, turnId: string) => Record<string, any>;
  emit: (event: any) => void;
  settle: (threadId: string, session: AcpSession, ok: boolean, stopReason: string | null) => void;
  acpStopFailure: (final: any, displayName: string) => { message: string };
}

/** Helper to record post-`end_turn` reply receipt checks for `session/prompt` results. */
export function recordSplitReceiptAfterPrompt(
  pendingSplitReceipt: { key: string; receipt: PromptSplitReceipt; previous: PromptSplitReceipt | null } | null,
  driverKind: string,
  state: AcpTurn["state"],
  deleteReceipt: (driverKind: string, key: string) => void,
  writeReceipt: (driverKind: string, key: string, receipt: PromptSplitReceipt) => void,
): void {
  if (!pendingSplitReceipt) return;
  if (state.usageCompacted) {
    deleteReceipt(driverKind, pendingSplitReceipt.key);
    return;
  }
  const previousLastUsed = typeof pendingSplitReceipt.previous?.lastUsed === "number"
    ? pendingSplitReceipt.previous.lastUsed
    : undefined;
  const lastUsed = state.usageLast ?? previousLastUsed;
  writeReceipt(driverKind, pendingSplitReceipt.key, {
    ...pendingSplitReceipt.receipt,
    ...(lastUsed === undefined ? {} : { lastUsed }),
    ...(state.usagePeak === null ? {} : { peakUsed: state.usagePeak }),
  });
}

export async function settlePromptCompletion(input: PostEndTurnSettlement): Promise<void> {
  const { reason, final, threadId, session, current, promptIdleMs, drainOption, displayName, turnId, base, emit, settle, acpStopFailure } = input;
  if (reason === "end_turn") {
    await drainPostEndTurnAsyncTools(drainOption, session, current, promptIdleMs);
    const postDrainFailure = current.state.failedChunk?.failure;
    if (postDrainFailure && !current.state.stopped && !current.state.settled) {
      current.flushAssistantText();
      throw typeof postDrainFailure === "string" ? new Error(postDrainFailure) : postDrainFailure;
    }
    settle(threadId, session, true, null);
  } else if (reason === "cancelled" || current.state.stopped) {
    settle(threadId, session, true, "cancelled");
  } else {
    emit({ ...base(threadId, turnId), type: "runtime.error", ...acpStopFailure(final, displayName) });
    settle(threadId, session, false, typeof reason === "string" ? reason : "failed");
  }
}
