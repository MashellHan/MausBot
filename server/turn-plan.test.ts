import { describe, expect, it, vi } from "vitest";

import { extractPlanInput, isPlanToolName, normalizeTurnPlan, PLAN_TOOL_NAMES, TURN_PLAN_LABEL_MAX, TURN_PLAN_MAX_STEPS } from "./turn-plan.ts";
import { createTurnPlanRoutes, TURN_PLAN_PATH } from "./routes/turn-plan.ts";
import { PASS } from "./routes/table.ts";
import { callSetPlanTool } from "./drivers/agents-plan-tool.ts";
import { traceToolLook } from "../shared/usage-trace.ts";
import { describedTool } from "./activity.ts";
import type { RuntimeEvent } from "./contracts.ts";

describe("normalizeTurnPlan", () => {
  it("normalizes Codex, Claude TodoWrite, ACP, and set_plan shapes", () => {
    expect(normalizeTurnPlan([
      { step: "寻找 mini app", status: "completed" },
      { content: "检查布局", activeForm: "正在检查布局", status: "inProgress" },
      { label: "修改 mini app 布局", status: "in_progress" },
      { title: "完成准备", status: "done" },
      { title: "验证结果", status: "pending" },
    ])).toEqual([
      { label: "寻找 mini app", status: "completed" },
      { label: "检查布局", activeLabel: "正在检查布局", status: "in_progress" },
      { label: "修改 mini app 布局", status: "in_progress" },
      { label: "完成准备", status: "completed" },
      { label: "验证结果", status: "pending" },
    ]);
  });

  it("redacts secrets before truncating and bounds step count and length", () => {
    const secret = `sk-ant-api03-${"a".repeat(48)}`;
    const many = Array.from({ length: TURN_PLAN_MAX_STEPS + 5 }, (_, index) => ({
      label: index === 0
        ? `Rotate ${secret} and verify every single deployment target in the workspace right now`
        : `Step ${index + 1}`,
      status: index === 0 ? "in_progress" : "pending",
    }));
    const plan = normalizeTurnPlan(many)!;
    expect(plan).toHaveLength(TURN_PLAN_MAX_STEPS);
    expect(plan[0]!.label).not.toContain("sk-ant-api03-");
    expect(plan[0]!.label).not.toContain("aaaaaa");
    expect(plan[0]!.label.length).toBeLessThanOrEqual(TURN_PLAN_LABEL_MAX);
  });

  it("drops blank or malformed entries and returns undefined when empty", () => {
    expect(normalizeTurnPlan(null)).toBeUndefined();
    expect(normalizeTurnPlan([])).toBeUndefined();
    expect(normalizeTurnPlan([null, {}, { label: "   ", status: "pending" }])).toBeUndefined();
    expect(normalizeTurnPlan([{ label: "  Check\nlayout\t ", status: "unknown" }])).toEqual([
      { label: "Check layout", status: "pending" },
    ]);
  });
});

describe("turn-plan internal route and tool", () => {
  it("broadcasts a scoped turn.progress plan event for the active turn", async () => {
    const frames: RuntimeEvent[] = [];
    let active: string | undefined = "turn-1";
    const route = createTurnPlanRoutes({
      activeTurn: () => active,
      broadcast: (frame) => frames.push(frame.event),
    });
    const json = vi.fn();

    expect(await route({ method: "GET", path: TURN_PLAN_PATH, res: {} as never, json, threadId: "th-1", readBody: async () => ({}) })).toBe(PASS);

    await route({
      method: "POST",
      path: TURN_PLAN_PATH,
      res: {} as never,
      json,
      threadId: "th-1",
      readBody: async () => ({
        steps: [
          { label: "寻找 mini app", status: "completed" },
          { label: "修改 mini app 布局", status: "in_progress" },
        ],
      }),
    });
    expect(json).toHaveBeenLastCalledWith({}, 200, { ok: true, count: 2, text: "Plan updated (2 steps)." });
    expect(frames).toEqual([
      expect.objectContaining({
        type: "turn.progress",
        provider: "harness",
        threadId: "th-1",
        turnId: "turn-1",
        plan: [
          { label: "寻找 mini app", status: "completed" },
          { label: "修改 mini app 布局", status: "in_progress" },
        ],
      }),
    ]);

    active = undefined;
    await route({
      method: "POST",
      path: TURN_PLAN_PATH,
      res: {} as never,
      json,
      threadId: "th-1",
      readBody: async () => ({ steps: [{ label: "Done", status: "completed" }] }),
    });
    expect(frames).toHaveLength(1);
  });

  it("rejects empty steps and forwards set_plan via the internal endpoint", async () => {
    const route = createTurnPlanRoutes({ activeTurn: () => "turn-1", broadcast: vi.fn() });
    const json = vi.fn();
    await route({ method: "POST", path: TURN_PLAN_PATH, res: {} as never, json, threadId: "th-1", readBody: async () => ({ steps: [] }) });
    expect(json).toHaveBeenCalledWith({}, 400, { error: expect.stringContaining("1-12 plan steps") });

    const apiResponse = vi.fn(async () => ({ ok: true, status: 200, body: { text: "Plan updated (2 steps)." } }));
    const res = await callSetPlanTool(
      { steps: [{ label: "Step 1", status: "in_progress" }] },
      { botId: "b1", threadId: "th-1", externalRuntime: false, sharedComputers: false, client: { api: vi.fn(), apiResponse } },
    );
    expect(apiResponse).toHaveBeenCalledWith(TURN_PLAN_PATH, {
      method: "POST",
      body: JSON.stringify({ steps: [{ label: "Step 1", status: "in_progress" }] }),
    });
    expect(res).toEqual({ text: "Plan updated (2 steps)." });
  });
});

describe("cross-engine plan contract matrix", () => {
  it("recognizes every canonical plan tool and extracts/normalizes all four engine shapes consistently", () => {
    expect(PLAN_TOOL_NAMES).toEqual(["set_plan", "todowrite", "update_plan", "update_steps"]);
    const cases: Array<{ name: string; payload: { rawInput?: Record<string, unknown>; args?: Record<string, unknown> }; expected: Array<{ label: string; activeLabel?: string; status: string }> }> = [
      {
        name: "TodoWrite",
        payload: { rawInput: { todos: [{ content: "Inspect layout", activeForm: "Inspecting layout", status: "in_progress" }, { content: "Ship", status: "completed" }] } },
        expected: [{ label: "Inspect layout", activeLabel: "Inspecting layout", status: "in_progress" }, { label: "Ship", status: "completed" }],
      },
      {
        name: "update_plan",
        payload: { args: { plan: [{ step: "Read logs", status: "completed" }, { step: "Fix race", status: "pending" }] } },
        expected: [{ label: "Read logs", status: "completed" }, { label: "Fix race", status: "pending" }],
      },
      {
        name: "Run mcp_agents_set_plan",
        payload: { rawInput: { steps: [{ label: "Audit endpoints", status: "inProgress" }] } },
        expected: [{ label: "Audit endpoints", status: "in_progress" }],
      },
      {
        name: "mcp__agents__set_plan",
        payload: { rawInput: { steps: [{ label: "Draft schema", status: "done" }] } },
        expected: [{ label: "Draft schema", status: "completed" }],
      },
      {
        name: "default_api:update_steps",
        payload: {
          rawInput: {
            steps: [
              { title: "Step 1", status: "done" },
              { title: "Step 2", status: "in_progress" },
              { title: "Step 3", status: "pending" },
              { title: "Step 4", status: "skipped" },
              { title: "Step 5", status: "failed" },
            ],
          },
        },
        expected: [
          { label: "Step 1", status: "completed" },
          { label: "Step 2", status: "in_progress" },
          { label: "Step 3", status: "pending" },
          { label: "Step 4", status: "pending" },
          { label: "Step 5", status: "pending" },
        ],
      },
    ];
    for (const tc of cases) {
      expect(isPlanToolName(tc.name), tc.name).toBe(true);
      expect(normalizeTurnPlan(extractPlanInput(tc.payload)), tc.name).toEqual(tc.expected);
    }
    expect(traceToolLook("update_steps").icon).toBe("plan");
    expect(describedTool("update_steps").labelKey).toBe("activity.tool.updatedTasks");
    for (const nonPlan of ["run_command", "Bash", "update_steps_log", "read_file", "", undefined]) {
      expect(isPlanToolName(nonPlan), String(nonPlan)).toBe(false);
    }
  });
});
