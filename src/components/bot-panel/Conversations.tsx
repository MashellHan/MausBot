import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckCheck, ChevronDown, Loader2, MessageSquare, Plus, Search } from "lucide-react";

import { OpenBesideButton } from "../OpenBesideButton";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";
import type { LocaleKey } from "@/locales";
import { currentTaskBot, openBotThread, useStore, type Bot } from "@/state/store";
import { forgetConversationLines, useRecentMessages, useSidebarRecentMessages } from "./recent-messages";
export { forgetConversationLines, useSidebarRecentMessages };
import { UnfinishedJobs } from "./UnfinishedJobs";
import { lastLine } from "../sidebar-preview";
import { formatUpdatedAt, isArchived, isWorking, mainThreadFirst, orderedThreadList, SidebarThreadRow, stampClock, threadRecency, threadRowActions, threadUpdatedLabel, useRelativeNow } from "../SidebarThreadRow";
import { filterTasks } from "../TaskPicker";
import { useConversationSide } from "../TeamSideSwitch";
import { tasksOfSide } from "@/state/team-side";
import type { SimplePageId } from "./page-registry";
import { labelIconButtonCls, ListHeading, panelCardSurfaceCls, RowIcon, rowCls, ShowMoreRow } from "./rows";
import { localizedTaskTitle } from "@/lib/task-title";
import { useSettingsPlace } from "../settings/settings-place";
import { useMarkBotRead } from "../use-mark-bot-read";
import { ThreadRenameField } from "../ThreadRenameField";
import { canRenameBotThread } from "../thread-rename";
import { useThreadRenameMenu, type ThreadRenameRowProps } from "../ThreadContextMenu";

export const CONVERSATIONS_SHOWN = 3;
const PANEL_ROW_LOOK = "[&_.font-semibold]:font-medium [&_time]:text-[12px] [&_time]:text-ink-tertiary [&_span.bg-accent]:size-2";

let searchNext: string | null = null;
export function searchThreadsNext(botId: string): void {
  searchNext = botId;
}
function takeSearchNext(botId: string): boolean {
  const asked = searchNext === botId;
  searchNext = null;
  return asked;
}

function useStartNewThread(bot: Bot): (() => void) | undefined {
  const { dispatch } = useStore();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const side = useConversationSide(bot);
  if (bot.yourAccess === "view" || side === "team") return undefined;
  const project = bot.projects?.find((folder) => folder.id === bot.tasks?.find((task) => task.threadId === bot.threadId)?.projectId);
  return () => {
    dispatch({ type: "newTask", botId: bot.id, ...(project ? { projectId: project.id } : {}) });
    if (phone) dispatch({ type: "toggleSettings", open: false });
  };
}

export function NewThreadButton({ bot, className, iconSize }: { bot: Bot; className: string; iconSize: number }) {
  const startNew = useStartNewThread(bot);
  if (!startNew) return null;
  const label = t("botPanel.threads.new");
  return (
    <button type="button" data-conversations-new aria-label={label} title={label} aria-keyshortcuts="Meta+T Control+T" onClick={startNew} className={className}>
      <Plus size={iconSize} aria-hidden="true" />
    </button>
  );
}

function useBotThreads(bot: Bot) {
  const { state, dispatch } = useStore();
  const phone = !useMediaQuery(SIDEBAR_INLINE, true);
  const side = useConversationSide(bot);
  const tasks = bot.tasks ?? [{ threadId: bot.threadId, title: t("task.newShort"), createdAt: 0 }];
  const threads = (side ? tasksOfSide({ ...bot, tasks }, side) : tasks)
    .filter((task) => !task.routineRunId)
    .map((task) => {
      const thread = currentTaskBot(bot, task.threadId);
      return {
        ...task, busy: thread.busy, activity: thread.activity, waitingForTeammates: thread.waitingForTeammates,
        turnStartedAt: thread.turnStartedAt ?? undefined, queued: Boolean(state.pendingQueued[task.threadId]?.length),
      };
    });
  const kept = (task: (typeof threads)[number]) => task.threadId === bot.threadId || task.threadId === bot.mainThreadId;
  const conversations = mainThreadFirst(orderedThreadList(threads.filter((task) => kept(task) || (!isArchived(task) && !task.closedBy))), bot.mainThreadId);
  const ended = orderedThreadList(threads.filter((task) => !kept(task) && !isArchived(task) && Boolean(task.closedBy)));
  const archived = orderedThreadList(threads.filter((task) => isArchived(task) && !kept(task)));
  const latest = useRef({ bot, phone });
  latest.current = { bot, phone };
  const closeOnPhone = useCallback(() => {
    if (latest.current.phone) dispatch({ type: "toggleSettings", open: false });
  }, [dispatch]);
  const select = useCallback((task: { threadId: string }) => {
    const current = latest.current.bot;
    if (task.threadId !== current.threadId) openBotThread(dispatch, current, task.threadId, false);
    closeOnPhone();
  }, [dispatch, closeOnPhone]);
  return { conversations, ended, archived, phone, select, instances: state.instances, transcriptGeneration: state.transcriptGeneration, drafting: state.newChat?.botId === bot.id };
}
type PanelThread = ReturnType<typeof useBotThreads>["conversations"][number];

function useThreadRows(bot: Bot, threads: ReturnType<typeof useBotThreads>, listed: readonly PanelThread[]) {
  const { dispatch } = useStore();
  const now = useRelativeNow();
  const settingsPlace = useSettingsPlace();
  const placeName = settingsPlace.kind === "computer" ? "" : settingsPlace.name;
  const actions = useMemo(() => {
    const { onRename, onRegenerateTitle, onDelete, onMove, onPin, onArchive, onOpenBeside } = threadRowActions(bot.id, dispatch);
    return { onRename, onRegenerateTitle, onDelete, onMove, onPin, onArchive, onOpenBeside };
  }, [bot.id, dispatch]);
  const recent = useRecentMessages(bot, listed, threads.transcriptGeneration);
  const preview = (threadId: string) => {
    const messages = recent(threadId);
    return messages ? lastLine(currentTaskBot(bot, threadId), messages, threads.instances, false) : undefined;
  };
  const row = (task: PanelThread, inArchive = false) => (
    <div role="listitem" key={task.threadId} data-conversation={task.threadId}>
      <SidebarThreadRow panel preview={preview(task.threadId)} task={task} ownerId={bot.id} current={task.threadId === bot.threadId}
        main={task.threadId === bot.mainThreadId} place={placeName} inArchive={inArchive} folders={bot.projects} now={stampClock(threadRecency(task), now)} locale={activeLocale()} onSelect={threads.select} {...actions}
        onOpenBeside={task.threadId === bot.switchingTo || (!threads.drafting && task.threadId === bot.threadId) ? undefined : actions.onOpenBeside} />
    </div>
  );
  return { preview, row, recent };
}

function ThreadRows({ label, children }: { label: string; children: ReactNode }) {
  return <div role="list" aria-label={label} className={cn("flex flex-col gap-px", PANEL_ROW_LOOK)}>{children}</div>;
}

function ThreadLine({ task, current, now, renaming, rowProps, onSelect, onStartRename, onFinishRename, onOpenBeside }: {
  task: PanelThread;
  current: boolean;
  now: number;
  renaming: boolean;
  rowProps: ThreadRenameRowProps;
  onSelect: (task: PanelThread, clicks: number) => void;
  onOpenBeside?: () => void;
  onStartRename?: () => void;
  onFinishRename: (title: string | null, refocus?: boolean) => void;
}) {
  const at = threadRecency(task);
  const stamp = stampClock(at, now);
  const when = at > 0 ? (stamp === undefined ? formatUpdatedAt(at) : threadUpdatedLabel(at, stamp)) : "";
  const title = localizedTaskTitle(task.title) || t("task.newShort");
  if (renaming) {
    return (
      <div role="listitem" data-conversation={task.threadId} className={cn(rowCls, "min-h-0 w-full rounded-lg px-2.5 py-1.5", current && "bg-ink/[0.06]")}>
        <RowIcon icon={MessageSquare} />
        <ThreadRenameField title={task.title} className="flex-1" onDone={onFinishRename} />
      </div>
    );
  }
  return (
    <div role="listitem" className="group/thread flex items-center">
    <button {...rowProps} type="button" data-conversation={task.threadId} aria-current={current || undefined}
      onClick={(event) => onSelect(task, "pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch" ? 0 : event.detail)} onDoubleClick={onStartRename}
      className={cn(rowCls, "min-h-0 min-w-0 flex-1 rounded-lg px-2.5 py-2 text-start", current ? "bg-ink/[0.06]" : "hover:bg-ink/[0.03]")}>
      <RowIcon icon={MessageSquare} />
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {task.unread && !current && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unread")} />}
        <span className="truncate text-[14px] font-medium text-ink" title={title}>{title}</span>
      </span>
      {task.activity === "waiting-on-you" ? <span data-thread-status="" className="shrink-0 text-[12px] text-warning">{t("task.waiting")}</span>
        : isWorking(task) ? <span data-thread-status="" data-thread-working="" className="shrink-0 text-[12px] text-success">{t("chat.activity.working")}</span>
        : when && <time dateTime={new Date(at).toISOString()} className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{when}</time>}
    </button>
    {onOpenBeside && <OpenBesideButton title={title} onOpen={onOpenBeside} />}
    </div>
  );
}

export function BotConversations({ bot, onOpen }: { bot: Bot; onOpen: (page: SimplePageId) => void }) {
  const { dispatch } = useStore();
  const { conversations, ended, archived, phone, select, drafting } = useBotThreads(bot);
  const { markAllRead, reading, readError, hasUnread } = useMarkBotRead(bot, dispatch);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelSelection = useCallback(() => {
    clearTimeout(pending.current);
    pending.current = undefined;
  }, []);
  useEffect(() => cancelSelection, [bot.id, phone, cancelSelection]);
  const choose = (task: PanelThread, clicks: number) => {
    cancelSelection();
    if (!phone || !clicks || !canRenameBotThread(bot, task)) return select(task);
    if (clicks === 1) pending.current = setTimeout(() => select(task), 300);
  };
  const top = conversations.slice(0, CONVERSATIONS_SHOWN);
  const open = conversations.find((task) => task.threadId === bot.threadId);
  const shown = open && !top.includes(open) ? [...top.slice(0, CONVERSATIONS_SHOWN - 1), open] : top;
  const now = useRelativeNow();
  const advanced = useAdvancedMode();
  const list = useThreadRenameMenu(shown, {
    keyOf: (task) => task.threadId,
    titleOf: (task) => localizedTaskTitle(task.title) || t("task.newShort"),
    canRename: (task) => canRenameBotThread(bot, task),
  });
  const title = t("botPanel.threads.title");

  return (
    <section data-panel-card="conversations" aria-label={title} onContextMenuCapture={cancelSelection} onKeyDownCapture={cancelSelection}>
      <ListHeading action={<>
        {(hasUnread || reading) && (
          <button
            type="button"
            data-conversations-mark-read
            disabled={reading}
            aria-label={reading ? t("sidebar.bot.markingAllRead") : t("sidebar.bot.markAllRead")}
            title={reading ? t("sidebar.bot.markingAllRead") : t("sidebar.bot.markAllRead")}
            onClick={() => { void markAllRead(); }}
            className={cn(labelIconButtonCls, "disabled:opacity-50")}
          >
            {reading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <CheckCheck size={14} aria-hidden="true" />}
          </button>
        )}
        <button
          type="button"
          data-conversations-search
          aria-label={t("botPanel.threads.search")}
          title={t("botPanel.threads.search")}
          onClick={() => { searchThreadsNext(bot.id); onOpen("threads"); }}
          className={labelIconButtonCls}
        >
          <Search size={14} aria-hidden="true" />
        </button>
        <NewThreadButton bot={bot} className={labelIconButtonCls} iconSize={14} />
      </>}>{title}</ListHeading>
      {readError && <p role="alert" className="mb-1.5 px-1 text-[12px] text-danger">{readError}</p>}
      <div data-panel-card-surface="" className={cn("py-1", panelCardSurfaceCls(advanced))}>
        <div role="list" aria-label={title} className="px-1">
          {shown.map((task) => (
            <ThreadLine key={task.threadId} task={task} current={task.threadId === bot.threadId} now={now}
              onOpenBeside={!phone && (drafting || (task.threadId !== bot.threadId && task.threadId !== bot.switchingTo)) ? () => { cancelSelection(); threadRowActions(bot.id, dispatch).onOpenBeside(task); } : undefined}
              renaming={list.renamingKey === task.threadId} rowProps={list.rowProps(task)} onSelect={choose}
              onStartRename={canRenameBotThread(bot, task) ? () => { cancelSelection(); list.startRename(task); } : undefined}
              onFinishRename={(next, refocus) => list.finishRename(task, next, refocus, (value) => dispatch({ type: "renameTask", botId: bot.id, threadId: task.threadId, title: value }))} />
          ))}
        </div>
        {conversations.length + ended.length + archived.length > 0 && <ShowMoreRow data-panel-page="threads" onClick={() => onOpen("threads")} />}
      </div>
      {list.menu}
    </section>
  );
}

type GroupId = "working" | "settled" | "ended" | "archived";
const GROUP_LABEL: Record<GroupId, LocaleKey> = {
  working: "botPanel.threads.working",
  settled: "botPanel.threads.settled",
  ended: "botPanel.threads.ended",
  archived: "botPanel.threads.archived",
};

function ThreadGroup({ id, count, open, onToggle, children }: { id: GroupId; count: number; open: boolean; onToggle: () => void; children: ReactNode }) {
  const body = useId();
  const advanced = useAdvancedMode();
  const label = t(GROUP_LABEL[id]);
  return (
    <section data-thread-group={id} className={panelCardSurfaceCls(advanced)}>
      <button
        type="button"
        data-thread-group-toggle={id}
        aria-expanded={open}
        aria-controls={body}
        onClick={onToggle}
        className="flex h-9 w-full items-center gap-2 px-3.5 text-start text-[13px] font-medium text-ink transition-colors hover:bg-ink/[0.03] motion-reduce:transition-none"
      >
        <ChevronDown size={12} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-[rotate] duration-[120ms] ease-out motion-reduce:transition-none", !open && "-rotate-90 rtl:rotate-90")} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="shrink-0 font-normal tabular-nums text-ink-tertiary">{count}</span>
      </button>
      <div id={body} hidden={!open} className="px-1 pb-1">
        {open && <ThreadRows label={label}>{children}</ThreadRows>}
      </div>
    </section>
  );
}

export function ThreadsPage({ bot }: { bot: Bot }) {
  const { dispatch } = useStore();
  const threads = useBotThreads(bot);
  const { conversations, ended, archived } = threads;
  const { markAllRead, reading, readError, hasUnread } = useMarkBotRead(bot, dispatch);
  const [query, setQuery] = useState("");
  const [searchFirst] = useState(() => takeSearchNext(bot.id));
  const [folded, setFolded] = useState<ReadonlySet<GroupId>>(() => new Set(["ended", "archived"]));
  const needle = query.trim();
  const { preview, row, recent } = useThreadRows(bot, threads, [...conversations, ...ended, ...(needle || !folded.has("archived") ? archived : [])]);
  const searched = [...conversations, ...ended, ...archived];
  const byTitle = filterTasks(searched, needle);
  const matches = new Set(needle
    ? [...byTitle, ...searched.filter((task) => !byTitle.includes(task) && preview(task.threadId)?.toLowerCase().includes(needle.toLowerCase()))]
    : searched);
  const groups: [GroupId, PanelThread[]][] = [
    ["working", conversations.filter(isWorking)],
    ["settled", conversations.filter((task) => !isWorking(task))],
    ["ended", ended],
    ["archived", archived],
  ];
  const shown = groups.map(([id, tasks]) => [id, tasks.filter((task) => matches.has(task))] as const).filter(([, tasks]) => tasks.length > 0);
  const toggle = (id: GroupId) => setFolded((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <div data-panel-threads="" className="flex flex-col gap-3">
      <label className="flex h-9 items-center gap-2 rounded-lg border border-hairline/60 bg-inset px-3 focus-within:border-focus">
        <Search size={14} aria-hidden="true" className="shrink-0 text-ink-tertiary" />
        <input
          autoFocus={searchFirst}
          type="search"
          data-conversations-query
          dir="auto"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !query) return;
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
          }}
          placeholder={t("botPanel.threads.searchPlaceholder", { name: bot.name })}
          aria-label={t("botPanel.threads.searchPlaceholder", { name: bot.name })}
          className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-tertiary [&::-webkit-search-cancel-button]:hidden"
        />
      </label>
      {(hasUnread || reading || readError) && (
        <div className="flex flex-col gap-1">
          {(hasUnread || reading) && (
            <button
              type="button"
              data-conversations-mark-read
              disabled={reading}
              onClick={() => { void markAllRead(); }}
              className="inline-flex items-center justify-center gap-1.5 self-start rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-accent transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
            >
              {reading ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <CheckCheck size={13} aria-hidden="true" />}
              <span>{reading ? t("sidebar.bot.markingAllRead") : t("sidebar.bot.markAllRead")}</span>
            </button>
          )}
          {readError && <p role="alert" className="px-1 text-[12px] text-danger">{readError}</p>}
        </div>
      )}
      <UnfinishedJobs bot={bot} tasks={conversations.filter((task) => matches.has(task))} recent={(id) => recent(id, true)} select={threads.select} />
      {shown.map(([id, tasks]) => (
        <ThreadGroup key={id} id={id} count={tasks.length} open={Boolean(needle) || !folded.has(id)} onToggle={() => toggle(id)}>
          {tasks.map((task) => row(task, id === "archived"))}
        </ThreadGroup>
      ))}
      {needle && shown.length === 0 && (
        <p className="px-3 py-3 text-[13px] text-ink-secondary">{t("task.noMatch", { query: needle })}</p>
      )}
    </div>
  );
}
