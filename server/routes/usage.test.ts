import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { appendUsage, flushUsageLedger, type UsageRow } from "../usage-ledger.ts";
import type { ToolReceipt } from "../usage-trace/recorder.ts";
import { PASS } from "./table.ts";
import {
  createToolTimingRoute,
  createUsageRoutes,
  notBilledShare,
  type UsageRouteDeps,
} from "./usage.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-usage-routes-"));
  tempDirs.push(dir);
  return dir;
}

const OWNER_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
  rawText?: string;
  headers: Map<string, string>;
}

async function invoke(
  handler: ReturnType<typeof createUsageRoutes>,
  input: {
    method: string;
    path: string;
    body?: unknown;
    readBodyThrows?: boolean;
    auth?: RequestAuth;
  },
): Promise<InvokeResult> {
  const headers = new Map<string, string>();
  let status: number | undefined;
  let replyBody: unknown;
  let rawText: string | undefined;
  const url = new URL(input.path, "http://127.0.0.1");

  let ended = false;
  const res = {
    headersSent: false,
    get writableEnded() {
      return ended;
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v);
      }
      return this;
    },
    end(payload?: string | Buffer) {
      if (payload !== undefined) rawText = typeof payload === "string" ? payload : payload.toString("utf8");
      ended = true;
      return this;
    },
  } as unknown as ServerResponse;

  const out = await handler({
    req: {} as IncomingMessage,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? OWNER_AUTH,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
      ended = true;
    },
    readBody: async () => {
      if (input.readBodyThrows) throw new Error("too big");
      return input.body;
    },
  });

  return { passed: out === PASS, status, body: replyBody, rawText, headers };
}

function makeDeps(dataDir: string, overrides: Partial<UsageRouteDeps> = {}): UsageRouteDeps {
  return {
    dataDir,
    prices: () => null,
    budget: () => null,
    caps: () => null,
    onPlan: () => false,
    currency: () => "USD",
    recorder: { liveTurns: () => [] },
    messages: () => [],
    liveBot: () => null,
    canSee: () => () => true,
    rowFor: () => (row) => row,
    ...overrides,
  };
}

function sampleRow(overrides: Partial<UsageRow> = {}): UsageRow {
  return {
    at: "2026-12-01T10:00:00.000Z",
    botId: "bot-1",
    botName: "Helper",
    threadId: "th-1",
    instanceId: "inst-sub",
    driverKind: "claude",
    model: "claude-sonnet-4-5",
    input: 1_000,
    output: 400,
    costUsd: 0.25,
    trigger: { kind: "user", email: "alice@example.com" },
    turnId: "turn-1",
    startedAt: "2026-12-01T09:59:55.000Z",
    endedAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

describe("notBilledShare", () => {
  it("sums positive USD cost and turns only for rows billed on a subscription plan", () => {
    const onPlan = vi.fn((instanceId: string) => instanceId === "inst-sub");
    const rows: UsageRow[] = [
      sampleRow({ instanceId: "inst-sub", costUsd: 1.5, turnId: "turn-1" }),
      sampleRow({ instanceId: "inst-sub", costUsd: 0.5, billing: "metered", turnId: "turn-2" }),
      sampleRow({ instanceId: "inst-api", costUsd: 2.0, billing: "subscription", turnId: "turn-3" }),
      sampleRow({ instanceId: "inst-api", costUsd: 3.0, turnId: "turn-4" }),
      sampleRow({ instanceId: "inst-sub", costUsd: 0, turnId: "turn-5" }),
      sampleRow({ instanceId: "inst-sub", costUsd: null, turnId: "turn-6" }),
    ];

    expect(notBilledShare(rows, onPlan)).toEqual({ usd: 3.5, turns: 2 });
    // Instance lookup is memoized per instanceId across rows without explicit billing.
    expect(onPlan).toHaveBeenCalledTimes(2);
  });
});

describe("createUsageRoutes", () => {
  it("returns PASS for unrelated routes and non-GET methods", async () => {
    const handler = createUsageRoutes(makeDeps(makeTempDir()));
    expect((await invoke(handler, { method: "GET", path: "/api/health" })).passed).toBe(true);
    expect((await invoke(handler, { method: "POST", path: "/api/usage" })).passed).toBe(true);
    expect((await invoke(handler, { method: "POST", path: "/api/usage/traces" })).passed).toBe(true);
  });

  it("validates query ranges, time zones, groupBy, and splitBy on /api/usage and /api/usage.csv", async () => {
    const dataDir = makeTempDir();
    await appendUsage(dataDir, sampleRow({ instanceId: "inst-sub", costUsd: 0.5 }));
    await appendUsage(
      dataDir,
      sampleRow({
        at: "2026-12-01T11:00:00.000Z",
        botId: "bot-2",
        botName: "Reviewer",
        threadId: "th-2",
        instanceId: "inst-api",
        model: "gpt-5",
        costUsd: 1.25,
        turnId: "turn-2",
        startedAt: "2026-12-01T10:59:50.000Z",
        endedAt: "2026-12-01T11:00:00.000Z",
      }),
    );
    await flushUsageLedger(dataDir);

    const handler = createUsageRoutes(
      makeDeps(dataDir, {
        onPlan: (id) => id === "inst-sub",
        currency: () => "EUR",
        prices: () => ({ default: { inputPerMillion: 1, outputPerMillion: 2 } }),
      }),
    );

    // Invalid range and invalid timezone.
    expect((await invoke(handler, { method: "GET", path: "/api/usage?from=bad&to=2026-12-01" })).status).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage?from=2026-12-01&to=2026-12-01&tz=Not/AZone" })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage?from=2026-12-01&to=2026-12-01&groupBy=nope" })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage?from=2026-12-01&to=2026-12-01&splitBy=bad" })).status,
    ).toBe(400);

    // Valid summary with splitBy=model and tz=UTC.
    const summary = await invoke(handler, {
      method: "GET",
      path: "/api/usage?from=2026-12-01&to=2026-12-01&tz=UTC&groupBy=bot&splitBy=model",
    });
    expect(summary.status).toBe(200);
    expect(summary.headers.get("cache-control")).toBe("no-store");
    expect(summary.body).toMatchObject({
      groupBy: "bot",
      splitBy: "model",
      notBilled: { usd: 0.5, turns: 1 },
      billing: { currency: "EUR" },
    });

    // When splitBy matches groupBy, splitBy collapses to null.
    const sameSplit = await invoke(handler, {
      method: "GET",
      path: "/api/usage?from=2026-12-01&to=2026-12-01&groupBy=model&splitBy=model",
    });
    expect(sameSplit.status).toBe(200);
    expect(sameSplit.body).toMatchObject({ groupBy: "model", splitBy: null });

    // CSV export includes attachment header and rows.
    const csv = await invoke(handler, {
      method: "GET",
      path: "/api/usage.csv?from=2026-12-01&to=2026-12-01",
    });
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csv.headers.get("content-disposition")).toBe('attachment; filename="usage-2026-12-01-2026-12-01.csv"');
    expect(csv.rawText).toContain("Helper");
    expect(csv.rawText).toContain("Reviewer");
  });

  it("validates and serves /api/usage/insights with rowFor projection", async () => {
    const dataDir = makeTempDir();
    await appendUsage(dataDir, sampleRow());
    await flushUsageLedger(dataDir);

    const rowFor = vi.fn(() => (row: UsageRow) => ({ ...row, botName: "Projected" }));
    const handler = createUsageRoutes(makeDeps(dataDir, { rowFor }));

    expect((await invoke(handler, { method: "GET", path: "/api/usage/insights?from=2026-12-01" })).status).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage/insights?from=2026-12-01&to=2026-12-01&tz=Bad/Zone" })).status,
    ).toBe(400);

    const ok = await invoke(handler, {
      method: "GET",
      path: "/api/usage/insights?from=2026-12-01&to=2026-12-01&tz=UTC",
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(rowFor).toHaveBeenCalledWith(OWNER_AUTH);
  });

  it("lists and fetches trace detail while enforcing pagination, decode, timestamp, and visibility rules", async () => {
    const dataDir = makeTempDir();
    await appendUsage(dataDir, sampleRow({ threadId: "th-visible", turnId: "turn-vis" }));
    await appendUsage(dataDir, sampleRow({ threadId: "th-hidden", turnId: "turn-hid" }));
    await flushUsageLedger(dataDir);

    const handler = createUsageRoutes(
      makeDeps(dataDir, {
        canSee: () => (threadId) => threadId === "th-visible",
      }),
    );

    // Invalid pagination bounds on /api/usage/traces.
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage/traces?from=2026-12-01&to=2026-12-01&limit=0" })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage/traces?from=2026-12-01&to=2026-12-01&limit=999" })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, { method: "GET", path: "/api/usage/traces?from=2026-12-01&to=2026-12-01&offset=-1" })).status,
    ).toBe(400);

    // List only exposes visible threads.
    const list = await invoke(handler, {
      method: "GET",
      path: "/api/usage/traces?from=2026-12-01&to=2026-12-01&offset=0&limit=10",
    });
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const roots = (list.body as { roots: Array<{ id: string }> }).roots;
    expect(roots).toHaveLength(1);

    // Malformed percent-encoding and bad `at` parameter return 400.
    expect((await invoke(handler, { method: "GET", path: "/api/usage/traces/%E0%A4%A" })).status).toBe(400);
    expect((await invoke(handler, { method: "GET", path: "/api/usage/traces/abc?at=notms" })).status).toBe(400);

    // Unknown trace returns 404; known visible trace returns 200.
    const atMs = Date.parse("2026-12-01T10:00:00.000Z");
    expect((await invoke(handler, { method: "GET", path: `/api/usage/traces/missing?at=${atMs}` })).status).toBe(404);
    const detail = await invoke(handler, {
      method: "GET",
      path: `/api/usage/traces/${encodeURIComponent(roots[0]!.id)}?at=${atMs}`,
    });
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
  });
});

describe("createToolTimingRoute", () => {
  it("passes non-matching routes, validates payloads, redacts secrets, and records receipts", async () => {
    const receipts: Array<{ threadId: string; receipt: ToolReceipt }> = [];
    const handler = createToolTimingRoute(
      {
        receipt: (threadId, receipt) => {
          receipts.push({ threadId, receipt });
        },
      },
      "th-tool",
    );

    expect((await invoke(handler, { method: "GET", path: "/api/internal/tool-timing" })).passed).toBe(true);
    expect((await invoke(handler, { method: "POST", path: "/api/other" })).passed).toBe(true);

    // Oversized/unreadable body -> 400.
    expect(
      await invoke(handler, { method: "POST", path: "/api/internal/tool-timing", readBodyThrows: true }),
    ).toMatchObject({ status: 400, body: { error: "expected a small JSON body" } });

    const now = Date.now();
    // Invalid fields: missing name, reversed times, or out-of-skew timestamp.
    expect(
      (await invoke(handler, {
        method: "POST",
        path: "/api/internal/tool-timing",
        body: { name: "", startedAt: now - 10, endedAt: now, ok: true },
      })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, {
        method: "POST",
        path: "/api/internal/tool-timing",
        body: { name: "search", startedAt: now, endedAt: now - 5, ok: true },
      })).status,
    ).toBe(400);
    expect(
      (await invoke(handler, {
        method: "POST",
        path: "/api/internal/tool-timing",
        body: { name: "search", startedAt: now - 100 * 60 * 60_000, endedAt: now, ok: true },
      })).status,
    ).toBe(400);

    // Valid receipt records trimmed detail/error with secret redaction.
    const ok = await invoke(handler, {
      method: "POST",
      path: "/api/internal/tool-timing",
      body: {
        name: "github.list",
        startedAt: now - 50,
        endedAt: now,
        ok: false,
        detail: "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890",
        error: "  Bearer secret_token_1234567890123456  ",
      },
    });
    expect(ok).toMatchObject({ status: 200, body: { ok: true } });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.threadId).toBe("th-tool");
    expect(receipts[0]!.receipt).toMatchObject({
      name: "github.list",
      startedAt: now - 50,
      endedAt: now,
      ok: false,
    });
    expect(receipts[0]!.receipt.detail).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890");
    expect(receipts[0]!.receipt.error).toBeDefined();
  });
});
