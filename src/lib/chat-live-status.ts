import { useEffect, useMemo, useState } from "react";
import { loadLocalePack, locales, type LocaleKey } from "@/locales";
import type { Message } from "@/state/store";
import type { TurnLive } from "@/state/turn-status";
import type { TurnAutomationAction, TurnPlanStep, TurnProgressActivity } from "../../shared/turn-progress";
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

/** Picks the current step from a live execution plan for the single-line working indicator. */
export function activePlanSummary(plan: readonly TurnPlanStep[] | undefined): ActivePlanSummary | null {
  if (!plan?.length) return null;
  const total = plan.length;
  const inProgressIndex = plan.findIndex((step) => step.status === "in_progress");
  const pendingIndex = inProgressIndex === -1 ? plan.findIndex((step) => step.status === "pending") : -1;
  const index = inProgressIndex !== -1 ? inProgressIndex : pendingIndex !== -1 ? pendingIndex : total - 1;
  const current = plan[index]!;
  const label = (current.status === "in_progress" ? current.activeLabel : undefined) ?? current.label;
  const stepIndex = index + 1;
  const text = total > 1 ? `${label} (${stepIndex}/${total})` : label;
  return { text, stepIndex, total, phase: `plan:${stepIndex}/${total}:${label}` };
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
