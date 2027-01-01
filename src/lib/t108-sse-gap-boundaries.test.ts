import { afterEach, describe, expect, it, vi } from "vitest";

import { listenLiveFrames, publishMissedFrames } from "@/lib/live-events";
import { SpokenReplyStream, type ReplySpeechSink, type SpokenReplyOwner } from "@/lib/spoken-reply-stream";
import { liveReplies, noteLiveReplyEvent, resetLiveReplies } from "@/state/live-reply";
import { noteTurnEvent, resetTurnLive, silentSince, subscribeTurnLive, turnLive } from "@/state/turn-status";
import type { RuntimeEvent } from "../../shared/runtime-events";

let seq = 0;
function makeEvent<T extends RuntimeEvent["type"]>(
  event: Omit<Extract<RuntimeEvent, { type: T }>, "eventId" | "provider" | "createdAt"> & { eventId?: string },
): RuntimeEvent {
  return { eventId: event.eventId ?? `t108-ev-${++seq}`, provider: "claudeAgent", createdAt: "2026-12-23T00:00:00.000Z", ...event } as RuntimeEvent;
}

afterEach(() => {
  resetLiveReplies();
  resetTurnLive();
  vi.restoreAllMocks();
});

describe("T108 SSE non-resumable gap clearing", () => {
  it("publishMissedFrames notifies lastFrames-only listeners, clears toolTurnSeen/lastStartedTurn, clears liveReplies, and notifies onMissedFrames", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const [onActive, onNewTurn, onSilentOnly, onMissedFrames] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    const unsubActive = subscribeTurnLive("t-active", onActive);
    const unsubNewTurn = subscribeTurnLive("t-new", onNewTurn);
    const unsubSilent = subscribeTurnLive("t-silent-only", onSilentOnly);
    const unlisten = listenLiveFrames({ onFrame: () => {}, onMissedFrames });

    try {
      silentSince("t-silent-only");
      noteTurnEvent(makeEvent<"turn.started">({ threadId: "t-active", turnId: "turn-1", type: "turn.started" }));
      noteTurnEvent(makeEvent<"item.started">({ threadId: "t-active", turnId: "turn-1", itemId: "tool-1", type: "item.started", itemType: "tool", title: "Read" }));
      noteTurnEvent(makeEvent<"turn.completed">({ threadId: "t-active", turnId: "turn-1", type: "turn.completed", ok: true }));
      noteTurnEvent(makeEvent<"turn.started">({ threadId: "t-new", turnId: "turn-a", type: "turn.started" }));
      noteTurnEvent(makeEvent<"turn.completed">({ threadId: "t-new", turnId: "turn-a", type: "turn.completed", ok: true }));
      noteLiveReplyEvent(makeEvent<"content.delta">({ threadId: "t-active", turnId: "turn-1", type: "content.delta", streamKind: "assistant_text", delta: "Pre-gap text" }));

      expect(turnLive("t-active")).toMatchObject({ turnId: "turn-1", ended: true, toolSteps: 1 });
      expect(liveReplies("t-active")).toHaveLength(1);
      onActive.mockClear(); onNewTurn.mockClear(); onSilentOnly.mockClear();

      publishMissedFrames();

      expect(onMissedFrames).toHaveBeenCalledTimes(1);
      expect(onActive).toHaveBeenCalledTimes(1);
      expect(onNewTurn).toHaveBeenCalledTimes(1);
      expect(onSilentOnly).toHaveBeenCalledTimes(1);
      expect(turnLive("t-active")).toEqual({ ended: false, status: null });
      expect(liveReplies("t-active")).toEqual([]);
      clock.mockReturnValue(5_000);
      expect(silentSince("t-silent-only")).toBe(5_000);

      // Post-gap: orphan delta before boundary is ignored; same-turn tool recount and new-turn mid-flight frames are accepted.
      noteLiveReplyEvent(makeEvent<"content.delta">({ threadId: "t-active", turnId: "turn-1", type: "content.delta", streamKind: "assistant_text", delta: "Orphan delta" }));
      expect(liveReplies("t-active")).toEqual([]);
      noteTurnEvent(makeEvent<"item.started">({ threadId: "t-active", turnId: "turn-1", itemId: "tool-1", type: "item.started", itemType: "tool", title: "Read" }));
      expect(turnLive("t-active")).toMatchObject({ turnId: "turn-1", ended: false, toolSteps: 1 });
      noteTurnEvent(makeEvent<"content.delta">({ threadId: "t-new", turnId: "turn-b", type: "content.delta", streamKind: "assistant_text", delta: "Resumed" }));
      expect(turnLive("t-new")).toMatchObject({ turnId: "turn-b", ended: false, status: { activity: "reply" } });
    } finally {
      unlisten(); unsubActive(); unsubNewTurn(); unsubSilent();
    }
  });

  it("publishMissedFrames notifies each subscriber exactly once including silence-only listeners that never saw a frame", () => {
    const onActive = vi.fn();
    const onSilentClock = vi.fn();
    const onSilenceOnly = vi.fn();
    const unsubActive = subscribeTurnLive("t-once-active", onActive);
    const unsubClock = subscribeTurnLive("t-once-clock", onSilentClock);
    const unsubSilenceOnly = subscribeTurnLive("t-once-silence-only", onSilenceOnly);
    try {
      noteTurnEvent(makeEvent<"turn.started">({ threadId: "t-once-active", turnId: "turn-1", type: "turn.started" }));
      silentSince("t-once-clock");
      onActive.mockClear();
      onSilentClock.mockClear();
      onSilenceOnly.mockClear();

      publishMissedFrames();

      expect(onActive).toHaveBeenCalledTimes(1);
      expect(onSilentClock).toHaveBeenCalledTimes(1);
      expect(onSilenceOnly).toHaveBeenCalledTimes(1);
    } finally {
      unsubActive();
      unsubClock();
      unsubSilenceOnly();
    }
  });

  it("SpokenReplyStream.forgetAll cancels concurrent in-flight streams, ignores stale forgotten-turn events, and opens clean subsequent streams", async () => {
    const pendingPrepare: Array<(blocks: string[]) => void> = [];
    const handles: Array<{ inputs: string[]; pushes: string[]; cancels: number; ends: number }> = [];
    const sink: ReplySpeechSink = {
      begin() {
        const handle = { inputs: [] as string[], pushes: [] as string[], cancels: 0, ends: 0 };
        handles.push(handle);
        return {
          push: (block) => { handle.pushes.push(block); }, end: async () => { handle.ends += 1; },
          prepare: (text) => { handle.inputs.push(text); return new Promise<string[]>((resolve) => { pendingPrepare.push(resolve); }); },
          identify: () => {}, cancel: () => { handle.cancels += 1; }, fail: () => {},
        };
      },
    };

    const ownerA: SpokenReplyOwner = { botId: "bot-a", voiceId: "v1" };
    const ownerB: SpokenReplyOwner = { botId: "bot-b", voiceId: "v2" };
    const stream = new SpokenReplyStream(sink);
    stream.onRuntimeEvent(makeEvent<"content.delta">({ threadId: "t1", turnId: "turn-1", type: "content.delta", streamKind: "assistant_text", delta: "First stale. Tail " }), ownerA);
    stream.onRuntimeEvent(makeEvent<"content.delta">({ threadId: "t2", turnId: "turn-2", type: "content.delta", streamKind: "assistant_text", delta: "Second stale. More " }), ownerB);
    await Promise.resolve();
    expect(handles).toHaveLength(2);

    stream.forgetAll();
    expect([handles[0]!.cancels, handles[1]!.cancels]).toEqual([1, 1]);

    pendingPrepare[0]!(["First stale.", "Tail "]);
    pendingPrepare[1]!(["Second stale.", "More "]);
    stream.onRuntimeEvent(makeEvent<"turn.completed">({ threadId: "t1", turnId: "turn-1", type: "turn.completed", ok: true }), ownerA);
    stream.completeBotText("t2", "turn-2", "Ignored post-gap", null);
    await Promise.resolve(); await Promise.resolve();
    expect([handles[0]!.ends, handles[1]!.ends, handles.length]).toEqual([0, 0, 2]);

    stream.onRuntimeEvent(makeEvent<"content.delta">({ threadId: "t1", turnId: "turn-3", type: "content.delta", streamKind: "assistant_text", delta: "Clean start. Next " }), ownerA);
    await Promise.resolve();
    expect(handles).toHaveLength(3);
    expect(handles[2]!.inputs).toEqual(["Clean start. Next "]);
    pendingPrepare[2]!(["Clean start.", "Next "]);
    await Promise.resolve();
    expect(handles[2]!.pushes).toEqual(["Clean start."]);
  });
});
