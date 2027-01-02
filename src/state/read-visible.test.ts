import { afterEach, expect, it, vi } from "vitest";
import { ownChatWaitEnded } from "@/lib/chat-popout";
import { markVisibleBotThreadsRead, markVisibleGroupThreadsRead, openedBySelect } from "./read-visible";
import type { AppState, BotAnnouncement, Group } from "./store";

afterEach(() => vi.unstubAllGlobals());

it("a select opens a chat's own window's chat alone until that chat is on screen, and any thread elsewhere", () => {
  const own = { thread: "side", bot: "bot" };
  expect(openedBySelect("main", own)).toBeUndefined();
  expect(openedBySelect("side", own)).toBe("side");
  expect(openedBySelect(undefined, own)).toBeUndefined();
  expect(openedBySelect("main", null)).toBe("main");
  ownChatWaitEnded();
  expect(openedBySelect("main", own)).toBe("main");
});

it("marks both visible bot threads read while leaving a hidden task unread", () => {
  const bot = { id: "bot", unread: true, tasks: [
    { threadId: "main", unread: true, updatedAt: 10 }, { threadId: "fork", unread: true, updatedAt: 20 }, { threadId: "hidden", unread: true },
  ] } as unknown as BotAnnouncement;
  const state = { selectedId: "bot", activeView: "chat", bots: [{ id: "bot", threadId: "main" }],
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork" } } as unknown as AppState;
  const read: Array<[string, number]> = [];
  markVisibleBotThreadsRead(state, bot, true, (_path, threadId, updatedAt) => read.push([threadId, updatedAt]));
  expect(read).toEqual([["main", 10], ["fork", 20]]);
  expect(bot.tasks?.map((task) => task.unread)).toEqual([false, false, true]);
  expect(bot.unread).toBe(true);
});

it("marks the main room and its open fork read", () => {
  const group = { id: "room", unread: true, tasks: [
    { threadId: "main", unread: true }, { threadId: "fork", unread: true }, { threadId: "hidden", unread: true },
  ] } as Partial<Group> & { id: string };
  const state = { selectedId: "room", activeView: "chat", groups: [{ id: "room", threadId: "main" }],
    forkPanel: { kind: "group", ownerId: "room", threadId: "fork" } } as unknown as AppState;
  const read: string[] = [];
  markVisibleGroupThreadsRead(state, group, true, (_path, threadId) => read.push(threadId));
  expect(read).toEqual(["main", "fork"]);
  expect(group.tasks?.map((task) => task.unread)).toEqual([false, false, true]);
  expect(group.unread).toBe(true);
});

it("does not auto-read a thread present in manualUnreadThreads", () => {
  const bot = { id: "bot", unread: true, tasks: [
    { threadId: "main", unread: true, updatedAt: 10 },
    { threadId: "fork", unread: true, updatedAt: 20 },
  ] } as unknown as BotAnnouncement;
  const state = {
    selectedId: "bot",
    activeView: "chat",
    bots: [{ id: "bot", threadId: "main" }],
    forkPanel: { kind: "bot", ownerId: "bot", threadId: "fork" },
    manualUnreadThreads: { main: true },
  } as unknown as AppState;
  const read: string[] = [];
  markVisibleBotThreadsRead(state, bot, true, (_path, threadId) => read.push(threadId));
  expect(read).toEqual(["fork"]);
  expect(bot.tasks?.map((task) => task.unread)).toEqual([true, false]);
  expect(bot.unread).toBe(true);
});

it("keeps a manually unread room thread unread on passive visible reads", () => {
  const group = { id: "room", unread: true, tasks: [
    { threadId: "main", unread: true, manualUnread: true }, { threadId: "fork", unread: true },
  ] } as Partial<Group> & { id: string };
  const state = { selectedId: "room", activeView: "chat", groups: [{ id: "room", threadId: "main" }],
    forkPanel: { kind: "group", ownerId: "room", threadId: "fork" } } as unknown as AppState;
  const read: Array<[string, string | undefined]> = [];
  markVisibleGroupThreadsRead(state, group, true, (_path, threadId, _updatedAt, reason) => read.push([threadId, reason]));
  expect(read).toEqual([["fork", "seen"]]);
  expect(group.tasks?.map((task) => task.unread)).toEqual([true, false]);
  expect(group.unread).toBe(true);
});
