import { describe, expect, it } from "vitest";
import { ParallelRoomSlots, parallelRoomThreadId } from "./room-parallel.ts";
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
});
