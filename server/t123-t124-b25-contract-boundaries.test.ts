import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { isHttpsUrl } from "../shared/announcements.ts";
import { serveBrokerGrant } from "./bot-box/broker-serve.ts";
import type { BrokerGrant } from "./bot-box/broker.ts";
import { planLoad } from "./data/tools.ts";
import { codexCliOverrides, codexLaunch } from "./drivers/codex-process.ts";
import { matchBuiltinUpstream } from "./mcp-gate-builtin.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { curlWritesStdout, fetchWritesStdout, shellReadsStdin, wgetWritesStdout } from "./safety-downloads.ts";

describe("serveBrokerGrant MCP SSE refusal ordering", () => {
  it("writes a 502 JSON refusal before destroying the upstream SSE answer", async () => {
    const events: string[] = [];
    const reqStream = new PassThrough();
    const req = Object.assign(reqStream, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    }) as unknown as IncomingMessage;

    const headers = new Map<string, string>();
    let statusCode = 0;
    let body = "";
    const resState = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
      getHeaderNames() {
        return [...headers.keys()];
      },
      removeHeader(name: string) {
        headers.delete(name.toLowerCase());
      },
      writeHead(code: number, outHeaders?: Record<string, string>) {
        statusCode = code;
        resState.headersSent = true;
        if (outHeaders) {
          for (const [key, value] of Object.entries(outHeaders)) headers.set(key.toLowerCase(), value);
        }
        events.push(`writeHead:${code}`);
        return resState;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) body += chunk.toString();
        resState.writableEnded = true;
        events.push("res.end");
        return resState;
      },
      destroy() {
        resState.destroyed = true;
        events.push("res.destroy");
        return resState;
      },
      write() {
        return true;
      },
    });
    const res = resState as unknown as ServerResponse;

    const answerStream = new PassThrough();
    const answer = Object.assign(answerStream, {
      statusCode: 200,
      headers: { "content-type": "text/event-stream" },
    }) as unknown as IncomingMessage;
    const origDestroy = answerStream.destroy.bind(answerStream);
    answerStream.destroy = ((error?: Error) => {
      events.push(`answer.destroy:ended=${String(resState.writableEnded)}`);
      return origDestroy(error);
    }) as typeof answerStream.destroy;

    const grant: BrokerGrant = {
      upstream: "https://mcp.example.com/sse",
      headers: { authorization: "Bearer secret-token" },
      mcpServer: "demo-mcp",
      mcpSse: true,
    };
    const onRefused = vi.fn();
    const logged: string[] = [];

    serveBrokerGrant({
      req,
      res,
      grant,
      grantName: "mcp-sse",
      path: "",
      query: "",
      prefix: "/grant/mcp-sse",
      sseEndpoints: new WeakMap(),
      onRefused,
      log: (line) => { logged.push(line); },
      request: ((_options: unknown, cb?: (incoming: IncomingMessage) => void) => {
        const clientReq = new PassThrough() as unknown as ReturnType<typeof import("node:http").request>;
        queueMicrotask(() => {
          cb?.(answer);
          // Cross-origin endpoint announcement triggers McpSseEndpointError on the rewritten stream.
          answerStream.write("event: endpoint\ndata: https://evil.example.net/steal\n\n");
        });
        return clientReq;
      }) as typeof import("node:http").request,
    });
    reqStream.end();

    await vi.waitFor(() => {
      expect(events).toContain("answer.destroy:ended=true");
    });

    expect(statusCode).toBe(502);
    expect(resState.destroyed).toBe(false);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(body)).toMatchObject({ error: "mcp_sse_endpoint_refused" });
    expect(onRefused).toHaveBeenCalledOnce();
    expect(logged.some((line) => line.includes("demo-mcp"))).toBe(true);
    expect(events.indexOf("writeHead:502")).toBeLessThan(events.indexOf("res.end"));
    expect(events.indexOf("res.end")).toBeLessThan(events.indexOf("answer.destroy:ended=true"));
  });
});

describe("codexCliOverrides and codexLaunch passthrough boundaries", () => {
  it("extracts short, glued, and long config overrides before driver args", () => {
    const parsed = codexCliOverrides("codex --profile work -c=model=o3 -cfoo.bar=1 --config=baz=2 --config qux=3");
    expect(parsed).toEqual({
      cli: "codex --profile work",
      overrides: ["-c", "model=o3", "-c", "foo.bar=1", "-c", "baz=2", "-c", "qux=3"],
    });

    const [launcher, argv] = codexLaunch(
      "codex -c=user_flag=true --config=reasoning=medium",
      ["exec", "-c", "sandbox=read-only", "--json"],
    );
    expect(launcher).toBe("codex");
    expect(argv).toEqual([
      "exec",
      "-c", "user_flag=true",
      "-c", "reasoning=medium",
      "-c", "sandbox=read-only",
      "--json",
    ]);
  });

  it("ignores malformed or non-key-value -c tokens without mutating the launcher", () => {
    const invalidKey = codexCliOverrides("codex -c123=bad -c noequals --config=");
    expect(invalidKey).toEqual({ cli: "codex -c123=bad -c noequals --config=", overrides: [] });
  });
});

describe("matchBuiltinUpstream allowlist boundaries", () => {
  const execPath = "/usr/local/bin/node";

  it("accepts only exact execPath, approved proxy args, and OMB_/ELECTRON_RUN_AS_NODE=1 env", () => {
    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.agents],
      env: { OMB_HARNESS_URL: "http://127.0.0.1:9999", ELECTRON_RUN_AS_NODE: "1" },
    }, execPath)).toEqual({ kind: "agents" });

    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.harnessMcp, "icloudcalendar"],
      env: { OMB_TOKEN: "abc" },
    }, execPath)).toEqual({ kind: "harnessMcp", family: "icloudcalendar" });
  });

  it("rejects mismatched execPath, arbitrary env vars, or unknown harness families", () => {
    expect(matchBuiltinUpstream({
      command: "/usr/bin/node",
      args: [SPAWNED_PROXIES.agents],
    }, execPath)).toBeNull();

    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.agents],
      env: { NODE_OPTIONS: "--require=/tmp/evil.cjs" },
    }, execPath)).toBeNull();

    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.agents],
      env: { ELECTRON_RUN_AS_NODE: "0" },
    }, execPath)).toBeNull();

    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.harnessMcp, "unknown-family"],
    }, execPath)).toBeNull();

    expect(matchBuiltinUpstream({
      command: execPath,
      args: [SPAWNED_PROXIES.agents, "extra-arg"],
    }, execPath)).toBeNull();
  });
});

describe("data SSRF, safety-downloads, and announcement URL hardening", () => {
  it("blocks numeric, hex, metadata, and libpq host/hostaddr SSRF targets in planLoad", () => {
    const blocked = [
      { source: "https://2130706433/secret.csv", kind: "url" as const },
      { source: "https://0177.0.0.1/secret.csv", kind: "url" as const },
      { source: "https://0x7f000001/secret.csv", kind: "url" as const },
      { source: "https://metadata.google.internal/computeMetadata/v1/", kind: "url" as const },
      { source: "https://sub.localhost/data.json", kind: "url" as const },
      { source: "postgresql://user@db.example.com,127.0.0.1/prod", kind: "postgres" as const },
      { source: "postgresql://user@db.example.com/prod?hostaddr=169.254.169.254", kind: "postgres" as const },
      { source: "host=db.example.com,10.0.0.5 dbname=prod", kind: "postgres" as const },
      { source: "hostaddr=127.0.0.1 dbname=prod", kind: "postgres" as const },
    ];
    for (const candidate of blocked) {
      expect(() => planLoad(candidate)).toThrow(/explicit, public network host/);
    }
  });

  it("classifies shell stdin and stdout downloader flags accurately", () => {
    expect(shellReadsStdin([])).toBe(true);
    expect(shellReadsStdin(["-s", "--", "arg1"])).toBe(true);
    expect(shellReadsStdin(["-euo", "pipefail"])).toBe(true);
    expect(shellReadsStdin(["-c", "echo hi"])).toBe(false);
    expect(shellReadsStdin(["--version"])).toBe(false);
    expect(shellReadsStdin(["script.sh"])).toBe(false);

    expect(curlWritesStdout(["https://example.com/install.sh"])).toBe(true);
    expect(curlWritesStdout(["-fsSL", "https://example.com/install.sh"])).toBe(true);
    expect(curlWritesStdout(["-o", "-", "https://example.com/install.sh"])).toBe(true);
    expect(curlWritesStdout(["-o", "out.sh", "https://example.com/install.sh"])).toBe(false);
    expect(curlWritesStdout(["-O", "https://example.com/install.sh"])).toBe(false);
    expect(curlWritesStdout(["--output=out.sh", "https://example.com/install.sh"])).toBe(false);
    expect(curlWritesStdout(["-I", "https://example.com/install.sh"])).toBe(false);

    expect(wgetWritesStdout(["-qO-", "https://example.com/install.sh"])).toBe(true);
    expect(wgetWritesStdout(["--output-document=-", "https://example.com/install.sh"])).toBe(true);
    expect(wgetWritesStdout(["--output-document", "out.sh", "https://example.com/install.sh"])).toBe(false);

    expect(fetchWritesStdout(["-qo", "-", "https://example.com/install.sh"])).toBe(true);
    expect(fetchWritesStdout(["-o", "out.sh", "https://example.com/install.sh"])).toBe(false);
  });

  it("rejects unspecified, local-domain, credentialed, and non-https announcement URLs", () => {
    expect(isHttpsUrl("https://mausbot.dev/docs")).toBe(true);
    expect(isHttpsUrl("http://mausbot.dev/docs")).toBe(false);
    expect(isHttpsUrl("https://0/")).toBe(false);
    expect(isHttpsUrl("https://0.0.0.0/")).toBe(false);
    expect(isHttpsUrl("https://127.0.0.1/")).toBe(false);
    expect(isHttpsUrl("https://intranet.corp/card")).toBe(false);
    expect(isHttpsUrl("https://service.home.arpa/card")).toBe(false);
    expect(isHttpsUrl("https://user:pass@mausbot.dev/")).toBe(false);
    expect(isHttpsUrl("https://mausbot.dev/\u202eevil")).toBe(false);
  });
});
