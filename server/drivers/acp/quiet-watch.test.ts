import { afterEach, expect, it, vi } from "vitest";
import * as status from "./quiet-status.ts";
import { startAcpQuietWatch } from "./quiet-watch.ts";
import type { AcpSession, AcpTurn } from "./turn-state.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("calls an engine computing flat out over an open connection busy in its first notice", async () => {
  vi.useFakeTimers();
  vi.stubEnv("OMB_ACP_QUIET_NOTICE_MS", "60000");
  vi.stubEnv("OMB_ACP_QUIET_TICK_MS", "15000");
  vi.spyOn(status, "sampleProcessTree")
    .mockResolvedValueOnce({ connections: 1, cpuMs: 0 })
    .mockResolvedValueOnce({ connections: 1, cpuMs: 15_000 });
  const current = { state: { settled: false }, asks: new Map(), runningTools: new Set() } as unknown as AcpTurn;
  const session = { current, child: { pid: 123 }, acp: { lastInboundAt: Date.now() } } as unknown as AcpSession;
  const notice = vi.fn();
  startAcpQuietWatch({ support: { displayName: "Agent", quietConnection: "model" }, session, current, notice, stuckAfterMs: 30_000 });
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notice).toHaveBeenCalledOnce();
    expect(notice.mock.calls[0]?.[0]).toContain("busy on this computer");
  } finally {
    current.stopQuietWatch?.();
  }
});
