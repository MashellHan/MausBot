import assert from "node:assert/strict";
import fs from "node:fs";
import http, { createServer } from "node:http";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DESKTOP_COMPANION_FIELD,
  MANAGED_COMPANION_HOST_SUFFIXES,
  desktopCompanionAccess,
  desktopCompanionProxyTarget,
  desktopCompanionRendererArguments,
  managedCompanionHostname,
  normalizeDesktopCompanionEndpoint,
  pairDesktopCompanion,
  proxyDesktopCompanionApi,
  proxyDesktopCompanionUpgrade,
  startDesktopCompanionRelay,
  withDesktopCompanionAccess,
  withoutDesktopCompanionAccess,
} from "./desktop-companion-client.mjs";

const TOKEN = `omb_${"z".repeat(43)}`;
const LABEL = "c-abcdef0123456789abcdef0123456789";
const DEVICE_ID = "abcdef01-2345-6789-abcd-ef0123456789";
const VALID_ACCESS = {
  endpoint: `https://${LABEL}.openmausbot.com`,
  token: TOKEN,
  deviceId: DEVICE_ID,
  serverName: "Studio Mac",
};

function mkTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-desktop-companion-node-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listenLocal(server, t) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test("managedCompanionHostname, endpoint normalization, renderer arguments, and credential sanitization", () => {
  for (const suffix of MANAGED_COMPANION_HOST_SUFFIXES) {
    assert.equal(managedCompanionHostname(`${LABEL}.${suffix}`), true);
  }
  assert.equal(managedCompanionHostname(null), false);
  assert.equal(managedCompanionHostname("c-1234.openmausbot.com"), false);
  assert.equal(managedCompanionHostname(`${LABEL}.evil.test`), false);

  assert.deepEqual(desktopCompanionRendererArguments("http://127.0.0.1:8799", false), [
    "--omb-local-origin=http://127.0.0.1:8799",
  ]);
  assert.deepEqual(desktopCompanionRendererArguments("http://127.0.0.1:8798", VALID_ACCESS), [
    "--omb-local-origin=http://127.0.0.1:8798",
    "--openmausbot-remote-client",
  ]);

  // Tailscale MagicDNS defaults to port 8810, rejects query/hash/credentials/non-root paths
  assert.equal(normalizeDesktopCompanionEndpoint("box.tailnet.ts.net"), "http://box.tailnet.ts.net:8810");
  assert.equal(normalizeDesktopCompanionEndpoint("box.tailnet.ts.net:9000/"), "http://box.tailnet.ts.net:9000");
  assert.equal(normalizeDesktopCompanionEndpoint("https://box.tailnet.ts.net"), "");
  assert.equal(normalizeDesktopCompanionEndpoint("http://box.tailnet.ts.net?x=1"), "");
  assert.equal(normalizeDesktopCompanionEndpoint("http://box.tailnet.ts.net#frag"), "");
  assert.equal(normalizeDesktopCompanionEndpoint(""), "");

  // serverName strips control characters, truncates to 80 chars, and falls back to endpoint hostname
  const cleaned = desktopCompanionAccess({
    [DESKTOP_COMPANION_FIELD]: {
      ...VALID_ACCESS,
      serverName: `  My\x00\x1f\x7fServer ${"x".repeat(100)}`,
    },
  });
  assert.ok(cleaned);
  assert.equal(cleaned.serverName.length, 80);
  assert.equal([...cleaned.serverName].every((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f), true);

  const fallbackName = desktopCompanionAccess({
    [DESKTOP_COMPANION_FIELD]: { ...VALID_ACCESS, serverName: "   " },
  });
  assert.equal(fallbackName?.serverName, `${LABEL}.openmausbot.com`);

  // Invalid stored shapes return null; withDesktopCompanionAccess throws on invalid credential
  assert.equal(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: [] }), null);
  assert.equal(desktopCompanionAccess({ [DESKTOP_COMPANION_FIELD]: { ...VALID_ACCESS, deviceId: "not-a-uuid" } }), null);
  assert.throws(
    () => withDesktopCompanionAccess({}, { ...VALID_ACCESS, token: "omb_short" }),
    /invalid device credential/,
  );

  const saved = withDesktopCompanionAccess({ keep: 1 }, VALID_ACCESS);
  assert.deepEqual(withoutDesktopCompanionAccess(saved), { keep: 1 });
});

test("pairDesktopCompanion validates inputs, handles non-JSON HTTP errors, and rejects invalid pairing payloads", async () => {
  await assert.rejects(
    () => pairDesktopCompanion({ endpoint: "http://192.168.1.5:8810", code: "123456" }),
    /OpenMausBot HTTPS companion address/,
  );
  await assert.rejects(
    () => pairDesktopCompanion({ endpoint: VALID_ACCESS.endpoint, code: "12ab56" }),
    /six-digit code/,
  );

  // Non-JSON HTTP failure falls back to generic status error message
  await assert.rejects(
    () =>
      pairDesktopCompanion({
        endpoint: VALID_ACCESS.endpoint,
        code: "123456",
        fetchImpl: async () => new Response("<html>Bad Gateway</html>", { status: 502 }),
      }),
    /answered HTTP 502/,
  );

  // 200 OK with malformed token or missing device.id is rejected
  await assert.rejects(
    () =>
      pairDesktopCompanion({
        endpoint: VALID_ACCESS.endpoint,
        code: "123456",
        fetchImpl: async () =>
          new Response(JSON.stringify({ token: "invalid", device: { id: DEVICE_ID } }), { status: 200 }),
      }),
    /invalid pairing response/,
  );

  // Blank deviceName defaults to "Desktop companion" with control characters stripped
  let capturedBody;
  const paired = await pairDesktopCompanion({
    endpoint: `${LABEL}.mausbot.si`,
    code: " 654321 ",
    deviceName: "\x00\x07",
    requestId: "req-fixed-1",
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ token: TOKEN, device: { id: DEVICE_ID }, serverName: "Home\nHost" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(capturedBody.deviceName, "Desktop companion");
  assert.equal(capturedBody.code, "654321");
  assert.equal(capturedBody.pairRequestId, "req-fixed-1");
  assert.equal(paired.serverName, "Home Host");
});

test("startDesktopCompanionRelay enforces loopback/Origin checks, serves static assets with traversal protection, and handles port EADDRINUSE fallback", async (t) => {
  const staticDir = mkTempDir(t);
  fs.writeFileSync(path.join(staticDir, "index.html"), "<html>SPA</html>");
  fs.mkdirSync(path.join(staticDir, "assets"));
  fs.writeFileSync(path.join(staticDir, "assets", "app.js"), "console.log('ok');");

  // Rejects invalid access immediately
  await assert.rejects(
    () => startDesktopCompanionRelay({ access: { endpoint: "http://evil.test" }, staticDir, ports: [0] }),
    /saved remote computer credential is invalid/,
  );

  // Occupy a port to verify EADDRINUSE fallback to the next port, and failure when all ports are busy
  const blocker = createServer((_req, res) => res.end("busy"));
  const busyPort = await listenLocal(blocker, t);

  await assert.rejects(
    () => startDesktopCompanionRelay({ access: VALID_ACCESS, staticDir, ports: [busyPort] }),
    /Every desktop companion relay port is already in use/,
  );

  const relay = await startDesktopCompanionRelay({ access: VALID_ACCESS, staticDir, ports: [busyPort, 0] });
  t.after(() => relay.close());
  const port = relay.server.address().port;

  // Static JS asset gets immutable cache-control and text/javascript MIME type
  const jsRes = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers.get("content-type"), "text/javascript");
  assert.match(jsRes.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(await jsRes.text(), "console.log('ok');");

  // Path traversal and SPA fallback both return index.html with no-store
  const spaRes = await fetch(`http://127.0.0.1:${port}/../../etc/passwd`);
  assert.equal(spaRes.status, 200);
  assert.equal(spaRes.headers.get("content-type"), "text/html");
  assert.equal(spaRes.headers.get("cache-control"), "no-store");
  assert.equal(await spaRes.text(), "<html>SPA</html>");

  // Non-GET static request returns 404 JSON
  const postStatic = await fetch(`http://127.0.0.1:${port}/not-api`, { method: "POST" });
  assert.equal(postStatic.status, 404);
  assert.deepEqual(await postStatic.json(), { error: "no route" });

  // Non-loopback Host header is rejected with 403
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: "/", headers: { host: "evil.example:8798" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(badHostStatus, 403);

  // Missing index.html returns 503 JSON
  const emptyDir = mkTempDir(t);
  const emptyRelay = await startDesktopCompanionRelay({ access: VALID_ACCESS, staticDir: emptyDir, ports: [0] });
  t.after(() => emptyRelay.close());
  const emptyPort = emptyRelay.server.address().port;
  const unbuilt = await fetch(`http://127.0.0.1:${emptyPort}/`);
  assert.equal(unbuilt.status, 503);
  assert.match((await unbuilt.json()).error, /not built/);
});

test("proxyDesktopCompanionApi forwards allowed headers, strips browser headers, and surfaces upstream errors as 502", async (t) => {
  let seenHeaders = null;
  let seenBody = "";
  const upstream = createServer((req, res) => {
    seenHeaders = req.headers;
    req.on("data", (chunk) => {
      seenBody += chunk.toString("utf8");
    });
    req.on("end", () => {
      res.writeHead(201, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-secret-upstream": "must-not-forward",
      });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const upstreamPort = await listenLocal(upstream, t);

  const proxy = createServer((req, res) =>
    proxyDesktopCompanionApi(req, res, { ...VALID_ACCESS, endpoint: `http://127.0.0.1:${upstreamPort}` }),
  );
  const proxyPort = await listenLocal(proxy, t);

  const res = await fetch(`http://127.0.0.1:${proxyPort}/api/ping?k=1`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "last-event-id": "42",
      cookie: "session=must-not-leak",
      origin: `http://127.0.0.1:${proxyPort}`,
    },
    body: JSON.stringify({ hello: "world" }),
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("x-secret-upstream"), null);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(seenBody, JSON.stringify({ hello: "world" }));
  assert.equal(seenHeaders.authorization, `Bearer ${TOKEN}`);
  assert.equal(seenHeaders["last-event-id"], "42");
  assert.equal(seenHeaders.cookie, undefined);
  assert.equal(seenHeaders.origin, undefined);

  // Unreachable upstream returns 502 JSON
  const deadPortServer = createServer();
  const deadPort = await new Promise((resolve) =>
    deadPortServer.listen(0, "127.0.0.1", () => resolve(deadPortServer.address().port)),
  );
  await new Promise((resolve) => deadPortServer.close(resolve));

  const failingProxy = createServer((req, res) =>
    proxyDesktopCompanionApi(req, res, { ...VALID_ACCESS, endpoint: `http://127.0.0.1:${deadPort}` }),
  );
  const failingProxyPort = await listenLocal(failingProxy, t);
  const errRes = await fetch(`http://127.0.0.1:${failingProxyPort}/api/ping`);
  assert.equal(errRes.status, 502);
  const errJson = await errRes.json();
  assert.equal(typeof errJson.error, "string");
});

test("proxyDesktopCompanionUpgrade rejects non-viewer paths and non-upgrade responses cleanly", async (t) => {
  // Upstream returns HTTP 403 instead of 101 Switching Protocols
  const upstream = createServer((_req, res) => {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("denied");
  });
  const upstreamPort = await listenLocal(upstream, t);

  const relay = createServer();
  relay.on("upgrade", (req, socket, head) =>
    proxyDesktopCompanionUpgrade(
      req,
      socket,
      head,
      { ...VALID_ACCESS, endpoint: `http://127.0.0.1:${upstreamPort}` },
      new Set(),
    ),
  );
  const relayPort = await listenLocal(relay, t);

  // Path outside /vps-viewer/ is destroyed immediately
  const sendUpgrade = (reqPath) =>
    new Promise((resolve) => {
      const sock = createConnection({ host: "127.0.0.1", port: relayPort });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.on("error", () => {});
      sock.once("connect", () => {
        sock.write(
          `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${relayPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        );
      });
      sock.once("close", () => resolve(data));
    });

  assert.equal(await sendUpgrade("/api/events"), "");
  assert.equal(await sendUpgrade("/vps-viewer/session-1/websockify"), "");

  // Target pinning preserves query and rejects invalid request URLs
  assert.equal(
    desktopCompanionProxyTarget(VALID_ACCESS.endpoint, "/api/items?a=1&b=2").href,
    `${VALID_ACCESS.endpoint}/api/items?a=1&b=2`,
  );
});
