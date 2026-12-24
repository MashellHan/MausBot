import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { linkedId } from "../bot-link/protocol.ts";
import type { Coordinator } from "../coordinator.ts";
import type { BotRecord, GroupRecord, Message } from "../store.ts";
import { createLinkedRooms, followRoomMentions, parseRoomWorkThread, reserveRoomReply, roomRepliesLeft, roomWorkThread, type LinkedRoomsDeps, type RoomFollowPorts } from "./bot-link-rooms.ts";

const tempDirs: string[] = [];
const makeTempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), "omb-bot-link-rooms-")); tempDirs.push(dir); return dir; };
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const makeBot = (id: string, name: string, home?: BotRecord["home"]): BotRecord =>
  ({ id, name, color: "blue", threadId: `t-${id}`, resumeCursors: {}, ...(home ? { home } : {}) }) as unknown as BotRecord;
const makeGroup = (id: string, memberIds: string[], dm = false): GroupRecord =>
  ({ id, name: `Room ${id}`, threadId: `gt-${id}`, memberIds, dm, tasks: [] }) as unknown as GroupRecord;

const makeDeps = (dataDir: string, bots: BotRecord[], groups: GroupRecord[]) => {
  const appended: Array<{ threadId: string; message: Omit<Message, "id" | "at"> }> = [];
  const store: LinkedRoomsDeps["store"] = {
    bot: (id) => bots.find((b) => b.id === id) ?? null,
    group: (id) => groups.find((g) => g.id === id),
    groups,
    groupTaskByThread: () => undefined,
    activePath: () => [],
    messagesFor: () => [],
    appendMessage: (threadId, message) => { appended.push({ threadId, message }); return { ...message, id: `m-${appended.length}`, at: appended.length } as Message; },
    markGroupThreadUnread: () => null,
    patchGroup: (id, patch) => { const g = groups.find((c) => c.id === id); if (g && patch.memberIds) g.memberIds = patch.memberIds; return g ?? null; },
  };
  const deps: LinkedRoomsDeps = {
    dataDir,
    store,
    coordinator: () => ({ node: () => undefined, active: () => [] }) as unknown as Coordinator,
    on: () => true,
    linked: () => true,
    online: () => true,
    linkedBots: () => [],
    selfName: () => "Home",
    wanted: () => {},
    personName: () => "Alex",
    line: (_t, key, params) => `${key}:${params.bots ?? params.bot ?? ""}@${params.place ?? ""}`,
    window: () => ({ lines: [], order: [], readable: [] }),
  };
  return { deps, appended };
};

describe("roomWorkThread and parseRoomWorkThread", () => {
  it("round-trips valid linked room thread ids and returns null for malformed ids", () => {
    const linked = linkedId("0123abcd", "bot-1");
    expect(parseRoomWorkThread(roomWorkThread(linked, "group-7", "thread-9"))).toEqual({ linked, groupId: "group-7", threadId: "thread-9" });
    for (const bad of ["plain-thread", "link-123-bot:room:g1:t1", "link-0123abcd-:room:g1:t1", "link-0123abcd-bot:other:g1:t1", "link-0123abcd-bot:room::t1"]) {
      expect(parseRoomWorkThread(bad)).toBeNull();
    }
  });
});

describe("room reply budget cap", () => {
  it("allows 12 reservations per operation, refuses the 13th, and isolates operations", () => {
    const opA = {}, opB = {};
    for (let i = 0; i < 12; i++) { expect(roomRepliesLeft(opA)).toBe(true); expect(reserveRoomReply(opA)).toBe(true); }
    expect(roomRepliesLeft(opA)).toBe(false);
    expect(reserveRoomReply(opA)).toBe(false);
    expect(roomRepliesLeft(opB)).toBe(true);
    expect(reserveRoomReply(opB)).toBe(true);
  });
});

describe("followRoomMentions", () => {
  type Op = { id: string; cancelled: boolean };
  const speaker = makeBot("speaker", "Speaker"), m1 = makeBot("m1", "M1"), m2 = makeBot("m2", "M2"), m3 = makeBot("m3", "M3");
  const makePorts = (overrides: Partial<RoomFollowPorts<Op>> = {}) => {
    const runs: Array<{ botId: string; hop: number; spoken: string[] }> = [], finishes: string[] = [];
    const begins = vi.fn((_g: string, _t: string, _ids: string[], _s: BotRecord, id: string): Op => ({ id, cancelled: false }));
    const queue = new Map<string, Promise<void>>();
    const ports: RoomFollowPorts<Op> = {
      members: () => [speaker, m1, m2, m3],
      mentioned: (text, candidates) => candidates.filter((c) => text.includes(`@${c.name}`)),
      begin: begins,
      finish: (_g, op) => finishes.push(op.id),
      queue,
      wait: async () => "run",
      run: async (_g, _t, botId, hop, spoken) => { runs.push({ botId, hop, spoken: [...spoken] }); return true; },
      ...overrides,
    };
    return { ports, runs, finishes, begins, queue };
  };

  it("ignores self-mentions, empty mentions, and exhausted budgets", () => {
    const { ports, begins } = makePorts();
    const follow = followRoomMentions(ports);
    follow("g1", "t1", speaker, "@Speaker", 0, [{ id: "r1", left: 3 }], "src-1");
    follow("g1", "t1", speaker, "@M1", 0, [{ id: "r1", left: 0 }], "src-2");
    expect(begins).not.toHaveBeenCalled();
  });

  it("obeys skip and stop wait verdicts without consuming budget on skipped members", async () => {
    const roots = [{ id: "r1", left: 5 }];
    const { ports, runs, finishes, queue } = makePorts({ wait: async (_op, _t, bot) => (bot.id === "m1" ? "skip" : bot.id === "m2" ? "run" : "stop") });
    followRoomMentions(ports)("g1", "t1", speaker, "@M1 @M2 @M3", 1, roots, "src-1");
    await queue.get("t1");
    expect(runs).toEqual([{ botId: "m2", hop: 2, spoken: ["speaker"] }]);
    expect(roots[0]!.left).toBe(4);
    expect(finishes).toEqual(["src-1"]);
  });

  it("stops on cancellation or false run, shares roots across hops, and calls finish in finally", async () => {
    const c = makePorts({ wait: async (op, _t, bot) => { if (bot.id === "m2") op.cancelled = true; return "run"; } });
    followRoomMentions(c.ports)("g1", "t1", speaker, "@M1 @M2 @M3", 0, [{ id: "r0", left: 4 }], "op-cancel");
    await c.queue.get("t1");
    expect(c.runs.map((r) => r.botId)).toEqual(["m1"]);
    expect(c.finishes).toEqual(["op-cancel"]);

    const roots = [{ id: "r1", left: 3 }];
    const ch = makePorts({ run: async (_g, _t, botId, hop, spoken) => { ch.runs.push({ botId, hop, spoken: [...spoken] }); return botId !== "m1"; } });
    const followChain = followRoomMentions(ch.ports);
    followChain("g1", "t2", speaker, "@M1 @M2", 2, roots, "op-false");
    followChain("g1", "t2", speaker, "@M3", 3, roots, "op-next");
    await ch.queue.get("t2");
    expect(ch.runs).toEqual([{ botId: "m1", hop: 3, spoken: ["speaker"] }, { botId: "m3", hop: 4, spoken: ["speaker"] }]);
    expect(roots[0]!.left).toBe(1);
    expect(ch.finishes).toEqual(["op-false", "op-next"]);

    const er = makePorts({ run: async () => { throw new Error("boom"); } });
    followRoomMentions(er.ports)("g1", "t3", speaker, "@M1", 0, [{ id: "r2", left: 2 }], "op-err");
    await er.queue.get("t3");
    expect(er.finishes).toEqual(["op-err"]);
  });
});

describe("createLinkedRooms", () => {
  it("falls back cleanly when bot-link-rooms.json is missing or corrupted", () => {
    expect(createLinkedRooms(makeDeps(makeTempDir(), [], []).deps).any()).toBe(false);
    const corruptDir = makeTempDir();
    writeFileSync(join(corruptDir, "bot-link-rooms.json"), "{not-valid-json");
    const rooms = createLinkedRooms(makeDeps(corruptDir, [], []).deps);
    expect(rooms.any()).toBe(false);
    expect(rooms.absent()).toEqual([]);
  });

  it("maps far members to ok/off/missing for non-DM rooms and returns [] for DMs", () => {
    const okId = linkedId("1111aaaa", "b1"), missingId = linkedId("1111aaaa", "b2"), offId = linkedId("2222bbbb", "b3");
    const bots = [makeBot(okId, "Alpha", { place: "p1", placeName: "Cloud", botId: "b1" }), makeBot(missingId, "Beta", { place: "p1", placeName: "Cloud", botId: "b2", gone: "missing" })];
    const rooms = createLinkedRooms(makeDeps(makeTempDir(), bots, []).deps);
    expect(rooms.far({ dm: true, memberIds: [okId, missingId] })).toEqual([]);
    expect(rooms.far({ dm: false, memberIds: ["local", okId, missingId, offId] })).toEqual([
      { id: okId, name: "Alpha", place: "Cloud", state: "ok" },
      { id: missingId, name: "Beta", place: "Cloud", state: "missing" },
      { id: offId, name: "Teammate", place: "", state: "off" },
    ]);
  });

  it("removes only the expired peer from non-DM rooms, posts once per room, and cleans persisted state", () => {
    const dir = makeTempDir(), peerBot = linkedId("aaaa1111", "b1"), otherBot = linkedId("bbbb2222", "b2");
    const room1 = makeGroup("r1", ["local", peerBot, otherBot]), room2 = makeGroup("r2", ["local"]), dmRoom = makeGroup("dm1", [peerBot], true);
    const bots = [makeBot(peerBot, "PeerBot", { place: "p1", placeName: "Mac", botId: "b1" }), makeBot(otherBot, "OtherBot", { place: "p2", placeName: "Cloud", botId: "b2" })];
    const file = join(dir, "bot-link-rooms.json");
    writeFileSync(file, JSON.stringify({
      v: 1,
      members: { [peerBot]: { name: "PeerBot", place: "aaaa1111", placeName: "Mac", botId: "b1" }, [otherBot]: { name: "OtherBot", place: "bbbb2222", placeName: "Cloud", botId: "b2" } },
      seats: { [roomWorkThread(peerBot, "r1", "gt-r1")]: { through: "m1", at: 100 } },
      turns: {},
    }));
    const { deps, appended } = makeDeps(dir, bots, [room1, room2, dmRoom]);
    const rooms = createLinkedRooms(deps);
    rooms.expired("aaaa1111", "Mac");
    expect(room1.memberIds).toEqual(["local", otherBot]);
    expect(room2.memberIds).toEqual(["local"]);
    expect(dmRoom.memberIds).toEqual([peerBot]);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.threadId).toBe("gt-r1");
    expect(appended[0]?.message.tool?.name).toBe("server.rooms.linkedEnded:PeerBot@Mac");
    const persisted = JSON.parse(readFileSync(file, "utf8")) as { members: Record<string, unknown>; seats: Record<string, unknown> };
    expect(Object.keys(persisted.members)).toEqual([otherBot]);
    expect(persisted.seats).toEqual({});
    rooms.expired("bbbb2222", "Cloud");
    expect(existsSync(file)).toBe(false);
  });
});
