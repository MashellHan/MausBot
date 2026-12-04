import type { RoomSpeaker } from "./room-speaker.ts";

export interface ParallelRoomSlot {
  execThreadId: string;
  groupId: string;
  roomThreadId: string;
  botId: string;
}

const PARALLEL_MARKER = "__room_";

/** Dedicated provider/runtime thread key for one member's turn inside a parallel room round.
 *  Keeps every per-thread engine process and harness map isolated while transcripts, cards, and UI stay on `roomThreadId`. */
export function parallelRoomThreadId(roomThreadId: string, botId: string): string {
  return `${roomThreadId}${PARALLEL_MARKER}${botId}`;
}

export class ParallelRoomSlots {
  private readonly byExec = new Map<string, ParallelRoomSlot>();
  private readonly byRoom = new Map<string, Set<string>>();

  register(groupId: string, roomThreadId: string, botId: string): ParallelRoomSlot {
    const execThreadId = parallelRoomThreadId(roomThreadId, botId);
    const slot: ParallelRoomSlot = { execThreadId, groupId, roomThreadId, botId };
    this.byExec.set(execThreadId, slot);
    const set = this.byRoom.get(roomThreadId) ?? new Set<string>();
    set.add(execThreadId);
    this.byRoom.set(roomThreadId, set);
    return slot;
  }

  release(execThreadId: string): void {
    const slot = this.byExec.get(execThreadId);
    if (!slot) return;
    this.byExec.delete(execThreadId);
    const set = this.byRoom.get(slot.roomThreadId);
    if (set) {
      set.delete(execThreadId);
      if (set.size === 0) this.byRoom.delete(slot.roomThreadId);
    }
  }

  get(execThreadId: string): ParallelRoomSlot | undefined {
    return this.byExec.get(execThreadId);
  }

  /** Maps a parallel execution thread id back to the room's public transcript thread id; unchanged for ordinary threads. */
  roomThreadId(threadId: string): string {
    return this.byExec.get(threadId)?.roomThreadId ?? threadId;
  }

  /** Every active execution thread id belonging to `roomThreadId`, plus `roomThreadId` itself. */
  execThreadIds(roomThreadId: string): string[] {
    const slots = this.byRoom.get(roomThreadId);
    return slots && slots.size > 0 ? [roomThreadId, ...slots] : [roomThreadId];
  }

  /** Every active parallel execution thread id belonging to `roomThreadId` (excluding `roomThreadId` itself). */
  activeSlots(roomThreadId: string): ParallelRoomSlot[] {
    const slots = this.byRoom.get(roomThreadId);
    if (!slots) return [];
    const result: ParallelRoomSlot[] = [];
    for (const execThreadId of slots) {
      const slot = this.byExec.get(execThreadId);
      if (slot) result.push(slot);
    }
    return result;
  }

  /** All speakers currently active on `roomThreadId` (either direct on `roomThreadId` or on one of its parallel slots). */
  speakersOn(roomThreadId: string, speakers: ReadonlyMap<string, RoomSpeaker>): Array<{ execThreadId: string; speaker: RoomSpeaker }> {
    const result: Array<{ execThreadId: string; speaker: RoomSpeaker }> = [];
    const direct = speakers.get(roomThreadId);
    if (direct) result.push({ execThreadId: roomThreadId, speaker: direct });
    for (const slot of this.activeSlots(roomThreadId)) {
      const speaker = speakers.get(slot.execThreadId);
      if (speaker) result.push({ execThreadId: slot.execThreadId, speaker });
    }
    return result;
  }
}
