// A bot's reply as it streams: each thread's assistant text deltas, keyed by the message id the server streams them
// under and held outside the app reducer, so a delta re-renders only the transcript that shows that thread. A streamed
// item stays drawn until the transcript holds the message saved under the same id, so the saved bubble replaces it in
// the same commit.
import { createContext, useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { RuntimeEvent } from "../../shared/runtime-events";
import type { ConcurrentWorkerMeta, RuntimeEventWithIntake } from "@/lib/progressive-intake-ui";
import { nextPacedLength, PACE_BURST_CHARS, PACE_STALE_FRAME_MS, wordBoundary } from "@/lib/stream-pacer";
import { reducedMotion } from "@/components/MenuMotion";
import type { Message } from "@/state/store";
import {
  drawnAfter,
  isLiveReply,
  LIVE_ID,
  liveReplyRows,
  liveReplyText,
  liveRowOf,
  NO_SHAPES,
  roomLiveSpeaker,
  sameShape,
  shapeOf,
  standInFor,
  windowWith,
  withLiveRows,
  type LiveReplyItem,
  type LiveRowShape,
  type LiveSpeaker,
} from "./live-reply-rows";

export { isLiveReply, liveReplyRows, liveReplyText, roomLiveSpeaker, withLiveRows, type LiveReplyItem, type LiveSpeaker };

interface SkipState {
  token: number;
  /** When set, only deltas from this turn (or turnless deltas) are held back; a newer turn streams immediately. */
  turnId?: string;
  /** Open item keys that missed at least one delta while skipped: resuming must not glue later deltas onto them. */
  droppedKeys: Set<string>;
}

interface ThreadReplies {
  items: readonly LiveReplyItem[];
  /** Deltas were missed (a stream gap or a Stop): later ones of the same item would draw a reply without its start. */
  skipping: boolean;
  /** Active Stop suppression metadata; cleared on turn/item boundary or when the Stop is refused/stale. */
  skip?: SkipState;
  /** Open items that missed deltas during an aborted Stop; their remaining deltas wait for `item.completed`. */
  abortedItemKeys?: ReadonlySet<string>;
}

interface TurnAnchorMeta {
  replyToId?: string;
  concurrentWorker?: ConcurrentWorkerMeta;
}

/** True around a reply still streaming in: its actions wait for it to finish. */
export const StreamingReplyContext = createContext(false);

const MAX_THREADS = 200;
const MAX_SEEN_EVENTS = 4096;
const MAX_STREAMED = 500;
const MAX_ENDED_TURNS = 64;
/** A backstop: a thread nobody has on screen settles nothing, and a turn's start already drops the turns before it. */
const MAX_ITEMS = 32;
const EMPTY: readonly LiveReplyItem[] = [];
const threads = new Map<string, ThreadReplies>();
let nextSkipToken = 1;
const listeners = new Map<string, Set<() => void>>();
const seenEvents = new Set<string>();
const streamed = new Set<string>();
const turnMeta = new Map<string, Map<string, TurnAnchorMeta>>();
const endedTurns = new Map<string, Set<string>>();
/** Set when the stream restarted without the frames it missed; a thread then draws deltas only after its next item or
 * turn boundary, since any item open across the gap lost its start. */
let gapped = false;
const boundarySinceGap = new Set<string>();
const shapes = new Map<string, { items: readonly LiveReplyItem[]; shapes: readonly LiveRowShape[] }>();

function evictThread(threadId: string): void {
  threads.delete(threadId);
  pacing.delete(threadId);
  pacedViews.delete(threadId);
  shapes.delete(threadId);
  turnMeta.delete(threadId);
  endedTurns.delete(threadId);
  boundarySinceGap.delete(threadId);
}

function touchBounded<V>(map: Map<string, V>, threadId: string, value: V): void {
  map.delete(threadId);
  map.set(threadId, value);
  while (map.size > MAX_THREADS) map.delete(map.keys().next().value!);
}

function markBoundarySinceGap(threadId: string): void {
  boundarySinceGap.delete(threadId);
  boundarySinceGap.add(threadId);
  while (boundarySinceGap.size > MAX_THREADS) boundarySinceGap.delete(boundarySinceGap.values().next().value!);
}

function put(threadId: string, next: ThreadReplies): void {
  const current = threads.get(threadId);
  if (
    current &&
    current.items === next.items &&
    current.skipping === next.skipping &&
    current.skip === next.skip &&
    current.abortedItemKeys === next.abortedItemKeys
  ) return;
  if (next.items.length > MAX_ITEMS) next = { ...next, items: next.items.slice(-MAX_ITEMS) };
  threads.delete(threadId);
  const keepAborted = Boolean(next.abortedItemKeys?.size);
  if (next.items.length || next.skipping || keepAborted) threads.set(threadId, next);
  while (threads.size > MAX_THREADS) evictThread(threads.keys().next().value!);
  if ((current?.items ?? EMPTY) === next.items) return;
  pace(threadId, current?.items ?? EMPTY, next.items);
  notify(threadId);
}

function notify(threadId: string): void {
  for (const listener of Array.from(listeners.get(threadId) ?? [])) listener();
}

// A burst (one delta of many words) is drawn over a few frames instead of at once; steady deltas are drawn as they
// come. Kept here, beside the items, so only rows that show a live reply see it and a settled row pays nothing.
/** Per thread, per item key: how much of the item's text is drawn while it catches up with a burst. */
const pacing = new Map<string, Map<string, number>>();
const pacedViews = new Map<string, { items: readonly LiveReplyItem[]; version: number; view: readonly LiveReplyItem[] }>();
let paceVersion = 0;
let paceFrame = 0;
let paceAt = 0;

const canPace = () => typeof requestAnimationFrame === "function" && typeof document !== "undefined" && !document.hidden && !reducedMotion();

function pace(threadId: string, before: readonly LiveReplyItem[], after: readonly LiveReplyItem[]): void {
  const held = pacing.get(threadId);
  let able: boolean | undefined;
  for (const item of after) {
    const goal = wordBoundary(item.text, item.done);
    const shown = held?.get(item.key);
    if (item.done || item.savedAs !== undefined) {
      held?.delete(item.key);
    } else if (shown !== undefined) {
      if (shown >= goal || !(able ??= canPace())) held!.delete(item.key);
    } else {
      const previous = before.find((one) => one.key === item.key);
      const from = previous ? wordBoundary(previous.text, previous.done) : 0;
      if (goal - from <= PACE_BURST_CHARS || !(able ??= canPace())) continue;
      const first = nextPacedLength(from, item.text, goal, 1000 / 60);
      if (first >= goal) continue;
      const map = held ?? new Map<string, number>();
      map.set(item.key, first);
      pacing.set(threadId, map);
    }
  }
  for (const key of held?.keys() ?? []) if (!after.some((item) => item.key === key)) held!.delete(key);
  if (held && !held.size) pacing.delete(threadId);
  paceVersion += 1;
  if (pacing.size && !paceFrame) {
    paceAt = performance.now();
    paceFrame = requestAnimationFrame(paceTick);
  }
}

function paceTick(now: number): void {
  paceFrame = 0;
  const dt = now - paceAt;
  paceAt = now;
  const flush = dt > PACE_STALE_FRAME_MS || !canPace();
  for (const [threadId, held] of Array.from(pacing)) {
    const items = threads.get(threadId)?.items ?? EMPTY;
    const watched = Boolean(listeners.get(threadId)?.size);
    for (const [key, shown] of Array.from(held)) {
      const item = items.find((one) => one.key === key);
      const goal = item ? wordBoundary(item.text, item.done) : 0;
      const next = item && watched && !flush ? nextPacedLength(shown, item.text, goal, dt) : goal;
      if (next >= goal) held.delete(key);
      else held.set(key, next);
    }
    if (!held.size) pacing.delete(threadId);
    paceVersion += 1;
    if (watched) notify(threadId);
  }
  if (pacing.size) paceFrame = requestAnimationFrame(paceTick);
}

function stopPacing(): void {
  if (paceFrame) cancelAnimationFrame(paceFrame);
  paceFrame = 0;
  pacing.clear();
  pacedViews.clear();
}

/** The thread's items as its live rows draw them: the same array as `liveReplies` unless a burst is being drawn. */
function pacedReplies(threadId: string): readonly LiveReplyItem[] {
  const items = liveReplies(threadId);
  const held = pacing.get(threadId);
  if (!held) {
    pacedViews.delete(threadId);
    return items;
  }
  const cached = pacedViews.get(threadId);
  if (cached?.items === items && cached.version === paceVersion) return cached.view;
  const view = items.map((item) => {
    const shown = held.get(item.key);
    return shown === undefined ? item : { ...item, text: item.text.slice(0, shown) };
  });
  pacedViews.set(threadId, { items, version: paceVersion, view });
  return view;
}

function pacedItem(threadId: string, rowId: string): LiveReplyItem | undefined {
  return pacedReplies(threadId).find((item) => `${LIVE_ID}${item.key}` === rowId);
}

function firstSeen(eventId: string): boolean {
  if (seenEvents.has(eventId)) return false;
  seenEvents.add(eventId);
  if (seenEvents.size > MAX_SEEN_EVENTS) seenEvents.delete(seenEvents.values().next().value!);
  return true;
}

const isSaved = (item: LiveReplyItem) => item.savedAs !== undefined;
const sameTurn = (item: LiveReplyItem, turnId: string | undefined) => !turnId || !item.turnId || item.turnId === turnId;
const kept = (items: readonly LiveReplyItem[], keep: (item: LiveReplyItem) => boolean) => {
  const next = items.filter(keep);
  return next.length === items.length ? items : next;
};
const isTurnEnd = (event: RuntimeEvent) =>
  event.type === "turn.completed" || event.type === "cap.exhausted" || event.type === "session.exited" ||
  (event.type === "runtime.error" && event.terminal === true);

function recordTurnMeta(threadId: string, event: RuntimeEventWithIntake): TurnAnchorMeta | undefined {
  const replyToId = event.replyToId ?? (event.type === "turn.started" ? event.requestMessageId : event.requestMessageId);
  const concurrentWorker = event.concurrentWorker;
  if (!event.turnId) return replyToId || concurrentWorker ? { ...(replyToId ? { replyToId } : {}), ...(concurrentWorker ? { concurrentWorker } : {}) } : undefined;
  let perTurn = turnMeta.get(threadId);
  if (!replyToId && !concurrentWorker) return perTurn?.get(event.turnId);
  if (!perTurn) perTurn = new Map();
  touchBounded(turnMeta, threadId, perTurn);
  const prev = perTurn.get(event.turnId);
  const next: TurnAnchorMeta = {
    replyToId: replyToId ?? prev?.replyToId,
    concurrentWorker: concurrentWorker ?? prev?.concurrentWorker,
  };
  perTurn.set(event.turnId, next);
  while (perTurn.size > MAX_ENDED_TURNS) perTurn.delete(perTurn.keys().next().value!);
  return next;
}

function markTurnEnded(threadId: string, turnId: string | undefined): void {
  if (!turnId) return;
  const set = endedTurns.get(threadId) ?? new Set<string>();
  touchBounded(endedTurns, threadId, set);
  set.add(turnId);
  while (set.size > MAX_ENDED_TURNS) set.delete(set.values().next().value!);
}

/** One live runtime frame. A frame seen before (a resumed stream replaying it) changes nothing. */
export function noteLiveReplyEvent(rawEvent: RuntimeEvent): void {
  const event = rawEvent as RuntimeEventWithIntake;
  const { threadId } = event;
  const current = threads.get(threadId) ?? { items: EMPTY, skipping: false };
  const { items } = current;
  if (event.type === "content.delta") {
    if (event.streamKind !== "assistant_text" || !event.delta || !firstSeen(event.eventId)) return;
    if (gapped && !boundarySinceGap.has(threadId)) return;
    const at = event.itemId ? items.findIndex((item) => item.itemId === event.itemId) : legacyOpen(items, event.turnId);
    const growing = items[at];
    const itemKey = event.itemId ?? growing?.key ?? "";
    if (current.skipping) {
      const skip = current.skip;
      const matchesStoppedTurn = !skip?.turnId || !event.turnId || event.turnId === skip.turnId;
      if (matchesStoppedTurn) {
        if (skip) skip.droppedKeys.add(itemKey);
        return;
      }
      // A different turn is already streaming (e.g. Stop named an older turn that ended before the client saw it).
    }
    if (current.abortedItemKeys?.has(itemKey)) return;
    const meta = recordTurnMeta(threadId, event);
    if (growing) {
      if (!growing.done) {
        put(threadId, {
          ...current,
          items: items.map((item, index) => index === at ? {
            ...item,
            text: item.text + event.delta,
            ...(event.botId ? { botId: event.botId } : {}),
            ...(meta?.replyToId && !item.replyToId ? { replyToId: meta.replyToId } : {}),
            ...(meta?.concurrentWorker && !item.concurrentWorker ? { concurrentWorker: meta.concurrentWorker } : {}),
          } : item),
        });
      }
      return;
    }
    const fresh: LiveReplyItem = {
      key: event.itemId ?? event.eventId,
      ...(event.itemId ? { itemId: event.itemId } : {}),
      ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(meta?.replyToId ? { replyToId: meta.replyToId } : {}),
      ...(meta?.concurrentWorker ? { concurrentWorker: meta.concurrentWorker } : {}),
      ...(event.botId ? { botId: event.botId } : {}),
      text: event.delta,
      at: Date.now(),
      done: false,
    };
    // Keep finished items and still-open items from other concurrent turns; drop stale uncompleted items of this turn.
    put(threadId, {
      ...current,
      items: [...kept(items, (item) => item.done || Boolean(event.turnId && item.turnId && item.turnId !== event.turnId)), fresh],
    });
  } else if (event.type === "item.completed" && event.itemType === "assistant_text") {
    if (!firstSeen(event.eventId)) return;
    if (gapped) markBoundarySinceGap(threadId);
    const meta = recordTurnMeta(threadId, event);
    const at = event.itemId ? items.findIndex((item) => item.itemId === event.itemId) : legacyOpen(items, event.turnId);
    const next = at >= 0 && !items[at]!.done
      ? items.map((item, index) => index === at ? {
          ...item,
          text: event.text,
          done: true,
          ...(meta?.replyToId && !item.replyToId ? { replyToId: meta.replyToId } : {}),
          ...(meta?.concurrentWorker && !item.concurrentWorker ? { concurrentWorker: meta.concurrentWorker } : {}),
        } : item)
      : items;
    const completedKey = event.itemId ?? (at >= 0 ? items[at]!.key : "");
    let abortedItemKeys = current.abortedItemKeys;
    if (abortedItemKeys?.has(completedKey)) {
      const remaining = new Set(abortedItemKeys);
      remaining.delete(completedKey);
      abortedItemKeys = remaining.size ? remaining : undefined;
    }
    const keepSkip = current.skipping && Boolean(current.skip?.turnId && event.turnId && current.skip.turnId !== event.turnId);
    put(threadId, {
      items: next,
      skipping: keepSkip,
      ...(keepSkip && current.skip ? { skip: current.skip } : {}),
      ...(abortedItemKeys ? { abortedItemKeys } : {}),
    });
  } else if (event.type === "item.started" && event.itemType === "tool") {
    if (gapped) markBoundarySinceGap(threadId);
  } else if (event.type === "turn.started") {
    if (gapped) markBoundarySinceGap(threadId);
    if (event.turnId) endedTurns.get(threadId)?.delete(event.turnId);
    recordTurnMeta(threadId, event);
    const ended = endedTurns.get(threadId);
    // Drop already-finished turns when a new turn starts, while keeping still-running concurrent turns alive.
    put(threadId, {
      items: kept(items, (item) => {
        if (!item.turnId || !event.turnId) return isSaved(item) && event.turnId !== undefined && item.turnId === event.turnId;
        if (item.turnId === event.turnId) return isSaved(item);
        return !ended?.has(item.turnId);
      }),
      skipping: false,
    });
  } else if (isTurnEnd(event)) {
    if (gapped) markBoundarySinceGap(threadId);
    markTurnEnded(threadId, event.turnId);
    const keepSkip = current.skipping && Boolean(current.skip?.turnId && event.turnId && current.skip.turnId !== event.turnId);
    put(threadId, {
      items: kept(items, (item) => isSaved(item) || Boolean(event.turnId && item.turnId && item.turnId !== event.turnId)),
      skipping: keepSkip,
      ...(keepSkip && current.skip ? { skip: current.skip } : {}),
    });
  }
}

/** A server older than item ids sends none: its words build the last open item of the turn until one completes. */
function legacyOpen(items: readonly LiveReplyItem[], turnId: string | undefined): number {
  const last = items.length - 1;
  const open = items[last];
  return open && !open.itemId && !open.done && sameTurn(open, turnId) ? last : -1;
}

/** A message frame: the reply saved from the item that streamed under its `itemId` (or, from an older server, the
 * first finished item of its turn) is now that message. */
export function noteLiveReplyMessage(threadId: string, message: (Pick<Message, "id" | "role" | "kind" | "turnId"> & { itemId?: string }) | undefined): void {
  if (!message || message.role !== "bot" || message.kind !== "text") return;
  const current = threads.get(threadId);
  if (!current || current.items.some((item) => item.savedAs === message.id)) return;
  const index = message.itemId
    ? current.items.findIndex((item) => item.itemId === message.itemId)
    : current.items.findIndex((item) => !item.itemId && item.done && item.savedAs === undefined && sameTurn(item, message.turnId));
  if (index < 0) return;
  streamed.add(message.id);
  if (streamed.size > MAX_STREAMED) streamed.delete(streamed.values().next().value!);
  const items = current.items.map((item, at) => at === index ? { ...item, savedAs: message.id } : item);
  put(threadId, { ...current, items });
}

/** The person pressed Stop: what streamed so far stays as it is and grows no more. An engine that keeps the words a
 * Stop cut short completes the item and its saved message takes its place; otherwise the turn's end removes it.
 * Returns a token that `resumeLiveReply` can use if the server refuses the Stop or says that turn was already over. */
export function stopLiveReply(threadId: string, turnId?: string): number {
  const token = nextSkipToken++;
  const current = threads.get(threadId);
  put(threadId, {
    items: current?.items ?? EMPTY,
    skipping: true,
    skip: { token, ...(turnId ? { turnId } : {}), droppedKeys: new Set() },
    ...(current?.abortedItemKeys ? { abortedItemKeys: current.abortedItemKeys } : {}),
  });
  if (pacing.delete(threadId)) {
    paceVersion += 1;
    notify(threadId);
  }
  return token;
}

/** A Stop was refused or targeted a turn that was already over: lift that Stop's suppression so live streaming resumes.
 * Any open item that dropped deltas during the round-trip stays frozen until its `item.completed` instead of gluing
 * words across a missing middle. */
export function resumeLiveReply(threadId: string, token: number): void {
  const current = threads.get(threadId);
  if (!current?.skipping || current.skip?.token !== token) return;
  let abortedItemKeys = current.abortedItemKeys;
  if (current.skip.droppedKeys.size > 0) {
    const merged = new Set(abortedItemKeys);
    for (const key of current.skip.droppedKeys) merged.add(key);
    abortedItemKeys = merged;
  }
  put(threadId, {
    items: current.items,
    skipping: false,
    ...(abortedItemKeys ? { abortedItemKeys } : {}),
  });
}

/** The live stream restarted without the frames it missed: no thread's open item can be completed from here. */
export function forgetLiveReplies(): void {
  gapped = true;
  boundarySinceGap.clear();
  for (const [threadId, current] of Array.from(threads)) {
    put(threadId, { ...current, items: kept(current.items, isSaved) });
  }
}

/** Drops the items the transcript now draws as saved messages. */
export function settleLiveReplies(threadId: string, keys: readonly string[]): void {
  const current = threads.get(threadId);
  if (!current || !keys.length) return;
  put(threadId, { ...current, items: kept(current.items, (item) => !keys.includes(item.key)) });
}

export function liveReplies(threadId: string | null | undefined): readonly LiveReplyItem[] {
  return (threadId && threads.get(threadId)?.items) || EMPTY;
}

/** Whether the thread draws a streamed reply, or one waiting for its saved message to take its place. */
export function hasLiveReply(threadId: string | null | undefined): boolean {
  const items = liveReplies(threadId);
  let has = itemsShown.get(items);
  if (has === undefined) itemsShown.set(items, (has = items.some((item) => shownText(item).trim() !== "")));
  return has;
}

/** A saved message that replaced a streamed bubble: it is already on screen, so it does not play in. */
export function streamedReply(messageId: string): boolean {
  return messageId.startsWith(LIVE_ID) || streamed.has(messageId);
}

const shownTexts = new WeakMap<LiveReplyItem, string>();
const itemsShown = new WeakMap<readonly LiveReplyItem[], boolean>();
function shownText(item: LiveReplyItem): string {
  let text = shownTexts.get(item);
  if (text === undefined) shownTexts.set(item, (text = liveReplyText(item)));
  return text;
}
function subscribe(threadId: string | null | undefined, listener: () => void): () => void {
  if (!threadId) return () => {};
  let set = listeners.get(threadId);
  if (!set) listeners.set(threadId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(threadId);
  };
}

const noSubscription = () => () => {};

/** `row` as drawn now: a live row's words so far, from its thread's stream, said by the speaker its stand-in names; any
 * other row as it is, subscribing to nothing. */
export function useLiveRow(threadId: string, row: Message): Message {
  const live = isLiveReply(row);
  const subscribeLive = useCallback((listener: () => void) => subscribe(threadId, listener), [threadId]);
  const item = useSyncExternalStore(live ? subscribeLive : noSubscription, () => live ? pacedItem(threadId, row.id) : undefined, () => undefined);
  return (item && liveRowOf(item, () => row.from)) || row;
}

export function useHasLiveReply(threadId: string | null | undefined): boolean {
  return useSyncExternalStore(
    (listener) => subscribe(threadId, listener),
    () => hasLiveReply(threadId),
    () => false,
  );
}

/** The thread's live rows as shapes, the same array for as long as no shape changes: a new word keeps it. */
function liveRowShapes(threadId: string): readonly LiveRowShape[] {
  const items = liveReplies(threadId);
  const cached = shapes.get(threadId);
  if (cached?.items === items) return cached.shapes;
  if (!items.length) {
    shapes.delete(threadId);
    return NO_SHAPES;
  }
  const previous = cached?.shapes ?? NO_SHAPES;
  let changed = items.length !== previous.length;
  const next = items.map((item, at) => {
    const shape = shapeOf(item), before = previous[at];
    if (before && sameShape(before, shape)) return before;
    changed = true;
    return shape;
  });
  shapes.delete(threadId);
  shapes.set(threadId, { items, shapes: changed ? next : previous });
  if (shapes.size > MAX_THREADS) shapes.delete(shapes.keys().next().value!);
  return changed ? next : previous;
}

/** The `windowed` rows of `transcript` with the thread's live rows after them, for a list that must not draw again for
 * each word: each live row is a stand-in without its words, which change only when a live row starts, settles or ends;
 * the row's bubble draws the words with `useLiveRow`. In a room, `speaker` names each live row's member. */
export function useLiveTranscriptLayout(threadId: string, windowed: Message[], transcript: readonly Message[], speaker?: LiveSpeaker): Message[] {
  const subscribeThread = useCallback((listener: () => void) => subscribe(threadId, listener), [threadId]);
  const shown = useSyncExternalStore(subscribeThread, () => liveRowShapes(threadId), () => NO_SHAPES);
  const live = useMemo(
    () => shown.length ? windowWith(drawnAfter(shown, transcript, (shape) => standInFor(shape, speaker)), windowed, transcript) : { rows: windowed, settled: [] },
    [shown, windowed, transcript, speaker],
  );
  useEffect(() => settleLiveReplies(threadId, live.settled), [threadId, live.settled]);
  return live.rows;
}

/** Tests only. */
export function resetLiveReplies(): void {
  stopPacing();
  threads.clear();
  seenEvents.clear();
  streamed.clear();
  turnMeta.clear();
  endedTurns.clear();
  gapped = false;
  boundarySinceGap.clear();
  shapes.clear();
}
