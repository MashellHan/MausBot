import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { auditUpstreamRange, classifyUpstreamCommit, LEDGER_RELATIVE_PATH, readLedger } from "./upstream-sync-audit.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

  it("never downgrades mixed whitelist-subject commits touching critical files to skippable", () => {
    const mixedSkillBurger = classifyUpstreamCommit({
      sha: "2222222222222222222222222222222222222222",
      date: "2026-11-25",
      subject: "feat(skill-burger): add Skill Burger tool gating",
      files: [
        "server/skill-burger/index.ts",
        "server/request-auth.ts",
        "server/bot-box/env.ts",
        "server/drivers/agents-call.ts",
      ],
      missingInTarget: ["server/skill-burger/index.ts", "server/bot-box/env.ts"],
    });
    expect(mixedSkillBurger.tier).toBe("critical");
    expect(mixedSkillBurger.skipAllowed).toBe(false);
    expect(mixedSkillBurger.criticalFiles).toEqual([
      "server/request-auth.ts",
      "server/bot-box/env.ts",
      "server/drivers/agents-call.ts",
    ]);
    expect(mixedSkillBurger.prerequisiteGap).toBe(true);
    expect(mixedSkillBurger.missingCriticalFiles).toEqual(["server/bot-box/env.ts"]);

    const mixedModelGo = classifyUpstreamCommit({
      sha: "3333333333333333333333333333333333333333",
      date: "2026-11-25",
      subject: "fix(modelgo): guard auth header handling",
      files: ["server/request-auth.ts"],
      missingInTarget: [],
    });
    expect(mixedModelGo.tier).toBe("critical");
    expect(mixedModelGo.skipAllowed).toBe(false);
  });

  it("ignores deleted critical files for prerequisite gaps and resolves commit objects", () => {
    const repo = mkdtempSync(join(tmpdir(), "omb-sync-audit-"));
    tempDirs.push(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("config", "user.name", "Audit Test");
    git("config", "user.email", "audit@example.com");

    mkdirSync(join(repo, "server/drivers"), { recursive: true });
    writeFileSync(join(repo, "server/drivers/legacy-antigravity.ts"), "export const v = 1;\n");
    writeFileSync(join(repo, "README.md"), "base\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    git("checkout", "--quiet", "-b", "fork");
    git("rm", "--quiet", "server/drivers/legacy-antigravity.ts");
    git("commit", "--quiet", "-m", "fork already removed legacy file");

    git("checkout", "--quiet", "-b", "upstream", baseSha);
    git("rm", "--quiet", "server/drivers/legacy-antigravity.ts");
    git("commit", "--quiet", "-m", "chore: remove obsolete driver file");
    const upstreamSha = git("rev-parse", "HEAD");

    const report = auditUpstreamRange({
      repoRoot: repo,
      fromSha: baseSha,
      toSha: upstreamSha,
      targetRef: "fork",
    });
    expect(report.totalFirstParent).toBe(1);
    expect(report.counts.prerequisiteGaps).toBe(0);
    expect(report.commits[0]?.fileCount).toBe(0);

    const treeSha = git("rev-parse", `${baseSha}^{tree}`);
    expect(() => auditUpstreamRange({ repoRoot: repo, fromSha: treeSha, toSha: upstreamSha, targetRef: "fork" })).toThrow();
    expect(() => auditUpstreamRange({ repoRoot: repo, fromSha: upstreamSha, toSha: baseSha, targetRef: "fork" })).toThrow(/not an ancestor/);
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
