import { describe, expect, it } from "vitest";

import { bareAddress, inTailscaleRange, isTailnetHost, isTailnetName, onTailnet, readTailscalePeersJson, readTailscaleStatusJson, tailnetHosts, tailnetInterfaceAddresses, tailnetOrigin } from "./tailnet.mjs";

/** The shape `tailscale status --json` prints (Tailscale 1.7x), trimmed to what is read. */
const status = (overrides = {}, self = {}) => JSON.stringify({
  BackendState: "Running",
  MagicDNSSuffix: "tail1234.ts.net",
  CertDomains: ["macmini.tail1234.ts.net"],
  Self: { DNSName: "macmini.tail1234.ts.net.", TailscaleIPs: ["fd7a:115c:a1e0::1234:abcd", "100.101.102.103"], ...self },
  ...overrides,
});

const v4 = (address) => ({ address, family: "IPv4", internal: false });
const v6 = (address) => ({ address, family: "IPv6", internal: false });

describe("reading tailscale status --json", () => {
  it("finds the MagicDNS name, the tailnet addresses (IPv4 first) and whether HTTPS certificates are on", () => {
    expect(readTailscaleStatusJson(status())).toEqual({
      state: "ready", name: "macmini.tail1234.ts.net", addresses: ["100.101.102.103", "fd7a:115c:a1e0::1234:abcd"], https: true,
    });
  });

  it("reads HTTPS from the https capability when CertDomains is absent, and off when neither says so", () => {
    expect(readTailscaleStatusJson(status({ CertDomains: null }, { CapMap: { https: null, "funnel": null } }))?.https).toBe(true);
    expect(readTailscaleStatusJson(status({ CertDomains: [] }))?.https).toBe(false);
  });

  it("names each state the row explains", () => {
    expect(readTailscaleStatusJson(status({ BackendState: "NeedsLogin" }))?.state).toBe("signed-out");
    expect(readTailscaleStatusJson(status({ BackendState: "Stopped" }))?.state).toBe("not-running");
    expect(readTailscaleStatusJson(status({ BackendState: "NeedsMachineAuth" }))?.state).toBe("needs-approval");
  });

  it("drops a name that is not a MagicDNS name and addresses outside Tailscale's ranges", () => {
    const read = readTailscaleStatusJson(status({}, { DNSName: "macmini.example.com.", TailscaleIPs: ["192.168.1.20", "100.64.0.7"] }));
    expect(read?.name).toBeNull();
    expect(read?.addresses).toEqual(["100.64.0.7"]);
  });

  it("is null for the GUI's startup text and for anything not an object", () => {
    for (const text of ["", "Tailscale started", "[]", "null", "{"]) expect(readTailscaleStatusJson(text)).toBeNull();
  });
});

describe("reading Tailscale peers from tailscale status --json", () => {
  it("extracts valid online and offline peers, excludes self and invalid entries, and sorts online first", () => {
    const raw = status({
      Peer: {
        "nodekey:self": {
          ID: "self-id",
          PublicKey: "nodekey:self",
          HostName: "macmini",
          DNSName: "macmini.tail1234.ts.net.",
          OS: "macOS",
          TailscaleIPs: ["100.101.102.103"],
          Online: true,
        },
        "nodekey:studio": {
          ID: "peer-studio",
          PublicKey: "nodekey:studio",
          HostName: "Mac-Studio",
          DNSName: "Mac-Studio.tail1234.ts.net.",
          OS: "macOS",
          TailscaleIPs: ["fd7a:115c:a1e0::2", "100.101.102.200", "192.168.1.50"],
          Online: true,
          LastSeen: "2026-12-01T10:00:00Z",
        },
        "nodekey:linux": {
          ID: "peer-linux",
          PublicKey: "nodekey:linux",
          HostName: "workstation",
          DNSName: "workstation.tail1234.ts.net.",
          OS: "Linux",
          TailscaleIPs: ["100.101.102.201"],
          Online: false,
          LastSeen: "0001-01-01T00:00:00Z",
        },
        "nodekey:evil-domain": {
          ID: "peer-evil",
          HostName: "evil",
          DNSName: "evil.example.com.",
          TailscaleIPs: ["100.101.102.202"],
          Online: true,
        },
        "nodekey:no-tailnet-ip": {
          ID: "peer-bad-ip",
          HostName: "badip",
          DNSName: "badip.tail1234.ts.net.",
          TailscaleIPs: ["192.168.1.99"],
          Online: true,
        },
        "nodekey:self-by-ip": {
          ID: "peer-self-ip",
          HostName: "alias",
          DNSName: "alias.tail1234.ts.net.",
          TailscaleIPs: ["100.101.102.103"],
          Online: true,
        },
      },
    }, { ID: "self-id", PublicKey: "nodekey:self" });

    expect(readTailscalePeersJson(raw)).toEqual({
      ready: true,
      peers: [
        {
          dnsName: "mac-studio.tail1234.ts.net",
          hostName: "Mac-Studio",
          os: "macos",
          online: true,
          addresses: ["100.101.102.200", "fd7a:115c:a1e0::2"],
          lastSeen: Date.parse("2026-12-01T10:00:00Z"),
        },
        {
          dnsName: "workstation.tail1234.ts.net",
          hostName: "workstation",
          os: "linux",
          online: false,
          addresses: ["100.101.102.201"],
          lastSeen: null,
        },
      ],
    });
  });

  it("returns ready: false and empty peers when Tailscale is not running, and null for malformed JSON", () => {
    expect(readTailscalePeersJson(status({
      BackendState: "Stopped",
      Peer: { "nodekey:a": { DNSName: "a.tail1234.ts.net.", TailscaleIPs: ["100.64.0.9"], Online: true } },
    }))).toEqual({ ready: false, peers: [] });
    for (const bad of ["", "{", "[]", "null", "Tailscale starting"]) {
      expect(readTailscalePeersJson(bad)).toBeNull();
    }
  });

  it("marks sameAccount only for non-tagged, non-sharee peers matching Self.UserID", () => {
    const raw = status({
      User: {
        "100": { ID: 100, LoginName: "alice@github" },
        "200": { ID: 200, LoginName: "bob@example.com" },
        "300": { ID: 300, LoginName: "tagged-devices" },
      },
      Peer: {
        "nodekey:own": { ID: "p1", HostName: "own", DNSName: "own.tail1234.ts.net.", TailscaleIPs: ["100.64.0.2"], Online: true, UserID: 100 },
        "nodekey:other": { ID: "p2", HostName: "other", DNSName: "other.tail1234.ts.net.", TailscaleIPs: ["100.64.0.3"], Online: true, UserID: 200 },
        "nodekey:sharee": { ID: "p3", HostName: "sharee", DNSName: "sharee.tail1234.ts.net.", TailscaleIPs: ["100.64.0.4"], Online: true, UserID: 100, ShareeNode: true },
        "nodekey:tagged": { ID: "p4", HostName: "tagged", DNSName: "tagged.tail1234.ts.net.", TailscaleIPs: ["100.64.0.5"], Online: true, UserID: 100, Tags: ["tag:prod"] },
      },
    }, { ID: "self", UserID: 100 });
    const parsed = readTailscalePeersJson(raw);
    expect(parsed?.peers.map((p) => [p.hostName, p.sameAccount === true])).toEqual([
      ["other", false],
      ["own", true],
      ["sharee", false],
      ["tagged", false],
    ]);
  });
});

describe("Tailscale's interface and ranges", () => {
  it("lists addresses only on Tailscale's own interface, never a bare 100.64/10 address on another one", () => {
    const interfaces = {
      en0: [v4("192.168.1.20")],
      utun4: [v4("100.101.102.103"), v6("fd7a:115c:a1e0::1234:abcd"), v6("fe80::1%utun4")],
      utun2: [v4("100.96.0.5")],
      tailscale0: [v4("100.70.0.9")],
    };
    expect(tailnetInterfaceAddresses(interfaces)).toEqual(["100.101.102.103", "100.70.0.9", "fd7a:115c:a1e0::1234:abcd"]);
    expect(onTailnet({ en0: [v4("192.168.1.20")], utun2: [v4("100.96.0.5")] })).toBe(false);
  });

  it("knows Tailscale's ranges and MagicDNS names", () => {
    expect(inTailscaleRange("100.64.0.1")).toBe(true);
    expect(inTailscaleRange("::ffff:100.127.255.254")).toBe(true);
    expect(inTailscaleRange("100.128.0.1")).toBe(false);
    expect(inTailscaleRange("[fd7a:115c:a1e0::1]")).toBe(true);
    expect(inTailscaleRange("fd00::1")).toBe(false);
    expect(isTailnetName("MacMini.tail1234.ts.net.")).toBe(true);
    for (const host of ["ts.net", "evil.ts.net.example.com", "a..ts.net", "-x.ts.net", "macmini.local"]) expect(isTailnetName(host)).toBe(false);
    expect(isTailnetHost("100.101.102.103")).toBe(true);
    expect(isTailnetHost("192.168.1.20")).toBe(false);
    expect(bareAddress("::ffff:100.101.102.103")).toBe("100.101.102.103");
  });
});

describe("what a share answers to", () => {
  it("builds the address another computer opens", () => {
    expect(tailnetOrigin("macmini.tail1234.ts.net", 8799)).toBe("http://macmini.tail1234.ts.net:8799");
    expect(tailnetOrigin("macmini.tail1234.ts.net", 443, true)).toBe("https://macmini.tail1234.ts.net");
    expect(tailnetOrigin("macmini.tail1234.ts.net", 8443, true)).toBe("https://macmini.tail1234.ts.net:8443");
  });

  it("accepts exactly the name and the bound addresses with their port", () => {
    const hosts = tailnetHosts({ name: "macmini.tail1234.ts.net", addresses: ["100.101.102.103", "fd7a:115c:a1e0::1"], port: 8799 });
    expect([...hosts].sort()).toEqual(["100.101.102.103:8799", "[fd7a:115c:a1e0::1]:8799", "macmini.tail1234.ts.net:8799"]);
    expect(tailnetHosts({ name: "evil.example.com", addresses: [], port: 8799 }).size).toBe(0);
  });
});
