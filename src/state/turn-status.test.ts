import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events";
import { forgetTurnLive, noteTurnEvent, resetTurnLive, silentSince, subscribeTurnLive, turnLive } from "./turn-status";

let seq = 0;
const note = (event: Partial<RuntimeEvent>, threadId = "t") =>
  noteTurnEvent({ eventId: `e${++seq}`, provider: "claudeAgent", threadId, createdAt: "2026-10-23T12:00:00.000Z", turnId: "turn-1", ...event } as RuntimeEvent);

afterEach(() => {
  resetTurnLive();
  vi.restoreAllMocks();
});

describe("a thread's silence", () => {
  it("restarts at every frame, even one that changes nothing on the line", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    note({ type: "content.delta", streamKind: "assistant_text", delta: "a" } as Partial<RuntimeEvent>);
    const status = turnLive("t");
    clock.mockReturnValue(5_000);
    note({ type: "content.delta", streamKind: "assistant_text", delta: "b" } as Partial<RuntimeEvent>);
    expect(silentSince("t")).toBe(5_000);
    expect(turnLive("t"), "the line's state is untouched, so nothing re-renders").toBe(status);
  });

  it("before any frame, counts from when the window first asked, however often it asks", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    expect(silentSince("t")).toBe(1_000);
    clock.mockReturnValue(90_000);
    expect(silentSince("t")).toBe(1_000);
  });

  it("does not reset silence when a server runtime.notice arrives", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    note({ type: "turn.started" });
    expect(silentSince("t")).toBe(1_000);
    clock.mockReturnValue(50_000);
    note({ type: "runtime.notice", message: "Still waiting on upstream model." } as Partial<RuntimeEvent>);
    expect(silentSince("t")).toBe(1_000);
  });
});

describe("a thread's live turn", () => {
  it("knows nothing before any frame", () => {
    expect(turnLive("t")).toEqual({ ended: false, status: null });
    expect(turnLive(undefined)).toEqual({ ended: false, status: null });
  });

  it("follows a long Write from its first byte to its own chip, then lets the chip's end clear it", () => {
    note({ type: "turn.started" });
    note({ type: "turn.progress", activity: "write", itemId: "w", bytes: 0 } as Partial<RuntimeEvent>);
    note({ type: "turn.progress", activity: "write", itemId: "w", file: "index.html", bytes: 14_500 } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "write", itemId: "w", file: "index.html", bytes: 14_500 });
    note({ type: "item.started", itemType: "tool", itemId: "w", title: "Write" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status, "the call's own chip keeps its report").toMatchObject({ file: "index.html" });
    note({ type: "item.completed", itemType: "tool", itemId: "w", ok: true } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ ended: false, status: null });
  });

  it("lets any other chip, a question or the bot's words replace the report", () => {
    note({ type: "turn.progress", activity: "write", itemId: "w", bytes: 9 } as Partial<RuntimeEvent>);
    note({ type: "item.started", itemType: "tool", itemId: "other", title: "Bash" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toBeNull();
    note({ type: "content.delta", streamKind: "assistant_text", delta: "Done" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "reply" });
    note({ type: "item.completed", itemType: "assistant_text", text: "Done" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toBeNull();
    note({ type: "content.delta", streamKind: "reasoning_text", delta: "hmm" } as Partial<RuntimeEvent>);
    note({ type: "request.opened", requestType: "permission", tool: "Bash", summary: "rm" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toBeNull();
  });

  it("ends with the turn, and a newer turn starts it over", () => {
    note({ type: "turn.progress", activity: "command", itemId: "c" } as Partial<RuntimeEvent>);
    note({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-1", ended: true, status: null });
    note({ type: "thread.token-usage.updated", input: 1, output: 1 } as Partial<RuntimeEvent>);
    expect(turnLive("t").ended, "a late frame of the ended turn does not reopen it").toBe(true);
    note({ type: "turn.started", turnId: "turn-2" });
    expect(turnLive("t")).toEqual({ turnId: "turn-2", ended: false, status: null, toolSteps: 0 });
    note({ type: "turn.completed", ok: true, turnId: "turn-2" });
    note({ type: "item.started", itemType: "tool", itemId: "retired-tool", turnId: "turn-1" });
    expect(turnLive("t")).toEqual({ turnId: "turn-2", ended: true, status: null, toolSteps: 0 });
  });

  it("counts each tool call once per turn and restarts on a new turn", () => {
    note({ type: "item.started", itemType: "tool", itemId: "a", title: "Read" } as Partial<RuntimeEvent>);
    expect(turnLive("t").toolSteps).toBe(1);
    note({ type: "item.started", itemType: "tool", itemId: "a", title: "Read" } as Partial<RuntimeEvent>);
    expect(turnLive("t").toolSteps).toBe(1);
    note({ type: "item.started", itemType: "tool", itemId: "b", title: "Bash" } as Partial<RuntimeEvent>);
    expect(turnLive("t").toolSteps).toBe(2);
    note({ type: "turn.started", turnId: "turn-2" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-2", toolSteps: 0 });
    note({ type: "item.started", itemType: "tool", itemId: "c", title: "Write", turnId: "turn-2" } as Partial<RuntimeEvent>);
    expect(turnLive("t").toolSteps).toBe(1);
  });

  it("ignores late frames from an earlier turn once the next turn has started without regressing toolSteps", () => {
    note({ type: "item.started", itemType: "tool", itemId: "a", title: "Read" } as Partial<RuntimeEvent>);
    note({ type: "item.started", itemType: "tool", itemId: "b", title: "Bash" } as Partial<RuntimeEvent>);
    expect(turnLive("t").toolSteps).toBe(2);
    note({ type: "turn.completed", turnId: "turn-1" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-1", ended: true, toolSteps: 2 });
    note({ type: "turn.started", turnId: "turn-2" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-2", toolSteps: 0 });
    note({ type: "item.started", itemType: "tool", itemId: "c", title: "Write", turnId: "turn-2" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-2", toolSteps: 1 });
    note({ type: "item.started", itemType: "tool", itemId: "a", title: "Read", turnId: "turn-1" } as Partial<RuntimeEvent>);
    expect(turnLive("t"), "a late frame from turn-1 is ignored while turn-2 is active").toMatchObject({ turnId: "turn-2", toolSteps: 1 });
    note({ type: "item.completed", itemType: "tool", itemId: "b", title: "Bash", turnId: "turn-1" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toMatchObject({ turnId: "turn-2", toolSteps: 1 });
  });

  it("carries what a call works on, how it is doing and its last output, and changes only when one of them does", () => {
    note({ type: "item.started", itemType: "tool", itemId: "c", title: "Bash" } as Partial<RuntimeEvent>);
    note({ type: "turn.progress", activity: "command", itemId: "c", target: "scrape.py", detail: "python3 scrape.py" } as Partial<RuntimeEvent>);
    const named = turnLive("t");
    expect(named.status).toEqual({ activity: "command", itemId: "c", target: "scrape.py", detail: "python3 scrape.py" });
    note({ type: "turn.progress", activity: "command", itemId: "c", target: "scrape.py", detail: "python3 scrape.py" } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toBe(named);
    note({ type: "turn.progress", activity: "command", itemId: "c", target: "scrape.py", detail: "python3 scrape.py", quiet: { kind: "busy" } } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toMatchObject({ quiet: { kind: "busy" } });
    note({ type: "turn.progress", activity: "command", itemId: "c", target: "scrape.py", quiet: { kind: "output", at: 5 }, tail: ["page 12 of 40"] } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toMatchObject({ quiet: { kind: "output", at: 5 }, tail: ["page 12 of 40"] });
    note({ type: "thread.token-usage.updated", input: 1, output: 1 } as Partial<RuntimeEvent>);
    expect(turnLive("t").status, "a token count says nothing about the call").toMatchObject({ target: "scrape.py" });
  });

  it("keeps threads apart and returns the same snapshot until something shown changes", () => {
    note({ type: "content.delta", streamKind: "assistant_text", delta: "a" } as Partial<RuntimeEvent>, "x");
    const first = turnLive("x");
    note({ type: "content.delta", streamKind: "assistant_text", delta: "b" } as Partial<RuntimeEvent>, "x");
    expect(turnLive("x")).toBe(first);
    expect(turnLive("y")).toEqual({ ended: false, status: null });
  });

  it("retains live plan steps across tool calls in the same turn and clears them on turn boundaries", () => {
    note({ type: "turn.started" });
    const plan = [
      { label: "寻找 mini app", status: "completed" as const },
      { label: "检查布局", status: "in_progress" as const },
      { label: "修改 mini app 布局", status: "pending" as const },
    ];
    note({ type: "turn.progress", activity: "tool", plan } as Partial<RuntimeEvent>);
    const withPlan = turnLive("t");
    expect(withPlan.plan).toEqual(plan);

    // Repeating the same plan does not produce a new snapshot.
    note({ type: "turn.progress", activity: "tool", plan: plan.map((s) => ({ ...s })) } as Partial<RuntimeEvent>);
    expect(turnLive("t")).toBe(withPlan);

    // Tool calls starting and completing keep the active plan intact.
    note({ type: "item.started", itemType: "tool", itemId: "b1", title: "Bash" } as Partial<RuntimeEvent>);
    note({ type: "turn.progress", activity: "command", itemId: "b1", target: "ls" } as Partial<RuntimeEvent>);
    note({ type: "item.completed", itemType: "tool", itemId: "b1", ok: true } as Partial<RuntimeEvent>);
    expect(turnLive("t").plan).toEqual(plan);

    // Retrying or finishing clears the plan.
    note({ type: "turn.retrying" } as Partial<RuntimeEvent>);
    expect(turnLive("t").plan).toBeUndefined();

    note({ type: "turn.progress", activity: "tool", plan } as Partial<RuntimeEvent>);
    expect(turnLive("t").plan).toEqual(plan);
    note({ type: "turn.completed", ok: true } as Partial<RuntimeEvent>);
    expect(turnLive("t").plan).toBeUndefined();
  });
});

describe("a turn's stages before its first word", () => {
  it("says tools are connecting while a new engine starts, thinking once it is up, and gives way to the reply", () => {
    note({ type: "turn.started", engineStart: "cold" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "connecting" });
    note({ type: "session.started", sessionId: "s" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "thinking" });
    note({ type: "content.delta", streamKind: "assistant_text", delta: "Hi" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "reply" });
  });

  it("goes straight to thinking on an engine that was already up, and never covers a running step", () => {
    note({ type: "turn.started", engineStart: "prestarted" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toBeNull();
    note({ type: "session.started", sessionId: "s" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toEqual({ activity: "thinking" });
    note({ type: "turn.progress", activity: "command", itemId: "c1" } as Partial<RuntimeEvent>);
    note({ type: "session.started", sessionId: "s" } as Partial<RuntimeEvent>);
    expect(turnLive("t").status).toMatchObject({ activity: "command" });
  });
});

describe("an engine's start with no turn shown", () => {
  it("says nothing of thinking for a thread whose turn it never saw start", () => {
    note({ type: "session.started", sessionId: "s" } as Partial<RuntimeEvent>, "quiet");
    expect(turnLive("quiet").status).toBeNull();
  });
});

describe("forgetting live turn state after a stream gap", () => {
  it("clears active turn fields, notifies subscribers, and accepts subsequent mid-turn frames without turn.started", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const onT1 = vi.fn();
    const onT2 = vi.fn();
    const onIdle = vi.fn();
    const unsub1 = subscribeTurnLive("t1", onT1);
    const unsub2 = subscribeTurnLive("t2", onT2);
    const unsubIdle = subscribeTurnLive("idle", onIdle);
    try {
      // t1 has an active turn with plan, tools, waiting and status; t2 has an ended turn.
      note({ type: "turn.started", turnId: "turn-1" }, "t1");
      note({ type: "turn.progress", activity: "tool", plan: [{ label: "step 1", status: "in_progress" }], turnId: "turn-1" } as Partial<RuntimeEvent>, "t1");
      note({ type: "item.started", itemType: "tool", itemId: "tool-1", title: "Bash", turnId: "turn-1" } as Partial<RuntimeEvent>, "t1");
      note({ type: "turn.wait_started", turnId: "turn-1" } as Partial<RuntimeEvent>, "t1");
      note({ type: "turn.started", turnId: "turn-a" }, "t2");
      note({ type: "turn.completed", ok: true, turnId: "turn-a" } as Partial<RuntimeEvent>, "t2");
      expect(turnLive("t1")).toMatchObject({ turnId: "turn-1", ended: false, waiting: "resource", toolSteps: 1 });
      expect(turnLive("t1").plan).toHaveLength(1);
      expect(turnLive("t1").startedTools).toHaveLength(1);
      expect(turnLive("t2")).toMatchObject({ turnId: "turn-a", ended: true, status: null });

      onT1.mockClear();
      onT2.mockClear();
      onIdle.mockClear();
      forgetTurnLive();

      expect(onT1).toHaveBeenCalledTimes(1);
      expect(onT2).toHaveBeenCalledTimes(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
      expect(turnLive("t1")).toEqual({ ended: false, status: null });
      expect(turnLive("t2")).toEqual({ ended: false, status: null });

      // Silence clock resets cleanly after the gap.
      clock.mockReturnValue(9_000);
      expect(silentSince("t1")).toBe(9_000);

      // Frames for new in-flight turns (without turn.started) are accepted rather than dropped.
      note({ type: "turn.progress", activity: "command", itemId: "c2", target: "ls", turnId: "turn-2" } as Partial<RuntimeEvent>, "t1");
      expect(turnLive("t1")).toMatchObject({ turnId: "turn-2", ended: false, status: { activity: "command", itemId: "c2", target: "ls" }, toolSteps: 0 });

      note({ type: "content.delta", streamKind: "assistant_text", delta: "Resumed", turnId: "turn-b" } as Partial<RuntimeEvent>, "t2");
      expect(turnLive("t2")).toMatchObject({ turnId: "turn-b", ended: false, status: { activity: "reply" } });
    } finally {
      unsub1();
      unsub2();
      unsubIdle();
    }
  });
});
