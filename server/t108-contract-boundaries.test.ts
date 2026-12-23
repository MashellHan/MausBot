import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { STATIC_CLAUDE_MODELS } from "./drivers/claude-model-extras.ts";
import { openAppClient } from "./mcp-app-connections.ts";
import { McpHttpError, RemoteMcpClient, plainHttpProxyFetch } from "./mcp-http.ts";
import { BUNDLED_MODEL_MANIFEST } from "./model-manifest/bundled.ts";
import { MANIFEST_DISABLE_ENV, ModelManifestStore, currentEngineCatalog, currentPrices, minCliVersionFor, withCliVersionGate } from "./model-manifest/manifest.ts";
import { buildUpstreamHeaders, copyUpstreamResponseHeaders } from "./peer-proxy.ts";
import { sanitizeResponseHeaders, scrubHeadersObject } from "./pwa-bridge-wire.ts";

const scratchDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

describe("T108 RFC 9110 proxy header boundaries", () => {
  it("strips multi-value mixed-case Connection tokens, proxy-connection, and set-cookie while merging case-variant headers", () => {
    expect(scrubHeadersObject({
      Connection: ["X-Hop-One, X-Hop-Two", "Keep-Alive"], connection: "X-Hop-Three",
      "X-Hop-One": "1", "x-hop-two": "2", "X-Hop-Three": "3", "Proxy-Connection": "keep-alive",
      "X-Safe": ["a", "b"], "x-safe": "c", "X-Merge": "one", "x-merge": ["two", "three"],
    }, "203.0.113.10")).toEqual({
      ok: true, declaredContentLength: undefined,
      headers: { "x-safe": ["a", "b", "c"], "x-merge": ["one", "two", "three"], host: "pwa-bridge.invalid", "x-forwarded-for": "203.0.113.10" },
    });

    expect(sanitizeResponseHeaders({
      Connection: ["X-Resp-Hop, TE", "close"], connection: "X-Resp-Hop-2",
      "X-Resp-Hop": "leak-1", "x-resp-hop-2": "leak-2", "Proxy-Connection": "close",
      "Set-Cookie": ["a=1", "b=2"], "set-cookie": ["c=3"], "X-Vary": ["Accept", "Origin"], "x-vary": "Cookie",
    })).toEqual({ "x-vary": ["Accept", "Origin", "Cookie"] });
  });

  it("strips array/mixed-case Connection, x-openmausbot-*, x-omb-*, and access-control-* in peer-proxy while preserving peer headers", () => {
    expect(buildUpstreamHeaders({
      Connection: ["X-Peer-A, X-Peer-B"], connection: "X-Peer-C",
      "X-Peer-A": "1", "x-peer-b": "2", "X-Peer-C": "3",
      "X-OpenMausBot-Secret": "forged", "x-openmausbot-role": "admin", "X-OMB-Bypass": "1", "x-omb-from-device": "spoof",
      Accept: ["application/json", "text/plain"],
    }, { id: "peer-1", name: "Peer 1", origin: "https://peer-1.example", online: true, cookie: "omb_sess=peer", headers: { "x-peer-auth": "tok-123", "x-custom": "peer-val" } }, "Laptop-1")).toEqual({
      accept: "application/json, text/plain", "x-peer-auth": "tok-123", "x-custom": "peer-val", cookie: "omb_sess=peer", origin: "https://peer-1.example", "x-omb-from-device": "Laptop-1",
    });

    const rawUpstreamResp = new Headers();
    rawUpstreamResp.append("Connection", "X-Resp-One, keep-alive");
    rawUpstreamResp.append("connection", "X-Resp-Two");
    rawUpstreamResp.set("X-Resp-One", "strip");
    rawUpstreamResp.set("x-resp-two", "strip");
    rawUpstreamResp.set("Access-Control-Allow-Origin", "*");
    rawUpstreamResp.set("access-control-expose-headers", "X-Secret");
    rawUpstreamResp.set("Set-Cookie", "sid=bad");
    rawUpstreamResp.set("X-Request-Id", "req-9");
    const copied: Record<string, unknown> = {};
    copyUpstreamResponseHeaders(rawUpstreamResp, { setHeader(name: string, value: unknown) { copied[name.toLowerCase()] = value; } } as unknown as ServerResponse);
    expect(copied).toEqual({ "x-request-id": "req-9" });
  });
});

describe("T108 MCP SSE, stdio, and plainHttpProxyFetch boundaries", () => {
  it("aborts a concurrent SSE waiter via raceAbort without poisoning its sibling or emitting notifications/cancelled", async () => {
    const enc = new TextEncoder();
    const posted: string[] = [];
    let getSignal: AbortSignal | null | undefined;
    let sseController!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock: typeof fetch = async (_input, init) => {
      if (init?.method === "GET") {
        getSignal = init.signal;
        return new Response(new ReadableStream<Uint8Array>({ start(c) { sseController = c; } }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const frame = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (frame.method) posted.push(frame.method);
      if (frame.id !== undefined) {
        queueMicrotask(() => sseController.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "ok" }] } })}\n\n`)));
      }
      return new Response(null, { status: 202 });
    };

    const client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: fetchMock });
    cleanups.push(() => client.close());
    const siblingAbort = new AbortController();
    const waiterAbort = new AbortController();
    const sibling = client.request("tools/list", {}, siblingAbort.signal);
    await Promise.resolve();
    const waiter = client.request("tools/call", { name: "slow" }, waiterAbort.signal);

    waiterAbort.abort();
    await expect(waiter).rejects.toMatchObject({ kind: "network", message: "aborted" });
    expect(getSignal?.aborted).toBe(false);
    expect(posted).toEqual([]);

    sseController.enqueue(enc.encode("event: endpoint\ndata: /messages\n\n"));
    await expect(sibling).resolves.toEqual({ tools: [{ name: "ok" }] });
    expect(posted).toEqual(["tools/list"]);
  });

  it("aborts stale SSE stream on re-initialize after sseFailure from oversized stream event", async () => {
    const enc = new TextEncoder();
    let opens = 0;
    let firstGetSignal: AbortSignal | undefined;
    let firstController!: ReadableStreamDefaultController<Uint8Array>;
    let secondController!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock: typeof fetch = async (input, init) => {
      if (init?.method === "GET") {
        opens += 1;
        if (opens === 1) firstGetSignal = init.signal ?? undefined;
        return new Response(new ReadableStream<Uint8Array>({
          start(c) {
            if (opens === 1) { firstController = c; c.enqueue(enc.encode("event: endpoint\ndata: /messages?s=1\n\n")); }
            else { secondController = c; c.enqueue(enc.encode("event: endpoint\ndata: /messages?s=2\n\n")); }
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const frame = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (frame.id !== undefined) {
        const target = String(input).includes("s=1") ? firstController : secondController;
        const result = frame.method === "initialize" ? { protocolVersion: "2025-11-25" } : { tools: [] };
        queueMicrotask(() => target.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n\n`)));
      }
      return new Response(null, { status: 202 });
    };

    const client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: fetchMock, maxBytes: 128 });
    cleanups.push(() => client.close());
    await client.initialize("test", AbortSignal.timeout(2_000));
    firstController.enqueue(enc.encode(`event: message\ndata: ${"x".repeat(200)}\n\n`));
    await new Promise((r) => setTimeout(r, 20));
    expect(firstGetSignal?.aborted).toBe(false);

    await expect(client.request("tools/list", {}, AbortSignal.timeout(2_000))).rejects.toMatchObject({ kind: "protocol", message: "event stream too large" });
    await client.initialize("test", AbortSignal.timeout(2_000));
    expect(firstGetSignal?.aborted).toBe(true);
    await expect(client.request("tools/list", {}, AbortSignal.timeout(2_000))).resolves.toEqual({ tools: [] });
  });

  it("emits notifications/cancelled on post-initialize abort (never initialize) and settles stdio EPIPE as McpHttpError", async () => {
    const dir = makeTempDir("omb-t108-stdio-");
    const [initLog, callLog, epipeLog] = [join(dir, "init.log"), join(dir, "call.log"), join(dir, "epipe.log")];
    const script = join(dir, "stdio-server.mjs");
    writeFileSync(script, `import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = process.env.OMB_TEST_LOG;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(log, line + "\\n");
  const f = JSON.parse(line);
  if (f.method === "initialize" && process.env.STALL_INIT !== "1") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: f.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stdio", version: "1" } } }) + "\\n");
  if (f.method === "notifications/initialized" && process.env.EXIT_AFTER_INIT === "1") { process.stdin.destroy(); process.exit(0); }
});`);
    const waitForLine = async (file: string, needle: string) => {
      for (let deadline = Date.now() + 5_000; Date.now() < deadline;) {
        try { if (readFileSync(file, "utf8").includes(needle)) return; } catch {}
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`timed out waiting for ${needle}`);
    };

    const initAbort = new AbortController();
    const initPromise = openAppClient({ command: process.execPath, args: [script], env: { OMB_TEST_LOG: initLog, STALL_INIT: "1" } }, { onNotification: () => {} }, false, initAbort.signal);
    await waitForLine(initLog, '"initialize"');
    initAbort.abort();
    await expect(initPromise).rejects.toThrow("aborted");
    await new Promise((r) => setTimeout(r, 40));
    expect(readFileSync(initLog, "utf8")).not.toContain("notifications/cancelled");

    const client = await openAppClient({ command: process.execPath, args: [script], env: { OMB_TEST_LOG: callLog } }, { onNotification: () => {} }, false, AbortSignal.timeout(5_000));
    cleanups.push(() => client.close());
    const callAbort = new AbortController();
    const pendingCall = client.request("tools/call", { name: "hang", arguments: {} }, callAbort.signal);
    await waitForLine(callLog, '"tools/call"');
    callAbort.abort();
    await expect(pendingCall).rejects.toMatchObject({ kind: "network", message: "aborted" });
    await waitForLine(callLog, '"notifications/cancelled"');
    expect(readFileSync(callLog, "utf8")).toContain('"requestId":2');

    const epipeClient = await openAppClient({ command: process.execPath, args: [script], env: { OMB_TEST_LOG: epipeLog, EXIT_AFTER_INIT: "1" } }, { onNotification: () => {} }, false, AbortSignal.timeout(5_000));
    cleanups.push(() => epipeClient.close());
    await expect(epipeClient.request("tools/list", {}, AbortSignal.timeout(5_000))).rejects.toBeInstanceOf(McpHttpError);
  });

  it("strips multi-value mixed-case Connection hop-by-hop headers in plainHttpProxyFetch", async () => {
    let seenReq: Record<string, string | string[] | undefined> = {};
    const proxy = createServer((req, res) => {
      seenReq = req.headers;
      res.setHeader("Connection", ["X-Hop-Resp-A, Proxy-Connection", "X-Hop-Resp-B"]);
      res.setHeader("X-Hop-Resp-A", "drop-a"); res.setHeader("x-hop-resp-b", "drop-b"); res.setHeader("X-Keep", "safe");
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy.close(() => resolve())); });

    const proxied = plainHttpProxyFetch({ HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` })!;
    const headers = new Headers({ "X-Req-Hop-A": "drop", "x-req-hop-b": "drop", "Proxy-Connection": "keep-alive", "X-Pass": "yes" });
    headers.append("Connection", "X-Req-Hop-A");
    headers.append("connection", "X-Req-Hop-B");

    const res = await proxied("http://mcp.example.test/mcp", { headers });
    expect([seenReq["x-req-hop-a"], seenReq["x-req-hop-b"], seenReq["proxy-connection"], seenReq["x-pass"]]).toEqual([undefined, undefined, undefined, "yes"]);
    expect([res.headers.get("connection"), res.headers.get("x-hop-resp-a"), res.headers.get("x-hop-resp-b"), res.headers.get("x-keep")]).toEqual([null, null, null, "safe"]);
  });
});

describe("T108 Claude 5.6 manifest, CLI version gate, and pricing", () => {
  it("keeps claude-sonnet-5 default, enforces 1M window, 2.1.354 CLI floor, older flags, and exact prices", () => {
    const store = new ModelManifestStore({ dataDir: makeTempDir("omb-t108-manifest-"), env: { [MANIFEST_DISABLE_ENV]: "1" } });
    const catalog = currentEngineCatalog("claude", store);
    expect(catalog.default).toBe("claude-sonnet-5");
    expect(STATIC_CLAUDE_MODELS.default).toBe("claude-sonnet-5");

    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"] as const) {
      const opt = catalog.options.find((entry) => entry.id === id);
      expect(opt?.contextWindow).toBe(1_000_000);
      expect(opt?.older).toBeUndefined();
      expect(minCliVersionFor("claude", id, BUNDLED_MODEL_MANIFEST)).toBe("2.1.354");
    }
    for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"] as const) {
      expect(catalog.options.find((entry) => entry.id === id)?.older).toBe(true);
    }

    const gated = withCliVersionGate(catalog, "claude", [2, 1, 353], store);
    expect(gated.default).toBe("claude-sonnet-5");
    expect(gated.options.find((entry) => entry.id === "claude-opus-5-6")?.needsCliUpdate).toBe("2.1.354");
    expect(gated.options.find((entry) => entry.id === "claude-sonnet-5-6")?.needsCliUpdate).toBe("2.1.354");

    const ungated = withCliVersionGate(gated, "claude", [2, 1, 354], store);
    expect(ungated.options.find((entry) => entry.id === "claude-opus-5-6")?.needsCliUpdate).toBeUndefined();
    expect(ungated.options.find((entry) => entry.id === "claude-sonnet-5-6")?.needsCliUpdate).toBeUndefined();

    const { prices } = currentPrices();
    expect(prices["claude-opus-5-6"]).toMatchObject({ inputPerMillion: 4, cachedInputPerMillion: 0.2, outputPerMillion: 20 });
    expect(prices["claude-sonnet-5-6"]).toMatchObject({ inputPerMillion: 2, cachedInputPerMillion: 0.1, outputPerMillion: 10 });
  });
});
