// Low-noise home quick filter bar ("All / Needs you / Running") for mobile & remote PWA sidebars.
import { useState } from "react";
import { CircleAlert, Loader2 } from "lucide-react";

import { botHasBlockingWait, isBlockingWait } from "@/lib/blocking-wait";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { botUnreadCount } from "@/lib/bot-unread";
import { visibleMessages, type Bot, type Task } from "@/state/store";
import { sidebarBotActivityTasks, sidebarBotStatus } from "./SidebarBotActivity";
import { threadRecency } from "./SidebarThreadRow";

export type PwaQuickFilter = "all" | "needs-you" | "running";

const STORAGE_KEY = "omb.pwa.quickFilter";

export function readStoredQuickFilter(): PwaQuickFilter {
  try {
    const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(STORAGE_KEY) : null;
    if (raw === "needs-you" || raw === "running" || raw === "all") return raw;
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return "all";
}

export function writeStoredQuickFilter(filter: PwaQuickFilter): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(STORAGE_KEY, filter);
  } catch {
    // Ignore storage quota/security errors.
  }
}

export function usePwaQuickFilter(enabled: boolean): [PwaQuickFilter, (next: PwaQuickFilter) => void] {
  const [filter, setFilter] = useState<PwaQuickFilter>(() => (enabled ? readStoredQuickFilter() : "all"));
  const update = (next: PwaQuickFilter) => {
    setFilter(next);
    writeStoredQuickFilter(next);
  };
  return [enabled ? filter : "all", update];
}

export interface BotQuickFilterEntry {
  bot: Bot;
  /** Urgency rank for Needs You sorting: 0 = blocking wait, 1 = failed, 2 = unread, 3 = running, 4 = idle. */
  urgency: number;
  needsYou: boolean;
  running: boolean;
  /** Short reason badge shown when filtering by Needs You. */
  reasonLabel: string | null;
  /** Most urgent thread of this bot to jump straight into when clicked. */
  targetThreadId: string;
  focusWait: boolean;
}

function blockingWaitReason(bot: Bot, waitingTask: Task | undefined): string {
  const messages = visibleMessages(bot);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i]!;
    if (row.kind === "options" && row.card && !row.card.answered && !row.card.dismissed && !row.card.expired) {
      if (row.card.tool) return t("pwa.filter.reasonApproval");
      return t("pwa.filter.reasonQuestion");
    }
    if (row.kind === "signin" && row.signIn && !row.signIn.stopped) {
      return t("pwa.filter.reasonSignIn");
    }
    if (row.kind === "secret" && row.secret && !row.secret.answered) {
      return t("pwa.filter.reasonCredential");
    }
  }
  if (waitingTask?.handoff?.state === "waiting") return t("pwa.filter.reasonQuestion");
  return t("pwa.filter.reasonWaiting");
}

export function classifyBotForQuickFilter(
  bot: Bot,
  pendingQueued: Record<string, unknown[]>,
): BotQuickFilterEntry {
  const visible = visibleMessages(bot);
  const status = sidebarBotStatus(bot, pendingQueued, visible);
  const activityTasks = sidebarBotActivityTasks(bot, pendingQueued);
  const waitingTask = activityTasks.find(isBlockingWait);
  const unreadTask = activityTasks.find((task) => task.unread === true);
  const workingTask = activityTasks.find((task) => task.busy || task.activity === "working");
  const hasUnread = botUnreadCount(bot) > 0 || Boolean(unreadTask);
  const waiting = status.waiting || botHasBlockingWait(bot);
  const running = status.working || status.teammateWait || status.queued;

  if (waiting) {
    return {
      bot,
      urgency: 0,
      needsYou: true,
      running,
      reasonLabel: blockingWaitReason(bot, waitingTask),
      targetThreadId: waitingTask?.threadId ?? bot.threadId,
      focusWait: true,
    };
  }
  if (status.failed) {
    return {
      bot,
      urgency: 1,
      needsYou: true,
      running,
      reasonLabel: t("pwa.filter.reasonFailed"),
      targetThreadId: bot.threadId,
      focusWait: false,
    };
  }
  if (hasUnread) {
    return {
      bot,
      urgency: 2,
      needsYou: true,
      running,
      reasonLabel: t("pwa.filter.reasonUnread"),
      targetThreadId: unreadTask?.threadId ?? bot.threadId,
      focusWait: false,
    };
  }
  if (running) {
    return {
      bot,
      urgency: 3,
      needsYou: false,
      running: true,
      reasonLabel: status.teammateWait ? t("task.waitingOnTeammate") : t("chat.activity.working"),
      targetThreadId: workingTask?.threadId ?? bot.threadId,
      focusWait: false,
    };
  }
  return {
    bot,
    urgency: 4,
    needsYou: false,
    running: false,
    reasonLabel: null,
    targetThreadId: bot.threadId,
    focusWait: false,
  };
}

function botRecency(bot: Bot): number {
  const tasks = bot.tasks ?? [];
  let latest = 0;
  for (const task of tasks) {
    const recency = threadRecency(task);
    if (recency > latest) latest = recency;
  }
  return latest;
}

export function summarizeQuickFilter(
  bots: readonly Bot[],
  pendingQueued: Record<string, unknown[]>,
): {
  entries: BotQuickFilterEntry[];
  needsYouCount: number;
  runningCount: number;
} {
  const entries = bots
    .filter((bot) => !bot.hidden)
    .map((bot) => classifyBotForQuickFilter(bot, pendingQueued));
  const needsYouCount = entries.filter((entry) => entry.needsYou).length;
  const runningCount = entries.filter((entry) => entry.running).length;
  return { entries, needsYouCount, runningCount };
}

export function filterBotsByQuickFilter(
  bots: readonly Bot[],
  pendingQueued: Record<string, unknown[]>,
  filter: PwaQuickFilter,
): BotQuickFilterEntry[] {
  const { entries } = summarizeQuickFilter(bots, pendingQueued);
  if (filter === "all") return entries;
  const kept = filter === "needs-you"
    ? entries.filter((entry) => entry.needsYou)
    : entries.filter((entry) => entry.running);
  return [...kept].sort((a, b) => a.urgency - b.urgency || botRecency(b.bot) - botRecency(a.bot));
}

export function PwaQuickFilterBar({
  filter,
  needsYouCount,
  runningCount,
  onChange,
}: {
  filter: PwaQuickFilter;
  needsYouCount: number;
  runningCount: number;
  onChange: (next: PwaQuickFilter) => void;
}) {
  const tabs: Array<{ id: PwaQuickFilter; label: string; count?: number; urgent?: boolean }> = [
    { id: "all", label: t("pwa.filter.all") },
    { id: "needs-you", label: t("pwa.filter.needsYou"), count: needsYouCount, urgent: needsYouCount > 0 },
    { id: "running", label: t("pwa.filter.running"), count: runningCount },
  ];
  return (
    <div
      role="tablist"
      aria-label={t("pwa.filter.aria")}
      data-pwa-quick-filter-bar=""
      className="flex items-center gap-1.5 px-3 pb-2 pt-0.5"
    >
      {tabs.map((tab) => {
        const selected = filter === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            data-pwa-quick-filter={tab.id}
            onClick={() => onChange(tab.id)}
            className={cn(
              "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-medium transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-focus",
              selected
                ? "border-accent/40 bg-accent/14 text-accent-text"
                : "border-hairline/60 bg-card text-ink-secondary hover:bg-raised hover:text-ink",
            )}
          >
            {tab.id === "needs-you" && tab.urgent && (
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
            )}
            <span>{tab.label}</span>
            {tab.count !== undefined && tab.count > 0 && (
              <span
                data-pwa-quick-filter-count={tab.id}
                className={cn(
                  "rounded-full px-1.5 text-[11px] leading-4 tabular-nums",
                  selected
                    ? "bg-accent/20 text-accent-text"
                    : tab.urgent
                      ? "bg-warning/18 text-warning"
                      : "bg-ink/[0.08] text-ink-secondary",
                )}
              >
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function PwaQuickFilterList({
  filter,
  entries,
  onSelect,
  onReset,
}: {
  filter: Exclude<PwaQuickFilter, "all">;
  entries: readonly BotQuickFilterEntry[];
  onSelect: (entry: BotQuickFilterEntry) => void;
  onReset: () => void;
}) {
  if (entries.length === 0) {
    return (
      <div
        data-pwa-quick-filter-empty={filter}
        className="flex flex-col items-center gap-2.5 rounded-2xl border border-hairline/50 bg-card/60 px-4 py-7 text-center"
      >
        <p className="text-[13px] text-ink-secondary">
          {t(filter === "needs-you" ? "pwa.filter.emptyNeedsYou" : "pwa.filter.emptyRunning")}
        </p>
        <button
          type="button"
          data-pwa-quick-filter-reset=""
          onClick={onReset}
          className="inline-flex min-h-9 items-center rounded-full border border-hairline/60 bg-panel px-3.5 text-[12px] font-medium text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus"
        >
          {t("pwa.filter.showAll")}
        </button>
      </div>
    );
  }
  return (
    <ul data-pwa-quick-filter-list={filter} className="flex flex-col gap-1.5">
      {entries.map((entry) => {
        const urgent = entry.urgency === 0;
        const failed = entry.urgency === 1;
        return (
          <li key={entry.bot.id}>
            <button
              type="button"
              data-sidebar-bot-row={entry.bot.id}
              data-pwa-quick-filter-item={entry.bot.id}
              onClick={() => onSelect(entry)}
              className="flex min-h-11 w-full min-w-0 items-center justify-between gap-2.5 rounded-xl border border-hairline/50 bg-card px-3 py-2 text-left transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                {urgent ? (
                  <CircleAlert size={15} aria-hidden="true" className="shrink-0 text-warning" />
                ) : failed ? (
                  <CircleAlert size={15} aria-hidden="true" className="shrink-0 text-danger" />
                ) : entry.running ? (
                  <Loader2 size={15} aria-hidden="true" className="shrink-0 animate-spin text-accent" />
                ) : (
                  <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />
                )}
                <span dir="auto" className="min-w-0 truncate text-[14px] font-medium text-ink">
                  {entry.bot.name}
                </span>
              </span>
              {entry.reasonLabel && (
                <span
                  data-pwa-quick-filter-reason={entry.bot.id}
                  className={cn(
                    "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
                    urgent
                      ? "bg-warning/16 text-warning"
                      : failed
                        ? "bg-danger/14 text-danger"
                        : "bg-ink/[0.06] text-ink-secondary",
                  )}
                >
                  {entry.reasonLabel}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
