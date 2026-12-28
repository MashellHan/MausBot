import { useEffect, useId, useRef, useState } from "react";
import { CheckCheck, ChevronDown, ChevronRight, Lightbulb, Loader2, Sparkles } from "lucide-react";
import type { MiniAppSuggestionReason, MiniAppSuggestionsRequest, MiniAppSuggestionsResult } from "../../shared/mini-apps";
import type { Routine, RoutineRun, RoutineRunOn } from "@/lib/routines";
import { t } from "@/lib/i18n";
import { botVisibleUnreadCount } from "@/lib/bot-unread";
import { cn } from "@/lib/cn";
import { pickerModelEffortLevels } from "@/lib/model-choices";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { usePageVisible } from "@/lib/page-visible";
import { useAdvancedMode } from "@/lib/interface-mode";
import { api, useStore, type Bot } from "@/state/store";
import { activeBotTask, isSameBotSubagentThread, threadModelOwnership } from "@/lib/bot-thread-origin";
import { localizedTaskTitle } from "@/lib/task-title";
import { BotAvatar } from "./Avatar";
import { attentionJump, attentionRowStatus, botElsewhereActivityTasks } from "./SidebarBotActivity";
import { useMarkBotRead } from "./use-mark-bot-read";
import { ModelPicker } from "./ModelPicker";
import { formatModelDisplay } from "@/lib/model-display";
import { RoutinesSection } from "./bot-settings/RoutinesSection";
import { RowIcon } from "./bot-panel/rows";
import { MiniAppIcon, iconKindForApp } from "./mini-apps/MiniAppIcon";
import { miniAppDisplayName } from "./mini-apps/mini-app-display";
import { miniAppNativeFrameGuard } from "./mini-apps/native-frame-guard";

function OverviewModel({ bot, ownership }: { bot: Bot; ownership: "own" | "follows-bot" | null }) {
  const { state } = useStore();
  const [expanded, setExpanded] = useState(false);
  const selection = bot.modelSelection;
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  const display = formatModelDisplay(instance, selection, { includeAgentType: true, includeDefaultEffort: true });
  const hasVariants = Boolean(
    instance?.capabilities?.modelVariants
    || instance?.models.options.find((candidate) => candidate.id === selection.model)?.variants?.length,
  );
  const levels = pickerModelEffortLevels(instance, selection.model);
  const effortReasoning = !hasVariants && selection.model && (levels.length > 0 || selection.effort) && display.tier
    ? `${t("model.simple.reasoning")} · ${display.tier}` : null;
  const primary = hasVariants ? display.text : display.base;
  const tooltip = effortReasoning ? `${primary} · ${effortReasoning}` : primary;
  const ownershipLabel = ownership === "own"
    ? t("botOverview.model.ownThread")
    : ownership === "follows-bot"
      ? t("botOverview.model.inheritsBot")
      : null;

  return <section data-panel-card="model">
    <button type="button" aria-expanded={expanded} aria-controls="bot-overview-model-content" onClick={() => setExpanded((open) => !open)}
      className="flex w-full min-w-0 items-center gap-3 rounded-lg px-1 py-2 text-left hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent">
      <RowIcon icon={Sparkles} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span data-panel-model-title="" className="text-[15px] font-semibold text-ink">{t("model.simple.model")}</span>
          {ownershipLabel && (
            <span
              data-overview-model-ownership={ownership ?? undefined}
              title={ownershipLabel}
              className="inline-flex max-w-full shrink-0 items-center truncate rounded-full border border-hairline/60 bg-inset px-2 py-0.5 text-[11px] font-normal leading-4 text-ink-secondary"
            >
              {ownershipLabel}
            </span>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-secondary">
          <span className="min-w-0 truncate" title={tooltip}>{primary}</span>
          {effortReasoning && <span className="shrink-0">· {effortReasoning}</span>}
        </span>
      </span>
      <ChevronDown size={16} className={cn("shrink-0 text-ink-secondary transition-transform", expanded && "rotate-180")} aria-hidden="true" />
    </button>
    <div id="bot-overview-model-content" hidden={!expanded}>{expanded &&
      <ModelPicker bot={bot} contained threadId={bot.threadId} showReasoning inlineSettings className="px-1 pb-2 pt-3" />}
    </div>
  </section>;
}

function suggestionReason(reason: MiniAppSuggestionReason): string {
  switch (reason.kind) {
    case "task": return reason.capability;
    case "activities-task": return t("computer.miniApps.suggested.activitiesTask");
    case "responsible": return t("computer.miniApps.suggested.responsible");
    case "developed": return t("computer.miniApps.suggested.developed");
    case "publisher-grant": return t("computer.miniApps.suggested.publisherGrant");
  }
}

export function BotOverviewIntro({ bot, routines, runs, defaultRunOn, onOpenApps, onOpenThreads }: {
  bot: Bot;
  routines: Routine[];
  runs: RoutineRun[];
  defaultRunOn: RoutineRunOn;
  onOpenApps: (id?: string) => void;
  onOpenThreads?: () => void;
}) {
  const { state, dispatch } = useStore();
  const owner = useOwnerOrAdmin();
  const unreadCount = botVisibleUnreadCount(bot);
  const elsewhereTasks = botElsewhereActivityTasks(bot, state.pendingQueued ?? {});
  const { markAllRead, reading, readError, hasUnread } = useMarkBotRead(bot, dispatch);
  const hasActivity = elsewhereTasks.length > 0 || unreadCount > 0 || reading || Boolean(readError);
  const visibleThreadCount = (bot.tasks ?? []).filter((task) => !task.routineRunId && task.archivedAt === undefined).length;
  const currentTask = activeBotTask(bot);
  const subagentThread = isSameBotSubagentThread(bot, currentTask);
  const modelOwnership = threadModelOwnership(currentTask);
  const [activityOpen, setActivityOpen] = useState(false);
  const activityPopoverId = useId();
  const activityAnchorRef = useRef<HTMLElement>(null);
  const activityTriggerRef = useRef<HTMLButtonElement>(null);
  const activitySummary = unreadCount > 0
    ? `${t("task.unreadMany")} (${unreadCount})`
    : reading
      ? t("sidebar.bot.markingAllRead")
      : t("task.otherActivity", { count: elsewhereTasks.length });
  const advanced = useAdvancedMode();
  const nativeGuard = miniAppNativeFrameGuard();
  const visible = usePageVisible();
  const waitingForTask = Boolean(bot.switchingTo || bot.awaitingThreadSnapshot);
  const context = JSON.stringify([bot.id, bot.threadId, bot.title, bot.description, bot.soul, bot.modelSelection, waitingForTask,
    bot.tasks?.find((task) => task.threadId === bot.threadId)?.title]);
  const [response, setResponse] = useState<{ context: string; data: MiniAppSuggestionsResult | null; error: boolean } | null>(null);
  const current = response?.context === context ? response : null;
  const suggestions = current?.data?.suggestions.filter(({ app }) => app.status === "active").slice(0, 3) ?? [];

  useEffect(() => {
    if (!visible || owner !== true || !nativeGuard || waitingForTask) return;
    const controller = new AbortController();
    let followUp: ReturnType<typeof setTimeout> | undefined;
    setResponse({ context, data: null, error: false });
    const load = async (mayFollowUp: boolean, mayRetryUnavailable: boolean) => {
      try {
        const result = await api<MiniAppSuggestionsResult>("/api/mini-apps/suggestions", {
          method: "POST", body: JSON.stringify({ botId: bot.id, threadId: bot.threadId } satisfies MiniAppSuggestionsRequest),
          background: true, signal: controller.signal, timeoutMs: 10_000,
        });
        if (controller.signal.aborted) return;
        if (result.botId !== bot.id || result.threadId !== bot.threadId) throw new Error("Suggestion context changed");
        const data = { ...result, status: result.status ?? (result.refreshPending ? "pending" : "ready") };
        const pending = data.status === "pending";
        setResponse({ context, data, error: !mayFollowUp && pending && !data.suggestions.some(({ app }) => app.status === "active") });
        if (mayFollowUp && pending) {
          followUp = setTimeout(() => void load(false, mayRetryUnavailable), 9_000);
        } else if (mayRetryUnavailable && data.status === "unavailable") {
          const hint = data.retryAfterMs ?? 60_000;
          const delay = Number.isFinite(hint) ? Math.min(60_000, Math.max(1, hint)) : 60_000;
          followUp = setTimeout(() => void load(true, false), delay);
        }
      } catch {
        if (!controller.signal.aborted) setResponse({ context, data: null, error: true });
      }
    };
    void load(true, true);
    return () => { controller.abort(); clearTimeout(followUp); };
  }, [visible, owner, nativeGuard, waitingForTask, bot.id, bot.threadId, context]);

  useEffect(() => {
    setActivityOpen(false);
  }, [bot.id, bot.threadId]);

  useEffect(() => {
    if (!hasActivity && activityOpen) setActivityOpen(false);
  }, [hasActivity, activityOpen]);

  useEffect(() => {
    if (!activityOpen) return;
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      const target = event.target as Node | null;
      if (target && activityAnchorRef.current?.contains(target)) return;
      setActivityOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setActivityOpen(false);
      activityTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activityOpen]);

  return <div className="space-y-6" data-testid="bot-overview-intro">
    <header ref={activityAnchorRef} className="relative flex min-w-0 items-center gap-3 border-b border-hairline/50 pb-5 pt-4">
      <BotAvatar bot={bot} size={52} state="happy" animated={false} />
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 className="min-w-0 truncate text-[19px] font-semibold leading-7 text-ink" title={bot.name}>{bot.name}</h1>
        {subagentThread && (
          <span
            data-overview-thread-origin="subagent"
            title={t("botOverview.subagent.description")}
            aria-label={`${t("botOverview.subagent.badge")}: ${t("botOverview.subagent.description")}`}
            className="inline-flex shrink-0 items-center rounded-full border border-hairline/60 bg-inset px-2 py-0.5 text-[11px] font-medium leading-4 text-ink-secondary"
          >
            {t("botOverview.subagent.badge")}
          </span>
        )}
        {!hasActivity && onOpenThreads && visibleThreadCount > 1 && (
          <button
            type="button"
            data-overview-view-threads
            onClick={onOpenThreads}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-hairline/60 bg-card px-2.5 py-1 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
          >
            <span>{t("sidebar.bot.simple.viewThreads")}</span>
          </button>
        )}
        {hasActivity && (
          <button
            ref={activityTriggerRef}
            type="button"
            data-overview-activity-trigger
            aria-expanded={activityOpen}
            aria-haspopup="dialog"
            aria-controls={activityPopoverId}
            title={activitySummary}
            onClick={() => setActivityOpen((open) => !open)}
            className={cn(
              "inline-flex max-w-[55%] shrink-0 items-center gap-1.5 rounded-full border border-hairline/60 bg-card px-2.5 py-1 text-[12px] font-medium text-ink transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent",
              activityOpen && "bg-inset",
            )}
          >
            <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            <span className="min-w-0 truncate">{activitySummary}</span>
            <ChevronDown
              size={13}
              aria-hidden="true"
              className={cn("shrink-0 text-ink-secondary transition-transform", activityOpen && "rotate-180")}
            />
          </button>
        )}
      </div>
      {hasActivity && activityOpen && (
        <div
          id={activityPopoverId}
          role="dialog"
          aria-label={activitySummary}
          data-overview-activity
          data-overview-unread={unreadCount > 0 || reading || readError ? "" : undefined}
          className="popover-surface absolute inset-x-0 top-full z-40 mt-2 space-y-2 rounded-xl border border-hairline/60 bg-card p-3 shadow-lg"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="size-2 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-[13px] font-medium text-ink">{activitySummary}</span>
            {onOpenThreads && (
              <button
                type="button"
                data-overview-view-threads
                onClick={() => {
                  setActivityOpen(false);
                  onOpenThreads();
                }}
                className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-ink-secondary transition-colors hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
              >
                {t("sidebar.bot.simple.viewThreads")}
              </button>
            )}
            {(hasUnread || reading) && (
              <button
                type="button"
                data-overview-mark-read
                disabled={reading}
                onClick={() => { void markAllRead(); }}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-accent/12 px-2.5 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent/18 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              >
                {reading ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <CheckCheck size={13} aria-hidden="true" />}
                <span>{reading ? t("sidebar.bot.markingAllRead") : t("team.markAllRead")}</span>
              </button>
            )}
          </div>
          {elsewhereTasks.length > 0 && (
            <div className="max-h-72 space-y-0.5 overflow-y-auto border-t border-hairline/40 pt-1.5" data-overview-activity-list>
              {elsewhereTasks.slice(0, 5).map((task) => {
                const status = attentionRowStatus(task);
                const StatusIcon = status.Icon;
                const title = localizedTaskTitle(task.title);
                return (
                  <button
                    key={task.threadId}
                    type="button"
                    data-overview-activity-thread={task.threadId}
                    onClick={() => {
                      setActivityOpen(false);
                      attentionJump(dispatch, { kind: "bot", botId: bot.id, botName: bot.name, task });
                    }}
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    <StatusIcon size={13} aria-hidden="true" className={cn("shrink-0 text-ink-secondary", status.colorClass)} />
                    <span dir="auto" className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={title}>{title}</span>
                    <span className="shrink-0 text-[11px] text-ink-secondary">{status.label}</span>
                    <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:-scale-x-100" />
                  </button>
                );
              })}
            </div>
          )}
          {readError && <p role="alert" className="text-[12px] text-danger">{readError}</p>}
        </div>
      )}
    </header>
    <OverviewModel key={`model:${bot.id}:${bot.threadId}`} bot={bot} ownership={modelOwnership} />
    <div className="border-t border-hairline/50 pt-4">
      <RoutinesSection key={bot.id} bot={bot} routines={routines} runs={runs} defaultRunOn={defaultRunOn} compact upcoming={!advanced} />
    </div>
    <section className="border-t border-hairline/50 pt-4" aria-label={t("model.suggested")}>
      <div className="mb-3 flex items-center gap-3 px-1">
        <Lightbulb size={17} className="shrink-0 text-ink-secondary" aria-hidden="true" />
        <h2 data-overview-section-title="" className="min-w-0 flex-1 text-[15px] font-semibold text-ink">{t("model.suggested")}</h2>
        {owner === true && nativeGuard && <button type="button" onClick={() => onOpenApps()} aria-label={t("computer.miniApps.suggested.more")}
          className="rounded-sm text-[12px] text-ink-secondary hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">{t("apps.more")}</button>}
      </div>
      {owner !== true || !nativeGuard ? <p className="text-[12px] text-ink-secondary">{t(owner === null ? "computer.miniApps.loading" : owner === false ? "computer.miniApps.accessEnded" : "computer.miniApps.desktopRequired")}</p>
        : current?.error ? <p role="alert" className="text-[12px] text-danger">{t("computer.miniApps.loadFailed")}</p>
        : !current?.data || current.data.status === "pending" && suggestions.length === 0 ? <p role="status" className="flex items-center gap-2 text-[12px] text-ink-secondary"><Loader2 size={14} className="animate-spin" aria-hidden="true" />{t("computer.miniApps.loading")}</p>
        : suggestions.length === 0 ? <p className="text-[12px] text-ink-secondary">{t(current.data.status === "ready" ? "computer.miniApps.suggested.empty" : "computer.miniApps.suggested.unavailable")}</p>
        : <div className="grid grid-cols-2 gap-2 @min-[34rem]/botoverview:grid-cols-3">
          {suggestions.map(({ app, reason }) => <button key={app.id} type="button" title={miniAppDisplayName(app)} onClick={() => onOpenApps(app.id)}
            className="flex min-w-0 items-center gap-2.5 rounded-lg border border-hairline/50 bg-card px-3 py-2 text-left text-[13px] text-ink hover:bg-inset focus-visible:outline-2 focus-visible:outline-accent">
            <MiniAppIcon kind={iconKindForApp(app)} app={app} />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{miniAppDisplayName(app)}</span>
              <span className="mt-0.5 block truncate text-[11px] text-ink-secondary" title={reason.kind === "task" ? `${reason.capability} · ${reason.taskPhrase}` : undefined}>{suggestionReason(reason)}</span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-ink-secondary rtl:-scale-x-100" aria-hidden="true" />
          </button>)}
        </div>}
    </section>
  </div>;
}
