import { describe, expect, it } from "vitest";
import type { ChatToolDefinition } from "./chat-mcp-tools.ts";
import type { OpenAIChatMessage } from "./openai-chat.ts";
import { createChatReplay, keepRecent } from "./openai-chat-replay.ts";

const SAMPLE_TOOLS: ChatToolDefinition[] = [
  {
    type: "function",
    function: { name: "read_file", description: "Read a file", parameters: { type: "object" } },
  },
];

describe("server/drivers/openai-chat-replay", () => {
  it("keepRecent refreshes key recency and evicts the oldest entry past 256 threads", () => {
    const map = new Map<string, number>();
    for (let i = 0; i < 256; i++) {
      keepRecent(map, `k${i}`, i);
    }
    expect(map.size).toBe(256);

    // Touch k0 so k1 becomes the oldest entry
    keepRecent(map, "k0", 999);
    keepRecent(map, "k256", 256);
    expect(map.size).toBe(256);
    expect(map.get("k0")).toBe(999);
    expect(map.has("k1")).toBe(false);
    expect(map.get("k256")).toBe(256);
  });

  it("replays delivered user prompts and full tool-bearing turns for the same model, stripping earlier images", () => {
    const replay = createChatReplay();
    const firstPass = replay.replay("conv-1", [], "model-a");
    expect(firstPass.history).toEqual([]);
    expect(firstPass.volatile).toBeUndefined();
    expect(firstPass.trim).toBeUndefined();

    const rec1 = firstPass.record({
      text: "Check screenshot",
      sent: "[context]\nCheck screenshot",
      volatile: "clock=12:00",
    });
    const turnMessages: OpenAIChatMessage[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "tc-1", type: "function", function: { name: "read_file", arguments: "{}" } }],
        reasoning_content: "private chain",
      },
      {
        role: "tool",
        tool_call_id: "tc-1",
        content: [
          { type: "text", text: "captured" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
        ],
      },
      { role: "assistant", content: "All good." },
    ];
    replay.keepTurn(rec1, "model-a", turnMessages, ["All good."]);

    const transcript = [
      { role: "user" as const, text: "Check screenshot" },
      { role: "assistant" as const, text: "  All good.  " },
      { role: "assistant" as const, text: "App work summary" },
    ];

    // Same model replays exact sent prompt + full tool/reasoning turn with screenshot replaced, followed by extra app summary
    const sameModel = replay.replay("conv-1", transcript, "model-a");
    expect(sameModel.volatile).toBe("clock=12:00");
    expect(sameModel.history).toEqual([
      { role: "user", content: "[context]\nCheck screenshot" },
      turnMessages[0],
      {
        role: "tool",
        tool_call_id: "tc-1",
        content: [
          { type: "text", text: "captured" },
          { type: "text", text: "[A screenshot from an earlier turn, not kept.]" },
        ],
      },
      { role: "assistant", content: "All good." },
      { role: "assistant", content: "App work summary" },
    ]);

    // Different model gets the delivered user prompt but plain assistant replies, never model-a's reasoning/tool trace
    const otherModel = replay.replay("conv-1", transcript, "model-b");
    expect(otherModel.history).toEqual([
      { role: "user", content: "[context]\nCheck screenshot" },
      { role: "assistant", content: "  All good.  " },
      { role: "assistant", content: "App work summary" },
    ]);
  });

  it("matches suffixed user prompts, enforces preceding-entry fingerprint, and drops stale trims on new record", () => {
    const replay = createChatReplay();
    const initial = [
      { role: "assistant" as const, text: "Earlier reply" },
    ];
    const r1 = replay.replay("conv-2", initial, "m1").record({
      text: "quoted header\n\nFollow up",
      sent: "SENT:Follow up",
    });
    r1.trim = { key: "k1", messages: 8, digest: "dig-1", dropped: 3 };

    // Matching suffix + matching preceding message fingerprint replays sent text and exposes latest trim
    const matched = replay.replay(
      "conv-2",
      [
        { role: "assistant", text: "Earlier reply" },
        { role: "user", text: "Follow up" },
      ],
      "m1",
    );
    expect(matched.history[1]).toEqual({ role: "user", content: "SENT:Follow up" });
    expect(matched.trim).toEqual({ key: "k1", messages: 8, digest: "dig-1", dropped: 3 });

    // Recording a new user message clears earlier trim markers
    matched.record({ text: "Next question", sent: "SENT:Next" });
    expect(r1.trim).toBeUndefined();

    // Diverged preceding transcript breaks fingerprint match so raw transcript text is used
    const diverged = replay.replay(
      "conv-2",
      [
        { role: "assistant", text: "Edited earlier reply" },
        { role: "user", text: "Follow up" },
      ],
      "m1",
    );
    expect(diverged.history[1]).toEqual({ role: "user", content: "Follow up" });
  });

  it("falls back to plain transcript replies when stored replies diverge from kept turn replies", () => {
    const replay = createChatReplay();
    const rec = replay.replay("conv-3", [], "m1").record({ text: "Hi", sent: "Hi" });
    replay.keepTurn(rec, "m1", [{ role: "assistant", content: "Original" }], ["Original"]);

    const res = replay.replay(
      "conv-3",
      [
        { role: "user", text: "Hi" },
        { role: "assistant", text: "Modified by user" },
      ],
      "m1",
    );
    expect(res.history).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Modified by user" },
    ]);
  });

  it("repeated() reports prompt-cache matching prefix length and tool-list stability across requests", () => {
    const replay = createChatReplay();
    const m1: OpenAIChatMessage = { role: "system", content: "sys" };
    const m2: OpenAIChatMessage = { role: "user", content: "hello" };
    const m3: OpenAIChatMessage = { role: "assistant", content: "world" };
    const m4: OpenAIChatMessage = { role: "user", content: "more" };

    expect(replay.repeated("conv-4", [m1, m2], SAMPLE_TOOLS)).toEqual({});

    // Exact prefix match + appended messages with identical tools
    expect(replay.repeated("conv-4", [m1, m2, m3, m4], SAMPLE_TOOLS)).toEqual({
      repeats: { messages: 2, of: 2, tools: true },
    });

    // Diverging at index 2 with changed tool definition
    const otherTools: ChatToolDefinition[] = [
      {
        type: "function",
        function: { name: "write_file", description: "Write", parameters: { type: "object" } },
      },
    ];
    expect(
      replay.repeated("conv-4", [m1, m2, { role: "assistant", content: "changed" }, m4], otherTools),
    ).toEqual({
      repeats: { messages: 2, of: 4, tools: false },
    });
  });
});
