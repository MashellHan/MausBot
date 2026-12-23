import { newId, type RuntimeEvent } from "../contracts.ts";
import { normalizeTurnPlan } from "../turn-plan.ts";
import type { TurnPlanStep } from "../../shared/turn-progress.ts";
import type { HelperToolContext } from "./helper-tools.ts";
import { PASS } from "./table.ts";

export const TURN_PLAN_PATH = "/api/internal/turn-plan";

export interface TurnPlanDeps {
  activeTurn: (threadId: string) => string | null | undefined;
  broadcast: (frame: { kind: "runtime"; event: RuntimeEvent }) => void;
  notePlan?: (threadId: string, plan: readonly TurnPlanStep[]) => void;
}

type Context = Pick<HelperToolContext, "method" | "path" | "res" | "json" | "readBody"> & { threadId: string };

export function createTurnPlanRoutes(deps: TurnPlanDeps) {
  return async (ctx: Context): Promise<typeof PASS | void> => {
    if (ctx.method !== "POST" || ctx.path !== TURN_PLAN_PATH) return PASS;
    const body = await ctx.readBody();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return void ctx.json(ctx.res, 400, { error: "Send a JSON object with a non-empty steps array." });
    }
    const plan = normalizeTurnPlan((body as Record<string, unknown>).steps);
    if (!plan) {
      return void ctx.json(ctx.res, 400, { error: "Pass 1-12 plan steps, each with a non-empty label and status." });
    }
    const turnId = deps.activeTurn(ctx.threadId);
    if (turnId) {
      deps.notePlan?.(ctx.threadId, plan);
      deps.broadcast({
        kind: "runtime",
        event: {
          eventId: newId(),
          provider: "harness",
          createdAt: new Date().toISOString(),
          threadId: ctx.threadId,
          turnId,
          type: "turn.progress",
          activity: "tool",
          plan,
        },
      });
    }
    ctx.json(ctx.res, 200, { ok: true, count: plan.length, text: `Plan updated (${plan.length} steps).` });
  };
}
