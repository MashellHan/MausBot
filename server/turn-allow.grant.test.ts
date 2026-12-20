import { describe, expect, it } from "vitest";
import { TurnAllowStore } from "./turn-allow.ts";
describe("TurnAllowStore.grantIfAllowed", () => {
  it("grants only when allowTurn, outcome=allowed-once, behavior=allow, and cardAllowsTurn are all true", () => {
    const store = new TurnAllowStore();
    store.stagePending("t1", "r1", "turn-1", "tool:claude:read");
    const pending = store.consumePending("t1", "r1");
    store.grantIfAllowed(pending, true, "unavailable", "allow", true);
    expect(store.allows("t1", "turn-1", "tool:claude:read")).toBe(false);
    store.grantIfAllowed(pending, true, "allowed-once", "deny", true);
    expect(store.allows("t1", "turn-1", "tool:claude:read")).toBe(false);
    store.grantIfAllowed(pending, true, "allowed-once", "allow", undefined);
    expect(store.allows("t1", "turn-1", "tool:claude:read")).toBe(false);
    store.grantIfAllowed(pending, false, "allowed-once", "allow", true);
    expect(store.allows("t1", "turn-1", "tool:claude:read")).toBe(false);
    store.grantIfAllowed(pending, true, "allowed-once", "allow", true);
    expect(store.allows("t1", "turn-1", "tool:claude:read")).toBe(true);
  });
});
