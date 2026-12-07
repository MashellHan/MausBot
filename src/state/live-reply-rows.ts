import { isClientCancellation } from "../../shared/client-cancel";
import { redactSecretsInText } from "../../shared/redact";
import { isPureLeakedSystemHarnessMessage } from "../../shared/system-message-guard";
import { stripThoughtTags } from "../../shared/thought-tags";
import type { ConcurrentWorkerMeta } from "@/lib/progressive-intake-ui";
import { wordBoundary } from "@/lib/stream-pacer";
import type { Message } from "@/state/store";

export interface LiveReplyItem {
  key: string;
  /** The message id the server streamed it under; absent from a server older than item ids. */
  itemId?: string;
  turnId?: string;
  replyToId?: string;
  concurrentWorker?: ConcurrentWorkerMeta;
  /** A room reply: the member whose words these are. */
  botId?: string;
  text: string;
  at: number;
  /** The engine finished the item; its saved message is on its way. */
  done: boolean;
  /** The message the server saved the item as. */
  savedAs?: string;
}

export const LIVE_ID = "live:";

const sameWorker = (a: ConcurrentWorkerMeta | undefined, b: ConcurrentWorkerMeta | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.workerId === b.workerId && a.parentTurnId === b.parentTurnId);

export function isLiveReply(message: Pick<Message, "id">): boolean {
  return message.id.startsWith(LIVE_ID);
}

/** What a streaming item shows. The last word waits for the space after it, so a secret is masked whole or not shown. */
export function liveReplyText(item: Pick<LiveReplyItem, "text" | "done">): string {
  const cleaned = stripThoughtTags(item.text, { streaming: !item.done });
  const text = cleaned.slice(0, wordBoundary(cleaned, item.done));
  return isClientCancellation(text) ? "" : redactSecretsInText(text);
}

const shownTexts = new WeakMap<LiveReplyItem, string>();
function shownText(item: LiveReplyItem): string {
  let text = shownTexts.get(item);
  if (text === undefined) shownTexts.set(item, (text = liveReplyText(item)));
  return text;
}

const rowCache = new WeakMap<LiveReplyItem, { text: string; message: Message }>();
const sameSpeaker = (a: Message["from"], b: Message["from"]) =>
  a === b || (a !== undefined && b !== undefined && a.botId === b.botId && a.name === b.name && a.color === b.color);

/** Who a room's live row names: the member the server says speaks it, else (a server that does not say) `speakingNow`. */
export type LiveSpeaker = (botId: string | undefined) => Message["from"] | undefined;
type RoomMember = { id: string; name: string; color: NonNullable<Message["from"]>["color"] };

/** The speaker resolver for a room's members; one per members list and current speaker, so rows keep their identity. */
export function roomLiveSpeaker(members: readonly RoomMember[], speakingNow?: string | null): LiveSpeaker {
  return (botId) => {
    const member = members.find((bot) => bot.id === (botId ?? speakingNow));
    return member ? { botId: member.id, name: member.name, color: member.color } : undefined;
  };
}

type Drawable = Pick<LiveReplyItem, "key" | "itemId" | "savedAs">;

/** The rows `entries` draw after `transcript`'s own: an entry whose saved message `transcript` holds draws nothing, so
 * the two never show together. */
export function drawnAfter<T extends Drawable>(entries: readonly T[], transcript: readonly (Pick<Message, "id"> & { itemId?: string })[], row: (entry: T) => Message | null): { rows: Message[]; settled: string[] } {
  const rows: Message[] = [];
  const settled: string[] = [];
  const ids = new Set<string>(), itemIds = new Set<string>();
  for (const message of transcript) {
    ids.add(message.id);
    if (message.itemId !== undefined) itemIds.add(message.itemId);
  }
  for (const entry of entries) {
    if ((entry.itemId !== undefined && itemIds.has(entry.itemId)) || (entry.savedAs !== undefined && ids.has(entry.savedAs))) {
      settled.push(entry.key);
      continue;
    }
    const drawn = row(entry);
    if (drawn) rows.push(drawn);
  }
  return { rows, settled };
}

export function liveRowOf(item: LiveReplyItem, speaker?: LiveSpeaker): Message | null {
  const text = shownText(item);
  if (!text.trim()) return null;
  const from = speaker?.(item.botId);
  let row = rowCache.get(item);
  if (
    !row ||
    row.text !== text ||
    !sameSpeaker(row.message.from, from) ||
    row.message.replyToId !== item.replyToId ||
    !sameWorker(row.message.concurrentWorker, item.concurrentWorker)
  ) {
    row = {
      text,
      message: {
        id: `${LIVE_ID}${item.key}`,
        role: "bot",
        kind: "text",
        text,
        at: item.at,
        ...(item.itemId ? { itemId: item.itemId } : {}),
        ...(item.turnId ? { turnId: item.turnId } : {}),
        ...(item.replyToId ? { replyToId: item.replyToId } : {}),
        ...(item.concurrentWorker ? { concurrentWorker: item.concurrentWorker } : {}),
        ...(from ? { from } : {}),
      } as Message,
    };
    rowCache.set(item, row);
  }
  return row.message;
}

/** The transcript rows the live items draw, after `transcript`'s own. */
export function liveReplyRows(items: readonly LiveReplyItem[], transcript: readonly (Pick<Message, "id"> & { itemId?: string })[], speaker?: LiveSpeaker): { rows: Message[]; settled: string[] } {
  return drawnAfter(items, transcript, (item) => liveRowOf(item, speaker));
}

/** `windowed` (a slice of the whole `transcript`) with `drawn` after it. An item is matched against the whole transcript,
 * so one saved outside the window is not drawn again; and live rows follow the newest message, so a window that stops
 * short of it (scrolled back, or opened at a found or pinned message) draws none. */
export function windowWith(drawn: { rows: Message[]; settled: string[] }, windowed: Message[], transcript: readonly Message[]): { rows: Message[]; settled: string[] } {
  const atEnd = windowed.at(-1)?.id === transcript.at(-1)?.id;
  return { rows: atEnd && drawn.rows.length ? [...windowed, ...drawn.rows] : windowed, settled: drawn.settled };
}

/** The rows a transcript window draws: `windowed`, then the live items. */
export function withLiveRows(items: readonly LiveReplyItem[], windowed: Message[], transcript: readonly Message[], speaker?: LiveSpeaker): { rows: Message[]; settled: string[] } {
  if (!items.length) return { rows: windowed, settled: [] };
  return windowWith(liveReplyRows(items, transcript, speaker), windowed, transcript);
}

/** A live item as the transcript's layout sees it: everything but its words, which change nothing there except whether
 * the row shows at all and whether it is only a leaked harness message, which a transcript hides. */
export interface LiveRowShape extends Drawable {
  turnId?: string;
  replyToId?: string;
  concurrentWorker?: ConcurrentWorkerMeta;
  botId?: string;
  at: number;
  shown: boolean;
  /** The words when they are only a leaked harness message, else "". */
  harness: string;
}

export const NO_SHAPES: readonly LiveRowShape[] = [];
export const sameShape = (a: LiveRowShape, b: LiveRowShape) =>
  a.key === b.key &&
  a.itemId === b.itemId &&
  a.savedAs === b.savedAs &&
  a.turnId === b.turnId &&
  a.replyToId === b.replyToId &&
  sameWorker(a.concurrentWorker, b.concurrentWorker) &&
  a.botId === b.botId &&
  a.at === b.at &&
  a.shown === b.shown &&
  a.harness === b.harness;

export function shapeOf(item: LiveReplyItem): LiveRowShape {
  const text = shownText(item);
  return {
    key: item.key,
    itemId: item.itemId,
    savedAs: item.savedAs,
    turnId: item.turnId,
    replyToId: item.replyToId,
    concurrentWorker: item.concurrentWorker,
    botId: item.botId,
    at: item.at,
    shown: text.trim() !== "",
    harness: isPureLeakedSystemHarnessMessage(text) ? text : "",
  };
}

const standIns = new WeakMap<LiveRowShape, Message>();
export function standInFor(shape: LiveRowShape, speaker?: LiveSpeaker): Message | null {
  if (!shape.shown) return null;
  const from = speaker?.(shape.botId);
  let row = standIns.get(shape);
  if (!row || !sameSpeaker(row.from, from)) {
    standIns.set(shape, (row = {
      id: `${LIVE_ID}${shape.key}`,
      role: "bot",
      kind: "text",
      text: shape.harness,
      at: shape.at,
      ...(shape.itemId ? { itemId: shape.itemId } : {}),
      ...(shape.turnId ? { turnId: shape.turnId } : {}),
      ...(shape.replyToId ? { replyToId: shape.replyToId } : {}),
      ...(shape.concurrentWorker ? { concurrentWorker: shape.concurrentWorker } : {}),
      ...(from ? { from } : {}),
    } as Message));
  }
  return row;
}
