import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { classifyUpstreamCommit, LEDGER_RELATIVE_PATH, readLedger } from "./upstream-sync-audit.mjs";

const ROOT = resolve(new URL("..", import.meta.url).pathname);

describe("upstream sync ledger and audit guard", () => {
  it("keeps .agents/team/upstream-sync-state.json valid and well-structured", () => {
    const ledger = readLedger(ROOT);
    expect(ledger.schemaVersion).toBe(1);
    expect(ledger.upstreamRepo).toBe("milind-soni/OpenMausBot");
    expect(ledger.lastSyncedUpstreamSha).toMatch(/^[0-9a-f]{40}$/i);
    expect(Array.isArray(ledger.lastSyncPrs)).toBe(true);
    expect(Array.isArray(ledger.skipRules?.forbiddenSilentSkip)).toBe(true);
    expect(ledger.skipRules.forbiddenSilentSkip.length).toBeGreaterThanOrEqual(4);
    expect(ledger.historicalGapBackfill?.range).toMatch(/^[0-9a-f]{40}\.\.[0-9a-f]{40}$/i);
  });

  it("never marks Antigravity/MCP/driver/security commits as skippable and flags missing prerequisites", () => {
    const result = classifyUpstreamCommit({
      sha: "09a4d73cb8f659c0fb9fd4d9b9a9ff2f6df9636a",
      date: "2026-11-26",
      subject: "Antigravity CLI: fit OpenMausBot's own tools under the CLI's size budget",
      files: ["server/tool-list-budget.ts", "server/drivers/own-mcp-session-budget.ts", "server/drivers/agents-mcp.ts"],
      missingInTarget: ["server/tool-list-budget.ts", "server/drivers/own-mcp-session-budget.ts"],
    });
    expect(result.tier).toBe("critical");
    expect(result.skipAllowed).toBe(false);
    expect(result.prerequisiteGap).toBe(true);
    expect(result.missingCriticalFiles).toEqual(["server/tool-list-budget.ts", "server/drivers/own-mcp-session-budget.ts"]);
  });

  it("allows release bumps and excluded upstream-only products to be classified skippable", () => {
    const release = classifyUpstreamCommit({
      sha: "8017cc84de000000000000000000000000000000",
      date: "2026-12-01",
      subject: "chore(release): bump version to 0.1.192",
      files: ["package.json"],
      missingInTarget: [],
    });
    expect(release.tier).toBe("skippable");
    expect(release.skipAllowed).toBe(true);

    const excluded = classifyUpstreamCommit({
      sha: "1111111111111111111111111111111111111111",
      date: "2026-12-01",
      subject: "feat(boat): update sign-in flow",
      files: ["server/boat-sign-in.ts", "src/locales/th.json"],
      missingInTarget: ["server/boat-sign-in.ts", "src/locales/th.json"],
    });
    expect(excluded.tier).toBe("skippable");
    expect(excluded.skipAllowed).toBe(true);
  });

  it("verifies runtime anti-half-port invariant: gemini schema profile is actively wired in agents-mcp", () => {
    const agentsMcp = readFileSync(resolve(ROOT, "server/drivers/agents-mcp.ts"), "utf8");
    const agentsMcpEnv = readFileSync(resolve(ROOT, "server/drivers/agents-mcp-env.ts"), "utf8");
    const schemaProfile = readFileSync(resolve(ROOT, "server/tool-schema-profile.ts"), "utf8");
    expect(agentsMcpEnv).toContain("TOOL_SCHEMA_PROFILE_ENV");
    expect(agentsMcp).toContain("toolSchemaProfileFromEnv");
    expect(schemaProfile).toMatch(/gemini:\s*\{/);
    expect(readFileSync(resolve(ROOT, LEDGER_RELATIVE_PATH), "utf8")).toContain("lastSyncedUpstreamSha");
  });
});
