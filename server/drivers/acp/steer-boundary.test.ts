// End-to-end ACP live-steer boundary tests when an agent answers the first session/prompt
// while continuing to stream tail agent_message_chunk frames under the same messageId.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { publishedMessages } from "../../harness/text-items.testkit.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { createAcpDriver } from "./core.ts";

const PEER_SCRIPT = `#!/usr/bin/env node
import { createInterface } from "node:readline";

const scenario = process.env.SCRIPTED_ACP_SCENARIO || "thought-then-new-message";
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const result = (id, value) => out({ jsonrpc: "2.0", id, result: value });
const update = (sessionId, payload) =>
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: payload } });
const chunk = (sessionId, text, messageId) =>
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    ...(messageId ? { messageId } : {}),
  });

let activePrompt = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return result(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: "scripted-acp", version: "1.5.14" },
      agentCapabilities: { _meta: { "scripted/midTurnPrompts": true } },
    });
  }
  if (msg.method === "session/new") {
    return result(msg.id, { sessionId: "sess-1" });
  }
  if (msg.method !== "session/prompt") return;

  const sessionId = msg.params.sessionId;
  if (!activePrompt) {
    activePrompt = { id: msg.id, sessionId };
    chunk(sessionId, "Preview ready: [rev30.html](file:///tmp/workspace/rev30", "step-35");
    return;
  }

  const first = activePrompt;
  activePrompt = { id: msg.id, sessionId };
  // Answer the initial prompt before tail chunks for step-35 finish streaming.
  result(first.id, { stopReason: "end_turn" });

  setTimeout(() => {
    chunk(sessionId, ".html) scripts passed syntax check.", "step-35");
    if (scenario === "thought-then-new-message") {
      setTimeout(() => {
        update(sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Assessing the steered question" },
        });
        chunk(sessionId, "Looks clean overall, with one spacing tweak.", "step-37");
        result(msg.id, { stopReason: "end_turn" });
        activePrompt = null;
      }, 25);
    } else if (scenario === "tool-call-after-tail") {
      setTimeout(() => {
        update(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "inspect_layout",
          kind: "read",
          status: "in_progress",
        });
        update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
        });
        chunk(sessionId, "Checked the layout after inspecting.", "step-37");
        result(msg.id, { stopReason: "end_turn" });
        activePrompt = null;
      }, 25);
    } else if (scenario === "direct-new-message") {
      setTimeout(() => {
        chunk(sessionId, "Direct follow-up reply.", "step-37");
        result(msg.id, { stopReason: "end_turn" });
        activePrompt = null;
      }, 25);
    } else if (scenario === "tail-only-settle") {
      result(msg.id, { stopReason: "end_turn" });
      activePrompt = null;
    }
  }, 35);
});
`;

const ScriptedSteerDriver = createAcpDriver({
  driverKind: "scripted-steer-acp",
  displayName: "Scripted Steer ACP",
  models: { default: "default", options: [{ id: "default", label: "Default" }] },
  defaultCli: "scripted-acp",
  nativeSource: "scripted-steer.acp",
  loginNote: "not signed in",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  steer: { kind: "prompt", capability: "scripted/midTurnPrompts" },
});

let scratch: string;
let instance: ProviderInstance | undefined;
let recorder: EventRecorder | undefined;

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "omb-acp-steer-boundary-"));
});

afterEach(async () => {
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  recorder = undefined;
  await removeTempDir(scratch);
});

async function runScenario(scenario: string) {
  const cli = join(scratch, "scripted-acp.mjs");
  writeFileSync(cli, PEER_SCRIPT, "utf8");
  chmodSync(cli, 0o755);
  instance = await ScriptedSteerDriver.create({
    instanceId: `scripted-${scenario}`,
    displayName: "Scripted Steer",
    enabled: true,
    environment: {
      HOME: scratch,
      USERPROFILE: scratch,
      SCRIPTED_ACP_SCENARIO: scenario,
    },
    config: { cli, fullAuto: true },
  }) as ProviderInstance;
  recorder = recordEvents(instance.adapter);

  const threadId = `thread-${scenario}`;
  const { turnId } = await instance.adapter.sendTurn({ threadId, text: "Check rev30.", cwd: scratch });
  await recorder.until(
    (event) => event.turnId === turnId && event.type === "content.delta" && event.delta.includes("rev30"),
  );
  expect(await instance.adapter.steer!(threadId, "How does it look?")).toBe("steered");
  const done = await recorder.until((event) => event.turnId === turnId && event.type === "turn.completed");
  expect(done).toMatchObject({ ok: true });

  const turnEvents = recorder.events.filter((event) => event.turnId === turnId);
  const replies = turnEvents.flatMap((event) =>
    event.type === "item.completed" && event.itemType === "assistant_text" ? [event.text] : [],
  );
  return { replies, published: publishedMessages(turnEvents) };
}

describe("ACP live-steer message boundary", () => {
  it("keeps same-messageId tail chunks intact after the first prompt answers, then flushes before agent_thought_chunk", async () => {
    const { replies, published } = await runScenario("thought-then-new-message");
    const expectedFirst = "Preview ready: [rev30.html](file:///tmp/workspace/rev30.html) scripts passed syntax check.";
    const expectedSecond = "Looks clean overall, with one spacing tweak.";

    expect(replies).toEqual([expectedFirst, expectedSecond]);
    expect(published.map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: expectedFirst, completed: expectedFirst },
      { streamed: expectedSecond, completed: expectedSecond },
    ]);
  });

  it("flushes the completed message cleanly before a tool_call without splitting tail chunks", async () => {
    const { replies, published } = await runScenario("tool-call-after-tail");
    const expectedFirst = "Preview ready: [rev30.html](file:///tmp/workspace/rev30.html) scripts passed syntax check.";
    const expectedSecond = "Checked the layout after inspecting.";

    expect(replies).toEqual([expectedFirst, expectedSecond]);
    expect(published.map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: expectedFirst, completed: expectedFirst },
      { streamed: expectedSecond, completed: expectedSecond },
    ]);
  });

  it("flushes the previous message when a different messageId arrives directly", async () => {
    const { replies, published } = await runScenario("direct-new-message");
    const expectedFirst = "Preview ready: [rev30.html](file:///tmp/workspace/rev30.html) scripts passed syntax check.";
    const expectedSecond = "Direct follow-up reply.";

    expect(replies).toEqual([expectedFirst, expectedSecond]);
    expect(published.map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: expectedFirst, completed: expectedFirst },
      { streamed: expectedSecond, completed: expectedSecond },
    ]);
  });

  it("flushes the intact message on turn settle when only same-messageId tail chunks follow", async () => {
    const { replies, published } = await runScenario("tail-only-settle");
    const expectedFirst = "Preview ready: [rev30.html](file:///tmp/workspace/rev30.html) scripts passed syntax check.";

    expect(replies).toEqual([expectedFirst]);
    expect(published.map(({ streamed, completed }) => ({ streamed, completed }))).toEqual([
      { streamed: expectedFirst, completed: expectedFirst },
    ]);
  });
});
