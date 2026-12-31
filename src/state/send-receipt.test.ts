import { describe, expect, it, vi } from "vitest";

import { applyGroupSendReceipt, readDirectSendReceipt, readSteerQueuedReceipt } from "./send-receipt";

describe("readDirectSendReceipt", () => {
  it("accepts a transcript row or a queued chip", () => {
    expect(readDirectSendReceipt({ message: { id: "m1" }, threadId: "t1" })).toEqual({
      kind: "message", threadId: "t1", message: { id: "m1" },
    });
    expect(readDirectSendReceipt({ queued: true, threadId: "t1", queueId: "q1", reason: "capacity" })).toEqual({
      kind: "queued", threadId: "t1", queueId: "q1", reason: "capacity",
    });
  });

  it("treats a queued answer with no queue id as missing", () => {
    expect(readDirectSendReceipt({ queued: true, threadId: "t1" })).toEqual({ kind: "missing" });
    expect(readDirectSendReceipt({ ok: true })).toEqual({ kind: "missing" });
    expect(readDirectSendReceipt(null)).toEqual({ kind: "missing" });
  });
});

describe("applyGroupSendReceipt", () => {
  it("dispatches messageAdded and forkPanelMessage on a message receipt", () => {
    const dispatch = vi.fn();
    const steerQueued = vi.fn();
    const missing = vi.fn();
    applyGroupSendReceipt({
      body: { threadId: "gt1", message: { id: "m1", text: "hi" } },
      sendId: "s1",
      text: "hi",
      arrived: () => false,
      dispatch,
      steerQueued,
      missing,
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "messageAdded", threadId: "gt1", message: { id: "m1", text: "hi" } });
    expect(dispatch).toHaveBeenCalledWith({ type: "forkPanelMessage", threadId: "gt1", message: { id: "m1", text: "hi" } });
    expect(steerQueued).not.toHaveBeenCalled();
    expect(missing).not.toHaveBeenCalled();
  });

  it("replaces optimistic row with pendingQueued and steers when followUp is steer", () => {
    const dispatch = vi.fn();
    const steerQueued = vi.fn();
    const missing = vi.fn();
    applyGroupSendReceipt({
      body: { queued: true, threadId: "gt1", queueId: "q1" },
      sendId: "s1",
      text: "queued room line",
      mentions: ["b1"],
      replyToId: "m0",
      channelMode: "goal",
      followUp: "steer",
      arrived: () => false,
      dispatch,
      steerQueued,
      missing,
    });
    expect(dispatch).toHaveBeenCalledWith({ type: "optimisticMessageRemoved", threadId: "gt1", sendId: "s1" });
    expect(dispatch).toHaveBeenCalledWith({
      type: "pendingQueued",
      threadId: "gt1",
      queueId: "q1",
      text: "queued room line",
      pointedChips: undefined,
      pointed: undefined,
      mentions: ["b1"],
      replyToId: "m0",
      channelMode: "goal",
    });
    expect(steerQueued).toHaveBeenCalledWith("gt1", "q1");
    expect(missing).not.toHaveBeenCalled();
  });

  it("does not invoke missing when the send already arrived via live events", () => {
    const dispatch = vi.fn();
    const steerQueued = vi.fn();
    const missing = vi.fn();
    applyGroupSendReceipt({
      body: { ok: true },
      sendId: "s1",
      text: "hi",
      arrived: () => true,
      dispatch,
      steerQueued,
      missing,
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
    expect(missing).not.toHaveBeenCalled();
  });

  it("invokes missing when receipt has neither message nor queued and send has not arrived", () => {
    const dispatch = vi.fn();
    const steerQueued = vi.fn();
    const missing = vi.fn();
    applyGroupSendReceipt({
      body: {},
      sendId: "s1",
      text: "hi",
      arrived: () => false,
      dispatch,
      steerQueued,
      missing,
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(steerQueued).not.toHaveBeenCalled();
    expect(missing).toHaveBeenCalledOnce();
  });
});

describe("readSteerQueuedReceipt", () => {
  it("keeps a steered row and a queued fallback apart", () => {
    expect(readSteerQueuedReceipt({
      steered: true, threadId: "t1", messages: [{ id: "m1" }], queueIds: ["q1"],
    })).toMatchObject({ kind: "steered", threadId: "t1", queueIds: ["q1"] });
    expect(readSteerQueuedReceipt({ queued: true, threadId: "t1" })).toEqual({ kind: "queued", threadId: "t1" });
    expect(readSteerQueuedReceipt({ queued: true, threadId: "t1", blockedBy: "images" }))
      .toEqual({ kind: "queued", threadId: "t1", blockedBy: "images" });
  });

  it("treats an empty steer answer as missing", () => {
    expect(readSteerQueuedReceipt({ ok: true })).toEqual({ kind: "missing" });
  });
});
