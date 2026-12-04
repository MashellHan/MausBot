import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import {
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
    Name: "macbook-pro.tail2fae13.ts.net.",
    User: 6388675453746008,
    Hostinfo: { Hostname: "Alice MacBook Pro" },
  },
  UserProfile: {
    ID: 6388675453746008,
    LoginName: "alice@example.com",
    DisplayName: "Alice",
  },
});

describe("tailnet automatic peer auth", () => {
  it("extracts direct tailnet peer IPs and tailscale serve forwarded tailnet IPs while rejecting public/Funnel traffic", () => {
    expect(tailnetRequestPeerIp(fakeRequest("100.66.4.35"))).toBe("100.66.4.35");
    expect(tailnetRequestPeerIp(fakeRequest("::ffff:100.66.4.35"))).toBe("100.66.4.35");
    expect(tailnetRequestPeerIp(fakeRequest("fd7a:115c:a1e0::323b:424"))).toBe("fd7a:115c:a1e0::323b:424");
    expect(tailnetRequestPeerIp(fakeRequest("127.0.0.1", { "x-forwarded-for": "100.66.4.35" }))).toBe("100.66.4.35");
    // Public IP via Tailscale Funnel must be refused.
    expect(tailnetRequestPeerIp(fakeRequest("127.0.0.1", { "x-forwarded-for": "203.0.113.10" }))).toBeNull();
    expect(tailnetRequestPeerIp(fakeRequest("192.168.1.25"))).toBeNull();
    expect(tailnetRequestPeerIp(fakeRequest("127.0.0.1"))).toBeNull();
  });

  it("parses self and whois identities cleanly", () => {
    expect(parseTailscaleSelfIdentity(SELF_STATUS)).toMatchObject({
      userId: "6388675453746008",
      loginName: "alice@example.com",
      hostName: "MacMini-2",
      dnsName: "macmini-2.tail2fae13.ts.net",
      sharee: false,
      tagged: false,
    });
    expect(parseTailscaleWhois(PEER_WHOIS)).toMatchObject({
      userId: "6388675453746008",
      loginName: "alice@example.com",
      hostName: "Alice MacBook Pro",
      dnsName: "macbook-pro.tail2fae13.ts.net",
      sharee: false,
      tagged: false,
    });
  });

  it("accepts a direct peer owned by the same Tailscale user and matching MausBot account", async () => {
    const result = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      claimedAccountEmail: "Alice@Example.com",
      localAccountEmail: "alice@example.com",
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.peer.hostName).toBe("Alice MacBook Pro");
    }
  });

  it("refuses peers from different Tailscale users, shared/tagged nodes, or mismatched MausBot accounts", async () => {
    const otherUserWhois = JSON.stringify({
      Node: { ID: 1, Name: "bob.tail2fae13.ts.net.", User: 99999, Hostinfo: { Hostname: "Bob" } },
      UserProfile: { ID: 99999, LoginName: "bob@example.com", DisplayName: "Bob" },
    });
    const mismatch = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : otherUserWhois }),
    });
    expect(mismatch).toMatchObject({ ok: false, status: 403, code: "tailnet_user_mismatch" });

    const taggedWhois = JSON.stringify({
      Node: { ID: 2, Name: "srv.tail2fae13.ts.net.", User: 6388675453746008, Tags: ["tag:server"], Hostinfo: { Hostname: "Srv" } },
      UserProfile: { ID: 6388675453746008, LoginName: "alice@example.com" },
    });
    const tagged = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : taggedWhois }),
    });
    expect(tagged).toMatchObject({ ok: false, status: 403, code: "tailnet_peer_not_personal" });

    const wrongEmail = await verifySameAccountTailnetPeer(fakeRequest("100.66.4.35"), {
      claimedAccountEmail: "other@example.com",
      localAccountEmail: "alice@example.com",
      run: async (args) => ({ ok: true, stdout: args[0] === "status" ? SELF_STATUS : PEER_WHOIS }),
    });
    expect(wrongEmail).toMatchObject({ ok: false, status: 403, code: "account_mismatch" });
  });
});
