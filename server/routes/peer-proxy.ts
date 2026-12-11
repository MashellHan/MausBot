// Loopback-only peer directory and HTTP/SSE proxy routes:
//   GET  /api/peers
//   GET  /api/peers/bots
//   ALL  /api/peers/:peerId/proxy/api/*
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  buildUpstreamHeaders,
  copyUpstreamResponseHeaders,
  isLoopbackOwnerAuth,
  readRawRequestBody,
  resolvePeerProxyTarget,
  summarizePeerBots,
  type PeerBotSummary,
  type PeerDirectoryEntry,
  type PeerProxyPeer,
  type PeerProxyRegistry,
} from "../peer-proxy.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface PeerProxyRouteDeps {
  registry: PeerProxyRegistry;
  localHost: () => { name: string; platform?: string };
  fetch?: typeof globalThis.fetch;
  botFetchTimeoutMs?: number;
}

const DEFAULT_BOT_FETCH_TIMEOUT_MS = 5_000;

async function fetchPeerBots(
  peer: PeerProxyPeer,
  localName: string,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<PeerBotSummary[]> {
  if (!peer.online) return [];
  const headers = buildUpstreamHeaders({ accept: "application/json" }, peer, localName);
  try {
    const response = await fetchImpl(`${peer.origin}/api/bots?messages=1`, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return [];
    }
    const body = await response.json().catch(() => null);
    return summarizePeerBots(body, { id: peer.id, name: peer.name });
  } catch {
    return [];
  }
}

async function streamUpstreamResponse(upstream: Response, req: IncomingMessage, res: ServerResponse): Promise<void> {
  copyUpstreamResponseHeaders(upstream.headers, res);
  if (!res.hasHeader("cache-control") && upstream.headers.get("content-type")?.includes("text/event-stream")) {
    res.setHeader("cache-control", "no-cache, no-transform");
  }
  res.writeHead(upstream.status);
  if (!upstream.body) {
    res.end();
    return;
  }
  const readable = Readable.fromWeb(upstream.body as never);
  const closeUpstream = () => {
    readable.destroy();
  };
  req.once("close", closeUpstream);
  try {
    await pipeline(readable, res);
  } catch {
    if (!res.writableEnded) res.end();
  } finally {
    req.off("close", closeUpstream);
  }
}

export function createPeerProxyRoutes(deps: PeerProxyRouteDeps): RouteHandler {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const botFetchTimeoutMs = deps.botFetchTimeoutMs ?? DEFAULT_BOT_FETCH_TIMEOUT_MS;

  return async ({ req, res, url, path, method, auth, json }) => {
    const isDirectory = path === "/api/peers" && method === "GET";
    const isBots = path === "/api/peers/bots" && method === "GET";
    const proxyTarget = resolvePeerProxyTarget(path, url.search);
    if (!isDirectory && !isBots && !proxyTarget) return PASS;

    res.setHeader("cache-control", "private, no-store");
    if (!isLoopbackOwnerAuth(auth, req.socket.remoteAddress)) {
      req.resume();
      return json(res, 403, { error: "loopback owner only" });
    }

    const host = deps.localHost();
    if (isDirectory) {
      const peers: PeerDirectoryEntry[] = [
        { id: "local", name: host.name, local: true, online: true, platform: host.platform ?? process.platform },
        ...deps.registry.list().map((peer) => ({
          id: peer.id,
          name: peer.name,
          local: false,
          online: peer.online,
          ...(peer.platform ? { platform: peer.platform } : {}),
        })),
      ];
      return json(res, 200, { peers });
    }

    if (isBots) {
      const onlinePeers = deps.registry.list().filter((peer) => peer.online);
      const nested = await Promise.all(
        onlinePeers.map((peer) => fetchPeerBots(peer, host.name, fetchImpl, botFetchTimeoutMs)),
      );
      return json(res, 200, { bots: nested.flat() });
    }

    if ("status" in proxyTarget!) {
      req.resume();
      return json(res, proxyTarget.status, { error: proxyTarget.error });
    }

    const peer = deps.registry.get(proxyTarget!.peerId);
    if (!peer) {
      req.resume();
      return json(res, 404, { error: "unknown peer" });
    }
    if (!peer.online) {
      req.resume();
      return json(res, 502, { error: "peer is offline" });
    }

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once("close", onClose);
    try {
      const body = await readRawRequestBody(req);
      const upstream = await fetchImpl(`${peer.origin}${proxyTarget!.targetPathAndQuery}`, {
        method,
        headers: buildUpstreamHeaders(req.headers, peer, host.name),
        ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
        redirect: "error",
        signal: abort.signal,
      });
      await streamUpstreamResponse(upstream, req, res);
    } catch (error) {
      if (!res.headersSent) {
        return json(res, 502, { error: error instanceof Error ? error.message : "peer request failed" });
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.off("close", onClose);
    }
  };
}
