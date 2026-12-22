import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  applyUpstreamResponseHead,
  filterRequestHeaders,
  flushPendingStreamBody,
  startBridge,
  validateUpstreamHeaders,
  type BridgeServer,
} from "./bridge.ts";
import { loadConfig, type BridgeConfig } from "./config.ts";
import type { BridgeLogEvent } from "./log.ts";
import { BRIDGE_SUBPROTOCOL, CloseCode, parseBridgeFrame, type BridgeFrame } from "./wire.ts";

const SECRET = "unit-bridge-secret-value-123456";
const SECRET_SHA256 = createHash("sha256").update(SECRET, "utf8").digest("hex");
const PWA_ORIGIN = "https://mausbot.mxhan.com";
const HOST_ID = "mac-unit-host";
const VALID_BEARER = "Bearer omb_sess_unit_token_12345678";

function makeConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  const base = loadConfig({
    BRIDGE_PORT: "0",
    BRIDGE_HOST: "127.0.0.1",
    PINNED_HOST_ID: HOST_ID,
    HOST_TOKEN_HASHES: SECRET_SHA256,
    PWA_ORIGIN,
    UPSTREAM_HEADER_TIMEOUT_MS: "500",
    UPLOAD_HEADER_TIMEOUT_MS: "1000",
    HEARTBEAT_INTERVAL_MS: "10000",
    AUTH_DEADLINE_MS: "500",
  });
  return { ...base, ...overrides };
}

function assertCorsAndNoStore(headers: Headers, expectedOrigin: string | null = PWA_ORIGIN): void {
  assert.equal(headers.get("access-control-allow-origin"), expectedOrigin);
  assert.equal(headers.get("vary"), "Origin");
  assert.equal(headers.get("access-control-allow-methods"), "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  assert.equal(
    headers.get("access-control-allow-headers"),
    "Authorization, Content-Type, DPoP, x-omb-background, Range, If-None-Match",
  );
  assert.equal(
    headers.get("access-control-expose-headers"),
    "Retry-After, Date, ETag, Content-Range, Accept-Ranges, Content-Length",
  );
  assert.equal(headers.get("access-control-max-age"), "86400");
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
}

interface MockHost {
  ws: WebSocket;
  frames: BridgeFrame[];
  closePromise: Promise<{ code: number; reason: string }>;
  waitForFrame: (predicate: (frame: BridgeFrame) => boolean, timeoutMs?: number) => Promise<BridgeFrame>;
  sendFrame: (frame: BridgeFrame) => void;
}

async function connectHost(
  port: number,
  opts: { hostId?: string; token?: string; subprotocol?: string | false; sendHello?: boolean } = {},
): Promise<MockHost> {
  const protocols = opts.subprotocol === false ? [] : [opts.subprotocol ?? BRIDGE_SUBPROTOCOL];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/bridge`, protocols);
  const frames: BridgeFrame[] = [];
  const waiters: Array<{
    predicate: (frame: BridgeFrame) => boolean;
    resolve: (frame: BridgeFrame) => void;
    reject: (err: Error) => void;
  }> = [];

  const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });

  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString("utf8")) as BridgeFrame;
    frames.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i];
      if (waiter && waiter.predicate(parsed)) {
        waiters.splice(i, 1);
        waiter.resolve(parsed);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  if (opts.sendHello !== false) {
    ws.send(JSON.stringify({ type: "hello", hostId: opts.hostId ?? HOST_ID, token: opts.token ?? SECRET }));
  }

  return {
    ws,
    frames,
    closePromise,
    sendFrame: (frame) => ws.send(JSON.stringify(frame)),
    waitForFrame: (predicate, timeoutMs = 2_000) => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for bridge frame")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
    },
  };
}

async function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "GET",
      path,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        ...headers,
      },
    });
    const chunks: Buffer[] = [];
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve("HTTP/1.1 101 Switching Protocols");
    });
    req.on("response", (res) => {
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(`HTTP/1.1 ${res.statusCode ?? 0}\r\n${Buffer.concat(chunks).toString("utf8")}`));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("pwa-relay/src/bridge unit & boundary tests", () => {
  const bridges: BridgeServer[] = [];

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close();
    }
  });

  it("serves /healthz and OPTIONS preflight with CORS/no-store headers even while offline or rate-limited", async () => {
    const bridge = await startBridge(makeConfig({ ipRateMaxRequests: 1, ipRateWindowMs: 10_000 }), { log: () => {} });
    bridges.push(bridge);

    assert.equal(bridge.hostConnected(), false);

    // Exhaust per-IP rate limit on a regular endpoint first.
    const r1 = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`);
    assert.equal(r2.status, 429);

    const optionsRes = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, { method: "OPTIONS" });
    assert.equal(optionsRes.status, 204);
    assert.equal(await optionsRes.text(), "");
    assertCorsAndNoStore(optionsRes.headers);

    const healthRes = await fetch(`http://127.0.0.1:${bridge.port}/healthz?verbose=1`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("content-type"), "application/json; charset=utf-8");
    assertCorsAndNoStore(healthRes.headers);
    assert.deepEqual(await healthRes.json(), { ok: true });
  });

  it("enforces Bearer session token, GET /api/events stream ticket, and POST /api/pair exemption rules", async () => {
    const bridge = await startBridge(makeConfig({ ipRateMaxRequests: 100 }), { log: () => {} });
    bridges.push(bridge);

    const invalidAuthCases: Array<{ label: string; method?: string; path: string; headers?: Record<string, string> }> = [
      { label: "missing Authorization header", path: "/api/bots" },
      { label: "non-Bearer scheme", path: "/api/bots", headers: { Authorization: "Basic omb_sess_12345678" } },
      { label: "Bearer without omb_sess_ prefix", path: "/api/bots", headers: { Authorization: "Bearer custom_token_12345678" } },
      { label: "Bearer with too-short suffix", path: "/api/bots", headers: { Authorization: "Bearer omb_sess_short" } },
      { label: "Bearer with invalid punctuation", path: "/api/bots", headers: { Authorization: "Bearer omb_sess_bad!token_123" } },
      { label: "GET /api/pair is not exempt", path: "/api/pair" },
      { label: "PUT /api/pair is not exempt", method: "PUT", path: "/api/pair" },
      { label: "POST /api/events with ticket is rejected", method: "POST", path: "/api/events?ticket=valid_ticket_1" },
      { label: "GET /api/events with empty ticket is rejected", path: "/api/events?ticket=" },
      { label: "GET /api/events with wrong query key is rejected", path: "/api/events?token=valid_ticket_1" },
      { label: "GET /api/events with disallowed ticket characters", path: "/api/events?ticket=bad!ticket" },
      { label: "ticket on non-events path does not authorize", path: "/api/bots?ticket=valid_ticket_1" },
    ];

    for (const tc of invalidAuthCases) {
      const res = await fetch(`http://127.0.0.1:${bridge.port}${tc.path}`, {
        method: tc.method ?? "GET",
        headers: tc.headers,
      });
      assert.equal(res.status, 401, `Expected 401 for ${tc.label}`);
      assertCorsAndNoStore(res.headers);
      assert.deepEqual(await res.json(), { error: "Unauthorized", code: "unauthorized" });
    }

    // Valid Bearer (case-insensitive scheme), valid GET /api/events?ticket=..., and POST /api/pair pass auth and hit 503 mac_offline.
    const validAuthCases: Array<{ label: string; method?: string; path: string; headers?: Record<string, string> }> = [
      { label: "valid Bearer token", path: "/api/bots", headers: { Authorization: VALID_BEARER } },
      { label: "case-insensitive bearer scheme with whitespace", path: "/api/bots", headers: { Authorization: "  bearer   omb_sess_abcd1234_-  " } },
      { label: "GET /api/events with valid ticket", path: "/api/events?ticket=tk_valid-123" },
      { label: "POST /api/pair without Bearer", method: "POST", path: "/api/pair" },
    ];

    for (const tc of validAuthCases) {
      const res = await fetch(`http://127.0.0.1:${bridge.port}${tc.path}`, {
        method: tc.method ?? "GET",
        headers: tc.headers,
      });
      assert.equal(res.status, 503, `Expected 503 mac_offline for ${tc.label}`);
      assertCorsAndNoStore(res.headers);
      assert.deepEqual(await res.json(), { error: "Mac host is offline", code: "mac_offline" });
    }
  });

  it("handles host connect, drain(), in-flight 503 mac_offline teardown, and idempotent close()", async () => {
    const logs: BridgeLogEvent[] = [];
    const bridge = await startBridge(makeConfig({ upstreamHeaderTimeoutMs: 5_000 }), { log: (e) => logs.push(e) });
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    const helloAck = await host.waitForFrame((f) => f.type === "hello");
    assert.deepEqual(helloAck, { type: "hello", hostId: HOST_ID });
    assert.equal(bridge.hostConnected(), true);

    const pendingResPromise = fetch(`http://127.0.0.1:${bridge.port}/api/bots`, {
      headers: { Authorization: VALID_BEARER },
    });
    await host.waitForFrame((f) => f.type === "req.open");

    await bridge.drain();
    assert.equal(bridge.hostConnected(), false);

    const closed = await host.closePromise;
    assert.equal(closed.code, CloseCode.Unavailable);
    assert.equal(closed.reason, "draining");

    const pendingRes = await pendingResPromise;
    assert.equal(pendingRes.status, 503);
    assert.deepEqual(await pendingRes.json(), { error: "Mac host is offline", code: "mac_offline" });

    // New HTTP and WS upgrade requests are rejected immediately while draining.
    const postDrainHttp = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, {
      headers: { Authorization: VALID_BEARER },
    });
    assert.equal(postDrainHttp.status, 503);
    const postDrainUpgrade = await rawUpgrade(bridge.port, "/v1/bridge");
    assert.match(postDrainUpgrade, /^HTTP\/1\.1 404/);

    assert.ok(logs.some((e) => e.ev === "drain" && e.hostConnected === true && e.inFlight === 1));

    await bridge.close();
    await bridge.close();
  });

  it("filters proxy headers on req.open and strips managed response headers", async () => {
    const bridge = await startBridge(makeConfig(), { log: () => {} });
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    const resPromise = fetch(`http://127.0.0.1:${bridge.port}/api/bots?foo=bar`, {
      headers: {
        Authorization: VALID_BEARER,
        Cookie: "session=forged",
        Connection: "keep-alive",
        "x-omb-internal": "strip-me",
        "x-openmausbot-owner": "strip-me-too",
        "x-custom-client": "preserve-me",
        "x-forwarded-for": "198.51.100.1, 203.0.113.99",
      },
    });

    const open = (await host.waitForFrame((f) => f.type === "req.open")) as Extract<BridgeFrame, { type: "req.open" }>;
    assert.equal(open.remoteAddr, "203.0.113.99");
    assert.equal(open.headers["x-custom-client"], "preserve-me");
    assert.equal(open.headers.cookie, undefined);
    assert.equal(open.headers.host, undefined);
    assert.equal(open.headers.connection, undefined);
    assert.equal(open.headers["x-omb-internal"], undefined);
    assert.equal(open.headers["x-openmausbot-owner"], undefined);

    host.sendFrame({
      type: "res.head",
      streamId: open.streamId,
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-upstream-id": "abc-1",
        "set-cookie": "evil=1",
        "access-control-allow-origin": "https://evil.example",
        "access-control-allow-credentials": "true",
        "strict-transport-security": "max-age=63072000; includeSubDomains",
        "proxy-connection": "keep-alive",
        trailer: "x-checksum",
        connection: "keep-alive, x-custom-hop",
        "x-custom-hop": "should-not-forward",
        "cache-control": "public, max-age=9999",
      },
    });
    host.sendFrame({
      type: "res.body",
      streamId: open.streamId,
      chunkB64: Buffer.from('{"ok":true}').toString("base64"),
      eof: true,
    });

    const res = await resPromise;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-upstream-id"), "abc-1");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
    assert.equal(res.headers.get("strict-transport-security"), null);
    assert.equal(res.headers.get("proxy-connection"), null);
    assert.equal(res.headers.get("trailer"), null);
    assert.equal(res.headers.get("x-custom-hop"), null);
    assertCorsAndNoStore(res.headers);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it("strips RFC 9110 Connection-nominated hop-by-hop headers, trailer, proxy-connection, ACAC, and HSTS", () => {
    const reqHeaders = filterRequestHeaders({
      connection: "keep-alive, X-Custom-Hop, x-other-hop",
      "x-custom-hop": "drop-me",
      "x-other-hop": "drop-me-too",
      trailer: "expires",
      "proxy-connection": "keep-alive",
      "x-client-keep": "ok",
    });
    assert.deepEqual(reqHeaders, { "x-client-keep": "ok" });

    const resHeaders = validateUpstreamHeaders({
      Connection: "close, X-Resp-Hop",
      "X-Resp-Hop": "drop-me",
      "Access-Control-Allow-Credentials": "true",
      "Strict-Transport-Security": "max-age=31536000",
      "Proxy-Connection": "keep-alive",
      Trailer: "x-sig",
      "Content-Type": "application/json",
    });
    assert.deepEqual(resHeaders, [["content-type", "application/json"]]);
  });

  it("keeps upload stream paused and registered for drain when last chunk saturates ws.bufferedAmount", () => {
    let paused = 0;
    let resumed = 0;
    let cleared = 0;
    let armed = 0;
    let bufferedAmount = 512;
    const sent: string[] = [];
    const drainWaiters = new Set<() => void>();
    const onDrain = () => {};
    const host = {
      ws: {
        readyState: WebSocket.OPEN,
        get bufferedAmount() {
          return bufferedAmount;
        },
      } as unknown as WebSocket,
      streams: new Map([["s1", {} as never]]),
      drainWaiters,
    };
    const stream = {
      streamId: "s1",
      finished: false,
      bodyEnded: false,
      pendingChunks: [Buffer.from("final-buffered-chunk")],
      pendingBytes: 20,
      pendingEof: false,
      uploadEofSent: false,
      pausedForBackpressure: true,
      req: {
        pause: () => {
          paused += 1;
        },
        resume: () => {
          resumed += 1;
        },
      } as never,
      onDrain,
    };

    // Sending the last pending chunk pushes bufferedAmount >= maxWsBufferedBytes (1024):
    // must stay paused and register onDrain rather than prematurely resuming req.
    flushPendingStreamBody(host, stream, {
      maxRawChunk: 64,
      maxWsBufferedBytes: 1024,
      onChunkDequeued: () => {},
      clearBodyTimer: () => {
        cleared += 1;
      },
      armBodyTimer: () => {
        armed += 1;
      },
      sendPayload: (payload) => {
        sent.push(payload);
        bufferedAmount = 1024;
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(stream.pendingChunks.length, 0);
    assert.equal(stream.pausedForBackpressure, true);
    assert.equal(resumed, 0);
    assert.equal(armed, 0);
    assert.equal(drainWaiters.has(onDrain), true);

    // Once ws drains below maxWsBufferedBytes, flushing resumes req and re-arms body timer.
    bufferedAmount = 128;
    drainWaiters.clear();
    flushPendingStreamBody(host, stream, {
      maxRawChunk: 64,
      maxWsBufferedBytes: 1024,
      onChunkDequeued: () => {},
      clearBodyTimer: () => {
        cleared += 1;
      },
      armBodyTimer: () => {
        armed += 1;
      },
      sendPayload: (payload) => sent.push(payload),
    });
    assert.equal(stream.pausedForBackpressure, false);
    assert.equal(resumed, 1);
    assert.equal(armed, 1);
    assert.equal(paused, 0);
    assert.equal(cleared, 0);
    assert.equal(drainWaiters.size, 0);
  });

  it("cleans up in-flight stream and sends req.cancel without crashing when client socket resets mid-response", async () => {
    const bridge = await startBridge(makeConfig({ upstreamHeaderTimeoutMs: 5_000 }), { log: () => {} });
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    const openPromise = host.waitForFrame((f) => f.type === "req.open" && f.path.includes("rst-test"));
    const clientReq = httpRequest({
      host: "127.0.0.1",
      port: bridge.port,
      method: "GET",
      path: "/api/events?ticket=tk_rst_1&case=rst-test",
    });
    clientReq.on("error", () => {});
    clientReq.end();

    const open = (await openPromise) as Extract<BridgeFrame, { type: "req.open" }>;
    host.sendFrame({
      type: "res.head",
      streamId: open.streamId,
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    await new Promise<void>((resolve) => clientReq.once("response", () => resolve()));

    // Abruptly destroy the client socket (RST) while response stream is open, then send another chunk.
    clientReq.destroy(new Error("ECONNRESET"));
    host.sendFrame({
      type: "res.body",
      streamId: open.streamId,
      chunkB64: Buffer.from("data: late\n\n").toString("base64"),
      eof: false,
    });
    await host.waitForFrame((f) => f.type === "req.cancel" && f.streamId === open.streamId);

    // Bridge remains healthy for subsequent requests.
    const health = await fetch(`http://127.0.0.1:${bridge.port}/healthz`);
    assert.equal(health.status, 200);
  });

  it("handles 502 bad_gateway errors (res.body before res.head, bad base64) and keeps healthy streams intact", async () => {
    const bridge = await startBridge(makeConfig({ upstreamHeaderTimeoutMs: 2_000 }), { log: () => {} });
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    // 1. res.body arriving before res.head -> 502 bad_gateway + req.cancel
    const earlyBodyPromise = fetch(`http://127.0.0.1:${bridge.port}/api/bots?case=early-body`, {
      headers: { Authorization: VALID_BEARER },
    });
    const earlyOpen = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("early-body"))) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;
    host.sendFrame({
      type: "res.body",
      streamId: earlyOpen.streamId,
      chunkB64: Buffer.from("premature").toString("base64"),
      eof: false,
    });
    const earlyRes = await earlyBodyPromise;
    assert.equal(earlyRes.status, 502);
    assertCorsAndNoStore(earlyRes.headers);
    assert.deepEqual(await earlyRes.json(), { error: "Upstream sent body before headers", code: "bad_gateway" });
    await host.waitForFrame((f) => f.type === "req.cancel" && f.streamId === earlyOpen.streamId);

    // 2. Invalid base64 after valid res.head aborts the HTTP response body stream and emits req.cancel without dropping the host
    const badB64Promise = fetch(`http://127.0.0.1:${bridge.port}/api/bots?case=bad-b64`, {
      headers: { Authorization: VALID_BEARER },
    });
    const badB64Open = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("bad-b64"))) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;
    host.sendFrame({
      type: "res.head",
      streamId: badB64Open.streamId,
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const badB64Res = await badB64Promise;
    assert.equal(badB64Res.status, 200);
    host.sendFrame({
      type: "res.body",
      streamId: badB64Open.streamId,
      chunkB64: "not-valid-base64!!!",
      eof: true,
    });
    const textOutcome = await Promise.race([
      badB64Res.text().then(
        (text) => ({ ok: true as const, text }),
        () => ({ ok: false as const }),
      ),
      new Promise<{ ok: false }>((resolve) => setTimeout(() => resolve({ ok: false }), 1_000)),
    ]);
    assert.equal(textOutcome.ok, false);
    await host.waitForFrame((f) => f.type === "req.cancel" && f.streamId === badB64Open.streamId);

    // 3. Healthy request still succeeds after the aborted stream
    const healthyPromise = fetch(`http://127.0.0.1:${bridge.port}/api/health`, {
      headers: { Authorization: VALID_BEARER },
    });
    const healthyOpen = (await host.waitForFrame((f) => f.type === "req.open" && f.path === "/api/health")) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;
    host.sendFrame({ type: "res.head", streamId: healthyOpen.streamId, status: 200, headers: { "content-type": "application/json" } });
    host.sendFrame({ type: "res.body", streamId: healthyOpen.streamId, chunkB64: Buffer.from('{"ok":true}').toString("base64"), eof: true });
    assert.equal((await healthyPromise).status, 200);

    assert.equal(bridge.hostConnected(), true);
  });

  it("enforces IP rate limit (429 + Retry-After), declared Content-Length 413, and 431 header size cap", async () => {
    const bridge = await startBridge(
      makeConfig({ maxBodyBytes: 1024, maxFrameBytes: 4096, ipRateWindowMs: 5_000, ipRateMaxRequests: 3 }),
      { log: () => {} },
    );
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    // 1. Declared Content-Length > maxBodyBytes rejected before req.open with 413 payload_too_large.
    const tooLargeRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: bridge.port,
          method: "POST",
          path: "/api/attachments",
          headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.5", "content-length": "1025" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            }),
          );
        },
      );
      req.on("error", () => {});
      req.write("chunk");
      setTimeout(() => reject(new Error("Timed out waiting for 413 payload_too_large")), 2_000).unref();
    });
    assert.equal(tooLargeRes.status, 413);
    assert.deepEqual(tooLargeRes.body, { error: "Request body too large", code: "payload_too_large" });

    // 2. Oversized req.open rejected with 431 headers_too_large.
    const tooBigHeadersRes = await fetch(`http://127.0.0.1:${bridge.port}/api/bots?p=${"x".repeat(4200)}`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.5" },
    });
    assert.equal(tooBigHeadersRes.status, 431);
    assert.deepEqual(await tooBigHeadersRes.json(), { error: "Request headers too large", code: "headers_too_large" });

    // 3. Third request completes normally (consumes 3/3 window quota), fourth gets 429 rate_limited.
    const okPromise = fetch(`http://127.0.0.1:${bridge.port}/api/bots`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.5" },
    });
    const open = (await host.waitForFrame((f) => f.type === "req.open")) as Extract<BridgeFrame, { type: "req.open" }>;
    host.sendFrame({ type: "res.head", streamId: open.streamId, status: 200, headers: { "content-type": "application/json" } });
    host.sendFrame({ type: "res.body", streamId: open.streamId, chunkB64: Buffer.from("{}").toString("base64"), eof: true });
    assert.equal((await okPromise).status, 200);

    const limitedRes = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.5" },
    });
    assert.equal(limitedRes.status, 429);
    assert.ok(Number(limitedRes.headers.get("retry-after")) >= 1);
    assert.deepEqual(await limitedRes.json(), { error: "Rate limit exceeded", code: "rate_limited" });
  });

  it("rejects non-bridge WS upgrade paths (404), unexpected post-auth frame directions, and binary frames", async () => {
    const bridge = await startBridge(makeConfig(), { log: () => {} });
    bridges.push(bridge);

    const wrongPath = await rawUpgrade(bridge.port, "/v1/wrong");
    assert.match(wrongPath, /^HTTP\/1\.1 404/);

    // Pre-auth non-hello frame closes with 4400.
    const nonHelloHost = await connectHost(bridge.port, { sendHello: false });
    nonHelloHost.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    assert.equal((await nonHelloHost.closePromise).code, CloseCode.Malformed);

    // Pre-auth binary frame closes with 4400.
    const binaryPreAuth = await connectHost(bridge.port, { sendHello: false });
    binaryPreAuth.ws.send(Buffer.from([1, 2, 3]));
    assert.equal((await binaryPreAuth.closePromise).code, CloseCode.Malformed);

    // Post-auth ping -> pong succeeds, then invalid direction (req.open from host) tears down with 4400.
    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");
    const ts = 123456;
    host.sendFrame({ type: "ping", ts });
    const pong = await host.waitForFrame((f) => f.type === "pong");
    assert.deepEqual(pong, { type: "pong", ts });

    host.sendFrame({
      type: "req.open",
      streamId: "bad-dir-1",
      method: "GET",
      path: "/api/bots",
      headers: {},
      remoteAddr: "127.0.0.1",
    });
    assert.equal((await host.closePromise).code, CloseCode.Malformed);
    assert.equal(bridge.hostConnected(), false);

    // Post-auth binary frame tears down host with 4400.
    const host2 = await connectHost(bridge.port);
    await host2.waitForFrame((f) => f.type === "hello");
    host2.ws.send(Buffer.from("binary-not-allowed"));
    assert.equal((await host2.closePromise).code, CloseCode.Malformed);
  });

  it("caps per-IP and global concurrent streams, times out upstream headers (504), and skips invalid/duplicate response frames", async () => {
    const bridge = await startBridge(
      makeConfig({ maxConcurrentStreamsPerIp: 1, maxConcurrentStreams: 2, upstreamHeaderTimeoutMs: 120 }),
      { log: () => {} },
    );
    bridges.push(bridge);

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    // Hold 1 stream for IP A (also tests 504 timeout -> req.cancel if held until deadline, so respond explicitly below).
    const ipASlow = fetch(`http://127.0.0.1:${bridge.port}/api/bots?s=a1`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.11" },
    });
    const openA1 = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("s=a1"))) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;

    // Second concurrent stream from same IP A gets 429 too_many_streams.
    const ipACapped = await fetch(`http://127.0.0.1:${bridge.port}/api/bots?s=a2`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.11" },
    });
    assert.equal(ipACapped.status, 429);
    assert.equal(ipACapped.headers.get("retry-after"), "1");
    assert.deepEqual(await ipACapped.json(), { error: "Too many concurrent streams from IP", code: "too_many_streams" });

    // IP B takes the 2nd global stream slot; IP C then hits global 503 bridge_busy.
    const ipBSlow = fetch(`http://127.0.0.1:${bridge.port}/api/bots?s=b1`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.12" },
    });
    const openB1 = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("s=b1"))) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;

    const globalBusy = await fetch(`http://127.0.0.1:${bridge.port}/api/bots?s=c1`, {
      headers: { Authorization: VALID_BEARER, "x-forwarded-for": "198.51.100.13" },
    });
    assert.equal(globalBusy.status, 503);
    assert.equal(globalBusy.headers.get("retry-after"), "1");
    assert.deepEqual(await globalBusy.json(), { error: "Too many concurrent requests", code: "bridge_busy" });

    // Complete A1 cleanly while ignoring frames for unknown streamIds.
    host.sendFrame({ type: "res.head", streamId: "unknown-stream", status: 200, headers: {} });
    host.sendFrame({ type: "res.body", streamId: "unknown-stream", chunkB64: "", eof: true });
    host.sendFrame({ type: "res.head", streamId: openA1.streamId, status: 200, headers: { "content-type": "application/json" } });
    // Duplicate res.head for the same stream is ignored.
    host.sendFrame({ type: "res.head", streamId: openA1.streamId, status: 500, headers: {} });
    host.sendFrame({ type: "res.body", streamId: openA1.streamId, chunkB64: Buffer.from('{"ok":true}').toString("base64"), eof: true });
    const a1Res = await ipASlow;
    assert.equal(a1Res.status, 200);

    // Let B1 wait past upstreamHeaderTimeoutMs (120ms) -> 504 upstream_timeout + req.cancel.
    const b1Res = await ipBSlow;
    assert.equal(b1Res.status, 504);
    assertCorsAndNoStore(b1Res.headers);
    assert.deepEqual(await b1Res.json(), { error: "Upstream response timed out", code: "upstream_timeout" });
    await host.waitForFrame((f) => f.type === "req.cancel" && f.streamId === openB1.streamId);
  });

  it("enforces multi-origin CORS allowlist across OPTIONS, /healthz, API, SSE, and errors while omitting ACAO for disallowed origins", async () => {
    const pagesOrigin = "https://mymausbot.pages.dev";
    const evilOrigin = "https://evil.example";
    const bridge = await startBridge(
      makeConfig({ pwaOrigin: PWA_ORIGIN, pwaOrigins: [PWA_ORIGIN, pagesOrigin] }),
      { log: () => {} },
    );
    bridges.push(bridge);

    for (const [origin, expected] of [
      [PWA_ORIGIN, PWA_ORIGIN],
      [pagesOrigin, pagesOrigin],
      [evilOrigin, null],
    ] as const) {
      const opt = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, { method: "OPTIONS", headers: { Origin: origin } });
      assert.equal(opt.status, 204);
      assertCorsAndNoStore(opt.headers, expected);

      const health = await fetch(`http://127.0.0.1:${bridge.port}/healthz`, { headers: { Origin: origin } });
      assert.equal(health.status, 200);
      assertCorsAndNoStore(health.headers, expected);

      const unauth = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, { headers: { Origin: origin } });
      assert.equal(unauth.status, 401);
      assertCorsAndNoStore(unauth.headers, expected);

      const offline = await fetch(`http://127.0.0.1:${bridge.port}/api/bots`, {
        headers: { Authorization: VALID_BEARER, Origin: origin },
      });
      assert.equal(offline.status, 503);
      assertCorsAndNoStore(offline.headers, expected);
    }

    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    for (const [origin, expected] of [
      [PWA_ORIGIN, PWA_ORIGIN],
      [pagesOrigin, pagesOrigin],
      [evilOrigin, null],
    ] as const) {
      const apiPromise = fetch(`http://127.0.0.1:${bridge.port}/api/bots?o=${encodeURIComponent(origin)}`, {
        headers: { Authorization: VALID_BEARER, Origin: origin },
      });
      const open = (await host.waitForFrame(
        (f) => f.type === "req.open" && f.path.includes(encodeURIComponent(origin)),
      )) as Extract<BridgeFrame, { type: "req.open" }>;
      host.sendFrame({
        type: "res.head",
        streamId: open.streamId,
        status: 200,
        headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
      });
      host.sendFrame({
        type: "res.body",
        streamId: open.streamId,
        chunkB64: Buffer.from('{"ok":true}').toString("base64"),
        eof: true,
      });
      const apiRes = await apiPromise;
      assert.equal(apiRes.status, 200);
      assertCorsAndNoStore(apiRes.headers, expected);
    }

    const sseAc = new AbortController();
    const ssePromise = fetch(`http://127.0.0.1:${bridge.port}/api/events?ticket=tk_pages_1`, {
      headers: { Origin: pagesOrigin },
      signal: sseAc.signal,
    });
    const sseOpen = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("tk_pages_1"))) as Extract<
      BridgeFrame,
      { type: "req.open" }
    >;
    host.sendFrame({ type: "res.head", streamId: sseOpen.streamId, status: 200, headers: { "content-type": "text/event-stream" } });
    host.sendFrame({ type: "res.body", streamId: sseOpen.streamId, chunkB64: Buffer.from(": ok\n\n").toString("base64"), eof: false });
    const sseRes = await ssePromise;
    assert.equal(sseRes.status, 200);
    assertCorsAndNoStore(sseRes.headers, pagesOrigin);
    sseAc.abort();
    await host.waitForFrame((f) => f.type === "req.cancel" && f.streamId === sseOpen.streamId);
  });

  it("clears staged upstream headers before 502 fallback and aborts response stream on res.body abort:true", async () => {
    const staged = new Map<string, string | string[]>();
    const fakeRes = {
      headersSent: false,
      statusCode: 200,
      setHeader(name: string, value: string | string[]) { staged.set(name.toLowerCase(), value); },
      getHeaderNames() { return Array.from(staged.keys()); },
      removeHeader(name: string) { staged.delete(name.toLowerCase()); },
      flushHeaders() { throw new Error("flush failed before write"); },
    };
    const applied = applyUpstreamResponseHead(
      fakeRes as never,
      PWA_ORIGIN,
      200,
      [["content-length", "999999"], ["content-encoding", "gzip"], ["content-type", "application/octet-stream"]],
      false,
    );
    assert.deepEqual(applied, { ok: false });
    assert.equal(staged.size, 0);

    const bridge = await startBridge(makeConfig({ upstreamHeaderTimeoutMs: 5_000 }), { log: () => {} });
    bridges.push(bridge);
    const host = await connectHost(bridge.port);
    await host.waitForFrame((f) => f.type === "hello");

    let sawPartial!: () => void;
    const partialReceived = new Promise<void>((resolve) => { sawPartial = resolve; });
    const abortReqPromise = new Promise<{ status: number; chunks: string; ended: boolean; aborted: boolean }>((resolve) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: bridge.port, method: "GET", path: "/api/bots?case=upstream-abort", headers: { Authorization: VALID_BEARER } },
        (res) => {
          let chunks = "";
          let ended = false;
          let aborted = false;
          res.on("data", (c: Buffer) => { chunks += c.toString("utf8"); if (chunks.includes("partial-data")) sawPartial(); });
          res.on("end", () => { ended = true; });
          res.on("aborted", () => { aborted = true; });
          res.on("close", () => resolve({ status: res.statusCode ?? 0, chunks, ended, aborted }));
        },
      );
      req.on("error", () => {});
      req.end();
    });

    const abortOpen = (await host.waitForFrame((f) => f.type === "req.open" && f.path.includes("upstream-abort"))) as Extract<BridgeFrame, { type: "req.open" }>;
    host.sendFrame({ type: "res.head", streamId: abortOpen.streamId, status: 200, headers: { "content-type": "application/octet-stream" } });
    host.sendFrame({ type: "res.body", streamId: abortOpen.streamId, chunkB64: Buffer.from("partial-data").toString("base64"), eof: false });
    await partialReceived;
    host.sendFrame({ type: "res.body", streamId: abortOpen.streamId, chunkB64: "", eof: true, abort: true });

    const abortResult = await abortReqPromise;
    assert.equal(abortResult.status, 200);
    assert.equal(abortResult.chunks, "partial-data");
    assert.equal(abortResult.ended, false);
    assert.equal(abortResult.aborted, true);

    const followUp = await fetch(`http://127.0.0.1:${bridge.port}/healthz`);
    assert.equal(followUp.status, 200);
  });

  it("merges mixed-case duplicate headers in parseBridgeFrame so Connection-nominated hop headers cannot bypass validateUpstreamHeaders", () => {
    const parsed = parseBridgeFrame(
      JSON.stringify({
        type: "res.head",
        streamId: "s-dup",
        status: 200,
        headers: {
          Connection: "x-hop-secret",
          connection: "keep-alive",
          "X-Hop-Secret": "must-strip",
          "X-Multi": "a",
          "x-multi": ["b", "c"],
        },
      }),
      4096,
    );
    assert.equal(parsed?.type, "res.head");
    if (parsed?.type !== "res.head") return;
    assert.deepEqual(parsed.headers.connection, ["x-hop-secret", "keep-alive"]);
    assert.deepEqual(parsed.headers["x-multi"], ["a", "b", "c"]);
    const validated = validateUpstreamHeaders(parsed.headers);
    assert.deepEqual(validated, [["x-multi", ["a", "b", "c"]]]);
  });
});
