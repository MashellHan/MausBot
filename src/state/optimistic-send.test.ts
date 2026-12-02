import { describe, expect, it } from "vitest";
import { leafAfterOptimisticRollback, optimisticUserMessage } from "./optimistic-send";
import type { Message } from "./store";

describe("leafAfterOptimisticRollback", () => {
  const msg = (id: string, patch: Partial<Message> = {}): Message => ({
    id, role: "bot", kind: "text", text: id, at: 1, ...patch,
  });

  it("walks parent links rather than array order when a late parent insertion lands after its children", () => {
    const root = msg("root", { role: "user" });
    const optimistic = optimisticUserMessage("Follow up", "s1", undefined, root.id);
    const reply = msg("live-reply", { parentId: "inserted" });
    const inserted = msg("inserted", { parentId: root.id });
    expect(leafAfterOptimisticRollback([root, optimistic, reply, inserted], optimistic)).toBe(reply.id);
  });

  it("falls back to the optimistic send's parent when no later real message extends it", () => {
    const root = msg("root", { role: "user" });
    const optimistic = optimisticUserMessage("Hello", "s1", undefined, root.id);
    const sibling = optimisticUserMessage("Queued 2", "s2", undefined, optimistic.id);
    expect(leafAfterOptimisticRollback([root, optimistic, sibling], optimistic)).toBe(root.id);
  });
});
