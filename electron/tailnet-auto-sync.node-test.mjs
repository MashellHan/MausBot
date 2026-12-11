import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createTailnetAutoSync, installDesktopTailnetAutoSync, installTailnetAutoSync } from "./tailnet-auto-sync.mjs";

test("auto-discovers same-account Tailscale peers, authenticates before registering, and aggregates bots for both computers", async () => {
  let authed = false;
  let shareEnsured = 0;
  let shown = "http://127.0.0.1:8799";
  const events = [];
  const registered = [];
  const opened = [];
  const sent = [];

  const sync = createTailnetAutoSync({
    discoverPeers: async (opts) => {
      assert.equal(opts.sameAccountOnly, true);
      return {
        tailnetReady: true,
        scannedAt: 1_000,
        peers: [
          {
            status: "ready",
            sameAccount: true,
            environmentId: "env-mini2",
            label: "MacMini-2",
            origin: "https://macmini-2.tail2fae13.ts.net",
            dnsName: "macmini-2.tail2fae13.ts.net",
            hostName: "MacMini-2",
            https: true,
            online: true,
          },
          {
            status: "ready",
            // Foreign peer without sameAccount: true must never be contacted or registered.
            environmentId: "env-bob",
            label: "Bob Laptop",
            origin: "https://bob.tail2fae13.ts.net",
            dnsName: "bob.tail2fae13.ts.net",
            hostName: "Bob Laptop",
            https: true,
            online: true,
          },
        ],
      };
    },
    ensureLocalShare: async () => { shareEnsured += 1; },
    localRequest: async () => new Response(JSON.stringify({
      bots: [{ id: "laptop-bot", threadId: "t-laptop", name: "Laptop Helper", title: "Local", color: "green" }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    localHostName: () => "MacBook Pro",
    accountEmail: () => "alice@example.com",
    registerPeer: (peer) => {
      events.push(`register:${peer.origin}`);
      const entry = { id: "peer-mini2", name: peer.name, origin: peer.origin };
      registered.push(entry);
      return entry;
    },
    localOrigin: () => "http://127.0.0.1:8799",
    savedPeers: () => registered,
    shownOrigin: () => shown,
    openOrigin: async (peer) => {
      opened.push(peer);
      shown = peer.origin;
    },
    sendToShown: (channel, value, expectedOrigin) => sent.push([channel, value, expectedOrigin]),
    fetch: async (url, init = {}) => {
      assert.ok(!url.includes("bob.tail2fae13.ts.net"), "non-sameAccount peer must never be contacted");
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") {
        events.push(`auth:${url}`);
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "include");
        authed = true;
        return new Response(JSON.stringify({ session: { id: "s1" } }), { status: 200 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/session") {
        return new Response(JSON.stringify(authed ? { kind: "session" } : { error: "unauthorized" }), { status: authed ? 200 : 401 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/bots?messages=4&compact=1") {
        if (!authed) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        return new Response(JSON.stringify({
          bots: [
            { id: "starter-maus", threadId: "t-starter", name: "MausBot", color: "chrome", defaultBot: {} },
            { id: "mini-bot", threadId: "t-mini", name: "Work Secretary", title: "Runs on MacMini-2", color: "blue", unread: true, messages: [{ kind: "text", role: "bot", text: "**All checked** for today." }] },
          ],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  const snapshot = await sync.sync({ force: true });
  assert.equal(shareEnsured, 1);
  assert.equal(authed, true);
  assert.equal(registered.length, 1);
  assert.deepEqual(events, [
    "auth:https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer",
    "register:https://macmini-2.tail2fae13.ts.net",
  ]);
  assert.deepEqual(snapshot.here, { id: "local", name: "MacBook Pro", local: true });
  assert.equal(snapshot.peers.length, 1);
  assert.equal(snapshot.peers[0].name, "MacMini-2");
  assert.equal(snapshot.peers[0].state, "ready");
  assert.equal(snapshot.peers[0].bots.length, 1);
  assert.equal(snapshot.peers[0].bots[0].name, "Work Secretary");
  assert.equal(snapshot.peers[0].bots[0].preview, "All checked for today.");

  // Opening a remote peer's bot switches the window to that peer and delivers the bot target on arrival.
  const ok = await sync.openBot("peer-mini2", "mini-bot");
  assert.equal(ok, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].origin, "https://macmini-2.tail2fae13.ts.net");
  sync.arrived("https://macmini-2.tail2fae13.ts.net/");
  assert.deepEqual(sent, [["desktop-notifications:open", { botId: "mini-bot", threadId: "t-mini" }, "https://macmini-2.tail2fae13.ts.net"]]);

  // When viewing MacMini-2's page, the sidebar lists MacBook Pro's local bots instead.
  const fromRemote = sync.state("https://macmini-2.tail2fae13.ts.net");
  assert.deepEqual(fromRemote.here, { id: "peer-mini2", name: "MacMini-2", local: false });
  assert.equal(fromRemote.peers.length, 1);
  assert.equal(fromRemote.peers[0].id, "local");
  assert.equal(fromRemote.peers[0].bots[0].name, "Laptop Helper");
  assert.equal(sync.allowsOrigin("http://127.0.0.1:8799"), true);
  assert.equal(sync.allowsOrigin("https://macmini-2.tail2fae13.ts.net"), true);
  assert.equal(sync.allowsOrigin("https://team-cloud.example.com"), false);
});

test("refused peer auth never persists the peer into saved environments", async () => {
  const registered = [];
  const sync = createTailnetAutoSync({
    discoverPeers: async () => ({
      tailnetReady: true,
      scannedAt: 1_000,
      peers: [
        {
          status: "ready",
          sameAccount: true,
          environmentId: "env-refused",
          label: "Refused Mac",
          origin: "https://refused.tail2fae13.ts.net",
          dnsName: "refused.tail2fae13.ts.net",
          hostName: "Refused Mac",
          https: true,
          online: true,
        },
      ],
    }),
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    registerPeer: (peer) => { registered.push(peer); return { id: "should-not-exist", ...peer }; },
    localOrigin: () => "http://127.0.0.1:8799",
    savedPeers: () => registered,
    openOrigin: async () => {},
    sendToShown: () => {},
    fetch: async () => new Response(JSON.stringify({ error: "forbidden", code: "account_mismatch" }), { status: 403 }),
  });

  const snapshot = await sync.sync({ force: true });
  assert.equal(registered.length, 0);
  assert.equal(snapshot.peers.length, 0);
  assert.equal(sync.allowsOrigin("https://refused.tail2fae13.ts.net"), false);
});

test("restricts tailnet-sync IPC, offered check, change events, and desktop-notifications:open to local and verified Tailnet peers, and honors computersOptOut", async () => {
  const preloadSource = readFileSync(new URL("./preload.cjs", import.meta.url), "utf8");
  const safeMatch = preloadSource.match(/const REMOTE_SAFE = new Set\(\[([^\]]*)\]\)/);
  assert.ok(safeMatch);
  assert.doesNotMatch(safeMatch[1], /"tailnetSync"/, "tailnetSync must not be exposed unconditionally in REMOTE_SAFE");

  const handlers = new Map();
  const syncHandlers = new Map();
  const ipcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => syncHandlers.set(channel, fn),
  };
  let currentUrl = "https://team-cloud.example.com/chat";
  const sentMessages = [];
  let setComputersCalls = 0;
  let routeState = { on: false, since: null, computersOptOut: true };
  const envState = { activeId: "local", environments: [] };
  const webContents = {
    isLoadingMainFrame: () => false,
    getURL: () => currentUrl,
    send: (channel, value) => sentMessages.push([channel, value, currentUrl]),
  };
  const win = { isDestroyed: () => false, webContents };

  const autoSync = installDesktopTailnetAutoSync({
    ipcMain,
    guard: (fn) => fn,
    tailnetPeers: {
      scan: async () => ({
        tailnetReady: true,
        scannedAt: 1_000,
        peers: [
          {
            status: "ready",
            sameAccount: true,
            environmentId: "env-mini2",
            label: "MacMini-2",
            origin: "https://macmini-2.tail2fae13.ts.net",
            dnsName: "macmini-2.tail2fae13.ts.net",
            hostName: "MacMini-2",
            https: true,
            online: true,
          },
        ],
      }),
    },
    phoneLinkRoutes: {
      setTailscaleComputers: async () => { setComputersCalls += 1; },
    },
    companionSettings: () => ({ routes: { tailscale: routeState } }),
    remoteClient: () => false,
    serverReady: () => true,
    policyAllowed: () => true,
    onTailnet: () => true,
    fetch: async (url) => {
      if (url.endsWith("/api/auth/tailnet-peer")) return new Response(JSON.stringify({ session: { id: "s1" } }), { status: 200 });
      if (url.endsWith("/api/bots?messages=4&compact=1")) return new Response(JSON.stringify({ bots: [{ id: "b1", threadId: "t1", name: "Mini Bot" }] }), { status: 200 });
      if (url.endsWith("/api/auth/session")) return new Response(JSON.stringify({ kind: "session" }), { status: 200 });
      throw new Error(`Unexpected fetch ${url}`);
    },
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    localHostName: () => "MacBook",
    accountEmail: () => "alice@example.com",
    environments: () => envState,
    withEnvironment: (state, entry) => ({
      ...state,
      environments: [...state.environments, { id: "peer-1", kind: "remote", ...entry }],
    }),
    withActive: (state, id) => ({ ...state, activeId: id }),
    persistEnvironments: (next) => { Object.assign(envState, next); },
    randomUUID: () => "peer-1",
    localOrigin: () => "http://127.0.0.1:8799",
    window: () => win,
    focused: () => true,
    switchToLocal: async () => { currentUrl = "http://127.0.0.1:8799/"; },
    switchToId: async () => {},
    navigateMainWindow: async (origin) => { currentUrl = `${origin}/`; },
    log: () => {},
  });

  await autoSync.sync({ force: true });
  // Explicit computersOptOut must prevent silent re-enable on sync/refresh.
  assert.equal(setComputersCalls, 0);
  // While showing a Team Cloud origin, tailnet-sync:changed must NOT be broadcast.
  assert.deepEqual(sentMessages, []);

  // Arbitrary remote/team origin is denied IPC access and tailnet-sync:offered.
  const teamEvent = { senderFrame: { url: "https://team-cloud.example.com/chat" } };
  assert.throws(() => handlers.get("tailnet-sync:state")(teamEvent), /verified Tailscale peers/);
  assert.throws(() => handlers.get("tailnet-sync:refresh")(teamEvent), /verified Tailscale peers/);
  const offeredTeam = { senderFrame: { url: "https://team-cloud.example.com/chat" }, returnValue: null };
  syncHandlers.get("tailnet-sync:offered")(offeredTeam);
  assert.equal(offeredTeam.returnValue, false);

  // Local origin and verified same-account peer origin are allowed.
  const localEvent = { senderFrame: { url: "http://127.0.0.1:8799/" } };
  const peerEvent = { senderFrame: { url: "https://macmini-2.tail2fae13.ts.net/" } };
  assert.equal(handlers.get("tailnet-sync:state")(localEvent).here.local, true);
  assert.equal(handlers.get("tailnet-sync:state")(peerEvent).here.id, "peer-1");
  const offeredPeer = { senderFrame: { url: "https://macmini-2.tail2fae13.ts.net/" }, returnValue: null };
  syncHandlers.get("tailnet-sync:offered")(offeredPeer);
  assert.equal(offeredPeer.returnValue, true);

  // If the page navigates away to a non-peer origin before arrived(), desktop-notifications:open is not delivered.
  currentUrl = "http://127.0.0.1:8799/";
  await autoSync.openBot("peer-1", "b1");
  currentUrl = "https://team-cloud.example.com/chat";
  autoSync.arrived("https://macmini-2.tail2fae13.ts.net/");
  assert.deepEqual(sentMessages, []);

  // When the page actually shows the target peer origin, desktop-notifications:open is delivered.
  currentUrl = "http://127.0.0.1:8799/";
  await autoSync.openBot("peer-1", "b1");
  currentUrl = "https://macmini-2.tail2fae13.ts.net/";
  autoSync.arrived("https://macmini-2.tail2fae13.ts.net/");
  assert.deepEqual(sentMessages, [
    ["desktop-notifications:open", { botId: "b1", threadId: "t1" }, "https://macmini-2.tail2fae13.ts.net/"],
  ]);

  // Direct installTailnetAutoSync guard also enforces origin allowlist.
  const bareHandlers = new Map();
  installTailnetAutoSync({
    ipcMain: { handle: (c, fn) => bareHandlers.set(c, fn) },
    guard: (fn) => fn,
    autoSync,
  });
  assert.throws(() => bareHandlers.get("tailnet-sync:state")({ senderFrame: { url: "https://evil.example.com/" } }), /verified Tailscale peers/);
});

test("Windows desktop auto-syncs with a same-account peer over Tailnet and opens its bots", async () => {
  const registered = [];
  const opened = [];
  const sent = [];
  let shown = "http://127.0.0.1:8799";
  let authed = false;

  const sync = createTailnetAutoSync({
    discoverPeers: async () => ({
      tailnetReady: true,
      scannedAt: 2_000,
      peers: [
        {
          status: "ready",
          sameAccount: true,
          environmentId: "env-win-peer",
          label: "SURFACE-WIN11",
          origin: "https://surface-win11.tail2fae13.ts.net",
          dnsName: "surface-win11.tail2fae13.ts.net",
          hostName: "SURFACE-WIN11",
          os: "windows",
          https: true,
          online: true,
        },
      ],
    }),
    localRequest: async () => new Response(JSON.stringify({
      bots: [{ id: "win-local", threadId: "t-win-local", name: "Desktop Local", title: "Windows Desktop" }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    localHostName: () => "DESKTOP-WIN11",
    accountEmail: () => "alice@example.com",
    registerPeer: (peer) => {
      const entry = { id: "peer-surface", name: peer.name, origin: peer.origin };
      registered.push(entry);
      return entry;
    },
    localOrigin: () => "http://127.0.0.1:8799",
    savedPeers: () => registered,
    shownOrigin: () => shown,
    openOrigin: async (peer) => {
      opened.push(peer);
      shown = peer.origin;
    },
    sendToShown: (channel, value, expectedOrigin) => sent.push([channel, value, expectedOrigin]),
    fetch: async (url, init = {}) => {
      if (url === "https://surface-win11.tail2fae13.ts.net/api/auth/tailnet-peer") {
        assert.equal(init.method, "POST");
        assert.deepEqual(JSON.parse(String(init.body)), {
          cookie: true,
          label: "DESKTOP-WIN11",
          email: "alice@example.com",
        });
        authed = true;
        return new Response(JSON.stringify({ session: { id: "win-s1" } }), { status: 200 });
      }
      if (url === "https://surface-win11.tail2fae13.ts.net/api/auth/session") {
        return new Response(JSON.stringify({ kind: "session" }), { status: 200 });
      }
      if (url === "https://surface-win11.tail2fae13.ts.net/api/bots?messages=4&compact=1") {
        if (!authed) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        return new Response(JSON.stringify({
          bots: [{ id: "surface-bot", threadId: "t-surface", name: "Surface Helper", title: "Windows Laptop" }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  const snapshot = await sync.sync({ force: true });
  assert.deepEqual(snapshot.here, { id: "local", name: "DESKTOP-WIN11", local: true });
  assert.equal(snapshot.peers.length, 1);
  assert.equal(snapshot.peers[0].name, "SURFACE-WIN11");
  assert.equal(snapshot.peers[0].bots[0].name, "Surface Helper");

  assert.equal(await sync.openBot("peer-surface", "surface-bot"), true);
  assert.equal(opened[0].origin, "https://surface-win11.tail2fae13.ts.net");
  sync.arrived("https://surface-win11.tail2fae13.ts.net/");
  assert.deepEqual(sent, [["desktop-notifications:open", { botId: "surface-bot", threadId: "t-surface" }, "https://surface-win11.tail2fae13.ts.net"]]);
});

test("falls back from 443 to :8799 when HTTPS tailnet-peer auth returns 403 or network error and verifies environmentId", async () => {
  const registered = [];
  let authedFallback = false;
  const sync = createTailnetAutoSync({
    discoverPeers: async () => ({
      tailnetReady: true,
      scannedAt: 3_000,
      peers: [
        {
          status: "ready",
          sameAccount: true,
          environmentId: "env-mini2",
          label: "MacMini-2",
          origin: "https://macmini-2.tail2fae13.ts.net",
          fallbackOrigin: "http://macmini-2.tail2fae13.ts.net:8799",
          dnsName: "macmini-2.tail2fae13.ts.net",
          hostName: "MacMini-2",
          https: true,
          online: true,
        },
        {
          status: "ready",
          sameAccount: true,
          environmentId: "env-mismatch",
          label: "Wrong Env Box",
          origin: "https://wrong.tail2fae13.ts.net",
          fallbackOrigin: "http://wrong.tail2fae13.ts.net:8799",
          dnsName: "wrong.tail2fae13.ts.net",
          hostName: "Wrong Env Box",
          https: true,
          online: true,
        },
      ],
    }),
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    localHostName: () => "MacBook Pro",
    registerPeer: (peer) => {
      const entry = { id: `peer-${registered.length + 1}`, name: peer.name, origin: peer.origin };
      registered.push(entry);
      return entry;
    },
    localOrigin: () => "http://127.0.0.1:8799",
    savedPeers: () => registered,
    openOrigin: async () => {},
    sendToShown: () => {},
    fetch: async (url, init = {}) => {
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") {
        return new Response(JSON.stringify({ error: "tailnet_peer_required" }), { status: 403 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/.well-known/openmausbot/environment") {
        return new Response(JSON.stringify({ environmentId: "env-mini2", label: "MacMini-2" }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/auth/tailnet-peer") {
        assert.equal(init.method, "POST");
        authedFallback = true;
        return new Response(JSON.stringify({ session: { id: "s-fallback" } }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/bots?messages=4&compact=1") {
        assert.equal(authedFallback, true);
        return new Response(JSON.stringify({
          bots: [{ id: "mini-bot", threadId: "t-mini", name: "Mini Helper" }],
        }), { status: 200 });
      }
      if (url === "https://wrong.tail2fae13.ts.net/api/auth/tailnet-peer") {
        throw new TypeError("network down");
      }
      if (url === "http://wrong.tail2fae13.ts.net:8799/.well-known/openmausbot/environment") {
        return new Response(JSON.stringify({ environmentId: "env-different", label: "Different" }), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  const snapshot = await sync.sync({ force: true });
  assert.deepEqual(registered.map((p) => p.origin), ["http://macmini-2.tail2fae13.ts.net:8799"]);
  assert.equal(snapshot.peers.length, 1);
  assert.equal(snapshot.peers[0].state, "ready");
  assert.equal(snapshot.peers[0].bots[0].name, "Mini Helper");
  assert.equal(sync.allowsOrigin("http://macmini-2.tail2fae13.ts.net:8799"), true);
  assert.equal(sync.allowsOrigin("https://macmini-2.tail2fae13.ts.net"), false);
});

test("reconciles a saved broken 443 peer origin to working :8799 fallback instead of getting stuck", async () => {
  const saved = [{ id: "peer-mini2", name: "MacMini-2", origin: "https://macmini-2.tail2fae13.ts.net", tailnetAuto: true }];
  let authedFallback = false;
  const sync = createTailnetAutoSync({
    discoverPeers: async () => ({
      tailnetReady: true,
      scannedAt: 4_000,
      peers: [
        {
          status: "ready",
          sameAccount: true,
          environmentId: "env-mini2",
          label: "MacMini-2",
          origin: "https://macmini-2.tail2fae13.ts.net",
          fallbackOrigin: "http://macmini-2.tail2fae13.ts.net:8799",
          dnsName: "macmini-2.tail2fae13.ts.net",
          hostName: "MacMini-2",
          https: true,
          online: true,
        },
      ],
    }),
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    localHostName: () => "MacBook Pro",
    registerPeer: (peer) => {
      const existing = saved.find((entry) => entry.id === "peer-mini2");
      existing.origin = peer.origin;
      existing.name = peer.name;
      return existing;
    },
    localOrigin: () => "http://127.0.0.1:8799",
    savedPeers: () => saved,
    openOrigin: async () => {},
    sendToShown: () => {},
    fetch: async (url) => {
      if (url === "https://macmini-2.tail2fae13.ts.net/api/bots?messages=4&compact=1") {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") {
        return new Response(JSON.stringify({ error: "tailnet_identity_unverified" }), { status: 403 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/.well-known/openmausbot/environment") {
        return new Response(JSON.stringify({ environmentId: "env-mini2", label: "MacMini-2" }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/auth/tailnet-peer") {
        authedFallback = true;
        return new Response(JSON.stringify({ session: { id: "s-reconciled" } }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/bots?messages=4&compact=1") {
        assert.equal(authedFallback, true);
        return new Response(JSON.stringify({
          bots: [{ id: "mini-bot", threadId: "t-mini", name: "Mini Helper" }],
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  const snapshot = await sync.sync({ force: true });
  assert.equal(saved[0].origin, "http://macmini-2.tail2fae13.ts.net:8799");
  assert.equal(snapshot.peers.length, 1);
  assert.equal(snapshot.peers[0].state, "ready");
  assert.equal(snapshot.peers[0].bots[0].name, "Mini Helper");
  assert.equal(sync.allowsOrigin("http://macmini-2.tail2fae13.ts.net:8799"), true);
});

test("installDesktopTailnetAutoSync replaces a saved broken 443 peer in-place and skips 443 on subsequent syncs", async () => {
  let state = {
    activeId: "local",
    environments: [
      { id: "local", kind: "local", name: "MacBook Pro" },
      { id: "peer-mini2", kind: "remote", name: "MacMini-2", origin: "https://macmini-2.tail2fae13.ts.net", tailnetAuto: true },
    ],
  };
  const handlers = new Map();
  const requestedUrls = [];
  let authedFallback = false;

  const withEnvironment = (prev, input, makeId) => {
    const existing = prev.environments.find((e) => e.origin === input.origin);
    if (existing) {
      return {
        ...prev,
        environments: prev.environments.map((e) => (e === existing ? { ...e, kind: "remote", name: input.name || e.name, tailnetAuto: input.tailnetAuto } : e)),
      };
    }
    return {
      ...prev,
      environments: [...prev.environments, { id: makeId(), kind: "remote", name: input.name, origin: input.origin, tailnetAuto: input.tailnetAuto }],
    };
  };

  const autoSync = installDesktopTailnetAutoSync({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    guard: (fn) => fn,
    window: () => null,
    remoteClient: () => false,
    serverReady: () => true,
    onTailnet: () => true,
    policyAllowed: () => true,
    focused: () => true,
    companionSettings: () => ({ routes: { tailscale: { computers: true } } }),
    phoneLinkRoutes: { setTailscaleComputers: async () => {} },
    tailnetPeers: {
      scan: async () => ({
        tailnetReady: true,
        scannedAt: 5_000,
        peers: [
          {
            status: "ready",
            sameAccount: true,
            environmentId: "env-mini2",
            label: "MacMini-2",
            origin: "https://macmini-2.tail2fae13.ts.net",
            fallbackOrigin: "http://macmini-2.tail2fae13.ts.net:8799",
            dnsName: "macmini-2.tail2fae13.ts.net",
            hostName: "MacMini-2",
            https: true,
            online: true,
          },
        ],
      }),
    },
    environments: () => state,
    withEnvironment,
    withActive: (prev, id) => ({ ...prev, activeId: id }),
    persistEnvironments: (next) => { state = next; },
    randomUUID: () => "peer-dup",
    localOrigin: () => "http://127.0.0.1:8799",
    localHostName: () => "MacBook Pro",
    accountEmail: () => "alice@example.com",
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    switchToLocal: async () => {},
    switchToId: async () => {},
    navigateMainWindow: async () => {},
    fetch: async (url) => {
      requestedUrls.push(url);
      if (url === "https://macmini-2.tail2fae13.ts.net/api/bots?messages=4&compact=1") {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") {
        return new Response(JSON.stringify({ error: "tailnet_peer_required" }), { status: 403 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/.well-known/openmausbot/environment") {
        return new Response(JSON.stringify({ environmentId: "env-mini2", label: "MacMini-2" }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/auth/tailnet-peer") {
        authedFallback = true;
        return new Response(JSON.stringify({ session: { id: "s-fallback" } }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/bots?messages=4&compact=1") {
        assert.equal(authedFallback, true);
        return new Response(JSON.stringify({
          bots: [{ id: "mini-bot", threadId: "t-mini", name: "Mini Helper" }],
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  const first = await autoSync.sync({ force: true });
  assert.equal(first.peers.length, 1);
  assert.equal(first.peers[0].state, "ready");
  assert.deepEqual(
    state.environments.filter((e) => e.kind === "remote").map((e) => [e.id, e.origin]),
    [["peer-mini2", "http://macmini-2.tail2fae13.ts.net:8799"]],
  );

  requestedUrls.length = 0;
  const second = await autoSync.sync({ force: true });
  assert.equal(second.peers.length, 1);
  assert.equal(second.peers[0].state, "ready");
  assert.equal(requestedUrls.some((url) => url.startsWith("https://macmini-2.tail2fae13.ts.net")), false);
  assert.deepEqual(requestedUrls, ["http://macmini-2.tail2fae13.ts.net:8799/api/bots?messages=4&compact=1"]);
});

test("installDesktopTailnetAutoSync resets stale activeId to local instead of keeping it on a tailnetAuto replacement", async () => {
  let state = {
    activeId: "peer-stale",
    environments: [
      { id: "local", kind: "local", name: "MacBook Pro" },
      { id: "peer-stale", kind: "remote", name: "MacMini-2", origin: "https://macmini-2.tail2fae13.ts.net", tailnetAuto: true },
    ],
  };
  const handlers = new Map();
  const autoSync = installDesktopTailnetAutoSync({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    guard: (fn) => fn,
    window: () => null,
    remoteClient: () => false,
    serverReady: () => true,
    onTailnet: () => true,
    policyAllowed: () => true,
    focused: () => true,
    companionSettings: () => ({ routes: { tailscale: { computers: true } } }),
    phoneLinkRoutes: { setTailscaleComputers: async () => {} },
    tailnetPeers: {
      scan: async () => ({
        tailnetReady: true,
        scannedAt: 6_000,
        peers: [{
          status: "ready",
          sameAccount: true,
          environmentId: "env-mini2",
          label: "MacMini-2",
          origin: "https://macmini-2.tail2fae13.ts.net",
          fallbackOrigin: "http://macmini-2.tail2fae13.ts.net:8799",
          dnsName: "macmini-2.tail2fae13.ts.net",
          hostName: "MacMini-2",
          https: true,
          online: true,
        }],
      }),
    },
    environments: () => state,
    withEnvironment: (prev, input, makeId) => ({
      ...prev,
      environments: [...prev.environments, { id: makeId(), kind: "remote", name: input.name, origin: input.origin, tailnetAuto: input.tailnetAuto }],
    }),
    withActive: (prev, id) => ({ ...prev, activeId: id }),
    persistEnvironments: (next) => { state = next; },
    randomUUID: () => "peer-new",
    localOrigin: () => "http://127.0.0.1:8799",
    localHostName: () => "MacBook Pro",
    accountEmail: () => "alice@example.com",
    localRequest: async () => new Response(JSON.stringify({ bots: [] }), { status: 200 }),
    switchToLocal: async () => {},
    switchToId: async () => {},
    navigateMainWindow: async () => {},
    fetch: async (url) => {
      if (url === "https://macmini-2.tail2fae13.ts.net/api/bots?messages=4&compact=1") return new Response("{}", { status: 401 });
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") return new Response("{}", { status: 403 });
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/.well-known/openmausbot/environment") {
        return new Response(JSON.stringify({ environmentId: "env-mini2", label: "MacMini-2" }), { status: 200 });
      }
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/auth/tailnet-peer") return new Response(JSON.stringify({ session: { id: "s1" } }), { status: 200 });
      if (url === "http://macmini-2.tail2fae13.ts.net:8799/api/bots?messages=4&compact=1") return new Response(JSON.stringify({ bots: [] }), { status: 200 });
      throw new Error(`Unexpected fetch ${url}`);
    },
  });

  await autoSync.sync({ force: true });
  assert.equal(state.activeId, "local");
});
