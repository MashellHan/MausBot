import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensureDirs } from "../../config.ts";
import {
  DELIVERED_OUTPUT_CLOSE,
  DELIVERED_OUTPUT_MAX_REPLIES,
  DELIVERED_OUTPUT_OPEN,
  DELIVERED_OUTPUT_REPLY_CHARS,
  DELIVERED_OUTPUT_TOTAL_CHARS,
  DeliveredOutputCollector,
  deleteDeliveredOutput,
  formatDeliveredOutputBlock,
  readDeliveredOutput,
  withDeliveredOutputBlock,
  writeDeliveredOutput,
} from "./delivered-output.ts";

describe("delivered-output ledger", () => {
  it("persists per-session replies and drops them on delete or mismatched sessionId", () => {
    ensureDirs();
    const scope = "test-delivered-output";
    const threadId = `thread-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;
    expect(readDeliveredOutput(scope, threadId, sessionId)).toBeNull();

    writeDeliveredOutput(scope, threadId, sessionId, {
      sessionId,
      replies: ["first reply", "second reply", "third reply"],
    });
    expect(readDeliveredOutput(scope, threadId, sessionId)).toEqual({
      sessionId,
      replies: ["second reply", "third reply"],
    });
    expect(readDeliveredOutput(scope, threadId, `other-${sessionId}`)).toBeNull();

    deleteDeliveredOutput(scope, threadId, sessionId);
    expect(readDeliveredOutput(scope, threadId, sessionId)).toBeNull();
  });

  it("clips long replies and keeps the formatted block within the total character budget", () => {
    const longOne = `HEAD-1\n${"a".repeat(DELIVERED_OUTPUT_REPLY_CHARS + 500)}\nTAIL-1`;
    const longTwo = `HEAD-2\n${"b".repeat(DELIVERED_OUTPUT_REPLY_CHARS + 500)}\nTAIL-2`;
    const block = formatDeliveredOutputBlock([longOne, longTwo]);
    expect(block.startsWith(DELIVERED_OUTPUT_OPEN)).toBe(true);
    expect(block.endsWith(DELIVERED_OUTPUT_CLOSE)).toBe(true);
    expect(block.length).toBeLessThanOrEqual(DELIVERED_OUTPUT_TOTAL_CHARS);
    expect(block).toContain("HEAD-2");
    expect(block).toContain("TAIL-2");
    expect(block).toContain("\n...\n");
  });

  it("collects non-empty chunks, appends up to max replies, and skips when disabled", () => {
    ensureDirs();
    const scope = "test-delivered-collector";
    const threadId = `thread-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;

    const c1 = new DeliveredOutputCollector();
    c1.record("   ");
    expect(c1.hasOutput()).toBe(false);
    c1.commit(scope, threadId, sessionId, false);
    expect(readDeliveredOutput(scope, threadId, sessionId)).toBeNull();

    c1.record("Part one.");
    c1.record("Part two.");
    c1.commit(scope, threadId, sessionId, false);
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toEqual(["Part one.\n\nPart two."]);

    const injected = withDeliveredOutputBlock(scope, threadId, sessionId, "follow-up question", true);
    expect(injected).toContain(DELIVERED_OUTPUT_OPEN);
    expect(injected).toContain("Part one.\n\nPart two.");
    expect(injected.endsWith("\n\nfollow-up question")).toBe(true);
    expect(withDeliveredOutputBlock(scope, threadId, sessionId, "follow-up question", false)).toBe("follow-up question");

    const c2 = new DeliveredOutputCollector();
    c2.record("Reply 2");
    c2.commit(scope, threadId, sessionId, false);
    const c3 = new DeliveredOutputCollector();
    c3.record("Reply 3");
    c3.commit(scope, threadId, sessionId, false);
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toHaveLength(DELIVERED_OUTPUT_MAX_REPLIES);
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toEqual(["Reply 2", "Reply 3"]);

    // Replaced/rebuilt session resets older replies on commit.
    const c4 = new DeliveredOutputCollector();
    c4.record("Fresh reply");
    c4.commit(scope, threadId, sessionId, true);
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toEqual(["Fresh reply"]);

    deleteDeliveredOutput(scope, threadId, sessionId);
  });

  it("finalizes compaction by replacing stale pre-compaction replies with current-turn output or clearing when empty", () => {
    ensureDirs();
    const scope = "test-delivered-finalize";
    const threadId = `thread-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;

    writeDeliveredOutput(scope, threadId, sessionId, {
      sessionId,
      replies: ["Pre-compaction reply 1", "Pre-compaction reply 2"],
    });

    // Compaction with delivered output in this turn replaces old entries atomically (even if the turn later errored).
    const withNewOutput = new DeliveredOutputCollector();
    withNewOutput.record("Post-compaction partial reply.");
    withNewOutput.finalize(scope, threadId, sessionId, { compacted: true, replaced: false, completed: false });
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toEqual(["Post-compaction partial reply."]);

    // Compaction with no output delivered in this turn clears the stale ledger.
    const emptyTurn = new DeliveredOutputCollector();
    emptyTurn.finalize(scope, threadId, sessionId, { compacted: true, replaced: false, completed: true });
    expect(readDeliveredOutput(scope, threadId, sessionId)).toBeNull();

    // Non-compacted incomplete turn does not clobber existing replies when completed is false.
    writeDeliveredOutput(scope, threadId, sessionId, { sessionId, replies: ["Prior reply"] });
    const cancelled = new DeliveredOutputCollector();
    cancelled.record("Uncommitted");
    cancelled.finalize(scope, threadId, sessionId, { compacted: false, replaced: false, completed: false });
    expect(readDeliveredOutput(scope, threadId, sessionId)?.replies).toEqual(["Prior reply"]);

    deleteDeliveredOutput(scope, threadId, sessionId);
  });

  it("includes in-flight collector chunks in the delivered-output block and drops pre-compaction replies when compacted", () => {
    ensureDirs();
    const scope = "test-delivered-inflight";
    const threadId = `thread-${randomUUID()}`;
    const sessionId = `session-${randomUUID()}`;

    writeDeliveredOutput(scope, threadId, sessionId, {
      sessionId,
      replies: ["Old turn reply"],
    });
    const inFlight = new DeliveredOutputCollector();
    inFlight.record("First segment before retry.");

    const normalRetry = withDeliveredOutputBlock(scope, threadId, sessionId, "continue", true, inFlight, false);
    expect(normalRetry).toContain("Old turn reply");
    expect(normalRetry).toContain("First segment before retry.");
    expect(normalRetry.endsWith("\n\ncontinue")).toBe(true);

    const compactedRetry = withDeliveredOutputBlock(scope, threadId, sessionId, "continue", true, inFlight, true);
    expect(compactedRetry).not.toContain("Old turn reply");
    expect(compactedRetry).toContain("First segment before retry.");
    expect(compactedRetry.endsWith("\n\ncontinue")).toBe(true);

    deleteDeliveredOutput(scope, threadId, sessionId);
  });
});
