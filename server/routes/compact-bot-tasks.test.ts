import { describe, expect, it } from "vitest";

import {
  COMPACT_BOT_TASK_LIMIT,
  compactBotStreamPayload,
  compactBotTasks,
  type CompactableBot,
  type CompactableTask,
} from "./compact-bot-tasks.ts";

function makeTasks(count: number, routine = false): CompactableTask[] {
  return Array.from({ length: count }, (_, index) => ({
    threadId: `${routine ? "routine" : "task"}-${index}`,
    createdAt: 1_000 + index,
    updatedAt: 1_000 + index,
    ...(routine ? { routineRunId: `run-${index}` } : {}),
  }));
}

describe("compactBotTasks", () => {
  it("drops 1,500+ completed historical routineRunId tasks while keeping current, main, pinned, unread, busy, working, and waiting tasks", () => {
    const tasks: CompactableTask[] = [
      { threadId: "main-thread", createdAt: 1, updatedAt: 1 },
      { threadId: "current-thread", routineRunId: "run-current", createdAt: 2, updatedAt: 2 },
      { threadId: "pinned-task", pinned: true, createdAt: 3, updatedAt: 3 },
      { threadId: "pinned-routine", routineRunId: "run-pinned", pinned: true, createdAt: 4, updatedAt: 4 },
      { threadId: "unread-routine", routineRunId: "run-unread", unread: true, createdAt: 5, updatedAt: 5 },
      { threadId: "busy-routine", routineRunId: "run-busy", busy: true, createdAt: 6, updatedAt: 6 },
      { threadId: "working-routine", routineRunId: "run-working", activity: "working", createdAt: 7, updatedAt: 7 },
      { threadId: "waiting-routine", routineRunId: "run-waiting", activity: "waiting-on-you", createdAt: 8, updatedAt: 8 },
      { threadId: "running-routine", routineRunId: "run-running", activity: "running", createdAt: 9, updatedAt: 9 },
      { threadId: "teammate-routine", routineRunId: "run-teammate", waitingForTeammates: true, createdAt: 10, updatedAt: 10 },
      { threadId: "parked-routine", routineRunId: "run-parked", activity: "parked.computer", createdAt: 11, updatedAt: 11 },
      { threadId: "teammate-old-task", waitingForTeammates: true, createdAt: 12, updatedAt: 12 },
      { threadId: "parked-old-task", activity: "parked.computer", createdAt: 13, updatedAt: 13 },
      ...makeTasks(1_550, true),
      ...makeTasks(40, false),
    ];
    const bot: CompactableBot = {
      threadId: "current-thread",
      mainThreadId: "main-thread",
      tasks,
    };

    const compacted = compactBotTasks(bot);
    expect(compacted.tasks).toHaveLength(COMPACT_BOT_TASK_LIMIT);
    const ids = new Set(compacted.tasks!.map((task) => task.threadId));
    for (const required of [
      "main-thread",
      "current-thread",
      "pinned-task",
      "pinned-routine",
      "unread-routine",
      "busy-routine",
      "working-routine",
      "waiting-routine",
      "running-routine",
      "teammate-routine",
      "parked-routine",
      "teammate-old-task",
      "parked-old-task",
    ]) {
      expect(ids.has(required)).toBe(true);
    }
    // Completed historical routine runs are stripped; newest ordinary tasks fill the remaining slots.
    expect(ids.has("routine-0")).toBe(false);
    expect(ids.has("routine-1549")).toBe(false);
    expect(ids.has("task-39")).toBe(true);
    expect(ids.has("task-0")).toBe(false);
  });

  it("returns the original bot reference when no trimming is needed", () => {
    const bot: CompactableBot = {
      threadId: "t-1",
      tasks: [{ threadId: "t-1", createdAt: 1 }],
    };
    expect(compactBotTasks(bot)).toBe(bot);
  });
});

describe("compactBotStreamPayload", () => {
  it("trims whole-bot SSE frames with 1,500+ historical routine tasks while leaving tasksPartial and non-bot frames untouched", () => {
    const wholeFrame = {
      kind: "bot",
      bot: {
        id: "bot-1",
        threadId: "main-1",
        mainThreadId: "main-1",
        tasks: [
          { threadId: "main-1", createdAt: 1, updatedAt: 1 },
          { threadId: "unread-1", unread: true, createdAt: 2, updatedAt: 2 },
          { threadId: "routine-live", routineRunId: "r-live", busy: true, createdAt: 3, updatedAt: 3 },
          ...makeTasks(1_550, true),
        ],
      },
    };

    const trimmed = compactBotStreamPayload(wholeFrame) as { kind: string; bot: { tasks: CompactableTask[] } };
    expect(trimmed).not.toBe(wholeFrame);
    expect(trimmed.bot.tasks.map((task) => task.threadId)).toEqual(["main-1", "unread-1", "routine-live"]);
    expect(JSON.stringify(trimmed).length).toBeLessThan(2_000);

    const partialFrame = {
      kind: "bot",
      tasksPartial: true,
      bot: {
        id: "bot-1",
        threadId: "main-1",
        tasks: [{ threadId: "routine-0", routineRunId: "run-0", createdAt: 1 }],
      },
    };
    expect(compactBotStreamPayload(partialFrame)).toBe(partialFrame);

    const messageFrame = { kind: "message", threadId: "main-1" };
    expect(compactBotStreamPayload(messageFrame)).toBe(messageFrame);
  });
});
