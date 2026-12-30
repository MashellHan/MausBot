import { describe, expect, it, vi } from "vitest";
import { createAppStore } from "./app-store";
import { optimisticMessageId } from "./optimistic-send";
import { applyRoomSnapshot, patchedGroups, roomAnswers, type GroupSnapshotAction } from "./room-frames";
import { initialState, reducer, type Action, type AppState, type Group, type Message } from "./store";

const msg = (id: string, extra: Partial<Message> = {}): Message => ({
  id, role: "bot", kind: "text", text: id, at: 1, ...extra,
});

const room = (id: string, extra: Partial<Group> = {}): Group => ({
  id, threadId: "t1", name: `Room ${id}`, memberIds: [], defaultResponder: { kind: "mentions" },
  bulletin: "", unread: false, createdAt: 1, messages: [], ...extra,
});

const makeState = (groups: Group[], extra: Partial<AppState> = {}): AppState => ({
  ...initialState, activeView: "chat", selectedId: groups[0]?.id ?? "", groups, ...extra,
});

function makeSpyStore(initial: AppState) {
  const inner = createAppStore<AppState, Action, Action>(reducer, initial, () => () => {});
  inner.handleFrames((action) => inner.dispatch(action));
  const dispatched: Action[] = [];
  const flushFrames = vi.fn(() => inner.flushFrames());
  const dispatch = vi.fn((action: Action) => { dispatched.push(action); inner.dispatch(action); });
  return {
    getState: inner.getState,
    dispatch,
    flushFrames,
    enqueueFrame: inner.enqueueFrame,
    dispatched,
  };
}

describe("patchedGroups", () => {
  it("inserts a new room at the front, normalizes null description, and defaults messages to []", () => {
    const existing = room("r1");
    const next = patchedGroups([existing], {
      id: "r2", threadId: "t2", name: "New", description: null as unknown as string,
    });
    expect(next.map((g) => g.id)).toEqual(["r2", "r1"]);
    expect(next[0]!.description).toBeUndefined();
    expect(next[0]!.messages).toEqual([]);

    const withMsgs = patchedGroups([existing], {
      id: "r3", threadId: "t3", name: "WithMsgs", description: "keep", messages: [msg("m1")],
    });
    expect(withMsgs[0]!.description).toBe("keep");
    expect(withMsgs[0]!.messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("preserves omitted fields, applies explicit clears/updates, and merges tasks via mergeTaskStamps", () => {
    const existing = room("r1", {
      section: "eng", description: "old", turnTimeoutMinutes: 30,
      messages: [msg("m1")], hasMore: true,
      tasks: [{ threadId: "t1", title: "Old", createdAt: 1, updatedAt: 500, lastThreadOrderAt: 400 }],
    });

    const omitted = patchedGroups([existing], { id: "r1", name: "Renamed" });
    expect(omitted[0]).toMatchObject({
      name: "Renamed", section: "eng", description: "old", turnTimeoutMinutes: 30, hasMore: true,
    });
    expect(omitted[0]!.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(omitted[0]!.tasks).toEqual(existing.tasks);

    const updated = patchedGroups([existing], {
      id: "r1",
      section: "ops",
      description: null as unknown as string,
      turnTimeoutMinutes: null,
      tasks: [
        { threadId: "t1", title: "T1", createdAt: 1, updatedAt: 200, lastThreadOrderAt: 100 },
        { threadId: "t2", title: "T2", createdAt: 2, updatedAt: 600 },
      ],
    });
    expect(updated[0]!.section).toBe("ops");
    expect(updated[0]!.description).toBeUndefined();
    expect(updated[0]!.turnTimeoutMinutes).toBeUndefined();
    expect(updated[0]!.tasks).toEqual([
      { threadId: "t1", title: "T1", createdAt: 1, updatedAt: 500, lastThreadOrderAt: 400 },
      { threadId: "t2", title: "T2", createdAt: 2, updatedAt: 600 },
    ]);

    const timed = patchedGroups([existing], { id: "r1", section: undefined, turnTimeoutMinutes: 15 });
    expect(timed[0]!.section).toBeUndefined();
    expect(timed[0]!.turnTimeoutMinutes).toBe(15);
  });

  it("strips thread-scoped fields on stale-thread frames without messages while applying room-level fields", () => {
    const keptUsage: NonNullable<Group["usage"]> = { input: 10, output: 2, costUsd: null, turns: 1 };
    const staleUsage: NonNullable<Group["usage"]> = { input: 999, output: 88, costUsd: null, turns: 9 };
    const keptMemberContext: NonNullable<Group["memberContext"]> = { b1: { tokens: 5, window: 100 } };
    const staleMemberContext: NonNullable<Group["memberContext"]> = { b2: { tokens: 88, window: 100 } };
    const existing = room("r1", {
      threadId: "t1", pinnedCwd: "/kept", pinnedMessageId: "pm1",
      usage: keptUsage,
      memberContext: keptMemberContext,
      busyBotId: "b1", turnStartedAt: 111, section: "eng", unread: false,
      messages: [msg("m1")],
    });
    const next = patchedGroups([existing], {
      id: "r1", threadId: "t-other", name: "Updated", section: "ops", unread: true,
      pinnedCwd: "/stale", pinnedMessageId: "pm-stale",
      usage: staleUsage,
      memberContext: staleMemberContext,
      busyBotId: "b2", turnStartedAt: 999,
    });
    expect(next[0]).toMatchObject({
      threadId: "t1", name: "Updated", section: "ops", unread: true,
      pinnedCwd: "/kept", pinnedMessageId: "pm1",
      usage: keptUsage, memberContext: keptMemberContext,
      busyBotId: "b1", turnStartedAt: 111,
    });
    expect(next[0]!.messages.map((m) => m.id)).toEqual(["m1"]);
  });

  it("applies new threadId, messages, and hasMore when patch includes messages", () => {
    const existing = room("r1", { threadId: "t1", messages: [msg("old")], hasMore: true });
    const withMore = patchedGroups([existing], {
      id: "r1", threadId: "t2", messages: [msg("new1")], hasMore: true,
    });
    expect(withMore[0]).toMatchObject({ threadId: "t2", hasMore: true });
    expect(withMore[0]!.messages.map((m) => m.id)).toEqual(["new1"]);

    const withoutMore = patchedGroups([withMore[0]!], {
      id: "r1", threadId: "t3", messages: [msg("new2")],
    });
    expect(withoutMore[0]).toMatchObject({ threadId: "t3", hasMore: false });
    expect(withoutMore[0]!.messages.map((m) => m.id)).toEqual(["new2"]);
  });
});

describe("applyRoomSnapshot", () => {
  it("returns exact state unchanged when action.group.id is absent from state.groups", () => {
    const state = makeState([room("r1")]);
    const action: GroupSnapshotAction = {
      type: "groupSnapshot", group: { id: "missing", threadId: "t1", messages: [msg("m1")] },
      since: {}, heldAtStart: [], selectThreadId: "t1",
    };
    expect(applyRoomSnapshot(state, action, reducer)).toBe(state);
  });

  it("drops snapshot patch on transcriptGeneration mismatch while still selecting only if selectThreadId matches", () => {
    const existing = room("r1", { threadId: "t1", messages: [msg("current")], unread: true });
    const state = makeState([existing], {
      activeView: "routines", selectedId: "other", transcriptGeneration: { t1: 2 },
    });

    const noSelect = applyRoomSnapshot(state, {
      type: "groupSnapshot", group: { id: "r1", threadId: "t1", messages: [msg("stale")] },
      since: { t1: 1 }, heldAtStart: [], selectThreadId: "t2",
    }, reducer);
    expect(noSelect).toBe(state);

    const withSelect = applyRoomSnapshot(state, {
      type: "groupSnapshot", group: { id: "r1", threadId: "t1", messages: [msg("stale")] },
      since: { t1: 1 }, heldAtStart: [], selectThreadId: "t1",
    }, reducer);
    expect(withSelect.activeView).toBe("chat");
    expect(withSelect.selectedId).toBe("r1");
    expect(withSelect.groups[0]!.messages.map((m) => m.id)).toEqual(["current"]);
  });

  it("folds snapshot onto streamed updates, tail messages, pre-shared drops, and optimistic sends", () => {
    const heldPre = msg("pre-only");
    const heldShared = msg("m1", { text: "held-m1" });
    const streamedEdit = msg("m2", { text: "edited-live" });
    const streamedTail = msg("m3", { text: "tail-live" });
    const optKeepId = optimisticMessageId("s-keep");
    const optDropId = optimisticMessageId("s-drop");
    const optKeep = msg(optKeepId, { role: "user", sendId: "s-keep" });
    const optDrop = msg(optDropId, { role: "user", sendId: "s-drop" });

    const shown = room("r1", {
      threadId: "t1",
      messages: [heldPre, optKeep, heldShared, streamedEdit, optDrop, streamedTail],
    });
    const state = makeState([shown], { transcriptGeneration: { t1: 1 } });

    const next = applyRoomSnapshot(state, {
      type: "groupSnapshot",
      group: {
        id: "r1", threadId: "t1",
        messages: [
          msg("m1", { text: "snap-m1" }),
          msg("m2", { text: "stale-snap-m2" }),
          msg("srv-drop", { role: "user", sendId: "s-drop" }),
        ],
      },
      since: { t1: 1 },
      heldAtStart: [heldPre, heldShared, optKeep, optDrop],
    }, reducer);

    const ids = next.groups[0]!.messages.map((m) => [m.id, m.text]);
    expect(ids).toEqual([
      ["m1", "snap-m1"],
      ["m2", "edited-live"],
      ["srv-drop", "srv-drop"],
      [optKeepId, optKeepId],
      ["m3", "tail-live"],
    ]);
  });

  it("drops non-optimistic held messages and preserves streamed messages on an empty snapshot", () => {
    const held = msg("gone");
    const streamed = msg("live");
    const state = makeState([room("r1", { threadId: "t1", messages: [held, streamed] })]);
    const next = applyRoomSnapshot(state, {
      type: "groupSnapshot", group: { id: "r1", threadId: "t1", messages: [] },
      since: {}, heldAtStart: [held],
    }, reducer);
    expect(next.groups[0]!.messages.map((m) => m.id)).toEqual(["live"]);
  });

  it("dispatches select only when the resulting room matches selectThreadId", () => {
    const spy = vi.fn(reducer);
    const state = makeState([room("r1", { threadId: "t1" })], { activeView: "routines", selectedId: "other" });

    const unmatched = applyRoomSnapshot(state, {
      type: "groupSnapshot", group: { id: "r1", threadId: "t2", messages: [msg("m1")] },
      since: {}, heldAtStart: [], selectThreadId: "t1",
    }, spy);
    expect(spy.mock.calls.map(([, a]) => a.type)).toEqual(["groupPatched"]);
    expect(unmatched.selectedId).toBe("other");

    spy.mockClear();
    const matched = applyRoomSnapshot(state, {
      type: "groupSnapshot", group: { id: "r1", threadId: "t2", messages: [msg("m1")] },
      since: {}, heldAtStart: [], selectThreadId: "t2",
    }, spy);
    expect(spy.mock.calls.map(([, a]) => a.type)).toEqual(["groupPatched", "select"]);
    expect(matched.activeView).toBe("chat");
    expect(matched.selectedId).toBe("r1");
  });
});

describe("roomAnswers", () => {
  it("always calls flushFrames before inspecting state and ignores invalid or overtaken responses", () => {
    const store = makeSpyStore(makeState([room("r1", { threadId: "t1" }), room("r2", { threadId: "t1" })]));
    const acknowledge = vi.fn();
    const answer = roomAnswers(store, acknowledge);

    const first = answer("r1", true);
    first(undefined);
    first({});
    first({ group: { id: "r2", threadId: "t1" } });
    expect(store.flushFrames).toHaveBeenCalledTimes(3);
    expect(store.dispatch).not.toHaveBeenCalled();

    // Queued frame is flushed before inspecting state (select moves selectedId away before selectThread check).
    const flushedCheck = answer("r1", false, () => "t1");
    store.enqueueFrame({ type: "select", id: "r2" });
    flushedCheck({ group: { id: "r1", threadId: "t1", messages: [msg("m1")] } });
    expect(store.flushFrames).toHaveBeenCalledTimes(4);
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: undefined });

    // navigates: false keeps revision; navigating on another room does not overtake r1.
    const sameRev = answer("r1", false);
    answer("r2", true);
    first({ group: { id: "r1", threadId: "t1", name: "First" } });
    expect(store.getState().groups[0]!.name).toBe("First");

    // A newer navigating call for r1 overtakes both earlier r1 handles.
    const newer = answer("r1", true);
    sameRev({ group: { id: "r1", threadId: "t1", name: "Stale" } });
    expect(store.getState().groups[0]!.name).toBe("First");
    newer({ group: { id: "r1", threadId: "t1", name: "Latest" } });
    expect(store.getState().groups[0]!.name).toBe("Latest");
    expect(store.flushFrames).toHaveBeenCalledTimes(7);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("passes selectThreadId only when activeView and selectedId are unchanged and selectThread matches r.group.threadId", () => {
    const state = makeState([room("r1", { threadId: "t1" }), room("r2", { threadId: "t1" })], {
      activeView: "chat", selectedId: "r1",
    });
    const store = makeSpyStore(state);
    const answer = roomAnswers(store, vi.fn());

    const match = answer("r1", true, () => "t2");
    match({ group: { id: "r1", threadId: "t2", messages: [] } });
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: "t2" });

    const mismatchThread = answer("r1", true, () => "t3");
    mismatchThread({ group: { id: "r1", threadId: "t2", messages: [] } });
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: undefined });

    const noneThread = answer("r1", true, () => undefined);
    noneThread({ group: { id: "r1", threadId: "t2", messages: [] } });
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: undefined });

    const viewChanged = answer("r1", true, () => "t2");
    store.dispatch({ type: "showRoutines" });
    viewChanged({ group: { id: "r1", threadId: "t2", messages: [] } });
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: undefined });

    store.dispatch({ type: "select", id: "r1" });
    const selectedChanged = answer("r1", true, () => "t2");
    store.dispatch({ type: "select", id: "r2" });
    selectedChanged({ group: { id: "r1", threadId: "t2", messages: [] } });
    expect(store.dispatched.at(-1)).toMatchObject({ type: "groupSnapshot", selectThreadId: undefined });
  });

  it("acknowledges unread target thread after dispatch via room.tasks or room.unread fallback, and skips negative cases", () => {
    // 1. room.tasks per-thread unread -> transitions to read on select
    const tasksState = makeState([
      room("r1", {
        threadId: "t1",
        unread: false,
        tasks: [{ threadId: "t1", title: "T1", createdAt: 1, unread: true }],
      }),
    ]);
    const tasksStore = makeSpyStore(tasksState);
    const ackTasks = vi.fn();
    roomAnswers(tasksStore, ackTasks)("r1", true, () => "t1")({
      group: { id: "r1", threadId: "t1", messages: [msg("m1")] },
    });
    expect(ackTasks).toHaveBeenCalledTimes(1);
    expect(ackTasks).toHaveBeenCalledWith("r1", "t1");

    // 2. Fallback room.unread when tasks is absent -> transitions to read on select
    const fallbackState = makeState([room("r1", { threadId: "t1", unread: true, tasks: undefined })]);
    const fallbackStore = makeSpyStore(fallbackState);
    const ackFallback = vi.fn();
    roomAnswers(fallbackStore, ackFallback)("r1", true, () => "t1")({
      group: { id: "r1", threadId: "t1", messages: [msg("m1")] },
    });
    expect(ackFallback).toHaveBeenCalledTimes(1);
    expect(ackFallback).toHaveBeenCalledWith("r1", "t1");

    // 3. Negative: already read before dispatch
    const ackAlreadyRead = vi.fn();
    roomAnswers(fallbackStore, ackAlreadyRead)("r1", true, () => "t1")({
      group: { id: "r1", threadId: "t1", messages: [msg("m2")] },
    });
    expect(ackAlreadyRead).not.toHaveBeenCalled();

    // 4. Negative: navigated away before answer (target becomes undefined)
    const awayStore = makeSpyStore(makeState([
      room("r1", { threadId: "t1", unread: true }),
      room("r2", { threadId: "t1", unread: false }),
    ]));
    const ackAway = vi.fn();
    const handleAway = roomAnswers(awayStore, ackAway)("r1", true, () => "t1");
    awayStore.dispatch({ type: "select", id: "r2" });
    handleAway({ group: { id: "r1", threadId: "t1", messages: [msg("m1")] } });
    expect(ackAway).not.toHaveBeenCalled();

    // 5. Negative: still unread after dispatch, or post-dispatch view is no longer chat on groupId
    let mockState = makeState([room("r1", { threadId: "t1", unread: true })]);
    const stickyUnreadStore = {
      getState: () => mockState,
      flushFrames: vi.fn(),
      dispatch: vi.fn(() => {
        mockState = makeState([room("r1", { threadId: "t1", unread: true })]);
      }),
    };
    const ackSticky = vi.fn();
    roomAnswers(stickyUnreadStore, ackSticky)("r1", true, () => "t1")({
      group: { id: "r1", threadId: "t1", messages: [] },
    });
    expect(ackSticky).not.toHaveBeenCalled();

    let postNavState = makeState([room("r1", { threadId: "t1", unread: true })]);
    const postNavStore = {
      getState: () => postNavState,
      flushFrames: vi.fn(),
      dispatch: vi.fn(() => {
        postNavState = makeState([room("r1", { threadId: "t1", unread: false })], { activeView: "routines" });
      }),
    };
    const ackPostNav = vi.fn();
    roomAnswers(postNavStore, ackPostNav)("r1", true, () => "t1")({
      group: { id: "r1", threadId: "t1", messages: [] },
    });
    expect(ackPostNav).not.toHaveBeenCalled();
  });
});
