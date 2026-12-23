import { describe, expect, it } from "vitest";

import { createTurnPlanTracker, formatPlanProgress } from "./turn-plan-store.ts";

describe("formatPlanProgress", () => {
  it("formats in-progress step using activeLabel when present", () => {
    expect(formatPlanProgress([
      { label: "Create repo", status: "completed" },
      { label: "Build dashboard", activeLabel: "Building dashboard", status: "in_progress" },
      { label: "Deploy", status: "pending" },
    ])).toBe("2/3 · Building dashboard");
  });

  it("falls back to first pending or last step when none is in_progress", () => {
    expect(formatPlanProgress([
      { label: "Step 1", status: "completed" },
      { label: "Step 2", status: "pending" },
    ])).toBe("1/2 · Step 2");
    expect(formatPlanProgress([
      { label: "Step 1", status: "completed" },
      { label: "Step 2", status: "completed" },
    ])).toBe("2/2 · Step 2");
    expect(formatPlanProgress([])).toBeUndefined();
    expect(formatPlanProgress(undefined)).toBeUndefined();
  });
});

describe("createTurnPlanTracker", () => {
  it("records plans on turn.progress and clears on turn lifecycle end", () => {
    const tracker = createTurnPlanTracker();
    tracker.noteEvent({
      type: "turn.progress",
      threadId: "th-1",
      plan: [
        { label: "Fetch photos", status: "completed" },
        { label: "Review photos", status: "in_progress" },
      ],
    });
    expect(tracker.summary("th-1")).toBe("2/2 · Review photos");

    tracker.noteEvent({ type: "runtime.error", threadId: "th-1", terminal: false });
    expect(tracker.summary("th-1")).toBe("2/2 · Review photos");

    tracker.noteEvent({ type: "turn.completed", threadId: "th-1" });
    expect(tracker.summary("th-1")).toBeUndefined();
    expect(tracker.get("th-1")).toBeUndefined();
  });

  it("clears plan on turn.started, turn.retrying, session.exited, and terminal runtime.error", () => {
    const tracker = createTurnPlanTracker();
    const steps = [{ label: "Work", status: "in_progress" as const }];
    for (const event of [
      { type: "turn.started" as const, threadId: "th-1" },
      { type: "turn.retrying" as const, threadId: "th-1" },
      { type: "session.exited" as const, threadId: "th-1" },
      { type: "runtime.error" as const, threadId: "th-1", terminal: true },
    ]) {
      tracker.set("th-1", steps);
      expect(tracker.summary("th-1")).toBe("1/1 · Work");
      tracker.noteEvent(event);
      expect(tracker.summary("th-1")).toBeUndefined();
    }
  });
});
