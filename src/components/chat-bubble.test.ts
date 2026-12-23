import { describe, expect, it } from "vitest";

import type { TranscriptItem } from "@/lib/activity-runs";
import type { Message } from "@/state/store";
import {
  bubbleGroup,
  bubbleJoins,
  cardTucks,
  isBotTextRow,
  isChatRowVisible,
  isRoomRowVisible,
  joinedCorners,
  needsStamp,
  plainBotBubble,
  quietRow,
  shouldCollapseUserMessage,
  SIMPLE_BOT_BUBBLE,
  SIMPLE_BUBBLE_MAX,
  SIMPLE_BUBBLE_TEXT,
  SIMPLE_STACKED,
  SIMPLE_USER_BUBBLE,
  simpleRowLayout,
  STAMP_GAP_MS,
  type TranscriptSlot,
} from "./chat-bubble";

const MINUTE = 60_000;
const BASE_AT = new Date(2026, 10, 16, 10, 0, 0, 0).getTime();

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-1",
    role: "bot",
    kind: "text",
    text: "Hello",
    at: BASE_AT,
    ...overrides,
  } as Message;
}

describe("style helpers and shouldCollapseUserMessage", () => {
  it("exports simple bubble tokens and switches plainBotBubble between simple and full modes", () => {
    expect(SIMPLE_BUBBLE_TEXT).toBe("text-[15px] leading-[22px]");
    expect(SIMPLE_BOT_BUBBLE).toContain(SIMPLE_BUBBLE_TEXT);
    expect(SIMPLE_USER_BUBBLE).toContain("bg-bubble-user");
    expect(SIMPLE_STACKED).toBe("-mt-3");

    expect(plainBotBubble(true)).toContain(SIMPLE_BUBBLE_MAX);
    expect(plainBotBubble(true)).toContain(SIMPLE_BOT_BUBBLE);
    expect(plainBotBubble(false)).toContain("rounded-2xl");
    expect(plainBotBubble(false)).not.toContain("--chat-bubble-inset");
  });

  it("collapses unexpanded user messages past 600 chars or 8 lines", () => {
    expect(shouldCollapseUserMessage("a".repeat(600), false)).toBe(false);
    expect(shouldCollapseUserMessage("a".repeat(601), false)).toBe(true);
    expect(shouldCollapseUserMessage("a".repeat(601), true)).toBe(false);

    const eightLines = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
    const nineLines = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    expect(shouldCollapseUserMessage(eightLines, false)).toBe(false);
    expect(shouldCollapseUserMessage(nineLines, false)).toBe(true);
    expect(shouldCollapseUserMessage(nineLines, true)).toBe(false);
  });

  it("returns logical corner radii for joined start/end bubbles", () => {
    expect(joinedCorners("start", { above: false, below: false })).toBe("");
    expect(joinedCorners("start", { above: true, below: false })).toBe("rounded-ss-[6px]");
    expect(joinedCorners("start", { above: false, below: true })).toBe("rounded-es-[6px]");
    expect(joinedCorners("start", { above: true, below: true })).toBe("rounded-ss-[6px] rounded-es-[6px]");
    expect(joinedCorners("end", { above: true, below: false })).toBe("rounded-se-[6px]");
    expect(joinedCorners("end", { above: false, below: true })).toBe("rounded-ee-[6px]");
    expect(joinedCorners("end", { above: true, below: true })).toBe("rounded-se-[6px] rounded-ee-[6px]");
  });
});

describe("bubbleGroup, isBotTextRow, and quietRow", () => {
  it("classifies normal bot/user text rows and excludes special cards, peer messages, and pure thought/system leaks", () => {
    const botMsg = makeMessage({ role: "bot", text: "Ready." });
    const userMsg = makeMessage({ role: "user", text: "Thanks!" });
    expect(bubbleGroup(botMsg, "bot-1")).toBe("bot");
    expect(isBotTextRow(botMsg, "bot-1")).toBe(true);
    expect(bubbleGroup(userMsg, "bot-1")).toBe("user");
    expect(isBotTextRow(userMsg, "bot-1")).toBe(false);

    expect(bubbleGroup(makeMessage({ kind: "activity" }), "bot-1")).toBeNull();
    expect(
      bubbleGroup(makeMessage({ publishedPage: { id: "p1", title: "Doc" } as unknown as Message["publishedPage"] }), "bot-1"),
    ).toBeNull();
    expect(
      bubbleGroup(makeMessage({ automation: { action: "create", routineId: "r1" } as unknown as Message["automation"] }), "bot-1"),
    ).toBeNull();
    expect(
      bubbleGroup(makeMessage({ helperFollowup: {} as unknown as Message["helperFollowup"] }), "bot-1"),
    ).toBeNull();

    const peerUser = makeMessage({ role: "user", text: "[From @Scout (bot) · message · x] Check this" });
    expect(bubbleGroup(peerUser, "bot-1")).toBeNull();

    const peerBotReq = makeMessage({
      role: "bot",
      text: "Please inspect",
      from: { botId: "bot-2", name: "Scout", color: "chrome" },
      roomRequest: { id: "req-1", phase: "request" },
    });
    expect(bubbleGroup(peerBotReq, "bot-1")).toBeNull();
    expect(bubbleGroup(peerBotReq, "bot-2")).toBe("bot");

    const pureThought = makeMessage({ role: "bot", text: "<thought>internal plan</thought>" });
    expect(bubbleGroup(pureThought, "bot-1")).toBeNull();
    const thoughtWithAttachment = makeMessage({
      role: "bot",
      text: "<thought>internal plan</thought>",
      attachments: [{ id: "a1", kind: "file", name: "out.txt" }] as unknown as Message["attachments"],
    });
    expect(bubbleGroup(thoughtWithAttachment, "bot-1")).toBe("bot");

    const pureSystem = makeMessage({ role: "bot", text: "WAITING_FOR_BACKGROUND_TASK" });
    expect(bubbleGroup(pureSystem, "bot-1")).toBeNull();
  });

  it("identifies quiet rows across reactions, digests, tool steps, status activities, and failed turns", () => {
    expect(quietRow(makeMessage({ reaction: "👍" }), true)).toBe(true);
    expect(quietRow(makeMessage({ helperFollowup: {} as unknown as Message["helperFollowup"] }), true)).toBe(true);

    const digest = makeMessage({ kind: "digest" });
    expect(quietRow(digest, false)).toBe(true);
    expect(quietRow(digest, true)).toBe(false);

    const toolStep = makeMessage({ kind: "activity", tool: { name: "Bash", ok: true } });
    expect(quietRow(toolStep, false)).toBe(true);
    expect(quietRow(toolStep, true)).toBe(false);

    const statusAct = makeMessage({ kind: "activity", tool: { name: "notice: Something happened" } });
    expect(quietRow(statusAct, false)).toBe(false);

    const failedTurn = makeMessage({
      kind: "activity",
      tool: { name: "error: Rate limit exceeded", ok: false },
    });
    expect(quietRow(failedTurn, false)).toBe(false);

    const commAct = makeMessage({
      kind: "activity",
      comm: { groupId: "g-1", withBotId: "bot-2", withName: "Scout", withColor: "chrome" },
    });
    expect(quietRow(commAct, false)).toBe(false);
  });
});

describe("bubbleJoins, cardTucks, and needsStamp", () => {
  it("joins adjacent visible bubbles of the same group across hidden rows unless a break stands between them", () => {
    const slots: TranscriptSlot[] = [
      { group: "bot", hidden: false, breakBefore: true, breakAfter: false },
      { group: null, hidden: true, breakBefore: false, breakAfter: false },
      { group: "bot", hidden: false, breakBefore: false, breakAfter: true },
      { group: "bot", hidden: false, breakBefore: false, breakAfter: false },
      { group: "user", hidden: false, breakBefore: false, breakAfter: false },
      { group: "user", hidden: false, breakBefore: true, breakAfter: false },
    ];
    expect(bubbleJoins(slots)).toEqual([
      { above: false, below: true },
      { above: false, below: false },
      { above: true, below: false },
      { above: false, below: false },
      { above: false, below: false },
      { above: false, below: false },
    ]);
  });

  it("tucks cards under their own bot's bubble and bubbles under their card, while skipping two bubbles or stamped/broken rows", () => {
    const slots: TranscriptSlot[] = [
      { group: "bot", hidden: false, breakBefore: true, breakAfter: false, stamped: true, sender: "bot-1" },
      { group: null, hidden: true, breakBefore: false, breakAfter: false, sender: "bot-1" },
      { group: null, hidden: false, breakBefore: false, breakAfter: false, stamped: false, sender: "bot-1" },
      { group: "bot", hidden: false, breakBefore: false, breakAfter: false, stamped: false, sender: "bot-1" },
      { group: "bot", hidden: false, breakBefore: false, breakAfter: false, stamped: false, sender: "bot-1" },
      { group: null, hidden: false, breakBefore: false, breakAfter: false, stamped: true, sender: "bot-1" },
      { group: null, hidden: false, breakBefore: false, breakAfter: false, stamped: false, sender: "bot-2" },
    ];
    expect(cardTucks(slots)).toEqual([false, false, true, true, false, false, false]);
  });

  it("stamps on first row, local day change, or Simple mode gap >= STAMP_GAP_MS", () => {
    const first = makeMessage({ at: BASE_AT });
    expect(needsStamp(undefined, first, false)).toBe(true);

    const sameDayUnderGap = makeMessage({ at: BASE_AT + STAMP_GAP_MS - 1 });
    const sameDayAtGap = makeMessage({ at: BASE_AT + STAMP_GAP_MS });
    expect(needsStamp(first, sameDayUnderGap, true)).toBe(false);
    expect(needsStamp(first, sameDayAtGap, true)).toBe(true);
    expect(needsStamp(first, sameDayAtGap, false)).toBe(false);

    const nextDay = makeMessage({ at: new Date(2026, 10, 17, 0, 5, 0, 0).getTime() });
    expect(needsStamp(first, nextDay, false)).toBe(true);
  });
});

describe("simpleRowLayout", () => {
  it("computes joins and tucks across hidden tool runs, unread dividers, cancelled rows, and offer breaks", () => {
    const items: TranscriptItem[] = [
      { kind: "message", message: makeMessage({ id: "b1", role: "bot", text: "First line", at: BASE_AT }) },
      {
        kind: "run",
        id: "run-1",
        messages: [makeMessage({ id: "t1", kind: "activity", at: BASE_AT + MINUTE })],
      },
      { kind: "message", message: makeMessage({ id: "b2", role: "bot", text: "Second line", at: BASE_AT + 2 * MINUTE }) },
      {
        kind: "message",
        message: makeMessage({
          id: "card-1",
          role: "bot",
          kind: "text",
          text: "Published",
          publishedPage: { id: "p1", title: "Summary" } as unknown as Message["publishedPage"],
          at: BASE_AT + 3 * MINUTE,
        }),
      },
      {
        kind: "message",
        message: makeMessage({ id: "b3", role: "bot", text: "Unread follow-up", at: BASE_AT + 4 * MINUTE }),
      },
      {
        kind: "message",
        message: makeMessage({
          id: "b4",
          role: "bot",
          text: "The request was cancelled by the client.",
          at: BASE_AT + 5 * MINUTE,
        }),
      },
    ];

    const hiddenTools = simpleRowLayout(items, {
      botId: "bot-1",
      showToolCalls: false,
      unreadIds: new Set(["b3"]),
    });
    expect(hiddenTools.joins).toEqual([
      { above: false, below: true },
      { above: false, below: false },
      { above: true, below: false },
      { above: false, below: false },
      { above: false, below: false },
      { above: false, below: false },
    ]);
    expect(hiddenTools.tucks).toEqual([false, false, false, true, false, true]);

    const visibleTools = simpleRowLayout(items, {
      botId: "bot-1",
      showToolCalls: true,
      unreadIds: null,
    });
    expect(visibleTools.joins[0]).toEqual({ above: false, below: false });
    expect(visibleTools.joins[2]).toEqual({ above: false, below: false });
    expect(visibleTools.tucks[3]).toBe(true);
    expect(visibleTools.tucks[4]).toBe(true);
  });

  it("breaks joins around setupOffer and automation rows", () => {
    const items: TranscriptItem[] = [
      {
        kind: "message",
        message: makeMessage({
          id: "b1",
          role: "bot",
          text: "Setup ready",
          setupOffer: { kind: "connect" } as unknown as Message["setupOffer"],
          at: BASE_AT,
        }),
      },
      { kind: "message", message: makeMessage({ id: "b2", role: "bot", text: "After offer", at: BASE_AT + MINUTE }) },
    ];
    const layout = simpleRowLayout(items, { botId: "bot-1", showToolCalls: false, unreadIds: null });
    expect(layout.joins).toEqual([
      { above: false, below: false },
      { above: false, below: false },
    ]);
    expect(layout.tucks).toEqual([false, false]);
  });

  it("caps Simple bubbles through the --chat-bubble-inset token so phone widths can tighten the end gutter", () => {
    expect(SIMPLE_BUBBLE_MAX).toBe("max-w-[min(var(--chat-bubble-max),var(--chat-bubble-pct),calc(100%-var(--chat-bubble-inset,82px)))]");
  });
});

describe("the time under a run's last bubble", () => {
  const base = new Date(2026, 11, 13, 9, 0).getTime();
  const text = (id: string, second: number, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: `Line ${id}`, at: base + second * 1_000, ...extra });
  const one = (message: Message): TranscriptItem => ({ kind: "message", message });

  it("ends the run above the unread line when the first unread row is a hidden tool step", () => {
    const step: Message = { id: "s1", role: "bot", kind: "activity", text: "Read a file", at: base + 2_000, tool: { name: "read_file" } } as Message;
    const items: TranscriptItem[] = [one(text("b1", 1)), { kind: "run", id: "r1", messages: [step] }, one(text("b2", 3))];
    const layout = simpleRowLayout(items, { botId: "pepper", showToolCalls: false, unreadIds: new Set(["s1", "b2"]) });
    expect(layout.timeBelow[0]).toBe(true);
    expect(layout.joins[0]).toEqual({ above: false, below: false });
    expect(layout.joins[2]).toEqual({ above: false, below: false });
  });

  it("ends the run above a generated picture's card, without a time on the card's own row", () => {
    const media = text("m1", 2, { text: "", media: { status: "done" } as Message["media"] });
    const layout = simpleRowLayout([one(text("b1", 1)), one(media), one(text("b2", 3))], { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(layout.timeBelow).toEqual([true, false, true]);
  });

  it("keeps one time for a run of plain bubbles", () => {
    const layout = simpleRowLayout([one(text("b1", 1)), one(text("b2", 2))], { botId: "pepper", showToolCalls: false, unreadIds: null });
    expect(layout.timeBelow).toEqual([false, true]);
  });
});

describe("isChatRowVisible and isRoomRowVisible", () => {
  it("hides tool steps, subagents, digests, and wait continuations in Simple mode while showing them in Advanced mode", () => {
    const toolStep = makeMessage({ id: "t1", role: "bot", kind: "activity", tool: { name: "Bash", ok: true } });
    const notice = makeMessage({ id: "n1", role: "bot", kind: "activity", tool: { name: "notice:Skill updated" } });
    const subagent = makeMessage({ id: "s1", role: "bot", kind: "subagent" });
    const digest = makeMessage({ id: "d1", role: "bot", kind: "digest" });
    const userMsg = makeMessage({ id: "u1", role: "user", kind: "text", text: "Hello" });
    const waitCont = makeMessage({ id: "w1", role: "user", kind: "text", text: "Continue", waitContinuation: true });

    expect(isChatRowVisible(toolStep, false, "bot-1")).toBe(false);
    expect(isChatRowVisible(toolStep, true, "bot-1")).toBe(true);
    expect(isChatRowVisible(notice, false, "bot-1")).toBe(true);
    expect(isChatRowVisible(subagent, true, "bot-1")).toBe(false);
    expect(isChatRowVisible(digest, false, "bot-1")).toBe(false);
    expect(isChatRowVisible(digest, true, "bot-1")).toBe(true);
    expect(isChatRowVisible(userMsg, false, "bot-1")).toBe(true);
    expect(isChatRowVisible(waitCont, true, "bot-1")).toBe(false);

    expect(isRoomRowVisible(toolStep, false)).toBe(false);
    expect(isRoomRowVisible(toolStep, true)).toBe(true);
    expect(isRoomRowVisible(notice, false)).toBe(true);
    expect(isRoomRowVisible(subagent, true)).toBe(false);
    expect(isRoomRowVisible(userMsg, false, new Set(["u1"]))).toBe(false);
  });
});
