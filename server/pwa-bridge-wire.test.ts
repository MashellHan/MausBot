import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  decodeBase64Chunk,
  isBridgeRouteAllowed,
  mapBridgeCloseError,
  MAX_RAW_CHUNK_BYTES,
  normalizeBridgeRemoteAddr,
  normalizeBridgeTarget,
  parseInboundFrame,
  PWA_BRIDGE_MAX_BODY_BYTES,
  PWA_BRIDGE_MAX_CONCURRENT_STREAMS,
  PWA_BRIDGE_MAX_FRAME_BYTES,
  PWA_BRIDGE_MAX_PENDING_BODY_BYTES,
  PWA_BRIDGE_MAX_WS_BUFFERED_BYTES,
  PWA_BRIDGE_SUBPROTOCOL,
  relayWsUrl,
  sanitizeResponseHeaders,
  sanitizeTransportError,
  scrubHeadersObject,
  scrubIncomingRequest,
  socketLike,
} from "./pwa-bridge-wire.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("pwa-bridge-wire constants", () => {
  it("exposes expected protocol and framing limits", () => {
    expect(PWA_BRIDGE_SUBPROTOCOL).toBe("omb-pwa-bridge.v1");
    expect(PWA_BRIDGE_MAX_FRAME_BYTES).toBe(512 * 1024);
    expect(PWA_BRIDGE_MAX_BODY_BYTES).toBe(12 * 1024 * 1024);
    expect(PWA_BRIDGE_MAX_PENDING_BODY_BYTES).toBe(32 * 1024 * 1024);
    expect(PWA_BRIDGE_MAX_CONCURRENT_STREAMS).toBe(128);
    expect(PWA_BRIDGE_MAX_WS_BUFFERED_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_RAW_CHUNK_BYTES).toBeGreaterThan(0);
    expect(MAX_RAW_CHUNK_BYTES % 3).toBe(0);
    expect((MAX_RAW_CHUNK_BYTES / 3) * 4).toBeLessThanOrEqual(PWA_BRIDGE_MAX_FRAME_BYTES - 512);
  });
});

describe("isBridgeRouteAllowed", () => {
  const miniAppId = "12345678-90ab-cdef-1234-567890abcdef";

  it("allows allowlisted methods and routes case-insensitively", () => {
    expect(isBridgeRouteAllowed("get", "/.well-known/openmausbot/environment")).toBe(true);
    expect(isBridgeRouteAllowed("post", "/api/pair")).toBe(true);
    expect(isBridgeRouteAllowed("GET", "/api/events")).toBe(true);
    expect(isBridgeRouteAllowed("PUT", "/api/push/web/subscription")).toBe(true);
    expect(isBridgeRouteAllowed("DELETE", "/api/push/web/subscription")).toBe(true);
    expect(isBridgeRouteAllowed("POST", "/api/diagnostics/pwa-client-log")).toBe(true);
    expect(isBridgeRouteAllowed("DELETE", "/api/bots/bot-1")).toBe(true);
    expect(isBridgeRouteAllowed("PATCH", "/api/bots/bot-1/profile")).toBe(true);
    expect(isBridgeRouteAllowed("POST", "/api/bots/bot-1/secret-cards/card-9/resume")).toBe(true);
    expect(isBridgeRouteAllowed("POST", "/api/bots/bot-1/connector-cards/c1/authorize")).toBe(true);
    expect(isBridgeRouteAllowed("GET", "/api/bots/bot-1/data/cards/c_42/image")).toBe(true);
    expect(isBridgeRouteAllowed("GET", "/api/threads/t-1/messages/m-2/app/download")).toBe(true);
    expect(isBridgeRouteAllowed("HEAD", "/api/theme-assets/dark-1/logo.png")).toBe(true);
    expect(isBridgeRouteAllowed("GET", `/api/mini-apps/${miniAppId}/state`)).toBe(true);
    expect(isBridgeRouteAllowed("POST", `/api/mini-apps/${miniAppId}/bootstrap`)).toBe(true);
    expect(isBridgeRouteAllowed("POST", `/api/mini-apps/${miniAppId}/query-batch`)).toBe(true);
    expect(isBridgeRouteAllowed("PUT", `/api/mini-apps/${miniAppId}/kv`)).toBe(true);
    expect(isBridgeRouteAllowed("GET", `/api/mini-apps/${miniAppId}/hongguo/media/ep_01-hd`)).toBe(true);
    expect(isBridgeRouteAllowed("POST", `/api/mini-apps/${miniAppId}/hongguo/playback`)).toBe(true);
  });

  it("denies unlisted routes, wrong methods, admin/internal paths, and malformed ids", () => {
    expect(isBridgeRouteAllowed("PUT", "/api/config")).toBe(false);
    expect(isBridgeRouteAllowed("POST", "/api/bots")).toBe(false);
    expect(isBridgeRouteAllowed("DELETE", "/api/bots/bot-1/profile")).toBe(false);
    expect(isBridgeRouteAllowed("POST", "/api/internal/anything")).toBe(false);
    expect(isBridgeRouteAllowed("POST", "/api/testing/internal-capability")).toBe(false);
    expect(isBridgeRouteAllowed("GET", "/api/health/engines")).toBe(false);
    expect(isBridgeRouteAllowed("GET", "/api/diagnostics/pwa-client-log")).toBe(false);
    expect(isBridgeRouteAllowed("GET", "/api/bots/bot-1/data/cards/not_numeric/image")).toBe(false);
    expect(isBridgeRouteAllowed("GET", "/api/mini-apps/not-a-uuid/state")).toBe(false);
    expect(isBridgeRouteAllowed("GET", `/api/mini-apps/${miniAppId}/bootstrap`)).toBe(false);
    expect(isBridgeRouteAllowed("GET", `/api/mini-apps/${miniAppId}/hongguo/media/${"a".repeat(257)}`)).toBe(false);
    expect(isBridgeRouteAllowed("GET", "/api/themes/UPPERCASE")).toBe(false);
  });
});

describe("normalizeBridgeTarget", () => {
  it("accepts clean relative paths with query strings", () => {
    const res = normalizeBridgeTarget("/api/bots/bot-1/messages?limit=50&after=m1");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.url.origin).toBe("http://pwa-bridge.invalid");
      expect(res.url.pathname).toBe("/api/bots/bot-1/messages");
      expect(res.url.search).toBe("?limit=50&after=m1");
    }
  });

  it("rejects non-leading-slash, protocol-relative, backslash, NUL, traversal, and malformed encoding", () => {
    const badPaths = [
      "",
      "api/health",
      "https://evil.example/api/health",
      "//evil.example/api/health",
      "/api\\health",
      "/api/health\0",
      "/api/%2e%2e/secret",
      "/api/../secret",
      "/api/bots/foo/%5csecret",
      "/api/bots/%00id",
      "/api/bots/%E0%A4%A",
    ];
    for (const raw of badPaths) {
      expect(normalizeBridgeTarget(raw), raw).toEqual({ ok: false, error: "invalid request path" });
    }
  });
});

describe("parseInboundFrame", () => {
  it("parses valid req.open, req.body, req.cancel, ping, and pong frames", () => {
    const open = parseInboundFrame(
      JSON.stringify({
        type: "req.open",
        streamId: "stream_01-AZ",
        method: "POST",
        path: "/api/bots/b1/messages",
        remoteAddr: "203.0.113.5",
        headers: {
          "Content-Type": "application/json",
          "X-Custom": ["a", "b"],
          "x-custom": "c",
        },
      }),
    );
    expect(open).toEqual({
      type: "req.open",
      streamId: "stream_01-AZ",
      method: "POST",
      path: "/api/bots/b1/messages",
      remoteAddr: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        "x-custom": ["a", "b", "c"],
      },
    });
    if (open?.type === "req.open") {
      expect(Object.getPrototypeOf(open.headers)).toBeNull();
    }

    // Duplicate single-value headers merge into string[] and string + array merges too
    const merged = parseInboundFrame(
      JSON.stringify({
        type: "req.open",
        streamId: "s2",
        method: "GET",
        path: "/api/health",
        remoteAddr: "198.51.100.1",
        headers: {
          Accept: "text/plain",
          accept: "application/json",
          "X-Tag": "first",
          "x-tag": ["second", "third"],
        },
      }),
    );
    expect(merged).toMatchObject({
      type: "req.open",
      headers: {
        accept: ["text/plain", "application/json"],
        "x-tag": ["first", "second", "third"],
      },
    });

    expect(
      parseInboundFrame(JSON.stringify({ type: "req.body", streamId: "s1", chunkB64: "YWJj", eof: true })),
    ).toEqual({ type: "req.body", streamId: "s1", chunkB64: "YWJj", eof: true });

    expect(parseInboundFrame(JSON.stringify({ type: "req.cancel", streamId: "s1" }))).toEqual({
      type: "req.cancel",
      streamId: "s1",
    });

    expect(parseInboundFrame(JSON.stringify({ type: "hello", hostId: "mac-mini" }))).toEqual({
      type: "hello",
      hostId: "mac-mini",
    });

    expect(parseInboundFrame(JSON.stringify({ type: "ping", ts: 1700000000 }))).toEqual({
      type: "ping",
      ts: 1700000000,
    });
    expect(parseInboundFrame(JSON.stringify({ type: "pong", ts: 1700000001 }))).toEqual({
      type: "pong",
      ts: 1700000001,
    });
  });

  it("rejects oversized, malformed, prototype-polluting, CRLF-injected, and invalidly typed frames", () => {
    const oversized = JSON.stringify({ type: "req.body", streamId: "s1", chunkB64: "a".repeat(PWA_BRIDGE_MAX_FRAME_BYTES), eof: false });
    expect(parseInboundFrame(oversized)).toBeUndefined();
    expect(parseInboundFrame("{not json")).toBeUndefined();
    expect(parseInboundFrame("null")).toBeUndefined();
    expect(parseInboundFrame("[]")).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "unknown" }))).toBeUndefined();

    // Invalid streamId (empty, >64 chars, bad characters)
    expect(parseInboundFrame(JSON.stringify({ type: "req.cancel", streamId: "" }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "req.cancel", streamId: "a".repeat(65) }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "req.cancel", streamId: "bad/id" }))).toBeUndefined();

    // Missing/wrong fields for hello, req.open, req.body, ping/pong
    expect(parseInboundFrame(JSON.stringify({ type: "hello" }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "hello", hostId: "" }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "hello", hostId: "   " }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "hello", hostId: 123 }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "req.open", streamId: "s1", method: "GET", path: "/", headers: {} }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "req.open", streamId: "s1", method: "GET", path: "/", remoteAddr: "1.2.3.4", headers: [] }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "req.body", streamId: "s1", chunkB64: "AA==", eof: "yes" }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "ping", ts: "123" }))).toBeUndefined();
    expect(parseInboundFrame(JSON.stringify({ type: "pong", ts: null }))).toBeUndefined();

    // Header prototype pollution, empty key, colon/CRLF in key or value, non-string array element
    const badHeaders = [
      '{"__proto__":"x"}',
      '{"constructor":"x"}',
      '{"prototype":"x"}',
      '{"":"val"}',
      '{"bad:name":"val"}',
      '{"bad\\rname":"val"}',
      '{"x-ok":"bad\\nval"}',
      '{"x-ok":["good","bad\\rval"]}',
      '{"x-ok":[123]}',
      '{"x-ok":42}',
    ];
    for (const rawHeaders of badHeaders) {
      const frame = `{"type":"req.open","streamId":"s1","method":"GET","path":"/api/health","remoteAddr":"1.2.3.4","headers":${rawHeaders}}`;
      expect(parseInboundFrame(frame), rawHeaders).toBeUndefined();
    }
  });
});

describe("decodeBase64Chunk", () => {
  it("decodes empty and valid base64 payloads up to the byte limit", () => {
    expect(decodeBase64Chunk("", 0)).toEqual(Buffer.alloc(0));
    const payload = Buffer.from("hello world");
    expect(decodeBase64Chunk(payload.toString("base64"), payload.length)).toEqual(payload);
    // Single byte ("Zg==") has encoded length 4 with maxDecodedBytes = 1 (maxEncoded = 4)
    expect(decodeBase64Chunk(Buffer.from("f").toString("base64"), 1)).toEqual(Buffer.from("f"));
  });

  it("rejects malformed base64 and payloads exceeding maxDecodedBytes", () => {
    expect(decodeBase64Chunk("abc", 10)).toBeUndefined(); // length % 4 !== 0
    expect(decodeBase64Chunk("ab$d", 10)).toBeUndefined(); // invalid char
    expect(decodeBase64Chunk("====", 10)).toBeUndefined(); // invalid padding shape
    // 2 bytes encoded as 4 chars when maxDecodedBytes is 1: passes maxEncoded check (4<=4), fails decoded length check (2>1)
    expect(decodeBase64Chunk(Buffer.from("hi").toString("base64"), 1)).toBeUndefined();
    // 4 bytes encoded as 8 chars when maxDecodedBytes is 3: fails maxEncoded check (8>4)
    expect(decodeBase64Chunk(Buffer.from("abcd").toString("base64"), 3)).toBeUndefined();
  });
});

describe("normalizeBridgeRemoteAddr", () => {
  it("maps empty, unknown, and all loopback forms to pwa-bridge while preserving sanitized public addresses", () => {
    for (const addr of [
      undefined,
      "",
      "   ",
      "unknown",
      "localhost",
      "LOCALHOST",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "127.0.0.1",
      "127.42.0.9",
      "::ffff:127.0.0.1",
      "[::ffff:127.0.0.1]",
    ]) {
      expect(normalizeBridgeRemoteAddr(addr), String(addr)).toBe("pwa-bridge");
    }

    expect(normalizeBridgeRemoteAddr("203.0.113.42")).toBe("203.0.113.42");
    expect(normalizeBridgeRemoteAddr("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeBridgeRemoteAddr("203.0.113.42, 10.0.0.1")).toBe("203.0.113.4210.0.0.1");
  });
});

describe("scrubHeadersObject", () => {
  it("strips sensitive/proxy/hop-by-hop headers, enforces bridge host/x-forwarded-for, and parses content-length", () => {
    const res = scrubHeadersObject(
      {
        "Content-Type": "application/json",
        Authorization: "Bearer tok_123",
        "X-Custom": ["v1", "v2"],
        "Content-Length": "1024",
        Cookie: "omb_sess=secret",
        Host: "127.0.0.1:8799",
        "X-OpenMausBot-Internal": "1",
        "X-Omb-Role": "admin",
        "X-Forwarded-For": "127.0.0.1",
        "CF-Connecting-IP": "127.0.0.1",
        Connection: "keep-alive, x-req-hop",
        "Proxy-Connection": "keep-alive",
        "X-Req-Hop": "secret",
        "X-Dup": "a",
        "x-dup": "b",
        "Transfer-Encoding": "chunked",
        Upgrade: "websocket",
        "X-Undefined": undefined,
      },
      "198.51.100.7",
    );

    expect(res).toEqual({
      ok: true,
      declaredContentLength: 1024,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok_123",
        "x-custom": ["v1", "v2"],
        "x-dup": ["a", "b"],
        "content-length": "1024",
        host: "pwa-bridge.invalid",
        "x-forwarded-for": "198.51.100.7",
      },
    });
  });

  it("rejects invalid header names/values and invalid, duplicate, or oversized content-length", () => {
    expect(scrubHeadersObject({ "bad header": "ok" }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "invalid request header name",
    });
    expect(scrubHeadersObject({ "x-ok": "bad\x00value" }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "invalid request header value",
    });
    expect(scrubHeadersObject({ "x-ok": ["good", "bad\r\nvalue"] }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "invalid request header value",
    });
    expect(scrubHeadersObject({ "content-length": ["10", "10"] }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "duplicate content-length header",
    });
    expect(scrubHeadersObject({ "Content-Length": "10", "content-length": "10" }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "duplicate content-length header",
    });
    expect(scrubHeadersObject({ "content-length": "12px" }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "invalid content-length header",
    });
    expect(scrubHeadersObject({ "content-length": "999999999999999999999" }, "1.2.3.4")).toEqual({
      ok: false,
      status: 400,
      error: "invalid content-length header",
    });
    expect(scrubHeadersObject({ "content-length": String(PWA_BRIDGE_MAX_BODY_BYTES + 1) }, "1.2.3.4")).toEqual({
      ok: false,
      status: 413,
      error: "Request body too large",
    });
  });
});

describe("scrubIncomingRequest and sanitizeResponseHeaders", () => {
  it("scrubs spoofed auth/proxy headers in place on IncomingMessage and sets bridge headers", () => {
    const req = {
      headers: {
        cookie: "omb_sess=abc",
        "x-openmausbot-admin": "true",
        "x-omb-trust": "owner",
        "x-forwarded-proto": "https",
        "x-real-ip": "127.0.0.1",
        authorization: "Bearer ok",
        host: "localhost:8799",
      },
    } as unknown as IncomingMessage;

    scrubIncomingRequest(req, "127.0.0.1");

    expect(req.headers).toEqual({
      authorization: "Bearer ok",
      host: "pwa-bridge.invalid",
      "x-forwarded-for": "pwa-bridge",
    });
  });

  it("drops hop-by-hop, Connection-nominated, set-cookie, and undefined response headers while merging mixed-case duplicates", () => {
    expect(
      sanitizeResponseHeaders({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Set-Cookie": ["omb_sess=secret; HttpOnly"],
        Connection: "keep-alive, X-Internal-Hop",
        "Proxy-Connection": "keep-alive",
        "X-Internal-Hop": "leak",
        "X-Multi": "first",
        "x-multi": "second",
        "Transfer-Encoding": "chunked",
        "Keep-Alive": "timeout=5",
        Upgrade: "h2c",
        "X-Empty": undefined,
      }),
    ).toEqual({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-multi": ["first", "second"],
    });
  });
});

describe("socketLike", () => {
  it("provides net.Socket shims, resets idle timer on data, emits timeout, and clears on close", () => {
    vi.useFakeTimers();
    const raw = new PassThrough();
    const wrapped = socketLike(raw) as PassThrough & {
      setTimeout(ms: number, listener?: () => void): PassThrough;
      setNoDelay(): PassThrough;
      setKeepAlive(): PassThrough;
    };

    expect(wrapped.setNoDelay()).toBe(raw);
    expect(wrapped.setKeepAlive()).toBe(raw);
    expect((wrapped as unknown as { remoteAddress?: string }).remoteAddress).toBeUndefined();

    const onTimeout = vi.fn();
    expect(wrapped.setTimeout(1000, onTimeout)).toBe(raw);

    vi.advanceTimersByTime(600);
    raw.emit("data", Buffer.from("ping"));
    vi.advanceTimersByTime(600);
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(400);
    expect(onTimeout).toHaveBeenCalledTimes(1);

    // Disabling timeout (0) and closing clear pending timers
    const secondListener = vi.fn();
    wrapped.setTimeout(500, secondListener);
    raw.emit("close");
    vi.advanceTimersByTime(1000);
    expect(secondListener).not.toHaveBeenCalled();

    const zeroListener = vi.fn();
    wrapped.setTimeout(0, zeroListener);
    vi.advanceTimersByTime(1000);
    expect(zeroListener).not.toHaveBeenCalled();
  });
});

describe("relayWsUrl, sanitizeTransportError, and mapBridgeCloseError", () => {
  it("normalizes http/https relay URLs to ws/wss /v1/bridge and rejects non-HTTP schemes or invalid URLs", () => {
    expect(relayWsUrl("https://relay.example.com/custom?a=1#frag")).toBe("wss://relay.example.com/v1/bridge");
    expect(relayWsUrl("http://127.0.0.1:8787/foo")).toBe("ws://127.0.0.1:8787/v1/bridge");
    expect(relayWsUrl("wss://relay.example.com/v1/bridge")).toBeNull();
    expect(relayWsUrl("ftp://relay.example.com")).toBeNull();
    expect(relayWsUrl("not a url")).toBeNull();
  });

  it("redacts explicit secret and omb_* tokens, truncates to 200 chars, and falls back on empty messages", () => {
    expect(
      sanitizeTransportError(
        "  auth failed secret=my-bridge-secret tok=omb_bridge_abc123 sess=omb_sess_xyz pair=omb_pair_999  ",
        "my-bridge-secret",
      ),
    ).toBe("auth failed secret=[REDACTED] tok=[REDACTED] sess=[REDACTED] pair=[REDACTED]");

    expect(sanitizeTransportError("   ", "")).toBe("bridge socket error");
    expect(sanitizeTransportError("x".repeat(250), "")).toHaveLength(200);
  });

  it("maps WebSocket close codes to human-readable errors or null for normal closures", () => {
    expect(mapBridgeCloseError(4401)).toBe("bridge authentication rejected (4401)");
    expect(mapBridgeCloseError(4403)).toBe("bridge host forbidden (4403)");
    expect(mapBridgeCloseError(4409)).toBe("bridge connection replaced by another host session (4409)");
    expect(mapBridgeCloseError(1000)).toBeNull();
    expect(mapBridgeCloseError(1001)).toBeNull();
    expect(mapBridgeCloseError(1006)).toBe("bridge disconnected (1006)");
  });
});
