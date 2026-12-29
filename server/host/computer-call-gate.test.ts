import { expect, it, vi } from "vitest";
import { createComputerCallGate, fromEarlierTurn, takesAsked } from "./computer-call-gate.ts";
import type { AutoVmClaimSlot } from "../auto-vm-claims.ts";

it.each([5_000, 5_001, 8_000, 45_000, 45_001])("checks concurrent startup at %i ms", async (duration) => {
  vi.useFakeTimers();
  try {
    const owner = { threadId: "t", generation: "g", botId: "b" };
    const start = Date.now();
    const slot: AutoVmClaimSlot = {
      owner, lazy: true,
      claim: async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(duration);
        slot.localVmStartup = { start, end: Date.now() };
      },
    };
    const gate = createComputerCallGate({
      autoVmClaims: new Map([["t", slot]]),
      sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 0 },
      computerGateAnswers: {
        waitForClaim: async (claim: Promise<void>) => { await claim; return false; },
        personCame: () => false,
        waited: () => "expired",
      },
      turnComputerResources: new Map(),
      internalCapabilityIsActive: () => true,
      COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
      COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
    } as unknown as Parameters<typeof createComputerCallGate>[0]);
    const [first, second] = await Promise.all([gate(owner), gate(owner)]);
    expect(first.held).toBe(duration > 45_000);
    expect(first.takeSequence).toBe(duration > 45_000 ? undefined : 0);
    expect(first.startupMs).toBe(duration > 45_000 ? undefined : duration);
    expect(second.held).toBe(duration > 5_000);
    expect(second.startupMs).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("says how often people took a computer, and for which turn it answers, only when asked: %s", async (countTakes) => {
  const owner = { threadId: "t", generation: "g", botId: "b", turnStartedAt: 12 };
  const gate = createComputerCallGate({
    autoVmClaims: new Map(), turnComputerResources: new Map(),
    sharedVm: { snapshot: () => ({ held: false, helpReason: null }), takeSequence: () => 7 },
    computerGateAnswers: { personCame: () => false },
    internalCapabilityIsActive: () => true,
    COMPUTER_CALL_WAIT_MS: 45_000, COMPUTER_CALL_ACT_WITHIN_MS: 5_000,
    COMPUTER_CALL_POLL_MS: 250, COMPUTER_WAIT_MAX_MS: 60_000,
  } as unknown as Parameters<typeof createComputerCallGate>[0]);
  expect(await gate(owner, undefined, undefined, undefined, countTakes)).toEqual({ held: false, helpOpen: false, ...(countTakes ? { takeSequence: 7, turn: 12 } : {}) });
});

it.each([
  ["", [undefined, false]],
  ["takes=", [undefined, true]],
  ["takes=0", [0, true]],
  ["takes=12", [12, true]],
  ["takes=-1", [undefined, true]],
  ["takes=1.5", [undefined, true]],
  ["takes=9007199254740993", [undefined, true]],
])("reads what a check asks about takes from %j", (query, asked) => {
  expect(takesAsked(new URLSearchParams(query))).toEqual(asked);
});

it.each([
  ["99", 100, true],
  ["100", 100, true],
  ["101", 100, false],
  [null, 100, false],
  ["soon", 100, false],
  ["99", undefined, false],
])("knows a call of an earlier turn by when it was sent: at %j in a turn begun at %s", (arrived, turnStartedAt, earlier) => {
  expect(fromEarlierTurn(arrived, { turnStartedAt })).toBe(earlier);
});
