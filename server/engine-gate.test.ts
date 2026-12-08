import { describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "./contracts.ts";
import { createEngineGate, withEngineGate } from "./engine-gate.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("engine gate", () => {
  it("holds a start while the engine's copy switches, and lets it go once the switch is done", async () => {
    const gate = createEngineGate();
    const open = (await gate.shut("codex"))!;
    const started: string[] = [];
    const turn = gate.admit("codex", async () => { started.push("codex turn"); });
    const other = gate.admit("claudeAgent", async () => { started.push("claude turn"); });
    await settle();
    expect(started).toEqual(["claude turn"]);
    open();
    await turn;
    await other;
    expect(started).toEqual(["claude turn", "codex turn"]);
    expect(gate.shutNow("codex")).toBe(false);
  });

  it("shuts only once the starts already let in have settled", async () => {
    const gate = createEngineGate();
    let finishStart!: () => void;
    const starting = gate.admit("codex", () => new Promise<void>((resolve) => { finishStart = resolve; }));
    let shut = false;
    const shutting = gate.shut("codex").then((open) => { shut = true; return open; });
    await settle();
    expect(shut).toBe(false);
    finishStart();
    await starting;
    (await shutting)!();
    expect(shut).toBe(true);
  });

  it("gives up a switch whose starts never settle by the drain deadline, and lets new turns start again", async () => {
    vi.useFakeTimers();
    try {
      const gate = createEngineGate({ drainMs: 1_000 });
      void gate.admit("codex", () => new Promise<void>(() => {}));
      const shutting = gate.shut("codex");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await shutting).toBeNull();
      expect(gate.shutNow("codex")).toBe(false);
      await expect(gate.admit("codex", async () => "started")).resolves.toBe("started");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets two switches of one engine take turns, never overlap", async () => {
    const gate = createEngineGate();
    const first = (await gate.shut("codex"))!;
    let second = false;
    const next = gate.shut("codex").then((open) => { second = true; return open; });
    await settle();
    expect(second).toBe(false);
    first();
    first();
    (await next)!();
    expect(second).toBe(true);
  });

  it("puts every turn and early start of an instance through its driver's engine gate", async () => {
    const gate = createEngineGate();
    const calls: string[] = [];
    const instance = withEngineGate({
      driverKind: "codex",
      adapter: {
        sendTurn: async () => { calls.push("turn"); return { turnId: "t1" }; },
        prestart: { start: async () => { calls.push("prestart"); } },
      },
    } as unknown as Pick<ProviderInstance, "adapter" | "driverKind">, gate);
    const open = (await gate.shut("codex"))!;
    const turn = instance.adapter.sendTurn({ threadId: "th" } as never);
    const early = instance.adapter.prestart!.start({ threadId: "th" } as never, 1_000);
    await settle();
    expect(calls).toEqual([]);
    open();
    await Promise.all([turn, early]);
    expect(calls.sort()).toEqual(["prestart", "turn"]);
  });

  it("stops a turn the person stopped while it waited at the gate, as soon as it starts", async () => {
    const gate = createEngineGate();
    const calls: string[] = [];
    const instance = withEngineGate({
      driverKind: "codex",
      adapter: {
        sendTurn: async ({ threadId }: { threadId: string }) => { calls.push(`start ${threadId}`); return { turnId: `turn-${threadId}` }; },
        interruptTurn: async (threadId: string, turnId?: string) => { calls.push(`stop ${threadId} ${turnId ?? "-"}`); },
      },
    } as unknown as Pick<ProviderInstance, "adapter" | "driverKind">, gate);
    const open = (await gate.shut("codex"))!;
    const stoppedTurn = instance.adapter.sendTurn({ threadId: "a" } as never);
    const keptTurn = instance.adapter.sendTurn({ threadId: "b" } as never);
    await settle();
    await instance.adapter.interruptTurn("a" as never);
    open();
    await Promise.all([stoppedTurn, keptTurn]);
    expect(calls.filter((call) => call.endsWith(" a") || call.includes(" a "))).toEqual(["stop a -", "start a", "stop a turn-a"]);
    expect(calls.filter((call) => call.includes(" b"))).toEqual(["start b"]);
    await instance.adapter.sendTurn({ threadId: "a" } as never);
    expect(calls.at(-1)).toBe("start a");
  });
});

