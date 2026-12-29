import fs, { lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { isBridgeRouteAllowed } from "../pwa-bridge-wire.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import {
  PWA_CLIENT_LOG_MAX_BODY_BYTES,
  PWA_CLIENT_LOG_PATH,
  appendPwaClientLogRecord,
  createPwaClientLogRoutes,
  readPwaClientLogTail,
  redactPwaLogText,
  resolvePwaClientLogPath,
  sanitizePwaClientLogPayload,
} from "./pwa-client-log.ts";
import { dispatchRoutes } from "./table.ts";

const pwaSession = (id: string, label = "iPhone Safari"): RequestAuth => ({
  kind: "session",
  via: "bearer",
  scopes: ["client"],
  session: { id, label } as unknown as Extract<RequestAuth, { kind: "session" }>["session"],
});

const loopbackAdmin: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const loopbackService: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const companionAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  await Promise.all(dirs.splice(0).map(removeTempDir));
});

async function setup(options: {
  live?: boolean;
  maxFileBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-pwa-client-log-"));
  dirs.push(dir);
  const logFilePath = join(dir, "pwa-client-errors.ndjson");
  const summaries: string[] = [];
  let auth: RequestAuth = pwaSession("sess-iphone-1");
  let live = options.live ?? true;
  const routes = [
    createPwaClientLogRoutes({
      live: () => live,
      logFilePath,
      maxFileBytes: options.maxFileBytes,
      rateLimitMax: options.rateLimitMax,
      rateLimitWindowMs: options.rateLimitWindowMs,
      now: options.now,
      logSummary: (line) => summaries.push(line),
    }),
  ];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await dispatchRoutes(routes, {
      req,
      res,
      url,
      path: url.pathname,
      method: req.method ?? "GET",
      auth,
      json,
      readBody,
    });
    if (!handled) json(res, 404, { error: "unhandled" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, body?: unknown, contentType = "application/json") => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": contentType },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Record<string, unknown>,
    };
  };

  return {
    dir,
    logFilePath,
    summaries,
    call,
    as: (next: RequestAuth) => {
      auth = next;
    },
    setLive: (next: boolean) => {
      live = next;
    },
  };
}

describe("PWA client log routing, allowlist, and security guardrails", () => {
  it("allows POST over pwa-bridge and client scope while strictly denying GET over bridge and client scope", () => {
    expect(isBridgeRouteAllowed("POST", PWA_CLIENT_LOG_PATH)).toBe(true);
    expect(isBridgeRouteAllowed("GET", PWA_CLIENT_LOG_PATH)).toBe(false);
    expect(isBridgeRouteAllowed("DELETE", PWA_CLIENT_LOG_PATH)).toBe(false);
    expect(requiredScope("POST", PWA_CLIENT_LOG_PATH)).toBe("client");
    expect(requiredScope("GET", PWA_CLIENT_LOG_PATH)).toBe("admin");
  });

  it("resolves macOS log path alongside server.log in ~/Library/Logs/MausBot", () => {
    expect(resolvePwaClientLogPath({ platform: "darwin", home: "/Users/alice", env: {} })).toBe(
      "/Users/alice/Library/Logs/MausBot/pwa-client-errors.ndjson",
    );
  });

  it("persists sanitized NDJSON with 0o600 permissions, redacts secrets/tokens/URLs, and emits concise server.log summary", async () => {
    const { call, as, logFilePath, summaries } = await setup();

    const secretJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijklmnop";
    const post = await call("POST", PWA_CLIENT_LOG_PATH, {
      kind: "react_error_boundary",
      occurredAt: Date.now(),
      origin: "https://mausbot.mxhan.com",
      pathname: "/bots/secret?token=abc#frag",
      bundle: "assets/index-C_1IO1n0.js",
      swState: "controlled",
      displayMode: "standalone",
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X)",
      viewport: { width: 393, height: 852, dpr: 3 },
      errorName: "TypeError",
      errorMessage: `Failed with Bearer omb_sess_supersecret123456 and jwt ${secretJwt} api_key=sk-ant-1234567890abcdef1234`,
      crashArea: "App",
      crashComponent: "ChatView",
      stackTop: [
        "at ChatView (https://mausbot.mxhan.com/assets/App-12345678.js?token=leak#hash:12:34)",
        "at renderWithHooks (https://mausbot.mxhan.com/assets/index-12345678.js:1:2)",
      ],
      bootBreadcrumbs: [
        { startedAt: 1735300000000, bootPath: "cached", lastPhase: "root_render_called", detail: "existing" },
      ],
      recentEvents: [
        { at: 1735300000100, type: "api_response", code: "/api/bots", status: 200, bytes: 1500000, ms: 412.5 },
        { at: 1735300000200, type: "safe_mode_entered", count: 2 },
        { at: 1735300000300, type: "disallowed_chat_text", code: "should be dropped" },
      ],
      source: "auto",
      chatMessage: "PRIVATE USER CHAT MUST BE DROPPED",
      authorization: "Bearer omb_sess_mustnotpersist",
    });

    expect(post.status).toBe(202);
    expect(post.headers.get("cache-control")).toBe("no-store");
    expect(post.body.ok).toBe(true);

    if (process.platform !== "win32") {
      expect(statSync(logFilePath).mode & 0o777).toBe(0o600);
    }

    const lines = readFileSync(logFilePath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const saved = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(saved.kind).toBe("react_error_boundary");
    expect(saved.sessionId).toBe("sess-iphone-1");
    expect(saved.pathname).toBe("/bots/secret");
    expect(saved.chatMessage).toBeUndefined();
    expect(saved.authorization).toBeUndefined();
    const rawSaved = JSON.stringify(saved);
    expect(rawSaved).not.toContain("omb_sess_supersecret123456");
    expect(rawSaved).not.toContain(secretJwt);
    expect(rawSaved).not.toContain("sk-ant-1234567890abcdef1234");
    expect(rawSaved).not.toContain("token=leak");
    expect(rawSaved).not.toContain("#hash");
    expect(rawSaved).not.toContain("PRIVATE USER CHAT");
    expect((saved.recentEvents as Array<{ type: string }>)).toHaveLength(2);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain("[pwa-client-log] kind=react_error_boundary origin=https://mausbot.mxhan.com bundle=assets/index-C_1IO1n0.js area=App msg=");

    // Remote PWA session cannot read GET; loopback admin can.
    const deniedGet = await call("GET", `${PWA_CLIENT_LOG_PATH}?limit=10`);
    expect(deniedGet.status).toBe(403);

    as(companionAuth);
    expect((await call("GET", PWA_CLIENT_LOG_PATH)).status).toBe(403);

    as(loopbackService);
    expect((await call("GET", PWA_CLIENT_LOG_PATH)).status).toBe(403);

    as(loopbackAdmin);
    const okGet = await call("GET", `${PWA_CLIENT_LOG_PATH}?limit=10`);
    expect(okGet.status).toBe(200);
    expect((okGet.body.entries as unknown[])).toHaveLength(1);
  });

  it("accepts safe_mode_entered kind cleanly and truncates long messages to <= 500 chars", async () => {
    const { call, as } = await setup();
    const res = await call("POST", PWA_CLIENT_LOG_PATH, {
      kind: "safe_mode_entered",
      occurredAt: Date.now(),
      errorName: "CrashLoopSafeMode",
      errorMessage: "x".repeat(900),
      source: "boot",
    });
    expect(res.status).toBe(202);
    as(loopbackAdmin);
    const read = await call("GET", PWA_CLIENT_LOG_PATH);
    const entry = (read.body.entries as Array<{ kind: string; errorMessage: string }>)[0]!;
    expect(entry.kind).toBe("safe_mode_entered");
    expect(entry.errorMessage.length).toBeLessThanOrEqual(500);
  });

  it("rejects unauthenticated/expired sessions, service-trust callers, invalid payloads, non-JSON, and > 16 KB bodies with 413", async () => {
    const { call, as, setLive } = await setup();

    setLive(false);
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error" })).status).toBe(401);
    setLive(true);

    as(loopbackService);
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error" })).status).toBe(403);

    as(pwaSession("sess-2"));
    expect((await call("POST", PWA_CLIENT_LOG_PATH, JSON.stringify({ kind: "window_error" }), "text/plain")).status).toBe(415);
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "not_a_real_kind" })).status).toBe(400);
    expect((await call("DELETE", PWA_CLIENT_LOG_PATH)).status).toBe(405);

    const oversized = JSON.stringify({ kind: "window_error", errorMessage: "a".repeat(PWA_CLIENT_LOG_MAX_BODY_BYTES + 256) });
    expect((await call("POST", PWA_CLIENT_LOG_PATH, oversized)).status).toBe(413);
  });

  it("enforces per-session rate limit with 429 and Retry-After header", async () => {
    let nowMs = 1_735_300_000_000;
    const { call, as } = await setup({ rateLimitMax: 2, rateLimitWindowMs: 60_000, now: () => nowMs });

    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error", errorMessage: "e1" })).status).toBe(202);
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error", errorMessage: "e2" })).status).toBe(202);

    const third = await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error", errorMessage: "e3" });
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Another session has its own independent bucket.
    as(pwaSession("sess-other"));
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error", errorMessage: "other" })).status).toBe(202);

    // After window elapses, original session is admitted again.
    as(pwaSession("sess-iphone-1"));
    nowMs += 60_001;
    expect((await call("POST", PWA_CLIENT_LOG_PATH, { kind: "window_error", errorMessage: "after-window" })).status).toBe(202);
  });

  it("rotates NDJSON file when size exceeds maxFileBytes and refuses symlinks", async () => {
    const { dir, logFilePath, call } = await setup({ maxFileBytes: 350, rateLimitMax: 20 });
    for (let i = 0; i < 4; i += 1) {
      const res = await call("POST", PWA_CLIENT_LOG_PATH, {
        kind: "boot_recovery",
        errorMessage: `boot failure #${i} ${"z".repeat(120)}`,
      });
      expect(res.status).toBe(202);
    }
    const rotated = `${logFilePath}.1`;
    expect(lstatSync(rotated).isFile()).toBe(true);
    expect(lstatSync(logFilePath).isFile()).toBe(true);

    if (process.platform !== "win32") {
      const linkPath = join(dir, "symlink.ndjson");
      symlinkSync(logFilePath, linkPath);
      const record = sanitizePwaClientLogPayload({ kind: "manual_report", errorMessage: "x" }, loopbackAdmin, Date.now())!;
      expect(() => appendPwaClientLogRecord(linkPath, 1024, record)).toThrow();
    }
  });

  it("redacts DPoP and omb_bridge tokens via redactPwaLogText", () => {
    const cleaned = redactPwaLogText("DPoP abcdef1234567890 token=omb_bridge_secret9999", 200);
    expect(cleaned).not.toContain("abcdef1234567890");
    expect(cleaned).not.toContain("omb_bridge_secret9999");
  });

  it("ignores benign chmod/close errors and logs non-benign I/O failures without breaking log writes or reads", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-pwa-client-log-io-"));
    dirs.push(dir);
    const logFilePath = join(dir, "pwa-client-errors.ndjson");
    const warnings: string[] = [];
    const makeRecord = (msg: string) =>
      sanitizePwaClientLogPayload({ kind: "boot_recovery", errorMessage: msg }, loopbackAdmin, Date.now())!;

    // Seed initial entry so the next write triggers rotation.
    appendPwaClientLogRecord(logFilePath, 200, makeRecord(`seed-${"a".repeat(120)}`), (line) => warnings.push(line));
    expect(warnings).toEqual([]);

    const realChmod = fs.chmodSync;
    const realClose = fs.closeSync;

    // Benign errors (EPERM on chmod, EBADF on close) stay quiet and do not interrupt persistence.
    vi.spyOn(fs, "chmodSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("benign perm"), { code: "EPERM" });
    });
    vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw Object.assign(new Error("already closed"), { code: "EBADF" });
    });
    appendPwaClientLogRecord(logFilePath, 200, makeRecord(`benign-${"b".repeat(120)}`), (line) => warnings.push(line));
    expect(warnings).toEqual([]);

    // Non-benign errors (EIO on chmod and close) emit redacted code-only diagnostics without failing write/read.
    if (process.platform !== "win32") {
      vi.spyOn(fs, "chmodSync").mockImplementationOnce((target, mode) => {
        realChmod(target, mode);
        throw Object.assign(new Error("disk io error /secret/path"), { code: "EIO" });
      });
    }
    vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw Object.assign(new Error("close io error /secret/path"), { code: "EIO" });
    });
    appendPwaClientLogRecord(logFilePath, 200, makeRecord(`nonbenign-${"c".repeat(120)}`), (line) => warnings.push(line));

    vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
      realClose(fd);
      throw Object.assign(new Error("read close io error /secret/path"), { code: "EIO" });
    });
    const entries = readPwaClientLogTail(logFilePath, 10, (line) => warnings.push(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.errorMessage).toContain("nonbenign-");

    const expected = process.platform === "win32"
      ? ["[pwa-client-log] close failed code=EIO", "[pwa-client-log] close failed code=EIO"]
      : ["[pwa-client-log] chmod failed code=EIO", "[pwa-client-log] close failed code=EIO", "[pwa-client-log] close failed code=EIO"];
    expect(warnings).toEqual(expected);
    expect(warnings.join("\n")).not.toContain("/secret/path");
  });
});
