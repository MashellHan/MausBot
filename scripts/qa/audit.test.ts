import { describe, expect, it, vi } from "vitest";
import { auditMarker, auditSignature, classifyAuditScope, publishDailyAudit, scanCodebaseFindings } from "./audit.mjs";

describe("proactive QA audit", () => {
  it("classifies scopes and owners across fork subsystems", () => {
    expect(classifyAuditScope("server/mini-apps/actions.ts")).toEqual({ scope: "mini-apps", owner: "front" });
    expect(classifyAuditScope("src/lib/pwa-cache.ts")).toEqual({ scope: "pwa", owner: "front" });
    expect(classifyAuditScope("server/memory-graph.ts")).toEqual({ scope: "memory", owner: "back" });
    expect(classifyAuditScope("server/drivers/antigravity.ts")).toEqual({ scope: "drivers", owner: "back" });
    expect(classifyAuditScope("server/routes/tasks.ts")).toEqual({ scope: "global", owner: "back" });
  });

  it("detects bare fetch calls, unguarded JSON.parse, silent catch clusters, and untested hot modules", () => {
    const files: Record<string, string> = {
      "server/routes/sample.ts": [
        "export async function run(raw: string) {",
        "  const res = await fetch('https://example.com/api');",
        "  const data = JSON.parse(raw);",
        "  try { a(); } catch {}",
        "  try { b(); } catch {}",
        "  return { res, data };",
        "}",
      ].join("\n"),
      "server/mini-apps/big.ts": Array.from({ length: 180 }, (_, i) => `export const v${i} = ${i};`).join("\n"),
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: Object.keys(files),
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.map((f) => f.rule)).toEqual([
      "fetch-no-timeout",
      "unguarded-json-parse",
      "silent-catch-cluster",
      "untested-hot-module",
    ]);
    expect(findings[0]).toMatchObject({ priority: "p1", file: "server/routes/sample.ts", line: 2 });
    expect(findings[1]).toMatchObject({ priority: "p1", file: "server/routes/sample.ts" });
    expect(findings[2]).toMatchObject({ priority: "p2", file: "server/routes/sample.ts" });
    expect(findings[3]).toMatchObject({ priority: "p2", scope: "mini-apps", file: "server/mini-apps/big.ts" });
  });

  it("keeps fetch-no-timeout dedup keys stable when blank lines are inserted above the call", () => {
    const base = [
      "export async function run() {",
      "  return await fetch('https://example.com/api');",
      "}",
    ].join("\n");
    const shifted = `\n\n\n${base}`;
    const first = scanCodebaseFindings({
      allFiles: ["server/routes/sample.ts"],
      recentFiles: [],
      readText: () => base,
      fileExists: () => true,
    });
    const second = scanCodebaseFindings({
      allFiles: ["server/routes/sample.ts"],
      recentFiles: [],
      readText: () => shifted,
      fileExists: () => true,
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].line).toBe(first[0].line + 3);
    expect(second[0].key).toBe(first[0].key);
  });

  it("publishes deduplicated audit issues up to the daily floor without refiling existing keys", async () => {
    const now = Date.parse("2026-11-30T13:00:00Z");
    const existingKey = auditSignature("fetch-no-timeout", "server/a.ts:10");
    const posted: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?state=all&labels=qa:audit")) {
        return [{ number: 10, state: "open", created_at: "2026-11-29T00:00:00Z", labels: [{ name: "qa:audit" }], body: auditMarker(existingKey) }];
      }
      if (path.startsWith("/issues?state=open&labels=qa")) {
        return [{ number: 11, state: "open", created_at: "2026-11-30T03:55:00Z", labels: [{ name: "qa" }], body: "" }];
      }
      if (path === "/issues" && options.method === "POST") {
        const created = { number: 20 + posted.length, html_url: `https://github.com/example/r/issues/${20 + posted.length}`, ...options.body };
        posted.push(created);
        return created;
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    const findings = [
      { key: existingKey, rule: "fetch-no-timeout", priority: "p1", scope: "global", owner: "back", file: "server/a.ts", line: 10, title: "A", summary: "s", next: "n", snippet: "" },
      { key: auditSignature("unguarded-json-parse", "server/b.ts"), rule: "unguarded-json-parse", priority: "p1", scope: "mini-apps", owner: "front", file: "server/b.ts", line: 5, title: "B", summary: "s", next: "n", snippet: "" },
      { key: auditSignature("untested-hot-module", "server/c.ts"), rule: "untested-hot-module", priority: "p2", scope: "memory", owner: "back", file: "server/c.ts", line: 1, title: "C", summary: "s", next: "n", snippet: "" },
    ];
    const result = await publishDailyAudit({ api, sha: "a".repeat(40), now, minDailyIssues: 3, findings });
    expect(result.needed).toBe(2);
    expect(result.created).toHaveLength(2);
    expect(result.skippedCount).toBe(1);
    expect(posted[0].labels).toEqual(["qa:audit", "qa:p1", "qa:scope:mini-apps", "owner:front", "qa:untriaged"]);
    expect(posted[1].labels).toEqual(["qa:audit", "qa:p2", "qa:scope:memory", "owner:back", "qa:untriaged"]);
  });
});
