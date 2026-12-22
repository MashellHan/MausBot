import { randomUUID } from "node:crypto";
import {
  createServer,
  validateHeaderName,
  validateHeaderValue,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { verifyHostTokenHash, type BridgeConfig } from "./config.ts";
import { createJsonLogger, type BridgeLogger } from "./log.ts";
import {
  BRIDGE_SUBPROTOCOL,
  CloseCode,
  decodeBase64Chunk,
  maxRawChunkForFrame,
  parseBridgeFrame,
  sha256Hex,
  type HeaderMap,
} from "./wire.ts";

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const HOP_BY_HOP_AND_MANAGED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "vary",
  "cache-control",
  "set-cookie",
  "strict-transport-security",
  "x-content-type-options",
]);

interface InFlightStream {
  streamId: string;
  res: ServerResponse;
  req: IncomingMessage;
  corsOrigin: string | undefined;
  remoteIp: string;
  ipReleased: boolean;
  headersSent: boolean;
  finished: boolean;
  hasRequestBody: boolean;
  bodyEnded: boolean;
  uploadEofSent: boolean;
  headerTimer: NodeJS.Timeout | undefined;
  bodyTimer: NodeJS.Timeout | undefined;
  bodyBytesReceived: number;
  pendingBytes: number;
  isSse: boolean;
  pausedForBackpressure: boolean;
  pendingChunks: Buffer[];
  pendingEof: boolean;
  onDrain: () => void;
}

interface HostSession {
  ws: WebSocket;
  hostId: string;
  streams: Map<string, InFlightStream>;
  pingTimer: NodeJS.Timeout | undefined;
  awaitingPong: boolean;
  missedPongs: number;
  drainWaiters: Set<() => void>;
}

export interface BridgeServer {
  readonly port: number;
  readonly hostConnected: () => boolean;
  drain(): Promise<void>;
  close(): Promise<void>;
}

function isLoopbackAddr(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function sanitizeRemoteAddr(value: string): string {
  const clean = value.replace(/[^\w.:%[\]-]/g, "");
  return (clean || "0.0.0.0").slice(0, 64);
}

function resolveRemoteAddr(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? "";
  if (isLoopbackAddr(peer)) {
    const raw = req.headers["x-forwarded-for"];
    const xff = Array.isArray(raw) ? raw.join(",") : raw;
    if (typeof xff === "string") {
      const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
      const last = hops.length > 0 ? hops[hops.length - 1] : "";
      if (last) return sanitizeRemoteAddr(last);
    }
  }
  return sanitizeRemoteAddr(peer || "0.0.0.0");
}

function rawDataByteLength(raw: RawData): number {
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  if (Array.isArray(raw)) {
    let total = 0;
    for (const buf of raw) total += buf.byteLength;
    return total;
  }
  return Buffer.byteLength(String(raw), "utf8");
}

function rawDataToUtf8(raw: RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return String(raw);
}

function pathnameOf(urlText: string | undefined): string {
  if (!urlText) return "/";
  const q = urlText.indexOf("?");
  return q === -1 ? urlText : urlText.slice(0, q);
}

function isUploadPath(pathname: string): boolean {
  return pathname.startsWith("/api/attachments") || pathname.startsWith("/api/files");
}

const BEARER_SESSION_RE = /^Bearer\s+omb_sess_[A-Za-z0-9_-]{8,256}$/i;
const STREAM_TICKET_RE = /^[A-Za-z0-9_-]{1,256}$/;

function parseQueryParam(urlText: string | undefined, key: string): string | null {
  if (!urlText) return null;
  const q = urlText.indexOf("?");
  if (q === -1) return null;
  try {
    return new URLSearchParams(urlText.slice(q + 1)).get(key);
  } catch {
    return null;
  }
}

function hasPublicProxyAuth(req: IncomingMessage, pathname: string): boolean {
  const rawAuth = req.headers.authorization;
  const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (typeof auth === "string" && BEARER_SESSION_RE.test(auth.trim())) {
    return true;
  }
  if (req.method === "GET" && pathname === "/api/events") {
    const ticket = parseQueryParam(req.url, "ticket");
    return typeof ticket === "string" && STREAM_TICKET_RE.test(ticket);
  }
  return false;
}

export function resolveCorsOrigin(
  originHeader: string | string[] | undefined,
  allowedOrigins: ReadonlySet<string>,
  primaryOrigin: string,
): string | undefined {
  if (originHeader === undefined) return primaryOrigin;
  if (typeof originHeader !== "string") return undefined;
  return allowedOrigins.has(originHeader) ? originHeader : undefined;
}

function applyCorsAndNoStore(res: ServerResponse, corsOrigin: string | undefined): void {
  if (corsOrigin !== undefined) {
    res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, DPoP, x-omb-background, Range, If-None-Match");
  res.setHeader("Access-Control-Expose-Headers", "Retry-After, Date, ETag, Content-Range, Accept-Ranges, Content-Length");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function closeRequestAfterError(req: IncomingMessage, res: ServerResponse): void {
  if (!req.readableEnded && !req.destroyed) {
    req.resume();
  }
  const timer = setTimeout(() => {
    if (!req.destroyed) req.destroy();
  }, 500);
  timer.unref();
  req.once("end", () => {
    clearTimeout(timer);
    if (!req.destroyed) req.destroy();
  });
  res.socket?.once("close", () => clearTimeout(timer));
}

function sendJsonError(
  res: ServerResponse,
  corsOrigin: string | undefined,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
  onFlushed?: () => void,
): void {
  if (res.writableEnded) {
    onFlushed?.();
    return;
  }
  if (!res.headersSent) {
    applyCorsAndNoStore(res, corsOrigin);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    }
    res.statusCode = status;
  }
  res.end(JSON.stringify(body), onFlushed);
}

function parseConnectionHeaderTokens(
  headers: Record<string, string | string[] | undefined>,
): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "connection" || v === undefined) continue;
    const values = Array.isArray(v) ? v : [v];
    for (const raw of values) {
      for (const part of raw.split(",")) {
        const token = part.trim().toLowerCase();
        if (token) tokens.add(token);
      }
    }
  }
  return tokens;
}

export function filterRequestHeaders(raw: IncomingMessage["headers"]): HeaderMap {
  const connectionTokens = parseConnectionHeaderTokens(raw);
  const out: HeaderMap = {};
  for (const [k, v] of Object.entries(raw)) {
    const lower = k.toLowerCase();
    if (
      v === undefined ||
      HOP_BY_HOP_REQUEST_HEADERS.has(lower) ||
      connectionTokens.has(lower) ||
      lower === "cookie" ||
      lower === "host" ||
      lower.startsWith("x-openmausbot-") ||
      lower.startsWith("x-omb-")
    ) {
      continue;
    }
    out[lower] = v;
  }
  return out;
}

function sendWsPayload(ws: WebSocket, payload: string, onFlushed?: () => void): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(payload, onFlushed);
  return true;
}

function sendSessionPayload(session: HostSession, payload: string, maxWsBufferedBytes: number): boolean {
  return sendWsPayload(session.ws, payload, () => {
    if (session.ws.bufferedAmount < maxWsBufferedBytes && session.drainWaiters.size > 0) {
      const waiters = Array.from(session.drainWaiters);
      session.drainWaiters.clear();
      for (const wake of waiters) wake();
    }
  });
}

function sendFrame(ws: WebSocket, frame: unknown): boolean {
  return sendWsPayload(ws, JSON.stringify(frame));
}

export function validateUpstreamHeaders(headers: HeaderMap): Array<[string, string | string[]]> | undefined {
  const connectionTokens = parseConnectionHeaderTokens(headers);
  const filtered: Array<[string, string | string[]]> = [];
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_AND_MANAGED_RESPONSE_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    try {
      validateHeaderName(lower);
      if (typeof v === "string") {
        validateHeaderValue(lower, v);
      } else {
        for (const item of v) validateHeaderValue(lower, item);
      }
    } catch {
      return undefined;
    }
    filtered.push([lower, v]);
  }
  return filtered;
}

export function flushPendingStreamBody(
  host: Pick<HostSession, "ws" | "streams" | "drainWaiters">,
  stream: Pick<
    InFlightStream,
    | "streamId"
    | "finished"
    | "bodyEnded"
    | "pendingChunks"
    | "pendingBytes"
    | "pendingEof"
    | "uploadEofSent"
    | "pausedForBackpressure"
    | "req"
    | "onDrain"
  >,
  opts: {
    maxRawChunk: number;
    maxWsBufferedBytes: number;
    onChunkDequeued: (bytes: number) => void;
    clearBodyTimer: () => void;
    armBodyTimer: () => void;
    sendPayload: (payload: string) => void;
  },
): void {
  if (stream.finished || !host.streams.has(stream.streamId) || host.ws.readyState !== WebSocket.OPEN) return;
  while (stream.pendingChunks.length > 0) {
    if (host.ws.bufferedAmount >= opts.maxWsBufferedBytes) {
      if (!stream.pausedForBackpressure) {
        stream.pausedForBackpressure = true;
        opts.clearBodyTimer();
        stream.req.pause();
      }
      host.drainWaiters.add(stream.onDrain);
      return;
    }
    const head = stream.pendingChunks[0]!;
    const slice = head.length <= opts.maxRawChunk ? stream.pendingChunks.shift()! : head.subarray(0, opts.maxRawChunk);
    if (head.length > opts.maxRawChunk) {
      stream.pendingChunks[0] = head.subarray(opts.maxRawChunk);
    }
    if (stream.pendingBytes > 0) {
      opts.onChunkDequeued(slice.length);
      stream.pendingBytes = Math.max(0, stream.pendingBytes - slice.length);
    }
    opts.sendPayload(
      JSON.stringify({
        type: "req.body",
        streamId: stream.streamId,
        chunkB64: slice.toString("base64"),
        eof: false,
      }),
    );
  }
  if (stream.pendingEof) {
    if (host.ws.bufferedAmount >= opts.maxWsBufferedBytes) {
      host.drainWaiters.add(stream.onDrain);
      return;
    }
    stream.pendingEof = false;
    stream.uploadEofSent = true;
    opts.sendPayload(
      JSON.stringify({
        type: "req.body",
        streamId: stream.streamId,
        chunkB64: "",
        eof: true,
      }),
    );
  }
  if (stream.pausedForBackpressure) {
    if (host.ws.bufferedAmount >= opts.maxWsBufferedBytes) {
      host.drainWaiters.add(stream.onDrain);
      return;
    }
    stream.pausedForBackpressure = false;
    stream.req.resume();
    opts.armBodyTimer();
  }
}

export function applyUpstreamResponseHead(
  res: Pick<ServerResponse, "setHeader" | "getHeaderNames" | "removeHeader" | "flushHeaders" | "headersSent" | "statusCode">,
  corsOrigin: string | undefined,
  status: number,
  validatedHeaders: ReadonlyArray<[string, string | string[]]>,
  closeConnection: boolean,
): { ok: true; isSse: boolean } | { ok: false } {
  try {
    applyCorsAndNoStore(res as ServerResponse, corsOrigin);
    let contentType = "";
    for (const [lower, v] of validatedHeaders) {
      if (lower === "content-type") {
        contentType = Array.isArray(v) ? (v[0] ?? "") : v;
      }
      res.setHeader(lower, v);
    }
    const isSse = contentType.toLowerCase().startsWith("text/event-stream");
    if (isSse) {
      res.setHeader("X-Accel-Buffering", "no");
    }
    if (closeConnection) {
      res.setHeader("Connection", "close");
    }
    res.statusCode = status;
    res.flushHeaders();
    return { ok: true, isSse };
  } catch {
    if (!res.headersSent) {
      for (const name of res.getHeaderNames()) {
        res.removeHeader(name);
      }
    }
    return { ok: false };
  }
}

export async function startBridge(
  config: BridgeConfig,
  options: { log?: BridgeLogger } = {},
): Promise<BridgeServer> {
  const log = options.log ?? createJsonLogger();
  const allowedOrigins = new Set(config.pwaOrigins.length > 0 ? config.pwaOrigins : [config.pwaOrigin]);
  const primaryOrigin = config.pwaOrigins[0] ?? config.pwaOrigin;
  const maxRawChunk = maxRawChunkForFrame(config.maxFrameBytes);
  const maxPendingBodyBytes = config.maxPendingBodyBytes ?? 32 * 1024 * 1024;
  const idleUploadTimeoutMs = config.idleUploadTimeoutMs ?? 10_000;
  const maxPendingAuth = config.maxPendingAuth ?? 16;
  const preAuthMaxFrameBytes = config.preAuthMaxFrameBytes ?? 4096;
  const authFailWindowMs = config.authFailWindowMs ?? 60_000;
  const authMaxFailures = config.authMaxFailures ?? 5;
  const authBlockMs = config.authBlockMs ?? 60_000;
  const maxConcurrentStreamsPerIp = config.maxConcurrentStreamsPerIp ?? 16;
  const ipRateWindowMs = config.ipRateWindowMs ?? 60_000;
  const ipRateMaxRequests = config.ipRateMaxRequests ?? 300;

  let activeHost: HostSession | null = null;
  let draining = false;
  let pendingBodyBytes = 0;
  let pendingAuthCount = 0;
  const pendingAuthReleases = new WeakMap<WebSocket, () => void>();
  const authFailures = new Map<string, { count: number; windowStart: number; blockedUntil: number }>();
  const streamsByIp = new Map<string, number>();
  const ipRateWindows = new Map<string, { count: number; windowStart: number }>();

  const releaseStreamIp = (stream: InFlightStream) => {
    if (stream.ipReleased) return;
    stream.ipReleased = true;
    const current = streamsByIp.get(stream.remoteIp) ?? 0;
    if (current <= 1) streamsByIp.delete(stream.remoteIp);
    else streamsByIp.set(stream.remoteIp, current - 1);
  };

  const checkIpRateLimit = (ip: string, now = Date.now()): { limited: false } | { limited: true; retryAfterSec: number } => {
    if (ipRateMaxRequests <= 0) return { limited: false };
    let rec = ipRateWindows.get(ip);
    if (!rec || now - rec.windowStart >= ipRateWindowMs) {
      if (!rec && ipRateWindows.size >= 4096) {
        for (const [k, v] of ipRateWindows) {
          if (now - v.windowStart >= ipRateWindowMs) ipRateWindows.delete(k);
        }
        if (ipRateWindows.size >= 4096) {
          const oldest = ipRateWindows.keys().next().value;
          if (oldest !== undefined) ipRateWindows.delete(oldest);
        }
      }
      rec = { count: 1, windowStart: now };
      ipRateWindows.set(ip, rec);
      return { limited: false };
    }
    rec.count += 1;
    if (rec.count > ipRateMaxRequests) {
      const remainingMs = Math.max(1000, ipRateWindowMs - (now - rec.windowStart));
      return { limited: true, retryAfterSec: Math.ceil(remainingMs / 1000) };
    }
    return { limited: false };
  };

  const isAuthBlocked = (ip: string, now = Date.now()): boolean => {
    const rec = authFailures.get(ip);
    if (!rec) return false;
    if (rec.blockedUntil > now) return true;
    if (now - rec.windowStart > authFailWindowMs) {
      authFailures.delete(ip);
    }
    return false;
  };

  const recordAuthFailure = (ip: string, now = Date.now()): void => {
    let rec = authFailures.get(ip);
    if (!rec || now - rec.windowStart > authFailWindowMs) {
      if (!rec && authFailures.size >= 4096) {
        for (const [k, v] of authFailures) {
          if (v.blockedUntil <= now && now - v.windowStart > authFailWindowMs) {
            authFailures.delete(k);
          }
        }
        if (authFailures.size >= 4096) {
          const oldest = authFailures.keys().next().value;
          if (oldest !== undefined) authFailures.delete(oldest);
        }
      }
      rec = { count: 1, windowStart: now, blockedUntil: 0 };
      authFailures.set(ip, rec);
    } else {
      rec.count += 1;
    }
    if (rec.count >= authMaxFailures) {
      rec.blockedUntil = now + authBlockMs;
    }
  };

  const clearBodyTimer = (stream: InFlightStream) => {
    if (stream.bodyTimer) {
      clearTimeout(stream.bodyTimer);
      stream.bodyTimer = undefined;
    }
  };

  const cleanupStreamUpload = (host: HostSession, stream: InFlightStream, cancelIfUnfinished: boolean) => {
    clearBodyTimer(stream);
    if (stream.pendingBytes > 0) {
      pendingBodyBytes = Math.max(0, pendingBodyBytes - stream.pendingBytes);
      stream.pendingBytes = 0;
    }
    stream.pendingChunks.length = 0;
    stream.pendingEof = false;
    stream.pausedForBackpressure = false;
    host.drainWaiters.delete(stream.onDrain);
    if (cancelIfUnfinished && stream.hasRequestBody && !stream.uploadEofSent) {
      sendFrame(host.ws, { type: "req.cancel", streamId: stream.streamId });
    }
  };

  const failStream = (
    host: HostSession,
    stream: InFlightStream,
    status: number,
    code: string,
    message: string,
    cancelUpstream: boolean,
  ) => {
    if (!host.streams.delete(stream.streamId)) return;
    stream.finished = true;
    releaseStreamIp(stream);
    cleanupStreamUpload(host, stream, false);
    if (stream.headerTimer) clearTimeout(stream.headerTimer);
    if (cancelUpstream) {
      sendFrame(host.ws, { type: "req.cancel", streamId: stream.streamId });
    }
    const closeReqAfterEnd = !stream.req.readableEnded && !stream.req.destroyed;
    if (!stream.headersSent && !stream.res.writableEnded) {
      log({ ev: "stream_error", status, reason: code });
      const extraHeaders: Record<string, string> = {};
      if (code === "bridge_busy") extraHeaders["Retry-After"] = "1";
      if (closeReqAfterEnd) extraHeaders.Connection = "close";
      sendJsonError(
        stream.res,
        stream.corsOrigin,
        status,
        { error: message, code },
        Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
        closeReqAfterEnd
          ? () => {
              closeRequestAfterError(stream.req, stream.res);
            }
          : undefined,
      );
    } else {
      if (!stream.res.writableEnded) stream.res.destroy();
      if (!stream.req.destroyed) stream.req.destroy();
    }
  };

  const armBodyTimer = (host: HostSession, stream: InFlightStream) => {
    clearBodyTimer(stream);
    if (stream.finished || stream.bodyEnded || stream.pausedForBackpressure || !stream.hasRequestBody) return;
    stream.bodyTimer = setTimeout(() => {
      failStream(host, stream, 408, "request_timeout", "Request body timed out", true);
    }, idleUploadTimeoutMs);
  };

  const flushStreamBody = (host: HostSession, stream: InFlightStream) => {
    flushPendingStreamBody(host, stream, {
      maxRawChunk,
      maxWsBufferedBytes: config.maxWsBufferedBytes,
      onChunkDequeued: (bytes) => {
        pendingBodyBytes = Math.max(0, pendingBodyBytes - bytes);
      },
      clearBodyTimer: () => clearBodyTimer(stream),
      armBodyTimer: () => armBodyTimer(host, stream),
      sendPayload: (payload) => sendSessionPayload(host, payload, config.maxWsBufferedBytes),
    });
  };

  const teardownHost = (host: HostSession, code: number, closeWs: boolean, reason?: string) => {
    if (host.pingTimer) {
      clearInterval(host.pingTimer);
      host.pingTimer = undefined;
    }
    host.drainWaiters.clear();
    const inFlight = host.streams.size;
    if (activeHost === host) {
      activeHost = null;
    }
    const streams = Array.from(host.streams.values());
    for (const stream of streams) {
      failStream(host, stream, 503, "mac_offline", "Mac host is offline", false);
    }
    if (closeWs) {
      if (host.ws.readyState === WebSocket.OPEN) {
        host.ws.close(code, reason);
      } else if (host.ws.readyState === WebSocket.CONNECTING) {
        host.ws.terminate();
      }
    }
    log({ ev: "host_disconnect", hostId: host.hostId, code, inFlight });
  };

  const httpServer: Server = createServer((req, res) => {
    const pathname = pathnameOf(req.url);
    const corsOrigin = resolveCorsOrigin(req.headers.origin, allowedOrigins, primaryOrigin);

    if (req.method === "OPTIONS") {
      applyCorsAndNoStore(res, corsOrigin);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/healthz") {
      applyCorsAndNoStore(res, corsOrigin);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    const remoteIp = resolveRemoteAddr(req);
    const rate = checkIpRateLimit(remoteIp);
    if (rate.limited) {
      const closeAfter = !req.readableEnded && !req.destroyed;
      log({ ev: "http_rate_limited", reason: "ip_rate_limit" });
      sendJsonError(
        res,
        corsOrigin,
        429,
        { error: "Rate limit exceeded", code: "rate_limited" },
        { "Retry-After": String(rate.retryAfterSec), ...(closeAfter ? { Connection: "close" } : {}) },
        closeAfter ? () => closeRequestAfterError(req, res) : undefined,
      );
      return;
    }

    const isPairingPost = req.method === "POST" && pathname === "/api/pair";
    if (!isPairingPost && !hasPublicProxyAuth(req, pathname)) {
      const closeAfter = !req.readableEnded && !req.destroyed;
      sendJsonError(
        res,
        corsOrigin,
        401,
        { error: "Unauthorized", code: "unauthorized" },
        closeAfter ? { Connection: "close" } : undefined,
        closeAfter ? () => closeRequestAfterError(req, res) : undefined,
      );
      return;
    }

    if (draining || !activeHost || activeHost.ws.readyState !== WebSocket.OPEN) {
      sendJsonError(res, corsOrigin, 503, { error: "Mac host is offline", code: "mac_offline" });
      return;
    }

    if (maxConcurrentStreamsPerIp > 0 && (streamsByIp.get(remoteIp) ?? 0) >= maxConcurrentStreamsPerIp) {
      const closeAfter = !req.readableEnded && !req.destroyed;
      sendJsonError(
        res,
        corsOrigin,
        429,
        { error: "Too many concurrent streams from IP", code: "too_many_streams" },
        { "Retry-After": "1", ...(closeAfter ? { Connection: "close" } : {}) },
        closeAfter ? () => closeRequestAfterError(req, res) : undefined,
      );
      return;
    }

    const host = activeHost;
    if (
      host.streams.size >= config.maxConcurrentStreams ||
      host.ws.bufferedAmount >= config.maxWsBufferedBytes ||
      pendingBodyBytes >= maxPendingBodyBytes
    ) {
      sendJsonError(
        res,
        corsOrigin,
        503,
        { error: "Too many concurrent requests", code: "bridge_busy" },
        { "Retry-After": "1" },
      );
      return;
    }

    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string") {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > config.maxBodyBytes) {
        const closeAfter = !req.readableEnded && !req.destroyed;
        sendJsonError(
          res,
          corsOrigin,
          413,
          { error: "Request body too large", code: "payload_too_large" },
          closeAfter ? { Connection: "close" } : undefined,
          closeAfter
            ? () => {
                closeRequestAfterError(req, res);
              }
            : undefined,
        );
        return;
      }
    }

    const streamId = randomUUID();
    const openPayload = JSON.stringify({
      type: "req.open",
      streamId,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: filterRequestHeaders(req.headers),
      remoteAddr: remoteIp,
    });
    if (Buffer.byteLength(openPayload, "utf8") > config.maxFrameBytes) {
      const closeAfter = !req.readableEnded && !req.destroyed;
      sendJsonError(
        res,
        corsOrigin,
        431,
        { error: "Request headers too large", code: "headers_too_large" },
        closeAfter ? { Connection: "close" } : undefined,
        closeAfter
          ? () => {
              closeRequestAfterError(req, res);
            }
          : undefined,
      );
      return;
    }

    const headerTimeoutMs = isUploadPath(pathname) ? config.uploadHeaderTimeoutMs : config.upstreamHeaderTimeoutMs;
    const hasRequestBody =
      (typeof contentLengthHeader === "string" && Number(contentLengthHeader) > 0) ||
      req.headers["transfer-encoding"] !== undefined;

    const stream: InFlightStream = {
      streamId,
      res,
      req,
      corsOrigin,
      remoteIp,
      ipReleased: false,
      headersSent: false,
      finished: false,
      hasRequestBody,
      bodyEnded: false,
      uploadEofSent: false,
      headerTimer: undefined,
      bodyTimer: undefined,
      bodyBytesReceived: 0,
      pendingBytes: 0,
      isSse: false,
      pausedForBackpressure: false,
      pendingChunks: [],
      pendingEof: false,
      onDrain: () => flushStreamBody(host, stream),
    };

    host.streams.set(streamId, stream);
    streamsByIp.set(remoteIp, (streamsByIp.get(remoteIp) ?? 0) + 1);

    stream.headerTimer = setTimeout(() => {
      failStream(host, stream, 504, "upstream_timeout", "Upstream response timed out", true);
    }, headerTimeoutMs);

    const opened = sendSessionPayload(host, openPayload, config.maxWsBufferedBytes);

    if (!opened) {
      failStream(host, stream, 503, "mac_offline", "Mac host is offline", false);
      return;
    }

    if (stream.hasRequestBody) {
      armBodyTimer(host, stream);
    }

    const onClientAbort = () => {
      if (!stream.finished && host.streams.has(streamId)) {
        stream.finished = true;
        releaseStreamIp(stream);
        cleanupStreamUpload(host, stream, false);
        if (stream.headerTimer) clearTimeout(stream.headerTimer);
        host.streams.delete(streamId);
        sendFrame(host.ws, { type: "req.cancel", streamId });
      }
    };

    res.on("close", onClientAbort);
    res.on("error", onClientAbort);
    req.on("aborted", onClientAbort);

    let bodyExceeded = false;
    let bodyDone = false;

    req.on("data", (chunk: Buffer) => {
      if (bodyExceeded || bodyDone || stream.finished || !host.streams.has(streamId)) return;
      if (chunk.length > 0) stream.hasRequestBody = true;
      stream.bodyBytesReceived += chunk.length;
      if (stream.bodyBytesReceived > config.maxBodyBytes) {
        bodyExceeded = true;
        failStream(host, stream, 413, "payload_too_large", "Request body too large", true);
        return;
      }
      armBodyTimer(host, stream);
      stream.pendingChunks.push(chunk);
      stream.pendingBytes += chunk.length;
      pendingBodyBytes += chunk.length;
      flushStreamBody(host, stream);
      if (!stream.finished && pendingBodyBytes > maxPendingBodyBytes) {
        bodyExceeded = true;
        failStream(host, stream, 503, "bridge_busy", "Relay request buffer full", true);
      }
    });

    req.on("end", () => {
      if (bodyExceeded || bodyDone || stream.finished || !host.streams.has(streamId)) return;
      bodyDone = true;
      stream.bodyEnded = true;
      clearBodyTimer(stream);
      stream.pendingEof = true;
      flushStreamBody(host, stream);
    });

    req.on("error", () => {
      if (!bodyDone && !stream.finished && host.streams.has(streamId)) {
        failStream(host, stream, 400, "request_error", "Client request stream failed", true);
      }
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxFrameBytes,
    handleProtocols: (protocols) => (protocols.has(BRIDGE_SUBPROTOCOL) ? BRIDGE_SUBPROTOCOL : false),
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (draining || pathnameOf(req.url) !== "/v1/bridge") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const remoteIp = resolveRemoteAddr(req);
    if (isAuthBlocked(remoteIp)) {
      log({ ev: "host_reject", code: CloseCode.Unauthorized, reason: "auth_throttled" });
      socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 60\r\n\r\n");
      socket.destroy();
      return;
    }
    if (pendingAuthCount >= maxPendingAuth) {
      log({ ev: "host_reject", code: CloseCode.Unavailable, reason: "too_many_pending_auth" });
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let promoted = false;
    let pendingReleased = false;
    const releasePendingAuth = () => {
      if (pendingReleased) return;
      pendingReleased = true;
      pendingAuthCount = Math.max(0, pendingAuthCount - 1);
    };
    pendingAuthCount += 1;
    socket.once("close", () => {
      if (!promoted) releasePendingAuth();
    });
    wss.handleUpgrade(req, socket, head, (ws) => {
      promoted = true;
      if (socket.destroyed) {
        releasePendingAuth();
        return;
      }
      pendingAuthReleases.set(ws, releasePendingAuth);
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws, req) => {
    const releasePendingAuth = pendingAuthReleases.get(ws) ?? (() => {});
    ws.once("close", releasePendingAuth);
    const remoteIp = resolveRemoteAddr(req);

    if (ws.protocol !== BRIDGE_SUBPROTOCOL) {
      releasePendingAuth();
      log({ ev: "host_reject", code: CloseCode.Malformed, reason: "subprotocol" });
      ws.close(CloseCode.Malformed, "missing subprotocol");
      return;
    }

    if (isAuthBlocked(remoteIp)) {
      releasePendingAuth();
      log({ ev: "host_reject", code: CloseCode.Unauthorized, reason: "auth_throttled" });
      ws.close(CloseCode.Unauthorized, "too many auth failures");
      return;
    }

    let authedSession: HostSession | null = null;
    const authTimer = setTimeout(() => {
      if (!authedSession) {
        log({ ev: "host_reject", code: CloseCode.Malformed, reason: "auth_timeout" });
        if (ws.readyState === WebSocket.OPEN) ws.close(CloseCode.Malformed, "auth timeout");
      }
    }, config.authDeadlineMs);

    ws.once("close", (code) => {
      clearTimeout(authTimer);
      if (authedSession) {
        teardownHost(authedSession, code || 1006, false);
      }
    });

    ws.on("error", () => {
      clearTimeout(authTimer);
      releasePendingAuth();
      if (authedSession) {
        authedSession.ws.terminate();
        teardownHost(authedSession, 1006, false);
      }
    });

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (!authedSession) {
          log({ ev: "host_reject", code: CloseCode.Malformed, reason: "binary_pre_auth" });
          ws.close(CloseCode.Malformed, "binary frame");
        } else {
          teardownHost(authedSession, CloseCode.Malformed, true, "binary frame");
        }
        return;
      }

      if (!authedSession && rawDataByteLength(raw) > preAuthMaxFrameBytes) {
        log({ ev: "host_reject", code: CloseCode.Malformed, reason: "pre_auth_payload_too_large" });
        ws.close(CloseCode.Malformed, "pre-auth frame too large");
        return;
      }

      const text = rawDataToUtf8(raw);
      const frame = parseBridgeFrame(text, !authedSession ? preAuthMaxFrameBytes : config.maxFrameBytes);
      if (!frame) {
        if (!authedSession) {
          log({ ev: "host_reject", code: CloseCode.Malformed, reason: "malformed_frame" });
          ws.close(CloseCode.Malformed, "malformed frame");
        } else {
          teardownHost(authedSession, CloseCode.Malformed, true, "malformed frame");
        }
        return;
      }

      if (!authedSession) {
        clearTimeout(authTimer);
        if (frame.type !== "hello") {
          log({ ev: "host_reject", code: CloseCode.Malformed, reason: "expected_hello" });
          ws.close(CloseCode.Malformed, "expected hello");
          return;
        }
        if (frame.hostId !== config.pinnedHostId) {
          recordAuthFailure(remoteIp);
          log({ ev: "host_reject", code: CloseCode.ForbiddenHost, reason: "wrong_host_id" });
          ws.close(CloseCode.ForbiddenHost, "forbidden host");
          return;
        }
        if (!frame.token || !verifyHostTokenHash(frame.hostId, sha256Hex(frame.token), config.hostTokenHashes)) {
          recordAuthFailure(remoteIp);
          log({ ev: "host_reject", code: CloseCode.Unauthorized, reason: "invalid_token" });
          ws.close(CloseCode.Unauthorized, "unauthorized");
          return;
        }
        if (draining) {
          ws.close(CloseCode.Unavailable, "shutting down");
          return;
        }

        authFailures.delete(remoteIp);
        releasePendingAuth();

        if (activeHost) {
          const stale = activeHost;
          const abortedStreams = stale.streams.size;
          log({ ev: "host_replaced", hostId: stale.hostId, abortedStreams });
          teardownHost(stale, CloseCode.Replaced, true, "replaced");
        }

        const session: HostSession = {
          ws,
          hostId: frame.hostId,
          streams: new Map(),
          pingTimer: undefined,
          awaitingPong: false,
          missedPongs: 0,
          drainWaiters: new Set(),
        };

        session.pingTimer = setInterval(() => {
          if (session.ws.readyState !== WebSocket.OPEN) return;
          if (session.awaitingPong) {
            session.missedPongs += 1;
            if (session.missedPongs >= config.maxMissedPongs) {
              session.ws.terminate();
              teardownHost(session, 1006, false);
              return;
            }
          }
          session.awaitingPong = true;
          sendFrame(session.ws, { type: "ping", ts: Date.now() });
        }, config.heartbeatIntervalMs);

        authedSession = session;
        activeHost = session;
        sendFrame(ws, { type: "hello", hostId: config.pinnedHostId });
        log({ ev: "host_connect", hostId: session.hostId });
        return;
      }

      const session = authedSession;
      switch (frame.type) {
        case "ping": {
          sendFrame(session.ws, { type: "pong", ts: frame.ts });
          break;
        }
        case "pong": {
          session.awaitingPong = false;
          session.missedPongs = 0;
          break;
        }
        case "res.head": {
          const stream = session.streams.get(frame.streamId);
          if (!stream || stream.headersSent || stream.finished) return;
          if (frame.invalidMetadata || frame.status < 200 || frame.status > 599) {
            failStream(session, stream, 502, "bad_gateway", "Upstream sent invalid response metadata", true);
            return;
          }
          const validatedHeaders = validateUpstreamHeaders(frame.headers);
          if (!validatedHeaders) {
            failStream(session, stream, 502, "bad_gateway", "Upstream sent invalid response headers", true);
            return;
          }
          if (stream.headerTimer) {
            clearTimeout(stream.headerTimer);
            stream.headerTimer = undefined;
          }
          const applied = applyUpstreamResponseHead(
            stream.res,
            stream.corsOrigin,
            frame.status,
            validatedHeaders,
            stream.hasRequestBody && !stream.uploadEofSent,
          );
          if (applied.ok) {
            stream.isSse = applied.isSse;
            stream.headersSent = true;
          } else if (!stream.res.headersSent) {
            failStream(session, stream, 502, "bad_gateway", "Upstream sent invalid response headers", true);
          } else {
            failStream(session, stream, 502, "bad_gateway", "Upstream response failed", true);
          }
          break;
        }
        case "res.body": {
          const stream = session.streams.get(frame.streamId);
          if (!stream) return;
          if (!stream.headersSent) {
            failStream(session, stream, 502, "bad_gateway", "Upstream sent body before headers", true);
            return;
          }
          const chunk = decodeBase64Chunk(frame.chunkB64, config.maxFrameBytes);
          if (!chunk) {
            failStream(session, stream, 502, "bad_gateway", "Upstream sent invalid body encoding", true);
            return;
          }
          if (stream.res.writableEnded || stream.res.destroyed) {
            stream.finished = true;
            releaseStreamIp(stream);
            session.streams.delete(stream.streamId);
            cleanupStreamUpload(session, stream, false);
            sendFrame(session.ws, { type: "req.cancel", streamId: stream.streamId });
            if (!stream.req.destroyed) stream.req.destroy();
            return;
          }
          if (stream.res.writableLength + chunk.length > config.maxStreamBufferBytes) {
            log({ ev: "stream_error", status: 502, reason: "stream_buffer_overflow" });
            stream.finished = true;
            releaseStreamIp(stream);
            session.streams.delete(stream.streamId);
            cleanupStreamUpload(session, stream, false);
            sendFrame(session.ws, { type: "req.cancel", streamId: stream.streamId });
            stream.res.destroy();
            if (!stream.req.destroyed) stream.req.destroy();
            return;
          }
          if (chunk.length > 0) {
            stream.res.write(chunk);
          }
          if (frame.abort) {
            stream.finished = true;
            releaseStreamIp(stream);
            session.streams.delete(stream.streamId);
            const uploadUnfinished = stream.hasRequestBody && !stream.uploadEofSent;
            cleanupStreamUpload(session, stream, uploadUnfinished);
            stream.res.destroy();
            if (!stream.req.destroyed) stream.req.destroy();
            break;
          }
          if (frame.eof) {
            stream.finished = true;
            releaseStreamIp(stream);
            session.streams.delete(stream.streamId);
            const uploadUnfinished = stream.hasRequestBody && !stream.uploadEofSent;
            cleanupStreamUpload(session, stream, uploadUnfinished);
            if (uploadUnfinished && !stream.req.destroyed) {
              stream.res.end(() => {
                if (!stream.req.destroyed) stream.req.destroy();
              });
            } else {
              stream.res.end();
            }
          }
          break;
        }
        case "hello":
        case "req.open":
        case "req.body":
        case "req.cancel":
          teardownHost(session, CloseCode.Malformed, true, "unexpected frame direction");
          break;
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.headersTimeout = 10_000;
    httpServer.requestTimeout = 0;
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;
  log({ ev: "start", port: address.port });

  return {
    get port() {
      return (httpServer.address() as AddressInfo | null)?.port ?? config.port;
    },
    hostConnected: () => activeHost !== null && activeHost.ws.readyState === WebSocket.OPEN && !draining,
    async drain() {
      draining = true;
      log({
        ev: "drain",
        hostConnected: activeHost !== null,
        inFlight: activeHost?.streams.size ?? 0,
      });
      if (activeHost) {
        teardownHost(activeHost, CloseCode.Unavailable, true, "draining");
      }
    },
    async close() {
      draining = true;
      if (activeHost) {
        teardownHost(activeHost, CloseCode.Unavailable, true, "closing");
      }
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
