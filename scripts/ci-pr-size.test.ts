import { describe, expect, it } from "vitest";

import {
  evaluatePrSize,
  extractSplitException,
  isExcludedFromPrSize,
  MAX_EFFECTIVE_FILES,
  MAX_EFFECTIVE_LINES,
  parseNumstat,
} from "./ci-pr-size.mjs";

describe("isExcludedFromPrSize", () => {
  it("excludes lockfiles, non-English locales, source-hashes, goldens/snapshots, and upstream-sync-state", () => {
    for (const file of [
      "pnpm-lock.yaml",
      "relay/package-lock.json",
      "yarn.lock",
      "src/locales/zh.json",
      "src/locales/pt-br.json",
      "src/locales/source-hashes.json",
      "server/foo.test.ts.snap",
      "evals/goldens/case-1.json",
      "server/drivers/agents-catalog-goldens.json",
      ".agents/team/upstream-sync-state.json",
    ]) {
      expect(isExcludedFromPrSize(file), file).toBe(true);
    }
  });

  it("counts regular source, test, docs, and English locale files", () => {
    for (const file of [
      "src/locales/en.json",
      "server/index.ts",
      "scripts/ci-pr-size.mjs",
      "docs/ci.md",
    ]) {
      expect(isExcludedFromPrSize(file), file).toBe(false);
    }
  });
});

describe("parseNumstat", () => {
  it("parses additions, deletions, and binary files cleanly", () => {
    const parsed = parseNumstat([
      "12\t3\tserver/a.ts",
      "-\t-\tassets/logo.png",
      "0\t45\tsrc/old.ts",
    ].join("\n"));
    expect(parsed).toEqual([
      { file: "server/a.ts", additions: 12, deletions: 3, binary: false },
      { file: "assets/logo.png", additions: 0, deletions: 0, binary: true },
      { file: "src/old.ts", additions: 0, deletions: 45, binary: false },
    ]);
  });
});

describe("extractSplitException", () => {
  it("extracts non-empty Split-Exception lines case-insensitively and rejects empty ones", () => {
    expect(extractSplitException("Split-Exception: Single cohesive schema migration")).toBe("Single cohesive schema migration");
    expect(extractSplitException("- split-exception :  touches 16 callers of renamed symbol")).toBe("touches 16 callers of renamed symbol");
    expect(extractSplitException("Split-Exception:   \nOther text")).toBeNull();
    expect(extractSplitException("Split justification: legacy format")).toBeNull();
    expect(extractSplitException("No justification here")).toBeNull();
    expect(extractSplitException(null)).toBeNull();
  });
});

describe("evaluatePrSize", () => {
  it("passes when under effective file and line thresholds", () => {
    const result = evaluatePrSize({
      entries: [
        { file: "server/a.ts", additions: 120, deletions: 30, binary: false },
        { file: "server/a.test.ts", additions: 80, deletions: 10, binary: false },
      ],
      prBody: "",
    });
    expect(result).toEqual({
      ok: true,
      exceeded: false,
      effectiveFiles: 2,
      effectiveLines: 240,
      excludedCount: 0,
      justification: null,
    });
  });

  it("excludes mechanical/generated files from effective counts", () => {
    const result = evaluatePrSize({
      entries: [
        { file: "pnpm-lock.yaml", additions: 2000, deletions: 1500, binary: false },
        { file: "src/locales/zh.json", additions: 300, deletions: 0, binary: false },
        { file: "src/locales/ja.json", additions: 300, deletions: 0, binary: false },
        { file: "src/locales/source-hashes.json", additions: 500, deletions: 500, binary: false },
        { file: "server/foo.snap", additions: 400, deletions: 0, binary: false },
        { file: "server/drivers/agents-catalog-goldens.json", additions: 800, deletions: 0, binary: false },
        { file: ".agents/team/upstream-sync-state.json", additions: 100, deletions: 50, binary: false },
        { file: "src/locales/en.json", additions: 20, deletions: 5, binary: false },
      ],
      prBody: "",
    });
    expect(result).toEqual({
      ok: true,
      exceeded: false,
      effectiveFiles: 1,
      effectiveLines: 25,
      excludedCount: 7,
      justification: null,
    });
  });

  it("fails when effective lines exceed MAX_EFFECTIVE_LINES without Split-Exception", () => {
    const result = evaluatePrSize({
      entries: [{ file: "server/big.ts", additions: MAX_EFFECTIVE_LINES + 1, deletions: 0, binary: false }],
      prBody: "Just a big PR",
    });
    expect(result.ok).toBe(false);
    expect(result.exceeded).toBe(true);
    expect(result.effectiveLines).toBe(MAX_EFFECTIVE_LINES + 1);
    expect(result.justification).toBeNull();
  });

  it("fails when effective files exceed MAX_EFFECTIVE_FILES without Split-Exception", () => {
    const entries = Array.from({ length: MAX_EFFECTIVE_FILES + 1 }, (_, i) => ({
      file: `server/f${i}.ts`,
      additions: 1,
      deletions: 0,
      binary: false,
    }));
    const result = evaluatePrSize({ entries, prBody: "Split-Exception:   " });
    expect(result.ok).toBe(false);
    expect(result.exceeded).toBe(true);
    expect(result.effectiveFiles).toBe(MAX_EFFECTIVE_FILES + 1);
    expect(result.justification).toBeNull();
  });

  it("passes when thresholds are exceeded and a valid Split-Exception is provided", () => {
    const entries = Array.from({ length: MAX_EFFECTIVE_FILES + 2 }, (_, i) => ({
      file: `server/f${i}.ts`,
      additions: 30,
      deletions: 5,
      binary: false,
    }));
    const result = evaluatePrSize({
      entries,
      prBody: "Acceptance:\n- Rename shared helper across callers\nSplit-Exception: Mechanical rename across 17 callers must land atomically.",
    });
    expect(result.ok).toBe(true);
    expect(result.exceeded).toBe(true);
    expect(result.justification).toBe("Mechanical rename across 17 callers must land atomically.");
  });
});
