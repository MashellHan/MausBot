import { describe, expect, it } from "vitest";
import type { ModelSelection } from "./contracts.ts";
import type { BotRecord, TaskRecord } from "./store.ts";
import { planRetireInstances, renameBotInstances } from "./store-instances.ts";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    threadId: "t1",
    title: "Thread 1",
    createdAt: 1,
    updatedAt: 1,
    resumeCursors: {},
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  const threadId = overrides.threadId ?? "t1";
  return {
    id: "b1",
    threadId,
    name: "Maus",
    title: "",
    description: "",
    soul: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "claude", model: "claude-sonnet" },
    resumeCursors: {},
    createdAt: 1,
    tasks: [makeTask({ threadId })],
    ...overrides,
  };
}

function projectBot(bots: readonly BotRecord[], botId: string, threadId: string): BotRecord | null {
  const bot = bots.find((b) => b.id === botId);
  const task = bot?.tasks?.find((t) => t.threadId === threadId);
  if (!bot || !task) return null;
  return {
    ...bot,
    threadId: task.threadId,
    modelSelection: structuredClone(task.modelSelection ?? bot.modelSelection),
    resumeCursors: structuredClone(task.resumeCursors),
    approvalMode: task.approvalMode ?? bot.approvalMode,
    autoApprove: task.autoApprove ?? bot.autoApprove,
    alwaysAllow: structuredClone(task.alwaysAllow ?? bot.alwaysAllow ?? []),
  };
}

describe("store-instances", () => {
  describe("renameBotInstances", () => {
    it("rewrites modelSelection, newThreadModel, cursors, handedMessages, and lastInstanceId without overwriting existing targets", () => {
      const bot = makeBot({
        modelSelection: { instanceId: "old", model: "m1" },
        newThreadModel: { instanceId: "old", model: "m2" },
        resumeCursors: { old: "c-old", new: "c-new", keep: "c-keep" },
        tasks: [
          makeTask({
            threadId: "t1",
            modelSelection: { instanceId: "old", model: "m3" },
            resumeCursors: { old: "t-old" },
            handedMessages: { old: { session: "s1", through: "msg1", ids: [] } },
            lastInstanceId: "old",
          }),
        ],
      });
      const untouched = makeBot({ id: "b2", threadId: "t2", tasks: [makeTask({ threadId: "t2" })] });

      const changed = renameBotInstances([bot, untouched], new Map([["old", "new"]]));

      expect(changed).toEqual([bot]);
      expect(bot.modelSelection).toEqual({ instanceId: "new", model: "m1" });
      expect(bot.newThreadModel).toEqual({ instanceId: "new", model: "m2" });
      expect(bot.resumeCursors).toEqual({ new: "c-new", keep: "c-keep" });
      expect(bot.tasks![0]!.modelSelection).toEqual({ instanceId: "new", model: "m3" });
      expect(bot.tasks![0]!.resumeCursors).toEqual({ new: "t-old" });
      expect(bot.tasks![0]!.handedMessages).toEqual({ new: { session: "s1", through: "msg1", ids: [] } });
      expect(bot.tasks![0]!.lastInstanceId).toBe("new");
      expect(renameBotInstances([bot, untouched], new Map([["old", "new"]]))).toEqual([]);
    });
  });

  describe("planRetireInstances", () => {
    const replacement: ModelSelection = { instanceId: "claude", model: "claude-sonnet" };
    const removed = new Set(["computer"]);

    it("plans bot-only move when active thread has its own non-retired model, and downgrades approvals when switching engines", () => {
      const bot = makeBot({
        id: "b1",
        threadId: "t1",
        modelSelection: { instanceId: "computer", model: "box-1" },
        newThreadModel: { instanceId: "computer", model: "box-1" },
        approvalMode: "custom",
        autoApprove: false,
        alwaysAllow: ["Bash"],
        fallback: [{ instanceId: "computer", model: "box-1" }],
        resumeCursors: { computer: "box-cur", claude: "c-cur" },
        tasks: [
          makeTask({
            threadId: "t1",
            modelSelection: { instanceId: "codex", model: "codex-1" },
            resumeCursors: { computer: "t1-box" },
            handedMessages: { computer: { session: "s", through: "m", ids: [] }, codex: { session: "s2", through: "m2", ids: [] } },
          }),
          makeTask({
            threadId: "t2",
          }),
        ],
      });

      const { changes, moves } = planRetireInstances(
        [bot],
        removed,
        replacement,
        { driverKind: "claudeAgent", canWorkOnCloud: true, keepCloud: () => true },
        (botId, threadId) => projectBot([bot], botId, threadId),
      );

      expect(changes).toHaveLength(1);
      expect(changes[0]!.patch).toMatchObject({
        computer: "cloud",
        modelSelection: replacement,
        approvalMode: "ask",
        autoApprove: false,
        alwaysAllow: [],
        fallback: undefined,
        newThreadModel: undefined,
        resumeCursors: { claude: "c-cur" },
      });
      // Active thread kept its own model so it preserves its prior approval settings while reporting bot-only.
      expect(changes[0]!.tasks[0]).toMatchObject({
        approvalMode: "custom",
        autoApprove: false,
        alwaysAllow: ["Bash"],
        resumeCursors: {},
        handedMessages: { codex: { session: "s2", through: "m2", ids: [] } },
      });
      // Second thread followed the bot's model so it moved and downgraded to Ask.
      expect(changes[0]!.tasks[1]).toMatchObject({
        approvalMode: "ask",
        autoApprove: false,
        alwaysAllow: [],
      });
      expect(moves).toEqual([
        { botId: "b1", threadId: "t1", scope: "bot-only", cloud: true, noComputer: false, askNow: true },
        { botId: "b1", threadId: "t2", scope: "conversation", cloud: true, noComputer: false, askNow: true },
      ]);
    });

    it("clears auto cloud surface pins and classifies noComputer reasons when replacement cannot work on cloud", () => {
      const bot = makeBot({
        id: "b2",
        threadId: "t-auto",
        modelSelection: { instanceId: "codex", model: "codex-1" },
        tasks: [
          makeTask({
            threadId: "t-auto",
            modelSelection: { instanceId: "computer", model: "box-1" },
            surface: "cloud",
            surfaceSource: "auto",
          }),
          makeTask({
            threadId: "t-pin",
            modelSelection: { instanceId: "computer", model: "box-1" },
            surface: "cloud",
            surfaceSource: "user",
          }),
        ],
      });

      const { changes, moves } = planRetireInstances(
        [bot],
        removed,
        replacement,
        { driverKind: "mistral", canWorkOnCloud: false, keepCloud: () => true },
        (botId, threadId) => projectBot([bot], botId, threadId),
      );

      expect(changes).toHaveLength(1);
      expect(changes[0]!.tasks[0]).toMatchObject({
        surface: undefined,
        surfaceSource: undefined,
        modelSelection: replacement,
      });
      expect(changes[0]!.tasks[1]).toMatchObject({
        modelSelection: replacement,
      });
      expect(moves).toEqual([
        { botId: "b2", threadId: "t-auto", scope: "conversation", cloud: false, noComputer: "auto", askNow: false },
        { botId: "b2", threadId: "t-pin", scope: "conversation", cloud: false, noComputer: "pin", askNow: false },
      ]);
    });

    it("returns empty changes and moves when no bot or task references retired instance IDs", () => {
      const bot = makeBot({ id: "b3" });
      const { changes, moves } = planRetireInstances(
        [bot],
        removed,
        replacement,
        { driverKind: "claudeAgent", canWorkOnCloud: true, keepCloud: () => false },
        (botId, threadId) => projectBot([bot], botId, threadId),
      );
      expect(changes).toEqual([]);
      expect(moves).toEqual([]);
    });
  });
});
