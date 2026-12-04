import assert from "node:assert/strict";
import test from "node:test";

import { createTailnetAutoSync } from "./tailnet-auto-sync.mjs";

test("auto-discovers Tailscale peers, authenticates without pairing codes, and aggregates bots for both computers", async () => {
  let authed = false;
  let shareEnsured = 0;
  let shown = "http://127.0.0.1:8799";
  const registered = [];
  const opened = [];
  const sent = [];

  const sync = createTailnetAutoSync({
    discoverPeers: async () => ({
      tailnetReady: true,
      scannedAt: 1_000,
      peers: [
        {
          status: "ready",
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
    ensureLocalShare: async () => { shareEnsured += 1; },
    localRequest: async () => new Response(JSON.stringify({
      bots: [{ id: "laptop-bot", threadId: "t-laptop", name: "Laptop Helper", title: "Local", color: "green" }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    localHostName: () => "MacBook Pro",
    accountEmail: () => "alice@example.com",
    registerPeer: (peer) => {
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
    sendToShown: (channel, value) => sent.push([channel, value]),
    fetch: async (url, init = {}) => {
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/tailnet-peer") {
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "include");
        authed = true;
        return new Response(JSON.stringify({ session: { id: "s1" } }), { status: 200 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/auth/session") {
        return new Response(JSON.stringify(authed ? { kind: "session" } : { error: "unauthorized" }), { status: authed ? 200 : 401 });
      }
      if (url === "https://macmini-2.tail2fae13.ts.net/api/bots?messages=0") {
        if (!authed) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        return new Response(JSON.stringify({
          bots: [
            { id: "mini-bot", threadId: "t-mini", name: "Work Secretary", title: "Runs on MacMini-2", color: "blue", unread: true },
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
  assert.deepEqual(snapshot.here, { id: "local", name: "MacBook Pro", local: true });
  assert.equal(snapshot.peers.length, 1);
  assert.equal(snapshot.peers[0].name, "MacMini-2");
  assert.equal(snapshot.peers[0].state, "ready");
  assert.equal(snapshot.peers[0].bots.length, 1);
  assert.equal(snapshot.peers[0].bots[0].name, "Work Secretary");

  // Opening a remote peer's bot switches the window to that peer and delivers the bot target on arrival.
  const ok = await sync.openBot("peer-mini2", "mini-bot");
  assert.equal(ok, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].origin, "https://macmini-2.tail2fae13.ts.net");
  sync.arrived("https://macmini-2.tail2fae13.ts.net/");
  assert.deepEqual(sent, [["desktop-notifications:open", { botId: "mini-bot", threadId: "t-mini" }]]);

  // When viewing MacMini-2's page, the sidebar lists MacBook Pro's local bots instead.
  const fromRemote = sync.state("https://macmini-2.tail2fae13.ts.net");
  assert.deepEqual(fromRemote.here, { id: "peer-mini2", name: "MacMini-2", local: false });
  assert.equal(fromRemote.peers.length, 1);
  assert.equal(fromRemote.peers[0].id, "local");
  assert.equal(fromRemote.peers[0].bots[0].name, "Laptop Helper");
});
