import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { instanceConfigs, type AppConfig } from "./config.ts";
import type { ProviderAuthenticationStart, ProviderAuthenticationStatus } from "./contracts.ts";
import { antigravityAccount } from "./drivers/antigravity-account.ts";
import { claudeAuthStatus, claudeSignedIn } from "./drivers/claude-auth-status.ts";
import { ENGINE_LIST_REUSE_MS, ProviderRegistry } from "./harness/registry.ts";
import { json, readBody } from "./harness/http.ts";
import { ProviderAuthSessions } from "./provider-auth-sessions.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createInstanceRoutes, type InstanceRouteDeps } from "./routes/instances.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function serveAuthRoutes(options: {
  onSignedIn?: (instanceId: string) => void;
  describeInstances?: InstanceRouteDeps["describeInstances"];
} = {}) {
  const fake = makeFakeDriver();
  const cfg = { instances: { a: { driver: "fake" } } } as AppConfig;
  const registry = new ProviderRegistry([fake.driver]);
  await registry.load({ a: { driver: "fake" } });
  const startReply: ProviderAuthenticationStart = {
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://example.test/sign-in",
    expiresAt: null,
  };
  let statusReply: ProviderAuthenticationStatus = {
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
  };
  Object.assign(registry.get("a")!, {
    startAuthentication: async () => ({ ...startReply }),
    getAuthentication: async () => ({ ...statusReply }),
    completeAuthentication: async () => {},
    cancelAuthentication: async () => {},
    signOut: async () => {},
  });

  const providerAuthSessions = new ProviderAuthSessions({
    signedIn: options.onSignedIn,
  });
  const deps = {
    store: { bots: [], tasks: () => [] },
    cfg,
    registry,
    sessions: { isLive: () => true },
    providerAuthSessions,
    hostedModels: false,
    providerConfigBusy: { get: () => false, set: () => {} },
    providerInstancesChanging: new Set<string>(),
    describeInstances: options.describeInstances ?? (() => registry.describe({ reuse: { ms: ENGINE_LIST_REUSE_MS, changed: () => {} } })),
    effectiveProviderConfigs: () => instanceConfigs(cfg),
    threadBusy: () => false,
    botForThread: () => null,
    groupTurnsForBot: () => [],
    runningInstanceId: () => undefined,
  } as unknown as InstanceRouteDeps;

  const auth: RequestAuth = { kind: "loopback", scopes: ["admin"] };
  const routes = [createInstanceRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return {
    call,
    setStatus: (next: ProviderAuthenticationStatus) => { statusReply = next; },
  };
}

describe("login completion non-blocking usage reload and post-login account label timeout bounds", () => {
  it("completes POST /auth/complete and GET /auth/status without blocking on slow async usage-limits reloads", async () => {
    let releaseUsageReload!: () => void;
    const usageReloadPending = new Promise<void>((resolve) => { releaseUsageReload = resolve; });
    const usageReloadStarted = vi.fn((_instanceId: string) => {
      void usageReloadPending;
    });

    const { call, setStatus } = await serveAuthRoutes({
      onSignedIn: (instanceId) => {
        // Simulate kicking off a slow background usage-limits refresh upon sign-in.
        usageReloadStarted(instanceId);
      },
    });

    // 1) Callback/code completion path (`POST /api/instances/a/auth/complete`)
    const started1 = await call("POST", "/api/instances/a/auth/start", {});
    expect(started1.status).toBe(200);

    const t0 = performance.now();
    const completed = await call("POST", "/api/instances/a/auth/complete", {
      flowId: "flow-1",
      code: "synthetic-code",
    });
    const completeElapsedMs = performance.now() - t0;

    expect(completed.status).toBe(200);
    expect(completed.body).toEqual({ ok: true });
    expect(usageReloadStarted).toHaveBeenCalledTimes(1);
    expect(usageReloadStarted).toHaveBeenCalledWith("a");
    expect(completeElapsedMs).toBeLessThan(1_000);

    // 2) Device/browser poll completion path (`GET /api/instances/a/auth/status`)
    const started2 = await call("POST", "/api/instances/a/auth/start", {});
    expect(started2.status).toBe(200);
    setStatus({ phase: "succeeded", flowId: "flow-1", authorizationUrl: null, expiresAt: null });

    const t1 = performance.now();
    const polled = await call("GET", "/api/instances/a/auth/status?flowId=flow-1");
    const pollElapsedMs = performance.now() - t1;

    expect(polled.status).toBe(200);
    expect(polled.body).toMatchObject({ auth: { phase: "succeeded", flowId: "flow-1" } });
    expect(usageReloadStarted).toHaveBeenCalledTimes(2);
    expect(pollElapsedMs).toBeLessThan(1_000);

    releaseUsageReload();
  });

  it("bounds Antigravity post-login account label lookup with AbortSignal.timeout(3000) and resolves undefined when hung", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omb-ag-timeout-"));
    tempDirs.push(dir);
    const tokenPath = join(dir, "acp_token.json");
    await writeFile(tokenPath, JSON.stringify({
      client_id: "synthetic-client",
      client_secret: "synthetic-secret",
      refresh_token: "synthetic-refresh",
    }));

    const observedTimeouts: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      observedTimeouts.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), 25);
      return controller.signal;
    });

    const fetcher = vi.fn((_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      expect(signal).toBeDefined();
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetcher);

    const startedAt = performance.now();
    const identity = await antigravityAccount(tokenPath);
    const elapsedMs = performance.now() - startedAt;

    expect(identity).toBeUndefined();
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(observedTimeouts).toEqual([3_000]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("bounds Claude post-login account label lookup via 8000ms CLI timeout and treats killed timeout as unknown (never signed-out)", async () => {
    let seenTimeout: number | undefined;
    let seenMaxBuffer: number | undefined;
    const killedRunner = ((_cli, _args, options, callback) => {
      seenTimeout = (options as { timeout?: number })?.timeout;
      seenMaxBuffer = (options as { maxBuffer?: number })?.maxBuffer;
      const timeoutError = Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM" });
      // Even if partial stdout carried loggedIn:false, a killed timeout must never mark a signed-in engine signed out.
      callback(timeoutError, '{"loggedIn":false}');
    }) satisfies typeof import("./procs.ts").execCli;

    const startedAt = performance.now();
    const status = await claudeAuthStatus("claude", {}, killedRunner);
    const signedIn = await claudeSignedIn("claude", {}, killedRunner);
    const elapsedMs = performance.now() - startedAt;

    expect(seenTimeout).toBe(8_000);
    expect(seenMaxBuffer).toBe(65_536);
    expect(status).toEqual({});
    expect(signedIn).toBe(false);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});
