import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { traceToolLook } from "../shared/usage-trace.ts";
import { otherToolsHarmless } from "./saved-steps/rules.ts";
import type { Message } from "./store.ts";
import {
  engineIdleMs,
  EXPENSIVE_IDLE_MS,
  EXPENSIVE_UNWATCHED_IDLE_MS,
  keepWarm,
  sessionIdlePolicy,
  stopIdleClose,
  UNWATCHED_IDLE_MS,
  warmEngineKeys,
  type WarmEngine,
} from "./drivers/session-idle.ts";
import { useCodexTurns } from "./testing/codex-driver-turns.ts";
import { forgetPresence, sawThread } from "./thread-presence.ts";

vi.mock("./drivers/codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./drivers/codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

const GB = 1024 ** 3;
const DESKTOP_BYTES = 16 * GB;

afterEach(() => {
  for (const key of warmEngineKeys()) stopIdleClose(key, null);
  forgetPresence();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("cross-engine plan contracts in saved-steps and usage-trace", () => {
  const toolLine = (name: string): Message => ({
    id: `m-${name}`,
    at: 1,
    role: "bot",
    kind: "activity",
    tool: { name, ok: true, itemId: `item-${name}` },
  });

  it("treats update_steps, namespaced update_steps, and set_plan as harmless in saved-steps", () => {
    expect(otherToolsHarmless([toolLine("update_steps"), toolLine("default_api:update_steps")])).toBe(true);
    expect(otherToolsHarmless([toolLine("Run mcp_agents_set_plan"), toolLine("mcp__agents__set_plan")])).toBe(true);
    expect(otherToolsHarmless([toolLine("update_steps_log")])).toBe(false);
    expect(otherToolsHarmless([toolLine("Bash")])).toBe(false);
  });

  it("maps namespaced plan tools to plan icons without matching lookalikes", () => {
    expect(traceToolLook("default_api:update_steps")).toEqual({ icon: "plan" });
    expect(traceToolLook("mcp__agents__set_plan")).toEqual({ icon: "plan" });
    expect(traceToolLook("Run mcp_agents_set_plan")).toEqual({ icon: "plan" });
    expect(traceToolLook("update_steps_log")).toEqual({ icon: "tool" });
  });
});

describe("session-idle desktop downgrade and eviction order", () => {
  const now = 1_800_000_000_000;
  const desktop = { enabled: false, headroom: () => 1 };
  const warmFor = (threadId: string, closed: string[]): WarmEngine => ({
    threadId,
    idle: () => true,
    close: () => { closed.push(threadId); },
  });

  it("downgrades desktop expensive keep-alive under memory pressure and after watched window expiry", () => {
    const policy = sessionIdlePolicy("ACP", {}, DESKTOP_BYTES, "expensive");
    sawThread("watched-acp", now - 5 * 60_000);
    expect(engineIdleMs("watched-acp", policy, desktop, now, DESKTOP_BYTES, () => 8 * GB)).toBe(EXPENSIVE_IDLE_MS);
    expect(engineIdleMs("watched-acp", policy, desktop, now, DESKTOP_BYTES, () => 2 * GB)).toBe(10 * 60_000);
    expect(engineIdleMs("watched-acp", policy, desktop, now + 31 * 60_000, DESKTOP_BYTES, () => 8 * GB)).toBe(EXPENSIVE_UNWATCHED_IDLE_MS);
    expect(engineIdleMs("watched-acp", policy, desktop, now + 31 * 60_000, DESKTOP_BYTES, () => 2 * GB)).toBe(UNWATCHED_IDLE_MS);
  });

  it("evicts a newer unwatched engine before an older watched one", () => {
    const closed: string[] = [];
    const capTwo = (key: string, threadId: string) =>
      keepWarm(key, warmFor(threadId, closed), { bytes: DESKTOP_BYTES }, () => 8 * GB, () => Infinity, () => 2);
    sawThread("watched-old");
    capTwo("watched-old", "watched-old");
    capTwo("unwatched-new", "unwatched-new");
    capTwo("third", "third");
    expect(closed).toEqual(["unwatched-new"]);
  });

  it("moves a watched engine to the MRU tail via sawThread touchWarm without re-arming", () => {
    for (const key of warmEngineKeys()) stopIdleClose(key, null);
    forgetPresence();
    const closed: string[] = [];
    const capTwo = (key: string, threadId: string) =>
      keepWarm(key, warmFor(threadId, closed), { bytes: DESKTOP_BYTES }, () => 8 * GB, () => Infinity, () => 2);
    sawThread("watched-a");
    sawThread("watched-b");
    capTwo("watched-a", "watched-a");
    capTwo("watched-b", "watched-b");
    sawThread("watched-a");
    capTwo("watched-c", "watched-c");
    expect(closed).toEqual(["watched-b"]);
  });
});

describe("Codex connection input refusal with whitespace-only recoveryText", () => {
  const fx = useCodexTurns();

  it("invalidates the resumed cursor instead of rebuilding when recoveryText is blank", async () => {
    vi.stubEnv("FAKE_CODEX_CONNECTION_REFUSAL", "resumed-only");
    await fx.create({ mode: "connection-input-refused", environment: { HOME: fx.scratch, CODEX_HOME: join(fx.scratch, ".codex") } });
    const { turnId } = await fx.instance.adapter.sendTurn({
      threadId: "t-blank-recovery",
      text: "continue",
      resumeCursor: "stale-blank-thread",
      recoveryText: "   \n\t  ",
    });
    const completed = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: false, stopReason: "refusal", invalidatedSessionId: "stale-blank-thread" });
    expect(fx.recorder.events.some((event) => event.type === "session.started" && event.turnId === turnId && event.rebuilt)).toBe(false);
  });
});
