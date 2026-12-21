// The live status line's vocabulary, shared by the drivers that report it, the bus that coalesces it and the chat that
// shows it. A turn.progress event is live only: it is never written to the event log or the message log.

/** What a tool call is doing, in the status line's words: writing or changing a file, running a command, searching the
 * web, reading a file or a page, searching files, or any other tool. */
export type TurnProgressActivity = "write" | "edit" | "command" | "web" | "read" | "fetch" | "search" | "tool";
const automationActions = ["view", "create", "update", "pause", "resume", "run_now", "delete"] as const;
export type TurnAutomationAction = typeof automationActions[number];

export function isTurnAutomationAction(value: unknown): value is TurnAutomationAction {
  return automationActions.some((action) => action === value);
}

/** What one tool call works on, in the words the status line, its chip and the sidebar use: a command's program and
 * main target ("scrape.py", "pnpm test"), a web search's query, a page's site, a file's name. Server-made from redacted
 * text and redacted again: never an environment variable's value or a credential. */
export interface LiveStep {
  activity: TurnProgressActivity;
  /** At most 60 characters. */
  target: string;
  /** The whole command, query or page address the target was read from, environment values left out; at most 200
   * characters, and absent when it says no more than the target. */
  detail?: string;
}

/** How a call that has run a while is doing: when its output last arrived (epoch ms), or, while it has sent none, what
 * its processes show: holding a network connection, using the CPU, or neither. */
export type StepQuiet = { kind: "output"; at: number } | { kind: "network" | "busy" | "idle" };

/** Execution status of one step in a turn's live plan checklist. */
export type TurnPlanStepStatus = "pending" | "in_progress" | "completed";

/** One human-readable step in the turn's live execution plan. Server-redacted and bounded in length. */
export interface TurnPlanStep {
  /** Short plain-language step label, at most 80 characters. */
  label: string;
  /** Optional present-tense label shown while this step is in progress, at most 80 characters. */
  activeLabel?: string;
  status: TurnPlanStepStatus;
}

export interface TurnProgressFields {
  type: "turn.progress";
  activity: TurnProgressActivity;
  /** The authorized host's automation operation, paired by itemId and turnId. */
  automation?: { action: TurnAutomationAction; phase: "started" | "finished" };
  /** Explicit execution state from an engine that separates tool announcement from execution. */
  toolState?: "pending" | "running";
  /** The engine's own tool name, for a tool the activity does not name. */
  tool?: string;
  /** The bare file name the call works on, once the engine has said it. */
  file?: string;
  /** Bytes of the call's input generated so far: for a write, about the size of the file. */
  bytes?: number;
  itemId?: string;
  /** The call's LiveStep target, once the server has read one from the call. */
  target?: string;
  /** The call's LiveStep detail, for the phrase's tooltip. */
  detail?: string;
  /** Set once the call has run past the quiet notice. */
  quiet?: StepQuiet;
  /** A running command's last lines of output, redacted, oldest first. */
  tail?: string[];
  /** Ordered execution plan steps for this turn, redacted and bounded. */
  plan?: TurnPlanStep[];
}

const KB = 1024;
const MB = 1024 * KB;

/** The size the status line shows: whole KB under a megabyte, tenths of a MB above; nothing under 1 KB. */
export function progressSize(bytes: number | undefined): { unit: "kb" | "mb"; count: number } | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < KB) return null;
  if (bytes < MB) return { unit: "kb", count: Math.floor(bytes / KB) };
  return { unit: "mb", count: Math.floor((bytes / MB) * 10) / 10 };
}

/** A path's last part, without control characters and at most 60 characters: never a whole path on the wire. */
export function progressFile(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.replace(/\p{Cc}/gu, "").trim();
  if (!name) return undefined;
  return name.length > 60 ? `${name.slice(0, 57)}…` : name;
}

/** Stable wire key for a plan list, used to coalesce identical plan updates. */
export function planKey(plan: readonly TurnPlanStep[] | undefined): string {
  if (!plan?.length) return "";
  return plan.map((step) => `${step.status}:${step.label}:${step.activeLabel ?? ""}`).join("\u001f");
}

/** Built-in and MCP plan-updating tool names across supported engines (single source of truth). */
export const PLAN_TOOL_NAMES = ["set_plan", "todowrite", "update_plan", "update_steps"] as const;
const PLAN_TOOL_RE = new RegExp(`(?:^|[_:\\s])(?:${PLAN_TOOL_NAMES.join("|")})$`, "i");

/** Whether an engine tool title/name updates the turn's execution plan checklist. */
export function isPlanToolName(rawName: string | undefined): boolean {
  return Boolean(rawName && PLAN_TOOL_RE.test(rawName.trim()));
}

const SUBAGENT_TOOL_EXACT = /^(?:(?:run\s+)?(?:invoke_subagent|spawn_subagent|run_workflow|subagent|task|agent)|(?:run|spawn|start|launch|invoke|call|delegate)[_\s:]+subagent)$/i;

/** Whether an engine tool title/name launches a subagent or workflow (never lifecycle tools like `manage_subagents` or `kill_command_or_subagent`). */
export function isSubagentToolName(rawName: string | undefined): boolean {
  if (!rawName) return false;
  const bare = rawName.replace(/^mcp__.+?__/, "").trim();
  if (!bare) return false;
  if (SUBAGENT_TOOL_EXACT.test(bare)) return true;
  const lastSegment = bare.split(":").pop()?.trim() ?? "";
  return SUBAGENT_TOOL_EXACT.test(lastSegment);
}

/** Two reports that read the same on screen share a key, so only a visible change is worth a frame. */
export function progressKey(event: Omit<TurnProgressFields, "type" | "activity"> & { activity: string; turnId?: string }): string {
  const size = progressSize(event.bytes);
  const quiet = event.quiet ? `${event.quiet.kind}${event.quiet.kind === "output" ? `@${event.quiet.at}` : ""}` : "";
  return [event.turnId ?? "", event.itemId ?? "", event.activity, event.toolState ?? "", event.tool ?? "", event.file ?? "", size ? `${size.count}${size.unit}` : "",
    event.target ?? "", event.detail ?? "", quiet, (event.tail ?? []).join("\n"), planKey(event.plan)].join("|");
}
