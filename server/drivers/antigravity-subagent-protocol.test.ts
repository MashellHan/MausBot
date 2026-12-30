import { describe, expect, it } from "vitest";
import {
  antigravityChildToolSessionId,
  antigravitySubagentLaunches,
  classifyAntigravitySubagentToolCall,
  cleanHandle,
  extractAntigravityChildSessionBindings,
  extractChunkText,
  extractOutputModel,
  formatAntigravitySwarmToolPresentation,
  FORWARDED_CHILD_UPDATES,
  identifyAntigravitySwarmToolCall,
  isAntigravityConversationId,
  isAntigravityForwardedChildToolUpdate,
  isRecord,
  isSwarmFallbackTitle,
  mergeToolMeta,
  short,
  splitAntigravityChildToolCallId,
} from "./antigravity-subagent-protocol.ts";

const ROOT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHILD_A = "11111111-2222-4333-8444-555555555555";
const CHILD_B = "22222222-3333-4444-8555-666666666666";
const CHILD_C = "33333333-4444-4555-8666-777777777777";
const CHILD_D = "44444444-5555-4666-8777-888888888888";
const SECRET_TOKEN = "sk-ant-1234567890abcdef123456";

function nestContent(depth: number, leaf: string): unknown {
  let node: unknown = leaf;
  for (let i = 0; i < depth; i += 1) node = { content: node };
  return node;
}

describe("antigravity-subagent-protocol primitives", () => {
  it("validates plain records and rejects null, arrays, and primitives", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("text")).toBe(false);
    expect(isRecord(42)).toBe(false);
  });

  it("trims, redacts secrets, and bounds strings in short()", () => {
    expect(short("  hello world  ")).toBe("hello world");
    expect(short("   \n\t ")).toBeUndefined();
    expect(short("")).toBeUndefined();
    expect(short(123)).toBeUndefined();
    expect(short("x".repeat(250))).toHaveLength(200);
    expect(short("abcdef", 4)).toBe("abcd");

    const redacted = short(`  token ${SECRET_TOKEN}  `, 80);
    expect(redacted).toBeDefined();
    expect(redacted).not.toContain(SECRET_TOKEN);
    expect(redacted).toContain("«redacted");
  });

  it("normalizes handles and validates conversation UUIDs", () => {
    expect(cleanHandle("  @worker-1  ")).toBe("worker-1");
    expect(cleanHandle("@@double")).toBe("@double");
    expect(cleanHandle("plain")).toBe("plain");
    expect(cleanHandle("@")).toBe("");
    expect(cleanHandle(null)).toBe("");
    expect(cleanHandle(99)).toBe("");

    expect(isAntigravityConversationId(CHILD_A)).toBe(true);
    expect(isAntigravityConversationId(CHILD_A.toUpperCase())).toBe(true);
    expect(isAntigravityConversationId(` ${CHILD_A} `)).toBe(false);
    expect(isAntigravityConversationId("11111111-2222-4333-8444-55555555555g")).toBe(false);
    expect(isAntigravityConversationId("not-a-uuid")).toBe(false);
  });
});

describe("forwarded child tool call matching", () => {
  it("splits child and nested grandchild toolCallIds while rejecting root or malformed ids", () => {
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:call-1`, ROOT_ID)).toEqual({
      childSessionId: CHILD_A,
      childToolCallId: "call-1",
    });
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:${CHILD_B}:gc-9`, null)).toEqual({
      childSessionId: CHILD_A,
      childToolCallId: `${CHILD_B}:gc-9`,
    });
    expect(antigravityChildToolSessionId(`${CHILD_A}:call-1`, undefined)).toBe(CHILD_A);

    expect(splitAntigravityChildToolCallId(`${ROOT_ID.toUpperCase()}:step-1`, ` ${ROOT_ID} `)).toBeUndefined();
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:`, ROOT_ID)).toBeUndefined();
    expect(splitAntigravityChildToolCallId(`${CHILD_A}:   `, ROOT_ID)).toBeUndefined();
    expect(splitAntigravityChildToolCallId("prefix:call-1", ROOT_ID)).toBeUndefined();
    expect(splitAntigravityChildToolCallId("plain", ROOT_ID)).toBeUndefined();
  });

  it("gates forwarded child updates strictly by FORWARDED_CHILD_UPDATES and child toolCallId", () => {
    expect([...FORWARDED_CHILD_UPDATES]).toEqual(["tool_call", "tool_call_update", "tool_call_content_chunk"]);
    for (const sessionUpdate of FORWARDED_CHILD_UPDATES) {
      expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate, toolCallId: `${CHILD_A}:c1` }, ROOT_ID)).toBe(true);
    }
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: "agent_message_chunk", toolCallId: `${CHILD_A}:c1` }, ROOT_ID)).toBe(false);
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: 123, toolCallId: `${CHILD_A}:c1` }, ROOT_ID)).toBe(false);
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: "tool_call", toolCallId: 42 }, ROOT_ID)).toBe(false);
    expect(isAntigravityForwardedChildToolUpdate({ sessionUpdate: "tool_call", toolCallId: `${ROOT_ID}:c1` }, ROOT_ID)).toBe(false);
  });
});

describe("swarm identification, presentation, and subagent classification", () => {
  it("resolves swarm tool and action from _meta hierarchy or legacy titles and enforces kind gates", () => {
    expect(identifyAntigravitySwarmToolCall(
      {
        title: "Running read_board",
        kind: "other",
        rawInput: { action: "status" },
        _meta: { is_mcp_tool_call: true, antigravity: { swarm: { tool: "swarm", action: " add " } } },
      },
      { _meta: { is_mcp_tool_call: false, antigravity: { swarm: { tool: "post_message" } } } },
    )).toEqual({ tool: "swarm", action: "add", mcp: true });

    expect(identifyAntigravitySwarmToolCall(
      { title: "  Run swarm?  ", rawInput: { action: " kill " } },
      { update: { _meta: { is_mcp_tool_call: true } } },
    )).toEqual({ tool: "swarm", action: "kill", mcp: true });

    expect(identifyAntigravitySwarmToolCall(
      { title: "Run swarm", rawInput: { action: "status" } },
      { _meta: { is_mcp_tool_call: "yes" } },
    )).toEqual({ tool: "swarm", action: "status", mcp: false });

    expect(identifyAntigravitySwarmToolCall({ title: "Running read_board", kind: "read" })).toEqual({ tool: "read_board", mcp: false });
    expect(identifyAntigravitySwarmToolCall({ title: "Running read_board", kind: "think" })).toBeUndefined();
    expect(identifyAntigravitySwarmToolCall({ title: "Running swarm_wait", kind: "think" })).toEqual({ tool: "swarm_wait", mcp: false });
    expect(identifyAntigravitySwarmToolCall({ title: "Running swarm_wait", kind: "read" })).toBeUndefined();
    expect(identifyAntigravitySwarmToolCall({ title: "Running post_message", kind: "read" })).toBeUndefined();
    expect(identifyAntigravitySwarmToolCall({ title: "Run swarm", kind: "edit" })).toBeUndefined();
    expect(identifyAntigravitySwarmToolCall({ title: "Unknown tool" })).toBeUndefined();
  });

  it("formats all swarm tool presentations and redacts/bounds titles", () => {
    expect(formatAntigravitySwarmToolPresentation("swarm", "ADD", { name: "@alpha" })).toEqual({
      kind: "other",
      title: "Add swarm worker @alpha",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", {})).toEqual({
      kind: "other",
      title: "Add swarm worker",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "@w", tasks: ["a", "b", "c"] })).toEqual({
      kind: "other",
      title: "Add 3 swarm workers (@w-1..3)",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { n: 2.9 })).toEqual({
      kind: "other",
      title: "Add 2 swarm workers",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "cap", n: 999 })).toEqual({
      kind: "other",
      title: "Add 64 swarm workers (@cap-1..64)",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "add", { name: "nan", n: Number.NaN })).toEqual({
      kind: "other",
      title: "Add swarm worker @nan",
    });
    expect(formatAntigravitySwarmToolPresentation("swarm", "kill", { name: "@alpha" }).title).toBe("Stop swarm worker @alpha");
    expect(formatAntigravitySwarmToolPresentation("swarm", "kill", null).title).toBe("Stop swarm worker");
    expect(formatAntigravitySwarmToolPresentation("swarm", "status", undefined).title).toBe("Check swarm status");
    expect(formatAntigravitySwarmToolPresentation("swarm", "models", undefined).title).toBe("List swarm models");
    expect(formatAntigravitySwarmToolPresentation("swarm", "model", { name: "@a", model: "flash" }).title).toBe("Switch @a model to flash");
    expect(formatAntigravitySwarmToolPresentation("swarm", "model", { name: "a" }).title).toBe("Switch swarm model for @a");
    expect(formatAntigravitySwarmToolPresentation("swarm", "model", { model: "pro" }).title).toBe("Switch swarm model to pro");
    expect(formatAntigravitySwarmToolPresentation("swarm", "model", {}).title).toBe("Switch swarm model");
    expect(formatAntigravitySwarmToolPresentation("swarm", "title", { title: "QA Batch" }).title).toBe('Set swarm title "QA Batch"');
    expect(formatAntigravitySwarmToolPresentation("swarm", "title", {}).title).toBe("Set swarm title");
    expect(formatAntigravitySwarmToolPresentation("swarm", "channel", { op: "create", channel: "#ops" }).title).toBe("Swarm channel create #ops");
    expect(formatAntigravitySwarmToolPresentation("swarm", "channel", { op: "list" }).title).toBe("Swarm channel list");
    expect(formatAntigravitySwarmToolPresentation("swarm", "channel", {}).title).toBe("Manage swarm channels");
    expect(formatAntigravitySwarmToolPresentation("swarm", "join", { swarm: "s-1" }).title).toBe("Join swarm s-1");
    expect(formatAntigravitySwarmToolPresentation("swarm", "join", {}).title).toBe("Join swarm");
    expect(formatAntigravitySwarmToolPresentation("swarm", "unknown", {}).title).toBe("Run swarm");

    expect(formatAntigravitySwarmToolPresentation("post_message", undefined, { channel: "#alerts" }).title).toBe("Post to #alerts");
    expect(formatAntigravitySwarmToolPresentation("post_message", undefined, { channel: "#main" }).title).toBe("Post to swarm board");
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { status: true, channel: "#ops" }).title).toBe("Read swarm status");
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { channel: "#ops" }).title).toBe("Read #ops");
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { channel: "*" }).title).toBe("Read swarm board");
    expect(formatAntigravitySwarmToolPresentation("read_board", undefined, { channel: "main" }).title).toBe("Read swarm board");
    expect(formatAntigravitySwarmToolPresentation("swarm_wait", undefined, undefined)).toEqual({
      kind: "think",
      title: "Wait for swarm board",
    });

    const bounded = formatAntigravitySwarmToolPresentation("swarm", "title", {
      title: `${SECRET_TOKEN} ${"z".repeat(300)}`,
    });
    expect(bounded.title).toHaveLength(240);
    expect(bounded.title).not.toContain(SECRET_TOKEN);
    expect(bounded.title).toContain("«redacted");
  });

  it("classifies native subagent, swarm add, and MCP tool calls across boundary cases", () => {
    for (const title of [
      "Running start_subagent",
      "Run start_subagent?",
      "Running invoke_subagent",
      "Run invoke_subagent?",
      "  Run invoke_subagent  ",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ title })).toBe("subagent");
      expect(classifyAntigravitySubagentToolCall({ title, kind: "read" })).toBeUndefined();
      expect(classifyAntigravitySubagentToolCall({ title }, { _meta: { is_mcp_tool_call: true } })).toBe("mcp");
    }

    expect(classifyAntigravitySubagentToolCall({ title: "Run swarm", rawInput: { action: "ADD" } })).toBe("subagent");
    expect(classifyAntigravitySubagentToolCall({ title: "Run swarm", rawInput: { action: "status" } })).toBeUndefined();
    expect(classifyAntigravitySubagentToolCall({
      title: "Run swarm",
      rawInput: { action: "status" },
      _meta: { is_mcp_tool_call: true },
    })).toBe("mcp");
    expect(classifyAntigravitySubagentToolCall({
      title: "Run post_message",
      _meta: { is_mcp_tool_call: true },
    })).toBeUndefined();
    expect(classifyAntigravitySubagentToolCall({ title: "Read file", kind: "other" })).toBeUndefined();
  });
});

describe("antigravitySubagentLaunches", () => {
  it("decodes single and batched invoke_subagent payloads and rejects malformed batches atomically", () => {
    expect(antigravitySubagentLaunches({
      Role: "Reviewer",
      Prompt: "Audit PR",
      TypeName: "  research  ",
      Model: "flash",
      model: "ignored",
    })).toEqual([{ role: "Reviewer", prompt: "Audit PR", subagentType: "research", model: "flash" }]);

    expect(antigravitySubagentLaunches({ Role: "Helper", Prompt: "Check", model: `  ${SECRET_TOKEN}  ` })?.[0]?.model)
      .not.toContain(SECRET_TOKEN);

    expect(antigravitySubagentLaunches({
      Subagents: [{ Role: "A", Prompt: "One" }, { Role: "B", Prompt: "Two", TypeName: "self", model: "pro" }],
    })).toEqual([
      { role: "A", prompt: "One" },
      { role: "B", prompt: "Two", subagentType: "self", model: "pro" },
    ]);

    expect(antigravitySubagentLaunches({ Subagents: [{ Role: "A", Prompt: "One" }, { Role: "Broken" }] })).toBeUndefined();
    expect(antigravitySubagentLaunches({ Subagents: [] })).toBeUndefined();

    const oversized = Array.from({ length: 70 }, (_, i) => ({ Role: `R${i}`, Prompt: `P${i}` }));
    expect(antigravitySubagentLaunches({ Subagents: oversized })).toHaveLength(64);
  });

  it("expands swarm add launches with fallbackSwarmAction, sharded tasks, n copies, and caps", () => {
    expect(antigravitySubagentLaunches(
      { name: "@alpha", role: "verifier", brief: "Check", tasks: ["  Shard A  "], model: "flash" },
      " add ",
    )).toEqual([
      { role: "@alpha (verifier)", prompt: "Check\n\nShard A", subagentType: "swarm", model: "flash", handle: "alpha" },
    ]);

    expect(antigravitySubagentLaunches({ action: "add", role: "worker", brief: "Solo" })).toEqual([
      { role: "Swarm worker", prompt: "Solo", subagentType: "swarm" },
    ]);

    expect(antigravitySubagentLaunches(null, "ADD")).toEqual([
      { role: "Swarm worker", prompt: "", subagentType: "swarm" },
    ]);

    expect(antigravitySubagentLaunches({
      action: "add",
      name: "shard",
      brief: "Shared",
      tasks: [42, "Slice 1", null, "Slice 2"],
      n: 3.8,
    })).toEqual([
      { role: "@shard-1", prompt: "Shared\n\nSlice 1", subagentType: "swarm", handle: "shard-1" },
      { role: "@shard-2", prompt: "Shared\n\nSlice 2", subagentType: "swarm", handle: "shard-2" },
      { role: "@shard-3", prompt: "Shared", subagentType: "swarm", handle: "shard-3" },
    ]);

    expect(antigravitySubagentLaunches({ action: "add", tasks: ["Only 1", "Only 2"], role: "auditor" })).toEqual([
      { role: "Swarm worker 1 (auditor)", prompt: "Only 1", subagentType: "swarm" },
      { role: "Swarm worker 2 (auditor)", prompt: "Only 2", subagentType: "swarm" },
    ]);

    expect(antigravitySubagentLaunches({ action: "add", name: "pool", n: 200 })).toHaveLength(64);
    expect(antigravitySubagentLaunches({ action: "add", n: Number.POSITIVE_INFINITY })).toHaveLength(1);
    expect(antigravitySubagentLaunches({ action: "add", n: -5 })).toHaveLength(1);
    expect(antigravitySubagentLaunches({ action: "status", name: "alpha" }, "add")).toBeUndefined();
    expect(antigravitySubagentLaunches({ action: "kill" })).toBeUndefined();
  });
});

describe("binding, model, chunk, fallback-title, and meta helpers", () => {
  it("extracts and deduplicates child session bindings across objects, JSON strings, labeled text, and content", () => {
    const bindings = extractAntigravityChildSessionBindings(
      {
        conversation_id: CHILD_A,
        name: " @alpha ",
        model: "flash",
        workers: [
          JSON.stringify({ sessionId: CHILD_B, name: "beta" }),
          { agent_id: CHILD_A.toUpperCase(), name: "duplicate-ignored" },
        ],
        subagents: [{ agentId: "not-a-uuid" }, CHILD_C],
        conversation_ids: [CHILD_D, "bad", 123],
      },
      [
        { text: `{malformed json session_id = "${CHILD_B.toUpperCase()}"` },
        { delta: `conversation id: ${ROOT_ID}` },
        { content: `agent_id='${CHILD_C}'` },
      ],
    );

    expect(bindings).toEqual([
      { conversationId: CHILD_A, name: "alpha", model: "flash" },
      { conversationId: CHILD_B, name: "beta" },
      { conversationId: CHILD_C },
      { conversationId: CHILD_D },
      { conversationId: ROOT_ID },
    ]);

    expect(extractAntigravityChildSessionBindings(CHILD_A)).toEqual([{ conversationId: CHILD_A }]);
    expect(extractAntigravityChildSessionBindings(nestContent(40, CHILD_A))).toEqual([]);
  });

  it("extracts output model from objects or JSON strings and ignores invalid inputs", () => {
    expect(extractOutputModel({ model: "  gemini-pro  " })).toBe("gemini-pro");
    expect(extractOutputModel(`  {"model":"flash"}  `)).toBe("flash");
    expect(extractOutputModel({ model: `  ${SECRET_TOKEN}  ` })).not.toContain(SECRET_TOKEN);
    expect(extractOutputModel("{invalid")).toBeUndefined();
    expect(extractOutputModel('["flash"]')).toBeUndefined();
    expect(extractOutputModel({ model: "   " })).toBeUndefined();
    expect(extractOutputModel(null)).toBeUndefined();
  });

  it("extracts chunk text across delta, text, and nested content, and flags depth truncation", () => {
    expect(extractChunkText({
      delta: "A",
      text: "B",
      content: ["C", "   ", { text: "D", delta: "E", content: [{ content: "F" }] }],
    })).toEqual({ text: "ABCDEF", truncated: false });

    expect(extractChunkText({})).toEqual({ text: "", truncated: false });
    expect(extractChunkText({ delta: "head", content: nestContent(32, "ok") })).toEqual({ text: "headok", truncated: false });
    expect(extractChunkText({ delta: "head", content: nestContent(33, "deep") })).toEqual({ text: "", truncated: true });
  });

  it("detects swarm fallback titles and merges tool metadata cleanly", () => {
    expect(isSwarmFallbackTitle(undefined, "swarm")).toBe(true);
    expect(isSwarmFallbackTitle("   ", "swarm")).toBe(true);
    expect(isSwarmFallbackTitle("swarm", "swarm")).toBe(true);
    expect(isSwarmFallbackTitle("  Run read_board?  ", "read_board")).toBe(true);
    expect(isSwarmFallbackTitle("read_board", "swarm")).toBe(false);
    expect(isSwarmFallbackTitle("Add swarm worker @alpha", "swarm")).toBe(false);

    expect(mergeToolMeta({ a: 1 }, undefined)).toEqual({ a: 1 });
    expect(mergeToolMeta(
      { a: 1, antigravity: { swarm: { tool: "swarm" }, keep: true } },
      { b: 2, antigravity: { swarm: { tool: "swarm", action: "add" } } },
    )).toEqual({
      a: 1,
      b: 2,
      antigravity: { swarm: { tool: "swarm", action: "add" }, keep: true },
    });
    expect(mergeToolMeta({ antigravity: { keep: true } }, { antigravity: "replaced" })).toEqual({
      antigravity: "replaced",
    });
    expect(mergeToolMeta("prev", { next: 1 })).toEqual({ next: 1 });
    expect(mergeToolMeta({ prev: 1 }, "next")).toBe("next");
  });
});
