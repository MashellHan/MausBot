import { groupDisplayName } from "@/lib/group-name";
import { BellDot, CircleAlert, Clock3, Loader2, Pin, PinOff, Users, type LucideIcon } from "lucide-react";
import type { Dispatch } from "react";
import type { Action, AppState, Bot, Group, Task } from "@/state/store";
import { BotAvatar, type BotAvatarProps } from "./Avatar";
import { botHasBlockingWait, isBlockingWait } from "@/lib/blocking-wait";
import { cn } from "@/lib/cn";
import { roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { t } from "@/lib/i18n";
import { isArchived, isWorking, orderedSidebarThreads, orderedThreadList, threadRecency, threadUpdatedLabel } from "./SidebarThreadRow";
import { MainThreadMark } from "./SidebarRowMarkers";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { localizedTaskTitle } from "@/lib/task-title";
import { endedOnFailure } from "@/lib/mascot";
import { handoffStatusText } from "./HandoffStatusChip";
import { ThreadRenameField } from "./ThreadRenameField";
import { attentionThreadKey, canRenameBotThread, useAttentionThreadRename } from "./thread-rename";
import { useThreadRenameMenu } from "./ThreadContextMenu";

export function sidebarBotActivityTasks(bot: Bot, queued: Record<string, unknown[]> | undefined, archivedApprovals = false): Array<Task & { queued: boolean }> {
  const tasks = bot.tasks ?? [{
    threadId: bot.threadId, title: t("task.newShort"), createdAt: 0,
    busy: bot.busy, activity: bot.activity, unread: bot.unread,
    waitingForTeammates: bot.waitingForTeammates,
  }];
  return tasks.map((task) => ({ ...task, queued: Boolean(queued?.[task.threadId]?.length) }))
    .filter((task) => !task.routineRunId)
    .filter((task) => isWorking(task) || (isArchived(task)
      ? archivedApprovals && isBlockingWait(task)
      : isBlockingWait(task) || task.waitingForTeammates === true || task.queued || task.unread));
}

/** Other threads of the same bot that need attention (waiting, unread, running, waiting on teammates, queued),
 * ordered by urgency so the header dot and Bot overview card always share one authoritative list. */
export function botElsewhereActivityTasks(bot: Bot, queued: Record<string, unknown[]> | undefined): Array<Task & { queued: boolean }> {
  const rank = (task: Task & { queued: boolean }) => (
    isBlockingWait(task) ? 0
      : task.unread ? 1
      : isWorking(task) ? 2
      : task.waitingForTeammates === true ? 3
      : task.queued ? 4
      : 5
  );
  return sidebarBotActivityTasks(bot, queued)
    .filter((task) => task.threadId !== bot.threadId)
    .sort((a, b) => rank(a) - rank(b) || threadRecency(b) - threadRecency(a));
}

/** A routine run's thread stays out of the thread tree, but gets an activity row while it runs, so the person can open it and watch. */
export function runningRoutineRun(task: Task): boolean {
  return Boolean(task.routineRunId) && !isArchived(task) && (task.busy === true || task.activity === "working" || task.activity === "parked.computer");
}

export function runningRoutineRuns(bot: Bot): Array<Task & { queued: boolean }> {
  return orderedThreadList((bot.tasks ?? []).filter(runningRoutineRun).map((task) => ({ ...task, busy: true, queued: false })));
}

/** `visible` is the bot's shown conversation: when it ended on an error (a turn that failed, or an engine that could not
 * start, both end on the failed-turn row), the bot is `failed` (red), kept apart from `waiting` (orange, it needs your answer). */
export function sidebarBotStatus(bot: Bot, queued: Record<string, unknown[]>, visible?: Bot["messages"]) {
  const tasks = sidebarBotActivityTasks(bot, queued);
  const routineWorking = (bot.tasks ?? []).some(runningRoutineRun);
  const waiting = botHasBlockingWait(bot) || tasks.some(isBlockingWait);
  const working = !waiting && (Boolean(bot.busy) || tasks.some((task) => task.busy || task.activity === "working") || routineWorking);
  const failed = !waiting && !working && endedOnFailure(visible);
  const teammateWait = !waiting && !working && !failed && (Boolean(bot.waitingForTeammates) || tasks.some((task) => Boolean(task.waitingForTeammates)));
  return { waiting, working, failed, teammateWait, queued: tasks.some((task) => task.queued) };
}

export function threadsWhenTreeHidden(bot: Bot, queued: Record<string, unknown[]>) {
  const attention = sidebarBotActivityTasks(bot, queued);
  const seen = new Set(attention.map((task) => task.threadId));
  const pinned = (bot.tasks ?? [])
    .filter((task) => task.pinned === true && !task.routineRunId && !seen.has(task.threadId))
    .map((task) => ({ ...task, queued: Boolean(queued[task.threadId]?.length) }));
  return orderedThreadList([...attention, ...pinned]);
}

/** Simple mode has no thread list, so a thread gets a row under its bot only while it waits on the person:
 * it asks them something, or has a reply they have not read. A teammate's thread that ended on a card for them
 * reaches the app only as unread, so unread is the signal. */
export function threadsWaitingOnPerson(bot: Bot, queued: Record<string, unknown[]>) {
  return orderedThreadList(sidebarBotActivityTasks(bot, queued).filter((task) => isBlockingWait(task) || task.unread));
}

/** A room thread is working while a member answers in it, and waits on the person while that member does. */
export function roomThreadActivity(group: Group, task: Pick<Task, "threadId" | "activity">, bots: readonly Bot[]): Pick<Task, "busy" | "activity"> {
  const busy = roomThreadWorking(group, task.threadId);
  const speakerId = roomThreadSpeakerId(group, task.threadId);
  const waiting = Boolean(speakerId) && botHasBlockingWait(bots.find((bot) => bot.id === speakerId));
  return { busy, activity: waiting || (busy && task.activity === "waiting-on-you") ? "waiting-on-you" : undefined };
}

/** Must derive each thread's state exactly as GroupThreadList's sidebar rows do. */
export function sidebarGroupActivityTasks(group: Group, bots: Bot[], queued: Record<string, unknown[]>): Array<Task & { queued: boolean }> {
  if (group.dm) return [];
  const tasks = (group.tasks ?? [{ threadId: group.threadId, title: groupDisplayName(group), createdAt: group.createdAt }]).map((task) => ({
    ...task, ...roomThreadActivity(group, task, bots), unread: task.unread ?? (task.threadId === group.threadId && Boolean(group.unread)),
  }));
  return tasks.map((task) => ({ ...task, queued: Boolean(queued[task.threadId]?.length) }))
    .filter((task) => isBlockingWait(task) || task.busy || task.queued || task.unread);
}

export type AttentionThread =
  | { kind: "bot"; botId: string; botName: string; task: Task & { queued: boolean } }
  | { kind: "group"; groupId: string; groupName: string; groupThreadId: string; task: Task & { queued: boolean } };

/** The conversation the chat window has open, matched against the rows these lists render. */
export type OpenThread =
  | { kind: "bot"; botId: string; threadId: string }
  | { kind: "group"; groupId: string; threadId: string };

export function isOpenThread(entry: AttentionThread, open: OpenThread | undefined): boolean {
  if (!open || entry.task.threadId !== open.threadId) return false;
  if (entry.kind === "bot") return open.kind === "bot" && entry.botId === open.botId;
  return open.kind === "group" && entry.groupId === open.groupId;
}

export function attentionOwnerName(entry: AttentionThread): string {
  return entry.kind === "bot" ? entry.botName : entry.groupName;
}

export function attentionJumpAction(entry: AttentionThread):
  | { type: "switchTask"; botId: string; threadId: string; focusWait?: true }
  | { type: "switchGroupTask"; groupId: string; threadId: string }
  | { type: "select"; id: string } {
  if (entry.kind === "bot") return { type: "switchTask", botId: entry.botId, threadId: entry.task.threadId, ...(isBlockingWait(entry.task) ? { focusWait: true as const } : {}) };
  return entry.task.threadId === entry.groupThreadId
    ? { type: "select", id: entry.groupId }
    : { type: "switchGroupTask", groupId: entry.groupId, threadId: entry.task.threadId };
}

/** Opens an activity row's thread, selecting a room when a non-current side thread arrives. */
export function attentionJump(dispatch: Dispatch<Action>, entry: AttentionThread, _state?: Pick<AppState, "config" | "groups">): void {
  const action = attentionJumpAction(entry);
  dispatch(action.type === "switchGroupTask" ? { ...action, selectOnSuccess: true } : action);
}
export function attentionUnpinAction(entry: AttentionThread):
  | { type: "updateTask"; botId: string; threadId: string; patch: { pinned: boolean } }
  | { type: "pinGroupTask"; groupId: string; threadId: string; pinned: boolean } {
  if (entry.kind === "bot") return { type: "updateTask", botId: entry.botId, threadId: entry.task.threadId, patch: { pinned: false } };
  return { type: "pinGroupTask", groupId: entry.groupId, threadId: entry.task.threadId, pinned: false };
}

/** aria-label replaces the button's contents, so the count must be in the name or a screen reader never hears it. */
export function attentionTriggerLabel(count: number): string {
  return count > 0 ? t("attention.titleCount", { count }) : t("attention.title");
}

export function attentionHasRunningWork(entries: readonly AttentionThread[]): boolean {
  return entries.some((entry) => entry.task.activity === "working" || (entry.task.busy === true && entry.task.activity !== "waiting-on-you") || entry.task.queued === true);
}

export function attentionRowStatus(task: AttentionThread["task"]): { active: boolean; Icon: LucideIcon; colorClass: string; label: string } {
  const waiting = isBlockingWait(task);
  const teammateWait = !waiting && task.waitingForTeammates === true;
  const working = !waiting && !teammateWait && (task.busy || task.activity === "working");
  const active = waiting || teammateWait || working || task.queued || task.unread === true;
  const handoff = task.handoff && (waiting ? task.handoff.state === "waiting" : true) ? handoffStatusText(task.handoff) : undefined;
  const label = handoff ?? (waiting ? t("task.waiting") : working ? t("chat.activity.working") : teammateWait ? t("task.waitingOnTeammate") : task.queued ? t("task.queued") : t("task.unread"));
  const Icon = waiting ? CircleAlert : working ? Loader2 : teammateWait || task.queued ? Clock3 : BellDot;
  const colorClass = cn(working && "animate-spin text-success", (waiting || teammateWait) && "text-warning");
  return { active, Icon, colorClass, label };
}

type FlatAttentionEntry = Task & {
  queued: boolean; botId?: string; botName?: string; groupId?: string; groupName?: string; groupThreadId?: string;
};

export function crossBotAttentionThreads(
  bots: Bot[], queued: Record<string, unknown[]>, exceptBotId?: string, groups: Group[] = [],
): AttentionThread[] {
  const flat: FlatAttentionEntry[] = [
    ...bots
      .filter((bot) => bot.id !== exceptBotId && !bot.hidden)
      .flatMap((bot): FlatAttentionEntry[] => sidebarBotActivityTasks(bot, queued, true)
        .map((task) => ({ ...task, botId: bot.id, botName: bot.name }))),
    ...groups
      .flatMap((group): FlatAttentionEntry[] => sidebarGroupActivityTasks(group, bots, queued)
        .map((task) => ({ ...task, groupId: group.id, groupName: groupDisplayName(group), groupThreadId: group.threadId }))),
  ];
  return orderedSidebarThreads(flat, "").map(({ botId, botName, groupId, groupName, groupThreadId, ...task }): AttentionThread =>
    groupId !== undefined
      ? { kind: "group", groupId, groupName: groupName!, groupThreadId: groupThreadId!, task }
      : { kind: "bot", botId: botId!, botName: botName!, task });
}

export function crossBotPinnedThreads(bots: Bot[], groups: Group[], queued: Record<string, unknown[]>): AttentionThread[] {
  const flat: FlatAttentionEntry[] = [
    ...bots
      .filter((bot) => !bot.hidden)
      .flatMap((bot): FlatAttentionEntry[] => (bot.tasks ?? [])
        .filter((task) => task.pinned === true && !task.routineRunId)
        .map((task) => ({ ...task, queued: Boolean(queued[task.threadId]?.length), botId: bot.id, botName: bot.name }))),
    ...groups
      .flatMap((group): FlatAttentionEntry[] => {
        const activity = new Map(sidebarGroupActivityTasks(group, bots, queued).map((task) => [task.threadId, task]));
        return (group.tasks ?? [])
          .filter((task) => task.pinned === true)
          .map((task) => ({ ...task, ...activity.get(task.threadId), queued: Boolean(queued[task.threadId]?.length), groupId: group.id, groupName: groupDisplayName(group), groupThreadId: group.threadId }));
      }),
  ];
  return orderedThreadList(flat).map(({ botId, botName, groupId, groupName, groupThreadId, ...task }): AttentionThread =>
    groupId !== undefined
      ? { kind: "group", groupId, groupName: groupName!, groupThreadId: groupThreadId!, task }
      : { kind: "bot", botId: botId!, botName: botName!, task });
}

/** What a bot's picture is drawn from, and nothing else, so a list of faces re-renders when a picture changes, not on
 * every message. */
export type BotFace = BotAvatarProps["bot"] & { id: string };

export function botFaces(bots: readonly Bot[]): BotFace[] {
  return bots.map(({ id, name, color, avatarUrl, avatarCrop, avatarZoom, avatarFocusX, avatarFocusY, mascotBody, mascotFaceColor, mascotBodyColor, mascotMaterial }) =>
    ({ id, name, color, avatarUrl, avatarCrop, avatarZoom, avatarFocusX, avatarFocusY, mascotBody, mascotFaceColor, mascotBodyColor, mascotMaterial }));
}

/** Whose conversation a row is, at a glance: the bot's own picture, or the room mark for a room, with the row's status
 * icon on its corner. */
export function AttentionFace({ entry, faces, Icon, iconClass }: { entry: AttentionThread; faces: readonly BotFace[]; Icon: LucideIcon; iconClass?: string }) {
  const bot = entry.kind === "bot" ? faces.find((face) => face.id === entry.botId) : undefined;
  return (
    <span data-attention-face={entry.kind} className="relative flex size-5 shrink-0">
      {entry.kind === "bot"
        ? <BotAvatar bot={bot ?? { name: entry.botName, color: "blue" }} state="happy" size={20} motion="none" motionKey={0} animated={false} />
        : <span className="flex size-5 items-center justify-center rounded-full bg-raised"><Users size={12} aria-hidden="true" className="text-ink-secondary" /></span>}
      <span className="absolute -bottom-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-panel">
        <Icon size={10} aria-hidden="true" className={cn("shrink-0", iconClass)} />
      </span>
    </span>
  );
}

export function AttentionThreadRows({ entries, onJump, inset = false }: { entries: AttentionThread[]; onJump: (entry: AttentionThread) => void; inset?: boolean }) {
  const rename = useAttentionThreadRename();
  const list = useThreadRenameMenu(entries, {
    keyOf: attentionThreadKey,
    titleOf: (entry) => localizedTaskTitle(entry.task.title),
    canRename: (entry) => Boolean(rename?.canRename(entry)),
  });
  return <>
    {entries.map((entry) => {
      const key = attentionThreadKey(entry);
      const { Icon, colorClass, label: status } = attentionRowStatus(entry.task);
      const name = attentionOwnerName(entry);
      const label = t("attention.item", { title: entry.task.title, name, status });
      if (list.renamingKey === key && rename) {
        return <div key={key} className={cn("flex w-full items-center gap-2.5 text-left text-[13px] text-ink", inset ? "rounded-md px-2 py-1.5" : "px-3.5 py-2")}>
          <Icon size={inset ? 16 : 15} aria-hidden="true" className={cn("shrink-0", colorClass)} />
          <ThreadRenameField title={entry.task.title} className="flex-1"
            onDone={(next, refocus) => list.finishRename(entry, next, refocus, (title) => rename.onRename(entry, title))} />
        </div>;
      }
      return <button key={key} {...list.rowProps(entry)} type="button" aria-label={label} title={label}
        onClick={() => onJump(entry)}
        className={cn("flex w-full items-center gap-2.5 text-left text-[13px] text-ink hover:bg-menu-hover", inset ? "rounded-md px-2 py-1.5" : "px-3.5 py-2")}>
        <Icon size={inset ? 16 : 15} aria-hidden="true" className={cn("shrink-0", colorClass)} />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{entry.task.title}</span>
          <span className="block truncate text-[11px] text-ink-secondary">{name} · {status}</span>
        </span>
      </button>;
    })}
    {list.menu}
  </>;
}

export function PinnedThreadRows({ entries, now, onJump, onUnpin }: { entries: AttentionThread[]; now: number; onJump: (entry: AttentionThread) => void; onUnpin: (entry: AttentionThread) => void }) {
  return <>
    {entries.map((entry) => {
      const name = attentionOwnerName(entry);
      const status = attentionRowStatus(entry.task);
      const updated = threadUpdatedLabel(threadRecency(entry.task), now);
      const byline = status.active ? `${name} · ${status.label}` : updated ? `${name} · ${updated}` : name;
      const label = t("sidebar.pinnedThreads.item", { title: entry.task.title, name: byline });
      const unpinLabel = t("sidebar.bot.unpin");
      const key = `${entry.kind}-${entry.kind === "bot" ? entry.botId : entry.groupId}-${entry.task.threadId}`;
      const Icon = status.active ? status.Icon : Pin;
      return <div key={key} className="group/pinned flex w-full items-center">
        <button type="button" aria-label={label} title={label}
          onClick={() => onJump(entry)}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-3.5 py-2 text-left text-[13px] text-ink hover:bg-menu-hover">
          <Icon size={15} aria-hidden="true" className={cn("shrink-0", status.active ? status.colorClass : "text-ink-secondary")} />
          <span className="min-w-0 flex-1">
            <span className="block truncate">{entry.task.title}</span>
            <span className="block truncate text-[11px] text-ink-secondary">{byline}</span>
          </span>
        </button>
        <button type="button" aria-label={unpinLabel} title={unpinLabel} onClick={() => onUnpin(entry)}
          className="mr-2 flex size-6 shrink-0 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink focus-visible:opacity-100 group-hover/pinned:opacity-100 max-md:opacity-70 touch:opacity-70">
          <PinOff size={13} aria-hidden="true" />
        </button>
      </div>;
    })}
  </>;
}

/** runsOnly: the open thread tree already lists the rest, so only a running routine's row is added. */
export function SidebarBotActivity({ bot, rowThreadId, density, pendingQueued, dispatch, waitingOnly = false, runsOnly = false }: { bot: Bot; rowThreadId: string; density: SidebarDensity; pendingQueued: AppState["pendingQueued"]; dispatch: Dispatch<Action>; waitingOnly?: boolean; runsOnly?: boolean }) {
  const others = runsOnly ? [] : (waitingOnly ? threadsWaitingOnPerson : threadsWhenTreeHidden)(bot, pendingQueued);
  const tasks = [...others, ...runningRoutineRuns(bot)].filter((task) => task.threadId !== rowThreadId);
  const iconOnly = density === "icons";
  const list = useThreadRenameMenu(tasks, {
    keyOf: (task) => task.threadId,
    titleOf: (task) => localizedTaskTitle(task.title),
    canRename: (task) => !iconOnly && canRenameBotThread(bot, task),
  });
  if (!tasks.length) return null;
  return <div data-sidebar-bot-activity={bot.id} className={cn("mb-1 space-y-0.5", !iconOnly && "ml-6")}>
    {tasks.map((task) => {
      const waiting = isBlockingWait(task);
      const teammateWait = !waiting && task.waitingForTeammates === true;
      const working = !waiting && !teammateWait && (task.busy || task.activity === "working");
      // A collapsed bot keeps its pinned threads listed here; one with nothing going on is shown as pinned, not unread.
      const pinnedOnly = !waiting && !working && !teammateWait && !task.queued && !task.unread && task.pinned === true;
      const status = waiting ? t("sidebar.preview.waiting") : working ? t("chat.activity.working") : teammateWait ? t("sidebar.preview.waitingOnTeammate") : task.queued ? t("task.queued") : pinnedOnly ? t("task.pinned") : t("task.unread");
      const title = localizedTaskTitle(task.title);
      const label = `${bot.name}: ${title} · ${status}${task.unread && (waiting || working || teammateWait || task.queued) ? ` · ${t("task.unread")}` : ""}`;
      const Icon = waiting ? CircleAlert : working ? Loader2 : teammateWait || task.queued ? Clock3 : pinnedOnly ? Pin : BellDot;
      if (list.renamingKey === task.threadId) {
        return <div key={task.threadId} data-sidebar-activity-row={task.threadId}
          className="flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11px]">
          <Icon size={12} aria-hidden="true" className={cn("shrink-0", working && "animate-spin text-success", teammateWait && "text-warning", task.unread && !waiting && !working && !teammateWait && "text-accent")} />
          <ThreadRenameField title={task.title} className="flex-1"
            onDone={(next, refocus) => list.finishRename(task, next, refocus, (title) => dispatch({ type: "renameTask", botId: bot.id, threadId: task.threadId, title }))} />
        </div>;
      }
      return <button key={task.threadId} {...list.rowProps(task)} type="button" data-sidebar-activity-row={task.threadId} aria-label={label} title={label}
        onClick={() => dispatch({ type: "switchTask", botId: bot.id, threadId: task.threadId, ...(waiting ? { focusWait: true } : {}) })}
        className={cn("flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11px] outline-none hover:bg-raised/50 focus-visible:ring-1 focus-visible:ring-accent/60", iconOnly && "justify-center", waiting ? "text-warning" : "text-ink-secondary")}>
        <Icon size={12} aria-hidden="true" className={cn("shrink-0", working && "animate-spin text-success", teammateWait && "text-warning", task.unread && !waiting && !working && !teammateWait && "text-accent")} />
        {!iconOnly && <><span className="min-w-0 flex-1 truncate">{title}</span>{task.threadId === bot.mainThreadId && <MainThreadMark threadTitle={title} />}{!pinnedOnly && <span className="shrink-0 text-[10px]">{waiting ? t("task.waiting") : status}</span>}
          {task.unread && (waiting || working || teammateWait || task.queued) && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />}</>}
      </button>;
    })}
    {list.menu}
  </div>;
}
