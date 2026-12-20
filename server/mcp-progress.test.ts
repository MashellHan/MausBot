import { afterEach, describe, expect, it, vi } from "vitest";
import { createProgressTimeout, defaultMaxTotalTimeoutMs, MAX_MCP_CALL_TIMEOUT_MS } from "./mcp-progress.ts";

describe("createProgressTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps touch() renewals when maxTotalMs equals idleMs (e.g. 60m call timeout)", () => {
    vi.useFakeTimers();
    const fired: Array<"idle" | "total"> = [];
    const cap = defaultMaxTotalTimeoutMs(MAX_MCP_CALL_TIMEOUT_MS);
    expect(cap).toBe(MAX_MCP_CALL_TIMEOUT_MS);

    const handle = createProgressTimeout(100, 100, (kind) => fired.push(kind));
    vi.advanceTimersByTime(60);
    handle.touch();
    vi.advanceTimersByTime(60);
    expect(fired).toEqual(["total"]);
    handle.clear();
  });

  it("clamps idle timeout to maxTotalMs and still enforces total cap when maxTotalMs < idleMs", () => {
    vi.useFakeTimers();
    const fired: Array<"idle" | "total"> = [];
    const handle = createProgressTimeout(500, 120, (kind) => fired.push(kind));
    vi.advanceTimersByTime(70);
    handle.touch();
    vi.advanceTimersByTime(60);
    expect(fired).toEqual(["total"]);
    handle.clear();
  });

  it("fires once at idle when silent and never fires after clear()", () => {
    vi.useFakeTimers();
    const silent: Array<"idle" | "total"> = [];
    createProgressTimeout(100, 300, (kind) => silent.push(kind));
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(300);
    expect(silent).toEqual(["idle"]);

    const cancelled: Array<"idle" | "total"> = [];
    const cleared = createProgressTimeout(100, 100, (kind) => cancelled.push(kind));
    cleared.clear();
    vi.advanceTimersByTime(500);
    expect(cancelled).toEqual([]);
  });
});
