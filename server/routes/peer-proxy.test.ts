import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { buildUpstreamHeaders, PeerProxyRegistry } from "../peer-proxy.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createPeerProxyRoutes } from "./peer-proxy.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function startHttpServer(handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function setupProxyFixture(opts: { auth?: RequestAuth; localName?: string; platform?: string } = {}) {
  const registry = new PeerProxyRegistry();
  const routes = [
    createPeerProxyRoutes({
      registry,
      localHost: () => ({ name: opts.localName ?? "MacBook-Pro", platform: opts.platform ?? "darwin" }),
    }),
  ];
  let currentAuth: RequestAuth = opts.auth ?? { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true };
  const { origin } = await startHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? "GET",
      auth: currentAuth,
      json,
      readBody,
    });
    if (!handled) json(res, 404, { error: "not found" });
  });
  return {
    origin,
    registry,
    setAuth(next: RequestAuth) {
      currentAuth = next;
    },
  };
}

describe("peer-proxy routes", () => {
  it("lists local computer first and verified Tailnet peers in GET /api/peers", async () => {
    const fx = await setupProxyFixture();
    fx.registry.receive({
      type: "openmausbot:tailnet-peers",
      peers: [
        { id: "peer-mini", name: "MacMini-2", origin: "https://macmini.ts.net", online: true, platform: "darwin", cookie: "omb_sess=secret" },
        { id: "peer-linux", name: "BuildBox", origin: "https://buildbox.ts.net", online: false, platform: "linux" },
      ],
    });

    const res = await fetch(`${fx.origin}/api/peers`);
    expect(res.status).toBe(200);
    const body = await res.json() as { peers: Array<Record<string, unknown>> };
    expect(body.peers).toEqual([
      { id: "local", name: "MacBook-Pro", local: true, online: true, platform: "darwin" },
      { id: "peer-linux", name: "BuildBox", local: false, online: false, platform: "linux" },
      { id: "peer-mini", name: "MacMini-2", local: false, online: true, platform: "darwin" },
    ]);
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(JSON.stringify(body)).not.toContain("https://macmini.ts.net");
  });

  it("aggregates online peer bots in GET /api/peers/bots including defaultBot and hasConversation", async () => {
    const remote = await startHttpServer((req, res) => {
      expect(req.url).toBe("/api/bots?messages=1");
      expect(req.headers.cookie).toBe("omb_sess=peer-secret");
      expect(req.headers["x-omb-from-device"]).toBe("MacBook-Pro");
      json(res, 200, {
        bots: [
          {
            id: "maus",
            name: "MausBot",
            section: null,
            title: "Personal assistant",
            color: "chrome",
            defaultBot: {},
            threadId: "t-maus",
            unread: false,
            busy: false,
            messages: [],
          },
          {
            id: "scout",
            name: "Scout",
            section: "Engineering",
            title: "Researcher",
            color: "blue",
            mascotBody: "round",
            mascotFaceColor: "#111111",
            chiefOfStaff: true,
            threadId: "t-scout",
            unread: false,
            busy: false,
            tasks: [
              { threadId: "t-scout", unread: true, busy: true, activity: "working" },
            ],
          },
          { id: "hidden-bot", name: "Hidden", hidden: true, threadId: "t-h" },
        ],
      });
    });

    const fx = await setupProxyFixture();
    fx.registry.receive({
      type: "openmausbot:tailnet-peers",
      peers: [
        { id: "peer-mini", name: "MacMini-2", origin: remote.origin, online: true, cookie: "omb_sess=peer-secret" },
        { id: "peer-off", name: "OfflineBox", origin: "http://127.0.0.1:9", online: false, cookie: "omb_sess=off" },
      ],
    });

    const res = await fetch(`${fx.origin}/api/peers/bots`);
    expect(res.status).toBe(200);
    const body = await res.json() as { bots: Array<Record<string, unknown>> };
    expect(body.bots).toEqual([
      {
        id: "maus",
        peerId: "peer-mini",
        peerName: "MacMini-2",
        name: "MausBot",
        section: null,
        title: "Personal assistant",
        color: "chrome",
        threadId: "t-maus",
        unread: 0,
        busy: false,
        activity: null,
        defaultBot: true,
        hasConversation: false,
      },
      {
        id: "scout",
        peerId: "peer-mini",
        peerName: "MacMini-2",
        name: "Scout",
        section: "Engineering",
        title: "Researcher",
        color: "blue",
        mascotBody: "round",
        mascotFaceColor: "#111111",
        chiefOfStaff: true,
        threadId: "t-scout",
        unread: 1,
        busy: true,
        activity: "working",
        hasConversation: true,
      },
    ]);
  });

  it("proxies HTTP requests (method, query, body, content-type) and strips peer credentials", async () => {
    const remote = await startHttpServer(async (req, res) => {
      const body = await readBody(req);
      res.setHeader("set-cookie", "omb_sess=leaked; HttpOnly");
      res.setHeader("www-authenticate", "Bearer");
      res.setHeader("cache-control", "public, max-age=3600");
      res.setHeader("strict-transport-security", "max-age=31536000");
      res.setHeader("access-control-allow-origin", "https://evil.example");
      res.setHeader("access-control-allow-credentials", "true");
      json(res, 202, {
        url: req.url,
        method: req.method,
        cookie: req.headers.cookie,
        fromDevice: req.headers["x-omb-from-device"],
        desktopOwnerLeak: req.headers["x-openmausbot-desktop-owner"] ?? null,
        relayTokenLeak: req.headers["x-openmausbot-relay-token"] ?? null,
        forwardedLeak: req.headers["x-forwarded-for"] ?? req.headers.forwarded ?? null,
        body,
      });
    });

    const fx = await setupProxyFixture();
    fx.registry.receive({
      type: "openmausbot:tailnet-peers",
      peers: [{ id: "peer-mini", name: "MacMini-2", origin: remote.origin, online: true, cookie: "omb_sess=peer-cookie" }],
    });

    const res = await fetch(`${fx.origin}/api/peers/peer-mini/proxy/api/bots/scout/messages?tail=10`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "client_cookie=should_be_stripped",
        "x-openmausbot-desktop-owner": "local-secret",
        "x-openmausbot-relay-token": "relay-secret",
        "x-omb-from-device": "spoofed-device",
        "x-forwarded-for": "198.51.100.9",
        forwarded: "for=198.51.100.9",
      },
      body: JSON.stringify({ text: "hello from afar" }),
    });
    expect(res.status).toBe(202);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    const payload = await res.json();
    expect(payload).toEqual({
      url: "/api/bots/scout/messages?tail=10",
      method: "POST",
      cookie: "omb_sess=peer-cookie",
      fromDevice: "MacBook-Pro",
      desktopOwnerLeak: null,
      relayTokenLeak: null,
      forwardedLeak: null,
      body: { text: "hello from afar" },
    });

    const built = buildUpstreamHeaders(
      {
        Connection: "X-Peer-Hop",
        "X-Peer-Hop": "drop-me",
        "Proxy-Connection": "keep-alive",
        Trailers: "x-t",
        "X-Omb-Custom": "internal",
        "True-Client-IP": "1.2.3.4",
        Accept: "application/json",
      },
      { id: "peer-mini", name: "MacMini-2", origin: remote.origin, online: true },
      "MacBook-Pro",
    );
    expect(built).toEqual({
      accept: "application/json",
      origin: remote.origin,
      "x-omb-from-device": "MacBook-Pro",
    });
  });

  it("streams SSE /api/events without buffering", async () => {
    const remote = await startHttpServer((req, res) => {
      expect(req.url).toBe("/api/events?since=42");
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write("data: {\"kind\":\"ping\"}\n\n");
      setTimeout(() => {
        res.write("data: {\"kind\":\"done\"}\n\n");
        res.end();
      }, 20);
    });

    const fx = await setupProxyFixture();
    fx.registry.receive({
      type: "openmausbot:tailnet-peers",
      peers: [{ id: "peer-mini", name: "MacMini-2", origin: remote.origin, online: true }],
    });

    const res = await fetch(`${fx.origin}/api/peers/peer-mini/proxy/api/events?since=42`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("private, no-store, no-transform");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("{\"kind\":\"ping\"}");
    const rest = await reader.read();
    expect(new TextDecoder().decode(rest.value)).toContain("{\"kind\":\"done\"}");
  });

  it("enforces loopback-only auth, peer allowlist, offline status, and path traversal / SSRF guards", async () => {
    const fx = await setupProxyFixture();
    fx.registry.receive({
      type: "openmausbot:tailnet-peers",
      peers: [{ id: "peer-off", name: "OfflineBox", origin: "http://127.0.0.1:9", online: false }],
    });

    // Unknown and offline peer rejections
    expect((await fetch(`${fx.origin}/api/peers/unknown-peer/proxy/api/bots`)).status).toBe(404);
    expect((await fetch(`${fx.origin}/api/peers/peer-off/proxy/api/bots`)).status).toBe(502);

    // Path traversal / non-/api / scheme injection rejections
    for (const badPath of [
      "/api/peers/peer-off/proxy/etc/passwd",
      "/api/peers/peer-off/proxy/api/../secret",
      "/api/peers/peer-off/proxy/api/%2e%2e/secret",
      "/api/peers/peer-off/proxy/api/%252e%252e/secret",
      "/api/peers/peer-off/proxy/api/%252fsecret",
      "/api/peers/peer-off/proxy/api/%255csecret",
      "/api/peers/peer-off/proxy/api/https://evil.example/steal",
      "/api/peers/../proxy/api/bots",
    ]) {
      const res = await fetch(`${fx.origin}${badPath}`);
      expect([400, 404]).toContain(res.status);
    }
    const { resolvePeerProxyTarget } = await import("../peer-proxy.ts");
    expect(resolvePeerProxyTarget("/api/peers/peer-off/proxy/api/bots", "?q=1\r\n")).toEqual({ status: 400, error: "invalid proxy path" });
    expect(resolvePeerProxyTarget("/api/peers/peer-off/proxy/api/bots", "?q=1\0")).toEqual({ status: 400, error: "invalid proxy path" });
    expect(resolvePeerProxyTarget("/api/peers/peer-off/proxy/api/%252e%252e/secret", "")).toEqual({ status: 400, error: "invalid proxy path" });

    // Non-loopback / service / companion auth rejections
    const rejectedAuths: RequestAuth[] = [
      { kind: "loopback", scopes: ["client"], trust: "service" },
      { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" },
      {
        kind: "session",
        via: "bearer",
        scopes: ["admin", "client"],
        session: { id: "s1", label: "iPhone", scopes: ["admin", "client"], tokenHash: "h", createdAt: 1, lastSeenAt: 1, expiresAt: 2 },
      },
    ];
    for (const auth of rejectedAuths) {
      fx.setAuth(auth);
      expect((await fetch(`${fx.origin}/api/peers`)).status).toBe(403);
      expect((await fetch(`${fx.origin}/api/peers/bots`)).status).toBe(403);
      expect((await fetch(`${fx.origin}/api/peers/peer-off/proxy/api/bots`)).status).toBe(403);
    }
  });
});
