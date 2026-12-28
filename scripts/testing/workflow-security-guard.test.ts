import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { auditWorkflowFiles } from "./workflow-security-guard.ts";

describe("workflow security guard", () => {
  it("enforces 100% 40-hex Full-SHA pinning and persist-credentials: false across all repo workflows", () => {
    expect(auditWorkflowFiles()).toEqual([]);
  });

  it("rejects unpinned tag refs, commented-out persist-credentials, and supports named checkout steps", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-wf-guard-"));
    try {
      writeFileSync(
        join(dir, "sample.yml"),
        [
          "name: Sample",
          "on: push",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-24.04",
          "    steps:",
          "      - uses: actions/checkout@v4",
          "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
          "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
          "        with:",
          "          # persist-credentials: false",
          "          fetch-depth: 1",
          "      - name: Named checkout without persist-credentials",
          "        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
          "      - name: Named checkout with persist-credentials",
          "        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
          "        with:",
          "          persist-credentials: false # inline comment allowed",
          "      - uses: ./local/action",
        ].join("\n"),
      );
      const findings = auditWorkflowFiles(dir);
      expect(findings).toEqual([
        expect.objectContaining({ file: "sample.yml", line: 7, rule: "full-sha-pin" }),
        expect.objectContaining({ file: "sample.yml", line: 7, rule: "persist-credentials" }),
        expect.objectContaining({ file: "sample.yml", line: 8, rule: "persist-credentials" }),
        expect.objectContaining({ file: "sample.yml", line: 9, rule: "persist-credentials" }),
        expect.objectContaining({ file: "sample.yml", line: 14, rule: "persist-credentials" }),
      ]);
    } finally {
      removeTempDir(dir);
    }
  });
});
