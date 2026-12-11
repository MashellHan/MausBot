import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { Bot, Message } from "@/state/store";
import { useTurnLive } from "@/state/turn-status";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import { MAIN_THREAD_TITLE } from "../../shared/wire";
import { sidebarMessage, sidebarStatus, turnNowPhrases } from "@/lib/live-activity";
import { SubagentBadge } from "./SubagentBadge";

/** How long a sidebar line holds one phrase before it may show the next, so a busy bot's row doesn't flicker. */
export const SIDEBAR_PHRASE_HOLD_MS = 5000;

/** `text`, but changing at most once per `holdMs`: a newer value waits out the rest of the hold, and the last one wins.
 * Clearing (no text: the step ended) shows at once, so a finished thread never still says it is working. */
export function useHeldText<T extends string | undefined>(text: T, holdMs = SIDEBAR_PHRASE_HOLD_MS): T {
  const [shown, setShown] = useState(text);
  const shownAt = useRef(Date.now());
  useEffect(() => {
    if (text === shown) return;
    const show = () => { shownAt.current = Date.now(); setShown(text); };
    const wait = shownAt.current + holdMs - Date.now();
    if (wait <= 0 || text === undefined) return show();
    const timer = setTimeout(show, wait);
    return () => clearTimeout(timer);
  }, [text, shown, holdMs]);
  return shown;
}

/** The conversation a working bot's row speaks for: the open one when it is working, else the first one that is. */
export function workingThreadId(bot: Pick<Bot, "threadId" | "tasks">): string {
  const tasks = bot.tasks ?? [];
  if (tasks.some((task) => task.threadId === bot.threadId && task.busy)) return bot.threadId;
  return tasks.find((task) => task.busy)?.threadId ?? bot.threadId;
}

function backgroundTaskLabel(bot: Pick<Bot, "threadId" | "tasks">, threadId: string): string | undefined {
  if (threadId === bot.threadId) return undefined;
  const task = bot.tasks?.find((candidate) => candidate.threadId === threadId);
  const title = task?.title ? localizedTaskTitle(task.title).trim() : "";
  if (!title || title === MAIN_THREAD_TITLE || title === t("task.mainThread") || title === t("task.newShort") || title === t("task.untitledChat")) return undefined;
  return title;
}

export function SidebarWorkingStep({ bot, last, subagentMessages = [] }: { bot: Pick<Bot, "threadId" | "tasks">; last?: Message; subagentMessages?: readonly Message[] }) {
  const threadId = workingThreadId(bot);
  const live = useTurnLive(threadId);
  const phrase = turnNowPhrases(sidebarStatus(live.status), threadId === bot.threadId ? sidebarMessage(last) : undefined)?.phrases[0];
  const fallback = backgroundTaskLabel(bot, threadId) ?? t("chat.activity.thinking");
  const shown = useHeldText(phrase ?? fallback);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Loader2 size={12} aria-hidden="true" data-testid="working-icon" className="shrink-0 animate-spin motion-reduce:animate-none text-accent" />
      <span dir="auto" data-sidebar-working-phrase="" className="truncate">{shown}<SubagentBadge messages={subagentMessages} threadId={threadId} /></span>
    </span>
  );
}
