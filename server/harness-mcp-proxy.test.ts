import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEVICE_PROXY_TIMEOUT_MS, HARNESS_PROXY_TIMEOUT_MS } from "./harness-budget.ts";
import { OUTBOUND_HOLD_MS } from "./outbound-hold.ts";
import { PHONE_RECOVERY } from "./phones/instructions.ts";
import { PHONE_RECONNECT_WAIT_MS, PHONE_SEND_TIMEOUT_MS } from "./phones/jobs.ts";
import { harnessMcpRequest } from "./harness-mcp-proxy.ts";
import { definitionBytes } from "./tool-list-budget.ts";
import { toolSchemaProfile } from "./tool-schema-profile.ts";

let server: Server;
let url = "";
let status = 200;
let payload: unknown = { result: { tools: [{ name: "agent_browser_snapshot" }] } };
const requests: Array<{ path: string | undefined; auth: string | undefined; body: unknown }> = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
const connection = (kind: "browser" | "computer" | "data" | "email" | "device" = "browser") => ({ url, token: "scoped-capability", kind });
const frame = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });

describe("harness MCP capability proxy", () => {
  it("answers initialize/ping locally and ignores notifications", async () => {
    const count = requests.length;
    await expect(harnessMcpRequest(frame("initialize"), connection())).resolves.toMatchObject({ result: { capabilities: { tools: {} } } });
    await expect(harnessMcpRequest(frame("ping"), connection())).resolves.toMatchObject({ result: {} });
    await expect(harnessMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, connection())).resolves.toBeUndefined();
    expect(requests.length).toBe(count);
  });

  it("relays only the RPC result and scoped capability, not a session/engine command", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "agent_browser_snapshot" }] } };
    await expect(harnessMcpRequest(frame("tools/list"), connection())).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "agent_browser_snapshot" }] } });
    expect(requests.at(-1)).toEqual({ path: "/api/internal/browser/mcp", auth: "Bearer scoped-capability", body: { method: "tools/list", params: {} } });
    payload = { result: { content: [{ type: "image", data: "jpeg", mimeType: "image/jpeg" }] } };
    await expect(harnessMcpRequest(frame("tools/call", { name: "agent_browser_snapshot" }), connection())).resolves.toMatchObject({ result: { content: [{ type: "image", data: "jpeg" }] } });
  });

  it("sends Email calls to their own harness route with the Email instructions", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "EMAIL_READ_MESSAGE" }], instructions: "mail" } };
    await expect(harnessMcpRequest(frame("initialize"), connection("email"))).resolves.toMatchObject({ result: { serverInfo: { name: "openmausbot-email" }, instructions: expect.stringContaining("OpenMausBot holds the password") } });
    await expect(harnessMcpRequest(frame("tools/list"), connection("email"))).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "EMAIL_READ_MESSAGE" }], instructions: "mail" } });
    expect(requests.at(-1)).toEqual({ path: "/api/internal/email/mcp", auth: "Bearer scoped-capability", body: { method: "tools/list", params: {} } });
    status = 401;
    payload = { error: "the internal turn capability has expired" };
    const refused = await harnessMcpRequest(frame("tools/call", { name: "EMAIL_SEND_MESSAGE", arguments: {} }), connection("email")) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("look in the Sent folder");
  });

  it("forwards device calls to /api/internal/device/mcp with the phone recovery text", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "phone_send" }] } };
    await harnessMcpRequest(frame("tools/list"), connection("device"));
    expect(requests.at(-1)).toEqual({ path: "/api/internal/device/mcp", auth: "Bearer scoped-capability", body: { method: "tools/list", params: {} } });
    await expect(harnessMcpRequest(frame("initialize"), connection("device"))).resolves.toMatchObject({ result: { instructions: expect.stringContaining("phone") } });
    status = 503;
    payload = { error: "no phone is connected" };
    const refused = await harnessMcpRequest(frame("tools/call", { name: "phone_send", arguments: {} }), connection("device")) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain(PHONE_RECOVERY.trim());
  });

  it("sends the cloud computer's calls to its own harness route", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "screenshot" }] } };
    await expect(harnessMcpRequest(frame("initialize"), connection("computer"))).resolves.toMatchObject({ result: { serverInfo: { name: "openmausbot-computer" } } });
    await expect(harnessMcpRequest(frame("tools/list"), connection("computer"))).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "screenshot" }] } });
    expect(requests.at(-1)).toEqual({ path: "/api/internal/computer/mcp", auth: "Bearer scoped-capability", body: { method: "tools/list", params: {} } });
    status = 401;
    payload = { error: "the internal turn capability has expired" };
    const refused = await harnessMcpRequest(frame("tools/call", { name: "exec", arguments: { command: "true" } }), connection("computer")) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("expired");
    expect(refused.result.content[0].text).toContain("cloud computer");
    expect(refused.result.content[0].text).not.toContain("select_computer");
  });

  it("sends the Data tools' calls to their own harness route, with the dialect instructions at initialize", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "data_sql" }], instructions: "DuckDB" } };
    const initialized = await harnessMcpRequest(frame("initialize"), connection("data")) as { result: { serverInfo: { name: string }; instructions?: string } };
    expect(initialized.result.serverInfo.name).toBe("openmausbot-data");
    expect(initialized.result.instructions).toContain("GROUP BY ALL");
    expect(((await harnessMcpRequest(frame("initialize"), connection("browser"))) as { result: Record<string, unknown> }).result.instructions).toBeUndefined();
    await expect(harnessMcpRequest(frame("tools/list"), connection("data"))).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "data_sql" }], instructions: "DuckDB" } });
    expect(requests.at(-1)).toEqual({ path: "/api/internal/data/mcp", auth: "Bearer scoped-capability", body: { method: "tools/list", params: {} } });
    status = 503;
    payload = { error: "Data tools are unavailable: the DuckDB binding did not load" };
    const refused = await harnessMcpRequest(frame("tools/call", { name: "data_sql", arguments: { sql: "SELECT 1" } }), connection("data")) as any;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("DuckDB binding");
    expect(refused.result.content[0].text).toContain("data_describe");
  });

  it("tells a restarting server, a restart during the call and a timeout apart", async () => {
    const textOf = (answer: unknown) => (answer as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    const click = frame("tools/call", { name: "agent_browser_click", arguments: { selector: "@e1" } });
    const listening = async (handler?: (req: IncomingMessage) => void) => {
      const peer = createServer((req) => handler?.(req));
      await new Promise<void>((resolve) => peer.listen(0, "127.0.0.1", resolve));
      return { peer, url: `http://127.0.0.1:${(peer.address() as { port: number }).port}` };
    };
    const gone = await listening();
    await new Promise<void>((resolve) => gone.peer.close(() => resolve()));
    expect(textOf(await harnessMcpRequest(click, { url: gone.url, token: "t", kind: "browser" })))
      .toMatch(/^OpenMausBot is restarting, so this browser call did not reach it and did not run\. Wait a few seconds/);
    const resetting = await listening((req) => req.socket.destroy());
    try {
      expect(textOf(await harnessMcpRequest(click, { url: resetting.url, token: "t", kind: "computer" })))
        .toMatch(/^OpenMausBot restarted while this cloud computer call was running, so it may or may not have taken effect\./);
    } finally { await new Promise<void>((resolve) => resetting.peer.close(() => resolve())); }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }));
    try {
      const late = textOf(await harnessMcpRequest(click, connection()));
      expect(late).toMatch(new RegExp(`^OpenMausBot did not answer this browser call within ${HARNESS_PROXY_TIMEOUT_MS / 1_000} seconds\\. It may still be running`));
      expect(late).not.toMatch(/restart/i);
    } finally { vi.unstubAllGlobals(); }
  });

  it("reports the device call's own timeout, not the default: the send hold, the send's phone job, the reconnect window and a margin", async () => {
    expect(DEVICE_PROXY_TIMEOUT_MS).toBe(OUTBOUND_HOLD_MS + PHONE_SEND_TIMEOUT_MS + PHONE_RECONNECT_WAIT_MS + 30_000);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }));
    try {
      const answer = await harnessMcpRequest(frame("tools/call", { name: "phone_send", arguments: {} }), connection("device")) as { result: { content: Array<{ text: string }> } };
      expect(answer.result.content[0]!.text).toContain("within 705 seconds");
    } finally { vi.unstubAllGlobals(); }
  });

  it("fails closed with an MCP tool refusal, but tools/list uses an RPC error", async () => {
    status = 403;
    payload = { error: "Browser tools are paused while a person controls this browser." };
    await expect(harnessMcpRequest(frame("tools/call"), connection())).resolves.toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining("paused") }] } });
    await expect(harnessMcpRequest(frame("tools/list"), connection())).resolves.toMatchObject({ error: { code: -32603, message: expect.stringContaining("paused") } });
  });

  it("preserves server HTTP 500 timeout/abort errors verbatim instead of rewriting them as connection interruptions", async () => {
    const textOf = (answer: unknown) => (answer as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
    const click = frame("tools/call", { name: "agent_browser_click", arguments: { selector: "@e1" } });
    status = 500;
    payload = { error: "Timeout 10000ms exceeded. waiting for locator('button') to be visible" };
    const httpTimeout = textOf(await harnessMcpRequest(click, connection()));
    expect(httpTimeout).toContain("Timeout 10000ms exceeded. waiting for locator('button') to be visible");
    expect(httpTimeout).toContain("select_computer");
    expect(httpTimeout).not.toContain("Browser connection was interrupted");

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("fetch failed"); }));
    try {
      const transport = textOf(await harnessMcpRequest(click, connection()));
      expect(transport).toContain("Browser connection was interrupted");
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(["https://example.com", "http://127.0.0.1.evil.test", "http://user:pass@127.0.0.1", "http://127.0.0.1/path", "http://127.0.0.1/#secret"])("never sends its capability to invalid harness URL %s", async (badUrl) => {
    const count = requests.length;
    await expect(harnessMcpRequest(frame("tools/call"), { url: badUrl, token: "private", kind: "browser" })).resolves.toMatchObject({ result: { isError: true } });
    expect(requests.length).toBe(count);
  });

  it("rejects arbitrary RPC methods, missing capabilities, and oversized payloads without reaching the server", async () => {
    const count = requests.length;
    await expect(harnessMcpRequest(frame("resources/read"), connection())).resolves.toMatchObject({ error: { code: -32601 } });
    await expect(harnessMcpRequest(frame("tools/call"), { url, token: "", kind: "computer" })).resolves.toMatchObject({ result: { isError: true } });
    await expect(harnessMcpRequest(frame("tools/call", { text: "x".repeat(1_048_577) }), connection())).resolves.toMatchObject({ result: { isError: true } });
    expect(requests.length).toBe(count);
  });

  it("runs as the actual stdin/stdout MCP entry point with no engine credentials", async () => {
    status = 200;
    payload = { result: { tools: [{ name: "agent_browser_snapshot" }] } };
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./harness-mcp-proxy.ts", import.meta.url)), "computer"], {
      // Codex hands every server the same environment: each reads only its own family's token.
      env: { OMB_HARNESS_URL: url, OMB_MCP_TOKEN_COMPUTER: "entrypoint-capability", OMB_MCP_TOKEN_DATA: "data-capability" }, stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Proxy did not respond")), 10_000);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(output.split("\n")[0])); }
      });
      child.on("error", reject);
    });
    try {
      child.stdin.write(`${JSON.stringify(frame("tools/list"))}\n`);
      await expect(result).resolves.toMatchObject({ result: { tools: [{ name: "agent_browser_snapshot" }] } });
      expect(requests.at(-1)).toMatchObject({ path: "/api/internal/computer/mcp", auth: "Bearer entrypoint-capability" });
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  });

  it("fits tools/list results when a schema profile is set on the connection", async () => {
    status = 200;
    const filler = { type: "string", description: "Optional metadata field kept long enough to exceed the list budget. ".repeat(12) };
    payload = {
      result: {
        tools: [
          {
            name: "data_load",
            description: "Load a table from a local file into DuckDB for SQL queries. ".repeat(12),
            inputSchema: {
              type: "object",
              properties: {
                path: { type: "string", description: "Absolute file path on disk to load." },
                columns: { type: "array", description: "Optional column subset to load from the file." },
                options: { type: "object", description: "Parser configuration.", properties: { delimiter: { type: "string", description: "Field delimiter." }, filler } },
              },
              required: ["path"],
            },
          },
          ...Array.from({ length: 65 }, (_, index) => ({
            name: `data_extra_${index}`,
            description: "Inspect a table in DuckDB. ".repeat(20),
            inputSchema: { type: "object", properties: { detail: filler } },
          })),
        ],
      },
    };
    const gemini = toolSchemaProfile("gemini")!;
    const reply = await harnessMcpRequest(frame("tools/list"), { ...connection("data"), schemaProfile: gemini }) as { result: { tools: Array<{ description: string; inputSchema: Record<string, any> }> } };
    expect(Buffer.byteLength(JSON.stringify(reply.result.tools))).toBeLessThanOrEqual(gemini.maxListBytes!);
    expect(reply.result.tools[0]!.inputSchema.properties.columns).toMatchObject({ type: "array", items: { type: "string" } });
    expect(reply.result.tools[0]!.inputSchema.properties.options.properties.filler).not.toHaveProperty("description");

    const tool = { name: "data_sql", description: "Run SQL. It reads the bot's tables.", inputSchema: { type: "object", additionalProperties: true, properties: { sql: { type: "string", description: "One statement." } } } };
    payload = { result: { tools: [tool], instructions: "DuckDB" } };
    const shortest = { name: "data_sql", description: tool.description, inputSchema: { type: "object", properties: { sql: { type: "string" } } } };
    const share = `listShare:${definitionBytes(shortest)}`;
    await expect(harnessMcpRequest(frame("tools/list"), { ...connection("data"), schemaProfile: share })).resolves.toEqual({ jsonrpc: "2.0", id: 1, result: {
      instructions: "DuckDB", tools: [shortest] } });
    payload = { result: { content: [{ type: "text", text: "1 row" }] } };
    await expect(harnessMcpRequest(frame("tools/call", { name: "data_sql", arguments: { sql: "select 1" } }), { ...connection("data"), schemaProfile: share }))
      .resolves.toEqual({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "1 row" }] } });
  });

  it("refuses to start without a known tool family", async () => {
    const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./harness-mcp-proxy.ts", import.meta.url)), "shell"], {
      env: { OMB_HARNESS_URL: url, OMB_MCP_TOKEN_BROWSER: "entrypoint-capability" }, stdio: ["pipe", "pipe", "pipe"],
    });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    expect(code).toBe(2);
  });

  it("aborts an in-flight HTTP call on notifications/cancelled without writing an orphan reply", async () => {
    let resolveArrived!: () => void;
    let resolveAborted!: () => void;
    const arrived = new Promise<void>((resolve) => { resolveArrived = resolve; });
    const aborted = new Promise<void>((resolve) => { resolveAborted = resolve; });
    const slowServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { method?: string; params?: { name?: string } };
        if (parsed.method === "tools/call" && parsed.params?.name === "slow_call") {
          resolveArrived();
          req.on("close", () => { if (!res.writableEnded) resolveAborted(); });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { content: [{ type: "text", text: "fast-ok" }] } }));
      });
    });
    await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
    const slowUrl = `http://127.0.0.1:${(slowServer.address() as { port: number }).port}`;
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      ["--experimental-strip-types", fileURLToPath(new URL("./harness-mcp-proxy.ts", import.meta.url)), "computer"],
      { env: { OMB_HARNESS_URL: slowUrl, OMB_MCP_TOKEN_COMPUTER: "cancel-capability" }, stdio: ["pipe", "pipe", "pipe"] },
    );
    const stdoutLines: Array<{ id?: unknown; result?: unknown }> = [];
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) stdoutLines.push(JSON.parse(line));
      }
    });
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "slow_call", arguments: {} } })}\n`);
      await arrived;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42, reason: "User stopped" } })}\n`);
      await aborted;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 43, method: "tools/call", params: { name: "fast_call", arguments: {} } })}\n`);
      await vi.waitFor(() => expect(stdoutLines.some((msg) => msg.id === 43)).toBe(true));
      expect(stdoutLines.some((msg) => msg.id === 42)).toBe(false);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });
});
