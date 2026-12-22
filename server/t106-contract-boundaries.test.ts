import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { armedIdleCount, armIdleClose, stopIdleClose, warmEngineKeys, type WarmEngine } from "./drivers/session-idle.ts";
import { PWA_BRIDGE_SUBPROTOCOL, startPwaBridge } from "./pwa-bridge.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { useCodexTurns } from "./testing/codex-driver-turns.ts";

const CONNECTOR_PROXY_ENTRY = join(dirname(fileURLToPath(import.meta.url)), "connector-proxy.ts");

interface BodyFrame {
  chunk: Buffer;
  eof: boolean;
  hasAbort: boolean;
  abort?: boolean;
}

async function createRelay() {
  let ws: WebSocket | null = null;
  const onConnect: Array<() => void> = [];
  const streams = new Map<string, {
    resolveHead: (head: { status: number; headers: Record<string, string | string[]> }) => void;
    resolveDone: () => void;
    frames: BodyFrame[];
    onData?: () => void;
  }>();
  const wss = new WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    handleProtocols: (protocols) => (protocols.has(PWA_BRIDGE_SUBPROTOCOL) ? PWA_BRIDGE_SUBPROTOCOL : false),
  });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const url = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  wss.on("connection", (socket) => {
    ws = socket;
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (frame.type === "hello") onConnect.splice(0).forEach((cb) => cb());
      else if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong", ts: frame.ts }));
      else if (frame.type === "res.head") {
        streams.get(String(frame.streamId))?.resolveHead({
          status: Number(frame.status),
          headers: (frame.headers ?? {}) as Record<string, string | string[]>,
        });
      } else if (frame.type === "res.body") {
        const id = String(frame.streamId);
        const stream = streams.get(id);
        if (!stream) return;
        const chunk = frame.chunkB64 ? Buffer.from(String(frame.chunkB64), "base64") : Buffer.alloc(0);
        stream.frames.push({ chunk, eof: frame.eof === true, hasAbort: Object.hasOwn(frame, "abort"), ...(typeof frame.abort === "boolean" ? { abort: frame.abort } : {}) });
        if (chunk.length > 0) stream.onData?.();
        if (frame.eof === true) { stream.resolveDone(); streams.delete(id); }
      }
    });
    socket.on("close", () => { if (ws === socket) ws = null; });
  });
  return {
    url,
    waitForHost: () => ws?.readyState === 1 ? Promise.resolve() : new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for bridge hello")), 10_000);
      onConnect.push(() => { clearTimeout(timer); resolve(); });
    }),
    request: async (method: string, path: string, headers: Record<string, string> = {}, onFirstChunk?: () => void) => {
      if (!ws || ws.readyState !== 1) throw new Error("bridge socket is not connected");
      const streamId = `s-${Math.random().toString(36).slice(2, 10)}`;
      const frames: BodyFrame[] = [];
      let resolveHead!: (head: { status: number; headers: Record<string, string | string[]> }) => void;
      let resolveDone!: () => void;
      const headPromise = new Promise<{ status: number; headers: Record<string, string | string[]> }>((r) => { resolveHead = r; });
      const donePromise = new Promise<void>((r) => { resolveDone = r; });
      let fired = false;
      streams.set(streamId, { resolveHead, resolveDone, frames, onData: () => { if (!fired && onFirstChunk) { fired = true; onFirstChunk(); } } });
      ws.send(JSON.stringify({ type: "req.open", streamId, method, path, headers, remoteAddr: "203.0.113.10" }));
      ws.send(JSON.stringify({ type: "req.body", streamId, chunkB64: "", eof: true }));
      const [head] = await Promise.all([headPromise, donePromise]);
      return { status: head.status, headers: head.headers, body: Buffer.concat(frames.map((f) => f.chunk)), bodyFrames: frames };
    },
    close: async () => { ws?.terminate(); await new Promise<void>((resolve) => wss.close(() => resolve())); },
  };
}

describe("PWA bridge HEAD, Range, If-None-Match, and abort boundaries", () => {
  const dirs: string[] = [];
  const relays: Array<Awaited<ReturnType<typeof createRelay>>> = [];
  const bridges: Array<NonNullable<ReturnType<typeof startPwaBridge>>> = [];

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) bridge.stop();
    await Promise.all(relays.splice(0).map((r) => r.close()));
    await Promise.all(dirs.splice(0).map(removeTempDir));
  });

  it("forwards HEAD, 304 If-None-Match, and 206 Range intact and propagates mid-body destroy abort without leaking activeStreams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t106-pwa-bridge-"));
    dirs.push(dir);
    const relay = await createRelay();
    relays.push(relay);

    const seenMethods: string[] = [];
    let abortableRes: ServerResponse | null = null;
    const bridge = startPwaBridge({
      dataDir: dir,
      handle: (req, res) => {
        seenMethods.push(req.method ?? "");
        const url = new URL(req.url ?? "/", "http://pwa-bridge.invalid");
        if (url.pathname === "/api/theme-assets/dark/logo.png") {
          if (req.method === "HEAD") {
            res.writeHead(200, { etag: '"asset-v1"', "accept-ranges": "bytes", "content-length": "10", "content-type": "image/png" }).end();
            return;
          }
          if (req.headers["if-none-match"] === '"asset-v1"') {
            res.writeHead(304, { etag: '"asset-v1"' }).end();
            return;
          }
          if (req.headers.range === "bytes=0-3") {
            res.writeHead(206, { "content-range": "bytes 0-3/10", "content-length": "4", etag: '"asset-v1"', "accept-ranges": "bytes" }).end("abcd");
            return;
          }
        }
        if (url.searchParams.get("case") === "normal") {
          res.writeHead(200, { "content-length": "5", "content-type": "application/octet-stream" }).end("hello");
          return;
        }
        abortableRes = res;
        res.writeHead(200, { "content-length": "64", "content-type": "application/octet-stream" });
        res.write("part1");
      },
    })!;
    bridges.push(bridge);
    bridge.applyConfig({ enabled: true, relayUrl: relay.url, hostId: "mac-t106", bridgeSecret: "omb_bridge_t106_secret_123456", pwaOrigin: "https://mausbot.mxhan.com", defaultBotId: null });
    await relay.waitForHost();

    const headRes = await relay.request("HEAD", "/api/theme-assets/dark/logo.png");
    expect(headRes.status).toBe(200);
    expect(headRes.headers).toMatchObject({ etag: '"asset-v1"', "accept-ranges": "bytes", "content-length": "10" });
    expect(headRes.body.length).toBe(0);
    expect(headRes.bodyFrames.at(-1)).toMatchObject({ eof: true, hasAbort: false });
    expect(seenMethods).toContain("HEAD");

    const notModified = await relay.request("GET", "/api/theme-assets/dark/logo.png", { "if-none-match": '"asset-v1"' });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.etag).toBe('"asset-v1"');
    expect(notModified.body.length).toBe(0);
    expect(notModified.bodyFrames.at(-1)).toMatchObject({ eof: true, hasAbort: false });

    const partial = await relay.request("GET", "/api/theme-assets/dark/logo.png", { range: "bytes=0-3" });
    expect(partial.status).toBe(206);
    expect(partial.headers).toMatchObject({ "content-range": "bytes 0-3/10", etag: '"asset-v1"', "accept-ranges": "bytes" });
    expect(partial.body.toString("utf8")).toBe("abcd");
    expect(partial.bodyFrames.at(-1)).toMatchObject({ eof: true, hasAbort: false });

    const normal = await relay.request("GET", "/api/bots?case=normal");
    expect(normal.status).toBe(200);
    expect(normal.body.toString("utf8")).toBe("hello");
    expect(normal.bodyFrames.at(-1)).toMatchObject({ eof: true, hasAbort: false });

    const aborted = await relay.request("GET", "/api/bots?case=abort", {}, () => {
      abortableRes?.destroy(new Error("abrupt mid-body close"));
    });
    expect(aborted.status).toBe(200);
    expect(aborted.body.toString("utf8")).toBe("part1");
    expect(aborted.bodyFrames.at(-1)).toMatchObject({ eof: true, abort: true });
    await expect.poll(() => bridge.status().activeStreams).toBe(0);
  });
});

describe("connector-proxy upstream header normalization boundaries", () => {
  let child: ChildProcessWithoutNullStreams | null = null;
  let server: Server | null = null;

  const stopProxy = async () => {
    const running = child;
    child = null;
    await waitForExit(running ?? undefined, { signal: "SIGKILL" });
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  };
  afterEach(stopProxy);

  const callProxy = async (env: Record<string, string>, handler: RequestListener, id: number) => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    child = spawn(process.execPath, ["--experimental-strip-types", CONNECTOR_PROXY_ENTRY], {
      env: { ...process.env, OMB_CONNECTOR_UPSTREAM_URL: upstream, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = readline.createInterface({ input: child.stdout });
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      lines.once("line", (line) => { try { resolve(JSON.parse(line) as Record<string, unknown>); } catch (err) { reject(err); } });
      child!.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} })}\n`);
    });
    lines.close();
    await stopProxy();
    return reply;
  };

  it("lowercases duplicate mixed-case keys, drops non-string values, and falls back on malformed JSON", async () => {
    let seenHeaders: IncomingHttpHeaders = {};
    const reply1 = await callProxy(
      { OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ Accept: "text/plain", accept: "application/json", "X-Bad": 123, "X-Null": null, Authorization: "Bearer tok" }) },
      (req, res) => {
        seenHeaders = req.headers;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] } }));
      },
      1,
    );
    expect((reply1.result as { tools: Array<{ name: string }> }).tools).toEqual([{ name: "COMPOSIO_SEARCH_TOOLS" }]);
    expect(seenHeaders.accept).toBe("application/json");
    expect(seenHeaders.authorization).toBe("Bearer tok");
    expect(Object.hasOwn(seenHeaders, "x-bad")).toBe(false);
    expect(Object.hasOwn(seenHeaders, "x-null")).toBe(false);
    expect(JSON.stringify(reply1)).not.toContain("Bearer tok");

    let fallbackHeaders: IncomingHttpHeaders = {};
    const reply2 = await callProxy(
      { OMB_CONNECTOR_UPSTREAM_HEADERS: "{malformed-json" },
      (req, res) => {
        fallbackHeaders = req.headers;
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "COMPOSIO_SEARCH_TOOLS" }] } }));
      },
      2,
    );
    expect((reply2.result as { tools: Array<{ name: string }> }).tools).toEqual([{ name: "COMPOSIO_SEARCH_TOOLS" }]);
    expect(fallbackHeaders.accept).toBe("application/json, text/event-stream");
  });
});

describe("Codex connection-input-refused reset and thread/resume relaunch boundaries", () => {
  const fx = useCodexTurns();
  const refusalError = JSON.stringify({
    code: -32603,
    message: 'unexpected status 401 Unauthorized: {"error":{"message":"input item does not belong to this connection"}}',
  });

  it("clears stale invalidatedSessionId once rebuilt session.started fires even if the replacement session fails later", async () => {
    vi.stubEnv("FAKE_CODEX_RESUME_ERROR", refusalError);
    const faultFile = join(fx.scratch, "post-rebuild-fault.json");
    vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
    await fx.create();
    const off = fx.instance.adapter.onEvent((event) => {
      if (event.type === "session.started" && event.rebuilt) {
        writeFileSync(faultFile, JSON.stringify({ method: "turn/start", turnError: { message: "This task was blocked by our safety systems." } }));
      }
    });
    try {
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-rebuild-clear", text: "continue", resumeCursor: "stale-old-session", recoveryText: "Prior chat\nUser: continue" });
      const completed = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      expect(completed).toMatchObject({ ok: false, stopReason: "provider_safety" });
      expect(completed).not.toHaveProperty("invalidatedSessionId");
      expect(fx.recorder.events.filter((e) => e.type === "session.started" && e.turnId === turnId && e.rebuilt)).toHaveLength(1);
    } finally {
      off();
    }
  });

  it("still emits invalidatedSessionId when thread/resume fails with connection-input-refused and rebuild is interrupted during relaunch", async () => {
    vi.stubEnv("FAKE_CODEX_RESUME_ERROR", refusalError);
    const faultFile = join(fx.scratch, "relaunch-fault.json");
    writeFileSync(faultFile, JSON.stringify({ method: "thread/start", exitCode: 1, stderr: "Error: connection reset by peer" }));
    vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
    await fx.create();

    const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-resume-relaunch-stop", text: "continue", resumeCursor: "stale-resume-conn", recoveryText: "Prior chat\nUser: continue" });
    await fx.recorder.until((event) => event.type === "turn.retrying" && event.turnId === turnId);
    await fx.instance.adapter.interruptTurn("t-resume-relaunch-stop");
    const completed = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    expect(completed).toMatchObject({ ok: false, stopReason: "interrupted", invalidatedSessionId: "stale-resume-conn" });
    expect(fx.recorder.events.some((e) => e.type === "session.started" && e.turnId === turnId && e.rebuilt)).toBe(false);
  });
});

describe("session-idle re-arm and stale handle boundaries", () => {
  afterEach(() => {
    for (const key of warmEngineKeys()) stopIdleClose(key, null);
    vi.useRealTimers();
  });

  it.each([
    { label: "held()", held: true, idle: true },
    { label: "!idle()", held: false, idle: false },
  ])("re-arms cleanly after timer fires while $label and ignores stopIdleClose with stale handle", ({ held, idle }) => {
    vi.useFakeTimers();
    const key = `t106-idle-${held ? "held" : "busy"}`;
    let firstClosed = 0;
    const first: WarmEngine = { threadId: key, idle: () => idle, held: () => held, close: () => { firstClosed += 1; } };
    const staleHandle = armIdleClose(key, 1_000, first);
    expect(warmEngineKeys()).toContain(key);

    vi.advanceTimersByTime(1_000);
    expect(firstClosed).toBe(0);
    expect(warmEngineKeys()).not.toContain(key);
    expect(armedIdleCount()).toBe(0);

    let secondClosed = 0;
    const second: WarmEngine = { threadId: key, idle: () => true, close: () => { secondClosed += 1; } };
    const freshHandle = armIdleClose(key, 2_000, second);
    expect(warmEngineKeys()).toContain(key);
    expect(armedIdleCount()).toBe(1);

    stopIdleClose(key, staleHandle);
    expect(warmEngineKeys()).toContain(key);
    expect(armedIdleCount()).toBe(1);

    vi.advanceTimersByTime(2_000);
    expect(secondClosed).toBe(1);
    expect(warmEngineKeys()).not.toContain(key);
    expect(armedIdleCount()).toBe(0);
    stopIdleClose(key, freshHandle);
  });
});
