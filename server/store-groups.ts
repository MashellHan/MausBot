import type { GroupGoalRunCardData } from "../shared/group-goal-run.ts";
import { newId } from "./contracts.ts";
import { activeGroupTask, groupTaskByThread, mirrorActiveGroupTask, refreshGroupUnread, setGroupTaskRead, syncGroupReadPatch } from "./group-task-state.ts";
import * as mdb from "./message-db.ts";
import { saveRegistryFor } from "./registry-save.ts";
import type { RegistryStore } from "./registry-store.ts";
import { normalizeGroupDefaultResponder, pruneRoomHolds } from "./room-response.ts";
import { createGroupFork } from "./store-forks.ts";
import { newTaskIdentity, threadTitleFrom } from "./task-record.ts";
import { titleFromMessage, UNTITLED_TASK } from "./thread-title.ts";
import type { BotRecord, GroupDefaultResponder, GroupRecord, GroupTaskPatch, GroupTaskRecord, Message, StoreChange } from "./store.ts";

export type GroupPatch = Partial<
  Pick<
    GroupRecord,
    | "name"
    | "memberIds"
    | "defaultResponder"
    | "bulletin"
    | "description"
    | "unread"
    | "lastReadMessageId"
    | "busyBotId"
    | "cwd"
    | "pinnedMessageId"
    | "section"
    | "defaultKind"
    | "crossDepartment"
    | "setupCompletedAt"
    | "setupSkippedAt"
    | "audienceFloor"
    | "installedPackage"
    | "turnTimeoutMinutes"
    | "turnsPerMember"
    | "holds"
    | "heldMessages"
  >
>;

export type GroupCreateSetup = {
  bulletin?: string;
  defaultResponder?: GroupDefaultResponder;
  completed?: boolean;
  id?: string;
  threadId?: string;
  defaultKind?: GroupRecord["defaultKind"];
  crossDepartment?: boolean;
};

export interface GroupStoreHost {
  readonly bots: readonly BotRecord[];
  readonly getGroups: () => GroupRecord[];
  readonly setGroups: (groups: GroupRecord[]) => void;
  readonly registry: Pick<RegistryStore, "deleteOwner">;
  readonly saveGroups: (groups?: GroupRecord[], registerSections?: boolean) => void;
  readonly commitGroupChange: (group: GroupRecord, action: string, change: () => void) => void;
  readonly rememberSections: (names: (string | undefined)[]) => void;
  readonly threadsGoing: (threadIds: readonly string[]) => void;
  readonly deleteThreadRecord: (threadId: string, dbAlreadyDeleted?: boolean) => void;
  readonly activePath: (threadId: string) => Message[];
  readonly patchMessage: (threadId: string, messageId: string, patch: Partial<Message>) => Message | null;
  readonly emit: (change: StoreChange) => void;
  readonly deleteThreads?: (threadIds: string[], onCommit: () => void) => void;
  readonly workingGoalRunMessages?: () => ReturnType<typeof mdb.workingGoalRunMessages>;
}

const findGroup = (host: GroupStoreHost, id: string): GroupRecord | undefined =>
  host.getGroups().find((g) => g.id === id);

export function createStoreGroup(
  host: GroupStoreHost,
  name: string,
  memberIds: string[],
  dm = false,
  section?: string,
  setup?: GroupCreateSetup,
): GroupRecord {
  host.rememberSections([section]);
  const threadId = setup?.threadId ?? newId();
  const createdAt = Date.now();
  const group: GroupRecord = {
    id: setup?.id ?? newId(),
    threadId,
    name,
    memberIds,
    defaultResponder: dm
      ? { kind: "mentions" }
      : normalizeGroupDefaultResponder(setup?.defaultResponder, memberIds, false),
    bulletin: setup?.bulletin ?? "",
    unread: false,
    createdAt,
    dm: dm || undefined,
    busyBotId: null,
    section,
    ...(setup?.defaultKind ? { defaultKind: setup.defaultKind } : {}),
    ...(setup?.crossDepartment ? { crossDepartment: true } : {}),
  };
  if (!dm) {
    group.tasks = [{ threadId, title: UNTITLED_TASK, createdAt, updatedAt: createdAt }];
    group.setupCompletedAt = setup?.completed ? createdAt : null;
    group.setupSkippedAt = null;
  }
  const groups = host.getGroups();
  saveRegistryFor("groups.json", dm ? "the new chat" : "the new room", () => host.saveGroups([group, ...groups]));
  groups.unshift(group);
  host.emit({ type: "group", groupId: group.id });
  return group;
}

export function patchStoreGroup(host: GroupStoreHost, id: string, patch: GroupPatch): GroupRecord | null {
  const group = findGroup(host, id);
  if (!group) return null;
  if (Object.prototype.hasOwnProperty.call(patch, "section")) {
    host.rememberSections([patch.section]);
  }
  const { busyBotId, ...stored } = patch;
  if (Object.prototype.hasOwnProperty.call(patch, "busyBotId")) {
    if (busyBotId && busyBotId !== group.busyBotId) group.turnStartedAt = Date.now();
    else if (!busyBotId) delete group.turnStartedAt;
    group.busyBotId = busyBotId ?? null;
  }
  host.commitGroupChange(group, group.dm ? "the chat's settings" : "the room's settings", () => {
    Object.assign(group, stored);
    syncGroupReadPatch(group, stored);
    if (Object.prototype.hasOwnProperty.call(stored, "turnTimeoutMinutes") && stored.turnTimeoutMinutes == null) {
      delete group.turnTimeoutMinutes;
    }
    if (!group.dm && Object.prototype.hasOwnProperty.call(stored, "pinnedMessageId")) {
      const active = activeGroupTask(group);
      if (active) active.pinnedMessageId = stored.pinnedMessageId;
    }
    group.defaultResponder = normalizeGroupDefaultResponder(group.defaultResponder, group.memberIds, Boolean(group.dm));
    if (Object.prototype.hasOwnProperty.call(stored, "memberIds")) pruneRoomHolds(group);
  });
  host.emit({ type: "group", groupId: group.id });
  return group;
}

export function deleteStoreGroup(host: GroupStoreHost, id: string): boolean {
  const group = findGroup(host, id);
  if (!group) return false;
  const remaining = host.getGroups().filter((g) => g.id !== id);
  host.threadsGoing([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]);
  saveRegistryFor("groups.json", group.dm ? "the chat deletion" : "the room deletion", () =>
    host.registry.deleteOwner({ kind: "group", id }, () => host.saveGroups(remaining)),
  );
  host.setGroups(remaining);
  for (const threadId of new Set([group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)])) {
    host.deleteThreadRecord(threadId);
  }
  host.emit({ type: "group.deleted", groupId: id });
  return true;
}

export function reconcileStoreInterruptedGroupGoals(
  host: GroupStoreHost,
  resolve?: (
    runId: string,
    threadId: string,
  ) => {
    status: Exclude<GroupGoalRunCardData["status"], "working">;
    detail: string;
    finishedAt: number;
  } | null,
  fallbackDetail = "OpenMausBot restarted before this goal finished.",
  fallbackFinishedAt = Date.now(),
): number {
  const ownedThreadIds = new Set<string>(host.bots.flatMap((bot) => (bot.tasks ?? []).map((task) => task.threadId)));
  for (const group of host.getGroups()) {
    ownedThreadIds.add(group.threadId);
    for (const task of group.tasks ?? []) ownedThreadIds.add(task.threadId);
  }
  const workingHits = (host.workingGoalRunMessages ?? mdb.workingGoalRunMessages)();
  let recovered = 0;
  for (const hit of workingHits) {
    if (!ownedThreadIds.has(hit.threadId) || !hit.message.goalRun) continue;
    const resolution = resolve?.(hit.message.goalRun.runId, hit.threadId) ?? {
      status: "failed" as const,
      detail: fallbackDetail,
      finishedAt: fallbackFinishedAt,
    };
    const state = resolution.status === "needs-input"
      ? "needs your input"
      : resolution.status === "limit-reached"
        ? "reached its turn limit"
        : resolution.status;
    host.patchMessage(hit.threadId, hit.message.id, {
      text: `Goal ${state}: ${resolution.detail}`,
      goalRun: {
        ...hit.message.goalRun,
        status: resolution.status,
        detail: resolution.detail,
        finishedAt: resolution.finishedAt,
      },
    });
    recovered += 1;
  }
  return recovered;
}

export function markStoreGroupThreadUnread(
  host: GroupStoreHost,
  groupId: string,
  threadId: string,
  unread: boolean,
  lastReadMessageId?: string,
): GroupRecord | null {
  const group = findGroup(host, groupId);
  if (group?.dm && group.threadId === threadId) {
    return patchStoreGroup(host, groupId, { unread, ...(!unread && lastReadMessageId ? { lastReadMessageId } : {}) });
  }
  const task = groupTaskByThread(group, threadId);
  if (!group || !task) return null;
  host.commitGroupChange(group, "the thread's read state", () => setGroupTaskRead(group, task, unread, lastReadMessageId));
  host.emit({ type: "group", groupId });
  return group;
}

export function createStoreGroupTask(
  host: GroupStoreHost,
  groupId: string,
  title?: string,
  activate = true,
  creationKey?: string,
): GroupTaskRecord | null {
  const group = findGroup(host, groupId);
  if (!group || group.dm) return null;
  const task: GroupTaskRecord = newTaskIdentity(title?.trim().slice(0, 80) || UNTITLED_TASK, creationKey);
  host.commitGroupChange(group, "the new thread", () => {
    group.tasks = [task, ...(group.tasks ?? [])];
    if (activate) mirrorActiveGroupTask(group, task);
  });
  host.emit({ type: "group", groupId });
  return task;
}

export function forkStoreGroupTask(
  host: GroupStoreHost,
  groupId: string,
  sourceThreadId: string,
  messageId: string,
): GroupTaskRecord | null {
  const group = findGroup(host, groupId);
  const source = groupTaskByThread(group, sourceThreadId);
  if (!group || !source) return null;
  const task = createGroupFork(source, host.activePath(sourceThreadId), messageId, (created) =>
    host.commitGroupChange(group, "the forked thread", () => {
      group.tasks = [created, ...(group.tasks ?? [])];
    }),
  );
  if (task) host.emit({ type: "group", groupId });
  return task;
}

export function switchStoreGroupTask(host: GroupStoreHost, groupId: string, threadId: string): GroupRecord | null {
  const group = findGroup(host, groupId);
  const task = group?.tasks?.find((candidate) => candidate.threadId === threadId);
  if (!group || group.dm || !task) return null;
  host.commitGroupChange(group, "the thread switch", () => mirrorActiveGroupTask(group, task));
  host.emit({ type: "group", groupId });
  return group;
}

export function patchStoreGroupTask(
  host: GroupStoreHost,
  groupId: string,
  threadId: string,
  patch: GroupTaskPatch,
): GroupTaskRecord | null {
  const group = findGroup(host, groupId);
  const task = groupTaskByThread(group, threadId);
  if (!group || !task) return null;
  host.commitGroupChange(group, "the thread change", () => {
    if (patch.title !== undefined) {
      Object.assign(task, { title: patch.title.trim().slice(0, 80) || UNTITLED_TASK, titleMode: patch.titleMode ?? "manual" });
    }
    if (patch.pinned) task.pinned = true;
    else if (patch.pinned === false) delete task.pinned;
    if (patch.activity) task.activity = patch.activity;
    else if (patch.activity === null) delete task.activity;
    for (const key of ["turnTimeoutMinutes", "archivedAt"] as const) {
      if (patch[key] === null) delete task[key];
      else if (patch[key] !== undefined) task[key] = patch[key];
    }
    if (patch.owner) task.owner = structuredClone(patch.owner);
    else if (patch.owner === null) delete task.owner;
  });
  host.emit({ type: "group", groupId });
  return task;
}

export function titleStoreGroupTaskFromFirstMessage(
  host: GroupStoreHost,
  groupId: string,
  text: string,
  threadId?: string,
): GroupTaskRecord | null {
  const group = findGroup(host, groupId);
  const title = titleFromMessage(text);
  const task = threadId ? groupTaskByThread(group, threadId) : activeGroupTask(group);
  if (!group || !task || task.titleMode === "manual" || task.titleFromFirstMessage || task.title !== UNTITLED_TASK || title === UNTITLED_TASK) {
    return null;
  }
  host.commitGroupChange(group, "the thread's title", () => {
    task.title = title;
    Object.assign(task, { titleFromFirstMessage: true, titleMode: "automatic" });
  });
  host.emit({ type: "group", groupId });
  return task;
}

export function retitleStoreGroupTask(
  host: GroupStoreHost,
  groupId: string,
  threadId: string,
  machineTitle: string,
  title: string,
): GroupTaskRecord | null {
  const task = groupTaskByThread(findGroup(host, groupId), threadId);
  if (!task || task.titleMode === "manual" || task.title !== machineTitle) return null;
  return patchStoreGroupTask(host, groupId, threadId, { title: threadTitleFrom(title), titleMode: "automatic" });
}

/** Null when nothing may go: no such channel, a bot-to-bot channel, or a request that would leave it with no task. */
export function deleteStoreGroupTasks(
  host: GroupStoreHost,
  groupId: string,
  threadIds: string[],
): { group: GroupRecord; deleted: string[]; missing: string[] } | null {
  const group = findGroup(host, groupId);
  if (!group || group.dm || !group.tasks) return null;
  const present = new Set(group.tasks.map((task) => task.threadId));
  const unique = [...new Set(threadIds)];
  const deleted = unique.filter((id) => present.has(id));
  const missing = unique.filter((id) => !present.has(id));
  if (deleted.length >= group.tasks.length) return null;
  if (!deleted.length) return { group, deleted, missing };
  const doomed = new Set(deleted);
  host.threadsGoing(deleted);
  const deleteThreads = host.deleteThreads ?? mdb.deleteThreads;
  deleteThreads(deleted, () =>
    host.commitGroupChange(group, "the thread deletion", () => {
      group.tasks = group.tasks!.filter((task) => !doomed.has(task.threadId));
      if (doomed.has(group.threadId)) mirrorActiveGroupTask(group, group.tasks[0]!);
      refreshGroupUnread(group);
    }),
  );
  for (const id of deleted) host.deleteThreadRecord(id, true);
  host.emit({ type: "group", groupId });
  return { group, deleted, missing };
}
