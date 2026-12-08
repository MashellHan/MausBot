import { useEffect, useMemo, useState } from "react";
import { loadLocalePack, locales, type LocaleKey } from "@/locales";
import type { Message } from "@/state/store";
import type { TurnLive } from "@/state/turn-status";
import { isSubagentToolName, type TurnAutomationAction, type TurnPlanStep, type TurnProgressActivity } from "../../shared/turn-progress";
import { activeLocale } from "./i18n";
import { peerLine } from "./peer-message";

const TOOL_LABEL: Record<TurnProgressActivity, LocaleKey> = {
  write: "chat.activity.writeFile", edit: "chat.activity.editFile", command: "chat.activity.runCommand",
  web: "chat.activity.searchWeb", read: "chat.activity.readFile", fetch: "chat.activity.readPage",
  search: "chat.activity.searching", tool: "chat.activity.usingTool",
};
const NAMED_TOOL_LABEL: ReadonlyArray<[RegExp, LocaleKey]> = [
  [/(?:^|[_:\s])(?:session_search|session_read|list_threads|find_tool)(?:$|\b)/i, "chat.activity.searching"],
  [/(?:^|[_:\s])(?:web_search|search_web|x_search|research_search)(?:$|\b)/i, "chat.activity.searchWeb"],
  [/(?:^|[_:\s])(?:web_fetch|fetch_url|read_page|open_url|navigate)(?:$|\b)/i, "chat.activity.readPage"],
  [/(?:^|[_:\s])(?:list_bots|list_agents|assignment_status)(?:$|\b)/i, "chat.activity.whosAround"],
  [/(?:^|[_:\s])(?:list_rooms|list_room_targets)(?:$|\b)/i, "chat.activity.rooms"],
  [/(?:^|[_:\s])(?:post_to_room|post_to_thread)(?:$|\b)/i, "chat.activity.postRoom"],
  [/(?:^|[_:\s])message_person(?:$|\b)/i, "chat.activity.messagePerson"],
  [/(?:^|[_:\s])(?:publish_page|publish_app|mini_app_publish)(?:$|\b)/i, "chat.activity.publishPage"],
  [/(?:^|[_:\s])(?:coordinate_bots|delegate_bot|ask_bot)(?:$|\b)/i, "chat.activity.askTeammate"],
  [/(?:^|[_:\s])(?:trigger_info|list_triggers|list_waits)(?:$|\b)/i, "chat.activity.checkingAutomations"],
  [/(?:^|[_:\s])(?:screenshot|screen_capture)(?:$|\b)/i, "chat.activity.screen"],
  [/(?:^|[_:\s])(?:browser_|click|type_text|scroll|computer_)/i, "chat.activity.computer"],
];
const AUTOMATION_LABEL: Record<TurnAutomationAction, LocaleKey> = {
  view: "chat.activity.checkingAutomations",
  create: "chat.activity.creatingAutomation",
  update: "chat.activity.updatingAutomation",
  pause: "chat.activity.pausingAutomation",
  resume: "chat.activity.resumingAutomation",
  run_now: "chat.activity.runningAutomation",
  delete: "chat.activity.deletingAutomation",
};

export interface ActivePlanSummary {
  text: string;
  stepIndex: number;
  total: number;
  phase: string;
}

/** Picks the current step(s) from a live execution plan for the single-line working indicator. When multiple steps are
 * in progress concurrently (e.g. parallel subagent branches), joins their labels so the user sees the parallel work. */
export function activePlanSummary(plan: readonly TurnPlanStep[] | undefined): ActivePlanSummary | null {
  if (!plan?.length) return null;
  const total = plan.length;
  const inProgressIndices: number[] = [];
  for (let i = 0; i < plan.length; i++) {
    if (plan[i]!.status === "in_progress") inProgressIndices.push(i);
  }
  const pendingIndex = inProgressIndices.length === 0 ? plan.findIndex((step) => step.status === "pending") : -1;
  const index = inProgressIndices.length > 0 ? inProgressIndices[0]! : pendingIndex !== -1 ? pendingIndex : total - 1;
  const stepIndex = index + 1;
  if (inProgressIndices.length > 1) {
    const labels = inProgressIndices.slice(0, 2).map((i) => {
      const step = plan[i]!;
      return step.activeLabel ?? step.label;
    });
    const extra = inProgressIndices.length > 2 ? ` +${inProgressIndices.length - 2}` : "";
    const joined = `${labels.join(" · ")}${extra}`;
    const text = total > 1 ? `${joined} (${stepIndex}/${total})` : joined;
    return { text, stepIndex, total, phase: `plan:parallel:${inProgressIndices.join(",")}/${total}:${joined}` };
  }
  const current = plan[index]!;
  const label = (current.status === "in_progress" ? current.activeLabel : undefined) ?? current.label;
  const text = total > 1 ? `${label} (${stepIndex}/${total})` : label;
  return { text, stepIndex, total, phase: `plan:${stepIndex}/${total}:${label}` };
}

export interface ActiveSubagentSummary {
  count: number;
  targets: string[];
  phase: string;
}

/** Extracts active subagent calls (e.g. `invoke_subagent`, `run_workflow`, `Task`, `Agent`) from the current turn's
 * running tools or recent unresolved tool messages, so the live process tip can announce parallel subagent work. */
export function activeSubagentSummary(
  live: TurnLive,
  messages: readonly Message[],
  turnId?: string,
): ActiveSubagentSummary | null {
  if (live.ended || live.waiting === "retry") return null;
  const seenIds = new Set<string>();
  const targets: string[] = [];
  const addTarget = (id: string, rawTarget?: string) => {
    seenIds.add(id);
    const cleaned = rawTarget?.trim();
    if (cleaned && !targets.includes(cleaned)) targets.push(cleaned);
  };
  const hasLiveTools = live.startedTools !== undefined;
  const liveIds = hasLiveTools ? new Set(live.startedTools!.map((tool) => tool.id)) : null;
  const asked = messages.findLastIndex((message) => message.role === "user" && message.kind === "text" && !message.steered);
  const recent = messages.slice(asked + 1);
  for (const message of recent) {
    if (message.kind !== "activity" || !message.tool?.itemId || message.tool.ok !== undefined || message.comm || message.tool.rescue) continue;
    if (message.tool.toolState === "pending") continue;
    if (turnId && message.turnId !== turnId) continue;
    if (!isSubagentToolName(message.tool.name)) continue;
    if (liveIds && !liveIds.has(message.tool.itemId)) continue;
    addTarget(message.tool.itemId, message.tool.step?.target);
  }
  for (const tool of live.startedTools ?? []) {
    if (!isSubagentToolName(tool.name)) continue;
    const progressTarget = live.status && "itemId" in live.status && live.status.itemId === tool.id && "target" in live.status
      ? live.status.target
      : undefined;
    addTarget(tool.id, progressTarget);
  }
  if (seenIds.size === 0) return null;
  return {
    count: seenIds.size,
    targets,
    phase: `subagent:${seenIds.size}:${targets.join(",")}`,
  };
}

/** Whether a higher-priority live status (blocking wait, host automation, or streaming reply) should override the plan line. */
export function hasPriorityLiveStatus(live: TurnLive): boolean {
  if (live.ended) return false;
  if (live.waiting === "resource" || live.waiting === "retry") return true;
  if (live.automation?.length) return true;
  if (live.recentAutomation && live.recentAutomation.expiresAt > Date.now()) return true;
  return live.status?.activity === "reply";
}

export function chatLiveStatusKey(live: TurnLive): LocaleKey | undefined {
  if (live.ended) return undefined;
  if (live.waiting === "resource") return "chat.activity.waitingForResource";
  if (live.waiting === "retry") return "chat.activity.waitingToRetry";
  const action = live.automation?.at(-1)?.action;
  if (action) return AUTOMATION_LABEL[action];
  if (live.recentAutomation && live.recentAutomation.expiresAt > Date.now()) return AUTOMATION_LABEL[live.recentAutomation.action];
  if (live.status?.activity === "reply") return "chat.activity.reply";
  if (live.status?.activity === "thinking") return "chat.activity.thinking";
  const tool = live.startedTools?.at(-1);
  if (!tool) return undefined;
  const progress = live.status;
  const activity = progress?.itemId === tool.id ? progress.activity : tool.activity;
  if (activity !== "tool" && Object.hasOwn(TOOL_LABEL, activity)) return TOOL_LABEL[activity];
  const toolName = (progress?.itemId === tool.id && "tool" in progress ? progress.tool : undefined) ?? tool.name;
  if (toolName) {
    if (isSubagentToolName(toolName)) return "chat.activity.runningSubagent";
    const matched = NAMED_TOOL_LABEL.find(([pattern]) => pattern.test(toolName));
    if (matched) return matched[1];
  }
  return Object.hasOwn(TOOL_LABEL, activity) ? TOOL_LABEL[activity] : "chat.activity.usingTool";
}

export function useChatLiveStatusKey(live: TurnLive): LocaleKey | undefined {
  const expiresAt = live.automation?.length ? undefined : live.recentAutomation?.expiresAt;
  const [, refresh] = useState(0);
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => refresh((count) => count + 1), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return chatLiveStatusKey(live);
}

function messageLanguage(messages: readonly Message[], requestMessageId: string | undefined, app: string): string {
  const message = requestMessageId && messages.find((row) => row.id === requestMessageId);
  if (!message || message.role !== "user" || message.kind !== "text" || message.automated || message.queued || message.reaction ||
      message.relayed || message.aside || message.via === "api" ||
      message.id.startsWith("optimistic-") || peerLine(message)) return app;
  const text = message.text?.replace(/```[\s\S]*?```|`[^`]*`/g, "") ?? "";
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const kana = text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0;
  const hangul = text.match(/\p{Script=Hangul}/gu)?.length ?? 0;
  if (kana || hangul) {
    if (kana && !hangul && kana + han >= latin) return "ja";
    if (hangul && !kana && hangul >= latin) return "ko";
    return app;
  }
  if (han >= 3 && han * 2 >= latin) return app.startsWith("zh") || app === "ja" || app === "ko" ? app : "zh";
  const firstClause = text.trim().split(/[.!?。！？\n]/, 1)[0]!;
  if (han === 0 && /^(?:check|create|update|rename|pause|resume|run|delete)\s+/i.test(firstClause) &&
      /\bautomations?\b/i.test(firstClause)) return "en";
  const english = new Set(text.toLowerCase().match(/\b(?:and|are|can|could|for|is|it|my|please|that|the|this|to|update|when|with|would|you|your)\b/g) ?? []);
  return latin >= 12 && english.size >= 2 ? "en" : app;
}

export function useTurnStatusLanguage(messages: readonly Message[], requestMessageId?: string) {
  const app = activeLocale();
  const language = useMemo(() => messageLanguage(messages, requestMessageId, app), [messages, requestMessageId, app]);
  const pack = locales[language];
  const [, refresh] = useState(0);
  useEffect(() => {
    if (pack) return;
    let active = true;
    void loadLocalePack(language).then((loaded) => {
      if (active && loaded) refresh((count) => count + 1);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [language, pack]);
  return { language, pack };
}
