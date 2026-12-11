import assert from "node:assert/strict";
import test from "node:test";

import { createTailnetPeerDiscovery, probeTailnetOrigin } from "./tailnet-peers.mjs";
import { listTailscalePeers } from "./tailscale-check.mjs";

const descriptor = (environmentId, label = "Mac Studio", version = "0.1.169") =>
  new Response(JSON.stringify({ environmentId, label, version }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const companionRefusal = () =>
  new Response(JSON.stringify({ error: "pair this device from Remote access settings on the host computer" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });

const peer = (name, overrides = {}) => ({
  dnsName: `${name}.tail1234.ts.net`,
  hostName: name,
  os: "macos",
  online: true,
  addresses: ["100.101.102.10"],
  lastSeen: null,
  ...overrides,
});

test("listTailscalePeers fails closed when CLI is absent, app-only offline, or Tailscale is stopped, and queries standalone macOS app when on tailnet", async () => {
  let runs = 0;
  const run = async () => { runs++; return { missing: false, stdout: "", stderr: "" }; };
  assert.deepEqual(await listTailscalePeers({ install: () => "none", run }), []);
  assert.deepEqual(await listTailscalePeers({ install: () => "app-only", interfaces: () => ({}), run }), []);
  assert.equal(runs, 0);
  const readyJson = JSON.stringify({
    BackendState: "Running",
    Self: { ID: "self", DNSName: "self.tail1234.ts.net.", TailscaleIPs: ["100.64.0.1"] },
    Peer: {
      "nodekey:one": { ID: "p1", HostName: "office", DNSName: "office.tail1234.ts.net.", OS: "macOS", TailscaleIPs: ["100.64.0.2"], Online: true },
    },
  });
  const peers = await listTailscalePeers({
    install: () => "cli",
    candidates: ["/missing/tailscale", "/usr/bin/tailscale"],
    run: async (cli) => (cli === "/missing/tailscale" ? { missing: true, stdout: "", stderr: "" } : { missing: false, stdout: readyJson, stderr: "" }),
  });
  assert.deepEqual(peers.map((item) => item.dnsName), ["office.tail1234.ts.net"]);
  const appOnlyPeers = await listTailscalePeers({
    install: () => "app-only",
    interfaces: () => ({ utun9: [{ address: "100.64.0.1" }, { address: "fd7a:115c:a1e0::1" }] }),
    macAppCandidates: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
    run: async (cli) => (cli === "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
      ? { missing: false, stdout: readyJson, stderr: "" }
      : { missing: true, stdout: "", stderr: "" }),
  });
  assert.deepEqual(appOnlyPeers.map((item) => item.dnsName), ["office.tail1234.ts.net"]);
  const stopped = await listTailscalePeers({
    install: () => "cli",
    candidates: ["/usr/bin/tailscale"],
    run: async () => ({ missing: false, stdout: JSON.stringify({ BackendState: "Stopped" }), stderr: "" }),
  });
  assert.deepEqual(stopped, []);
});

test("probeTailnetOrigin enforces redirect:error and credentials:omit and reads descriptor or companion refusal", async () => {
  const seen = [];
  const fetch = async (url, options) => {
    seen.push({ url, redirect: options.redirect, credentials: options.credentials, hasSignal: Boolean(options.signal) });
    if (url.startsWith("https://studio.tail1234.ts.net")) return descriptor("env-studio", "Studio Mac", "0.1.169");
    if (url.startsWith("http://laptop.tail1234.ts.net:8799")) return companionRefusal();
    if (url.startsWith("https://other.tail1234.ts.net")) return new Response("<html>not mausbot</html>", { status: 200 });
    throw new TypeError("fetch failed");
  };
  assert.deepEqual(await probeTailnetOrigin("https://studio.tail1234.ts.net", { fetch }), {
    status: "ready",
    environmentId: "env-studio",
    label: "Studio Mac",
    version: "0.1.169",
  });
  assert.deepEqual(await probeTailnetOrigin("http://laptop.tail1234.ts.net:8799", { fetch }), { status: "unshared" });
  assert.equal(await probeTailnetOrigin("https://other.tail1234.ts.net", { fetch }), null);
  assert.equal(await probeTailnetOrigin("https://offline.tail1234.ts.net", { fetch }), null);
  assert.equal(seen.length, 4);
  for (const call of seen) {
    assert.equal(call.redirect, "error");
    assert.equal(call.credentials, "omit");
    assert.equal(call.hasSignal, true);
  }
});

test("discovery probes HTTPS then HTTP fallback, skips offline/self/saved peers, and distinguishes unshared desktop apps", async () => {
  const probed = [];
  const answers = new Map([
    ["https://https-box.tail1234.ts.net", { status: "ready", environmentId: "env-https", label: "HTTPS Box", version: "0.1.169" }],
    ["http://http-box.tail1234.ts.net:8799", { status: "ready", environmentId: "env-http", label: "HTTP Box", version: "0.1.168" }],
    ["https://self-box.tail1234.ts.net", { status: "ready", environmentId: "env-own", label: "Own Box", version: "0.1.169" }],
    ["http://saved-box.tail1234.ts.net:8799", { status: "ready", environmentId: "env-saved", label: "Saved Box", version: "0.1.169" }],
    ["http://unshared-box.tail1234.ts.net:8799", { status: "unshared" }],
  ]);
  let saved = ["http://saved-box.tail1234.ts.net:8799"];
  const discovery = createTailnetPeerDiscovery({
    listPeers: async () => [
      peer("https-box"),
      peer("http-box"),
      peer("self-box"),
      peer("saved-box"),
      peer("unshared-box"),
      peer("offline-box", { online: false }),
      peer("evil", { dnsName: "evil.example.com" }),
    ],
    probe: async (origin) => {
      probed.push(origin);
      return answers.get(origin) ?? null;
    },
    ownEnvironmentId: async () => "env-own",
    savedOrigins: () => saved,
    now: () => 1_000,
  });

  const snapshot = await discovery.scan();
  assert.equal(snapshot.tailnetReady, true);
  assert.equal(snapshot.scannedAt, 1_000);
  assert.deepEqual(snapshot.peers.map((item) => [item.dnsName, item.status, item.origin, item.https]), [
    ["http-box.tail1234.ts.net", "ready", "http://http-box.tail1234.ts.net:8799", false],
    ["https-box.tail1234.ts.net", "ready", "https://https-box.tail1234.ts.net", true],
    ["unshared-box.tail1234.ts.net", "unshared", "http://unshared-box.tail1234.ts.net:8799", false],
  ]);
  assert.equal(probed.some((origin) => origin.includes("offline-box")), false, "offline peers are never probed");
  assert.equal(probed.some((origin) => origin.includes("evil.example.com")), false, "non-ts.net names are never probed");
  assert.equal(probed.includes("http://https-box.tail1234.ts.net:8799"), false, "HTTPS hit stops before HTTP fallback");

  // Once a discovered server is saved, cached reads omit it immediately.
  saved = [...saved, "https://https-box.tail1234.ts.net"];
  const filtered = await discovery.scan();
  assert.deepEqual(filtered.peers.map((item) => item.dnsName), ["http-box.tail1234.ts.net", "unshared-box.tail1234.ts.net"]);
});

test("discovery enforces bounded concurrency, single-flight coalescing, and TTL cache", async () => {
  let clock = 10_000;
  let scans = 0;
  let active = 0;
  let maxActive = 0;
  const discovery = createTailnetPeerDiscovery({
    listPeers: async () => {
      scans++;
      return Array.from({ length: 8 }, (_, index) => peer(`node-${index}`));
    },
    probe: async (origin) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active--;
      if (origin.startsWith("https://node-0.")) {
        return { status: "ready", environmentId: "env-0", label: "Node 0", version: "0.1.169" };
      }
      return null;
    },
    concurrency: 3,
    ttlMs: 30_000,
    now: () => clock,
  });

  // Two concurrent callers share one in-flight scan.
  const [first, second] = await Promise.all([discovery.scan(), discovery.scan()]);
  assert.equal(scans, 1);
  assert.ok(maxActive <= 3, `expected max concurrency <= 3, saw ${maxActive}`);
  assert.deepEqual(first.peers, second.peers);

  // Within TTL, cached snapshot is returned without re-scanning.
  clock += 10_000;
  await discovery.scan();
  assert.equal(scans, 1);

  // Force bypasses TTL.
  await discovery.scan({ force: true });
  assert.equal(scans, 2);

  // After TTL expires, next scan refreshes.
  clock += 30_000;
  await discovery.scan();
  assert.equal(scans, 3);
});

test("sameAccountOnly skips other users, sharee nodes, and tagged devices before probing", async () => {
  const probed = [];
  const discovery = createTailnetPeerDiscovery({
    listPeers: async () => [
      peer("own-mac", { sameAccount: true }),
      peer("coworker-mac"),
      peer("tagged-srv"),
    ],
    probe: async (origin) => {
      probed.push(origin);
      return { status: "ready", environmentId: `env-${origin}`, label: origin, version: "0.1.170" };
    },
    now: () => 5_000,
  });

  const snapshot = await discovery.scan({ force: true, sameAccountOnly: true });
  assert.deepEqual(snapshot.peers.map((p) => [p.dnsName, p.sameAccount]), [["own-mac.tail1234.ts.net", true]]);
  assert.equal(probed.some((origin) => origin.includes("coworker-mac") || origin.includes("tagged-srv")), false);
});

test("discovery exposes direct HTTP fallbackOrigin on HTTPS peers and filters when fallbackOrigin is saved", async () => {
  const answers = new Map([
    ["https://macmini-2.tail1234.ts.net", { status: "ready", environmentId: "env-mini2", label: "MacMini-2", version: "0.1.200" }],
    ["http://http-only.tail1234.ts.net:8799", { status: "ready", environmentId: "env-http", label: "HTTP Only", version: "0.1.200" }],
  ]);
  let saved = [];
  const discovery = createTailnetPeerDiscovery({
    listPeers: async () => [peer("macmini-2", { sameAccount: true }), peer("http-only", { sameAccount: true })],
    probe: async (origin) => answers.get(origin) ?? null,
    savedOrigins: () => saved,
    now: () => 5_000,
  });

  const snapshot = await discovery.scan({ force: true, sameAccountOnly: true });
  const mini2 = snapshot.peers.find((item) => item.dnsName === "macmini-2.tail1234.ts.net");
  const httpOnly = snapshot.peers.find((item) => item.dnsName === "http-only.tail1234.ts.net");
  assert.equal(mini2.origin, "https://macmini-2.tail1234.ts.net");
  assert.equal(mini2.fallbackOrigin, "http://macmini-2.tail1234.ts.net:8799");
  assert.equal(httpOnly.origin, "http://http-only.tail1234.ts.net:8799");
  assert.equal("fallbackOrigin" in httpOnly, false);

  saved = ["http://macmini-2.tail1234.ts.net:8799"];
  const filtered = await discovery.scan();
  assert.deepEqual(filtered.peers.map((item) => item.dnsName), ["http-only.tail1234.ts.net"]);
});
