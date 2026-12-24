import { describe, expect, it } from "vitest";
import {
  NUMERIC_DASHBOARD_COLUMNS,
  SIGNPOST_CONSOLE_BASE_URL,
  SIGNPOST_DASHBOARD_COLUMNS,
  SIGNPOST_DASHBOARD_SCHEMA,
  SIGNPOST_DASHBOARD_TABLE,
  SIGNPOST_DEFAULT_LOCAL_DIR,
  SIGNPOST_MINI_APP_SLUG,
  parseDashboardTsv,
  parseJsonOutput,
  parseSignpostPostRequest,
  sanitizeCheckOutcome,
  sanitizeConnection,
  sanitizeNotification,
  sanitizePendingTask,
  sanitizeSignpostHint,
} from "./signpost-contract.ts";

function expectAppError(fn: () => unknown, status: number, code: string): void {
  try {
    fn();
    expect.unreachable(`Expected error (${status}, ${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status, code });
  }
}

describe("signpost-contract constants and parseSignpostPostRequest", () => {
  it("exposes expected contract constants and accepts every valid op variant", () => {
    expect([SIGNPOST_MINI_APP_SLUG, SIGNPOST_DASHBOARD_SCHEMA, SIGNPOST_DASHBOARD_TABLE, SIGNPOST_CONSOLE_BASE_URL]).toEqual([
      "signpost",
      "main",
      "signpost_dashboard_v1",
      "http://127.0.0.1:4389",
    ]);
    expect(SIGNPOST_DEFAULT_LOCAL_DIR).toContain("signpost-local");
    expect(parseSignpostPostRequest({ op: "sync" })).toEqual({ op: "sync" });
    expect(parseSignpostPostRequest({ op: "check", connectionId: "conn.gh:1", accountNo: "4", mode: "renew" }))
      .toEqual({ op: "check", connectionId: "conn.gh:1", accountNo: 4, mode: "renew" });
    expect(parseSignpostPostRequest({ op: "probe-local-cli", platform: "all" }))
      .toEqual({ op: "probe-local-cli", platform: "all" });
    expect(parseSignpostPostRequest({
      op: "connect",
      platform: "github",
      adapter: "github-gh",
      label: "Work GH",
      expectedLogin: "octocat",
      testRepo: "octo/repo",
      org: "octo",
      autoRenew: true,
      renewLeadSeconds: 60,
      subject: "gh:user1",
    })).toMatchObject({ op: "connect", platform: "github", adapter: "github-gh", renewLeadSeconds: 60 });
    expect(parseSignpostPostRequest({ op: "connect", platform: "microsoft", adapter: "official-client" }))
      .toEqual({ op: "connect", platform: "microsoft", adapter: "official-client" });
    expect(parseSignpostPostRequest({ op: "connect", platform: "custom", adapter: "official-client", clientKind: "az" }))
      .toEqual({ op: "connect", platform: "custom", adapter: "official-client", clientKind: "az" });
    expect(parseSignpostPostRequest({ op: "disable", platform: "github", note: "Paused" })).toEqual({ op: "disable", platform: "github", note: "Paused" });
    expect(parseSignpostPostRequest({ op: "remove", connectionId: "conn-1" })).toEqual({ op: "remove", connectionId: "conn-1" });
    expect(parseSignpostPostRequest({ op: "dismiss-notification", notificationId: "notif_1" })).toEqual({ op: "dismiss-notification", notificationId: "notif_1" });
    expect(parseSignpostPostRequest({ op: "ensure-console", openBrowser: true, path: "/approve/task_1234" }))
      .toEqual({ op: "ensure-console", openBrowser: true, path: "/approve/task_1234" });
    expect(parseSignpostPostRequest({ op: "ensure-console", path: "/" })).toEqual({ op: "ensure-console", path: "/" });
  });

  it("rejects non-objects, unknown ops, extra strict keys, invalid fields, and missing targets", () => {
    for (const bad of [null, undefined, [], "sync", 42]) {
      expectAppError(() => parseSignpostPostRequest(bad), 400, "signpost_invalid_request");
    }
    const invalidPayloads: unknown[] = [
      {},
      { op: "unknown" },
      { op: "sync", extra: true },
      { op: "check", platform: "github", accountNo: 0 },
      { op: "check", platform: "github", accountNo: 10000 },
      { op: "check", platform: "github", mode: "bad" },
      { op: "connect", platform: "Bad!", adapter: "manual" },
      { op: "connect", platform: "github", adapter: "github-gh", testRepo: "noslash" },
      { op: "connect", platform: "github", adapter: "github-gh", renewLeadSeconds: 59 },
      { op: "connect", platform: "github", adapter: "official-client" },
      { op: "dismiss-notification", notificationId: "-bad" },
      { op: "ensure-console", path: "https://evil.test/approve/abcd" },
      { op: "ensure-console", path: "/admin" },
    ];
    for (const payload of invalidPayloads) expectAppError(() => parseSignpostPostRequest(payload), 400, "signpost_invalid_request");
    for (const op of ["check", "disable", "remove"] as const) expectAppError(() => parseSignpostPostRequest({ op }), 400, "signpost_missing_target");
  });

  it("rejects forbidden secret keys and credential values recursively", () => {
    expectAppError(() => parseSignpostPostRequest({ op: "sync", token: "abc" }), 400, "signpost_secret_forbidden");
    expectAppError(() => parseSignpostPostRequest({ op: "sync", nested: [{ api_key: "abc" }] }), 400, "signpost_secret_forbidden");
    expectAppError(() => parseSignpostPostRequest({ op: "disable", platform: "github", note: "ghp_1234567890abcdef1234" }), 400, "signpost_secret_forbidden");
    expectAppError(() => parseSignpostPostRequest({ op: "disable", platform: "github", note: "Bearer supersecret123" }), 400, "signpost_secret_forbidden");
  });
});

describe("sanitizeSignpostHint, parseDashboardTsv, and parseJsonOutput", () => {
  it("sanitizes hints by collapsing control whitespace, masking emails/secrets, and truncating at maxChars", () => {
    expect(sanitizeSignpostHint("")).toBe("");
    expect(sanitizeSignpostHint(" \r\n\t  ")).toBe("");
    const cleaned = sanitizeSignpostHint("  user:\talice@example.com\r\nand  a@b.co\nwith ghp_1234567890abcdef123456  ");
    expect(cleaned).toContain("al***@example.com");
    expect(cleaned).toContain("a*@b.co");
    expect(cleaned).not.toContain("ghp_1234567890abcdef123456");
    expect(cleaned).not.toMatch(/[\r\n\t]|\s{2,}/);
    expect(sanitizeSignpostHint("exact", 5)).toBe("exact");
    expect(sanitizeSignpostHint("exceeds", 6)).toBe("excee…");
  });

  it("parses dashboard TSV against 17-column contract and rejects malformed inputs", () => {
    expect(parseDashboardTsv("")).toEqual([]);
    expect(parseDashboardTsv("\n\r\n")).toEqual([]);
    const header = SIGNPOST_DASHBOARD_COLUMNS.join("\t");
    const cells = SIGNPOST_DASHBOARD_COLUMNS.map((col) => {
      if (col === "pending") return "3.9";
      if (col === "waiting") return "-2";
      if (col === "running") return "NaN";
      if (col === "unknown_result") return "Infinity";
      if (col === "completed") return "";
      if (col === "alerts") return "abc";
      return `val_${col}`;
    }).join("\t");
    const [row] = parseDashboardTsv(`${header}\r\n${cells}\r\n`);
    for (const col of SIGNPOST_DASHBOARD_COLUMNS) {
      if (!NUMERIC_DASHBOARD_COLUMNS.has(col)) expect(row![col]).toBe(`val_${col}`);
    }
    expect(row).toMatchObject({ pending: 3, waiting: 0, running: 0, unknown_result: 0, completed: 0, alerts: 0 });
    expectAppError(() => parseDashboardTsv("   "), 502, "signpost_tsv_invalid");
    expectAppError(() => parseDashboardTsv("wrong\theader"), 502, "signpost_tsv_invalid");
    expectAppError(() => parseDashboardTsv(`${header}\nrow_only\ttoo_short`), 502, "signpost_tsv_invalid");
  });

  it("parses pure JSON objects and returns null on noisy stdout, arrays, primitives, or invalid JSON", () => {
    expect(parseJsonOutput(' \n{"ok":true,"count":2}\t ')).toEqual({ ok: true, count: 2 });
    for (const bad of ["", "   \n  ", 'prefix {"ok":true} suffix', "[1, 2, 3]", "123", '"text"', "null", "{bad json"]) {
      expect(parseJsonOutput(bad)).toBeNull();
    }
  });
});

describe("signpost entity sanitizers", () => {
  it("sanitizes connections and pending tasks with strict required-field and range checks", () => {
    expect(sanitizeConnection(null)).toBeNull();
    expect(sanitizeConnection([])).toBeNull();
    expect(sanitizeConnection({ id: "c1" })).toBeNull();
    expect(sanitizeConnection({ id: "c1", platformId: "github", connectionState: "removed" })).toBeNull();
    expect(sanitizeConnection({ id: "c1", platformId: "github", accountNo: -1, autoRenewEnabled: "yes" })).toEqual({
      id: "c1",
      platformId: "github",
      accountNo: 0,
      connectionState: "unknown",
      healthStatus: "unchecked",
      adapterId: "manual",
      renewalState: "unsupported",
      autoRenewEnabled: false,
    });
    expect(sanitizeConnection({ id: "c2", platformId: "github", accountNo: 2, connectionState: "enabled", healthStatus: "verified", adapterId: "github-gh", renewalState: "managed", autoRenewEnabled: true }))
      .toMatchObject({ accountNo: 2, autoRenewEnabled: true, adapterId: "github-gh" });

    expect(sanitizePendingTask(null)).toBeNull();
    expect(sanitizePendingTask({ id: "bad" })).toBeNull();
    expect(sanitizePendingTask({ id: "bad id!" })).toBeNull();
    expect(sanitizePendingTask({ id: "task_1234", accountNo: 0, platformId: 12 })).toEqual({
      id: "task_1234",
      platformId: "",
      connectionId: null,
      accountNo: null,
      status: "paused_pending_approval",
      expiresAt: null,
      approvalUrl: `${SIGNPOST_CONSOLE_BASE_URL}/approve/task_1234`,
    });
    expect(sanitizePendingTask({ id: "task_ab_1", platformId: "github", connectionId: "c1", accountNo: 3, status: "waiting", expiresAt: "2026-12-25T00:00:00Z" }))
      .toMatchObject({ accountNo: 3, connectionId: "c1", status: "waiting" });
  });

  it("sanitizes notifications and check outcomes while scrubbing secrets and preserving durationMs", () => {
    expect(sanitizeNotification(null)).toBeNull();
    expect(sanitizeNotification({})).toBeNull();
    const note = sanitizeNotification({
      id: "n1",
      title: "Login failed for alice@example.com with sk-1234567890abcdef12",
      nextStep: "Run\ncheck\tnow",
      occurredCount: -5,
      affectedTaskCount: "bad",
    });
    expect(note).toMatchObject({ id: "n1", title: expect.stringContaining("al***@example.com"), nextStep: "Run check now", occurredCount: 0, affectedTaskCount: 0 });
    expect(note?.title).not.toContain("sk-1234567890abcdef12");

    const outcome = sanitizeCheckOutcome({
      ok: true,
      connection: { id: "c1", platformId: "github", lastResultNote: "Checked bob@example.com with token=mysecret123" },
    }, 145);
    expect(outcome).toMatchObject({ ok: true, reasonCode: "verified", durationMs: 145, detail: expect.stringContaining("bo***@example.com"), connection: { id: "c1", platformId: "github" } });
    expect(String(outcome.detail)).not.toContain("mysecret123");
    expect(sanitizeCheckOutcome({ ok: false, connection: { id: "c1", platformId: "github", connectionState: "removed" } }, 12)).not.toHaveProperty("connection");
  });
});
