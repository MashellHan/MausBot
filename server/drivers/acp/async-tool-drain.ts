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
  const hasTextBeforeEnd = state.repliedText || state.text.trim().length > 0;
  const initialToolWaitMs = hasTextBeforeEnd ? Math.min(drainCfg.textedProbeMs ?? 5_000, maxWaitMs) : maxWaitMs;
  await new Promise<void>((resolve) => {
    let done = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let capTimer: ReturnType<typeof setTimeout> | null = null;
    let sawPostEndUpdate = false;
    let sawPostEndReplyText = false;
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
      if (kind === "tool_call" || kind === "tool_call_update" || kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        sawPostEndUpdate = true;
      }
      if (kind === "tool_call") {
        sawPostEndReplyText = false;
      } else if (kind === "agent_message_chunk" && typeof u?.content?.text === "string" && u.content.text.trim().length > 0) {
        sawPostEndReplyText = true;
      }
      armIdleWait(kind);
    };
    capTimer = setTimeout(finish, maxWaitMs);
    capTimer.unref?.();
    current.onPostEndActivity = onActivity;
    armIdleWait();
  });
}
