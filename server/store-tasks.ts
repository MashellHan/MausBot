import { isDeepStrictEqual } from "node:util";

import { approvalModeFor, botLevelOnItsEngine, threadApproval, type ApprovalMode } from "../shared/approval-mode.ts";
import { lastChangeRequestUrl } from "../shared/thread-link.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import { nextOpenThread } from "../shared/wire.ts";
import { rewriteGrantLists, type GrantRewrite } from "./always-allow.ts";
import type { ModelSelection } from "./contracts.ts";
import type { HandedState } from "./delta-context.ts";
import * as mdb from "./message-db.ts";
import { deferrablePatch, keptRevocation, saveRegistryFor, touchesPermissions } from "./registry-save.ts";
import { persistedPin, type RegistryDurability } from "./registry-store.ts";
import { mirrorActiveTaskOnBot, taskCountsAsBotUnread } from "./store-bootstrap.ts";
import { createBotFork } from "./store-forks.ts";
import type { Destination } from "./surface.ts";
import { buildTask, threadTitleFrom, UNTITLED_THREAD, type NewThreadLevel } from "./task-record.ts";
import { titleFromMessage, UNTITLED_TASK } from "./thread-title.ts";
import type {
  BotProjectRecord,
  BotRecord,
  GroupRecord,
  GroupTaskRecord,
  Message,
  StoreChange,
  TaskClosedBy,
  TaskOpenedBy,
  TaskPatch,
  TaskRecord,
  TaskUsage,
} from "./store.ts";

const ASK_NOW = { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] as string[] };

export const TASK_PATCH_FIELDS = [
  "title", "titleMode", "projectId", "modelSelection", "approvalMode", "autoApprove", "alwaysAllow",
  "unread", "lastReadMessageId", "rewound", "archivedAt", "pinned", "pinnedMessageId", "resumeCursors", "lastInstanceId", "cwd",
  "routineRunId", "surface", "surfaceSource", "snoozedUntil", "link", "linkAuto", "appliedCompactionId", "contextFloor", "lastContextModel", "usage", "setupRequest", "botApi", "botApiAsOwner", "outside",
] as const satisfies readonly (keyof TaskRecord)[];

export interface TaskStoreHost {
  readonly getBots: () => BotRecord[];
  readonly own: (id: string) => BotRecord | null;
  readonly botByThread: (threadId: string) => BotRecord | null;
  readonly group: (id: string) => GroupRecord | undefined;
  readonly activeTask: (botId: string) => TaskRecord | undefined;
  readonly taskByThread: (botId: string, threadId: string) => TaskRecord | undefined;
  readonly activeGroupTask: (groupId: string) => GroupTaskRecord | undefined;
  readonly groupTaskByThread: (groupId: string, threadId: string) => GroupTaskRecord | undefined;
  readonly project: (botId: string, projectId: string) => BotProjectRecord | undefined;
  readonly projectBotForTask: (botId: string, threadId: string) => BotRecord | null;
  readonly switchNeedsAsk: (botId: string, threadId: string, from: ModelSelection, to: ModelSelection) => boolean;
  readonly withDefaultModel: (bot: BotRecord, next: ModelSelection) => TaskRecord[] | undefined;
  readonly driverKindOf: (instanceId: string) => string | undefined;
  readonly taskTitleChanges: WeakMap<TaskRecord, symbol>;
  readonly commitBotChange: (
    bot: BotRecord,
    action: string,
    change: () => void,
    onRollback?: () => void,
    bookkeeping?: boolean | "later",
    touchedTask?: TaskRecord,
  ) => void;
  readonly commitGroupChange: (group: GroupRecord, action: string, change: () => void) => void;
  readonly saveBots: (bots?: BotRecord[], registerSections?: boolean) => void;
  readonly saveBotThread: (botId: string, threadId: string | undefined, durability: RegistryDurability) => void;
  readonly activePath: (threadId: string) => Message[];
  readonly threadsGoing: (threadIds: readonly string[]) => void;
  readonly deleteThreadRecord: (threadId: string, dbAlreadyDeleted?: boolean) => void;
  readonly refreshBotActivity: (bot: BotRecord) => void;
  readonly emit: (change: StoreChange) => void;
  readonly deleteThreads?: (threadIds: string[], onCommit: () => void) => void;
}

export function setStoreResumeCursor(
  host: TaskStoreHost,
  botId: string,
  instanceId: string,
  cursor: unknown,
  threadId?: string,
): void {
  const bot = host.own(botId);
  if (!bot) return;
  const task = threadId ? host.taskByThread(botId, threadId) : host.activeTask(botId);
  const mirrored = !threadId || bot.threadId === threadId;
  if (
    isDeepStrictEqual(task?.resumeCursors[instanceId], cursor) &&
    (!mirrored || isDeepStrictEqual(bot.resumeCursors[instanceId], cursor))
  ) {
    return;
  }
  if (task) task.resumeCursors[instanceId] = cursor;
  if (mirrored) bot.resumeCursors[instanceId] = cursor;
  saveRegistryFor("bots.json", "the conversation's engine session", () => host.saveBotThread(botId, task?.threadId, "pass"));
  host.emit({ type: "bot", botId, ...(task ? { threadId: task.threadId } : {}) });
}

export function markStoreTaskDispatched(host: TaskStoreHost, botId: string, threadId: string, instanceId: string): void {
  const task = host.taskByThread(botId, threadId);
  if (!task || task.lastInstanceId === instanceId) return;
  task.lastInstanceId = instanceId;
  saveRegistryFor("bots.json", "which engine has this conversation", () => host.saveBotThread(botId, threadId, "pass"));
}

export function setStoreHandedMessages(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  instanceId: string,
  state: HandedState,
): void {
  const task = host.taskByThread(botId, threadId);
  if (!task || JSON.stringify(task.handedMessages?.[instanceId]) === JSON.stringify(state)) return;
  const live = Object.entries(task.handedMessages ?? {})
    .filter(([id, record]) => id !== instanceId && record.session !== undefined && record.session === task.resumeCursors[id]);
  task.handedMessages = { ...Object.fromEntries(live), [instanceId]: state };
  saveRegistryFor("bots.json", "what this conversation handed its engine", () => host.saveBotThread(botId, threadId, "pass"));
}

export function addStoreTaskUsage(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  turn: { input?: number; output?: number; cachedInput?: number; costUsd: number | null; context?: { tokens?: number; window?: number } },
): TaskUsage | null {
  const task = host.taskByThread(botId, threadId);
  if (!task) return null;
  const prev: TaskUsage = { input: 0, output: 0, costUsd: null, turns: 0, ...task.usage };
  const cost = typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) ? turn.costUsd : null;
  const prevCost = typeof prev.costUsd === "number" ? prev.costUsd : null;
  // Providers occasionally report NaN or a negative on a partial turn.
  const clean = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
  const cachedKnown = typeof prev.cachedInput === "number" || typeof turn.cachedInput === "number";
  const prevInput = clean(prev.input);
  const turnInput = clean(turn.input);
  const nextCachedInput = Math.min(clean(prev.cachedInput), prevInput) + Math.min(clean(turn.cachedInput), turnInput);
  const contextTokens = clean(turn.context?.tokens);
  const contextWindow = clean(turn.context?.window);
  task.usage = {
    input: prevInput + turnInput,
    output: prev.output + clean(turn.output),
    ...(cachedKnown ? { cachedInput: nextCachedInput } : {}),
    costUsd: cost === null ? prevCost : (prevCost ?? 0) + cost,
    turns: prev.turns + 1,
    lastTurn: {
      input: turnInput,
      output: clean(turn.output),
      ...(typeof turn.cachedInput === "number" ? { cachedInput: Math.min(clean(turn.cachedInput), turnInput) } : {}),
      costUsd: cost,
    },
    ...(contextTokens > 0
      ? { context: { tokens: contextTokens, ...(contextWindow > 0 ? { window: contextWindow } : {}) } }
      : prev.context
        ? { context: prev.context }
        : {}),
  };
  saveRegistryFor("bots.json", "the thread's usage", () => host.saveBotThread(botId, threadId, "later"));
  host.emit({ type: "bot", botId, threadId });
  return task.usage;
}

export function unpinStoreTaskCwd(host: TaskStoreHost, threadId: string): boolean {
  const bot = host.botByThread(threadId);
  const task = bot ? host.taskByThread(bot.id, threadId) : undefined;
  if (!bot || !task || task.cwd === undefined) return false;
  host.commitBotChange(bot, "the thread's folder", () => { delete task.cwd; }, undefined, false, task);
  host.emit({ type: "bot", botId: bot.id });
  return true;
}

export function pinStoreTaskCwd(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  fallbackCwd?: string,
  opts: { none?: boolean; privateOnly?: boolean } = {},
): string | null {
  const bot = host.own(botId);
  const task = bot ? host.taskByThread(botId, threadId) : undefined;
  if (!bot || !task) return null;
  if (opts.privateOnly && task.cwd === undefined) {
    const cwd = fallbackCwd ?? null;
    host.commitBotChange(bot, "the thread's folder", () => { task.cwd = cwd; }, undefined, false, task);
    host.emit({ type: "bot", botId, threadId });
    return cwd;
  }
  if (opts.none) {
    if (task.cwd !== null) {
      host.commitBotChange(bot, "the thread's folder", () => { task.cwd = null; }, undefined, false, task);
      host.emit({ type: "bot", botId, threadId });
    }
    return null;
  }
  if (task.cwd !== undefined) return task.cwd;
  const cwd = Object.keys(task.resumeCursors).length === 0 ? (bot.cwd ?? fallbackCwd ?? null) : null;
  host.commitBotChange(bot, "the thread's folder", () => { task.cwd = cwd; }, undefined, false, task);
  host.emit({ type: "bot", botId, threadId });
  return cwd;
}

/** Pinned, not read live: engines key their sessions and files to the folder a thread starts in. */
export function pinStoreGroupCwd(host: TaskStoreHost, groupId: string, threadId?: string): string | null {
  const group = host.group(groupId);
  if (!group) return null;
  const task = threadId ? host.groupTaskByThread(groupId, threadId) : host.activeGroupTask(groupId);
  if (!task) {
    if (!group.dm) return null;
    if (group.pinnedCwd !== undefined) return group.pinnedCwd;
    const cwd = group.cwd ?? null;
    host.commitGroupChange(group, "the chat's folder", () => { group.pinnedCwd = cwd; });
    host.emit({ type: "group", groupId: group.id });
    return cwd;
  }
  if (task.pinnedCwd !== undefined) return task.pinnedCwd;
  const cwd = group.cwd ?? null;
  host.commitGroupChange(group, "the thread's folder", () => {
    task.pinnedCwd = cwd;
    if (group.threadId === task.threadId) group.pinnedCwd = cwd;
  });
  host.emit({ type: "group", groupId: group.id });
  return cwd;
}

export function patchStoreTask(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  patch: TaskPatch,
  options: { turnEnd?: true } = {},
): TaskRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  if (patch.projectId !== undefined && !host.project(botId, patch.projectId)) return null;
  const revocation = keptRevocation(threadApproval(task, bot), threadApproval({ ...task, ...patch }, bot), patch);
  host.commitBotChange(
    bot,
    "the thread change",
    () => {
      for (const key of TASK_PATCH_FIELDS) {
        if (Object.hasOwn(patch, key)) {
          Object.assign(task, { [key]: structuredClone(patch[key]) });
        }
      }
      if (patch.title !== undefined) {
        task.titleMode = patch.titleMode ?? "manual";
        host.taskTitleChanges.set(task, Symbol());
      }
      if (task.snoozedUntil === 0 && patch.unread === true) task.snoozedUntil = undefined;
      if (typeof patch.title === "string") task.title = patch.title.trim().slice(0, 80) || UNTITLED_THREAD;
      if (Object.prototype.hasOwnProperty.call(patch, "pinned") && task.pinned !== true) delete task.pinned;
      if (task.routineRunId) task.unread = false;
      if (bot.threadId === threadId) mirrorActiveTaskOnBot(bot, task);
      bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
    },
    revocation && (() => Object.assign(task, revocation)),
    touchesPermissions(patch)
      ? false
      : deferrablePatch(patch, options.turnEnd) && !(task.snoozedUntil === 0 && patch.unread === true)
        ? "later"
        : true,
    task,
  );
  host.emit({ type: "bot", botId, threadId });
  return task;
}

export function suggestStoreTaskLink(host: TaskStoreHost, botId: string, threadId: string, text: string): TaskRecord | null {
  const url = lastChangeRequestUrl(text);
  const task = host.taskByThread(botId, threadId);
  if (!url || !task || task.linkAuto === false || (task.link && !task.linkAuto) || task.link === url) return null;
  return patchStoreTask(host, botId, threadId, { link: url, linkAuto: true });
}

export function clearStoreAutoSurfacePins(host: TaskStoreHost, botId: string, destination: Destination): number {
  const bot = host.own(botId);
  const stale = bot?.tasks?.filter((task) => task.surface !== undefined && task.surfaceSource === "auto" && task.surface !== destination) ?? [];
  if (!bot || !stale.length) return 0;
  host.commitBotChange(bot, "the threads' destinations", () => {
    for (const task of stale) {
      task.surface = undefined;
      task.surfaceSource = undefined;
    }
  });
  host.emit({ type: "bot", botId });
  return stale.length;
}

/** One write: never publish a new provider before its approval downgrade. `picked`: an owner's pick, which new threads start on. */
export function switchStoreTaskModel(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  selection: ModelSelection,
  updateBotDefault: boolean,
  resetApprovalToAsk: boolean,
  taskPatch: TaskPatch = {},
  picked = false,
): TaskRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  const approval = resetApprovalToAsk ? structuredClone(ASK_NOW) : {};
  const own = sameModelSelection(selection, updateBotDefault ? selection : bot.modelSelection) ? undefined : structuredClone(selection);
  const nextTask = persistedPin({
    ...task,
    ...taskPatch,
    modelSelection: own,
    ...approval,
    ...(typeof taskPatch.title === "string"
      ? { title: taskPatch.title.trim().slice(0, 80) || UNTITLED_THREAD, titleMode: taskPatch.titleMode ?? "manual" }
      : {}),
  });
  const others = updateBotDefault ? host.withDefaultModel(bot, selection)! : bot.tasks!;
  const nextTasks = bot.tasks!.map((candidate, index) => (candidate === task ? nextTask : others[index]!));
  const botPatch = updateBotDefault
    ? { modelSelection: structuredClone(selection), newThreadModel: undefined, ...approval }
    : picked
      ? { newThreadModel: sameModelSelection(selection, bot.modelSelection) ? undefined : structuredClone(selection) }
      : {};
  host.saveBots(host.getBots().map((candidate) => (candidate === bot ? { ...bot, ...botPatch, tasks: nextTasks } : candidate)));
  if (taskPatch.title !== undefined) host.taskTitleChanges.set(task, Symbol());
  bot.tasks!.forEach((candidate, index) => Object.assign(candidate, nextTasks[index]));
  Object.assign(bot, botPatch);
  host.emit({ type: "bot", botId });
  return task;
}

export function followStoreBotModel(
  host: TaskStoreHost,
  botId: string,
  threadIds: readonly string[],
  reset: (from: ModelSelection, to: ModelSelection) => Partial<TaskRecord> = () => ({}),
): string[] {
  const bot = host.own(botId);
  if (!bot?.tasks) return [];
  const listed = new Set(threadIds);
  const patches = bot.tasks.map((task): Partial<TaskRecord> | null =>
    !listed.has(task.threadId) || task.modelSelection === undefined
      ? null
      : {
          ...reset(task.modelSelection, bot.modelSelection),
          modelSelection: undefined,
          ...(host.switchNeedsAsk(botId, task.threadId, task.modelSelection, bot.modelSelection)
            ? botLevelOnItsEngine(bot, host.driverKindOf(bot.modelSelection.instanceId)) ?? structuredClone(ASK_NOW)
            : {}),
        },
  );
  const moved = bot.tasks.filter((_, index) => patches[index]).map((task) => task.threadId);
  if (!moved.length) return [];
  const nextTasks = bot.tasks.map((task, index) => (patches[index] ? { ...task, ...patches[index] } : task));
  host.saveBots(host.getBots().map((candidate) => (candidate === bot ? { ...bot, tasks: nextTasks } : candidate)));
  bot.tasks.forEach((task, index) => { if (patches[index]) Object.assign(task, patches[index]); });
  const active = bot.tasks.find((task) => task.threadId === bot.threadId);
  if (active) mirrorActiveTaskOnBot(bot, active);
  host.emit({ type: "bot", botId });
  return moved;
}

export function setStoreAllThreadApprovalMode(
  host: TaskStoreHost,
  botId: string,
  mode: Exclude<ApprovalMode, "custom">,
): BotRecord | null {
  const bot = host.own(botId);
  if (!bot) return null;
  const patch = { approvalMode: mode, autoApprove: mode === "auto" }; // saved grants stay through Full access, unused there, so a later Ask keeps them
  const tasks = (bot.tasks ?? []).map((task) => ({ ...task, ...patch }));
  const next = { ...bot, ...patch, approvalGrant: undefined, tasks };
  host.saveBots(host.getBots().map((candidate) => (candidate === bot ? next : candidate)));
  bot.tasks?.forEach((task, index) => Object.assign(task, tasks[index]));
  Object.assign(bot, patch, { approvalGrant: undefined });
  host.emit({ type: "bot", botId });
  return bot;
}

/** Rewrites the bot's own "Always allow" list and each of its threads' in one save (always-allow.ts). */
export function rewriteStoreGrants(host: TaskStoreHost, botId: string, rewrite: GrantRewrite, removal = false): boolean {
  const bot = host.own(botId);
  if (!bot || !rewriteGrantLists(bot, rewrite, () => host.saveBots(), removal)) return false;
  host.emit({ type: "bot", botId });
  return true;
}

/** An uncommitted grant is ignored, so a refresh cannot copy the temporary Ask mask. */
export function refreshStoreTaskPermissions(host: TaskStoreHost, botId: string, threadId: string): TaskRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  const mode = approvalModeFor({ ...bot, approvalGrant: undefined });
  const alwaysAllow = structuredClone(bot.alwaysAllow ?? []);
  const autoApprove = mode === "auto";
  const sameAllow = JSON.stringify(task.alwaysAllow ?? []) === JSON.stringify(alwaysAllow);
  if (task.approvalMode === mode && task.autoApprove === autoApprove && sameAllow) return task;
  return patchStoreTask(host, botId, threadId, { approvalMode: mode, autoApprove, alwaysAllow });
}

export function createStoreTask(
  host: TaskStoreHost,
  botId: string,
  title?: string,
  activate = true,
  projectId?: string,
  openedBy?: TaskOpenedBy,
  approvalMode?: NewThreadLevel,
  modelSelection?: ModelSelection,
  cwd?: string,
  beforeShown?: (task: TaskRecord) => void,
  creationKey?: string,
): TaskRecord | null {
  const bot = host.own(botId);
  if (!bot) return null;
  if (projectId !== undefined && !host.project(botId, projectId)) return null;
  const task = buildTask(bot, title, projectId, openedBy, approvalMode, modelSelection, cwd, creationKey);
  host.commitBotChange(bot, "the new thread", () => {
    bot.tasks = [task, ...(bot.tasks ?? [])];
    if (activate) mirrorActiveTaskOnBot(bot, task);
  });
  beforeShown?.(task);
  host.emit({ type: "bot", botId });
  return task;
}

export function forkStoreTask(
  host: TaskStoreHost,
  botId: string,
  sourceThreadId: string,
  messageId: string,
  beforeShown?: (task: TaskRecord) => void,
): TaskRecord | null {
  const bot = host.own(botId);
  const source = host.taskByThread(botId, sourceThreadId);
  if (!bot || !source) return null;
  const sourceView = host.projectBotForTask(botId, sourceThreadId)!;
  const task = createBotFork(
    bot,
    { ...source, botApiAsOwner: undefined },
    host.activePath(sourceThreadId),
    messageId,
    { mode: approvalModeFor(sourceView), alwaysAllow: sourceView.alwaysAllow ?? [] },
    (created) => host.commitBotChange(bot, "the forked thread", () => { bot.tasks = [created, ...(bot.tasks ?? [])]; }),
  );
  if (task) {
    beforeShown?.(task);
    host.emit({ type: "bot", botId });
  }
  return task;
}

export function setStoreTaskOpenedBy(host: TaskStoreHost, botId: string, threadId: string, openedBy: TaskOpenedBy): TaskRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  host.commitBotChange(bot, "who opened the thread", () => { task.openedBy = structuredClone(openedBy); }, undefined, false, task);
  host.emit({ type: "bot", botId });
  return task;
}

export function setStoreTaskAskedAt(host: TaskStoreHost, botId: string, threadId: string, at: number): TaskRecord | null {
  const task = host.taskByThread(botId, threadId);
  if (!task || !Number.isFinite(at) || (task.askedAt ?? -1) >= at) return task ?? null;
  task.askedAt = at;
  saveRegistryFor("bots.json", "when you last wrote in this thread", () => host.saveBotThread(botId, threadId, "pass"));
  host.emit({ type: "bot", botId, threadId });
  return task;
}

export function setStoreTaskClosedBy(host: TaskStoreHost, botId: string, threadId: string, closedBy: TaskClosedBy | null): TaskRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  if (!closedBy && !task.closedBy) return task;
  host.commitBotChange(
    bot,
    "who closed the thread",
    () => {
      if (closedBy) task.closedBy = structuredClone(closedBy);
      else delete task.closedBy;
    },
    undefined,
    false,
    task,
  );
  host.emit({ type: "bot", botId });
  return task;
}

export function switchStoreTask(host: TaskStoreHost, botId: string, threadId: string): BotRecord | null {
  const bot = host.own(botId);
  const task = bot?.tasks?.find((t) => t.threadId === threadId);
  if (!bot || !task) return null;
  host.commitBotChange(bot, "the thread switch", () => mirrorActiveTaskOnBot(bot, task), undefined, false, task);
  host.emit({ type: "bot", botId });
  return bot;
}

export function titleStoreTaskFromFirstMessage(
  host: TaskStoreHost,
  botId: string,
  text: string,
  threadId?: string,
): TaskRecord | null {
  const bot = host.own(botId);
  const title = titleFromMessage(text);
  const task = threadId ? host.taskByThread(botId, threadId) : host.activeTask(botId);
  if (
    !bot ||
    !task ||
    task.titleMode === "manual" ||
    task.titleFromFirstMessage ||
    (task.title !== UNTITLED_TASK && task.title !== UNTITLED_THREAD) ||
    title === UNTITLED_TASK
  ) {
    return null;
  }
  host.commitBotChange(
    bot,
    "the thread's title",
    () => {
      task.title = title;
      Object.assign(task, { titleFromFirstMessage: true, titleMode: "automatic" });
    },
    undefined,
    true,
    task,
  );
  host.emit({ type: "bot", botId });
  return task;
}

export function retitleStoreTask(
  host: TaskStoreHost,
  botId: string,
  threadId: string,
  machineTitle: string,
  title: string,
  explicit = false,
): TaskRecord | null {
  const task = host.taskByThread(botId, threadId);
  if (!task || task.title !== machineTitle || (!explicit && task.titleMode === "manual")) return null;
  return patchStoreTask(host, botId, threadId, { title: threadTitleFrom(title), titleMode: explicit ? "manual" : "automatic" });
}

/** Transcript rows and bots.json commit together, so either failing leaves every task, log file and subscriber untouched. */
export function deleteStoreTasks(
  host: TaskStoreHost,
  botId: string,
  threadIds: string[],
): { bot: BotRecord; deleted: string[]; missing: string[] } | null {
  const bot = host.own(botId);
  if (!bot?.tasks) return null;
  const present = new Set(bot.tasks.map((t) => t.threadId));
  const unique = [...new Set(threadIds)];
  const deleted = unique.filter((id) => present.has(id));
  const missing = unique.filter((id) => !present.has(id));
  if (!deleted.length) return { bot, deleted, missing };
  const doomed = new Set(deleted);
  host.threadsGoing(deleted);
  const deleteThreads = host.deleteThreads ?? mdb.deleteThreads;
  deleteThreads(deleted, () => host.commitBotChange(bot, "the thread deletion", () => {
    const kept = bot.tasks!.filter((t) => !doomed.has(t.threadId));
    const visible = nextOpenThread(kept) ?? buildTask(bot);
    bot.tasks = kept.includes(visible) ? kept : [visible, ...kept];
    if (doomed.has(bot.threadId) || host.taskByThread(botId, bot.threadId)?.routineRunId) {
      mirrorActiveTaskOnBot(bot, visible);
    }
    bot.unread = bot.tasks.some(taskCountsAsBotUnread);
    host.refreshBotActivity(bot);
  }));
  for (const id of deleted) host.deleteThreadRecord(id, true);
  host.emit({ type: "bot", botId });
  return { bot, deleted, missing };
}
