import { describe, expect, it, vi } from "vitest";
import type { GroupGoalRunCardData } from "../shared/group-goal-run.ts";
import type { BotRecord, GroupRecord, Message, StoreChange } from "./store.ts";
import {
  createStoreGroup,
  createStoreGroupTask,
  deleteStoreGroup,
  deleteStoreGroupTasks,
  markStoreGroupThreadUnread,
  patchStoreGroup,
  patchStoreGroupTask,
  reconcileStoreInterruptedGroupGoals,
  retitleStoreGroupTask,
  switchStoreGroupTask,
  titleStoreGroupTaskFromFirstMessage,
  type GroupStoreHost,
} from "./store-groups.ts";

function makeHost(initial: { bots?: BotRecord[]; groups?: GroupRecord[] } = {}) {
  let groups: GroupRecord[] = initial.groups ?? [];
  const bots: BotRecord[] = initial.bots ?? [];
  const events: StoreChange[] = [];
  const saved: GroupRecord[][] = [];
  const going: string[][] = [];
  const deletedThreads: Array<{ threadId: string; dbAlreadyDeleted?: boolean }> = [];
  const patchedMessages: Array<{ threadId: string; messageId: string; patch: Partial<Message> }> = [];
  const rememberSections = vi.fn();
  const workingGoals = vi.fn<() => Array<{ threadId: string; message: Message }>>(() => []);

  const host: GroupStoreHost = {
    bots,
    getGroups: () => groups,
    setGroups: (next) => { groups = next; },
    registry: {
      deleteOwner: (_owner, save) => save(),
    },
    saveGroups: (next) => { saved.push(structuredClone(next ?? groups)); },
    commitGroupChange: (_group, _action, change) => { change(); },
    rememberSections,
    threadsGoing: (threadIds) => { going.push([...threadIds]); },
    deleteThreadRecord: (threadId, dbAlreadyDeleted) => { deletedThreads.push({ threadId, dbAlreadyDeleted }); },
    activePath: () => [],
    patchMessage: (threadId, messageId, patch) => {
      patchedMessages.push({ threadId, messageId, patch });
      return null;
    },
    emit: (change) => { events.push(change); },
    deleteThreads: (_ids, onCommit) => { onCommit(); },
    workingGoalRunMessages: workingGoals,
  };

  return { host, getGroups: () => groups, events, saved, going, deletedThreads, patchedMessages, rememberSections, workingGoals };
}

describe("store-groups helpers", () => {
  it("creates, patches, and deletes rooms and DMs while maintaining tasks, active pins, and cleanup events", () => {
    const { host, getGroups, events, going, deletedThreads, rememberSections } = makeHost();

    const room = createStoreGroup(host, "Design", ["b1", "b2"], false, "Product", { id: "g1", threadId: "t1", completed: true });
    expect(room.tasks).toHaveLength(1);
    expect(room.setupCompletedAt).toBe(room.createdAt);
    expect(rememberSections).toHaveBeenCalledWith(["Product"]);
    expect(getGroups()).toHaveLength(1);

    patchStoreGroup(host, "g1", { busyBotId: "b1", pinnedMessageId: "m-pin", turnTimeoutMinutes: 15 });
    expect(room.busyBotId).toBe("b1");
    expect(room.turnStartedAt).toBeTypeOf("number");
    expect(room.tasks?.[0]?.pinnedMessageId).toBe("m-pin");
    expect(room.turnTimeoutMinutes).toBe(15);

    patchStoreGroup(host, "g1", { busyBotId: null, turnTimeoutMinutes: undefined });
    expect(room.busyBotId).toBeNull();
    expect(room.turnStartedAt).toBeUndefined();
    expect(room.turnTimeoutMinutes).toBeUndefined();

    expect(deleteStoreGroup(host, "missing")).toBe(false);
    expect(deleteStoreGroup(host, "g1")).toBe(true);
    expect(getGroups()).toHaveLength(0);
    expect(going).toEqual([["t1", "t1"]]);
    expect(deletedThreads).toEqual([{ threadId: "t1", dbAlreadyDeleted: undefined }]);
    expect(events.at(-1)).toEqual({ type: "group.deleted", groupId: "g1" });

    const dm = createStoreGroup(host, "DM", ["b1", "b2"], true, undefined, { id: "dm1", threadId: "t-dm" });
    expect(dm.dm).toBe(true);
    expect(dm.tasks).toBeUndefined();
    expect(dm.defaultResponder).toEqual({ kind: "mentions" });
    expect(markStoreGroupThreadUnread(host, "dm1", "t-dm", true)?.unread).toBe(true);
    expect(markStoreGroupThreadUnread(host, "dm1", "t-dm", false, "m-last")?.lastReadMessageId).toBe("m-last");
  });

  it("manages room tasks: create, switch, patch, auto-title, retitle, unread, and guarded bulk deletion", () => {
    const { host, deletedThreads } = makeHost();
    const room = createStoreGroup(host, "Ops", ["b1"], false, undefined, { id: "g1", threadId: "t1" });

    const second = createStoreGroupTask(host, "g1", "Deploy checklist", true)!;
    expect(room.threadId).toBe(second.threadId);
    expect(room.tasks).toHaveLength(2);

    const titled = titleStoreGroupTaskFromFirstMessage(host, "g1", "Investigate checkout latency", "t1");
    expect(titled?.titleMode).toBe("automatic");
    expect(titled?.titleFromFirstMessage).toBe(true);
    expect(retitleStoreGroupTask(host, "g1", "t1", titled!.title, "Checkout latency triage")?.title).toBe("Checkout latency triage");

    patchStoreGroupTask(host, "g1", "t1", { title: "Manual Title", pinned: true, activity: "waiting-on-you" });
    expect(retitleStoreGroupTask(host, "g1", "t1", "Manual Title", "Ignored")).toBeNull();
    patchStoreGroupTask(host, "g1", "t1", { pinned: false, activity: null });
    expect(room.tasks?.find((t) => t.threadId === "t1")?.pinned).toBeUndefined();

    expect(switchStoreGroupTask(host, "g1", "t1")?.threadId).toBe("t1");
    expect(markStoreGroupThreadUnread(host, "g1", second.threadId, true)?.unread).toBe(true);

    expect(deleteStoreGroupTasks(host, "g1", ["t1", second.threadId])).toBeNull();
    const del = deleteStoreGroupTasks(host, "g1", ["t1", "nonexistent"]);
    expect(del?.deleted).toEqual(["t1"]);
    expect(del?.missing).toEqual(["nonexistent"]);
    expect(room.threadId).toBe(second.threadId);
    expect(deletedThreads).toEqual([{ threadId: "t1", dbAlreadyDeleted: true }]);
  });

  it("reconciles interrupted working goal-run messages only for owned threads", () => {
    const { host, workingGoals, patchedMessages } = makeHost();
    createStoreGroup(host, "Room", ["b1"], false, undefined, { id: "g1", threadId: "t-owned" });

    const goalRun: GroupGoalRunCardData = {
      runId: "run-1",
      goal: "Ship release",
      coordinatorBotId: "b1",
      coordinatorName: "Pepper",
      status: "working",
      turnCount: 1,
      maxTurns: 4,
      startedAt: 1000,
    };
    workingGoals.mockReturnValue([
      { threadId: "t-owned", message: { id: "m1", role: "bot", kind: "goal.run", at: 1000, text: "Working", goalRun } },
      { threadId: "t-foreign", message: { id: "m2", role: "bot", kind: "goal.run", at: 1000, text: "Working", goalRun } },
    ]);

    const count = reconcileStoreInterruptedGroupGoals(
      host,
      (runId) => (runId === "run-1" ? { status: "needs-input", detail: "Waiting for approval", finishedAt: 5000 } : null),
    );
    expect(count).toBe(1);
    expect(patchedMessages).toEqual([
      {
        threadId: "t-owned",
        messageId: "m1",
        patch: {
          text: "Goal needs your input: Waiting for approval",
          goalRun: { ...goalRun, status: "needs-input", detail: "Waiting for approval", finishedAt: 5000 },
        },
      },
    ]);
  });
});
