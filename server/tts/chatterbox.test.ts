import { afterEach, describe, expect, it, vi } from "vitest";
import { listChatterboxVoices, synthesizeChatterbox } from "./chatterbox.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Chatterbox request signals", () => {
  it("passes an AbortSignal timeout when listing voices and falls back cleanly on timeout", async () => {
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.signal?.aborted).toBe(false);
      return new Response(JSON.stringify({ voices: ["voice-a"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetcher);

    await expect(listChatterboxVoices("http://127.0.0.1:8004")).resolves.toEqual([
      { id: "voice-a", label: "voice-a" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);

    fetcher.mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    await expect(listChatterboxVoices("http://127.0.0.1:8004")).resolves.toEqual([
      { id: "default", label: "Default", description: "the server's built-in Chatterbox voice" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("propagates caller AbortSignal alongside the timeout guard and surfaces timeouts", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.signal?.aborted).toBe(false);
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
    }));
    vi.stubGlobal("fetch", fetcher);

    const pending = synthesizeChatterbox("hello", "voice-a", "http://127.0.0.1:8004", undefined, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/speaking timed out/);

    fetcher.mockRejectedValueOnce(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    await expect(synthesizeChatterbox("hello", "voice-a", "http://127.0.0.1:8004")).rejects.toThrow(
      /speaking timed out — the Chatterbox server at http:\/\/127\.0\.0\.1:8004 did not answer/,
    );
  });
});
