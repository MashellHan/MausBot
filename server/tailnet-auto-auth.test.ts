import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { SessionRegistry, cookieMaxAgeSeconds } from "./sessions.ts";
import { parseCookies, requestOrigin, serializeSessionCookie } from "./request-auth.ts";
import {
  handleTailnetPeerAuthRoute,
  parseTailscaleSelfIdentity,
  parseTailscaleWhois,
  tailnetRequestPeerIp,
  verifySameAccountTailnetPeer,
} from "./tailnet-auto-auth.ts";

function fakeRequest(remoteAddress: string, headers: Record<string, string> = {}): IncomingMessage {
  return {
    socket: { remoteAddress },
    headers,
  } as unknown as IncomingMessage;
}

const SELF_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: {
    ID: "self-node",
    HostName: "MacMini-2",
    DNSName: "macmini-2.tail2fae13.ts.net.",
    TailscaleIPs: ["100.66.4.10", "fd7a:115c:a1e0::10"],
    UserID: 6388675453746008,
  },
  User: {
    "6388675453746008": {
      ID: 6388675453746008,
      LoginName: "alice@example.com",
      DisplayName: "Alice",
    },
  },
});

const PEER_WHOIS = JSON.stringify({
  Node: {
    ID: 2201574520354593,
    StableID: "peer-node",
    Name: "macbook-pro.tail2fae13.ts.net.",
    Addresses: ["100.66.4.35/32", "fd7a:115c:a1e0::35/128"],
    User: 6388675453746008,
    Hostinfo: { Hostname: "Alice MacBook Pro" },
  },
  UserProfile: {
    ID: 6388675453746008,
    LoginName: "alice@example.com",
    DisplayName: "Alice",
  },
});

const SERVED_ORIGIN = "https://macmini-2.tail2fae13.ts.net";

describe("tailnet automatic peer auth", () => {
  it("accepts direct tailnet peer IPs and strict tailscale serve loopback requests while rejecting spoofed loopback/Funnel traffic", () => {
    expect(tailnetRequestPeerIp(fakeRequest("100.66.4.35"))).toBe("100.66.4.35");
    expect(tailnetRequestPeerIp(fakeRequest("::ffff:100.66.4.35"))).toBe("100.66.4.35");
    expect(tailnetRequestPeerIp(fakeRequest("fd7a:115c:a1e0::323b:424"))).toBe("fd7a:115c:a1e0::323b:424");

    // Loopback proxy request with active servedOrigin, matching ts.net Host, Tailscale-User-Login, and tailnet XFF succeeds.
    expect(
      tailnetRequestPeerIp(
        fakeRequest("127.0.0.1", {
          host: "macmini-2.tail2fae13.ts.net",
          "tailscale-user-login": "alice@example.com",
          "x-forwarded-for": "100.66.4.35",
        }),
        { servedOrigin: SERVED_ORIGIN },
      ),
    ).toBe("100.66.4.35");

    // Without active tailscale serve (servedOrigin absent), loopback X-Forwarded-For is refused.
    expect(
      tailnetRequestPeerIp(fakeRequest("127.0.0.1", {
        host: "macmini-2.tail2fae13.ts.net",
        "tailscale-user-login": "alice@example.com",
        "x-forwarded-for": "100.66.4.35",
      })),
    ).toBeNull();

    // Loopback Host header is always refused even if tailscale serve is active.
    expect(
      tailnetRequestPeerIp(
        fakeRequest("127.0.0.1", {
          host: "127.0.0.1:8799",
          "tailscale-user-login": "alice@example.com",
          "x-forwarded-for": "100.66.4.35",
        }),
        { servedOrigin: SERVED_ORIGIN },
      ),
    ).toBeNull();

    // Missing Tailscale-User-Login is refused.
    expect(
      tailnetRequestPeerIp(
        fakeRequest("127.0.0.1", {
          host: "macmini-2.tail2fae13.ts.net",
          "x-forwarded-for": "100.66.4.35",
        }),
        { servedOrigin: SERVED_ORIGIN },
      ),
    ).toBeNull();

    // Tailscale-Funnel-Request header is always refused (both loopback and direct).
    expect(
      tailnetRequestPeerIp(
        fakeRequest("127.0.0.1", {
          host: "macmini-2.tail2fae13.ts.net",
          "tailscale-user-login": "alice@example.com",
          "x-forwarded-for": "100.66.4.35",
          "tailscale-funnel-request": "?1",
        }),
        { servedOrigin: SERVED_ORIGIN },
      ),
    ).toBeNull();
    expect(
      tailnetRequestPeerIp(fakeRequest("100.66.4.35", { "tailscale-funnel-request": "?1" })),
    ).toBeNull();

    // Public IP via Funnel or non-tailnet peers are refused.
    expect(
      tailnetRequestPeerIp(
        fakeRequest("127.0.0.1", {
          host: "macmini-2.tail2fae13.ts.net",
          "tailscale-user-login": "alice@example.com",
          "x-forwarded-for": "203.0.113.10",
        }),
        { servedOrigin: SERVED_ORIGIN },
      ),
    ).toBeNull();
    expect(tailnetRequestPeerIp(fakeRequest("192.168.1.25"))).toBeNull();
    expect(tailnetRequestPeerIp(fakeRequest("127.0.0.1"))).toBeNull();
  });

  it("parses self and whois identities, accepts personal GitHub OAuth accounts, and flags tagged-devices logins", () => {
    expect(parseTailscaleSelfIdentity(SELF_STATUS)).toMatchObject({
      userId: "6388675453746008",
      loginName: "alice@example.com",
      hostName: "MacMini-2",
      dnsName: "macmini-2.tail2fae13.ts.net",
      addresses: ["100.66.4.10", "fd7a:115c:a1e0::10"],
      sharee: false,
      tagged: false,
    });
    expect(parseTailscaleWhois(PEER_WHOIS)).toMatchObject({
      userId: "6388675453746008",
      loginName: "alice@example.com",
      hostName: "Alice MacBook Pro",
      dnsName: "macbook-pro.tail2fae13.ts.net",
      addresses: ["100.66.4.35", "fd7a:115c:a1e0::35"],
      sharee: false,
      tagged: false,
    });

    // GitHub OAuth personal Tailscale accounts (`<user>@github`) must NOT be marked as tagged.
    const githubSelf = JSON.stringify({
      BackendState: "Running",
      Self: { ID: "gh-self", HostName: "MacMini", DNSName: "macmini.tail1234.ts.net.", TailscaleIPs: ["100.66.0.1"], UserID: 42 },
      User: { "42": { ID: 42, LoginName: "octocat@github", DisplayName: "Octocat" } },
    });
    const githubWhois = JSON.stringify({
      Node: { ID: 99, Name: "laptop.tail1234.ts.net.", Addresses: ["100.66.0.2/32"], User: 42, Hostinfo: { Hostname: "Laptop" } },
      UserProfile: { ID: 42, LoginName: "octocat@github", DisplayName: "Octocat" },
    });
    expect(parseTailscaleSelfIdentity(githubSelf)).toMatchObject({ loginName: "octocat@github", tagged: false });
    expect(parseTailscaleWhois(githubWhois)).toMatchObject({ loginName: "octocat@github", tagged: false });

    // `tagged-devices` login has no `@`, so it must be checked against raw LoginName before email normalization.
    const taggedDevicesSelf = JSON.stringify({
      BackendState: "Running",
      Self: { ID: "t-self", HostName: "Server", DNSName: "srv.tail1234.ts.net.", TailscaleIPs: ["100.66.0.3"], UserID: 100 },
      User: { "100": { ID: 100, LoginName: "tagged-devices", DisplayName: "Tagged" } },
    });
    const taggedDevicesWhois = JSON.stringify({
      Node: { ID: 101, Name: "ci.tail1234.ts.net.", Addresses: ["100.66.0.4/32"], User: 100, Hostinfo: { Hostname: "CI" } },
      UserProfile: { ID: 100, LoginName: "Tagged-Devices ", DisplayName: "Tagged" },
    });
    expect(parseTailscaleSelfIdentity(taggedDevicesSelf)).toMatchObject({ loginName: null, tagged: true });
    expect(parseTailscaleWhois(taggedDevicesWhois)).toMatchObject({ loginName: null, tagged: true });
  });

  it("accepts a direct peer or verified tailscale serve peer owned by the same personal Tailscale user (including GitHub OAuth)", async () => {
    const direct = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      claimedAccountEmail: "Alice@Example.com",
      localAccountEmail: "alice@example.com",
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
    });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      expect(direct.peer.hostName).toBe("Alice MacBook Pro");
    }

    const viaServe = await verifySameAccountTailnetPeer(
      fakeRequest("127.0.0.1", {
        host: "macmini-2.tail2fae13.ts.net",
        "tailscale-user-login": "Alice@Example.com",
        "x-forwarded-for": "100.66.4.35",
      }),
      {
        servedOrigin: SERVED_ORIGIN,
        run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
      },
    );
    expect(viaServe.ok).toBe(true);

    // GitHub OAuth user syncs cleanly.
    const ghSelf = JSON.stringify({
      BackendState: "Running",
      Self: { ID: "gh-self", HostName: "MacMini", DNSName: "macmini.tail1234.ts.net.", TailscaleIPs: ["100.66.0.1"], UserID: 42 },
      User: { "42": { ID: 42, LoginName: "octocat@github", DisplayName: "Octocat" } },
    });
    const ghPeer = JSON.stringify({
      Node: { ID: 99, Name: "laptop.tail1234.ts.net.", Addresses: ["100.66.0.2/32"], User: 42, Hostinfo: { Hostname: "Laptop" } },
      UserProfile: { ID: 42, LoginName: "octocat@github", DisplayName: "Octocat" },
    });
    const ghResult = await verifySameAccountTailnetPeer(fakeRequest("100.66.0.2"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? ghSelf : ghPeer }),
    });
    expect(ghResult.ok).toBe(true);
  });

  it("rejects self-originated Tailscale IPs/nodes, mismatched Tailscale-User-Login headers, different users, tagged-devices, and mismatched accounts", async () => {
    // Request purporting to come from this machine's own Tailscale IP must be refused.
    const selfIpWhois = JSON.stringify({
      Node: { ID: 10, StableID: "self-node", Name: "macmini-2.tail2fae13.ts.net.", Addresses: ["100.66.4.10/32"], User: 6388675453746008, Hostinfo: { Hostname: "MacMini-2" } },
      UserProfile: { ID: 6388675453746008, LoginName: "alice@example.com", DisplayName: "Alice" },
    });
    const selfByIp = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.10"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : selfIpWhois }),
    });
    expect(selfByIp).toMatchObject({ ok: false, status: 403, code: "tailnet_peer_self" });

    // Loopback serve request whose Tailscale-User-Login disagrees with whois LoginName is refused.
    const wrongHeaderLogin = await verifySameAccountTailnetPeer(
      fakeRequest("127.0.0.1", {
        host: "macmini-2.tail2fae13.ts.net",
        "tailscale-user-login": "bob@example.com",
        "x-forwarded-for": "100.66.4.35",
      }),
      {
        servedOrigin: SERVED_ORIGIN,
        run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
      },
    );
    expect(wrongHeaderLogin).toMatchObject({ ok: false, status: 403, code: "tailnet_identity_unverified" });

    const otherUserWhois = JSON.stringify({
      Node: { ID: 1, Name: "bob.tail2fae13.ts.net.", Addresses: ["100.66.4.99/32"], User: 99999, Hostinfo: { Hostname: "Bob" } },
      UserProfile: { ID: 99999, LoginName: "bob@example.com", DisplayName: "Bob" },
    });
    const mismatch = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.99"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : otherUserWhois }),
    });
    expect(mismatch).toMatchObject({ ok: false, status: 403, code: "tailnet_user_mismatch" });

    const taggedWhois = JSON.stringify({
      Node: { ID: 2, Name: "srv.tail2fae13.ts.net.", Addresses: ["100.66.4.88/32"], User: 6388675453746008, Tags: ["tag:server"], Hostinfo: { Hostname: "Srv" } },
      UserProfile: { ID: 6388675453746008, LoginName: "alice@example.com" },
    });
    const tagged = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.88"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : taggedWhois }),
    });
    expect(tagged).toMatchObject({ ok: false, status: 403, code: "tailnet_peer_not_personal" });

    const taggedLoginWhois = JSON.stringify({
      Node: { ID: 3, Name: "ci.tail2fae13.ts.net.", Addresses: ["100.66.4.87/32"], User: 6388675453746008, Hostinfo: { Hostname: "CI" } },
      UserProfile: { ID: 6388675453746008, LoginName: "tagged-devices" },
    });
    const taggedByLogin = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.87"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : taggedLoginWhois }),
    });
    expect(taggedByLogin).toMatchObject({ ok: false, status: 403, code: "tailnet_peer_not_personal" });

    const wrongEmail = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      claimedAccountEmail: "other@example.com",
      localAccountEmail: "alice@example.com",
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
    });
    expect(wrongEmail).toMatchObject({ ok: false, status: 403, code: "account_mismatch" });
  });

  it("route enforces sharingEnabled and HttpOnly cookie issuance only (refusing cookie:false raw bearer tokens)", async () => {
    const invoke = async (opts: { sharingEnabled?: boolean; body?: Record<string, unknown> }) => {
      let status = 0;
      let payload: Record<string, unknown> = {};
      const headers = new Map<string, string>();
      const res = {
        setHeader: (name: string, value: string) => { headers.set(name.toLowerCase(), value); },
      } as unknown as ServerResponse;
      const req = fakeRequest("100.66.4.35", { "content-type": "application/json" });
      let issued = 0;
      await handleTailnetPeerAuthRoute(req, res, {
        rejectPreGate: () => false,
        unsupported: false,
        sharingEnabled: opts.sharingEnabled ?? true,
        servedOrigin: null,
        source: "100.66.4.35",
        sessions: {
          attemptAllowed: () => ({ ok: true }),
          noteFailure: () => {},
          clearFailures: () => {},
          issue: () => {
            issued += 1;
            return { token: "secret-token", session: { id: "sess-1", expiresAt: Date.now() + 60_000 } };
          },
          authenticate: () => null,
          revoke: () => {},
        },
        readBody: async () => opts.body ?? { cookie: true, label: "Laptop" },
        localAccountEmail: "alice@example.com",
        environment: () => ({ environmentId: "env-1" }),
        sessionCookieName: "omb_session",
        parseCookies: () => new Map(),
        requestOrigin: () => "https://macmini-2.tail2fae13.ts.net",
        serializeSessionCookie: (name, token) => `${name}=${token}; HttpOnly; Secure`,
        cookieMaxAgeSeconds: () => 3600,
        json: (_res, s, body) => { status = s; payload = body as Record<string, unknown>; },
        verifyPeer: async () => ({
          ok: true,
          peer: parseTailscaleWhois(PEER_WHOIS)!,
          self: parseTailscaleSelfIdentity(SELF_STATUS)!,
        }),
      });
      return { status, payload, headers, issued };
    };

    const disabled = await invoke({ sharingEnabled: false });
    expect(disabled.status).toBe(403);
    expect(disabled.payload.code).toBe("tailnet_share_disabled");
    expect(disabled.issued).toBe(0);

    const rawBearer = await invoke({ sharingEnabled: true, body: { cookie: false, label: "Attacker" } });
    expect(rawBearer.status).toBe(400);
    expect(rawBearer.payload.code).toBe("tailnet_cookie_required");
    expect(rawBearer.payload.token).toBeUndefined();
    expect(rawBearer.issued).toBe(0);

    const ok = await invoke({ sharingEnabled: true, body: { cookie: true, label: "Laptop" } });
    expect(ok.status).toBe(200);
    expect(ok.payload.token).toBeUndefined();
    expect(ok.headers.get("set-cookie")).toContain("omb_session=secret-token; HttpOnly");
    expect(ok.issued).toBe(1);
  });

  it("issues a durable session that survives SessionRegistry email-allowlist revalidation on personal desktops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-tailnet-auth-"));
    let now = 1_700_000_000_000;
    const sessions = new SessionRegistry({
      file: join(dir, "sessions.json"),
      now: () => now,
      emailScopesSnapshot: () => () => null,
      recheckMs: 1_000,
    });
    const server = createServer((req, res) => {
      void handleTailnetPeerAuthRoute(req, res, {
        rejectPreGate: () => false,
        unsupported: false,
        sharingEnabled: true,
        servedOrigin: null,
        source: "100.66.4.35",
        sessions,
        readBody: async () => ({ cookie: true, label: "MacBook Pro" }),
        localAccountEmail: "alice@example.com",
        verifyPeer: async () => ({
          ok: true,
          peer: parseTailscaleWhois(PEER_WHOIS)!,
          self: parseTailscaleSelfIdentity(SELF_STATUS)!,
        }),
        environment: () => ({ environmentId: "env-mini2", label: "MacMini-2" }),
        sessionCookieName: "omb_session_8799_test",
        parseCookies,
        requestOrigin,
        serializeSessionCookie,
        cookieMaxAgeSeconds,
        json: (response, status, body) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(body));
        },
      });
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/tailnet-peer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cookie: true, label: "MacBook Pro" }),
      });
      expect(response.status).toBe(200);
      const setCookie = response.headers.get("set-cookie") ?? "";
      const token = /omb_session_8799_test=([^;]+)/.exec(setCookie)?.[1];
      expect(token).toBeTruthy();

      // Advance past recheckMs so SessionRegistry runs revalidateEmailSessions() on authenticate().
      now += 2_000;
      const verified = sessions.authenticate(token);
      expect(verified).not.toBeNull();
      expect(verified?.label).toBe("MacBook Pro");
      expect(verified?.scopes).toEqual(["admin", "client"]);
      expect(verified?.email).toBeUndefined();
      expect(verified?.cookieOnly).toBe(true);
      expect(verified?.tailnetPeer).toBe(true);
    } finally {
      server.close();
      sessions.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
