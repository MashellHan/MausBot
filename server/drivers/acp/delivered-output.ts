// Bounded per-session ledger of delivered assistant replies for ACP harnesses whose runtime omits
// prior assistant response text across session/resume or multi-turn session/prompt calls.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";

export interface DeliveredOutputRecord {
  sessionId: string;
  replies: string[];
}

export const DELIVERED_OUTPUT_MAX_REPLIES = 2;
export const DELIVERED_OUTPUT_REPLY_CHARS = 2_400;
export const DELIVERED_OUTPUT_TOTAL_CHARS = 3_600;
export const DELIVERED_OUTPUT_OPEN =
  "[Already delivered to the user in your previous turn(s) — do NOT repeat, rewrite, or re-send this content; build on it and answer only what is new:]";
export const DELIVERED_OUTPUT_CLOSE = "[End of already-delivered replies]";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const ledgerPath = (scope: string, threadId: string, sessionId: string) =>
  join(DATA_DIR, "delivered-output", digest(JSON.stringify([scope, threadId, sessionId])) + ".json");

function clipReply(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const separator = "\n...\n";
  const budget = Math.max(0, maxChars - separator.length);
  const head = Math.ceil(budget * 0.6);
  const tail = budget - head;
  if (head <= 0 || tail <= 0) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, head).trimEnd()}${separator}${trimmed.slice(trimmed.length - tail).trimStart()}`;
}

export function readDeliveredOutput(scope: string, threadId: string, sessionId: string): DeliveredOutputRecord | null {
  if (!sessionId) return null;
  try {
    const raw = JSON.parse(readFileSync(ledgerPath(scope, threadId, sessionId), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as { sessionId?: unknown; replies?: unknown };
    if (record.sessionId !== sessionId || !Array.isArray(record.replies)) return null;
    const replies = record.replies.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    return replies.length ? { sessionId, replies: replies.slice(-DELIVERED_OUTPUT_MAX_REPLIES) } : null;
  } catch {
    return null;
  }
}

export function writeDeliveredOutput(scope: string, threadId: string, sessionId: string, record: DeliveredOutputRecord): void {
  if (!sessionId) return;
  const replies = record.replies
    .map((reply) => reply.trim())
    .filter(Boolean)
    .slice(-DELIVERED_OUTPUT_MAX_REPLIES);
  if (!replies.length) {
    deleteDeliveredOutput(scope, threadId, sessionId);
    return;
  }
  mkdirSync(join(DATA_DIR, "delivered-output"), { recursive: true, mode: 0o700 });
  writeFileAtomic(ledgerPath(scope, threadId, sessionId), JSON.stringify({ sessionId, replies }), { mode: 0o600 });
}

export function deleteDeliveredOutput(scope: string, threadId: string, sessionId: string): void {
  if (!sessionId) return;
  try {
    rmSync(ledgerPath(scope, threadId, sessionId));
  } catch {}
}

export function formatDeliveredOutputBlock(replies: readonly string[], maxTotalChars = DELIVERED_OUTPUT_TOTAL_CHARS): string {
  const cleaned = replies.map((reply) => reply.trim()).filter(Boolean).slice(-DELIVERED_OUTPUT_MAX_REPLIES);
  if (!cleaned.length) return "";
  const clipped = cleaned.map((reply) => clipReply(reply, Math.min(DELIVERED_OUTPUT_REPLY_CHARS, maxTotalChars)));
  const render = (entries: readonly string[]) => {
    const body = entries.length === 1
      ? entries[0]!
      : entries.map((entry, index) => `[Previous reply ${index + 1}/${entries.length}]\n${entry}`).join("\n\n");
    return `${DELIVERED_OUTPUT_OPEN}\n\n${body}\n\n${DELIVERED_OUTPUT_CLOSE}`;
  };
  let chosen = clipped;
  if (render(chosen).length > maxTotalChars && chosen.length > 1) {
    // Prefer fitting all kept turns proportionally, dropping oldest only if still over budget.
    const perEntry = Math.floor((maxTotalChars - DELIVERED_OUTPUT_OPEN.length - DELIVERED_OUTPUT_CLOSE.length - 80) / chosen.length);
    chosen = perEntry >= 120 ? cleaned.map((reply) => clipReply(reply, perEntry)) : [clipped.at(-1)!];
  }
  if (render(chosen).length > maxTotalChars) {
    const bodyBudget = Math.max(40, maxTotalChars - DELIVERED_OUTPUT_OPEN.length - DELIVERED_OUTPUT_CLOSE.length - 4);
    chosen = [clipReply(chosen.at(-1)!, bodyBudget)];
  }
  return render(chosen);
}

/** Prepends the bounded delivered-output block ahead of a prompt when the harness omits prior assistant
 * replies across session/resume or same-session turns and no full transcript replay already ran. */
export function withDeliveredOutputBlock(
  scope: string,
  threadId: string,
  sessionId: string,
  text: string,
  enabled: boolean,
  inFlight?: DeliveredOutputCollector | null,
  compacted = false,
): string {
  if (!enabled) return text;
  const record = compacted ? null : readDeliveredOutput(scope, threadId, sessionId);
  const inFlightCombined = inFlight?.combinedText();
  const replies = [...(record?.replies ?? []), ...(inFlightCombined ? [inFlightCombined] : [])];
  if (!replies.length) return text;
  const block = formatDeliveredOutputBlock(replies);
  if (!block) return text;
  return text ? `${block}\n\n${text}` : block;
}

export class DeliveredOutputCollector {
  private readonly chunks: string[] = [];

  record(chunk: string): void {
    const trimmed = chunk.trim();
    if (trimmed) this.chunks.push(trimmed);
  }

  hasOutput(): boolean {
    return this.chunks.length > 0;
  }

  combinedText(): string {
    return this.chunks.join("\n\n").trim();
  }

  commit(scope: string, threadId: string, sessionId: string, replaced: boolean): void {
    const combined = this.combinedText();
    if (!combined) return;
    const previous = replaced ? null : readDeliveredOutput(scope, threadId, sessionId);
    const nextReplies = [...(previous?.replies ?? []), clipReply(combined, DELIVERED_OUTPUT_REPLY_CHARS)]
      .slice(-DELIVERED_OUTPUT_MAX_REPLIES);
    writeDeliveredOutput(scope, threadId, sessionId, { sessionId, replies: nextReplies });
  }

  /** Reconciles the persisted delivered-output ledger when a turn completes or errors after compaction.
   * When compaction occurred, prior pre-compaction replies are dropped, while any output already delivered
   * in this turn is preserved atomically; if nothing was delivered, the stale ledger is removed. */
  finalize(
    scope: string,
    threadId: string,
    sessionId: string,
    options: { compacted: boolean; replaced: boolean; completed: boolean },
  ): void {
    if (!sessionId) return;
    if (options.compacted) {
      if (this.hasOutput()) this.commit(scope, threadId, sessionId, true);
      else deleteDeliveredOutput(scope, threadId, sessionId);
      return;
    }
    if (options.completed) this.commit(scope, threadId, sessionId, options.replaced);
  }
}
