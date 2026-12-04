import { describe, expect, it, vi } from "vitest";
import {
  mirrorActiveTaskOnBot,
  normalizeLoadedBotTasks,
  normalizeLoadedBots,
  normalizeLoadedGroups,
  taskCountsAsBotUnread,
} from "./store-bootstrap.ts";
import { isProjectEmoji, type BotRecord, type GroupRecord, type TaskRecord } from "./store.ts";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Pepper",
    title: "Assistant",
    description: "",
    soul: "Be helpful",
    notifications: true,
    color: "blue",
    unread: false,
    modelSelection: { instanceId: "inst-1", model: "model-1" },
    resumeCursors: {},
    createdAt: 1000,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "group-1",
    threadId: "gthread-1",
    name: "Design",
    memberIds: ["bot-1"],
    defaultResponder: { kind: "mentions" },
    bulletin: "",
    unread: false,
    createdAt: 2000,
    busyBotId: null,
    ...overrides,
  };
}

describe("store-bootstrap normalization helpers", () => {
  it("counts only unarchived non-routine unread tasks toward bot unread state", () => {
    expect(taskCountsAsBotUnread({ unread: true })).toBe(true);
    expect(taskCountsAsBotUnread({ unread: false })).toBe(false);
    expect(taskCountsAsBotUnread({ unread: true, routineRunId: "run-1" })).toBe(false);
    expect(taskCountsAsBotUnread({ unread: true, archivedAt: 1234 })).toBe(false);
  });

  it("mirrors active task fields onto the bot record", () => {
    const bot = makeBot();
    const task: TaskRecord = {
      threadId: "thread-2",
      title: "Second",
      createdAt: 1000,
      updatedAt: 2000,
      resumeCursors: { inst: "cursor-1" },
      rewound: true,
      pinnedMessageId: "msg-9",
    };
    mirrorActiveTaskOnBot(bot, task);
    expect(bot.threadId).toBe("thread-2");
    expect(bot.resumeCursors).toEqual({ inst: "cursor-1" });
    expect(bot.resumeCursors).not.toBe(task.resumeCursors);
    expect(bot.rewound).toBe(true);
    expect(bot.pinnedMessageId).toBe("msg-9");
  });

  it("normalizes loaded bots: resets runtime flags, revokes uncommitted grants, deduplicates chiefs, and migrates peer allow keys", () => {
    const ensureSoulMirror = vi.fn();
    const first = makeBot({
      id: "bot-1",
      name: "Pepper",
      busy: true,
      activity: "working",
      browserProfile: "legacy-profile",
      cloudBackend: "bogus" as unknown as BotRecord["cloudBackend"],
      sharedComputerId: "not-a-uuid",
      sharedComputerName: "Office Mac",
      autoStartVps: "yes" as unknown as boolean,
      chiefOfStaff: true,
      hidden: true,
      approvalMode: "bogus" as unknown as BotRecord["approvalMode"],
      approvalGrant: { requestId: "req-1", mode: "full", phase: "prepared" },
      tasks: [{
        threadId: "thread-1",
        title: "Main",
        createdAt: 1000,
        updatedAt: 1000,
        resumeCursors: {},
        approvalMode: "custom",
      }],
      alwaysAllow: ["ask_bot:@Mochi", "ask_bot:@Unknown"],
      peers: null as unknown as string[],
      avatarZoom: 1,
      avatarFocusX: 0.5,
      avatarFocusY: 2.5,
    });
    const duplicateChief = makeBot({
      id: "bot-2",
      name: "Mochi",
      chiefOfStaff: true,
      managedSections: ["Ops"],
      peers: [123 as unknown as string],
    });

    const migrated = normalizeLoadedBots([first, duplicateChief], {
      browserProfileAliases: new Map([["legacy-profile", "profile-v2"]]),
      ensureSoulMirror,
    });

    expect(migrated).toBe(true);
    expect(ensureSoulMirror).toHaveBeenCalledTimes(2);
    expect(first.busy).toBe(false);
    expect(first.activity).toBe("idle");
    expect(first.browserProfile).toBe("profile-v2");
    expect(first.cloudBackend).toBeUndefined();
    expect(first.sharedComputerId).toBeUndefined();
    expect(first.sharedComputerName).toBeUndefined();
    expect(first.autoStartVps).toBeUndefined();
    expect(first.approvalGrant).toBeUndefined();
    expect(first.approvalMode).toBe("ask");
    expect(first.autoApprove).toBe(false);
    expect(first.tasks?.[0]?.approvalMode).toBe("ask");
    expect(first.hidden).toBe(false);
    expect(first.peers).toBeUndefined();
    expect(first.alwaysAllow).toEqual(["ask_bot:bot-2", "ask_bot:@Unknown"]);
    expect(first.avatarZoom).toBeUndefined();
    expect(first.avatarFocusX).toBeUndefined();
    expect(first.avatarFocusY).toBe(1);

    expect(duplicateChief.chiefOfStaff).toBe(false);
    expect(duplicateChief.managedSections).toBeUndefined();
    expect(duplicateChief.peers).toEqual([]);
  });

  it("revokes only the targeted thread when a threadOnly approvalGrant survives restart", () => {
    const bot = makeBot({
      approvalMode: "full",
      approvalGrant: { requestId: "req-2", mode: "custom", phase: "prepared", threadOnly: true, threadId: "t-2" },
      tasks: [
        { threadId: "t-1", title: "One", createdAt: 1, updatedAt: 1, resumeCursors: {}, approvalMode: "full" },
        { threadId: "t-2", title: "Two", createdAt: 1, updatedAt: 1, resumeCursors: {}, approvalMode: "custom", autoApprove: true },
      ],
    });

    const migrated = normalizeLoadedBots([bot], {
      browserProfileAliases: new Map(),
      ensureSoulMirror: () => {},
    });

    expect(migrated).toBe(true);
    expect(bot.approvalGrant).toBeUndefined();
    expect(bot.approvalMode).toBe("full");
    expect(bot.tasks?.[0]?.approvalMode).toBe("full");
    expect(bot.tasks?.[1]?.approvalMode).toBe("ask");
    expect(bot.tasks?.[1]?.autoApprove).toBe(false);
  });

  it("normalizes loaded groups: filters missing non-linked members, drops DM tasks, and seeds missing room tasks", () => {
    const room = makeGroup({
      id: "room-1",
      threadId: "rt-1",
      memberIds: ["bot-1", "deleted-bot", "link-remote-1"],
      busyBotId: "bot-1",
      turnStartedAt: 9999,
      pinnedCwd: "/tmp/work",
      pinnedMessageId: "msg-1",
    });
    const dm = makeGroup({
      id: "dm-1",
      threadId: "dm-t1",
      dm: true,
      memberIds: ["bot-1", "bot-2"],
      tasks: [{ threadId: "dm-t1", title: "Should go", createdAt: 1, updatedAt: 1 }],
    });

    const migrated = normalizeLoadedGroups([room, dm], {
      botsLoaded: true,
      botIds: new Set(["bot-1"]),
      firstUserLine: (threadId) => (threadId === "rt-1" ? "Kickoff discussion" : null),
    });

    expect(migrated).toBe(true);
    expect(room.busyBotId).toBeNull();
    expect(room.turnStartedAt).toBeUndefined();
    expect(room.memberIds).toEqual(["bot-1", "link-remote-1"]);
    expect(room.tasks).toHaveLength(1);
    expect(room.tasks?.[0]).toMatchObject({
      threadId: "rt-1",
      title: "Kickoff discussion",
      pinnedCwd: "/tmp/work",
      pinnedMessageId: "msg-1",
    });
    expect(dm.tasks).toBeUndefined();
  });

  it("normalizes loaded bot tasks: strips legacy project fields, clears redundant model copies, and recomputes unread", () => {
    const bot = makeBot({
      id: "bot-1",
      threadId: "thread-1",
      unread: true,
      rewound: true,
      pinnedMessageId: "pin-1",
      projects: [
        { id: "p1", name: "Roadmap", emoji: "🚀", modelSelection: { instanceId: "x", model: "y" } } as unknown as NonNullable<BotRecord["projects"]>[number],
        { id: "p2", name: "BadEmoji", emoji: "not-emoji" },
      ],
      tasks: [
        {
          threadId: "thread-1",
          title: "Main",
          createdAt: 1000,
          updatedAt: 1000,
          modelSelection: { instanceId: "inst-1", model: "model-1" },
          resumeCursors: undefined as unknown as Record<string, unknown>,
          approvalMode: "invalid" as unknown as TaskRecord["approvalMode"],
          busy: true,
          activity: "working",
          turnStartedAt: 500,
        },
        {
          threadId: "thread-routine",
          title: "Routine",
          createdAt: 1000,
          updatedAt: 1000,
          resumeCursors: {},
          routineRunId: "run-9",
          unread: true,
        },
      ],
    });

    const migrated = normalizeLoadedBotTasks([bot], {
      clearModelCopies: true,
      isProjectEmoji,
      firstUserLine: () => null,
    });

    expect(migrated).toBe(true);
    expect(bot.projects).toEqual([
      { id: "p1", name: "Roadmap", emoji: "🚀" },
      { id: "p2", name: "BadEmoji" },
    ]);
    const main = bot.tasks![0]!;
    expect(main.modelSelection).toBeUndefined();
    expect(main.resumeCursors).toEqual({});
    expect(main.unread).toBe(true);
    expect(main.rewound).toBe(true);
    expect(main.pinnedMessageId).toBe("pin-1");
    expect(main.approvalMode).toBeUndefined();
    expect(main.busy).toBe(false);
    expect(main.activity).toBe("idle");
    expect(main.turnStartedAt).toBeUndefined();
    expect(bot.tasks?.[1]?.unread).toBe(false);
    expect(bot.unread).toBe(true);
  });
});
