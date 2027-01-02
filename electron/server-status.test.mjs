import { describe, expect, it, vi } from "vitest";
import {
  RECONNECT,
  accountCloudOrigins,
  checkServer,
  createServerStatus,
  installServerStatus,
  reconnectDelay,
  tailscaleHostOfOrigin,
  versionBehind,
} from "./server-status.mjs";

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

describe("electron/server-status pure helpers", () => {
  it("computes equal-jitter reconnectDelay within [ceiling/2, ceiling] and respects capMs", () => {
    expect(reconnectDelay(0, () => 0)).toBe(1_000);
    expect(reconnectDelay(0, () => 1)).toBe(2_000);
    expect(reconnectDelay(1, () => 0.5)).toBe(3_000);
    expect(reconnectDelay(20, () => 0)).toBe(RECONNECT.capMs / 2);
    expect(reconnectDelay(20, () => 1)).toBe(RECONNECT.capMs);
    expect(reconnectDelay(5, () => 1, { baseMs: 100, capMs: 500 })).toBe(500);
  });

  it("compares semantic versions safely in versionBehind and collects connected accountCloudOrigins", () => {
    expect(versionBehind("0.1.9", "0.1.10")).toBe(true);
    expect(versionBehind("0.1.10", "0.1.10")).toBe(false);
    expect(versionBehind("0.2.0", "0.1.99")).toBe(false);
    expect(versionBehind("0.1.10-beta.1", "0.1.11")).toBe(true);
    expect(versionBehind(null, "0.1.10")).toBe(false);
    expect(versionBehind("dev", "0.1.10")).toBe(false);

    expect(accountCloudOrigins({ status: "signed-out", machine: { origin: "https://a.example" } }).size).toBe(0);
    const origins = accountCloudOrigins({
      status: "connected",
      machine: { origin: "https://mine.fly.dev" },
      clouds: [{ origin: "https://second.fly.dev" }, { origin: "" }, null],
      teams: [{ machine: { origin: "https://team.fly.dev" } }, { machine: null }],
    });
    expect([...origins]).toEqual([
      "https://mine.fly.dev",
      "https://second.fly.dev",
      "https://team.fly.dev",
    ]);
  });

  it("extracts validated tailnet hosts only for Tailscale origins in tailscaleHostOfOrigin", () => {
    expect(tailscaleHostOfOrigin("http://100.64.0.12:3000")).toBe("100.64.0.12");
    expect(tailscaleHostOfOrigin("https://devbox.tail12345.ts.net.")).toBe("devbox.tail12345.ts.net");
    expect(tailscaleHostOfOrigin("https://example.com")).toBeNull();
    expect(tailscaleHostOfOrigin("http://127.0.0.1:3000")).toBeNull();
    expect(tailscaleHostOfOrigin("not-a-url")).toBeNull();
  });
});

describe("electron/server-status checkServer", () => {
  it("blocks insecure public HTTP without issuing network calls and reports tailscaleOff before fetch", async () => {
    const fetchImpl = vi.fn();
    expect(await checkServer("http://public.example.com", fetchImpl)).toEqual({
      kind: "blocked",
      reason: "insecure",
    });
    expect(fetchImpl).not.toHaveBeenCalled();

    expect(
      await checkServer("http://100.64.0.12:3000", fetchImpl, 5_000, { tailnet: () => false }),
    ).toEqual({
      kind: "transient",
      reason: "tailscaleOff",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns ok with sanitized version/install, signedOut on 401/403, and timeout/unreachable on failures", async () => {
    const okFetch = vi.fn(async (url) => {
      if (url.endsWith("/environment")) {
        return {
          ok: true,
          json: async () => ({
            environmentId: "env-1",
            version: "0.1.228-" + "x".repeat(40),
            capabilities: { install: "docker" },
          }),
        };
      }
      return { ok: true, status: 200, body: { cancel: vi.fn(async () => {}) } };
    });
    const ok = await checkServer("https://srv.example.com", okFetch);
    expect(ok).toEqual({
      kind: "ok",
      version: ("0.1.228-" + "x".repeat(40)).slice(0, 32),
      install: "docker",
    });
    expect(okFetch).toHaveBeenCalledTimes(2);

    // Unknown install value sanitizes to null; 401 session returns blocked/signedOut
    const signedOutFetch = vi.fn(async (url) => {
      if (url.endsWith("/environment")) {
        return { ok: true, json: async () => ({ environmentId: "env-1", version: 123, capabilities: { install: "weird" } }) };
      }
      return { ok: false, status: 401, body: { cancel: vi.fn(async () => {}) } };
    });
    expect(await checkServer("https://srv.example.com", signedOutFetch)).toEqual({
      kind: "blocked",
      reason: "signedOut",
    });

    // Timeout errors classify as transient/timeout; missing environmentId classifies as unreachable
    const timeoutFetch = vi.fn(async () => {
      const err = new Error("request timed out");
      err.name = "TimeoutError";
      throw err;
    });
    expect(await checkServer("https://srv.example.com", timeoutFetch)).toEqual({
      kind: "transient",
      reason: "timeout",
    });

    const badEnvFetch = vi.fn(async () => ({ ok: true, json: async () => ({ version: "1.0.0" }) }));
    expect(await checkServer("https://srv.example.com", badEnvFetch)).toEqual({
      kind: "transient",
      reason: "unreachable",
    });
  });
});

describe("electron/server-status createServerStatus and installServerStatus", () => {
  it("tracks healthy -> reconnecting -> cantReach -> blocked transitions, skips clouds, and throttles unfocused retries", async () => {
    let clock = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map();
    const setTimer = vi.fn((fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    });
    const clearTimer = vi.fn((id) => {
      timers.delete(id);
    });

    const responses = {
      "https://srv.example.com": { kind: "ok", version: "0.1.220", install: "global" },
    };
    const check = vi.fn(async (origin) => responses[origin]);
    const onChange = vi.fn();

    let saved = [
      { id: "s1", origin: "https://srv.example.com" },
      { id: "cloud-1", origin: "https://mine.fly.dev" },
    ];
    const status = createServerStatus({
      entries: () => saved,
      check,
      appVersion: "0.1.228",
      onChange,
      random: () => 0,
      now: () => clock,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
      cloud: (origin) => origin === "https://mine.fly.dev",
    });

    expect(status.saved()).toEqual([{ id: "s1", origin: "https://srv.example.com" }]);
    status.sync();
    await flushMicrotasks();

    expect(check).toHaveBeenCalledTimes(1);
    expect(status.list()).toEqual([
      expect.objectContaining({
        id: "s1",
        state: "connected",
        version: "0.1.220",
        behind: true,
        install: "global",
        lastHealthyAt: 1_000_000,
      }),
    ]);

    // Transient failure transitions to reconnecting, then cantReach once >= 120_000ms
    responses["https://srv.example.com"] = { kind: "transient", reason: "timeout" };
    clock += 60_000;
    const [healthyTimer] = [...timers.values()];
    healthyTimer.fn();
    await flushMicrotasks();
    expect(status.list()[0]).toMatchObject({ state: "reconnecting", reason: "timeout", failingSince: 1_060_000 });

    // Refocus throttle blocks immediate second retry, force: true overrides it
    status.retry();
    await flushMicrotasks();
    const callsAfterFirstRetry = check.mock.calls.length;
    clock += 1_000;
    status.retry();
    await flushMicrotasks();
    expect(check).toHaveBeenCalledTimes(callsAfterFirstRetry);

    clock += RECONNECT.cantReachAfterMs;
    status.retry(undefined, { force: true });
    await flushMicrotasks();
    expect(status.list()[0]).toMatchObject({ state: "cantReach", failingSince: 1_060_000 });

    // Blocked response stops scheduling further timers
    responses["https://srv.example.com"] = { kind: "blocked", reason: "signedOut" };
    status.recheck("s1");
    await flushMicrotasks();
    expect(status.list()[0]).toMatchObject({ state: "signedOut", reason: "signedOut" });
    expect(timers.size).toBe(0);

    // Removing entry via sync clears it; stop cancels remaining state
    saved = [];
    status.sync();
    expect(status.list()).toEqual([]);
    status.stop();
  });

  it("wires IPC handlers and triggers retries on focus, power resume, network return, and tailnet return", () => {
    const handlers = new Map();
    const appEvents = new Map();
    const powerEvents = new Map();
    let pollFn;
    let isOnline = false;
    let onTailnet = false;

    const status = {
      sync: vi.fn(),
      list: vi.fn(() => [{ id: "s1", state: "connected" }]),
      retry: vi.fn(),
    };
    const alsoRetry = vi.fn();
    const guard = vi.fn((_channel, fn) => fn);

    installServerStatus({
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      guard,
      status,
      app: { on: (ev, fn) => appEvents.set(ev, fn) },
      powerMonitor: { on: (ev, fn) => powerEvents.set(ev, fn) },
      online: () => isOnline,
      tailnet: () => onTailnet,
      alsoRetry,
      setInterval: (fn) => {
        pollFn = fn;
        return { unref: vi.fn() };
      },
    });

    expect(handlers.get("environments:status")()).toEqual([{ id: "s1", state: "connected" }]);
    handlers.get("environments:retry")(null, "s1");
    expect(status.retry).toHaveBeenCalledWith("s1");
    handlers.get("environments:retry")(null, 123);
    expect(status.retry).toHaveBeenCalledWith(undefined);

    appEvents.get("browser-window-focus")();
    expect(alsoRetry).toHaveBeenCalledTimes(1);

    powerEvents.get("resume")();
    expect(status.retry).toHaveBeenCalledWith(undefined, { force: true });
    expect(alsoRetry).toHaveBeenCalledTimes(2);

    // Tailnet return retries server status without calling alsoRetry
    onTailnet = true;
    pollFn();
    expect(status.retry).toHaveBeenCalledTimes(5);
    expect(alsoRetry).toHaveBeenCalledTimes(2);

    // Network return triggers both status.retry(force) and alsoRetry
    isOnline = true;
    pollFn();
    expect(status.retry).toHaveBeenCalledTimes(6);
    expect(alsoRetry).toHaveBeenCalledTimes(3);
  });
});
