import { redactSecretsInText } from "./redact.ts";
import { isPlanToolName, PLAN_TOOL_NAMES, type TurnPlanStep, type TurnPlanStepStatus } from "../shared/turn-progress.ts";

export { isPlanToolName, PLAN_TOOL_NAMES };

export function extractPlanInput(
  payload: { rawInput?: Record<string, unknown>; args?: Record<string, unknown> } | undefined,
): unknown {
  if (!payload) return undefined;
  return payload.rawInput?.steps ?? payload.args?.steps ?? payload.rawInput?.todos ?? payload.args?.todos ?? payload.rawInput?.plan ?? payload.args?.plan;
}

export const TURN_PLAN_MAX_STEPS = 12;
export const TURN_PLAN_LABEL_MAX = 80;

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function sanitizeStepText(value: unknown): string {
  if (typeof value !== "string") return "";
  const flat = value.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  // Redact before cutting so a truncated credential prefix can never survive.
  const redacted = redactSecretsInText(flat);
  return redacted.length > TURN_PLAN_LABEL_MAX ? `${redacted.slice(0, TURN_PLAN_LABEL_MAX - 1).trimEnd()}…` : redacted;
}

function normalizeStatus(value: unknown): TurnPlanStepStatus {
  if (typeof value !== "string") return "pending";
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "completed" || normalized === "done") return "completed";
  if (normalized === "in_progress" || normalized === "inprogress" || normalized === "running" || normalized === "active") return "in_progress";
  return "pending";
}

/** Normalize, redact, and bound a turn plan array from any engine (Codex, Claude, ACP, or set_plan). */
export function normalizeTurnPlan(raw: unknown): TurnPlanStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const steps: TurnPlanStep[] = [];
  for (const item of raw) {
    if (steps.length >= TURN_PLAN_MAX_STEPS) break;
    const entry = record(item);
    if (!entry) continue;
    const label = sanitizeStepText(entry.label ?? entry.step ?? entry.content ?? entry.title);
    if (!label) continue;
    const activeLabel = sanitizeStepText(entry.activeLabel ?? entry.activeForm);
    steps.push({
      label,
      ...(activeLabel && activeLabel !== label ? { activeLabel } : {}),
      status: normalizeStatus(entry.status),
    });
  }
  return steps.length > 0 ? steps : undefined;
}
