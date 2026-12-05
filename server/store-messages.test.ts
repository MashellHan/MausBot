import { describe, expect, it, vi } from "vitest";
import type { Message, StoreChange } from "./store.ts";
import {
  appendStoreMessage,
  branchStoreMessage,
  dismissStoreOnboardingCard,
  importStoreTranscript,
  insertStoreMessageAfter,
  loadStoreThread,
  markStoreTerminalAssistantMessage,
  patchStoreMessage,
  setStoreActiveLeaf,
  setStoreReaction,
  storeActivePath,
  storeMessagesTail,
  type MessageDbOps,
  type MessageStoreHost,
} from "./store-messages.ts";
import { ThreadCache, type ThreadState } from "./thread-cache.ts";

function makeHost(initial: Record<string, { messages: Message[]; activeLeafId: string | null }> = {}) {
  const persisted = new Map<string, { messages: Message[]; activeLeafId: string | null }>(
    Object.entries(initial).map(([id, state]) => [id, structuredClone(state)]),
  );
  const threads = new ThreadCache(() => new Set());
  const events: StoreChange[] = [];
  const activities: Array<{ threadId: string; at: number; forOrder?: boolean; orderAt?: number }> = [];

  const getDbThread = (threadId: string) => {
    const existing = persisted.get(threadId);
    if (existing) return existing;
    const empty = { messages: [], activeLeafId: null };
    persisted.set(threadId, empty);
    return empty;
  };

  const db: MessageDbOps = {
    readThread: vi.fn((threadId: string) => structuredClone(getDbThread(threadId))),
    readThreadTail: vi.fn((threadId: string, _legacyFile: string, limit: number) => {
      const state = getDbThread(threadId);
      const start = Math.max(0, state.messages.length - limit);
      return {
        messages: structuredClone(state.messages.slice(start)),
        activeLeafId: state.activeLeafId,
        hasMore: start > 0,
      };
    }),
    importThread: vi.fn((threadId: string, messages: Message[], activeLeafId: string | null) => {
      persisted.set(threadId, { messages: structuredClone(messages), activeLeafId });
    }),
    appendMessage: vi.fn((threadId: string, message: Message) => {
      const state = getDbThread(threadId);
      state.messages.push(structuredClone(message));
      state.activeLeafId = message.id;
    }),
    insertMessage: vi.fn((threadId: string, message: Message) => {
      const state = getDbThread(threadId);
      state.messages.push(structuredClone(message));
    }),
    updateMessage: vi.fn((threadId: string, message: Message) => {
      const state = getDbThread(threadId);
      const idx = state.messages.findIndex((m) => m.id === message.id);
      if (idx >= 0) state.messages[idx] = structuredClone(message);
    }),
    setActiveLeaf: vi.fn((threadId: string, activeLeafId: string | null) => {
      getDbThread(threadId).activeLeafId = activeLeafId;
    }),
  };

  const host: MessageStoreHost = {
    threads,
    messagesFile: (threadId) => `/tmp/messages-${threadId}.json`,
    noteThreadActivity: (threadId, at, forOrder, orderAt) => {
      activities.push({ threadId, at, forOrder, orderAt });
    },
    emit: (change) => {
      events.push(change);
    },
    db,
  };

  return { host, threads, db, persisted, events, activities };
}

describe("store-messages helpers", () => {
  it("loads cached threads, returns bounded tails without caching, and falls back to full load for legacy parentless rows", () => {
    const modernMessages: Message[] = [
      { id: "m1", role: "user", kind: "text", text: "one", at: 100, parentId: null },
      { id: "m2", role: "bot", kind: "text", text: "two", at: 200, parentId: "m1" },
      { id: "m3", role: "user", kind: "text", text: "three", at: 300, parentId: "m2" },
    ];
    const legacyMessages: Message[] = [
      { id: "l1", role: "user", kind: "text", text: "old-1", at: 10 },
      { id: "l2", role: "bot", kind: "text", text: "old-2", at: 20 },
      { id: "l3", role: "user", kind: "text", text: "old-3", at: 30 },
    ];
    const { host, threads, db } = makeHost({
      "t-modern": { messages: modernMessages, activeLeafId: "m3" },
      "t-legacy": { messages: legacyMessages, activeLeafId: "l3" },
    });

    const bounded = storeMessagesTail(host, "t-modern", 2);
    expect(bounded).toEqual({ messages: modernMessages.slice(1), hasMore: true, activeLeafId: "m3" });
    expect(threads.get("t-modern")).toBeUndefined();
    expect(db.readThread).not.toHaveBeenCalled();

    const fullLegacy = storeMessagesTail(host, "t-legacy", 2);
    expect(fullLegacy.hasMore).toBe(true);
    expect(fullLegacy.messages.map((m) => [m.id, m.parentId])).toEqual([
      ["l2", "l1"],
      ["l3", "l2"],
    ]);
    expect(db.readThread).toHaveBeenCalledTimes(1);
    expect(threads.get("t-legacy")).toBeDefined();

    // Cached reads slice directly without touching db again.
    const cachedSlice = storeMessagesTail(host, "t-legacy", 1);
    expect(cachedSlice.messages.map((m) => m.id)).toEqual(["l3"]);
    expect(db.readThread).toHaveBeenCalledTimes(1);
    expect(loadStoreThread(host, "t-legacy").activeLeafId).toBe("l3");
  });

  it("appends messages, dismisses onboarding cards on user text, prunes older screen frames, and redacts bot secrets", () => {
    const onboarding: Message = {
      id: "card-1",
      role: "bot",
      kind: "options",
      at: 50,
      parentId: null,
      card: { title: "Pick a goal", subtitle: "", options: ["A", "B"] },
    };
    const { host, db, events } = makeHost({
      "t-1": { messages: [onboarding], activeLeafId: "card-1" },
    });

    const userMsg = appendStoreMessage(host, "t-1", { role: "user", kind: "text", text: "Start" });
    expect(userMsg.parentId).toBe("card-1");
    const dismissed = loadStoreThread(host, "t-1").messages.find((m) => m.id === "card-1");
    expect(dismissed?.card?.dismissed).toBe(true);
    expect(events.some((e) => e.type === "message.patch" && e.message.id === "card-1")).toBe(true);

    // Append 5 screen frames: only the newest 4 keep png data.
    const screens: Message[] = [];
    for (let i = 1; i <= 5; i += 1) {
      screens.push(appendStoreMessage(host, "t-1", { role: "bot", kind: "screen", png: `frame-${i}` }));
    }
    const threadMessages = loadStoreThread(host, "t-1").messages;
    expect(threadMessages.find((m) => m.id === screens[0]!.id)?.png).toBeUndefined();
    expect(threadMessages.find((m) => m.id === screens[1]!.id)?.png).toBe("frame-2");
    expect(threadMessages.find((m) => m.id === screens[4]!.id)?.png).toBe("frame-5");
    expect(db.updateMessage).toHaveBeenCalledWith("t-1", expect.objectContaining({ id: screens[0]!.id, png: undefined }));

    // Bot-authored secret tokens are redacted on append.
    const botSecret = appendStoreMessage(host, "t-1", {
      role: "bot",
      kind: "text",
      text: "token ghp_1234567890abcdef1234567890abcdef1234",
    });
    expect(botSecret.text).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
  });

  it("inserts messages mid-chain by re-parenting existing children, or falls back to append when anchor is missing/leaf", () => {
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "first", at: 100, parentId: null };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "second", at: 200, parentId: "m1" };
    const { host, db } = makeHost({
      "t-1": { messages: [m1, m2], activeLeafId: "m2" },
    });

    const mid = insertStoreMessageAfter(host, "t-1", "m1", { role: "bot", kind: "activity", text: "working" });
    expect(mid.parentId).toBe("m1");
    expect(db.insertMessage).toHaveBeenCalledWith("t-1", expect.objectContaining({ id: mid.id, parentId: "m1" }));
    expect(storeActivePath(host, "t-1").map((m) => m.id)).toEqual(["m1", mid.id, "m2"]);

    // Anchor at active leaf delegates to appendMessage and advances activeLeafId.
    const atLeaf = insertStoreMessageAfter(host, "t-1", "m2", { role: "bot", kind: "text", text: "third" });
    expect(atLeaf.parentId).toBe("m2");
    expect(loadStoreThread(host, "t-1").activeLeafId).toBe(atLeaf.id);

    // Missing anchor also appends to active leaf.
    const missingAnchor = insertStoreMessageAfter(host, "t-1", "does-not-exist", { role: "bot", kind: "text", text: "fourth" });
    expect(missingAnchor.parentId).toBe(atLeaf.id);
  });

  it("branches user messages, walks newest descendants in setActiveLeaf, and builds activePath", () => {
    const m1: Message = { id: "m1", role: "user", kind: "text", text: "ask", at: 100, parentId: null, reaction: "👍" };
    const m2: Message = { id: "m2", role: "bot", kind: "text", text: "reply-1", at: 200, parentId: "m1" };
    const { host, events } = makeHost({
      "t-1": { messages: [m1, m2], activeLeafId: "m2" },
    });

    expect(branchStoreMessage(host, "t-1", "missing", "edit")).toBeNull();
    const branched = branchStoreMessage(host, "t-1", "m1", "ask", "send-1")!;
    expect(branched.parentId).toBeNull();
    expect(branched.reaction).toBe("👍");
    expect(branched.sendId).toBe("send-1");
    expect(loadStoreThread(host, "t-1").activeLeafId).toBe(branched.id);
    expect(events.at(-1)).toEqual({ type: "thread", threadId: "t-1", activeLeafId: branched.id });

    // Add two descendants under m1 and verify setActiveLeaf walks to the newest child.
    const m2Newer: Message = { id: "m2-newer", role: "bot", kind: "text", text: "reply-2", at: 500, parentId: "m1" };
    const m3: Message = { id: "m3", role: "user", kind: "text", text: "followup", at: 600, parentId: "m2-newer" };
    const state = loadStoreThread(host, "t-1") as ThreadState;
    state.messages.push(m2Newer, m3);

    expect(setStoreActiveLeaf(host, "t-1", "unknown")).toBeNull();
    expect(setStoreActiveLeaf(host, "t-1", "m1")).toBe("m3");
    expect(storeActivePath(host, "t-1").map((m) => m.id)).toEqual(["m1", "m2-newer", "m3"]);
  });

  it("marks terminal assistant message, sets/clears reactions, patches cards safely, and imports transcripts with activity updates", () => {
    const u1: Message = { id: "u1", role: "user", kind: "text", text: "hi", at: 100, parentId: null };
    const b1: Message = { id: "b1", role: "bot", kind: "text", text: "part 1", at: 200, parentId: "u1", turnId: "turn-1" };
    const b2: Message = { id: "b2", role: "bot", kind: "text", text: "part 2", at: 300, parentId: "b1", turnId: "turn-1" };
    const { host, activities, threads } = makeHost({
      "t-1": { messages: [u1, b1, b2], activeLeafId: "b2" },
    });

    expect(markStoreTerminalAssistantMessage(host, "t-1", "other-turn")).toBeNull();
    const marked = markStoreTerminalAssistantMessage(host, "t-1", "turn-1")!;
    expect(marked.id).toBe("b2");
    expect(marked.turnTerminal).toBe(true);
    expect(marked.turnCompletedAt).toBeTypeOf("number");
    // Already terminal returns existing message without rewriting.
    expect(markStoreTerminalAssistantMessage(host, "t-1", "turn-1")).toBe(marked);

    // Reactions: add, replace for same actor, then clear.
    expect(setStoreReaction(host, "t-1", "missing", "alice", { emoji: "🔥", at: 1 })).toBeNull();
    const added = setStoreReaction(host, "t-1", "b2", "alice", { emoji: "🔥", at: 1 })!;
    expect(added.reactions).toEqual([{ emoji: "🔥", at: 1, by: "alice" }]);
    const replaced = setStoreReaction(host, "t-1", "b2", "alice", { emoji: "🎉", at: 2 })!;
    expect(replaced.reactions).toEqual([{ emoji: "🎉", at: 2, by: "alice" }]);
    const cleared = setStoreReaction(host, "t-1", "b2", "alice", null)!;
    expect(cleared.reactions).toBeUndefined();

    // Patching non-existent message returns null; dismissOnboardingCard returns null when none open.
    expect(patchStoreMessage(host, "t-1", "missing", { text: "nope" })).toBeNull();
    expect(dismissStoreOnboardingCard(host, "t-1")).toBeNull();

    // Importing over an existing conversation without relinked throws.
    expect(() => importStoreTranscript(host, "t-1", [u1], "u1")).toThrow("Cannot import over an existing conversation");

    // Importing into a fresh thread invalidates cache and records activity with order timestamp.
    const imported: Message[] = [
      { id: "i1", role: "user", kind: "text", text: "imported", at: 1000, parentId: null },
      { id: "i2", role: "bot", kind: "text", text: "done", at: 2000, turnTerminal: true, turnCompletedAt: 2500, parentId: "i1" },
    ];
    importStoreTranscript(host, "t-fresh", imported, "i2");
    expect(threads.get("t-fresh")).toBeUndefined();
    expect(activities.at(-1)).toEqual({ threadId: "t-fresh", at: 2000, forOrder: true, orderAt: 2500 });
  });
});
