import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events";
import { SYSTEM_PERMISSIONS, type ResolvedSystemPermission, type SystemPermissionId } from "../../shared/permissions";
import { primaryPermissionActionId } from "@/components/SystemPermissionCard";
import { liveReplies, noteLiveReplyEvent, resetLiveReplies } from "@/state/live-reply";

let seq = 0;
const send = (threadId: string, body: Record<string, unknown>) =>
  noteLiveReplyEvent({ eventId: `lr-${++seq}`, provider: "claudeAgent", threadId, createdAt: "2026-11-11T12:00:00.000Z", ...body } as RuntimeEvent);

afterEach(() => resetLiveReplies());

describe("Live-reply thread bounds and primary permission action fallback", () => {
  it("preserves LRU-touched threads past MAX_THREADS", () => {
    send("t-0", { type: "turn.started", turnId: "turn-0", replyToId: "u-0" });
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "hi ", turnId: "turn-0", itemId: "i-0" });
    for (let i = 1; i < 200; i += 1) {
      send(`t-${i}`, { type: "turn.started", turnId: "turn-1" });
      send(`t-${i}`, { type: "content.delta", streamKind: "assistant_text", delta: "ok ", turnId: "turn-1", itemId: `i-${i}` });
    }
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "there ", turnId: "turn-0", itemId: "i-0" });
    send("t-200", { type: "content.delta", streamKind: "assistant_text", delta: "new ", turnId: "turn-1", itemId: "i-200" });
    expect(liveReplies("t-1")).toEqual([]);
    expect(liveReplies("t-0")[0]?.replyToId).toBe("u-0");
  });

  it("skips empty turnMeta allocation when events lack replyToId and concurrentWorker", () => {
    resetLiveReplies();
    send("t-0", { type: "turn.started", turnId: "turn-0", replyToId: "u-0" });
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "hi ", turnId: "turn-0", itemId: "i-0" });
    for (let i = 1; i <= 205; i += 1) {
      send(`t-${i}`, { type: "turn.started", turnId: "turn-1" });
    }
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "next ", turnId: "turn-0", itemId: "i-0b" });
    expect(liveReplies("t-0").find((item) => item.itemId === "i-0b")?.replyToId).toBe("u-0");
  });

  it("skips pending automation and selects actionable unavailable permission", () => {
    const makeEntry = (id: SystemPermissionId, status: ResolvedSystemPermission["status"]): ResolvedSystemPermission => ({
      definition: SYSTEM_PERMISSIONS.find((item) => item.id === id)!,
      status,
      highlighted: false,
    });
    expect(primaryPermissionActionId([makeEntry("automation", "pending"), makeEntry("microphone", "unavailable")], true, true)).toBe("microphone");
  });
});
