import { movesThreadToTop } from "../shared/wire.ts";
import { runCommand, type Command } from "./commands.ts";
import { newId } from "./contracts.ts";
import * as mdb from "./message-db.ts";
import { redactBotAuthored } from "./message-redaction.ts";
import type { Message, StoreChange } from "./store.ts";
import type { ThreadCache, ThreadState } from "./thread-cache.ts";
import { lastMessageId } from "./thread-history.ts";

export interface MessageDbOps {
  readThread: typeof mdb.readThread;
  readThreadTail: typeof mdb.readThreadTail;
  importThread: typeof mdb.importThread;
  appendMessage: typeof mdb.appendMessage;
  insertMessage: typeof mdb.insertMessage;
  updateMessage: typeof mdb.updateMessage;
  setActiveLeaf: typeof mdb.setActiveLeaf;
}

export interface MessageStoreHost {
  readonly threads: Pick<ThreadCache, "get" | "load" | "grew" | "delete">;
  readonly messagesFile: (threadId: string) => string;
  readonly botByThread?: (threadId: string) => { id: string } | null | undefined;
  readonly noteThreadActivity: (threadId: string, at: number, forOrder?: boolean, orderAt?: number) => void;
  readonly emit: (change: StoreChange) => void;
  readonly db?: MessageDbOps;
}

const dbOf = (host: MessageStoreHost): MessageDbOps => host.db ?? mdb;

export function loadStoreThread(host: MessageStoreHost, threadId: string): ThreadState {
  return (
    host.threads.get(threadId) ??
    host.threads.load(threadId, dbOf(host).readThread(threadId, host.messagesFile(threadId)))
  );
}

/** Legacy rows without a parentId chain only on a full load, so a bounded page missing that context falls back to one. */
export function storeMessagesTail(
  host: MessageStoreHost,
  threadId: string,
  limit: number,
): { messages: Message[]; hasMore: boolean; activeLeafId: string | null } {
  const db = dbOf(host);
  let state = host.threads.get(threadId);
  if (!state) {
    const tail = db.readThreadTail(threadId, host.messagesFile(threadId), limit);
    const legacyRows = tail.hasMore !== undefined && tail.messages.some((m) => m.parentId === undefined);
    if (tail.hasMore === true && !legacyRows) {
      return {
        messages: tail.messages,
        hasMore: true,
        activeLeafId: tail.activeLeafId || (tail.messages.at(-1)?.id ?? lastMessageId(threadId)),
      };
    }
    state = host.threads.load(threadId, legacyRows ? db.readThread(threadId, host.messagesFile(threadId)) : tail);
  }
  const { messages, activeLeafId } = state;
  const start = Math.max(0, messages.length - limit);
  return { messages: messages.slice(start), hasMore: start > 0, activeLeafId };
}

export function importStoreTranscript(
  host: MessageStoreHost,
  threadId: string,
  messages: Message[],
  activeLeafId: string | null,
  relinked?: ReadonlyArray<{ id: string; parentId: string | null }>,
): void {
  if (!relinked && loadStoreThread(host, threadId).messages.length) {
    throw new Error("Cannot import over an existing conversation");
  }
  dbOf(host).importThread(threadId, messages, activeLeafId, relinked);
  host.threads.delete(threadId);
  const newest = messages.reduce((max, message) => Math.max(max, message.at), Number.NEGATIVE_INFINITY);
  const newestOrder = messages.reduce(
    (max, message) => (movesThreadToTop(message) ? Math.max(max, message.turnCompletedAt ?? message.at) : max),
    Number.NEGATIVE_INFINITY,
  );
  if (Number.isFinite(newest)) {
    host.noteThreadActivity(threadId, newest, Number.isFinite(newestOrder), newestOrder);
  }
}

export function storeActivePath(host: MessageStoreHost, threadId: string): Message[] {
  const t = loadStoreThread(host, threadId);
  const byId = new Map(t.messages.map((m) => [m.id, m]));
  const path: Message[] = [];
  let cur = t.activeLeafId ? byId.get(t.activeLeafId) : undefined;
  while (cur) {
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return path.reverse();
}

export function markStoreTerminalAssistantMessage(
  host: MessageStoreHost,
  threadId: string,
  turnId: string,
): Message | null {
  const path = storeActivePath(host, threadId);
  for (let i = path.length - 1; i >= 0; i -= 1) {
    const message = path[i]!;
    if (message.role === "bot" && message.kind === "text" && message.turnId === turnId) {
      if (message.turnTerminal) return message;
      return patchStoreMessage(host, threadId, message.id, { turnTerminal: true, turnCompletedAt: Date.now() });
    }
  }
  return null;
}

function pruneScreenFrames(host: MessageStoreHost, t: { messages: Message[] }, threadId: string, keep = 4): Message[] {
  const pruned: Message[] = [];
  let seen = 0;
  for (let i = t.messages.length - 1; i >= 0 && seen < t.messages.length; i--) {
    const m = t.messages[i]!;
    if (m.kind !== "screen" || !m.png) continue;
    seen += 1;
    if (seen > keep) {
      host.threads.grew(threadId, { ...m, png: undefined }, m);
      m.png = undefined;
      pruned.push(m);
    }
  }
  return pruned;
}

export function dismissStoreOnboardingCard(host: MessageStoreHost, threadId: string): Message | null {
  const t = loadStoreThread(host, threadId);
  const card = t.messages.find(
    (message) => message.kind === "options" && message.card && !message.card.requestId && !message.card.dismissed,
  );
  if (!card?.card) return null;
  return patchStoreMessage(host, threadId, card.id, { card: { ...card.card, dismissed: true } });
}

export function appendStoreMessage(
  host: MessageStoreHost,
  threadId: string,
  message: Omit<Message, "id" | "at"> & { at?: number },
  command?: Command,
): Message {
  const db = dbOf(host);
  const t = loadStoreThread(host, threadId);
  const full: Message = { id: newId(), at: Date.now(), parentId: t.activeLeafId, ...redactBotAuthored(message, message.role === "bot" ? message.from?.botId ?? host.botByThread?.(threadId)?.id : undefined) };
  const persist = () => {
    db.appendMessage(threadId, full);
    return full;
  };
  const committed = command ? runCommand(command, persist) : persist();
  if (committed.id !== full.id) return committed;
  t.messages.push(full);
  host.threads.grew(threadId, full);
  t.activeLeafId = full.id;
  if (full.kind === "screen") {
    for (const pruned of pruneScreenFrames(host, t, threadId)) {
      db.updateMessage(threadId, pruned);
      host.emit({ type: "message.patch", threadId, message: pruned });
    }
  }
  host.noteThreadActivity(threadId, full.at, movesThreadToTop(full), full.turnCompletedAt ?? full.at);
  host.emit({ type: "message", threadId, message: full });
  if (full.role === "user" && full.kind === "text") dismissStoreOnboardingCard(host, threadId);
  return full;
}

export function insertStoreMessageAfter(
  host: MessageStoreHost,
  threadId: string,
  anchorId: string | undefined,
  message: Omit<Message, "id" | "at">,
): Message {
  const db = dbOf(host);
  const t = loadStoreThread(host, threadId);
  const anchorExists = anchorId !== undefined && t.messages.some((m) => m.id === anchorId);
  if (!anchorExists || t.activeLeafId === anchorId) return appendStoreMessage(host, threadId, message);
  const full: Message = { id: newId(), at: Date.now(), ...redactBotAuthored(message, message.role === "bot" ? message.from?.botId ?? host.botByThread?.(threadId)?.id : undefined), parentId: anchorId };
  const children = t.messages.filter((m) => m.parentId === anchorId);
  t.messages.push(full);
  host.threads.grew(threadId, full);
  db.insertMessage(threadId, full);
  if (full.kind === "screen") {
    for (const pruned of pruneScreenFrames(host, t, threadId)) {
      db.updateMessage(threadId, pruned);
      host.emit({ type: "message.patch", threadId, message: pruned });
    }
  }
  host.noteThreadActivity(threadId, full.at, movesThreadToTop(full), full.turnCompletedAt ?? full.at);
  host.emit({ type: "message", threadId, message: full });
  // After the insert, so no client ever sees two siblings claiming the same parent.
  for (const child of children) patchStoreMessage(host, threadId, child.id, { parentId: full.id });
  return full;
}

export function branchStoreMessage(
  host: MessageStoreHost,
  threadId: string,
  sourceId: string,
  text: string,
  sendId?: string,
  sender?: Message["sender"],
  dataContext?: Message["dataContext"],
  from?: Pick<Message, "via" | "apiAsOwner" | "attachments">,
): Message | null {
  const t = loadStoreThread(host, threadId);
  const source = t.messages.find((m) => m.id === sourceId);
  if (!source) return null;
  const full: Message = {
    id: newId(),
    at: Date.now(),
    role: "user",
    kind: "text",
    text,
    parentId: source.parentId ?? null,
    replyToId: source.replyToId,
    ...(source.reaction && source.text === text ? { reaction: source.reaction } : {}),
    ...(sendId ? { sendId } : {}),
    ...(sender ? { sender } : {}),
    ...(dataContext ? { dataContext } : {}),
    ...from,
  };
  t.messages.push(full);
  host.threads.grew(threadId, full);
  t.activeLeafId = full.id;
  dbOf(host).appendMessage(threadId, full);
  host.noteThreadActivity(threadId, full.at, true);
  host.emit({ type: "message", threadId, message: full });
  // A client adopts a new message as its leaf only when it chains onto its leaf; a sibling needs this pointer.
  host.emit({ type: "thread", threadId, activeLeafId: full.id });
  return full;
}

export function setStoreActiveLeaf(host: MessageStoreHost, threadId: string, messageId: string): string | null {
  const t = loadStoreThread(host, threadId);
  if (!t.messages.some((m) => m.id === messageId)) return null;
  const newestChild = new Map<string, Message>();
  for (const message of t.messages) {
    if (typeof message.parentId !== "string") continue;
    const previous = newestChild.get(message.parentId);
    if (!previous || message.at >= previous.at) newestChild.set(message.parentId, message);
  }
  let cur = messageId;
  for (;;) {
    const child = newestChild.get(cur);
    if (!child) break;
    cur = child.id;
  }
  t.activeLeafId = cur;
  dbOf(host).setActiveLeaf(threadId, cur);
  host.emit({ type: "thread", threadId, activeLeafId: cur });
  return cur;
}

export function patchStoreMessage(
  host: MessageStoreHost,
  threadId: string,
  messageId: string,
  patch: Partial<Message>,
  command?: Command,
): Message | null {
  const db = dbOf(host);
  const t = loadStoreThread(host, threadId);
  const idx = t.messages.findIndex((m) => m.id === messageId);
  if (idx === -1) return null;
  const existing = t.messages[idx]!;
  const next = { ...existing, ...patch, card: patch.card ?? existing.card };
  // Persist before memory: a failed write must not mark a card answered that a restart shows pending.
  let applied = false;
  const persist = () => {
    db.updateMessage(threadId, next);
    applied = true;
    return next;
  };
  const committed = command ? runCommand(command, persist) : persist();
  if (!applied) return committed;
  if (!movesThreadToTop(existing) && movesThreadToTop(next)) {
    host.noteThreadActivity(threadId, next.at, true, next.turnCompletedAt ?? next.at);
  }
  host.threads.grew(threadId, next, existing);
  t.messages[idx] = next;
  host.emit({ type: "message.patch", threadId, message: next });
  return next;
}

export function setStoreReaction(
  host: MessageStoreHost,
  threadId: string,
  messageId: string,
  by: string,
  reaction: Omit<NonNullable<Message["reactions"]>[number], "by"> | null,
): Message | null {
  const existing = loadStoreThread(host, threadId).messages.find((m) => m.id === messageId);
  if (!existing) return null;
  const next = [...(existing.reactions ?? []).filter((r) => r.by !== by), ...(reaction ? [{ ...reaction, by }] : [])];
  return patchStoreMessage(host, threadId, messageId, { reactions: next.length ? next : undefined });
}
