import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { AppDocs } from "./app-docs.ts";
import { matchesIfNoneMatch } from "./http-etag.ts";
import { KnowledgeBaseVaultStore, scanKnowledgeBaseVault } from "./mini-apps/knowledge-base-vault.ts";
import { ensureMiniApps, MINI_APPS_OWNER, type MiniAppActor } from "./mini-apps/registry.ts";
import { createPageFiles } from "./page-files.ts";
import type { PageVideo } from "./pages/bundle.ts";
import { PublishedPageFiles } from "./pages/owner-files.ts";
import { createOwnerPageLinks } from "./pages/owner-links.ts";
import { PWA_BRIDGE_SUBPROTOCOL, startPwaBridge } from "./pwa-bridge.ts";
import { MAX_STATIC_FILE_BYTES, serveStatic } from "./static-files.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const tempDirs: string[] = [];
const relays: MiniRelay[] = [];
const bridges: Array<NonNullable<ReturnType<typeof startPwaBridge>>> = [];
const makeTempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(d); return d; };

class MiniRelay {
  readonly wss: WebSocketServer;
  readonly url: string;
  ws: WebSocket | null = null;
  tcpSocket: Socket | null = null;
  hellos = 0;
  private readonly onConnect: Array<() => void> = [];
  private readonly helloTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly streams = new Map<string, {
    resolveHead: (h: { status: number; headers: Record<string, string | string[]> }) => void;
    chunks: Buffer[];
    onEnd?: () => void;
  }>();

  private constructor(wss: WebSocketServer, port: number) {
    this.wss = wss;
    this.url = `http://127.0.0.1:${port}`;
    wss.on("connection", (socket, req) => {
      this.ws = socket;
      this.tcpSocket = req.socket;
      socket.on("message", (data) => {
        const f = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (f.type === "hello") {
          this.hellos += 1;
          for (const cb of this.onConnect.splice(0)) cb();
        } else if (f.type === "res.head") {
          this.streams.get(String(f.streamId))?.resolveHead({ status: Number(f.status), headers: (f.headers ?? {}) as Record<string, string | string[]> });
        } else if (f.type === "res.body") {
          const st = this.streams.get(String(f.streamId));
          if (!st) return;
          const chunk = f.chunkB64 ? Buffer.from(String(f.chunkB64), "base64") : Buffer.alloc(0);
          if (chunk.length > 0) st.chunks.push(chunk);
          if (f.eof === true) { st.onEnd?.(); this.streams.delete(String(f.streamId)); }
        }
      });
      socket.on("close", () => { if (this.ws === socket) { this.ws = null; this.tcpSocket = null; } });
    });
  }

  static async start(): Promise<MiniRelay> {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (p) => (p.has(PWA_BRIDGE_SUBPROTOCOL) ? PWA_BRIDGE_SUBPROTOCOL : false) });
    await new Promise<void>((r) => wss.once("listening", r));
    return new MiniRelay(wss, (wss.address() as AddressInfo).port);
  }

  async waitForHello(targetCount = 1, timeoutMs = 8_000): Promise<void> {
    if (this.hellos >= targetCount && this.ws?.readyState === 1) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.helloTimers.delete(timer); reject(new Error("timed out waiting for hello")); }, timeoutMs);
      timer.unref?.();
      this.helloTimers.add(timer);
      const check = () => {
        if (this.hellos >= targetCount && this.ws?.readyState === 1) { clearTimeout(timer); this.helloTimers.delete(timer); resolve(); }
        else this.onConnect.push(check);
      };
      this.onConnect.push(check);
    });
  }

  openStream(path: string) {
    if (!this.ws || this.ws.readyState !== 1) throw new Error("bridge socket not open");
    const streamId = randomUUID();
    let resolveHead!: (h: { status: number; headers: Record<string, string | string[]> }) => void;
    const head = new Promise<{ status: number; headers: Record<string, string | string[]> }>((r) => { resolveHead = r; });
    const entry = { resolveHead, chunks: [] as Buffer[], onEnd: undefined as (() => void) | undefined };
    this.streams.set(streamId, entry);
    const body = new Promise<Buffer>((r) => { entry.onEnd = () => r(Buffer.concat(entry.chunks)); });
    this.ws.send(JSON.stringify({ type: "req.open", streamId, method: "GET", path, headers: {}, remoteAddr: "203.0.113.10" }));
    this.ws.send(JSON.stringify({ type: "req.body", streamId, chunkB64: "", eof: true }));
    return { head, body, cancel: () => { this.ws?.send(JSON.stringify({ type: "req.cancel", streamId })); this.streams.delete(streamId); } };
  }
  async close(): Promise<void> { for (const t of this.helloTimers) clearTimeout(t); this.helloTimers.clear(); this.ws?.terminate(); await new Promise<void>((r) => this.wss.close(() => r())); }
}

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.stop();
  await Promise.all(relays.splice(0).map((r) => r.close()));
  await Promise.all(tempDirs.splice(0).map(removeTempDir));
});

describe("compat audit edge coverage", () => {
  it("handles RFC 9110 If-None-Match edge syntax", () => {
    expect([
      matchesIfNoneMatch(' "a" , * ', '"z"'), matchesIfNoneMatch('  W/"x"  ,  ', 'W/"x"'),
      matchesIfNoneMatch('"a", , "b"', '"b"'), matchesIfNoneMatch('"unclosed', '"unclosed'),
      matchesIfNoneMatch("", '"x"'), matchesIfNoneMatch([], '"x"'), matchesIfNoneMatch('W/"x"', 'W/"x"'),
    ]).toEqual([true, true, true, false, false, false, true]);
  });

  it.skipIf(process.platform === "win32")("enforces serveStatic exact size bound, symlink rejection, and directory fallback", () => {
    const dir = makeTempDir("omb-static-edge-"), outside = makeTempDir("omb-static-edge-out-");
    writeFileSync(join(dir, "index.html"), "shell");
    writeFileSync(join(outside, "leak.txt"), "secret");
    mkdirSync(join(dir, "assets"), { recursive: true });
    const exact = join(dir, "exact.bin");
    writeFileSync(exact, ""); truncateSync(exact, MAX_STATIC_FILE_BYTES);
    symlinkSync(relative(dir, outside), join(dir, "rel-dir"));
    symlinkSync(join(outside, "missing.txt"), join(dir, "dangling.txt"));
    expect(existsSync(join(dir, "rel-dir", "leak.txt"))).toBe(true);

    const hit = (path: string, root = dir) => {
      const out = { status: 0, bodyLen: 0 };
      const res = { writeHead: (s: number) => { out.status = s; }, end: (b?: Buffer) => { out.bodyLen = b?.byteLength ?? 0; } };
      return { served: serveStatic(res as never, path, root), ...out };
    };
    expect(hit("/exact.bin")).toEqual({ served: true, status: 200, bodyLen: MAX_STATIC_FILE_BYTES });
    expect([hit("/rel-dir/leak.txt").served, hit("/dangling.txt").served]).toEqual([false, false]);
    expect(hit("/assets")).toEqual({ served: true, status: 200, bodyLen: 5 });

    const bigShell = makeTempDir("omb-static-big-shell-");
    writeFileSync(join(bigShell, "index.html"), ""); truncateSync(join(bigShell, "index.html"), MAX_STATIC_FILE_BYTES + 1);
    expect(hit("/", bigShell).served).toBe(false);
  });

  it.skipIf(process.platform === "win32")("covers page-files video ETag/304, owner-files symlink variants, and owner-links HEAD 304", async () => {
    const root = makeTempDir("omb-page-edge-"), outside = makeTempDir("omb-page-edge-out-");
    writeFileSync(join(outside, "secret.txt"), "secret");
    writeFileSync(join(root, "clip.mp4"), Buffer.alloc(1024, "v"));
    const info = statSync(join(root, "clip.mp4"), { bigint: true });
    const video: PageVideo = { file: join(root, "clip.mp4"), bytes: Number(info.size), dev: String(info.dev), ino: String(info.ino), mtimeNs: String(info.mtimeNs) };
    const docs = new AppDocs(join(root, "app-docs"));
    const stored = docs.put({ source: "html", html: "<video src=\"clip.mp4\">", data: { folder: root, videos: { "clip.mp4": video } } });
    if (!stored.ok) throw new Error("store failed");
    const pf = createPageFiles({ docs });
    const folder = pf.folder({ threadId: "t1", messageId: "m1", doc: stored.doc });
    const hitVideo = async (headers: Record<string, string>) => {
      const out = { status: 0, headers: {} as Record<string, string> };
      const res = Object.assign(new Writable({ write(_c: Buffer, _e, cb) { cb(); } }), {
        writeHead(status: number, h: Record<string, string>) { out.status = status; out.headers = h; return res; },
      });
      pf.serve({ headers } as never, res as never, `${folder}clip.mp4`, "GET");
      await finished(res);
      return out;
    };
    const first = await hitVideo({});
    expect(first.headers.etag).toMatch(/^W\/"/);
    expect((await hitVideo({ "if-none-match": first.headers.etag! })).status).toBe(304);
    expect((await hitVideo({ "if-none-match": first.headers.etag!, range: "bytes=0-3" })).status).toBe(206);

    const ownerDir = join(root, "owner-pages");
    const ownerFiles = new PublishedPageFiles(ownerDir);
    ownerFiles.save("page-a", [{ path: "index.html", data: Buffer.from("<h1>ok</h1>") }]);
    symlinkSync(outside, join(ownerDir, "page-sym"));
    symlinkSync(relative(join(ownerDir, "page-a"), join(outside, "secret.txt")), join(ownerDir, "page-a", "rel.txt"));
    symlinkSync(join(outside, "missing.txt"), join(ownerDir, "page-a", "dangling.txt"));
    mkdirSync(join(ownerDir, "page-a", "dirleaf"), { recursive: true });
    expect([ownerFiles.has("page-sym"), ownerFiles.read("page-a", "rel.txt"), ownerFiles.read("page-a", "dangling.txt"), ownerFiles.read("page-a", "dirleaf")]).toEqual([false, null, null, null]);

    const memLinks = createOwnerPageLinks({ files: { read: (_id, f) => (f === "data.txt" ? Buffer.from("hello") : null) }, ownerPage: () => true });
    const memUrl = `${memLinks.folder("page-a", { key: "k1", allowed: () => true })}data.txt`;
    const hitLink = (method: string, headers: Record<string, string> = {}) => {
      const out: { status?: number; headers?: Record<string, string>; body?: Buffer } = {};
      const res = { writeHead: (s: number, h: Record<string, string>) => { out.status = s; out.headers = h; }, end: (b?: Buffer) => { out.body = b; } };
      memLinks.serve({ url: memUrl, headers } as never, res as never, memUrl, method);
      return out;
    };
    const head200 = hitLink("HEAD"); expect(head200.status).toBe(200);
    expect(hitLink("HEAD", { "if-none-match": head200.headers!.etag! })).toMatchObject({ status: 304, body: undefined });
  });

  it.skipIf(process.platform === "win32")("blocks knowledge-base-vault symlink/directory writes and continues scan past oversized/dangling files", () => {
    const vaultDir = makeTempDir("omb-kb-edge-"), outside = makeTempDir("omb-kb-edge-out-");
    writeFileSync(join(outside, "ext.md"), "# Ext", "utf8");
    const db = new DatabaseSync(":memory:");
    try {
      ensureMiniApps(db);
      const appId = "22222222-2222-4222-8222-222222222222";
      db.prepare("INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at) VALUES (?, ?, 'knowledge-base', 'KB', '', 'active', 1, 1, '[]', 1, 1)").run(appId, MINI_APPS_OWNER);
      const store = new KnowledgeBaseVaultStore(vaultDir, { database: () => db });
      const actor: MiniAppActor = { writeAllowed: true, assertActive: () => {}, canBind: () => true };

      symlinkSync(outside, join(vaultDir, "symdir"));
      symlinkSync(relative(vaultDir, join(outside, "ext.md")), join(vaultDir, "rel.md"));
      mkdirSync(join(vaultDir, "folder.md"), { recursive: true });
      expect(() => store.writeDoc(actor, appId, { filePath: "symdir/a.md", content: "x" })).toThrow(/escape/i);
      expect(() => store.deleteDoc(actor, appId, "rel.md")).toThrow(/escape/i);
      expect(() => store.writeDoc(actor, appId, { filePath: "folder.md", content: "x" })).toThrow(/invalid/i);
      symlinkSync(join(outside, "missing.md"), join(vaultDir, "dangling.md"));
      writeFileSync(join(vaultDir, "a-big.md"), `# Big\n\n${"z".repeat(120)}`, "utf8");
      writeFileSync(join(vaultDir, "b-small.md"), "# Small\n\nok", "utf8");
      expect(scanKnowledgeBaseVault(vaultDir, { maxTotalBytes: 60 }).docs.map((d) => d.file_path)).toEqual(["b-small.md"]);
    } finally { db.close(); }
  });

  it("resumes remaining concurrent streams after cancel and resets paused streams on disconnect", async () => {
    const dir = makeTempDir("omb-bridge-edge-"), relay = await MiniRelay.start();
    relays.push(relay);
    let pausedCount = 0;
    const payloads = new Map([["1", randomBytes(3 * 1024 * 1024)], ["2", randomBytes(3 * 1024 * 1024)], ["3", randomBytes(3 * 1024 * 1024)]]);
    const floodChunk = randomBytes(256 * 1024);
    const bridge = startPwaBridge({
      dataDir: dir, maxWsBufferedBytes: 16 * 1024, reconnectDelaysMs: [40], jitterFactor: () => 0.5,
      handle: (req, res) => {
        const id = new URL(req.url ?? "/", "http://bridge.invalid").searchParams.get("id") ?? "ok";
        if (id === "flood") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          for (let i = 0; i < 64 && !res.destroyed; i++) if (!res.write(floodChunk)) { pausedCount += 1; return; }
          if (!res.destroyed) res.end();
          return;
        }
        const buf = payloads.get(id);
        if (!buf) { res.writeHead(200, { "content-type": "text/plain" }); res.end("pong"); return; }
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(buf.length) });
        let off = 0;
        const pump = () => {
          while (off < buf.length && !res.destroyed) {
            const end = Math.min(off + 256 * 1024, buf.length), ok = res.write(buf.subarray(off, end));
            off = end; if (!ok) { pausedCount += 1; res.once("drain", pump); return; }
          }
          if (!res.destroyed) res.end();
        };
        pump();
      },
    })!;
    bridges.push(bridge);
    bridge.applyConfig({ enabled: true, relayUrl: relay.url, hostId: "h1", bridgeSecret: "omb_bridge_edge_secret_12345678", pwaOrigin: "https://mausbot.mxhan.com", defaultBotId: null });
    await relay.waitForHello(1);

    relay.tcpSocket!.pause();
    const s1 = relay.openStream("/api/bots?id=1"), s2 = relay.openStream("/api/bots?id=2"), s3 = relay.openStream("/api/bots?id=3");
    await expect.poll(() => pausedCount >= 2 && bridge.status().activeStreams >= 2, { timeout: 5_000, interval: 10 }).toBe(true);
    s2.cancel();
    relay.tcpSocket!.resume();

    const [b1, b3] = await Promise.all([s1.body, s3.body]);
    expect([b1.equals(payloads.get("1")!), b3.equals(payloads.get("3")!)]).toEqual([true, true]);
    await expect.poll(() => bridge.status().activeStreams, { timeout: 5_000, interval: 10 }).toBe(0);

    const beforeDisconnect = pausedCount;
    relay.tcpSocket!.pause(); relay.openStream("/api/bots?id=flood"); relay.openStream("/api/bots?id=flood");
    await expect.poll(() => pausedCount > beforeDisconnect && bridge.status().activeStreams > 0, { timeout: 5_000, interval: 10 }).toBe(true);
    relay.ws!.terminate(); await relay.waitForHello(2);
    expect(bridge.status().activeStreams).toBe(0);
    expect((await relay.openStream("/api/bots?id=ok").body).toString("utf8")).toBe("pong");
    expect(bridge.status().activeStreams).toBe(0);
  }, 20_000);
});
