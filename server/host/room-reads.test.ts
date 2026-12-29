import { mkdirSync, mkdtempSync, renameSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import type { WireGroup } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { personKey } from "../person-key.ts";
import { createPersonRooms, createRoomReads, roomUnreadFor } from "./room-reads.ts";

vi.mock("../atomic.ts", async (original) => {
  const real = await original<typeof import("../atomic.ts")>();
  return { ...real, writeFileAtomic: vi.fn(real.writeFileAtomic) };
});

const path = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }, { id: "m3", role: "user" }];

it("is unread for a person only while a bot's line follows where they read up to", () => {
  expect(roomUnreadFor(path, "m2", true)).toBe(false);
  expect(roomUnreadFor(path, "m1", false)).toBe(true);
  expect(roomUnreadFor(path, undefined, true), "never opened: the room's own mark").toBe(true);
});

it("counts only a bot's replies, not its tool or status lines", () => {
  const working = [{ id: "m1", role: "user", kind: "text" }, { id: "m2", role: "bot", kind: "activity" }, { id: "m3", role: "bot", kind: "screen" }];
  expect(roomUnreadFor(working, "m1", true)).toBe(false);
  expect(roomUnreadFor([...working, { id: "m4", role: "bot", kind: "text" }], "m1", false)).toBe(true);
});

it("reads a line no longer on the path as read up to the last message at or before it", () => {
  const timed = [{ id: "m1", role: "user", at: 1 }, { id: "m2", role: "bot", at: 2 }, { id: "m4", role: "bot", at: 4 }];
  expect(roomUnreadFor(timed, "edited", true, () => 3), "only the reply after it is unread").toBe(true);
  expect(roomUnreadFor(timed, "edited", true, () => 5)).toBe(false);
  expect(roomUnreadFor(timed, "gone", true, () => undefined), "a line gone from the room reads as read").toBe(false);
});

it("keeps each person's line apart and across a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const reads = createRoomReads(dir);
  reads.read("room", "p_ada", "m2");
  reads.read("room", "p_ada", "fork-reply", "fork");
  expect(reads.readUpTo("room", "p_ada")).toBe("m2");
  expect(reads.readUpTo("room", "p_ben")).toBeUndefined();
  expect(createRoomReads(dir).readUpTo("room", "p_ada")).toBe("m2");
  expect(createRoomReads(dir).readUpTo("room", "p_ada", "fork")).toBe("fork-reply");
  reads.forgetRoom("room");
  expect(createRoomReads(dir).readUpTo("room", "p_ada")).toBeUndefined();
  expect(createRoomReads(dir).readUpTo("room", "p_ada", "fork")).toBeUndefined();
});

it("keeps each person's room fork read line private and separate from the main conversation", () => {
  const reads = createRoomReads(mkdtempSync(join(tmpdir(), "room-fork-reads-")));
  const paths = new Map([
    ["main", [{ id: "main-user", role: "user" }, { id: "main-reply", role: "bot", kind: "text" }]],
    ["fork", [{ id: "fork-user", role: "user" }, { id: "fork-reply", role: "bot", kind: "text" }]],
  ]);
  const group = { id: "room", threadId: "main", unread: true, tasks: [
    { threadId: "main", unread: true, lastReadMessageId: "shared-main" },
    { threadId: "fork", unread: true, lastReadMessageId: "shared-fork" },
  ] } as WireGroup;
  const rooms = createPersonRooms({ reads, store: () => ({
    activePath: (threadId) => paths.get(threadId) ?? [], messagesFor: (threadId) => paths.get(threadId) ?? [], botByThread: () => null,
  }), newestMessageId: (threadId) => paths.get(threadId)?.at(-1)?.id,
  shared: () => false, wireBot: () => null, publicGroupState: () => group, broadcast: () => {},
  });
  reads.read("room", "ada", "main-reply", "main");
  expect(rooms.groupForPerson(group, "ada")).toMatchObject({ unread: true, tasks: [
    { threadId: "main", unread: false, lastReadMessageId: "main-reply" },
    { threadId: "fork", unread: true },
  ] });
  expect(rooms.groupForPerson(group, "ada").tasks?.[1]).not.toHaveProperty("lastReadMessageId");
  reads.read("room", "ada", "fork-reply", "fork");
  expect(rooms.groupForPerson(group, "ada").unread).toBe(false);
  expect(rooms.groupForPerson(group, "ben").unread).toBe(true);
  expect(rooms.groupForPerson(group, "ben").tasks?.[1]).not.toHaveProperty("lastReadMessageId");
});

it("forgets a person's lines in every room, and nobody else's", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const reads = createRoomReads(dir);
  reads.read("a", "p_ada", "m1");
  reads.read("b", "p_ada", "m2");
  reads.read("b", "p_ben", "m3");
  reads.forgetPerson("p_ada");
  const reloaded = createRoomReads(dir);
  expect([reloaded.readUpTo("a", "p_ada"), reloaded.readUpTo("b", "p_ada"), reloaded.readUpTo("b", "p_ben")]).toEqual([undefined, undefined, "m3"]);
});

it("keeps a person's background fork unread after they read the room's main conversation", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-fork-reads-"));
  const reads = createRoomReads(dir);
  const paths = new Map([
    ["main", [{ id: "main-user", role: "user" }, { id: "main-reply", role: "bot" }]],
    ["fork", [{ id: "fork-user", role: "user" }, { id: "fork-reply", role: "bot" }]],
  ]);
  const group = { id: "room", threadId: "main", unread: true, tasks: [
    { threadId: "main", unread: true }, { threadId: "fork", unread: true },
  ] } as WireGroup;
  const rooms = createPersonRooms({ reads, store: () => ({
    activePath: (threadId) => paths.get(threadId) ?? [], messagesFor: (threadId) => paths.get(threadId) ?? [], botByThread: () => null,
  }), newestMessageId: (threadId) => paths.get(threadId)?.at(-1)?.id,
  shared: () => false, wireBot: () => null, publicGroupState: () => group, broadcast: () => {},
  });
  reads.read("room", "ada", "main-reply", "main");
  expect(rooms.groupForPerson(group, "ada")).toMatchObject({ unread: true, tasks: [
    { threadId: "main", unread: false }, { threadId: "fork", unread: true },
  ] });
  reads.read("room", "ada", "fork-reply", "fork");
  expect(rooms.groupForPerson(group, "ada").unread).toBe(false);
  expect(rooms.groupForPerson(group, "ben").unread).toBe(true);
});

it("publishes a room mark and its read line only after they save together", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const file = join(dir, "room-reads.json");
  const reads = createRoomReads(dir);
  const frames: unknown[] = [];
  const rooms = createPersonRooms({
    reads, store: () => ({ activePath: () => path, messagesFor: () => path, botByThread: () => null }),
    shared: () => false, wireBot: () => null, newestMessageId: () => "m3",
    publicGroupState: (room) => room as never, broadcast: (frame) => frames.push(frame),
  });
  const auth = { kind: "session", session: { id: "s1", email: "ada@acme.test" } } as never;
  const room = { id: "g", threadId: "t", tasks: [{ threadId: "t" }], unread: false } as never;
  const current = () => rooms.groupForAuth(auth, room);
  mkdirSync(file);
  expect(() => rooms.personMarkRoom!(auth, room, true)).toThrow();
  expect(current().unread).toBe(false);
  expect(frames).toHaveLength(0);
  rmdirSync(file);
  expect(rooms.personMarkRoom!(auth, room, true)?.unread).toBe(true);
  expect(current().tasks?.[0]?.manualUnread).toBe(true);
  renameSync(file, join(dir, "saved"));
  mkdirSync(file);
  expect(() => rooms.personMarkRoom!(auth, room, false)).toThrow();
  expect(current().unread).toBe(true);
  expect(current().tasks?.[0]?.manualUnread).toBe(true);
  expect(current().lastReadMessageId).toBeUndefined();
  expect(frames).toHaveLength(1);
});

it("reads a bot's shared chat per person, leaves a private chat's one mark alone, and marks unread before the newest reply", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const thread = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }, { id: "m3", role: "user" }, { id: "m4", role: "bot" }];
  const frames: Array<{ person: string }> = [];
  const rooms = createPersonRooms({
    reads: createRoomReads(dir),
    store: () => ({ activePath: () => thread, messagesFor: () => thread, botByThread: () => ({ id: "scout" }) }),
    shared: (threadId) => threadId === "main",
    wireBot: (id) => ({ id }),
    newestMessageId: () => "m4",
    publicGroupState: (room) => room as never,
    broadcast: (_payload, options) => frames.push(options),
  });
  const ada = { kind: "session", session: { id: "s1", email: "ada@acme.test" } } as never;
  const adaKey = personKey({ id: "", email: "ada@acme.test" }), cleoKey = personKey({ id: "", email: "cleo@acme.test" });
  const main = { threadId: "main", unread: true, lastReadMessageId: "m2" };
  expect(rooms.taskForPerson(main, cleoKey), "never read: the chat's own mark, without anyone's read line").toEqual({ threadId: "main", unread: true });
  expect(rooms.personMarkThread!(ada, "main", false)).toBe(true);
  expect(rooms.taskForPerson(main, adaKey)).toEqual({ threadId: "main", unread: false, lastReadMessageId: "m4" });
  expect(rooms.taskForPerson(main, cleoKey).unread).toBe(true);
  expect(frames, "told to Ada's streams alone").toEqual([{ person: adaKey }]);
  expect(rooms.personMarkThread!(ada, "main", true)).toBe(true);
  expect(rooms.taskForPerson(main, adaKey)).toEqual({ threadId: "main", unread: true, lastReadMessageId: "m3" });
  const own = { threadId: "mine", unread: true, lastReadMessageId: "m2" };
  expect(rooms.personMarkThread!(ada, "mine", false), "a private chat keeps its one mark").toBe(false);
  expect(rooms.taskForPerson(own, adaKey)).toBe(own);
});

it("reads a list of a bot's conversations for one person with one save and one frame, and leaves the private chats to the caller", () => {
  const dir = mkdtempSync(join(tmpdir(), "room-reads-"));
  const file = join(dir, "room-reads.json");
  const thread = [{ id: "m1", role: "user" }, { id: "m2", role: "bot" }];
  const frames: Array<{ person: string }> = [];
  const rooms = createPersonRooms({
    reads: createRoomReads(dir),
    store: () => ({ activePath: () => thread, messagesFor: () => thread, botByThread: () => ({ id: "scout" }) }),
    shared: (threadId) => threadId !== "mine",
    wireBot: (id) => ({ id }),
    newestMessageId: () => thread.at(-1)!.id,
    publicGroupState: (room) => room as never,
    broadcast: (_payload, options) => frames.push(options),
  });
  const session = (email: string) => ({ kind: "session", session: { id: "s1", email } }) as never;
  const ada = session("ada@acme.test"), adaKey = personKey({ id: "", email: "ada@acme.test" }), cleoKey = personKey({ id: "", email: "cleo@acme.test" });
  const unread = (person: string) => ["a", "b", "c"].map((threadId) => rooms.taskForPerson({ threadId, unread: true }, person).unread);
  rooms.personMarkThread!(ada, "b", true);
  rooms.personMarkThread!(session("cleo@acme.test"), "c", true);
  const saves = vi.mocked(writeFileAtomic);
  saves.mockClear();
  frames.length = 0;
  expect(rooms.personReadThreads(ada, ["a", "mine", "b", "c"])).toEqual(["mine"]);
  expect(saves, "one save").toHaveBeenCalledTimes(1);
  expect(frames, "one frame, to Ada alone").toEqual([{ person: adaKey }]);
  expect(unread(adaKey)).toEqual([false, false, false]);
  expect(unread(cleoKey)).toEqual([true, true, true]);
  expect(createRoomReads(dir).readUpTo("thread:c", adaKey), "saved").toBe("m2");
  expect(rooms.personReadThreads(ada, ["mine"])).toEqual(["mine"]);
  expect(frames).toHaveLength(1);

  renameSync(file, join(dir, "saved"));
  mkdirSync(file);
  thread.push({ id: "m3", role: "bot" });
  saves.mockClear();
  expect(rooms.personReadThreads(ada, ["a", "mine"]), "a save that fails never leaves a shared one to the mark everyone reads").toEqual(["mine"]);
  expect(saves.mock.results.map((result) => result.type), "it was tried, and failed").toEqual(["throw"]);
});

it("forgets a person's other marks of their own with their read lines", () => {
  const forgotten: string[] = [];
  const reads = createRoomReads(mkdtempSync(join(tmpdir(), "room-reads-")), (person) => forgotten.push(person));
  reads.forgetPerson("p_ada");
  expect(forgotten, "even with no read line of theirs").toEqual(["p_ada"]);
});
