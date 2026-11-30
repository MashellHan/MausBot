import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";

export const SET_PLAN_TOOL = "set_plan";

export async function callSetPlanTool(args: Json, context: ToolCallContext): Promise<ToolCallResult> {
  const { ok, body } = await context.client.apiResponse("/api/internal/turn-plan", {
    method: "POST",
    body: JSON.stringify({ steps: args.steps }),
  });
  return ok
    ? { text: String(body.text ?? "Plan updated.") }
    : { text: String(body.error ?? "Could not update the plan."), isError: true };
}

export const SET_PLAN_TOOL_DEFINITION = {
  name: SET_PLAN_TOOL,
  description:
    "Update the live step checklist shown to the user during multi-step work (2-6 short, plain-language steps in the user's language, no tool names, commands or file paths). Update statuses as you progress.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 12,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            label: { type: "string", minLength: 1, maxLength: 80 },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["label", "status"],
        },
      },
    },
    required: ["steps"],
  },
};
