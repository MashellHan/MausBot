import { describe, expect, it } from "vitest";
import { GuestDrivenTurns, ParallelRoomSlots, parallelRoomThreadId, prunePendingCommandRules, releaseIdleParallelSlots, shouldRunParallelRoomRound } from "./room-parallel.ts";
import type { RoomSpeaker } from "./room-speaker.ts";

describe("ParallelRoomSlots", () => {
  it("maps parallel member slots back to the room thread and lists active speakers", () => {
    const slots = new ParallelRoomSlots();
    const speakers = new Map<string, RoomSpeaker>();
    const a = slots.register("group-1", "room-t1", "bot-a");
    const b = slots.register("group-1", "room-t1", "bot-b");
    expect(a.execThreadId).toBe(parallelRoomThreadId("room-t1", "bot-a"));
    expect(b.execThreadId).toBe(parallelRoomThreadId("room-t1", "bot-b"));
    expect(slots.roomThreadId(a.execThreadId)).toBe("room-t1");
    expect(slots.roomThreadId("ordinary-thread")).toBe("ordinary-thread");
    expect(slots.execThreadIds("room-t1")).toEqual(["room-t1", a.execThreadId, b.execThreadId]);

    speakers.set(a.execThreadId, { botId: "bot-a", name: "Alpha", color: "blue" });
    speakers.set(b.execThreadId, { botId: "bot-b", name: "Beta", color: "green" });
    expect(slots.speakersOn("room-t1", speakers).map((entry) => entry.speaker.botId)).toEqual(["bot-a", "bot-b"]);

    slots.release(a.execThreadId);
    expect(slots.roomThreadId(a.execThreadId)).toBe(a.execThreadId);
    expect(slots.execThreadIds("room-t1")).toEqual(["room-t1", b.execThreadId]);
    expect(slots.speakersOn("room-t1", speakers).map((entry) => entry.speaker.botId)).toEqual(["bot-b"]);

    slots.release(b.execThreadId);
    expect(slots.execThreadIds("room-t1")).toEqual(["room-t1"]);
  });

  it("snapshots every parallel exec thread id before releasing idle slots and preserves active timed-out speakers", () => {
    const slots = new ParallelRoomSlots();
    const speakers = new Map<string, RoomSpeaker>();
    const a = slots.register("group-1", "room-t1", "bot-a");
    const b = slots.register("group-1", "room-t1", "bot-b");
    speakers.set(b.execThreadId, { botId: "bot-b", name: "Beta", color: "green" });

    const seen: string[] = [];
    const execIds = releaseIdleParallelSlots(slots, "room-t1", (id) => speakers.has(id), (id) => seen.push(id));
    expect(execIds).toEqual(["room-t1", a.execThreadId, b.execThreadId]);
    expect(seen).toEqual(["room-t1", a.execThreadId, b.execThreadId]);
    expect(slots.get(a.execThreadId)).toBeUndefined();
    expect(slots.get(b.execThreadId)).toEqual(b);
  });

  it("prunes only the stopped parallel member's pending command rules without wiping a sibling's", () => {
    const aExec = parallelRoomThreadId("room-t1", "bot-a");
    const bExec = parallelRoomThreadId("room-t1", "bot-b");
    const pendingCommandRules = new Map<string, string>([
      ["room-t1:req-a", "rule-a"],
      ["room-t1:req-b", "rule-b"],
      [`${aExec}:req-a2`, "rule-a2"],
    ]);
    const askMessageByRequest = new Map<string, string>([
      [`${aExec}:req-a`, "msg-a"],
      ["room-t1:req-a", "msg-a"],
      [`${bExec}:req-b`, "msg-b"],
      ["room-t1:req-b", "msg-b"],
    ]);

    prunePendingCommandRules(pendingCommandRules, askMessageByRequest, aExec, "room-t1");
    expect([...pendingCommandRules.keys()]).toEqual(["room-t1:req-b"]);
  });

  it("tracks guest-confined generations per member so one parallel turn ending does not unconfine a sibling", () => {
    const guest = new GuestDrivenTurns();
    guest.mark("room-t1", "gen-a");
    guest.mark("room-t1", "gen-b");
    expect(guest.has("room-t1")).toBe(true);
    expect(guest.hasGeneration("room-t1", "gen-a")).toBe(true);
    expect(guest.hasGeneration("room-t1", "gen-b")).toBe(true);

    guest.unmark("room-t1", "gen-a");
    expect(guest.has("room-t1")).toBe(true);
    expect(guest.hasGeneration("room-t1", "gen-a")).toBe(false);
    expect(guest.hasGeneration("room-t1", "gen-b")).toBe(true);

    guest.unmark("room-t1", "gen-b");
    expect(guest.has("room-t1")).toBe(false);
  });

  it("falls back to sequential room rounds when a spend budget or pointed page pick is active", () => {
    const base = { dm: false, responderCount: 2, turnsPerMember: 1, parallelEnabled: true, hasSpendBudget: false, hasPointedPick: false };
    expect(shouldRunParallelRoomRound(base)).toBe(true);
    expect(shouldRunParallelRoomRound({ ...base, hasSpendBudget: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, hasPointedPick: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, dm: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, responderCount: 1 })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, turnsPerMember: 2 })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, parallelEnabled: false })).toBe(false);
  });
});
