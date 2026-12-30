import { mentionedBots, roomResponders, type BotRecord, type GroupRecord, type Message, type Store } from "../store.ts";
import type { RoomRoundLine } from "./room-jobs.ts";
import type { RoomSpeaker } from "./room-speaker.ts";

export type RoutedBy = NonNullable<Message["routedBy"]>;
import { handRoomSkills, type RoomSkillsClaim } from "../agents-turn.ts";
import { noteGroupTurn, turnsSince } from "../room-round-turns.ts";
import { unreachedMentionLines } from "../same-name-mentions.ts";
import { peerName, reachablePeers } from "../peer-roster.ts";
import { applyHoldDirective, classifyHoldDirective, heldMemberLine, rememberHeldMessage } from "../room-holds.ts";
import { escapeNotes } from "../peer-provenance.ts";
import { lineNote } from "../provenance-label.ts";
import { speakerOf, transcriptText, type PersonName } from "../replies.ts";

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

export interface DeferredRoomFollowup {
  botId: string;
  replyText: string;
  providerTurnId?: string;
  handsSkills: boolean;
}

export interface ParallelRoundRunnerDeps {
  store: Store;
  slots: ParallelRoomSlots;
  hasSpeaker: (execThreadId: string) => boolean;
  routedRoomReplies: Map<string, { botId: string; routedBy: RoutedBy }>;
  threadLanguage: (threadId: string) => string | undefined;
  placesElsewhereMissed: (text: string, bots: readonly BotRecord[]) => string[];
  broadcastGroup: (groupId: string) => void;
  waitForMember: (operation: { cancelled: boolean }, threadId: string, bot: BotRecord, lockThreadId?: string) => Promise<"run" | "skip" | "stop">;
  repliesLeft?: (operation: { cancelled: boolean }) => boolean;
  reserveReply?: (operation: { cancelled: boolean }) => boolean;
  releaseMemberLock?: (botId: string, threadId: string) => void;
  expectUsageParent: (threadId: string, turnId: string) => void;
  runMember: (args: {
    groupId: string;
    threadId: string;
    botId: string;
    hop: number;
    spoken: Set<string>;
    skillAuthoringClaim: RoomSkillsClaim;
    execThreadId?: string;
    deferredFollowups?: DeferredRoomFollowup[];
    triggerReply?: { botId: string; turnId?: string };
  }) => Promise<boolean>;
}

/** Parallel room rounds run concurrently unless a monthly spend cap, a multi-page pointed pick, or a two-bot batch handoff requires ordered per-member execution. */
export function shouldRunParallelRoomRound(options: {
  dm?: boolean;
  responderCount: number;
  turnsPerMember: number;
  parallelEnabled: boolean;
  hasSpendBudget: boolean;
  hasPointedPick: boolean;
  hasBatchHandoff?: boolean;
}): boolean {
  return !options.dm && options.responderCount > 1 && options.turnsPerMember === 1
    && options.parallelEnabled && !options.hasSpendBudget && !options.hasPointedPick && !options.hasBatchHandoff;
}

/** Runs a single-pass multi-responder room round concurrently, then dispatches deferred follow-up @mentions. */
export async function runParallelRoomRound(
  deps: ParallelRoundRunnerDeps,
  args: {
    groupId: string;
    threadId: string;
    round: BotRecord[];
    routedBy?: RoutedBy;
    operation: { cancelled: boolean; line?: RoomRoundLine };
    skillAuthoringClaim: RoomSkillsClaim;
  },
): Promise<void> {
  const { store, slots, routedRoomReplies } = deps;
  const { groupId, threadId, round, routedBy, operation, skillAuthoringClaim } = args;
  const spoken = new Set<string>();
  const active = new Set<string>();
  const pending = new Set<string>(round.map((responder) => responder.id));
  const publishParallelLine = () => {
    operation.line = active.size || pending.size
      ? { active: [...active], pending: [...pending], parallel: true }
      : undefined;
    deps.broadcastGroup(groupId);
  };
  publishParallelLine();
  const deferredFollowups: DeferredRoomFollowup[] = [];
  await Promise.all(round.map(async (responder) => {
    if (operation.cancelled) {
      pending.delete(responder.id);
      publishParallelLine();
      return;
    }
    const slot = slots.register(groupId, threadId, responder.id);
    const verdict = await deps.waitForMember(operation, threadId, responder, slot.execThreadId);
    pending.delete(responder.id);
    if (verdict !== "run") {
      slots.release(slot.execThreadId);
      if (verdict === "skip") spoken.add(responder.id);
      publishParallelLine();
      return;
    }
    active.add(responder.id);
    publishParallelLine();
    const stamp = routedBy ? { botId: responder.id, routedBy } : undefined;
    if (stamp) routedRoomReplies.set(slot.execThreadId, stamp);
    try {
      await deps.runMember({
        groupId, threadId, botId: responder.id, hop: 0, spoken, skillAuthoringClaim,
        execThreadId: slot.execThreadId, deferredFollowups,
      });
    } finally {
      if (stamp && routedRoomReplies.get(slot.execThreadId) === stamp) routedRoomReplies.delete(slot.execThreadId);
      // Leave the slot alive while timed_out/stalled delayed cleanup still owns the speaker.
      if (!deps.hasSpeaker(slot.execThreadId)) slots.release(slot.execThreadId);
      active.delete(responder.id);
      publishParallelLine();
    }
  }));
  operation.line = undefined;
  for (const item of deferredFollowups) {
    if (operation.cancelled) break;
    const currentGroup = store.group(groupId);
    const bot = store.bot(item.botId);
    if (!currentGroup || !bot) continue;
    const peers = currentGroup.memberIds
      .map((id) => store.bot(id))
      .filter((b): b is NonNullable<typeof b> => Boolean(b) && b!.id !== bot.id);
    const missed = unreachedMentionLines(
      item.replyText, peers,
      reachablePeers(store.bots, bot).filter((peer) => !currentGroup.memberIds.includes(peer.id)), deps.threadLanguage(threadId),
    );
    for (const line of deps.placesElsewhereMissed(item.replyText, store.bots)) {
      store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: line, ok: false } });
    }
    for (const line of missed) {
      store.appendMessage(threadId, { role: "bot", kind: "activity", tool: { name: line, ok: false } });
    }
    const spokeBeforeReply = new Set(spoken), answeredSince = turnsSince(spoken);
    const named = new Set(mentionedBots(item.replyText, peers).map((member) => member.id));
    const nextResponders = roomResponders(item.replyText, peers, { kind: "mentions" });
    const withdrawSkills = item.handsSkills ? handRoomSkills(skillAuthoringClaim, nextResponders.map((next) => next.id)) : undefined;
    try {
      for (const next of nextResponders) {
        if (operation.cancelled) break;
        if (deps.repliesLeft && !deps.repliesLeft(operation)) break;
        if (spokeBeforeReply.has(next.id) ? answeredSince(next.id) > 0 || !named.has(next.id) : spoken.has(next.id)) continue;
        const verdict = await deps.waitForMember(operation, threadId, next);
        if (verdict === "stop") break;
        if (verdict === "skip") { noteGroupTurn(spoken, next.id); continue; }
        if (deps.reserveReply && !deps.reserveReply(operation)) {
          deps.releaseMemberLock?.(next.id, threadId);
          break;
        }
        if (item.providerTurnId) deps.expectUsageParent(threadId, item.providerTurnId);
        if (!(await deps.runMember({
          groupId, threadId, botId: next.id, hop: 1, spoken, skillAuthoringClaim,
          triggerReply: { botId: item.botId, turnId: item.providerTurnId },
        }))) break;
      }
    } finally {
      withdrawSkills?.();
    }
  }
}

export interface RoomHoldsHostDeps {
  store: Store;
  slots: ParallelRoomSlots;
  groupSpeakers: ReadonlyMap<string, RoomSpeaker>;
  heldInterrupts: Set<string>;
  threadLanguage: (threadId: string) => string | undefined;
  interruptExecThread: (bot: BotRecord, execThreadId: string) => Promise<void>;
  closeOpenApprovals: (execThreadId: string) => void;
}

export function createRoomHoldsHost(deps: RoomHoldsHostDeps) {
  const { store, slots, groupSpeakers, heldInterrupts } = deps;
  const roomHeld = (group: GroupRecord | null | undefined, botId: string): boolean => Boolean(group && !group.dm && group.holds?.[botId]);
  const roomThreadIds = (group: GroupRecord): string[] =>
    [...new Set([group.threadId, ...(group.dm ? [] : store.groupTasks(group.id).map((task) => task.threadId))])];
  const latestRoomTextId = (threadId: string): string | undefined =>
    store.activePath(threadId).findLast((message) => message.kind === "text" && Boolean(message.text))?.id;

  const noteHeldSkip = (groupId: string, threadId: string, bot: BotRecord, messageId: string | undefined): void => {
    const group = store.group(groupId);
    const hold = group?.holds?.[bot.id];
    if (!group || !hold) return;
    const heldMessages = messageId
      ? rememberHeldMessage(group.heldMessages, bot.id, { threadId, messageId })
      : group.heldMessages;
    store.patchGroup(groupId, {
      ...(heldMessages !== group.heldMessages ? { heldMessages } : {}),
      ...(hold.noted ? {} : { holds: { ...group.holds, [bot.id]: { ...hold, noted: true } } }),
    });
    if (hold.noted) return;
    store.appendMessage(threadId, {
      role: "bot", kind: "activity",
      from: { botId: bot.id, name: bot.name, color: bot.color },
      tool: { name: heldMemberLine(bot.name, deps.threadLanguage(threadId)), ok: false },
    });
  };

  const interruptHeldMember = async (groupId: string, botId: string): Promise<void> => {
    const group = store.group(groupId);
    const bot = store.bot(botId);
    if (!group || !bot) return;
    for (const roomThreadId of roomThreadIds(group)) {
      for (const execThreadId of slots.execThreadIds(roomThreadId)) {
        if (groupSpeakers.get(execThreadId)?.botId !== botId) continue;
        heldInterrupts.add(`${execThreadId}:${botId}`);
        await deps.interruptExecThread(bot, execThreadId);
        deps.closeOpenApprovals(execThreadId);
      }
    }
  };

  const applyRoomHoldsFromMessage = (groupId: string, text: string, mentions?: readonly string[]): void => {
    const group = store.group(groupId);
    if (!group || group.dm) return;
    const members = group.memberIds.map((id) => store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot) && !bot!.hidden);
    const mentioned = mentionedBots(text, members, mentions).map((bot) => bot.id);
    const change = applyHoldDirective(group.holds, classifyHoldDirective(text, mentioned), members.map((bot) => bot.id), Date.now());
    if (!change.held.length && !change.released.length) return;
    store.patchGroup(groupId, { holds: change.holds });
    for (const botId of change.held) void interruptHeldMember(groupId, botId);
  };

  const setRoomHold = (groupId: string, botId: string, held: boolean): GroupRecord | null => {
    const group = store.group(groupId);
    if (!group || group.dm || !group.memberIds.includes(botId)) return null;
    const directive = held
      ? { hold: [botId], holdAll: false, release: [], releaseAll: false }
      : { hold: [], holdAll: false, release: [botId], releaseAll: false };
    const change = applyHoldDirective(group.holds, directive, group.memberIds, Date.now());
    if (change.held.length || change.released.length) store.patchGroup(groupId, { holds: change.holds });
    if (held) void interruptHeldMember(groupId, botId);
    return store.group(groupId) ?? null;
  };

  const heldReplayFor = (groupId: string, threadId: string, botId: string, userName: PersonName, roomContext: string): { block: string; messageIds: string[] } => {
    const entries = (store.group(groupId)?.heldMessages?.[botId] ?? []).filter((entry) => entry.threadId === threadId);
    if (!entries.length) return { block: "", messageIds: [] };
    const messages = store.messagesFor(threadId);
    const byId = new Map<string, Message>(messages.map((message) => [message.id, message]));
    const lines = entries.flatMap((entry) => {
      const message = byId.get(entry.messageId);
      if (!message?.text) return [];
      const speaker = message.role === "user" ? speakerOf(userName, message) : message.from ? peerName(message.from.name) : "Bot";
      const heldNote = lineNote(message, { shared: false, name: () => speaker });
      const line = `${heldNote ? `${heldNote}\n` : ""}${speaker}: ${escapeNotes(transcriptText(message, byId, userName)).slice(0, 1_000)}`;
      return roomContext.includes(line) ? [`${speaker}: (in the conversation above) ${escapeNotes(message.text).slice(0, 120)}`] : [line];
    });
    return {
      block: lines.length
        ? `\n\nYou were stopped (held) in this room and have just been brought back. While you were held, these messages were addressed to you:\n${lines.join("\n")}`
        : "",
      messageIds: entries.map((entry) => entry.messageId),
    };
  };

  const clearHeldReplay = (groupId: string, botId: string, messageIds: readonly string[]): void => {
    if (!messageIds.length) return;
    const group = store.group(groupId);
    const current = group?.heldMessages?.[botId];
    if (!group || !current) return;
    const remaining = current.filter((entry) => !messageIds.includes(entry.messageId));
    const heldMessages = { ...group.heldMessages };
    if (remaining.length) heldMessages[botId] = remaining;
    else delete heldMessages[botId];
    store.patchGroup(groupId, { heldMessages });
  };

  return { roomHeld, roomThreadIds, latestRoomTextId, noteHeldSkip, interruptHeldMember, applyRoomHoldsFromMessage, setRoomHold, heldReplayFor, clearHeldReplay };
}

/** Tracks active guest-confined turn generations per thread so parallel room turns do not overwrite or clear each other. */
export class GuestDrivenTurns {
  private readonly generations = new Map<string, Set<string>>();

  has(threadId: string): boolean {
    return (this.generations.get(threadId)?.size ?? 0) > 0;
  }

  hasGeneration(threadId: string, generation: string): boolean {
    return this.generations.get(threadId)?.has(generation) === true;
  }

  mark(threadId: string, generation: string): void {
    const set = this.generations.get(threadId) ?? new Set<string>();
    set.add(generation);
    this.generations.set(threadId, set);
  }

  unmark(threadId: string, generation: string): void {
    const set = this.generations.get(threadId);
    if (!set) return;
    set.delete(generation);
    if (set.size === 0) this.generations.delete(threadId);
  }

  clear(threadId: string): void {
    this.generations.delete(threadId);
  }
}

/** Removes pending command rules for `threadId` while leaving sibling parallel members' rules on the same room thread intact. */
export function prunePendingCommandRules(
  pendingCommandRules: Map<string, unknown>,
  askMessageByRequest: ReadonlyMap<string, unknown>,
  threadId: string,
  roomThreadId: string,
): void {
  for (const key of pendingCommandRules.keys()) {
    if (threadId !== roomThreadId) {
      if (key.startsWith(`${threadId}:`) || (key.startsWith(`${roomThreadId}:`) && askMessageByRequest.has(`${threadId}:${key.slice(roomThreadId.length + 1)}`))) {
        pendingCommandRules.delete(key);
      }
    } else if (key.startsWith(`${roomThreadId}:`)) {
      pendingCommandRules.delete(key);
    }
  }
}

/** Snapshots active parallel execution thread ids for `roomThreadId` before releasing idle slots, ensuring later handshake cleanup covers every slot. */
export function releaseIdleParallelSlots(
  slots: ParallelRoomSlots,
  roomThreadId: string,
  hasSpeaker: (execThreadId: string) => boolean,
  onSlot?: (execThreadId: string) => void,
): string[] {
  const execIds = slots.execThreadIds(roomThreadId);
  for (const execId of execIds) {
    onSlot?.(execId);
    if (!hasSpeaker(execId)) slots.release(execId);
  }
  return execIds;
}
