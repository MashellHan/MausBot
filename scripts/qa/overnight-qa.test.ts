import { describe, expect, it, vi } from "vitest";
import {
  overnightSignature,
  parseOvernightArgs,
  publishOvernightIssues,
  summarizeOvernightReport,
} from "./overnight-qa.mjs";

describe("overnight QA runner", () => {
  it("parses CLI flags cleanly and rejects unknown options", () => {
    expect(parseOvernightArgs(["--publish-issues", "--skip-ui", "--dry-run"])).toMatchObject({
      publishIssues: true,
      skipUi: true,
      skipSecurity: false,
      skipAudit: false,
      dryRun: true,
    });
    expect(() => parseOvernightArgs(["--bogus"])).toThrow(/Unknown option/);
  });

  it("renders a readable markdown morning report with layers, failures, screenshots, and audit counts", () => {
    const md = summarizeOvernightReport({
      date: "2026-12-04",
      sha: "abcdef1234567890",
      branch: "main",
      startedAt: "2026-12-04T17:00:00Z",
      finishedAt: "2026-12-04T17:02:00Z",
      durationMs: 120_000,
      ok: false,
      layers: [
        { name: "Isolated Real-UI Journey", status: "FAIL", passed: 3, failed: 1, notes: "overflow on mobile" },
      ],
      failures: [
        { category: "ui-layout", severity: "p1", title: "Mobile overflow", detail: "overflow=12" },
      ],
      screenshots: [
        { name: "chat-mobile-pwa.png", path: "/tmp/chat-mobile-pwa.png", viewport: "390x844" },
      ],
      auditSummary: { total: 4, p1Count: 1, byRule: { "security-unsafe-html": 1, "ui-listener-leak": 3 } },
      publishedIssues: [{ number: 1900, title: "[Overnight QA] Mobile overflow", url: "https://example.test/1900" }],
    });
    expect(md).toContain("# Overnight QA Report (2026-12-04)");
    expect(md).toContain("FAILURES FOUND");
    expect(md).toContain("Mobile overflow");
    expect(md).toContain("chat-mobile-pwa.png");
    expect(md).toContain("`security-unsafe-html`: 1");
    expect(md).toContain("#1900");
  });

  it("deduplicates published overnight issues against already-open qa:overnight markers", async () => {
    const dupKey = overnightSignature("ui-layout", "mobile-pwa");
    const freshKey = overnightSignature("ui-console", "TypeError");
    const posted: Array<Record<string, unknown>> = [];
    const api = vi.fn(async (path: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
      if (path.startsWith("/issues?state=open&labels=qa:overnight")) {
        return [{ number: 88, body: `<!-- mausbot-overnight-qa:${dupKey} -->` }];
      }
      if (path === "/issues" && opts.method === "POST") {
        posted.push(opts.body!);
        return { number: 89, html_url: "https://example.test/89", title: opts.body!.title };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const out = await publishOvernightIssues(
      [
        { category: "ui-layout", severity: "p1", key: dupKey, title: "Dup", detail: "d", scope: "pwa", owner: "front" },
        { category: "ui-console", severity: "p1", key: freshKey, title: "Console error", detail: "err", scope: "global", owner: "front" },
      ],
      { api, sha: "1234567890abcdef", at: "2026-12-04T18:00:00Z" },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ number: 89, key: freshKey });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.labels).toEqual(["qa:overnight", "qa:p1", "qa:scope:global", "owner:front", "qa:untriaged"]);
  });
});
