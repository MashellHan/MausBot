// Automated CI gate that checks PR effective size (files and lines) and requires
// an explicit `Split justification:` when thresholds are exceeded.
import { execFileSync } from "node:child_process";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_EFFECTIVE_LINES = 400;
export const MAX_EFFECTIVE_FILES = 15;

const EXCLUDED_LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);
const SPLIT_JUSTIFICATION_RE = /^[ \t]*(?:[-*][ \t]*)?split justification[ \t]*:[ \t]*(\S.*)$/im;

/** Returns true for generated/mechanical/bulk files excluded from effective PR size counts. */
export function isExcludedFromPrSize(rawPath) {
  const file = String(rawPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (EXCLUDED_LOCKFILES.has(file) || EXCLUDED_LOCKFILES.has(basename(file))) return true;
  if (file === ".agents/team/upstream-sync-state.json") return true;
  if (file === "src/locales/source-hashes.json") return true;
  if (/^src\/locales\/[^/]+\.json$/.test(file) && file !== "src/locales/en.json") return true;
  if (file.endsWith(".snap") || /golden/i.test(file)) return true;
  return false;
}

/** Parses `git diff --numstat --no-renames` output into structured per-file entries. */
export function parseNumstat(output) {
  const entries = [];
  for (const rawLine of String(output ?? "").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...rest] = parts;
    const file = rest.join("\t").trim();
    if (!file) continue;
    const binary = addedRaw === "-" || deletedRaw === "-";
    const additions = binary ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    entries.push({ file, additions, deletions, binary });
  }
  return entries;
}

/** Extracts a non-empty `Split justification: <reason>` line from a PR body, or null if absent/empty. */
export function extractSplitJustification(prBody) {
  if (typeof prBody !== "string" || !prBody) return null;
  const match = SPLIT_JUSTIFICATION_RE.exec(prBody);
  const reason = match?.[1]?.trim() ?? "";
  return reason.length > 0 ? reason : null;
}

export function evaluatePrSize({
  entries,
  prBody,
  maxLines = MAX_EFFECTIVE_LINES,
  maxFiles = MAX_EFFECTIVE_FILES,
}) {
  let effectiveFiles = 0;
  let effectiveLines = 0;
  let excludedCount = 0;

  for (const entry of entries) {
    if (isExcludedFromPrSize(entry.file)) {
      excludedCount += 1;
      continue;
    }
    effectiveFiles += 1;
    effectiveLines += entry.additions + entry.deletions;
  }

  const exceeded = effectiveLines > maxLines || effectiveFiles > maxFiles;
  const justification = exceeded ? extractSplitJustification(prBody) : null;
  const ok = !exceeded || justification !== null;
  return {
    ok,
    exceeded,
    effectiveFiles,
    effectiveLines,
    excludedCount,
    justification,
  };
}

function main() {
  const baseSha = process.env.PR_BASE_SHA?.trim();
  if (!baseSha) {
    console.log("pr-size: skipped (PR_BASE_SHA not set)");
    return;
  }
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const raw = execFileSync("git", ["diff", "--numstat", "--no-renames", baseSha, "HEAD"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const result = evaluatePrSize({
    entries: parseNumstat(raw),
    prBody: process.env.PR_BODY ?? "",
  });

  const stats = `${result.effectiveFiles} effective files (max ${MAX_EFFECTIVE_FILES}), ${result.effectiveLines} effective lines (max ${MAX_EFFECTIVE_LINES}), ${result.excludedCount} excluded`;
  if (!result.exceeded) {
    console.log(`pr-size: PASS — ${stats}`);
    return;
  }
  if (result.ok) {
    console.log(`pr-size: PASS with Split justification — ${stats}`);
    console.log(`pr-size: Split justification: ${result.justification}`);
    return;
  }
  console.error(`pr-size: FAIL — ${stats}`);
  console.error(
    "This PR exceeds the atomic size threshold. Split it into smaller focused PRs, or add a non-empty `Split justification: <reason>` line to the PR description.",
  );
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
