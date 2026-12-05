import { describe, expect, it, vi } from "vitest";
import type { ModelSelection } from "./contracts.ts";
import type { RegistryDurability } from "./registry-store.ts";
import type { BotRecord, GroupRecord, StoreChange, TaskRecord } from "./store.ts";
import {
  addStoreTaskUsage,
  clearStoreAutoSurfacePins,
  createStoreTask,
  deleteStoreTasks,
  followStoreBotModel,
  markStoreTaskDispatched,
  patchStoreTask,
  pinStoreGroupCwd,
  pinStoreTaskCwd,
  refreshStoreTaskPermissions,
  retitleStoreTask,
  setStoreAllThreadApprovalMode,
  setStoreHandedMessages,
  setStoreResumeCursor,
  setStoreTaskAskedAt,
  setStoreTaskClosedBy,
  setStoreTaskOpenedBy,
  suggestStoreTaskLink,
  switchStoreTask,
  switchStoreTaskModel,
  titleStoreTaskFromFirstMessage,
  unpinStoreTaskCwd,
  type TaskStoreHost,
} from "./store-tasks.ts";
import { UNTITLED_THREAD } from "./task-record.ts";

const CLAUDE_MODEL: ModelSelection = { instanceId: "claude", model: "claude-sonnet-4-5" };
const CODEX_MODEL: ModelSelection = { instanceId: "codex", model: "gpt-5" };

function makeBot(id = "b1", threadId = "t1"): BotRecord {
  const task: TaskRecord = {
    threadId,
    title: UNTITLED_THREAD,
    createdAt: 100,
    updatedAt: 100,
    resumeCursors: {},
    unread: false,
    activity: "idle",
    busy: false,
  };
  return {
    id,
    threadId,
    name: "Scout",
    title: "",
    description: "",
    soul: "",
    notifications: true,
    color: "chrome",
    unread: false,
    modelSelection: structuredClone(CLAUDE_MODEL),
    resumeCursors: {},
    createdAt: 100,
    tasks: [task],
    projects: [{ id: "p1", name: "Alpha" }],
  };
}

function makeHost(initial: {
  bots?: BotRecord[];
  groups?: GroupRecord[];
  switchNeedsAsk?: TaskStoreHost["switchNeedsAsk"];
  driverKindOf?: TaskStoreHost["driverKindOf"];
} = {}) {
  const bots: BotRecord[] = initial.bots ?? [makeBot()];
  const groups: GroupRecord[] = initial.groups ?? [];
  const events: StoreChange[] = [];
  const savedBots: BotRecord[][] = [];
  const savedThreads: Array<{ botId: string; threadId: string | undefined; durability: RegistryDurability }> = [];
  const going: string[][] = [];
  const deletedThreads: Array<{ threadId: string; dbAlreadyDeleted?: boolean }> = [];
  const taskTitleChanges = new WeakMap<TaskRecord, symbol>();
  const refreshBotActivity = vi.fn();

  const findBot = (id: string) => bots.find((b) => b.id === id) ?? null;
  const findTask = (botId: string, threadId: string) => findBot(botId)?.tasks?.find((t) => t.threadId === threadId);

  const host: TaskStoreHost = {
    getBots: () => bots,
    own: findBot,
    botByThread: (threadId) => bots.find((b) => b.threadId === threadId || b.tasks?.some((t) => t.threadId === threadId)) ?? null,
    group: (id) => groups.find((g) => g.id === id),
    activeTask: (botId) => {
      const bot = findBot(botId);
      return bot?.tasks?.find((t) => t.threadId === bot.threadId);
    },
    taskByThread: findTask,
    activeGroupTask: (groupId) => {
      const group = groups.find((g) => g.id === groupId);
      return group?.tasks?.find((t) => t.threadId === group.threadId);
    },
    groupTaskByThread: (groupId, threadId) => groups.find((g) => g.id === groupId)?.tasks?.find((t) => t.threadId === threadId),
    project: (botId, projectId) => findBot(botId)?.projects?.find((p) => p.id === projectId),
    projectBotForTask: (botId, threadId) => {
      const bot = findBot(botId);
      const task = findTask(botId, threadId);
      if (!bot || !task) return null;
      return {
        ...bot,
        threadId: task.threadId,
        modelSelection: structuredClone(task.modelSelection ?? bot.modelSelection),
        approvalMode: task.approvalMode ?? bot.approvalMode,
        autoApprove: task.autoApprove ?? bot.autoApprove,
        alwaysAllow: task.alwaysAllow ?? bot.alwaysAllow,
      };
    },
    switchNeedsAsk: initial.switchNeedsAsk ?? ((_botId, _threadId, from, to) => from.instanceId !== to.instanceId),
    withDefaultModel: (bot, next) =>
      bot.tasks?.map((task) => ({
        ...task,
        ...(task.modelSelection === undefined && bot.modelSelection.instanceId !== next.instanceId
          ? { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] }
          : {}),
      })),
    driverKindOf: initial.driverKindOf ?? ((id) => id),
    taskTitleChanges,
    commitBotChange: (_bot, _action, change) => { change(); },
    commitGroupChange: (_group, _action, change) => { change(); },
    saveBots: (next) => { savedBots.push(structuredClone(next ?? bots)); },
    saveBotThread: (botId, threadId, durability) => { savedThreads.push({ botId, threadId, durability }); },
    activePath: () => [],
    threadsGoing: (threadIds) => { going.push([...threadIds]); },
    deleteThreadRecord: (threadId, dbAlreadyDeleted) => { deletedThreads.push({ threadId, dbAlreadyDeleted }); },
    refreshBotActivity,
    emit: (change) => { events.push(change); },
    deleteThreads: (_ids, onCommit) => { onCommit(); },
  };

  return { host, bots, groups, events, savedBots, savedThreads, going, deletedThreads, taskTitleChanges, refreshBotActivity };
}

describe("store-tasks helpers", () => {
  it("tracks resume cursors, dispatch state, handed messages, usage totals, and task/group cwd pins", () => {
    const bot = makeBot("b1", "t1");
    bot.cwd = "/repo/main";
    const room: GroupRecord = {
      id: "g1",
      threadId: "gt1",
      name: "Room",
      memberIds: ["b1"],
      defaultResponder: { kind: "member", botId: "b1" },
      bulletin: "",
      unread: false,
      createdAt: 1,
      cwd: "/repo/room",
      tasks: [{ threadId: "gt1", title: "Main", createdAt: 1, updatedAt: 1 }],
    };
    const { host, savedThreads } = makeHost({ bots: [bot], groups: [room] });

    setStoreResumeCursor(host, "b1", "claude", { session: "s1" });
    expect(bot.resumeCursors.claude).toEqual({ session: "s1" });
    expect(bot.tasks![0]!.resumeCursors.claude).toEqual({ session: "s1" });
    const countAfterCursor = savedThreads.length;
    setStoreResumeCursor(host, "b1", "claude", { session: "s1" });
    expect(savedThreads.length).toBe(countAfterCursor);

    markStoreTaskDispatched(host, "b1", "t1", "claude");
    expect(bot.tasks![0]!.lastInstanceId).toBe("claude");

    setStoreHandedMessages(host, "b1", "t1", "claude", { session: "s1", through: "m1", ids: ["m1"] });
    expect(bot.tasks![0]!.handedMessages?.claude).toEqual({ session: "s1", through: "m1", ids: ["m1"] });

    const usage1 = addStoreTaskUsage(host, "b1", "t1", { input: 100, output: 50, cachedInput: 120, costUsd: null, context: { tokens: 80, window: 200 } })!;
    expect(usage1).toMatchObject({ input: 100, output: 50, cachedInput: 100, costUsd: null, turns: 1, context: { tokens: 80, window: 200 } });
    const usage2 = addStoreTaskUsage(host, "b1", "t1", { input: 20, output: 10, costUsd: 0.25 })!;
    expect(usage2).toMatchObject({ input: 120, output: 60, costUsd: 0.25, turns: 2, context: { tokens: 80, window: 200 } });

    // Existing resumeCursor means pinTaskCwd pins null unless privateOnly sets fallback.
    expect(pinStoreTaskCwd(host, "b1", "t1", "/fallback")).toBeNull();
    expect(unpinStoreTaskCwd(host, "t1")).toBe(true);
    expect(pinStoreTaskCwd(host, "b1", "t1", "/private", { privateOnly: true })).toBe("/private");
    expect(pinStoreTaskCwd(host, "b1", "t1", undefined, { none: true })).toBeNull();

    expect(pinStoreGroupCwd(host, "g1")).toBe("/repo/room");
    expect(room.pinnedCwd).toBe("/repo/room");
    expect(room.tasks![0]!.pinnedCwd).toBe("/repo/room");
  });

  it("creates, switches, patches, auto-titles, retitles, links, and deletes tasks safely", () => {
    const { host, bots, going, deletedThreads, refreshBotActivity, taskTitleChanges } = makeHost();
    const bot = bots[0]!;

    expect(createStoreTask(host, "b1", "Bad project", true, "missing-proj")).toBeNull();
    const second = createStoreTask(host, "b1", undefined, true, "p1")!;
    expect(bot.threadId).toBe(second.threadId);
    expect(bot.tasks).toHaveLength(2);

    const titled = titleStoreTaskFromFirstMessage(host, "b1", "Fix checkout retry loop");
    expect(titled?.titleMode).toBe("automatic");
    expect(titled?.titleFromFirstMessage).toBe(true);

    const retitled = retitleStoreTask(host, "b1", second.threadId, titled!.title, "Checkout retry fix")!;
    expect(retitled.title).toBe("Checkout retry fix");
    expect(retitled.titleMode).toBe("automatic");
    expect(taskTitleChanges.has(second)).toBe(true);

    patchStoreTask(host, "b1", second.threadId, { title: "Manual Name", pinned: true, snoozedUntil: 0 });
    expect(retitleStoreTask(host, "b1", second.threadId, "Manual Name", "Ignored")).toBeNull();
    patchStoreTask(host, "b1", second.threadId, { unread: true, pinned: false });
    expect(second.snoozedUntil).toBeUndefined();
    expect(second.pinned).toBeUndefined();
    expect(bot.unread).toBe(true);

    const linked = suggestStoreTaskLink(host, "b1", second.threadId, "Opened https://github.com/org/repo/pull/42");
    expect(linked?.link).toBe("https://github.com/org/repo/pull/42");
    expect(linked?.linkAuto).toBe(true);

    setStoreTaskOpenedBy(host, "b1", second.threadId, { kind: "work", botId: "chief", name: "Chief", threadId: "tc", at: 10 });
    expect(second.openedBy?.botId).toBe("chief");
    expect(setStoreTaskAskedAt(host, "b1", second.threadId, 500)?.askedAt).toBe(500);
    expect(setStoreTaskAskedAt(host, "b1", second.threadId, 400)?.askedAt).toBe(500);
    setStoreTaskClosedBy(host, "b1", second.threadId, { botId: "chief", name: "Chief", at: 600 });
    expect(second.closedBy?.at).toBe(600);
    setStoreTaskClosedBy(host, "b1", second.threadId, null);
    expect(second.closedBy).toBeUndefined();

    expect(switchStoreTask(host, "b1", "t1")?.threadId).toBe("t1");

    // Delete active thread and verify fallback switch + cleanup hooks.
    const del = deleteStoreTasks(host, "b1", ["t1", "nonexistent"])!;
    expect(del.deleted).toEqual(["t1"]);
    expect(del.missing).toEqual(["nonexistent"]);
    expect(bot.threadId).toBe(second.threadId);
    expect(going).toEqual([["t1"]]);
    expect(deletedThreads).toEqual([{ threadId: "t1", dbAlreadyDeleted: true }]);
    expect(refreshBotActivity).toHaveBeenCalledWith(bot);

    // Deleting the last remaining thread synthesizes a fresh open thread.
    const delAll = deleteStoreTasks(host, "b1", [second.threadId])!;
    expect(delAll.deleted).toEqual([second.threadId]);
    expect(bot.tasks).toHaveLength(1);
    expect(bot.threadId).toBe(bot.tasks![0]!.threadId);
  });

  it("handles model switching, followBotModel, surface pin clearing, and thread approval refresh", () => {
    const bot = makeBot("b1", "t1");
    bot.approvalMode = "auto";
    bot.autoApprove = true;
    bot.alwaysAllow = ["native:read"];
    const { host } = makeHost({ bots: [bot] });
    const t2 = createStoreTask(host, "b1", "Thread 2", false)!;
    t2.surface = "cloud";
    t2.surfaceSource = "auto";
    bot.tasks![1]!.surface = "local";
    bot.tasks![1]!.surfaceSource = "user";

    expect(clearStoreAutoSurfacePins(host, "b1", "local")).toBe(1);
    expect(t2.surface).toBeUndefined();
    expect(bot.tasks![1]!.surface).toBe("local");

    // Switch t2 to CODEX_MODEL as an owner pick -> records newThreadModel on bot.
    switchStoreTaskModel(host, "b1", t2.threadId, CODEX_MODEL, false, true, { title: "Codex run" }, true);
    expect(t2.modelSelection).toEqual(CODEX_MODEL);
    expect(t2.approvalMode).toBe("ask");
    expect(bot.newThreadModel).toEqual(CODEX_MODEL);

    // followStoreBotModel resets t2 back to bot's default model.
    expect(followStoreBotModel(host, "b1", [t2.threadId])).toEqual([t2.threadId]);
    expect(t2.modelSelection).toBeUndefined();

    // setStoreAllThreadApprovalMode updates bot and all tasks and clears pending approvalGrant.
    bot.approvalGrant = { requestId: "g1", mode: "full", phase: "prepared", threadId: t2.threadId, threadOnly: true };
    setStoreAllThreadApprovalMode(host, "b1", "edits");
    expect(bot.approvalMode).toBe("edits");
    expect(bot.approvalGrant).toBeUndefined();
    expect(t2.approvalMode).toBe("edits");

    // refreshStoreTaskPermissions copies bot's permissions while ignoring uncommitted approvalGrant.
    bot.approvalMode = "auto";
    bot.autoApprove = true;
    bot.approvalGrant = { requestId: "g2", mode: "full", phase: "prepared", threadId: t2.threadId };
    refreshStoreTaskPermissions(host, "b1", t2.threadId);
    expect(t2.approvalMode).toBe("auto");
    expect(t2.alwaysAllow).toEqual(["native:read"]);
  });
});
