import { lazyClaimFailedText, lazyClaimRetryText, settledWithin, startAutoVmClaim, startupOverlap, type AutoVmClaimSlot, type AutoVmClaimTable } from "../auto-vm-claims.ts";
import { CONTROL_BUSY, CONTROL_HANDED_BACK, CONTROL_WAITED, type ControlState } from "../control-client.ts";
import { computerPersonAwayText } from "../computer-wait.ts";
import { yourComputerWaiting, type yourComputerCallFrom } from "../your-computer-consent.ts";
import type { TurnOwner } from "../turn-resources.ts";
import type { createSharedVmControl } from "./shared-vm-control.ts";

export interface ComputerGateAnswers {
  waitForClaim?(claim: Promise<void>, deadline: number, owner: TurnOwner, person: { held: () => boolean; lastTake: () => number }, tookFrom: number, signal?: AbortSignal): Promise<boolean>;
  retry?(owner: TurnOwner, personHeld: boolean, fallback: string): string;
  held?(reason: string, helpOpen: boolean): ControlState;
  contention?(owner: TurnOwner): string | undefined;
  personCame?(owner: TurnOwner, person: { held: () => boolean; lastTake: () => number }, tookFrom: number): boolean;
  waited?(owner: TurnOwner): string;
}

/** What a check asks about people taking the computer, as the gate's last two arguments: `takes` asks for the count so far,
 * `takes=<count>` whether a person took this computer after that count. */
export function takesAsked(query: URLSearchParams): [since: number | undefined, countTakes: boolean] {
  const count = query.get("takes");
  const since = count !== null && /^\d+$/.test(count) ? Number(count) : undefined;
  return [Number.isSafeInteger(since) ? since : undefined, count !== null];
}

/** Whether a call sent at `arrived`, by this machine's clock, was sent before the turn began: the bridge and its bearer outlast a
 * turn, so a call that waited in the bridge must not act on the next turn's leave, nor be journalled as the next turn's. */
export function fromEarlierTurn(arrived: string | null, turn: { turnStartedAt?: number }): boolean {
  return arrived !== null && turn.turnStartedAt !== undefined && Number(arrived) <= turn.turnStartedAt;
}

export function createComputerCallGate<T extends { threadId: string; generation: string; botId: string; turnStartedAt?: number }>(deps: {
  autoVmClaims: AutoVmClaimTable;
  sharedVm: ReturnType<typeof createSharedVmControl> & { takeSequence?: () => number; lastTake?: (botId: string, threadId: string) => number };
  computerGateAnswers?: ComputerGateAnswers;
  turnComputerResources: ReadonlyMap<string, { owner: TurnOwner; resource: string }>;
  claimTurnResource: (owner: TurnOwner, resource: string) => boolean;
  internalCapabilityIsActive: (capability: T) => boolean;
  COMPUTER_CALL_WAIT_MS: number;
  COMPUTER_CALL_ACT_WITHIN_MS: number;
  COMPUTER_CALL_POLL_MS: number;
  COMPUTER_WAIT_MAX_MS: number;
}) {
  const { autoVmClaims, sharedVm, computerGateAnswers, turnComputerResources, claimTurnResource, internalCapabilityIsActive, COMPUTER_CALL_WAIT_MS, COMPUTER_CALL_ACT_WITHIN_MS, COMPUTER_CALL_POLL_MS, COMPUTER_WAIT_MAX_MS } = deps;
  return computerCallGate;

  /** Waits here up to COMPUTER_CALL_WAIT_MS; a call that waited through a person's hold, or whose turn ended, is never performed. `since`, a `takeSequence`, is where a call that waited its turn counts takes from. */
  async function computerCallGate(internalCapability: T, signal?: AbortSignal, call?: ReturnType<typeof yourComputerCallFrom>, since?: number, countTakes = false): Promise<ControlState> {
    const { botId, threadId, generation } = internalCapability;
    const askedAt = Date.now();
    const deadline = askedAt + COMPUTER_CALL_WAIT_MS;
    let initiator: AutoVmClaimSlot | undefined;
    let personHeld = false; const owner = { threadId, generation }, person = { held: () => sharedVm.snapshot(botId, threadId).held, lastTake: () => sharedVm.lastTake?.(botId, threadId) ?? 0 }, tookFrom = Math.min(since ?? Infinity, sharedVm.takeSequence?.() ?? 0);
    for (;;) {
      const snapshot = sharedVm.snapshot(botId, threadId);
      const helpOpen = snapshot.helpReason !== null;
      const slot = autoVmClaims.get(threadId);
      const lazyClaim = slot && slot.owner.generation === generation ? slot : undefined;
      let held: ControlState;
      if (snapshot.held && snapshot.heldSinceMs !== null && Date.now() - snapshot.heldSinceMs >= COMPUTER_WAIT_MAX_MS) {
        return { held: true, helpOpen, blockedReason: computerPersonAwayText(COMPUTER_WAIT_MAX_MS) };
      } else if (snapshot.held) {
        personHeld = true;
        held = { held: true, helpOpen, reason: "person" };
      } else if (lazyClaim?.failed) {
        // A rejected lazy claim refuses every screen call for the rest of the generation: never forward onto a desktop this turn never claimed.
        return { held: true, helpOpen: false, blockedReason: lazyClaimFailedText(lazyClaim) };
      } else if (lazyClaim?.lazy && !lazyClaim.claimed) {
        if (!lazyClaim.begin) initiator = lazyClaim;
        startAutoVmClaim(autoVmClaims, threadId, generation, call);
        if (lazyClaim.begin && Date.now() < deadline && !signal?.aborted) {
          if (computerGateAnswers?.waitForClaim) {
            if (await computerGateAnswers.waitForClaim(lazyClaim.begin, deadline, owner, person, tookFrom, signal)) personHeld = true;
          } else {
            await settledWithin(lazyClaim.begin, deadline - Date.now(), signal);
          }
          if (lazyClaim.claimed || lazyClaim.failed || sharedVm.snapshot(botId, threadId).held) continue;
          if (lazyClaim.retryReason) return { held: true, helpOpen: false, blockedReason: computerGateAnswers?.retry?.(owner, personHeld, lazyClaimRetryText(lazyClaim)) ?? lazyClaimRetryText(lazyClaim) };
        }
        const pendingReason = yourComputerWaiting(threadId, generation) ?? computerGateAnswers?.contention?.(owner) ?? lazyClaim.pendingReason ?? CONTROL_BUSY;
        held = computerGateAnswers?.held?.(pendingReason, helpOpen) ?? { held: true, helpOpen: false, blockedReason: pendingReason }; personHeld ||= held.reason === "person";
      } else {
        const computer = turnComputerResources.get(threadId);
        if (computer && computer.owner.generation === generation && !claimTurnResource(computer.owner, computer.resource)) {
          const busyReason = computerGateAnswers?.contention?.(computer.owner) ?? CONTROL_BUSY;
          held = computerGateAnswers?.held?.(busyReason, helpOpen) ?? { held: true, helpOpen: false, blockedReason: busyReason }; personHeld ||= held.reason === "person";
        } else if (!internalCapabilityIsActive(internalCapability)) {
          // A call from a turn that is over never reaches the screen.
          return { held: true, helpOpen, blockedReason: "This turn no longer has this computer, so this call was not performed." };
        } else if (personHeld || (computerGateAnswers?.personCame ? computerGateAnswers.personCame(owner, person, tookFrom) : person.lastTake() > tookFrom)) {
          return { held: true, helpOpen, blockedReason: CONTROL_HANDED_BACK };
        } else {
          const now = Date.now();
          const startupMs = startupOverlap(askedAt, now, initiator === lazyClaim ? initiator : undefined);
          if (signal?.aborted || now > deadline || now - askedAt - startupMs > COMPUTER_CALL_ACT_WITHIN_MS) {
            return { held: true, helpOpen, blockedReason: computerGateAnswers?.waited?.(owner) ?? CONTROL_WAITED };
          }
          return { held: false, helpOpen, ...(countTakes || lazyClaim?.localVmStartup ? { takeSequence: tookFrom } : {}), ...(countTakes ? { turn: internalCapability.turnStartedAt } : {}), ...(startupMs ? { startupMs } : {}) };
        }
      }
      if (Date.now() >= deadline || signal?.aborted || !internalCapabilityIsActive(internalCapability)) return held;
      await settledWithin(null, Math.min(COMPUTER_CALL_POLL_MS, deadline - Date.now()), signal);
    }
  }
}
