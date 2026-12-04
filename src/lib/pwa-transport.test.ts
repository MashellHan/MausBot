import { afterEach, describe, expect, it, vi } from "vitest";
import { generateDpopKeyPair } from "./pwa-dpop.ts";
import {
  fetchWithDpopClockRetry,
  getActiveDpopKey,
  getDpopClockOffsetMs,
  getPwaAuth,
  isElectronDesktop,
  isJsonResponse,
  isMacOffline,
  isRelayMediaPath,
  isRelayTarget,
  isRemoteClientSession,
  isRemotePwaMode,
  remoteFetch,
  remoteFetchInit,
  remoteUrl,
  requestPersistentPwaStorage,
  setActiveDpopKey,
  setActivePwaAuth,
  setDpopClockOffsetMs,
  setMacOffline,
  subscribeMacOffline,
  type PwaAuthRecord,
} from "./pwa-transport.ts";

const sampleAuth: PwaAuthRecord = {
  ownerKey: "owner-1",
  relayUrl: "https://relay.example.com/env/1",
  token: "secret-bearer-token",
  deviceId: "dev-1",
  environmentId: "env-1",
  sessionId: "sess-1",
  serverName: "Mac Studio",
  scopes: ["owner"],
  pairedAt: 1_700_000_000_000,
};

afterEach(() => {
  setActivePwaAuth(null);
  setActiveDpopKey(null);
  setDpopClockOffsetMs(0);
  setMacOffline(false);
  delete (globalThis as { window?: unknown }).window;
  vi.restoreAllMocks();
});

describe("pwa-transport", () => {
  it("manages DPoP clock offset and rejects non-finite values", () => {
    setDpopClockOffsetMs(12_345);
    expect(getDpopClockOffsetMs()).toBe(12_345);
    setDpopClockOffsetMs(Number.NaN);
    expect(getDpopClockOffsetMs()).toBe(0);
    setDpopClockOffsetMs(Number.POSITIVE_INFINITY);
    expect(getDpopClockOffsetMs()).toBe(0);
  });

  it("tracks macOffline listeners and notifies only on state transitions", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMacOffline(listener);

    expect(isMacOffline()).toBe(false);
    setMacOffline(false);
    expect(listener).not.toHaveBeenCalled();

    setMacOffline(true);
    expect(isMacOffline()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    setMacOffline(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    setMacOffline(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("suppresses PWA auth in Electron desktop mode and distinguishes remote client sessions", () => {
    setActivePwaAuth(sampleAuth);
    expect(isElectronDesktop()).toBe(false);
    expect(getPwaAuth()).toEqual(sampleAuth);
    expect(isRemotePwaMode()).toBe(true);
    expect(isRemoteClientSession()).toBe(true);

    (globalThis as { window?: unknown }).window = { ogb: {} };
    expect(isElectronDesktop()).toBe(true);
    expect(getPwaAuth()).toBeNull();
    expect(isRemotePwaMode()).toBe(false);
    expect(isRemoteClientSession()).toBe(false);

    (globalThis as { window?: unknown }).window = { ogb: { remoteClient: { active: true } } };
    expect(isRemoteClientSession()).toBe(true);
  });

  it("clears DPoP key, clock offset, and offline state when auth is cleared", async () => {
    const pair = (await generateDpopKeyPair())!;
    setActivePwaAuth(sampleAuth, pair.keyPair.privateKey);
    setDpopClockOffsetMs(5000);
    setMacOffline(true);

    expect(getActiveDpopKey()).toBe(pair.keyPair.privateKey);

    setActivePwaAuth(null);
    expect(getActiveDpopKey()).toBeNull();
    expect(getDpopClockOffsetMs()).toBe(0);
    expect(isMacOffline()).toBe(false);
  });

  it("requests persistent storage best-effort without throwing when unavailable or rejecting", () => {
    expect(() => requestPersistentPwaStorage()).not.toThrow();

    const persist = vi.fn(() => Promise.reject(new Error("denied")));
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { storage: { persist } },
    });
    try {
      requestPersistentPwaStorage();
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("classifies JSON responses, relay targets, relay media paths, URLs, and bearer fetch init", () => {
    expect(isJsonResponse(new Response("{}", { headers: { "content-type": "application/json; charset=utf-8" } }))).toBe(true);
    expect(isJsonResponse(new Response("{}", { headers: { "content-type": "application/problem+json" } }))).toBe(true);
    expect(isJsonResponse(new Response("ok", { headers: { "content-type": "text/plain" } }))).toBe(false);

    // Without auth, paths pass through untouched.
    expect(isRelayTarget("/api/bots")).toBe(false);
    expect(isRelayMediaPath("/api/attachments/a.png")).toBe(false);
    expect(remoteUrl("/api/bots")).toBe("/api/bots");
    expect(remoteFetchInit({ method: "POST" })).toEqual({ method: "POST" });

    setActivePwaAuth(sampleAuth);
    expect(isRelayTarget("/api/bots")).toBe(true);
    expect(isRelayTarget("//evil.example.com/api")).toBe(false);
    expect(isRelayTarget("https://relay.example.com/env/1")).toBe(true);
    expect(isRelayTarget("https://relay.example.com/env/1/api/bots")).toBe(true);
    expect(isRelayTarget("https://other.example.com/api/bots")).toBe(false);

    expect(isRelayMediaPath(null)).toBe(false);
    expect(isRelayMediaPath("blob:https://app/1")).toBe(false);
    expect(isRelayMediaPath("data:image/png;base64,AA==")).toBe(false);
    expect(isRelayMediaPath("/api/attachments/1.png")).toBe(true);
    expect(isRelayMediaPath("https://relay.example.com/env/1/api/attachments/1.png")).toBe(true);
    expect(isRelayMediaPath("/assets/logo.png")).toBe(false);

    expect(remoteUrl("/api/bots")).toBe("https://relay.example.com/env/1/api/bots");
    expect(remoteUrl("//cdn.example.com/x")).toBe("//cdn.example.com/x");
    expect(remoteUrl("https://relay.example.com/env/1/api/bots")).toBe("https://relay.example.com/env/1/api/bots");

    const init = remoteFetchInit({ method: "POST", headers: { "x-custom": "1" } });
    expect(init.credentials).toBe("omit");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer secret-bearer-token");
    expect(headers.get("x-custom")).toBe("1");

    // Existing Authorization header is preserved.
    const explicit = remoteFetchInit({ headers: { Authorization: "Bearer override" } });
    expect(new Headers(explicit.headers).get("authorization")).toBe("Bearer override");
  });

  it("handles remoteFetch passthrough, mac_offline 503 detection, and online recovery", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    await remoteFetch("/api/ping", { method: "GET" }, fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith("/api/ping", { method: "GET" });

    setActivePwaAuth(sampleAuth);
    const offlineFetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: "mac_offline" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );
    const res503 = await remoteFetch("/api/bots", undefined, offlineFetch as unknown as typeof fetch);
    expect(res503.status).toBe(503);
    // Allow cloned JSON microtask to flush.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(isMacOffline()).toBe(true);
    expect(offlineFetch).toHaveBeenCalledWith(
      "https://relay.example.com/env/1/api/bots",
      expect.objectContaining({ credentials: "omit" }),
    );

    const okFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    await remoteFetch("/api/bots", undefined, okFetch as unknown as typeof fetch);
    expect(isMacOffline()).toBe(false);
  });

  it("retries DPoP requests on idempotent replay and on clock-skew timestamp rejection", async () => {
    const pair = (await generateDpopKeyPair())!;
    const key = pair.keyPair.privateKey;

    // 1. Idempotent GET retries on DPoP replay rejection.
    let calls = 0;
    const replayFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "DPoP replay detected" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const replayRes = await fetchWithDpopClockRetry({
      privateKey: key,
      url: "https://relay.example.com/api/bots",
      init: { method: "GET" },
      fetchImpl: replayFetch as unknown as typeof fetch,
    });
    expect(replayRes.status).toBe(200);
    expect(replayFetch).toHaveBeenCalledTimes(2);

    // 2. Non-idempotent POST does NOT retry on replay rejection.
    const postReplayFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "DPoP replay detected" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    const postRes = await fetchWithDpopClockRetry({
      privateKey: key,
      url: "https://relay.example.com/api/bots",
      init: { method: "POST" },
      fetchImpl: postReplayFetch as unknown as typeof fetch,
    });
    expect(postRes.status).toBe(401);
    expect(postReplayFetch).toHaveBeenCalledTimes(1);

    // 3. Timestamp rejection with skewed server Date updates clock offset and retries once.
    const futureDate = new Date(Date.now() + 120_000).toUTCString();
    let skewCalls = 0;
    const skewFetch = vi.fn(async () => {
      skewCalls += 1;
      if (skewCalls === 1) {
        return new Response(JSON.stringify({ error: "DPoP timestamp out of range" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            date: futureDate,
          },
        });
      }
      return new Response("ok", { status: 200 });
    });
    const skewRes = await fetchWithDpopClockRetry({
      privateKey: key,
      url: "https://relay.example.com/api/bots",
      init: { method: "POST" },
      fetchImpl: skewFetch as unknown as typeof fetch,
    });
    expect(skewRes.status).toBe(200);
    expect(skewFetch).toHaveBeenCalledTimes(2);
    expect(getDpopClockOffsetMs()).toBeGreaterThan(60_000);
  });
});
