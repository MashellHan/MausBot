import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnCliMock = vi.fn();
const killCliTreeMock = vi.fn(async (..._args: unknown[]) => undefined);

vi.mock("../../procs.ts", async () => {
  const actual = await vi.importActual<typeof import("../../procs.ts")>("../../procs.ts");
  return {
    ...actual,
    spawnCli: (...args: unknown[]) => spawnCliMock(...args),
    killCliTree: (...args: unknown[]) => killCliTreeMock(...args),
  };
});

import { DATA_DIR } from "../../config.ts";
import {
  catalogFromOpenCodeSession,
  DISCOVERY_TIMEOUT_MS,
  discoveryDirectory,
  forgetDiscoveryDirectory,
  labelForModel,
  probeOpenCodeSession,
  providerLabel,
  surveyOpenCodeEfforts,
  validModelSlug,
} from "./opencode-probe.ts";

class FakeAcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: Array<Record<string, unknown>> = [];
  private buffer = "";

  constructor(onMessage?: (msg: Record<string, unknown>, child: FakeAcpChild) => void) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        this.received.push(parsed);
        onMessage?.(parsed, this);
      }
    });
  }

  send(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  sendRaw(line: string): void {
    this.stdout.write(line);
  }
}

function makeSessionPayload(options: {
  sessionId?: string;
  currentValue?: string;
  models?: Array<{ value: string; name: string }>;
  grouped?: boolean;
  effort?: { currentValue?: string; options: Array<{ value: string; name: string }> };
} = {}) {
  const modelEntries = options.models ?? [
    { value: "opencode/big-pickle", name: "opencode/Big Pickle" },
    { value: "openrouter/claude-3-5-sonnet", name: "OpenRouter/Claude 3.5 Sonnet" },
  ];
  const configOptions: unknown[] = [
    {
      id: "model",
      type: "select",
      currentValue: options.currentValue ?? modelEntries[0]?.value,
      options: options.grouped ? [{ group: "All", options: modelEntries }] : modelEntries,
    },
  ];
  if (options.effort) {
    configOptions.push({
      id: "effort",
      type: "select",
      currentValue: options.effort.currentValue,
      options: options.effort.options,
    });
  }
  return {
    sessionId: options.sessionId ?? "sess-1",
    configOptions,
  };
}

const discoveryPath = join(DATA_DIR, "providers", "opencode", "discovery");
const ledgerPath = join(discoveryPath, ".openmaus-probe-sessions.json");

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  forgetDiscoveryDirectory();
  if (existsSync(ledgerPath)) rmSync(ledgerPath, { force: true });
});

describe("opencode-probe pure helpers", () => {
  it("formats model and provider labels with known aliases", () => {
    expect(providerLabel("opencode")).toBe("Zen");
    expect(providerLabel("opencode-go")).toBe("Go");
    expect(providerLabel("openrouter")).toBe("OpenRouter");
    expect(providerLabel("my-custom_provider.v2")).toBe(labelForModel("my-custom_provider.v2"));
    expect(labelForModel("gpt-5_mini.fast")).toContain("5");
    expect(DISCOVERY_TIMEOUT_MS).toBe(20_000);
  });

  it("validates model slugs and rejects whitespace, missing slashes, or control characters", () => {
    expect(validModelSlug("opencode/big-pickle")).toBe(true);
    expect(validModelSlug("openrouter/anthropic/claude-3.7-sonnet")).toBe(true);
    expect(validModelSlug("")).toBe(false);
    expect(validModelSlug("no-slash")).toBe(false);
    expect(validModelSlug("/leading")).toBe(false);
    expect(validModelSlug("trailing/")).toBe(false);
    expect(validModelSlug("opencode/has space")).toBe(false);
    expect(validModelSlug("opencode/has\ttab")).toBe(false);
    expect(validModelSlug("opencode/bad\u0007bell")).toBe(false);
    expect(validModelSlug("opencode/bad\u001fctrl")).toBe(false);
  });

  it("extracts deduplicated, normalized catalog options from flat and grouped configOptions", () => {
    const flat = catalogFromOpenCodeSession(makeSessionPayload({
      currentValue: "opencode/big-pickle",
      models: [
        { value: "opencode/big-pickle", name: "OpenCode Zen/Big Pickle" },
        { value: "opencode-go/kimi-k2", name: "Kimi K2" },
        { value: "opencode/big-pickle", name: "OpenCode Zen/Big Pickle" },
        { value: "openrouter/empty-name", name: "   " },
        { value: "invalid-no-slash", name: "Invalid" },
      ],
    }));
    expect(flat).toEqual({
      current: "opencode/big-pickle",
      options: [
        { id: "opencode/big-pickle", label: "Zen · Big Pickle" },
        { id: "opencode-go/kimi-k2", label: "Go · Kimi K2" },
        { id: "openrouter/empty-name", label: `OpenRouter · ${labelForModel("empty-name")}` },
      ],
    });

    const grouped = catalogFromOpenCodeSession(makeSessionPayload({
      grouped: true,
      currentValue: undefined,
      models: [{ value: "openrouter/o3-mini", name: "openrouter/O3 Mini" }],
    }));
    expect(grouped).toEqual({
      current: "openrouter/o3-mini",
      options: [{ id: "openrouter/o3-mini", label: "OpenRouter · O3 Mini" }],
    });
  });

  it("returns null from catalogFromOpenCodeSession for missing, empty, or all-invalid sessions", () => {
    expect(catalogFromOpenCodeSession(null)).toBeNull();
    expect(catalogFromOpenCodeSession({})).toBeNull();
    expect(catalogFromOpenCodeSession({ configOptions: [{ id: "effort", type: "select", options: [] }] })).toBeNull();
    expect(catalogFromOpenCodeSession({
      configOptions: [{ id: "model", type: "select", options: [{ value: "bad-slug", name: "Bad" }] }],
    })).toBeNull();
    expect(catalogFromOpenCodeSession({
      configOptions: [{ id: "model", type: "select", currentValue: 42, options: [{ value: "opencode/alpha", name: "Alpha" }] }],
    })).toEqual({
      current: null,
      options: [{ id: "opencode/alpha", label: "Zen · Alpha" }],
    });
  });
});

describe("discoveryDirectory & surveyOpenCodeEfforts", () => {
  it("initializes and caches the isolated git discovery directory until forgotten", async () => {
    const first = await discoveryDirectory();
    expect(first).toBe(discoveryPath);
    expect(existsSync(first)).toBe(true);
    // Caching returns the same promise/path without re-initializing.
    const cached = await discoveryDirectory();
    expect(cached).toBe(first);

    // Pre-existing marker short-circuits git initialization after forgetting the cache.
    const marker = join(first, ".openmaus-project");
    if (!existsSync(marker)) writeFileSync(marker, "marker\n");
    forgetDiscoveryDirectory();
    const afterForget = await discoveryDirectory();
    expect(afterForget).toBe(first);
    expect(existsSync(marker)).toBe(true);
  });

  it("surveys per-model efforts sequentially via surveyOpenCodeEfforts and ignores mismatched currentValue answers", async () => {
    const session = makeSessionPayload({
      sessionId: "sess-effort",
      models: [
        { value: "opencode/fast", name: "Fast" },
        { value: "opencode/deep", name: "Deep" },
        { value: "opencode/mismatch", name: "Mismatch" },
      ],
    });
    const requests: Array<{ method: string; params: unknown }> = [];
    const efforts = await surveyOpenCodeEfforts(async (method, params) => {
      requests.push({ method, params });
      const value = (params as { value?: string }).value;
      if (value === "opencode/deep") {
        return {
          configOptions: [
            { id: "model", type: "select", currentValue: value, options: [{ value, name: "Deep" }] },
            { id: "effort", type: "select", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ],
        };
      }
      if (value === "opencode/mismatch") {
        return {
          configOptions: [
            { id: "model", type: "select", currentValue: "opencode/other", options: [{ value: "opencode/other", name: "Other" }] },
            { id: "effort", type: "select", options: [{ value: "high", name: "High" }] },
          ],
        };
      }
      return {
        configOptions: [
          { id: "model", type: "select", currentValue: value, options: [{ value, name: "Fast" }] },
        ],
      };
    }, session, 2_000);

    expect(requests.map((r) => r.method)).toEqual([
      "session/set_config_option",
      "session/set_config_option",
      "session/set_config_option",
    ]);
    expect(efforts.get("opencode/fast")).toEqual([]);
    expect(efforts.get("opencode/deep")).toEqual([
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ]);
    expect(efforts.has("opencode/mismatch")).toBe(false);
  });
});

describe("probeOpenCodeSession", () => {
  it("completes initialize -> session/new -> effort survey -> session/delete and ignores malformed stdout lines", async () => {
    const deleted: string[] = [];
    const child = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.sendRaw("not-valid-json-noise\n");
        // Agent-initiated server request must be answered with -32601 method not found.
        proc.send({ jsonrpc: "2.0", id: "agent-req-1", method: "fs/read_text_file", params: {} });
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { agentCapabilities: { sessionCapabilities: { delete: true } } },
        });
        return;
      }
      if (msg.method === "session/new") {
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: makeSessionPayload({
            sessionId: "sess-live-1",
            models: [{ value: "opencode/zen-1", name: "Zen 1" }],
          }),
        });
        return;
      }
      if (msg.method === "session/set_config_option") {
        const value = (msg.params as { value?: string })?.value;
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: [
              { id: "model", type: "select", currentValue: value, options: [{ value, name: "Zen 1" }] },
              { id: "effort", type: "select", options: [{ value: "high", name: "High" }] },
            ],
          },
        });
        return;
      }
      if (msg.method === "session/delete") {
        deleted.push(String((msg.params as { sessionId?: string })?.sessionId));
        proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });
    spawnCliMock.mockReturnValue(child);

    // Seed an abandoned session in the probe ledger to verify cleanup sweeps it too.
    await discoveryDirectory();
    mkdirSync(discoveryPath, { recursive: true });
    writeFileSync(ledgerPath, JSON.stringify({ "sess-stale": 1, "sess-recent": Date.now() }));

    const result = await probeOpenCodeSession("/fake/opencode", { OPENCODE_API_KEY: "k" }, 5_000, 0, ["OPENCODE_API_KEY"]);
    expect(catalogFromOpenCodeSession(result.session)).toEqual({
      current: "opencode/zen-1",
      options: [{ id: "opencode/zen-1", label: "Zen · Zen 1" }],
    });
    expect(result.efforts.get("opencode/zen-1")).toEqual([{ id: "high", label: "High" }]);
    expect(deleted).toEqual(["sess-live-1", "sess-stale"]);

    // Verify agent-initiated RPC got -32601 method-not-found reply.
    expect(child.received).toContainEqual({
      jsonrpc: "2.0",
      id: "agent-req-1",
      error: { code: -32601, message: "method not found" },
    });

    // Verify stale and newly deleted sessions were pruned from the ledger while recent ones stayed.
    const remainingLedger = JSON.parse(readFileSync(ledgerPath, "utf8")) as Record<string, number>;
    expect(remainingLedger["sess-live-1"]).toBeUndefined();
    expect(remainingLedger["sess-stale"]).toBeUndefined();
    expect(typeof remainingLedger["sess-recent"]).toBe("number");
    expect(killCliTreeMock).toHaveBeenCalledWith(child);
    expect(spawnCliMock).toHaveBeenCalledWith(
      "/fake/opencode",
      ["acp"],
      expect.objectContaining({
        cwd: discoveryPath,
        box: { allowEnv: ["OPENCODE_API_KEY"], engine: "opencodeGo" },
      }),
    );
  });

  it("re-lists after settleMs and prefers the refreshed session when valid, or falls back when empty", async () => {
    let calls = 0;
    const child = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/new") {
        calls += 1;
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: makeSessionPayload({
            sessionId: `sess-${calls}`,
            models: calls === 1
              ? [{ value: "opencode/old", name: "Old" }]
              : [{ value: "opencode/old", name: "Old" }, { value: "opencode/new", name: "New" }],
          }),
        });
      } else if (msg.method === "session/set_config_option") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
      }
    });
    spawnCliMock.mockReturnValue(child);

    const refreshed = await probeOpenCodeSession("/fake/opencode", {}, 5_000, 20);
    expect(calls).toBe(2);
    expect(catalogFromOpenCodeSession(refreshed.session)?.options.map((o) => o.id)).toEqual([
      "opencode/old",
      "opencode/new",
    ]);

    // When the second session returns no valid catalog, fall back to the first session.
    let fallbackCalls = 0;
    const childFallback = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/new") {
        fallbackCalls += 1;
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: fallbackCalls === 1
            ? makeSessionPayload({ sessionId: "s1", models: [{ value: "opencode/kept", name: "Kept" }] })
            : { sessionId: "s2", configOptions: [] },
        });
      } else if (msg.method === "session/set_config_option") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
      }
    });
    spawnCliMock.mockReturnValue(childFallback);

    const kept = await probeOpenCodeSession("/fake/opencode", {}, 5_000, 20);
    expect(fallbackCalls).toBe(2);
    expect(catalogFromOpenCodeSession(kept.session)?.options.map((o) => o.id)).toEqual(["opencode/kept"]);
  });

  it("rejects synchronously-thrown spawnCli errors and async ENOENT child errors", async () => {
    spawnCliMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    });
    await expect(probeOpenCodeSession("/missing/opencode", {}, 2_000)).rejects.toThrow("spawn ENOENT");

    const child = new FakeAcpChild();
    spawnCliMock.mockReturnValueOnce(child);
    const promise = probeOpenCodeSession("/missing/opencode", {}, 2_000);
    await new Promise((r) => setTimeout(r, 10));
    child.emit("error", Object.assign(new Error("ENOENT missing executable"), { code: "ENOENT" }));
    await expect(promise).rejects.toThrow("ENOENT missing executable");
    expect(killCliTreeMock).toHaveBeenCalledWith(child);
  });

  it("handles async stdin EPIPE errors without throwing an uncaught exception", async () => {
    const child = new FakeAcpChild();
    spawnCliMock.mockReturnValueOnce(child);
    const promise = probeOpenCodeSession("/fake/opencode", {}, 2_000);
    await new Promise((r) => setTimeout(r, 10));
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await expect(promise).rejects.toThrow("write EPIPE");
    expect(killCliTreeMock).toHaveBeenCalledWith(child);
  });

  it("rejects on unexpected child exit or JSON-RPC error before listing models", async () => {
    const exitingChild = new FakeAcpChild();
    spawnCliMock.mockReturnValueOnce(exitingChild);
    const exitPromise = probeOpenCodeSession("/fake/opencode", {}, 2_000);
    await new Promise((r) => setTimeout(r, 10));
    exitingChild.emit("close", 137);
    await expect(exitPromise).rejects.toThrow("OpenCode exited 137 while listing its models");

    const rpcErrorChild = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "auth failed", data: { reason: "key" } } });
      }
    });
    spawnCliMock.mockReturnValueOnce(rpcErrorChild);
    await expect(probeOpenCodeSession("/fake/opencode", {}, 2_000)).rejects.toMatchObject({
      message: "auth failed",
      code: -32000,
      data: { reason: "key" },
    });
  });

  it("times out with timedOut=true when initialize never replies, and returns partial listed session if timeout hits during effort survey", async () => {
    const silentChild = new FakeAcpChild();
    spawnCliMock.mockReturnValueOnce(silentChild);
    await expect(probeOpenCodeSession("/fake/opencode", {}, 40)).rejects.toMatchObject({
      message: "OpenCode did not list its models in time",
      timedOut: true,
    });
    expect(killCliTreeMock).toHaveBeenCalledWith(silentChild);

    // If session/new already returned models before timeout during slow effort survey, resolve with the listed session.
    const slowSurveyChild = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/new") {
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: makeSessionPayload({ models: [{ value: "opencode/partial", name: "Partial" }] }),
        });
      }
      // Deliberately never answer session/set_config_option so timeout triggers.
    });
    spawnCliMock.mockReturnValueOnce(slowSurveyChild);
    const partial = await probeOpenCodeSession("/fake/opencode", {}, 80);
    expect(catalogFromOpenCodeSession(partial.session)?.options.map((o) => o.id)).toEqual(["opencode/partial"]);
    expect(partial.efforts.size).toBe(0);
  });

  it("recovers gracefully when the probe session ledger contains corrupt JSON", async () => {
    const tempNote = mkdtempSync(join(tmpdir(), "omb-opencode-probe-"));
    try {
      await discoveryDirectory();
      writeFileSync(ledgerPath, "{corrupt-json");
      const child = new FakeAcpChild((msg, proc) => {
        if (msg.method === "initialize") {
          proc.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { agentCapabilities: { sessionCapabilities: { delete: true } } },
          });
        } else if (msg.method === "session/new") {
          proc.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: makeSessionPayload({ sessionId: "sess-clean", models: [{ value: "opencode/clean", name: "Clean" }] }),
          });
        } else if (msg.method === "session/set_config_option") {
          proc.send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
        } else if (msg.method === "session/delete") {
          proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });
      spawnCliMock.mockReturnValueOnce(child);
      const probed = await probeOpenCodeSession("/fake/opencode", {}, 3_000);
      expect(catalogFromOpenCodeSession(probed.session)?.options.map((o) => o.id)).toEqual(["opencode/clean"]);
    } finally {
      rmSync(tempNote, { recursive: true, force: true });
    }
  });

  it("clears the settleMs timer and leaves zero active timers when the child exits during the settle window", async () => {
    await discoveryDirectory();
    vi.useFakeTimers();
    let sessionNewCalls = 0;
    let enteredSettle = false;
    const child = new FakeAcpChild((msg, proc) => {
      if (msg.method === "initialize") {
        proc.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      } else if (msg.method === "session/new") {
        sessionNewCalls += 1;
        proc.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: makeSessionPayload({
            sessionId: "sess-settle-exit",
            models: [{ value: "opencode/early", name: "Early" }],
          }),
        });
        enteredSettle = true;
      }
    });
    spawnCliMock.mockReturnValueOnce(child);

    const probePromise = probeOpenCodeSession("/fake/opencode", {}, 20_000, 10_000);
    // Flush microtasks through discoveryDirectory -> initialize -> session/new -> settleMs setTimeout.
    for (let i = 0; i < 10 && !enteredSettle; i += 1) {
      await Promise.resolve();
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionNewCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(2);

    child.emit("close", 1);
    const result = await probePromise;
    expect(catalogFromOpenCodeSession(result.session)?.options.map((o) => o.id)).toEqual(["opencode/early"]);
    expect(vi.getTimerCount()).toBe(0);
    // Advancing time after settlement must not attempt a second session/new or trigger late work.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sessionNewCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
