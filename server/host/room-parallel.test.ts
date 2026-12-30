import { describe, expect, it, vi } from "vitest";
import { GuestDrivenTurns, ParallelRoomSlots, parallelRoomThreadId, prunePendingCommandRules, releaseIdleParallelSlots, runParallelRoomRound, shouldRunParallelRoomRound } from "./room-parallel.ts";
import type { RoomSpeaker } from "./room-speaker.ts";
import type { BotRecord, Store } from "../store.ts";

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

  it("falls back to sequential room rounds when a spend budget, pointed page pick, or batch handoff is active", () => {
    const base = { dm: false, responderCount: 2, turnsPerMember: 1, parallelEnabled: true, hasSpendBudget: false, hasPointedPick: false };
    expect(shouldRunParallelRoomRound(base)).toBe(true);
    expect(shouldRunParallelRoomRound({ ...base, hasSpendBudget: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, hasPointedPick: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, hasBatchHandoff: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, dm: true })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, responderCount: 1 })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, turnsPerMember: 2 })).toBe(false);
    expect(shouldRunParallelRoomRound({ ...base, parallelEnabled: false })).toBe(false);
  });

  it("enforces room reply caps, releases member locks on cap refusal, and forwards triggerReply in deferred follow-ups", async () => {
    const botA = { id: "bot-a", name: "Alpha" } as BotRecord;
    const botB = { id: "bot-b", name: "Beta" } as BotRecord;
    const botC = { id: "bot-c", name: "Gamma" } as BotRecord;
    const botD = { id: "bot-d", name: "Delta" } as BotRecord;
    const bots = [botA, botB, botC, botD];
    const group = { id: "g1", name: "Ops", memberIds: bots.map((b) => b.id), threadId: "room-t1" };
    const store = {
      bots,
      group: (id: string) => (id === group.id ? group : undefined),
      bot: (id: string) => bots.find((b) => b.id === id),
      appendMessage: vi.fn(),
    } as unknown as Store;

    let remaining = 1;
    const released: Array<{ botId: string; threadId: string }> = [];
    const seenHop1: Array<{ botId: string; triggerReply?: { botId: string; turnId?: string } }> = [];
    const runMember = vi.fn(async (args: {
      botId: string;
      hop: number;
      deferredFollowups?: Array<{ botId: string; replyText: string; providerTurnId?: string; handsSkills: boolean }>;
      triggerReply?: { botId: string; turnId?: string };
    }) => {
      if (args.hop === 0 && args.botId === "bot-a") {
        args.deferredFollowups?.push({ botId: "bot-a", replyText: "@Gamma @Delta check this", providerTurnId: "turn-a", handsSkills: false });
      }
      if (args.hop === 0 && args.botId === "bot-b") {
        args.deferredFollowups?.push({ botId: "bot-b", replyText: "@Delta also check", providerTurnId: "turn-b", handsSkills: false });
      }
      if (args.hop === 1) {
        seenHop1.push({ botId: args.botId, triggerReply: args.triggerReply });
      }
      return true;
    });

    await runParallelRoomRound({
      store,
      slots: new ParallelRoomSlots(),
      hasSpeaker: () => false,
      routedRoomReplies: new Map(),
      threadLanguage: () => "en",
      placesElsewhereMissed: () => [],
      broadcastGroup: vi.fn(),
      waitForMember: vi.fn(async () => "run" as const),
      repliesLeft: () => remaining > 0,
      reserveReply: () => {
        if (remaining <= 0) return false;
        remaining -= 1;
        return true;
      },
      releaseMemberLock: (botId, threadId) => { released.push({ botId, threadId }); },
      expectUsageParent: vi.fn(),
      runMember,
    }, {
      groupId: group.id,
      threadId: group.threadId,
      round: [botA, botB],
      operation: { cancelled: false },
      skillAuthoringClaim: { claimed: false },
    });

    expect(seenHop1).toEqual([
      { botId: "bot-c", triggerReply: { botId: "bot-a", turnId: "turn-a" } },
    ]);

    // When repliesLeft is true before waiting but reserveReply refuses after waiting, the lock must be released.
    const lockReleased: string[] = [];
    const runAfterRefusal = vi.fn(async (args: { hop: number; botId: string; deferredFollowups?: Array<{ botId: string; replyText: string; providerTurnId?: string; handsSkills: boolean }> }) => {
      if (args.hop === 0 && args.botId === "bot-a") {
        args.deferredFollowups?.push({ botId: "bot-a", replyText: "@Gamma check", providerTurnId: "turn-a2", handsSkills: false });
      }
      return true;
    });
    await runParallelRoomRound({
      store,
      slots: new ParallelRoomSlots(),
      hasSpeaker: () => false,
      routedRoomReplies: new Map(),
      threadLanguage: () => "en",
      placesElsewhereMissed: () => [],
      broadcastGroup: vi.fn(),
      waitForMember: vi.fn(async () => "run" as const),
      repliesLeft: () => true,
      reserveReply: () => false,
      releaseMemberLock: (botId) => { lockReleased.push(botId); },
      expectUsageParent: vi.fn(),
      runMember: runAfterRefusal,
    }, {
      groupId: group.id,
      threadId: group.threadId,
      round: [botA, botB],
      operation: { cancelled: false },
      skillAuthoringClaim: { claimed: false },
    });

    expect(lockReleased).toEqual(["bot-c"]);
    expect(runAfterRefusal).toHaveBeenCalledTimes(2);
    expect(released).toEqual([]);
  });
});
