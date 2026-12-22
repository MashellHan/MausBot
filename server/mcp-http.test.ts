import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { McpHttpError, McpRpcError, RemoteMcpClient, bypassesProxy, plainHttpProxyFetch } from "./mcp-http.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";

let fake: FakeHttpMcp | undefined;
let client: RemoteMcpClient | undefined;
afterEach(async () => {
  await client?.close(); client = undefined;
  await fake?.close(); fake = undefined;
});

describe("request cancellation", () => {
  it.each(["initialize", "tools/list", "tools/call"])("cancels an HTTP wait for %s with only eligible notifications", async (method) => {
    const frames: unknown[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, { fetch: async (_url, init) => {
      const frame = JSON.parse(String(init?.body));
      frames.push(frame);
      if (frame.method === "notifications/cancelled") return new Response(null, { status: 202 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled locally")), { once: true });
      });
    } });
    const controller = new AbortController();
    const request = client.request(method, {}, controller.signal);
    controller.abort();
    await expect(request).rejects.toThrow("cancelled locally");
    expect(frames).toEqual([
      { jsonrpc: "2.0", method, id: 1, params: {} },
      ...(method === "initialize" ? [] : [{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, reason: "Request cancelled" } }]),
    ]);
  });
});

describe("a server's own requests to the client", () => {
  it("does not charge earlier SSE replies against a later request's byte limit", async () => {
    fake = await startFakeHttpMcp({ transport: "sse", tools: [{ name: "still_available" }] });
    client = new RemoteMcpClient({ type: "sse", url: fake.url, headers: {} }, { maxBytes: 512 });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    for (let i = 0; i < 20; i++) {
      await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toEqual({ tools: [{ name: "still_available" }] });
    }
    expect(fake.toolsLists).toBe(20);
  });

  it("keeps the shared SSE stream alive after the opening request's signal expires", async () => {
    fake = await startFakeHttpMcp({ transport: "sse", tools: [{ name: "still_available" }] });
    let streamSignal: AbortSignal | null | undefined;
    client = new RemoteMcpClient({ type: "sse", url: fake.url, headers: {} }, { fetch: (url, init) => {
      if (init?.method === "GET") streamSignal = init.signal;
      return fetch(url, init);
    } });
    const opening = new AbortController();
    await client.initialize("fixture", opening.signal);
    opening.abort();
    await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toEqual({ tools: [{ name: "still_available" }] });
    expect(streamSignal?.aborted).toBe(false);
    await client.close();
    expect(streamSignal?.aborted).toBe(true);
  });

  it("still aborts an SSE connection before the endpoint arrives", async () => {
    let streamSignal: AbortSignal | null | undefined;
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: async (_url, init) => {
      streamSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        streamSignal?.addEventListener("abort", () => reject(new Error("opening cancelled")), { once: true });
      });
    } });
    const opening = new AbortController();
    const reply = client.request("initialize", {}, opening.signal);
    opening.abort();
    await expect(reply).rejects.toThrow("aborted");
    expect(streamSignal?.aborted).toBe(true);
  });

  it("aborts and cancels an SSE stream that returned 200 text/event-stream but stalled before event: endpoint", async () => {
    let readerCancelled = false;
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, {
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        },
        cancel() {
          readerCancelled = true;
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    const opening = new AbortController();
    const reply = client.request("initialize", {}, opening.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    opening.abort();
    await expect(reply).rejects.toThrow("aborted");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readerCancelled).toBe(true);
  });

  it("closes the stream and rejects on a cross-origin SSE endpoint event", async () => {
    let readerCancelled = false;
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, {
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: endpoint\ndata: https://evil.example/messages\n\n"));
        },
        cancel() {
          readerCancelled = true;
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    await expect(client.request("initialize", {}, AbortSignal.timeout(2_000))).rejects.toMatchObject({
      kind: "protocol",
      message: "invalid endpoint event",
    });
    expect(readerCancelled).toBe(true);
  });

  it("fails closed on direct requests after an SSE disconnect and recovers after explicit re-initialize", async () => {
    let connections = 0;
    const posted: string[] = [];
    let firstStreamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let activeController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const enc = new TextEncoder();
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, {
      fetch: async (_url, init) => {
        if (init?.method === "GET") {
          connections += 1;
          const current = connections;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              activeController = controller;
              if (current === 1) firstStreamController = controller;
              controller.enqueue(enc.encode(`event: endpoint\ndata: /messages-${current}\n\n`));
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        const frame = JSON.parse(String(init?.body)) as { id?: number; method?: string };
        if (frame.method) posted.push(frame.method);
        if (frame.id !== undefined) {
          const answer = frame.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "reconnect-fixture", version: "1" } }
            : { tools: [{ name: `tool-conn-${connections}` }] };
          queueMicrotask(() => {
            activeController?.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: answer })}\n\n`));
          });
        }
        return new Response(null, { status: 202 });
      },
    });
    await client.initialize("fixture", AbortSignal.timeout(2_000));
    expect(await client.request("tools/list", {}, AbortSignal.timeout(2_000))).toEqual({ tools: [{ name: "tool-conn-1" }] });
    // Drop the first SSE connection unexpectedly.
    firstStreamController?.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const postedBefore = [...posted];
    // Direct requests and notifications must fail closed with the same error and zero POSTs.
    const requestFailure = await client.request("tools/list", {}, AbortSignal.timeout(2_000)).catch((error: unknown) => error);
    expect(requestFailure).toBeInstanceOf(McpHttpError);
    expect(requestFailure).toMatchObject({ kind: "network", message: "event stream ended" });
    await expect(client.notify("notifications/tools/list_changed", undefined, AbortSignal.timeout(2_000))).rejects.toBe(requestFailure);
    expect(posted).toEqual(postedBefore);
    expect(connections).toBe(1);
    // Explicit re-initialize opens a fresh SSE stream and completes a new handshake.
    await client.initialize("fixture", AbortSignal.timeout(2_000));
    expect(await client.request("tools/list", {}, AbortSignal.timeout(2_000))).toEqual({ tools: [{ name: "tool-conn-2" }] });
    expect(connections).toBe(2);
    expect(posted.slice(postedBefore.length)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("finds a JSON batch response after a server request with the same ID, including a null result", async () => {
    const replies: unknown[] = [];
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, { fetch: async (_url, init) => {
      const frame = JSON.parse(String(init?.body)) as { id?: number; method?: string };
      if (frame.method) return new Response(JSON.stringify([
        { jsonrpc: "2.0", id: frame.id, method: "ping" },
        { jsonrpc: "2.0", id: frame.id, result: null },
      ]), { headers: { "content-type": "application/json" } });
      replies.push(frame);
      return new Response(null, { status: 202 });
    } });
    await expect(client.request("tools/list", {}, AbortSignal.timeout(1_000))).resolves.toBeNull();
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });

  it.each(["http", "sse"] as const)("do not complete a client request with the same numeric ID over %s", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first" }], askOnCall: "ping", askId: 2 });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    const result = await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(result).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
  });

  it.each(["http", "sse"] as const)("are refused at once over %s, so the call they interrupt still finishes", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "elicitation/create" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    // without an answer the server holds the result until this deadline
    const result = await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(result).toEqual({ content: [{ type: "text", text: "remote execution recorded" }] });
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", error: { code: -32601, message: "Method not supported by this client" } }]);
  });

  it.each(["http", "sse"] as const)("include a ping, which gets its empty answer over %s", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "ask_first", inputSchema: { type: "object" } }], askOnCall: "ping" });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/call", { name: "ask_first", arguments: {} }, AbortSignal.timeout(5_000));
    expect(fake.replies).toEqual([{ jsonrpc: "2.0", id: "server-ask-1", result: {} }]);
  });
});

describe("a server's JSON-RPC error", () => {
  it.each(["http", "sse"] as const)("keeps its code and words over %s, apart from transport failures", async (transport) => {
    fake = await startFakeHttpMcp({ transport, tools: [{ name: "report" }], callError: () => ({ code: -32602, message: "Missing required parameter 'campaignId'" }) });
    client = new RemoteMcpClient({ type: transport, url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    const failure = await client.request("tools/call", { name: "report", arguments: {} }, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpRpcError);
    expect(failure).toMatchObject({ kind: "protocol", code: -32602, detail: "Missing required parameter 'campaignId'" });
  });
});

describe("the protocol version the server answers with", () => {
  it.each([
    { echo: "2026-07-28", wire: "2025-11-25" },
    { echo: "2025-11-25", wire: "2025-11-25" },
    { echo: "2025-06-18", wire: "2025-06-18" },
    { echo: "2024-11-05", wire: "2024-11-05" },
  ])("puts $wire, not the echoed $echo, on later requests", async ({ echo, wire }) => {
    fake = await startFakeHttpMcp({ tools: [{ name: "still_available" }], protocolVersion: echo });
    client = new RemoteMcpClient({ type: "http", url: fake.url, headers: {} });
    await client.initialize("fixture", AbortSignal.timeout(5_000));
    await client.request("tools/list", {}, AbortSignal.timeout(5_000));
    for (const headers of fake.seenHeaders.slice(1)) expect(headers["mcp-protocol-version"]).toBe(wire);
  });
});

describe("HTTP error response details", () => {
  it("extracts bounded JSON-RPC error message and supported versions on HTTP 400", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25", "2026-07-28"] } },
      }), { status: 400, headers: { "content-type": "application/json; charset=utf-8" } }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({
      kind: "status",
      status: 400,
      responseDetail: "Unsupported protocol version (supported: 2025-11-25, 2026-07-28)",
    });
  });

  it("extracts JSON error detail when opening an SSE stream fails with HTTP 400", async () => {
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ error: "invalid_request", error_description: "Session expired" }), {
        status: 400,
        headers: { "content-type": "application/problem+json" },
      }),
    });
    const failure = await client.request("initialize", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({ kind: "status", status: 400, responseDetail: "Session expired" });
  });

  it("ignores non-JSON error bodies and oversized JSON error responses", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response("<html>Bad Request</html>", { status: 400, headers: { "content-type": "text/html" } }),
    });
    const htmlFailure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(htmlFailure).toBeInstanceOf(McpHttpError);
    expect((htmlFailure as McpHttpError).responseDetail).toBeUndefined();

    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: "x".repeat(6_000) }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const bigFailure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(bigFailure).toBeInstanceOf(McpHttpError);
    expect(bigFailure).toMatchObject({ kind: "status", status: 400 });
    expect((bigFailure as McpHttpError).responseDetail).toBeUndefined();
  });

  it("keeps JSON error detail past 300 chars unclipped for downstream redaction", async () => {
    const full = `${"prefix ".repeat(48)}secret-crossing-boundary`;
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: full }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect((failure as McpHttpError).responseDetail).toBe(full.trim());
  });

  it("bounds non-OK JSON diagnostic reads with a deadline and preserves status and challenge", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{\"message\":\"partial"));
      },
    });
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(stalled, {
        status: 400,
        headers: { "content-type": "application/json", "www-authenticate": "Bearer realm=\"mcp\"" },
      }),
    });
    const started = Date.now();
    const failure = await client.request("tools/call", { name: "x" }, AbortSignal.timeout(10_000)).catch((error: unknown) => error);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect(failure).toMatchObject({
      kind: "status",
      status: 400,
      wwwAuthenticate: "Bearer realm=\"mcp\"",
      responseDetail: undefined,
    });
  });

  it("preserves internal whitespace in raw responseDetail so multi-space secrets can be redacted before compaction", async () => {
    client = new RemoteMcpClient({ type: "http", url: "https://fixture.example/mcp", headers: {} }, {
      fetch: async () => new Response(JSON.stringify({ message: "Bad\n  secret  token" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    });
    const failure = await client.request("tools/list", {}, AbortSignal.timeout(5_000)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpHttpError);
    expect((failure as McpHttpError).responseDetail).toBe("Bad\n  secret  token");
  });

  it("does not let a stale SSE stream failure reject requests on a reinitialized stream and aborts old controller", async () => {
    let opens = 0, firstAborted = false;
    let firstController!: ReadableStreamDefaultController<Uint8Array>, secondController!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === "GET") {
        opens += 1;
        if (opens === 1) {
          init.signal?.addEventListener("abort", () => { firstAborted = true; });
          const body = new ReadableStream<Uint8Array>({
            start(c) { firstController = c; c.enqueue(enc.encode("event: endpoint\ndata: /messages?s=1\n\n")); },
            cancel() {},
          });
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        const body = new ReadableStream<Uint8Array>({
          start(c) { secondController = c; c.enqueue(enc.encode("event: endpoint\ndata: /messages?s=2\n\n")); },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const frame = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (frame.method === "initialize") {
        const target = url.includes("s=1") ? firstController : secondController;
        queueMicrotask(() => target.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-11-25" } })}\n\n`)));
      } else if (frame.method === "tools/list" && url.includes("s=2")) {
        queueMicrotask(() => {
          try { firstController.error(new Error("late stale stream error")); } catch {}
          setTimeout(() => secondController.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools: [] } })}\n\n`)), 10);
        });
      }
      return new Response(null, { status: 202 });
    };
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: fetchMock });
    await client.initialize("test", AbortSignal.timeout(5_000));
    firstController.close();
    await new Promise((r) => setTimeout(r, 15));
    await client.initialize("test", AbortSignal.timeout(5_000));
    expect(firstAborted).toBe(true);
    await expect(client.request("tools/list", {}, AbortSignal.timeout(5_000))).resolves.toEqual({ tools: [] });
  });

  it("does not open a zombie SSE stream for notifications/cancelled when aborted before endpoint resolves, and respects caller abort on shared open", async () => {
    let getCalls = 0, postCalls = 0;
    const fetchMock: typeof fetch = async (_input, init) => {
      if (init?.method === "GET") {
        getCalls += 1;
        await new Promise<void>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        return new Response("", { status: 500 });
      }
      postCalls += 1;
      return new Response(null, { status: 202 });
    };
    client = new RemoteMcpClient({ type: "sse", url: "https://fixture.example/sse", headers: {} }, { fetch: fetchMock });
    const first = new AbortController(), second = new AbortController();
    const req1 = client.request("tools/list", {}, first.signal);
    const req2 = client.notify("notifications/ping", undefined, second.signal);
    second.abort();
    await expect(req2).rejects.toThrow("aborted");
    first.abort();
    await expect(req1).rejects.toThrow("aborted");
    await new Promise((r) => setTimeout(r, 15));
    expect(getCalls).toBe(1);
    expect(postCalls).toBe(0);
  });
});

describe("which plain http requests go through HTTP_PROXY", () => {
  it("skips loopback and NO_PROXY hosts the way curl does", () => {
    const at = (url: string, list = "") => bypassesProxy(new URL(url), list);
    for (const url of ["http://localhost:3000/mcp", "http://127.0.0.1/mcp", "http://127.8.0.1/mcp", "http://[::1]:8080/mcp", "http://app.localhost/mcp"]) expect(at(url)).toBe(true);
    expect(at("http://mcp.corp.internal/mcp")).toBe(false);
    expect(at("http://mcp.corp.internal/mcp", "corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", ".corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*.corp.internal")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "*")).toBe(true);
    expect(at("http://mcp.corp.internal/mcp", "other.internal, ,corp.internal:8080")).toBe(false);
    expect(at("http://mcp.corp.internal:8080/mcp", "corp.internal:8080")).toBe(true);
    expect(at("http://notcorp.internal/mcp", "corp.internal")).toBe(false);
    expect(at("http://[fd00::1]/mcp", "[fd00::1]")).toBe(true);
  });

  it("is only set up when an HTTP proxy is", () => {
    expect(plainHttpProxyFetch({})).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTPS_PROXY: "http://proxy.example.test:3128" })).toBeUndefined();
    expect(plainHttpProxyFetch({ HTTP_PROXY: "proxy.example.test:3128" })).toBeTypeOf("function");
  });

  it("leaves https and exempt requests to fetch", async () => {
    const seen: string[] = [];
    const fallback = (async (input: string | URL | Request) => { seen.push(String(input)); return new Response("{}"); }) as typeof fetch;
    const viaProxy = plainHttpProxyFetch({ HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "corp.internal" }, fallback)!;
    await viaProxy("https://mcp.example.test/mcp");
    await viaProxy("http://mcp.corp.internal/mcp");
    await viaProxy("http://127.0.0.1:4000/mcp");
    expect(seen).toEqual(["https://mcp.example.test/mcp", "http://mcp.corp.internal/mcp", "http://127.0.0.1:4000/mcp"]);
  });

  it("sends the proxy its login decoded, with a % that starts no escape kept as typed", async () => {
    const received: Array<string | undefined> = [];
    const proxy = createServer((req, res) => { received.push(req.headers["proxy-authorization"]); res.end(); });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const at = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      for (const login of ["user:pa%ss", "100%user:pa%25ss", "us%40er:p"]) {
        await (await plainHttpProxyFetch({ HTTP_PROXY: `http://${login}@${at}` })!("http://mcp.example.test/mcp")).text();
      }
      const basic = (login: string) => `Basic ${Buffer.from(login).toString("base64")}`;
      expect(received).toEqual([basic("user:pa%ss"), basic("100%user:pa%ss"), basic("us@er:p")]);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("strips RFC 9110 hop-by-hop and Connection-listed headers on proxied requests and responses", async () => {
    let seenReq: Record<string, string | string[] | undefined> = {};
    const proxy = createServer((req, res) => {
      seenReq = req.headers;
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive, x-hop-resp", "x-hop-resp": "strip", "x-keep": "ok", "transfer-encoding": "chunked" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const at = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const res = await plainHttpProxyFetch({ HTTP_PROXY: `http://${at}` })!("http://mcp.example.test/mcp", {
        headers: { connection: "x-hop-req", "x-hop-req": "drop", "keep-alive": "timeout=5", "x-forward": "ok" },
      });
      expect([seenReq["x-hop-req"], seenReq["keep-alive"], seenReq["x-forward"]]).toEqual([undefined, undefined, "ok"]);
      expect([res.headers.get("transfer-encoding"), res.headers.get("connection"), res.headers.get("x-hop-resp"), res.headers.get("x-keep")]).toEqual([null, null, null, "ok"]);
      expect(await res.text()).toBe('{"ok":true}');
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
