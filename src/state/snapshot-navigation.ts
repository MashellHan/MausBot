import { branchLeafFrom, branchPath } from "../../shared/conversation-branch";
import { botShowsUnread } from "@/lib/bot-unread";
import type { Action, AppState, Bot, Group, Message, Task } from "./store";

export function advancesSelection(action: Action, state: AppState): boolean {
  switch (action.type) {
    case "toggleComputer":
      return action.open ?? !state.computerOpen;
    case "toggleInspector":
      return action.open ?? !state.inspectorOpen;
    case "toggleActivity":
      return action.open ?? !state.activityOpen;
    case "toggleSettings":
      if (action.botId !== undefined && !state.bots.some(bot => bot.id === action.botId && !bot.hidden)) return false;
      return action.open ?? (action.botId !== undefined || !state.settingsOpen);
    case "openDataResult": case "openSignIn":
      return action.botId !== undefined && state.bots.some(bot => bot.id === action.botId);
    case "botAdded":
      return !action.preserveSelection;
    case "select": case "newTask": case "switchTask": case "newGroupTask": case "switchGroupTask":
    case "showChat": case "showRoutines": case "showTeamMap": case "showFiles": case "showWebPanel":
    case "showPublishedApps": case "showTeamFiles": case "showAnnouncements": case "showMiniApps":
    case "showSkills": case "openForkPanel":
      return true;
    default:
      return false;
  }
}

export function switchedBot(previous: Bot, snapshot: Bot): Bot {
  return {
    ...previous, ...snapshot,
    computer: snapshot.computer, sharedComputerId: snapshot.sharedComputerId, sharedComputerName: snapshot.sharedComputerName,
    toolScope: snapshot.toolScope, managedSections: snapshot.managedSections,
    vpsAlias: snapshot.vpsAlias, liveVoice: snapshot.liveVoice, liveOverride: snapshot.liveOverride, newThreadModel: snapshot.newThreadModel,
    defaultBot: snapshot.defaultBot, sidebarHidden: snapshot.sidebarHidden,
    messages: snapshot.messages ?? [], hasMore: snapshot.hasMore,
    awaitingThreadSnapshot: false, switchingTo: undefined,
  };
}

export function replaySwitchEvents(state: AppState, snapshot: Bot, frames: AppState["backgroundThreadEvents"][string], reduce: (state: AppState, action: Action) => AppState): AppState {
  const snapshotPath = new Set(branchPath(snapshot.messages ?? [], snapshot.activeLeafId).map((message) => message.id));
  let replayedBranch = false;
  for (const frame of frames) {
    if (frame.type === "threadActive") replayedBranch = true;
    if (frame.type === "messageAdded" && snapshotPath.delete(frame.message.id) && replayedBranch
      && frame.message.parentId && frame.message.parentId === state.bots.find((bot) => bot.id === snapshot.id)?.activeLeafId) {
      state = reduce(state, { type: "threadActive", threadId: frame.threadId, activeLeafId: frame.message.id });
    } else state = reduce(state, frame);
  }
  return state;
}

export function reconcileSwitchRead(bot: Bot, atStart: Task | undefined, current: Task | undefined, shown: boolean): Bot {
  const changed = atStart && current && (current.unread !== atStart.unread ||
    current.lastReadMessageId !== atStart.lastReadMessageId);
  if (!changed && !shown) return bot;
  const tasks = bot.tasks?.map((task) => {
    if (task.threadId !== bot.threadId) return task;
    if (!changed) return { ...task, unread: false };
    return { ...task, unread: current.unread, lastReadMessageId: current.lastReadMessageId };
  });
  return { ...bot, tasks, unread: botShowsUnread({ tasks }) };
}

export function switchBotBranch(state: AppState, botId: string, threadId: string, messageId: string): AppState {
  const panel = state.forkPanel;
  if (panel?.kind === "bot" && panel.ownerId === botId && panel.threadId === threadId) {
    return { ...state, forkPanel: { ...panel, activeLeafId: branchLeafFrom(panel.messages, messageId) } };
  }
  return { ...state, bots: state.bots.map((bot) => bot.id === botId && bot.threadId === threadId
    ? { ...bot, activeLeafId: branchLeafFrom(bot.messages, messageId) } : bot) };
}

// One branch per transcript array and leaf: every sidebar row, the composer and the chat ask for it on each store
// change, and an unchanged transcript keeps the same array (so memos keyed on it hold).
const branches = new WeakMap<readonly Message[], { leafId: string; path: Message[] }>();

export function visibleMessages(bot: Pick<Bot, "messages" | "activeLeafId">): Message[] {
  const leafId = bot.activeLeafId;
  if (!leafId) return bot.messages;
  const cached = branches.get(bot.messages);
  if (cached?.leafId === leafId) return cached.path;
  const path = branchPath(bot.messages, leafId);
  if (!path.length) return bot.messages;
  branches.set(bot.messages, { leafId, path });
  return path;
}

/** The conversation a snapshot opens on: the one already open when the snapshot still has it, else the one to resume,
 * else the first bot. */
export function hydratedSelectedId(selectedId: string, bots: readonly Pick<Bot, "id" | "hidden">[], groups: readonly Pick<Group, "id">[], resumeId: string | undefined): string {
  const known = (id: string) => bots.some((b) => b.id === id) || groups.some((g) => g.id === id);
  const resumed = resumeId && (bots.some((b) => b.id === resumeId && !b.hidden) || groups.some((g) => g.id === resumeId)) ? resumeId : "";
  return selectedId && known(selectedId) ? selectedId : resumed || (bots[0]?.id ?? "");
}

export function navigatedSince(
  owner: Pick<Bot, "threadId" | "switchingTo"> | undefined,
  since: Readonly<Record<string, number>> | undefined,
  current: Readonly<Record<string, number>>,
): boolean {
  return owner !== undefined && (owner.switchingTo !== undefined
    || (current[owner.threadId] ?? 0) !== (since?.[owner.threadId] ?? 0));
}

function keepNewTasks<T extends { threadId: string }>(previous: T[] | undefined, incoming: T[] | undefined, taskIdsAtStart: ReadonlySet<string> | undefined): T[] | undefined {
  if (!taskIdsAtStart) return incoming;
  const received = new Set(incoming?.map(task => task.threadId));
  const created = previous?.filter(task => !taskIdsAtStart.has(task.threadId) && !received.has(task.threadId)) ?? [];
  return created.length ? [...(incoming ?? []), ...created] : incoming;
}

/**
 * Merges a live reconnect snapshot's tail with older history already paged into `previous` for the same thread.
 * Only preserves the older prefix when the incoming snapshot overlaps the local transcript (so cleared, reset, or
 * incompatible branches still replace cleanly).
 */
export function mergePreservedOlderMessages(
  previous: Pick<Bot, "threadId" | "messages" | "hasMore"> | Pick<Group, "threadId" | "messages" | "hasMore"> | undefined,
  incoming: Pick<Bot, "threadId" | "messages" | "hasMore"> | Pick<Group, "threadId" | "messages" | "hasMore">,
): { messages: Message[]; hasMore?: boolean } {
  const incomingMessages = incoming.messages ?? [];
  if (!incoming.hasMore || !previous || previous.threadId !== incoming.threadId || previous.messages.length === 0 || incomingMessages.length === 0) {
    return { messages: incomingMessages, hasMore: incoming.hasMore };
  }
  const incomingIds = new Set(incomingMessages.map((message) => message.id));
  const overlapIndex = previous.messages.findIndex((message) => incomingIds.has(message.id));
  if (overlapIndex <= 0) {
    return { messages: incomingMessages, hasMore: incoming.hasMore };
  }
  const olderPrefix = previous.messages.slice(0, overlapIndex).filter((message) => !incomingIds.has(message.id));
  if (olderPrefix.length === 0) {
    return { messages: incomingMessages, hasMore: incoming.hasMore };
  }
  return {
    messages: [...olderPrefix, ...incomingMessages],
    hasMore: previous.hasMore ?? incoming.hasMore,
  };
}

export function keepBotNavigation(previous: Bot | undefined, incoming: Bot, preserve: boolean, taskIdsAtStart?: ReadonlySet<string>): Bot {
  if (!previous) return incoming;
  if (!preserve) {
    const merged = mergePreservedOlderMessages(previous, incoming);
    if (merged.messages === incoming.messages && merged.hasMore === incoming.hasMore) return incoming;
    return { ...incoming, messages: merged.messages, hasMore: merged.hasMore };
  }
  return {
    ...incoming,
    threadId: previous.threadId,
    tasks: keepNewTasks(previous.tasks, incoming.tasks, taskIdsAtStart),
    switchingTo: previous.switchingTo,
    awaitingThreadSnapshot: previous.awaitingThreadSnapshot,
    messages: previous.messages,
    hasMore: previous.hasMore,
    activeLeafId: previous.activeLeafId,
    pinnedMessageId: previous.pinnedMessageId,
  };
}

export function keepGroupNavigation(previous: Group | undefined, incoming: Group, preserve: boolean, taskIdsAtStart?: ReadonlySet<string>): Group {
  if (!previous) return incoming;
  if (!preserve) {
    const merged = mergePreservedOlderMessages(previous, incoming);
    if (merged.messages === incoming.messages && merged.hasMore === incoming.hasMore) return incoming;
    return { ...incoming, messages: merged.messages, hasMore: merged.hasMore };
  }
  return {
    ...incoming,
    threadId: previous.threadId,
    tasks: keepNewTasks(previous.tasks, incoming.tasks, taskIdsAtStart),
    messages: previous.messages,
    hasMore: previous.hasMore,
    pinnedCwd: previous.pinnedCwd,
    pinnedMessageId: previous.pinnedMessageId,
    usage: previous.usage,
    memberContext: previous.memberContext,
    busyBotId: previous.busyBotId,
    turnStartedAt: previous.turnStartedAt,
  };
}
