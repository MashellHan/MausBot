import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drainPostEndTurnAsyncTools, hasVisibleReplyAfterThoughtTags } from "./async-tool-drain.ts";
import type { AcpSession, AcpTurn } from "./turn-state.ts";
import { AppliedConfig } from "./applied-config.ts";
import { ToolCallDetails } from "./tool-call-details.ts";
import { AcpToolTracker } from "./tool-items.ts";

function makeTurnAndSession() {
  const state: AcpTurn["state"] = {
    settled: false,
    promptSent: true,
    text: "",
    textMessageId: null,
    producedItem: false,
    repliedText: false,
    startupActivity: false,
    stopped: false,
    toolsSinceShown: false,
    thoughtSinceTool: false,
    usagePeak: null,
    usageLast: null,
    usageCompacted: false,
    failedChunk: null,
    cancelling: false,
  };
  const current: AcpTurn = {
    turnId: "turn-1",
    turn: { threadId: "thread-1", cwd: "/tmp", text: "hi" },
    turnConfig: { cli: "agy", fullAuto: true },
    controlsHost: false,
    state,
    acknowledge: () => {},
    asks: new Map(),
    runningTools: new Set(["tc-1"]),
    unkeyedToolIds: [],
    endedToolIds: new Set(),
    ownScreenToolIds: new Set(),
    ownScreen: new Set(),
    toolDetails: new ToolCallDetails(),
    toolItems: new AcpToolTracker(),
    interruptTimer: null,
    stopQuietWatch: null,
    flushAssistantText: () => {},
    receiveModelVariants: () => {},
  };
  const child = Object.assign(new PassThrough(), { exitCode: null }) as unknown as AcpSession["child"];
  const session: AcpSession = {
    child,
    host: {} as AcpSession["host"],
    acp: {} as AcpSession["acp"],
    launch: { command: "agy" },
    env: {},
    cwd: "/tmp",
    contractKey: "k",
    sessionKey: null,
    sessionId: "s-1",
    sessionConfigResult: null,
    modeVersion: 0,
    initResult: null,
    authenticated: true,
    idleTimer: null,
    appliedConfig: new AppliedConfig(),
    closing: false,
    dead: false,
    stderr: "",
    current,
  };
  return { session, current };
}

describe("hasVisibleReplyAfterThoughtTags", () => {
  it("ignores <thought>/<thinking> blocks across chunks until non-whitespace visible prose arrives", () => {
    const parser = { inThoughtTag: null as "thought" | "thinking" | null, carry: "" };
    expect(hasVisibleReplyAfterThoughtTags("<tho", parser)).toBe(false);
    expect(hasVisibleReplyAfterThoughtTags("ught>internal reasoning", parser)).toBe(false);
    expect(hasVisibleReplyAfterThoughtTags("</thought>   \n", parser)).toBe(false);
    expect(hasVisibleReplyAfterThoughtTags("<thinking>more thought</thinking>", parser)).toBe(false);
    expect(hasVisibleReplyAfterThoughtTags("Final answer.", parser)).toBe(true);
  });
});

describe("drainPostEndTurnAsyncTools", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not truncate drain to replyQuietMs on <thought> + usage_update before final reply arrives", async () => {
    vi.useFakeTimers();
    const { session, current } = makeTurnAndSession();
    let resolved = false;
    const draining = drainPostEndTurnAsyncTools(
      { replyQuietMs: 500, modelWaitMs: 5_000, textedProbeMs: 1_000, maxWaitMs: 10_000 },
      session,
      current,
      10_000,
    ).then(() => {
      resolved = true;
    });

    current.runningTools.clear();
    current.onPostEndActivity?.({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
    current.onPostEndActivity?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<thought>waiting cleanly" } });
    current.onPostEndActivity?.({ sessionUpdate: "usage_update", used: 100, size: 1000 });

    // Must wait on modelWaitMs (5s), not the 500ms replyQuietMs shortcut after usage_update.
    await vi.advanceTimersByTimeAsync(1_200);
    expect(resolved).toBe(false);

    current.onPostEndActivity?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "</thought>Real answer." } });
    current.onPostEndActivity?.({ sessionUpdate: "usage_update", used: 120, size: 1000 });
    await vi.advanceTimersByTimeAsync(500);
    await draining;
    expect(resolved).toBe(true);
  });

  it("keeps draining for the full async tool window when only an internal WAIT_FOR_* marker preceded end_turn", async () => {
    vi.useFakeTimers();
    const { session, current } = makeTurnAndSession();
    current.state.text = "WAIT_FOR_FIN_TRADER_0950_PATROL";
    let resolved = false;
    const draining = drainPostEndTurnAsyncTools(
      { replyQuietMs: 500, modelWaitMs: 5_000, textedProbeMs: 1_000, maxWaitMs: 30_000 },
      session,
      current,
      30_000,
    ).then(() => {
      resolved = true;
    });

    // Must not cut short at textedProbeMs (1s) because the pre-end_turn text was only a wait marker.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(resolved).toBe(false);

    current.runningTools.clear();
    current.onPostEndActivity?.({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
    current.state.text = "Final patrol summary.";
    current.onPostEndActivity?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final patrol summary." } });
    current.onPostEndActivity?.({ sessionUpdate: "usage_update", used: 120, size: 1000 });
    await vi.advanceTimersByTimeAsync(500);
    await draining;
    expect(resolved).toBe(true);
  });

  it("wakes immediately when stopped or closing during post-end_turn wait", async () => {
    vi.useFakeTimers();
    const { session, current } = makeTurnAndSession();
    let settled = false;
    const draining = drainPostEndTurnAsyncTools(
      { maxWaitMs: 30_000 },
      session,
      current,
      30_000,
    ).then(() => {
      settled = true;
    });

    current.state.stopped = true;
    current.onPostEndActivity?.();
    await draining;
    expect(settled).toBe(true);
  });
});
