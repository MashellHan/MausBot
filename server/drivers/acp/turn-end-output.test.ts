import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent } from "../../contracts.ts";
import * as procs from "../../procs.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { deleteDeliveredOutput, readDeliveredOutput } from "./delivered-output.ts";
import { extractPromptResultOutput, extractUpdateOutput } from "./turn-end-output.ts";

class MockAcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = 51515;
  private inBuf = "";
  private readonly onRpc: (msg: any, child: MockAcpChild) => void;

  constructor(onRpc: (msg: any, child: MockAcpChild) => void) {
    super();
    this.onRpc = onRpc;
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.inBuf += chunk;
      let nl: number;
      while ((nl = this.inBuf.indexOf("\n")) !== -1) {
        const line = this.inBuf.slice(0, nl);
        this.inBuf = this.inBuf.slice(nl + 1);
        if (!line.trim()) continue;
        this.onRpc(JSON.parse(line), this);
      }
    });
  }

  pushStdout(msg: unknown): void {
    this.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  reply(id: number, result: unknown): void {
    this.pushStdout({ jsonrpc: "2.0", id, result });
  }

  kill(): boolean {
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit("close", 0, null));
    }
    return true;
  }
}

const SUPPORT: AcpSupport = {
  driverKind: "turnEndOutputTest",
  displayName: "Turn-End Output Fixture",
  models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  defaultCli: "fake-turn-end-acp",
  nativeSource: "turn-end-output.acp",
  loginNote: "Sign in",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};

const instances: ProviderInstance[] = [];
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-acp-turn-end-"));
  dirs.push(dir);
  return dir;
}

function mockSpawn(onRpc: (msg: any, child: MockAcpChild) => void) {
  vi.spyOn(procs, "spawnCli").mockImplementation((() => new MockAcpChild(onRpc)) as unknown as typeof procs.spawnCli);
}

async function createInstance(overrides: Partial<AcpSupport> = {}) {
  ensureDirs();
  const driver = createAcpDriver({ ...SUPPORT, ...overrides });
  const instance = await driver.create({
    instanceId: "turn-end-inst",
    displayName: "Turn-End Output Fixture",
    enabled: true,
    config: driver.defaultConfig(),
    environment: {},
  });
  instances.push(instance);
  return { instance, recorder: recordEvents(instance.adapter) };
}

function deltasOf(events: RuntimeEvent[], turnId: string, streamKind: "assistant_text" | "reasoning_text"): string {
  return events
    .filter((e): e is Extract<RuntimeEvent, { type: "content.delta" }> =>
      e.type === "content.delta" && e.turnId === turnId && e.streamKind === streamKind)
    .map((e) => e.delta)
    .join("");
}

function repliesOf(events: RuntimeEvent[], turnId: string): string[] {
  return events
    .filter((e): e is Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }> =>
      e.type === "item.completed" && e.itemType === "assistant_text" && e.turnId === turnId)
    .map((e) => e.text);
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

describe("extractUpdateOutput / extractPromptResultOutput", () => {
  it("extracts text, reasoning, and images from array content blocks and nested prompt results", () => {
    expect(extractUpdateOutput({
      sessionUpdate: "agent_message",
      content: [
        { type: "thinking", text: "step 1. " },
        { type: "reasoning", reasoning: "step 2." },
        { type: "text", text: "Final answer." },
        { type: "tool_use", text: "ignored" },
      ],
    }, "text")).toEqual({ text: "Final answer.", reasoning: "step 1. step 2.", images: [] });

    expect(extractPromptResultOutput({
      stopReason: "end_turn",
      message: {
        role: "assistant",
        content: [
          { type: "thought", thought: "deliberated" },
          { type: "output_text", text: "Done." },
        ],
      },
    })).toEqual({ text: "Done.", reasoning: "deliberated", images: [] });

    expect(extractPromptResultOutput({
      stopReason: "end_turn",
      output: [{ role: "user", text: "ignore user" }, { role: "assistant", text: "kept", reasoning: "why" }],
    })).toEqual({ text: "kept", reasoning: "why", images: [] });
  });
});

describe("ACP turn-end text and reasoning delivery", () => {
  it("emits assistant_text delta for held trailing characters and flushes unclosed <thought> tail to reasoning", async () => {
    const cwd = makeDir();
    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-held" });
      else if (msg.method === "session/prompt") {
        // Trailing `<` and trailing backticks stay in ThoughtTagStreamParser.hold until flush.
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-held", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Value is `" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-held", cwd, text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, turnId, "assistant_text")).toBe("Value is `");
    expect(repliesOf(recorder.events, turnId)).toEqual(["Value is `"]);
  });

  it("flushes unclosed <thought> partial closing tag tail into reasoning_text at turn end", async () => {
    const cwd = makeDir();
    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-unclosed-thought" });
      else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-unclosed-thought", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<thought>thinking</tho" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn", text: "Answer after thought." });
      }
    });

    const { instance, recorder } = await createInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-unclosed-thought", cwd, text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, turnId, "reasoning_text")).toBe("thinking</tho");
    expect(deltasOf(recorder.events, turnId, "assistant_text")).toBe("Answer after thought.");
    expect(repliesOf(recorder.events, turnId)).toEqual(["Answer after thought."]);
  });

  it("handles non-chunk agent_message/agent_thought and array content blocks without duplicating streamed chunks", async () => {
    const cwd = makeDir();
    let promptCount = 0;
    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-nonchunk" });
      else if (msg.method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          // Turn 1: only non-chunk agent_thought + agent_message with array content blocks.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-nonchunk", update: { sessionUpdate: "agent_thought", content: [{ type: "thinking", text: "quiet plan" }] } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s-nonchunk",
              update: {
                sessionUpdate: "agent_message",
                content: [
                  { type: "reasoning", text: "duplicate ignored" },
                  { type: "text", text: "Delivered at turn end." },
                ],
              },
            },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        } else {
          // Turn 2: streamed chunks followed by a redundant non-chunk summary.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-nonchunk", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "streamed thought" } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-nonchunk", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Streamed reply." } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-nonchunk", update: { sessionUpdate: "agent_thought", content: { type: "text", text: "streamed thought" } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-nonchunk", update: { sessionUpdate: "agent_message", content: [{ type: "text", text: "Streamed reply." }] } },
          });
          child.reply(msg.id, { stopReason: "end_turn", text: "Streamed reply.", reasoning: "streamed thought" });
        }
      }
    });

    const { instance, recorder } = await createInstance();
    const first = await instance.adapter.sendTurn({ threadId: "t-nonchunk", cwd, text: "first" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, first.turnId, "reasoning_text")).toBe("quiet plan");
    expect(deltasOf(recorder.events, first.turnId, "assistant_text")).toBe("Delivered at turn end.");
    expect(repliesOf(recorder.events, first.turnId)).toEqual(["Delivered at turn end."]);

    const second = await instance.adapter.sendTurn({ threadId: "t-nonchunk", cwd, text: "second" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, second.turnId, "reasoning_text")).toBe("streamed thought");
    expect(deltasOf(recorder.events, second.turnId, "assistant_text")).toBe("Streamed reply.");
    expect(repliesOf(recorder.events, second.turnId)).toEqual(["Streamed reply."]);
  });

  it("extracts text and reasoning from final session/prompt result without empty_turn, and skips when chunks streamed", async () => {
    const cwd = makeDir();
    let promptCount = 0;
    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-result" });
      else if (msg.method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          child.reply(msg.id, {
            stopReason: "end_turn",
            reasoning: "Result-only reasoning.",
            text: "Result-only reply.",
          });
        } else {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-result", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Already streamed." } } },
          });
          child.reply(msg.id, {
            stopReason: "end_turn",
            reasoning: "Late reasoning still allowed.",
            text: "Already streamed.",
          });
        }
      }
    });

    const { instance, recorder } = await createInstance();
    const first = await instance.adapter.sendTurn({ threadId: "t-result", cwd, text: "one" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === first.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, first.turnId, "reasoning_text")).toBe("Result-only reasoning.");
    expect(deltasOf(recorder.events, first.turnId, "assistant_text")).toBe("Result-only reply.");
    expect(repliesOf(recorder.events, first.turnId)).toEqual(["Result-only reply."]);

    const second = await instance.adapter.sendTurn({ threadId: "t-result", cwd, text: "two" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === second.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(deltasOf(recorder.events, second.turnId, "reasoning_text")).toBe("Late reasoning still allowed.");
    expect(deltasOf(recorder.events, second.turnId, "assistant_text")).toBe("Already streamed.");
    expect(repliesOf(recorder.events, second.turnId)).toEqual(["Already streamed."]);
  });

  it("preserves buffered reasoning tail even when an error reply fails the turn", async () => {
    const cwd = makeDir();
    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-err-tail" });
      else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s-err-tail",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: '403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization."}}<thought>tail reasoning</tho',
              },
            },
          },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-err-tail", cwd, text: "hi" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(deltasOf(recorder.events, turnId, "reasoning_text")).toBe("tail reasoning</tho");
    expect(repliesOf(recorder.events, turnId)).toEqual([]);
  });

  it("preserves current-turn output after compaction (on end_turn and post-output failure) and clears when compacted with no output", async () => {
    const cwd = makeDir();
    const threadId = "t-compaction-ledger";
    const sessionId = "s-compaction-ledger";
    const seenPrompts: string[] = [];
    let promptCount = 0;

    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId });
      else if (msg.method === "session/prompt") {
        promptCount += 1;
        seenPrompts.push(String(msg.params?.prompt?.[0]?.text ?? ""));
        if (promptCount === 1) {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 120_000, size: 200_000 } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pre-compaction reply." } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        } else if (promptCount === 2) {
          // Compaction collapses context mid-turn, then the turn still delivers a new answer.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 40_000, size: 200_000 } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Post-compaction reply." } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        } else if (promptCount === 3) {
          // Compaction mid-turn with partial output followed by an RPC error: delivered output must survive.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 150_000, size: 200_000 } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 30_000, size: 200_000 } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial answer before error." } } },
          });
          child.pushStdout({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "stream interrupted" } });
        } else {
          // Compaction with no visible output produced clears the stale ledger.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 150_000, size: 200_000 } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", used: 20_000, size: 200_000 } },
          });
          child.pushStdout({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "empty compaction failure" } });
        }
      }
    });

    try {
      const { instance, recorder } = await createInstance({ retainsAssistantText: false });
      const promptOpts = { systemStable: "Standing rules.", systemVolatile: "Volatile notes." };

      const t1 = await instance.adapter.sendTurn({ threadId, cwd, text: "turn 1", ...promptOpts });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true });
      expect(readDeliveredOutput(SUPPORT.driverKind, threadId, sessionId)?.replies).toEqual(["Pre-compaction reply."]);

      const t2 = await instance.adapter.sendTurn({ threadId, cwd, text: "turn 2", ...promptOpts });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true });
      expect(readDeliveredOutput(SUPPORT.driverKind, threadId, sessionId)?.replies).toEqual(["Post-compaction reply."]);

      const t3 = await instance.adapter.sendTurn({ threadId, cwd, text: "turn 3", ...promptOpts });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t3.turnId)).toMatchObject({ ok: false });
      expect(seenPrompts[2]).toContain("Post-compaction reply.");
      expect(seenPrompts[2]).not.toContain("Pre-compaction reply.");
      expect(readDeliveredOutput(SUPPORT.driverKind, threadId, sessionId)?.replies).toEqual(["Partial answer before error."]);

      const t4 = await instance.adapter.sendTurn({ threadId, cwd, text: "turn 4", ...promptOpts });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t4.turnId)).toMatchObject({ ok: false });
      expect(seenPrompts[3]).toContain("Partial answer before error.");
      expect(readDeliveredOutput(SUPPORT.driverKind, threadId, sessionId)).toBeNull();
    } finally {
      deleteDeliveredOutput(SUPPORT.driverKind, threadId, sessionId);
    }
  });

  it("retains pre-retry and post-retry delivered output across toolCallLoopFollowUp retries and later resumes", async () => {
    const cwd = makeDir();
    const threadId = "t-loop-retry-ledger";
    const sessionId = "s-loop-retry-ledger";
    const seenPrompts: string[] = [];
    let promptCount = 0;

    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId });
      else if (msg.method === "session/prompt") {
        promptCount += 1;
        seenPrompts.push(String(msg.params?.prompt?.[0]?.text ?? ""));
        if (promptCount === 1) {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First segment before loop stop." } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32603,
              message: "Tool-call loop protection stopped this turn.",
              data: { code: "LOOP_DETECTED" },
            },
          });
        } else if (promptCount === 2) {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second segment after retry." } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        } else {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Follow-up reply." } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        }
      }
    });

    try {
      const { instance, recorder } = await createInstance({ retainsAssistantText: false });

      const t1 = await instance.adapter.sendTurn({ threadId, cwd, text: "investigate" });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true, stopReason: null });
      expect(repliesOf(recorder.events, t1.turnId)).toEqual([
        "First segment before loop stop.",
        "Second segment after retry.",
      ]);
      // The retry continuation prompt itself already sees the first delivered segment.
      expect(seenPrompts[1]).toContain("First segment before loop stop.");
      expect(readDeliveredOutput(SUPPORT.driverKind, threadId, sessionId)?.replies).toEqual([
        "First segment before loop stop.\n\nSecond segment after retry.",
      ]);

      const t2 = await instance.adapter.sendTurn({ threadId, cwd, text: "next question" });
      expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true, stopReason: null });
      expect(seenPrompts[2]).toContain("First segment before loop stop.");
      expect(seenPrompts[2]).toContain("Second segment after retry.");
    } finally {
      deleteDeliveredOutput(SUPPORT.driverKind, threadId, sessionId);
    }
  });

  it("preserves text streamed before and after OpenCode compaction and opencode/retry boundaries including non-chunk final replies", async () => {
    const cwd = makeDir();
    const sessionId = "s-opencode-resume";
    let promptCount = 0;

    mockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId });
      else if (msg.method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          // Turn 1: text before compaction -> usage collapse -> OpenCode retry boundary -> non-chunk final text.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", usage: { used: 140_000, size: 200_000 } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment before compaction." } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "usage_update", usage: { used: 42_000, size: 200_000 } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Segment before retry." } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "session_info_update", _meta: { "opencode/retry": { attempt: 1 } } } },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message", content: [{ type: "text", text: "Final segment after retry." }] } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        } else {
          // Turn 2: resumed session continues cleanly with a prompt-result reply after compaction.
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Resumed continuation." } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        }
      }
    });

    const { instance, recorder } = await createInstance({ driverKind: "opencodeGo", displayName: "OpenCode" });
    const t1 = await instance.adapter.sendTurn({ threadId: "t-oc-resume", cwd, text: "first turn" });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(repliesOf(recorder.events, t1.turnId)).toEqual([
      "Segment before compaction.",
      "Segment before retry.",
      "Final segment after retry.",
    ]);
    expect(deltasOf(recorder.events, t1.turnId, "assistant_text")).toBe(
      "Segment before compaction.Segment before retry.Final segment after retry.",
    );

    const t2 = await instance.adapter.sendTurn({ threadId: "t-oc-resume", cwd, text: "continue", resumeCursor: sessionId });
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId)).toMatchObject({ ok: true, stopReason: null });
    expect(repliesOf(recorder.events, t2.turnId)).toEqual(["Resumed continuation."]);
  });
});
