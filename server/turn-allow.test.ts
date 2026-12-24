import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TurnAllowStore, turnAllowToolKey } from "./turn-allow.ts";

describe("turnAllowToolKey", () => {
  it("uses resolved MCP toolAllowKey when available", () => {
    const key = turnAllowToolKey({
      permission: true,
      turnId: "turn-1",
      tool: "mcp__github__list_issues",
      providerInstanceId: "claude",
      toolAllowKey: "mcp:claude:github:list_issues",
    });
    expect(key).toBe("mcp:claude:github:list_issues");
  });

  it("derives a provider-scoped key for built-in tools", () => {
    const key = turnAllowToolKey({
      permission: true,
      turnId: "turn-1",
      tool: "Read",
      providerInstanceId: "claude",
    });
    expect(key).toBe("tool:claude:read");
  });

  it("refuses outbound tools, ask-a-person tools, sandbox widenings, local-computer, and guest/link turns", () => {
    const base = { permission: true, turnId: "turn-1", tool: "Read", providerInstanceId: "claude" };
    for (const tool of ["exec", "Bash", "other", "mcp__unknown__read"]) expect(turnAllowToolKey({ ...base, tool })).toBeNull();
    expect(turnAllowToolKey({ ...base, permission: false })).toBeNull();
    expect(turnAllowToolKey({ ...base, turnId: "" })).toBeNull();
    expect(turnAllowToolKey({ ...base, tool: "AskUserQuestion" })).toBeNull();
    expect(turnAllowToolKey({ ...base, tool: "mcp__gmail__send_email" })).toBeNull();
    expect(turnAllowToolKey({ ...base, requiresExplicitApproval: true })).toBeNull();
    expect(turnAllowToolKey({ ...base, approvalScope: "local-computer" })).toBeNull();
    expect(turnAllowToolKey({ ...base, guestDriven: true })).toBeNull();
    expect(turnAllowToolKey({ ...base, linkHeld: true })).toBeNull();
  });
});

describe("TurnAllowStore", () => {
  it("keeps composite identifiers separate when clearing or consuming requests", () => {
    const store = new TurnAllowStore();
    store.grant("a:b", "c", "read");
    store.stagePending("a:b", "c", "turn", "read");
    expect(store.allows("a", "b:c", "read")).toBe(false);
    expect(store.consumePending("a", "b:c")).toBeUndefined();
    store.clearTurn("a");
    expect(store.allows("a:b", "c", "read")).toBe(true);
  });

  it("allows matching tool calls only within the granted thread and turn", () => {
    const store = new TurnAllowStore();
    store.grant("thread-1", "turn-1", "tool:claude:read");

    expect(store.allows("thread-1", "turn-1", "tool:claude:read")).toBe(true);
    expect(store.allows("thread-1", "turn-1", "tool:claude:bash")).toBe(false);
    expect(store.allows("thread-1", "turn-2", "tool:claude:read")).toBe(false);
    expect(store.allows("thread-2", "turn-1", "tool:claude:read")).toBe(false);
  });

  it("clears grants and pending entries when the turn ends", () => {
    const store = new TurnAllowStore();
    store.stagePending("thread-1", "req-1", "turn-1", "tool:claude:read");
    store.grant("thread-1", "turn-1", "tool:claude:read");
    store.grant("thread-1", "turn-2", "tool:claude:grep");

    store.clearTurn("thread-1", "turn-1");
    expect(store.allows("thread-1", "turn-1", "tool:claude:read")).toBe(false);
    expect(store.consumePending("thread-1", "req-1")).toBeUndefined();
    expect(store.allows("thread-1", "turn-2", "tool:claude:grep")).toBe(true);

    store.clearTurn("thread-1");
    expect(store.allows("thread-1", "turn-2", "tool:claude:grep")).toBe(false);
  });

  it("consumes staged pending metadata once", () => {
    const store = new TurnAllowStore();
    store.stagePending("thread-1", "req-1", "turn-1", "tool:claude:read");
    expect(store.consumePending("thread-1", "req-1")).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      toolKey: "tool:claude:read",
    });
    expect(store.consumePending("thread-1", "req-1")).toBeUndefined();
  });

  it("grants a parallel room slot turn-allow when consumed by execThreadId", () => {
    const store = new TurnAllowStore();
    const publicThreadId = "room-thread-1";
    const execThreadId = "room-thread-1:slot-bot-a";
    store.stagePending(execThreadId, "req-slot", "turn-slot", "tool:claude:read");

    expect(store.consumePending(publicThreadId, "req-slot")).toBeUndefined();
    const pending = store.consumePending(execThreadId, "req-slot");
    store.grantIfAllowed(pending, true, "allowed-once", "allow", true);
    expect(store.allows(execThreadId, "turn-slot", "tool:claude:read")).toBe(true);
    expect(store.allows(publicThreadId, "turn-slot", "tool:claude:read")).toBe(false);

    const serverSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(serverSource).toContain("const answerRequest = oneAnswerPerRequest(answerRequestNow);");
    const answerStart = serverSource.indexOf("async function answerRequestNow(");
    const answerEnd = serverSource.indexOf("turnAllows.grantIfAllowed(", answerStart);
    expect(answerStart).toBeGreaterThan(-1);
    expect(answerEnd).toBeGreaterThan(answerStart);
    const answerBlock = serverSource.slice(answerStart, answerEnd);
    expect(answerBlock.indexOf("const execThreadId =")).toBeGreaterThan(-1);
    expect(answerBlock.indexOf("turnAllows.consumePending(execThreadId, requestId)")).toBeGreaterThan(
      answerBlock.indexOf("const execThreadId ="),
    );
  });

  it("isolates parallel room slots when clearing a thread and wires stop/close/resolved teardowns in server/index.ts", () => {
    const store = new TurnAllowStore();
    const roomThread = "room-1";
    const slotA = "room-1:slot-a";
    const slotB = "room-1:slot-b";
    store.grant(slotA, "turn-a", "tool:claude:read");
    store.stagePending(slotA, "req-a", "turn-a", "tool:claude:grep");
    store.grant(slotB, "turn-b", "tool:claude:read");
    store.stagePending(slotB, "req-b", "turn-b", "tool:claude:glob");

    // Clearing one slot (or timeout resolving one request) never touches a sibling slot in the same room.
    store.clearTurn(slotA);
    expect(store.allows(slotA, "turn-a", "tool:claude:read")).toBe(false);
    expect(store.consumePending(slotA, "req-a")).toBeUndefined();
    expect(store.allows(slotB, "turn-b", "tool:claude:read")).toBe(true);
    expect(store.consumePending(slotB, "req-b")).toEqual({
      threadId: slotB,
      turnId: "turn-b",
      toolKey: "tool:claude:glob",
    });

    // Clearing the public room thread also preserves sibling parallel slot grants.
    store.grant(roomThread, "turn-pub", "tool:claude:read");
    store.clearTurn(roomThread);
    expect(store.allows(roomThread, "turn-pub", "tool:claude:read")).toBe(false);
    expect(store.allows(slotB, "turn-b", "tool:claude:read")).toBe(true);

    const serverSource = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const slice = (startMarker: string, endMarker: string) => {
      const start = serverSource.indexOf(startMarker);
      const end = serverSource.indexOf(endMarker, start + startMarker.length);
      expect(start, `missing ${startMarker}`).toBeGreaterThan(-1);
      expect(end, `missing ${endMarker}`).toBeGreaterThan(start);
      return serverSource.slice(start, end);
    };

    // 1. closeOpenApprovals clears only the passed threadId (preserving sibling room slots).
    const closeBlock = slice("function closeOpenApprovals(", "\nfunction requestBehavior(");
    expect(closeBlock).toContain("turnAllows.clearTurn(threadId);");
    expect(closeBlock).not.toContain("turnAllows.clearTurn(roomThreadId)");

    // 2. interruptDirectThread and interruptParkedTurn clear turnAllows synchronously before awaiting interruptTurn.
    const directInterrupt = slice("async function interruptDirectThread(", "\nasync function interruptParkedTurn(");
    expect(directInterrupt.indexOf("turnAllows.clearTurn(threadId, liveTurnByThread.get(threadId));")).toBeGreaterThan(-1);
    expect(directInterrupt.indexOf("turnAllows.clearTurn(threadId, liveTurnByThread.get(threadId));")).toBeLessThan(
      directInterrupt.indexOf(".adapter.interruptTurn(threadId)"),
    );
    const parkedInterrupt = slice("async function interruptParkedTurn(", "\nasync function interruptAllDirectThreads(");
    expect(parkedInterrupt.indexOf("turnAllows.clearTurn(threadId, liveTurnByThread.get(threadId));")).toBeGreaterThan(-1);
    expect(parkedInterrupt.indexOf("turnAllows.clearTurn(threadId, liveTurnByThread.get(threadId));")).toBeLessThan(
      parkedInterrupt.indexOf(".adapter.interruptTurn(threadId)"),
    );

    // 3. request.resolved consumes pending turn-allows for event.threadId (and publicThreadId when distinct).
    const resolvedBlock = slice('case "request.resolved": {', 'case "turn.retrying":');
    expect(resolvedBlock).toContain("turnAllows.consumePending(event.threadId, event.requestId);");
    expect(resolvedBlock).toContain("turnAllows.consumePending(publicThreadId, event.requestId)");
  });
});

import { autoVerdict } from "./auto-approve.ts";

describe("autoVerdict with turnAllowed", () => {
  it("approves matching non-outbound tools for the current request", () => {
    expect(autoVerdict("ask", "Read", { turnAllowed: true })).toEqual({
      approve: "approved Read (this request)",
      source: "turn-allow",
    });
  });

  it("never overrides ask-a-person, sandbox widening, or outbound guards", () => {
    expect(autoVerdict("ask", "AskUserQuestion", { turnAllowed: true })).toEqual({
      approve: null,
      source: "no-grant",
    });
    expect(autoVerdict("ask", "Bash", { turnAllowed: true, requiresExplicitApproval: true })).toEqual({
      approve: null,
      source: "explicit-approval-block",
    });
    expect(autoVerdict("ask", "mcp__gmail__send_email", { turnAllowed: true })).toEqual({
      approve: null,
      source: "outbound-guard",
    });
  });
});
