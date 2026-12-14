import { describe, expect, it } from "vitest";
import { initialState, type AppState, type Bot, type Group } from "@/state/store";
import { shownChatIsUnread } from "./shown-chat-unread";

const bot: Bot = {
  id: "reviewer", threadId: "shown", name: "Reviewer", title: "", description: "", notifications: true,
  color: "green", unread: true, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [
    { threadId: "shown", title: "Shown", createdAt: 1, unread: false },
    { threadId: "other", title: "Other", createdAt: 2, unread: true },
  ],
};
const group = { id: "room", threadId: "room-thread", unread: true } as Group;
const state = (patch: Partial<AppState>): AppState => ({ ...initialState, activeView: "chat", bots: [bot], groups: [group], ...patch });

describe("shownChatIsUnread", () => {
  it("follows the shown thread, not the bot's other threads", () => {
    expect(shownChatIsUnread(state({ selectedId: bot.id }))).toBe(false);
    expect(shownChatIsUnread(state({ selectedId: bot.id, bots: [{ ...bot, switchingTo: "other" }] }))).toBe(true);
  });

  it("uses the bot flag for a bot without threads, and the group flag for a room", () => {
    expect(shownChatIsUnread(state({ selectedId: bot.id, bots: [{ ...bot, tasks: undefined }] }))).toBe(true);
    expect(shownChatIsUnread(state({ selectedId: group.id }))).toBe(true);
  });

  it("does not read a background room fork while the main conversation is shown", () => {
    const withFork = { ...group, tasks: [
      { threadId: "room-thread", title: "Main", createdAt: 1, unread: false },
      { threadId: "fork", title: "Fork", createdAt: 2, unread: true },
    ] };
    expect(shownChatIsUnread(state({ selectedId: group.id, groups: [withFork] }))).toBe(false);
  });

  it("is false away from the chat view or with nothing selected", () => {
    expect(shownChatIsUnread(state({ selectedId: group.id, activeView: "routines" }))).toBe(false);
    expect(shownChatIsUnread(state({ selectedId: "" }))).toBe(false);
  });

  it("returns false for manually marked unread threads (including routine fallback) until cleared", () => {
    const unreadShown: Bot = {
      ...bot,
      unread: true,
      tasks: [
        { threadId: "shown", title: "Shown", createdAt: 1, unread: true },
        { threadId: "other", title: "Other", createdAt: 2, unread: false },
      ],
    };
    // Suppressed while shown thread is in manualUnreadThreads
    expect(shownChatIsUnread(state({
      selectedId: bot.id,
      bots: [unreadShown],
      manualUnreadThreads: { shown: true },
    }))).toBe(false);

    // Background reply on a non-manual thread still reports true when switched/shown
    expect(shownChatIsUnread(state({
      selectedId: bot.id,
      bots: [{ ...bot, switchingTo: "other" }],
      manualUnreadThreads: { shown: true },
    }))).toBe(true);

    // Routine fallback: shown is a routineRunId task, fallback visible task is in manualUnreadThreads
    const routineBot: Bot = {
      ...bot,
      threadId: "routine-1",
      unread: true,
      tasks: [
        { threadId: "shown", title: "Shown", createdAt: 1, unread: true },
        { threadId: "routine-1", title: "Routine", createdAt: 2, routineRunId: "r1", unread: true },
      ],
    };
    expect(shownChatIsUnread(state({
      selectedId: bot.id,
      bots: [routineBot],
      manualUnreadThreads: { shown: true },
    }))).toBe(false);

    // Once manualUnreadThreads is cleared, returns true again
    expect(shownChatIsUnread(state({
      selectedId: bot.id,
      bots: [unreadShown],
      manualUnreadThreads: {},
    }))).toBe(true);
  });
});
