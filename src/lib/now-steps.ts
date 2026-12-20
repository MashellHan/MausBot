import type { LocaleKey } from "@/locales";
import type { Message } from "@/state/store";
import type { LiveStatus } from "@/state/turn-status";
import type { StepQuiet, TurnPlanStep, TurnPlanStepStatus } from "../../shared/turn-progress";
import { t } from "./i18n";
import { toolActivityPhrases, turnNowPhrases } from "./live-activity";
import { isPlanStep, planSteps } from "./task-plan";
import { withWhose } from "./tool-step-label";

export type NowStepState = "done" | "failed" | "now";

export interface NowStep {
  id: string;
  label: string;
  state: NowStepState;
  hover?: string;
}

const DONE_NAMED: Partial<Record<string, LocaleKey>> = {
  command: "chat.now.ranNamed",
  web: "chat.now.searchedWebFor",
  fetch: "chat.now.readSite",
  read: "chat.now.readNamed",
  write: "chat.now.wroteNamed",
  edit: "chat.now.editedNamed",
};

const DONE_PLAIN: Partial<Record<string, LocaleKey>> = {
  "chat.activity.runCommand": "chat.now.ranCommand",
  "chat.activity.searchWeb": "chat.now.searchedWeb",
  "chat.activity.readPage": "chat.now.readPage",
  "chat.activity.readFile": "chat.now.readFile",
  "chat.activity.writeFile": "chat.now.wroteFile",
  "chat.activity.editFile": "chat.now.editedFile",
  "chat.activity.searching": "chat.now.searchedFiles",
  "chat.activity.runningSubagent": "activity.tool.ranSubagent",
};

type StepTool = NonNullable<Message["tool"]>;

export function stepLabel(tool: StepTool, state: NowStepState): string {
  return withWhose(stepWords(tool, state), tool);
}

function stepWords(tool: StepTool, state: NowStepState): string {
  const now = toolActivityPhrases(tool);
  if (state === "now") return now.phrases[0]!;
  const named = tool.step && DONE_NAMED[tool.step.activity];
  if (named) return t(named, { target: tool.step!.target });
  if (now.phase.startsWith("step:subagent:") && tool.step?.target) {
    return `${t("activity.tool.ranSubagent")} · ${tool.step.target}`;
  }
  const plain = DONE_PLAIN[now.phase];
  return plain ? t(plain) : now.phrases[0]!;
}

const isCall = (message: Message) =>
  message.kind === "activity" && Boolean(message.tool?.itemId) && !message.comm && !message.tool?.rescue;

const PLAN_TOOL_RE = /(?:^|[_:\s])(?:set_plan|todowrite|update_plan)$/i;

function normalizeClientPlanStatus(value: unknown): TurnPlanStepStatus {
  if (typeof value !== "string") return "pending";
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (normalized === "completed" || normalized === "done") return "completed";
  if (normalized === "in_progress" || normalized === "inprogress" || normalized === "running" || normalized === "active") return "in_progress";
  return "pending";
}

function parsePlanFromToolInput(raw: string | undefined): TurnPlanStep[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const list = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.todos) ? obj.todos : Array.isArray(obj.plan) ? obj.plan : null;
  if (!list?.length) return undefined;
  const steps: TurnPlanStep[] = [];
  for (const item of list) {
    if (steps.length >= 12) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const rawLabel = entry.label ?? entry.step ?? entry.content ?? entry.title;
    const label = typeof rawLabel === "string" ? rawLabel.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (!label) continue;
    const rawActive = entry.activeLabel ?? entry.activeForm;
    const activeLabel = typeof rawActive === "string" ? rawActive.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80) : "";
    steps.push({
      label,
      ...(activeLabel && activeLabel !== label ? { activeLabel } : {}),
      status: normalizeClientPlanStatus(entry.status),
    });
  }
  return steps.length > 0 ? steps : undefined;
}

function parseChecklistPlan(raw: string | undefined): TurnPlanStep[] | undefined {
  const parsed = planSteps(raw);
  if (!parsed?.length) return undefined;
  return parsed.slice(0, 12).map((step): TurnPlanStep => ({
    label: step.text.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80),
    status: step.mark === "done" ? "completed" : step.mark === "doing" ? "in_progress" : "pending",
  })).filter((step) => step.label.length > 0);
}

/** Recovers the latest plan for the current ask from persisted tool rows (e.g. after switching chats or reconnecting mid-turn). */
export function currentTurnPlanFromMessages(messages: readonly Message[], turnId?: string): TurnPlanStep[] | undefined {
  const asked = messages.findLastIndex((message) => message.role === "user" && message.kind === "text" && !message.steered);
  const recent = messages.slice(asked + 1);
  for (let i = recent.length - 1; i >= 0; i--) {
    const message = recent[i]!;
    if (message.kind !== "activity" || !message.tool || message.comm || message.tool.rescue) continue;
    if (turnId && message.turnId && message.turnId !== turnId) continue;
    if (!PLAN_TOOL_RE.test(message.tool.name.trim()) && !isPlanStep(message)) continue;
    const plan = parsePlanFromToolInput(message.tool.input) ?? parseChecklistPlan(message.tool.input);
    if (plan?.length) return plan;
  }
  return undefined;
}

/** The current ask's tool calls, newest last: what it did and what it is doing, with the live call the chat has no row
 * for yet (a file whose content the engine is still writing). */
export function nowSteps(messages: readonly Message[], status: LiveStatus | null, limit = 4): NowStep[] {
  const asked = messages.findLastIndex((message) => message.role === "user" && message.kind === "text" && !message.steered);
  const calls = messages.slice(asked + 1).filter(isCall);
  const steps: NowStep[] = calls.map((message) => {
    const tool = message.tool!;
    const state: NowStepState = tool.ok === undefined ? "now" : tool.ok ? "done" : "failed";
    return { id: message.id, label: stepLabel(tool, state), state, ...(tool.step?.detail ? { hover: tool.step.detail } : {}) };
  });
  const itemId = status?.itemId;
  const live = itemId && !calls.some((message) => message.tool?.itemId === itemId) ? turnNowPhrases(status) : null;
  if (live) steps.push({ id: `live:${itemId}`, label: live.phrases[0]!, state: "now", ...(live.hover ? { hover: live.hover } : {}) });
  return steps.slice(-limit);
}

const PROCESS_STATE = { network: "chat.liveness.network", busy: "chat.liveness.busy", idle: "chat.liveness.idle" } as const;

/** "last output 2 min ago", or what the call's processes show while it has printed nothing. */
export function quietText(quiet: StepQuiet | undefined, now: number): string | undefined {
  if (!quiet) return undefined;
  if (quiet.kind !== "output") return t(PROCESS_STATE[quiet.kind]);
  const minutes = Math.floor(Math.max(0, now - quiet.at) / 60_000);
  if (minutes < 1) return t("chat.liveness.outputJustNow");
  if (minutes < 60) return t("chat.liveness.outputMinutes", { count: minutes });
  return t("chat.liveness.outputHours", { count: Math.floor(minutes / 60) });
}

export const SILENCE_SHOWN_MS = 45_000;

/** "nothing new for 1 min" once the whole turn has sent no frame for a while; nothing before that. */
export function silenceText(lastFrame: number, now: number): string | undefined {
  const quietMs = now - lastFrame;
  if (quietMs < SILENCE_SHOWN_MS) return undefined;
  const minutes = Math.max(1, Math.floor(quietMs / 60_000));
  if (minutes < 60) return t("chat.liveness.silentMinutes", { count: minutes });
  return t("chat.liveness.silentHours", { count: Math.floor(minutes / 60) });
}
