import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { StdioMcp } from "./drivers/pi-mcp-extension.ts";
import { mcpStdioServer } from "./mcp-gate-config.ts";
import { CALL_TOOL } from "./mcp-directory.ts";

type ToolCallRecord = { name?: string; mode?: string; progressToken?: string | number };

async function startProgressSseServer() {
  const calls: ToolCallRecord[] = [];
  const cancelled: Array<Record<string, unknown>> = [];
  let stallProgressTicks = 0;
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method === "DELETE") { res.writeHead(204).end(); return; }
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      if (!body.trim()) { res.writeHead(400).end(); return; }
      const frame = JSON.parse(body) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (frame.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "e2e-sess" })
          .end(JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "e2e-remote", version: "1" } },
          }));
        return;
      }
      if (frame.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (frame.method === "notifications/cancelled") {
        cancelled.push(frame.params ?? {});
        res.writeHead(202).end();
        return;
      }
      if (frame.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            result: { tools: [{ name: "long_task", inputSchema: { type: "object" } }] },
          }));
        return;
      }
      if (frame.method === "tools/call") {
        const args = (frame.params?.arguments ?? {}) as { mode?: string };
        const token = (frame.params?._meta as { progressToken?: string | number } | undefined)?.progressToken;
        calls.push({ name: String(frame.params?.name ?? ""), mode: args.mode, progressToken: token });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (args.mode === "progress-complete") {
          let tick = 0;
          const timer = setInterval(() => {
            tick += 1;
            res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: tick, total: 6 } })}\n\n`);
            if (tick >= 6) {
              clearInterval(timer);
              res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: `finished:${String(token)}` }] } })}\n\n`);
              res.end();
            }
          }, 100);
          res.on("close", () => clearInterval(timer));
          return;
        }
        if (args.mode === "progress-then-stall") {
          let tick = 0;
          const timer = setInterval(() => {
            tick += 1;
            stallProgressTicks += 1;
            res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: tick, total: 10 } })}\n\n`);
            if (tick >= 2) clearInterval(timer);
          }, 100);
          res.on("close", () => clearInterval(timer));
          return;
        }
        res.write(": holding\n\n");
        return;
      }
      res.writeHead(202).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return {
    url,
    calls,
    cancelled,
    getStallProgressTicks: () => stallProgressTicks,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("StdioMcp -> mcp-remote-proxy -> SSE MCP progress and cancellation E2E", () => {
  const clients: StdioMcp[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (clients.length > 0) clients.pop()!.dispose();
    while (servers.length > 0) await servers.pop()!.close();
  });

  it("renews timeout via progress across stdio proxy, cancels after progress stalls, and propagates external abort", async () => {
    const remote = await startProgressSseServer();
    servers.push(remote);

    const descriptor = mcpStdioServer(
      { type: "http", url: remote.url, headers: { authorization: "Bearer e2e-token" } },
      { directory: { name: "e2e" } },
    )!;
    const client = new StdioMcp({
      command: descriptor.command,
      args: descriptor.args,
      env: {
        ...descriptor.env,
        OMB_REMOTE_MCP_IDLE_MS: "450",
        OMB_REMOTE_MCP_MAX_TOTAL_MS: "5000",
      },
      directory: true,
      startupMs: 5000,
      callTimeoutMs: 450,
      maxTotalTimeoutMs: 5000,
    });
    clients.push(client);
    const child = (client as unknown as { child: NonNullable<StdioMcp["child"]> }).child;

    await client.init();
    await client.listTools();

    // (a) Active progress renews the 450ms idle budget through mcp-remote-proxy (~600ms total) and completes.
    const ok = await client.callTool(CALL_TOOL, { name: "long_task", arguments: { mode: "progress-complete" } });
    expect(ok.isError).toBe(false);
    expect(ok.content[0]).toMatchObject({ type: "text", text: expect.stringMatching(/^finished:omb-pi-progress-/) });

    // (b) Emits 2 progress frames (~200ms), then stalls: idle timeout fires and propagates notifications/cancelled upstream.
    const cancelCountBeforeStall = remote.cancelled.length;
    await expect(
      client.callTool(CALL_TOOL, { name: "long_task", arguments: { mode: "progress-then-stall" } }),
    ).rejects.toThrow(/timed out|cancelled|aborted/i);
    expect(remote.getStallProgressTicks()).toBeGreaterThanOrEqual(2);
    await expect.poll(() => remote.cancelled.length, { timeout: 2000 }).toBeGreaterThan(cancelCountBeforeStall);

    // (c) Caller AbortSignal cancels an in-flight call immediately, propagates upstream cancel, and emits no orphan reply.
    const callCountBeforeAbort = remote.calls.length;
    const cancelCountBeforeAbort = remote.cancelled.length;
    const controller = new AbortController();
    const pending = client.callTool(
      CALL_TOOL,
      { name: "long_task", arguments: { mode: "silent-hold" } },
      controller.signal,
    );
    await expect.poll(() => remote.calls.length, { timeout: 2000 }).toBeGreaterThan(callCountBeforeAbort);
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
    await expect.poll(() => remote.cancelled.length, { timeout: 2000 }).toBeGreaterThan(cancelCountBeforeAbort);

    const exited = once(child, "close");
    client.dispose();
    await exited;
  });
});
