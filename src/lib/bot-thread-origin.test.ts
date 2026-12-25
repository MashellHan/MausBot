import { describe, expect, it } from "vitest";

import type { Bot, Task } from "@/state/store";
import { activeBotTask, isSameBotSubagentThread, threadModelOwnership } from "./bot-thread-origin";

const makeBot = (overrides: Partial<Bot> = {}): Bot => ({
  id: "0a053f00-e750-4f24-b026-2c3826811429",
  threadId: "22bfbf12-6e2e-4f4e-a60e-4d51703e2e64",
  mainThreadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
  name: "Scout",
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  messages: [],
  modelSelection: { instanceId: "antigravity", model: "gemini-4-neon", variant: "medium" },
  ...overrides,
});

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  threadId: "22bfbf12-6e2e-4f4e-a60e-4d51703e2e64",
  title: "Width check",
  createdAt: 1,
  ...overrides,
});

describe("isSameBotSubagentThread", () => {
  it("matches a same-bot child worker thread opened with legacy threadId", () => {
    const bot = makeBot();
    const task = makeTask({
      openedBy: {
        botId: bot.id,
        name: bot.name,
        threadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
        at: 1_798_175_457_998,
      },
      followsBotModel: false,
    });
    expect(isSameBotSubagentThread(bot, task)).toBe(true);
  });

  it("matches a same-bot child worker thread opened with start_thread parentThreadId", () => {
    const bot = makeBot();
    const task = makeTask({
      openedBy: {
        botId: bot.id,
        name: bot.name,
        parentThreadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
        at: 1_798_175_457_998,
      },
    });
    expect(isSameBotSubagentThread(bot, task)).toBe(true);
  });

  it("matches peer-namespaced bots using peerBotId", () => {
    const bot = makeBot({
      id: "peer:mini2:0a053f00-e750-4f24-b026-2c3826811429",
      peerId: "mini2",
      peerBotId: "0a053f00-e750-4f24-b026-2c3826811429",
    });
    const task = makeTask({
      openedBy: {
        botId: "0a053f00-e750-4f24-b026-2c3826811429",
        name: bot.name,
        parentThreadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
        at: 100,
      },
    });
    expect(isSameBotSubagentThread(bot, task)).toBe(true);
  });

  it("matches a same-bot burst child thread with a distinct parent threadId", () => {
    const bot = makeBot();
    const task = makeTask({
      openedBy: {
        botId: bot.id,
        name: bot.name,
        threadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
        burstId: "burst-1",
        at: 1_798_175_457_998,
      },
    });
    expect(isSameBotSubagentThread(bot, task)).toBe(true);
  });

  it("matches when parentThreadId is distinct even if threadId equals task.threadId, and keeps reliable openedBy semantics if explicitly pinned as mainThreadId", () => {
    const bot = makeBot({ mainThreadId: "22bfbf12-6e2e-4f4e-a60e-4d51703e2e64" });
    const task = makeTask({
      openedBy: {
        botId: bot.id,
        name: bot.name,
        parentThreadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
        threadId: "22bfbf12-6e2e-4f4e-a60e-4d51703e2e64",
        at: 100,
      },
    });
    expect(isSameBotSubagentThread(bot, task)).toBe(true);
  });

  it("rejects manual chats, normal main threads, routine runs, handoff work, room lanes, delegations, one-shots, cross-bot threads, and ambiguous sources", () => {
    const bot = makeBot();
    const baseOpener = {
      botId: bot.id,
      name: bot.name,
      threadId: "9537fe4c-2031-4221-be9f-4f8d59b8713b",
      at: 100,
    };

    expect(isSameBotSubagentThread(bot, undefined)).toBe(false);
    // Manual / ordinary chat or main thread without openedBy (even if title mentions subagent)
    expect(isSameBotSubagentThread(bot, makeTask({ title: "Subagent work" }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ threadId: bot.mainThreadId!, title: "Main" }))).toBe(false);
    // Routine run
    expect(isSameBotSubagentThread(bot, makeTask({ routineRunId: "run-1", openedBy: baseOpener }))).toBe(false);
    // coordinate_bots work or pair threads
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, kind: "work" } }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, kind: "pair" } }))).toBe(false);
    // Room lane, one-shot, or delegation handoff
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, roomLane: true } }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, oneShot: true } }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, delegationId: "del-1" } }))).toBe(false);
    // Opened by another bot
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, botId: "other-bot" } }))).toBe(false);
    // Missing parent/source threadId (e.g., chief notice / check-work) or self-referential threadId
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { botId: bot.id, name: bot.name, at: 100 } }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { ...baseOpener, threadId: bot.threadId } }))).toBe(false);
    expect(isSameBotSubagentThread(bot, makeTask({ openedBy: { botId: bot.id, name: bot.name, parentThreadId: bot.threadId, at: 100 } }))).toBe(false);
  });
});

describe("threadModelOwnership and activeBotTask", () => {
  it("reports explicit ownership from followsBotModel and returns null when absent", () => {
    expect(threadModelOwnership(makeTask({ followsBotModel: false }))).toBe("own");
    expect(threadModelOwnership(makeTask({ followsBotModel: true }))).toBe("follows-bot");
    expect(threadModelOwnership(makeTask())).toBeNull();
    expect(threadModelOwnership(undefined)).toBeNull();
  });

  it("finds the active task by bot.threadId", () => {
    const task = makeTask();
    const bot = makeBot({ tasks: [makeTask({ threadId: "other" }), task] });
    expect(activeBotTask(bot)).toBe(task);
    expect(activeBotTask(makeBot({ tasks: [makeTask({ threadId: "other" })] }))).toBeUndefined();
  });
});
