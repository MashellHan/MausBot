import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import {
  drawnAfter,
  isLiveReply,
  LIVE_ID,
  liveReplyRows,
  liveReplyText,
  liveRowOf,
  roomLiveSpeaker,
  sameShape,
  shapeOf,
  standInFor,
  windowWith,
  withLiveRows,
  type LiveReplyItem,
} from "./live-reply-rows";

function makeItem(overrides: Partial<LiveReplyItem> = {}): LiveReplyItem {
  return {
    key: "item-1",
    itemId: "item-1",
    turnId: "turn-1",
    text: "Hello world ",
    at: 1_700_000_000_000,
    done: false,
    ...overrides,
  };
}

function makeMessage(id: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    role: "bot",
    kind: "text",
    text: `msg-${id}`,
    at: 1_700_000_000_000,
    ...extra,
  } as Message;
}

describe("live-reply-rows", () => {
  it("identifies live reply ids and filters streaming text safely", () => {
    expect(isLiveReply({ id: `${LIVE_ID}abc` })).toBe(true);
    expect(isLiveReply({ id: "saved-1" })).toBe(false);

    expect(liveReplyText({ text: "<thought>plan</thought>Hello wor", done: false })).toBe("Hello ");
    expect(liveReplyText({ text: "<thought>plan</thought>Hello world", done: true })).toBe("Hello world");
    expect(liveReplyText({ text: "sk-1234567890abcdefghijklmnop ", done: false })).not.toContain("1234567890abcdefghijklmnop");
  });

  it("resolves room speakers by explicit botId or speakingNow fallback", () => {
    const speaker = roomLiveSpeaker(
      [
        { id: "bot-a", name: "Alice", color: "blue" },
        { id: "bot-b", name: "Bob", color: "green" },
      ],
      "bot-b",
    );

    expect(speaker("bot-a")).toEqual({ botId: "bot-a", name: "Alice", color: "blue" });
    expect(speaker(undefined)).toEqual({ botId: "bot-b", name: "Bob", color: "green" });
    expect(speaker("bot-unknown")).toBeUndefined();
  });

  it("memoizes liveRowOf per item and invalidates when speaker changes", () => {
    const worker = { workerId: "w1", readOnly: true as const, parentTurnId: "turn-0" };
    const item = makeItem({ botId: "bot-a", replyToId: "req-1", concurrentWorker: worker });
    const speakerA = () => ({ botId: "bot-a", name: "Alice", color: "blue" as const });
    const speakerB = () => ({ botId: "bot-a", name: "Alice Renamed", color: "blue" as const });

    const first = liveRowOf(item, speakerA);
    const second = liveRowOf(item, speakerA);
    expect(first).toBe(second);
    expect(first).toMatchObject({
      id: `${LIVE_ID}item-1`,
      role: "bot",
      kind: "text",
      text: "Hello world ",
      turnId: "turn-1",
      replyToId: "req-1",
      concurrentWorker: worker,
      from: { botId: "bot-a", name: "Alice", color: "blue" },
    });

    const renamed = liveRowOf(item, speakerB);
    expect(renamed).not.toBe(first);
    expect(renamed?.from?.name).toBe("Alice Renamed");

    expect(liveRowOf(makeItem({ text: "   ", done: false }))).toBeNull();
  });

  it("settles entries matched by savedAs or itemId and skips settled items from rows", () => {
    const settledByItem = makeItem({ key: "k1", itemId: "srv-1", text: "One ", done: true });
    const settledBySaved = makeItem({ key: "k2", itemId: undefined, savedAs: "msg-2", text: "Two ", done: true });
    const live = makeItem({ key: "k3", itemId: "srv-3", text: "Three ", done: false });

    const result = liveReplyRows(
      [settledByItem, settledBySaved, live],
      [{ id: "msg-1", itemId: "srv-1" }, { id: "msg-2" }],
    );

    expect(result.settled).toEqual(["k1", "k2"]);
    expect(result.rows.map((row) => [row.id, row.text])).toEqual([[`${LIVE_ID}k3`, "Three "]]);

    const generic = drawnAfter([live], [], () => null);
    expect(generic).toEqual({ rows: [], settled: [] });
  });

  it("appends live rows only when the window ends at the newest transcript message", () => {
    const m1 = makeMessage("m1");
    const m2 = makeMessage("m2");
    const transcript = [m1, m2];
    const item = makeItem({ key: "k1", itemId: "srv-live", text: "Live ", done: false });

    const scrolledWindow = [m1];
    const scrolledBack = withLiveRows([item], scrolledWindow, transcript);
    expect(scrolledBack.rows).toBe(scrolledWindow);
    expect(scrolledBack.settled).toEqual([]);

    const atTail = withLiveRows([item], [m1, m2], transcript);
    expect(atTail.rows.map((row) => row.id)).toEqual(["m1", "m2", `${LIVE_ID}k1`]);

    const emptyItems = withLiveRows([], [m1, m2], transcript);
    expect(emptyItems.rows).toEqual([m1, m2]);

    const noDrawn = windowWith({ rows: [], settled: ["k-done"] }, [m1, m2], transcript);
    expect(noDrawn).toEqual({ rows: [m1, m2], settled: ["k-done"] });
  });

  it("builds stable layout shapes and cached stand-in rows", () => {
    const worker = { workerId: "w2", readOnly: true as const, parentTurnId: "p1" };
    const a = shapeOf(makeItem({ text: "First words ", concurrentWorker: worker, botId: "bot-a" }));
    const b = shapeOf(makeItem({ text: "First words and more ", concurrentWorker: { ...worker }, botId: "bot-a" }));
    expect(a.shown).toBe(true);
    expect(a.harness).toBe("");
    expect(sameShape(a, b)).toBe(true);

    const hidden = shapeOf(makeItem({ text: "   ", done: false }));
    expect(hidden.shown).toBe(false);
    expect(standInFor(hidden)).toBeNull();
    expect(sameShape(a, hidden)).toBe(false);

    const speaker = roomLiveSpeaker([{ id: "bot-a", name: "Alice", color: "blue" }]);
    const firstStandIn = standInFor(a, speaker);
    const secondStandIn = standInFor(a, speaker);
    expect(firstStandIn).toBe(secondStandIn);
    expect(firstStandIn).toMatchObject({
      id: `${LIVE_ID}item-1`,
      text: "",
      from: { botId: "bot-a", name: "Alice", color: "blue" },
      concurrentWorker: worker,
    });
  });
});
