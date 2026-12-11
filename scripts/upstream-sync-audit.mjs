#!/usr/bin/env node
// Machine-checkable upstream sync audit tool: verifies watermark continuity,
// classifies every un-synced upstream first-parent commit into risk tiers,
// detects missing prerequisite files in the fork, and prevents silent skips or
// half-ports of driver/MCP/security/runtime fixes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LEDGER_RELATIVE_PATH = ".agents/team/upstream-sync-state.json";

/** File path patterns that must NEVER be silently skipped during upstream sync. */
export const CRITICAL_PATH_PATTERNS = [
  /^server\/drivers\/antigravity/,
  /^server\/drivers\/acp\//,
  /^server\/drivers\/claude/,
  /^server\/drivers\/codex/,
  /^server\/drivers\/gemini/,
  /^server\/drivers\/agents-/,
  /^server\/drivers\/own-mcp-/,
  /^server\/drivers\/session-tool-budget/,
  /^server\/drivers\/turn-mcp/,
  /^server\/tool-schema-profile/,
  /^server\/tool-list-/,
  /^server\/tool-count-limit/,
  /^server\/advertised-schema/,
  /^server\/mcp-/,
  /^server\/harness-mcp-/,
  /^server\/connector-proxy/,
  /^server\/routine/,
  /^server\/safety-floor/,
  /^server\/request-auth/,
  /^server\/bot-box\//,
  /^server\/security/,
  /^server\/backup/,
  /^electron\/capabilities/,
];

/** Commit subjects that are safe to skip without Lead approval. */
export const SKIP_WHITELIST_PATTERNS = [
  /^chore\(release\):\s*bump version\b/i,
  /^chore\(announcements\):\s*add the .+ release card\b/i,
  /\brelease-card\/v\d/i,
  /\b(?:modelgo|skill burger|skill-burger)\b/i,
];

/** Path prefixes corresponding to excluded upstream-only products. */
export const EXCLUDED_PRODUCT_PREFIXES = [
  "server/boat-",
  "server/skill-burger/",
  "src/locales/th.json",
  "announcements/",
  "docs/announcements/",
];

export function parseArgs(argv) {
  let repoRoot = process.cwd();
  let upstreamRef = "upstream/main";
  let targetRef = "HEAD";
  let fromSha = null;
  let toSha = null;
  let json = false;
  let strict = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) repoRoot = resolve(argv[++i]);
    else if (arg === "--upstream" && argv[i + 1]) upstreamRef = argv[++i];
    else if (arg === "--target" && argv[i + 1]) targetRef = argv[++i];
    else if (arg === "--from" && argv[i + 1]) fromSha = argv[++i];
    else if (arg === "--to" && argv[i + 1]) toSha = argv[++i];
    else if (arg === "--json") json = true;
    else if (arg === "--strict") strict = true;
  }
  return { repoRoot, upstreamRef, targetRef, fromSha, toSha, json, strict };
}

export function readLedger(repoRoot) {
  const path = resolve(repoRoot, LEDGER_RELATIVE_PATH);
  if (!existsSync(path)) {
    throw new Error(`Upstream sync ledger missing: ${LEDGER_RELATIVE_PATH}`);
  }
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed?.schemaVersion !== 1 || typeof parsed.lastSyncedUpstreamSha !== "string" || !/^[0-9a-f]{40}$/i.test(parsed.lastSyncedUpstreamSha)) {
    throw new Error(`Invalid upstream sync ledger in ${LEDGER_RELATIVE_PATH}: lastSyncedUpstreamSha must be a 40-char hex SHA`);
  }
  return parsed;
}

export function classifyUpstreamCommit({ sha, date, subject, files, missingInTarget }) {
  const whitelistSubject = SKIP_WHITELIST_PATTERNS.some((pattern) => pattern.test(subject));
  const allExcluded = files.length > 0 && files.every((file) => EXCLUDED_PRODUCT_PREFIXES.some((prefix) => file.startsWith(prefix)));
  const criticalFiles = files.filter((file) => CRITICAL_PATH_PATTERNS.some((pattern) => pattern.test(file)));
  const missingCritical = missingInTarget.filter((file) => CRITICAL_PATH_PATTERNS.some((pattern) => pattern.test(file)));
  const subjectCritical = /\b(?:security|cve|ghsa|auth|antigravity|mcp|budget|schema|crash|leak|routine|automation|recovery|permission)\b/i.test(subject);

  let tier = "standard";
  let skipAllowed = false;
  if (criticalFiles.length > 0) {
    tier = "critical";
    skipAllowed = false;
  } else if (allExcluded || whitelistSubject) {
    tier = "skippable";
    skipAllowed = true;
  } else if (subjectCritical) {
    tier = "critical";
    skipAllowed = false;
  }

  return {
    sha,
    date,
    subject,
    tier,
    skipAllowed,
    fileCount: files.length,
    criticalFiles,
    missingCriticalFiles: missingCritical,
    prerequisiteGap: tier === "critical" && missingCritical.length > 0,
  };
}

function git(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

export function auditUpstreamRange({ repoRoot, fromSha, toSha, targetRef = "HEAD" }) {
  const resolvedFrom = git(repoRoot, ["rev-parse", "--verify", `${fromSha}^{commit}`]);
  const resolvedTo = git(repoRoot, ["rev-parse", "--verify", `${toSha}^{commit}`]);
  const isAncestor = (() => {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", resolvedFrom, resolvedTo], { cwd: repoRoot, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  if (!isAncestor) {
    throw new Error(`Watermark ${resolvedFrom} is not an ancestor of ${resolvedTo}`);
  }

  const targetFiles = new Set(git(repoRoot, ["ls-tree", "-r", "--name-only", targetRef]).split("\n").filter(Boolean));
  const logRaw = git(repoRoot, ["log", "--first-parent", "--reverse", "--format=%H%x1f%ad%x1f%s", "--date=short", `${resolvedFrom}..${resolvedTo}`]);
  const rows = logRaw ? logRaw.split("\n").filter(Boolean) : [];

  const commits = rows.map((line) => {
    const [sha, date, subject] = line.split("\x1f");
    const filesRaw = git(repoRoot, ["diff-tree", "--no-commit-id", "--name-only", "--diff-filter=ACMRT", "-r", "-m", "--first-parent", sha]);
    const files = filesRaw ? [...new Set(filesRaw.split("\n").filter(Boolean))] : [];
    const missingInTarget = files.filter((file) => !targetFiles.has(file) && !file.endsWith(".test.ts") && !file.endsWith(".test.mjs"));
    return classifyUpstreamCommit({ sha, date, subject, files, missingInTarget });
  });

  const critical = commits.filter((c) => c.tier === "critical");
  const prerequisiteGaps = critical.filter((c) => c.prerequisiteGap);
  const skippable = commits.filter((c) => c.tier === "skippable");
  const standard = commits.filter((c) => c.tier === "standard");

  return {
    fromSha: resolvedFrom,
    toSha: resolvedTo,
    totalFirstParent: commits.length,
    counts: {
      critical: critical.length,
      standard: standard.length,
      skippable: skippable.length,
      prerequisiteGaps: prerequisiteGaps.length,
    },
    commits,
  };
}

function formatReport(report, ledger) {
  const lines = [
    `Upstream Sync Audit (${report.fromSha.slice(0, 10)}..${report.toSha.slice(0, 10)})`,
    `Ledger tag: ${ledger.lastSyncedUpstreamTag ?? "unknown"} (${ledger.lastSyncedAt ?? "unknown"})`,
    `Total first-parent commits: ${report.totalFirstParent} | critical=${report.counts.critical}, standard=${report.counts.standard}, skippable=${report.counts.skippable}, prerequisite-gaps=${report.counts.prerequisiteGaps}`,
  ];
  if (report.counts.critical > 0) {
    lines.push("", "CRITICAL (must NOT be silently skipped):");
    for (const c of report.commits.filter((x) => x.tier === "critical")) {
      const gap = c.prerequisiteGap ? ` [PREREQ-GAP: ${c.missingCriticalFiles.slice(0, 4).join(", ")}]` : "";
      lines.push(`  - ${c.sha.slice(0, 10)} ${c.date} ${c.subject}${gap}`);
    }
  }
  if (report.counts.standard > 0) {
    lines.push("", "STANDARD (review & classify):");
    for (const c of report.commits.filter((x) => x.tier === "standard").slice(0, 30)) {
      lines.push(`  - ${c.sha.slice(0, 10)} ${c.date} ${c.subject}`);
    }
    if (report.counts.standard > 30) lines.push(`  ... and ${report.counts.standard - 30} more standard commits`);
  }
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const ledger = readLedger(args.repoRoot);
    const fromSha = args.fromSha ?? ledger.lastSyncedUpstreamSha;
    const toSha = args.toSha ?? args.upstreamRef;
    const report = auditUpstreamRange({ repoRoot: args.repoRoot, fromSha, toSha, targetRef: args.targetRef });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatReport(report, ledger));
    if (args.strict && report.counts.critical > 0) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
