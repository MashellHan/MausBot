import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_USAGE_HISTORY_DAYS } from "../shared/local-usage-range.ts";
import { createLocalUsageMergedReader } from "./local-usage-merged.ts";

const tempDirs: string[] = [];

function makeTempFile(name = "merged.json"): string {
  const dir = mkdtempSync(join(tmpdir(), "local-usage-merged-test-"));
  tempDirs.push(dir);
  return join(dir, name);
}

const hash = (label: string) => createHash("sha256").update(label).digest("hex");

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("createLocalUsageMergedReader", () => {
  it("projects ready snapshots with windows, comparisons, overlaps, shared commits, and extended history", async () => {
    const file = makeTempFile();
    const asOfAt = "2026-06-15T08:00:00+08:00";
    const capturedAt = "2026-06-15T08:05:00+08:00";
    const nowMs = Date.parse("2026-06-15T08:10:00+08:00");

    const repoA = { id: hash("repo-a"), name: "org/repo-a" };
    const repoB = { id: hash("repo-b"), name: "org/repo-b" };
    const sharedCommit = hash("commit-shared");
    const uniqueToday = hash("commit-today");
    const earlierCommit = hash("commit-earlier");

    const snapshot = {
      version: 1,
      asOfAt,
      capturedAt,
      windowStartDay: "2026-01-01",
      sources: [
        {
          id: hash("src-work"),
          provider: "github",
          status: "ready",
          category: "work",
          capturedAt: asOfAt,
          startDay: "2026-01-01",
          items: [
            {
              key: hash("pr-1"),
              at: "2026-06-15T07:00:00+08:00",
              category: "work",
              repository: repoA,
              commits: [sharedCommit, uniqueToday],
            },
            {
              key: hash("pr-prev"),
              at: "2026-06-14T10:00:00+08:00",
              category: "work",
              repository: repoA,
              commits: [earlierCommit],
            },
          ],
        },
        {
          id: hash("src-personal"),
          provider: "ghe",
          status: "ready",
          category: "personal",
          capturedAt: asOfAt,
          startDay: "2026-01-01",
          items: [
            // Same PR key in another source with different category -> downgraded to unclassified.
            {
              key: hash("pr-1"),
              at: "2026-06-15T07:00:00+08:00",
              category: "personal",
              repository: repoA,
              commits: [sharedCommit, uniqueToday],
            },
            // Another PR on repoB sharing `sharedCommit` -> counted once globally, tracked in overlaps & sharedCommits.
            {
              key: hash("pr-2"),
              at: "2026-06-15T07:30:00+08:00",
              category: "personal",
              repository: repoB,
              commits: [sharedCommit],
            },
          ],
        },
      ],
    };

    writeFileSync(file, JSON.stringify(snapshot));
    const read = createLocalUsageMergedReader(file, () => nowMs);
    const result = await read();

    expect(result).toBeDefined();
    expect(result!.status).toBe("ready");
    expect(result!.timeZone).toBe("Asia/Shanghai");
    expect(result!.sourceCoverage).toEqual({ total: 2, ready: 2, partial: 0, stale: 0, unavailable: 0 });
    expect(result!.overlaps).toEqual({
      repeatedShas: 1,
      categoryConflicts: 1,
      dayConflicts: 0,
    });

    // 1-day window on 2026-06-15: 2 PRs (pr-1 unclassified, pr-2 personal), 2 unique commits globally.
    expect(result!.windows).not.toBeNull();
    const day1 = result!.windows!["1"];
    expect(day1.startDay).toBe("2026-06-15");
    expect(day1.endDay).toBe("2026-06-15");
    expect(day1.coverage).toBe("ready");
    expect(day1.prs).toBe(2);
    expect(day1.commits).toBe(2);
    expect(day1.categories.unclassified.prs).toBe(1);
    expect(day1.categories.personal.prs).toBe(1);
    expect(day1.categories.work.prs).toBe(0);
    // Previous 1-day period (2026-06-14) had 1 PR and 1 commit -> +100% change.
    expect(day1.comparison.prs).toBe(100);
    expect(day1.comparison.commits).toBe(100);
    // Repo A has 2 commits, Repo B has 1 commit (sharedCommit), global unique is 2 -> 1 sharedCommit.
    expect(day1.repositories.sharedCommits).toBe(1);
    expect(day1.repositories.rows.map((r) => r.name)).toEqual(["org/repo-a", "org/repo-b"]);

    expect(result!.trend).toHaveLength(30);
    expect(result!.history).toHaveLength(MAX_USAGE_HISTORY_DAYS);
    expect(result!.sixtyDayRepositories?.repositories.rows.every((r) => r.comparison.prs === null && r.comparison.commits === null)).toBe(true);
  });

  it("marks partial and stale snapshots accurately and falls back to lastGood as stale on subsequent read errors", async () => {
    const file = makeTempFile();
    const asOfAt = "2026-06-15T08:00:00+08:00";
    const capturedAt = "2026-06-15T08:00:00+08:00";
    let nowMs = Date.parse("2026-06-15T08:05:00+08:00");

    const partialSnapshot = {
      version: 1,
      asOfAt,
      capturedAt,
      windowStartDay: "2026-04-01",
      sources: [
        {
          id: hash("src-ready"),
          provider: "github",
          status: "ready",
          category: "work",
          capturedAt: asOfAt,
          items: [
            {
              key: hash("pr-partial"),
              at: "2026-06-15T07:00:00+08:00",
              category: "work",
              repository: { id: hash("repo-1"), name: "org/repo-1" },
              commits: [hash("c-1")],
            },
          ],
        },
        {
          id: hash("src-partial"),
          provider: "ado",
          status: "partial",
          category: "work",
          items: [],
        },
      ],
    };

    writeFileSync(file, JSON.stringify(partialSnapshot));
    const read = createLocalUsageMergedReader(file, () => nowMs);

    const first = await read();
    expect(first?.status).toBe("partial");
    // Partial coverage keeps exact prs/commits null while preserving knownPrs/knownCommits.
    expect(first?.windows?.["1"].coverage).toBe("partial");
    expect(first?.windows?.["1"].prs).toBeNull();
    expect(first?.windows?.["1"].knownPrs).toBe(1);
    expect(first?.windows?.["1"].commits).toBeNull();
    expect(first?.windows?.["1"].knownCommits).toBe(1);

    // Advance clock past 15 minutes -> same file reads as stale.
    nowMs = Date.parse("2026-06-15T08:20:00+08:00");
    const staleByClock = await read();
    expect(staleByClock?.status).toBe("stale");

    // Corrupt file -> falls back to lastGood with status forced to stale.
    writeFileSync(file, "{not-valid-json");
    const fallback = await read();
    expect(fallback?.status).toBe("stale");
    expect(fallback?.windows?.["1"].knownPrs).toBe(1);
  });

  it("returns unavailable without poisoning lastGood when all sources are unavailable", async () => {
    const file = makeTempFile();
    const asOfAt = "2026-06-15T08:00:00+08:00";
    const nowMs = Date.parse("2026-06-15T08:01:00+08:00");

    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        asOfAt,
        capturedAt: asOfAt,
        windowStartDay: "2026-04-01",
        sources: [
          {
            id: hash("src-unavail"),
            provider: "github",
            status: "unavailable",
            category: "work",
            items: [],
          },
        ],
      }),
    );

    const read = createLocalUsageMergedReader(file, () => nowMs);
    const unavailable = await read();
    expect(unavailable?.status).toBe("unavailable");
    expect(unavailable?.windows?.["1"].coverage).toBe("unavailable");

    // Because unavailable is not cached as lastGood, removing the file returns undefined.
    rmSync(file);
    expect(await read()).toBeUndefined();
  });

  it("rejects malformed snapshots (bad version, future asOf, duplicate sources, conflicting PRs, bad repo name)", async () => {
    const file = makeTempFile();
    const asOfAt = "2026-06-15T08:00:00+08:00";
    const nowMs = Date.parse("2026-06-15T08:01:00+08:00");
    const read = createLocalUsageMergedReader(file, () => nowMs);

    const baseSource = () => ({
      id: hash("src-1"),
      provider: "github",
      status: "ready",
      category: "work",
      capturedAt: asOfAt,
      items: [],
    });

    const invalidCases = [
      // Missing file handled first
      null,
      // Wrong version
      { version: 2, asOfAt, capturedAt: asOfAt, windowStartDay: "2026-04-01", sources: [baseSource()] },
      // Future asOfAt (> 5 min ahead of now)
      { version: 1, asOfAt: "2026-06-15T09:00:00+08:00", capturedAt: "2026-06-15T09:00:00+08:00", windowStartDay: "2026-04-01", sources: [baseSource()] },
      // Duplicate source IDs
      { version: 1, asOfAt, capturedAt: asOfAt, windowStartDay: "2026-04-01", sources: [baseSource(), baseSource()] },
      // Control character in repository name
      {
        version: 1,
        asOfAt,
        capturedAt: asOfAt,
        windowStartDay: "2026-04-01",
        sources: [
          {
            ...baseSource(),
            items: [
              {
                key: hash("pr-bad-repo"),
                at: "2026-06-15T07:00:00+08:00",
                category: "work",
                repository: { id: hash("r1"), name: "bad\u0007repo" },
                commits: [hash("c1")],
              },
            ],
          },
        ],
      },
      // Conflicting PR identity across two sources (different commit lists)
      {
        version: 1,
        asOfAt,
        capturedAt: asOfAt,
        windowStartDay: "2026-04-01",
        sources: [
          {
            ...baseSource(),
            items: [
              {
                key: hash("pr-conflict"),
                at: "2026-06-15T07:00:00+08:00",
                category: "work",
                repository: { id: hash("r1"), name: "org/r1" },
                commits: [hash("c1")],
              },
            ],
          },
          {
            ...baseSource(),
            id: hash("src-2"),
            items: [
              {
                key: hash("pr-conflict"),
                at: "2026-06-15T07:00:00+08:00",
                category: "work",
                repository: { id: hash("r1"), name: "org/r1" },
                commits: [hash("c2")],
              },
            ],
          },
        ],
      },
    ];

    for (const payload of invalidCases) {
      if (payload !== null) writeFileSync(file, JSON.stringify(payload));
      expect(await read()).toBeUndefined();
    }
  });

  it("caches unchanged merged files by stat, flips stale on clock/day rollover, and invalidates on rewrite", async () => {
    const file = makeTempFile(), asOfAt = "2026-06-15T23:55:00+08:00";
    let nowMs = Date.parse("2026-06-15T23:56:00+08:00");
    const makePayload = (prCount: number) => ({
      version: 1, asOfAt, capturedAt: asOfAt, windowStartDay: "2026-01-01",
      sources: [{
        id: hash("src-cache"), provider: "github", status: "ready", category: "work", capturedAt: asOfAt, startDay: "2026-01-01",
        items: Array.from({ length: prCount }, (_, idx) => ({
          key: hash(`cache-pr-${idx}`), at: "2026-06-15T10:00:00+08:00", category: "work",
          repository: { id: hash("repo-cache"), name: "org/repo-cache" }, commits: [hash(`cache-c-${idx}`)],
        })),
      }],
    });
    writeFileSync(file, JSON.stringify(makePayload(1)));
    const read = createLocalUsageMergedReader(file, () => nowMs);
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const first = await read();
      expect(first?.status).toBe("ready");
      expect(first?.windows?.["1"].prs).toBe(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(await read()).toEqual(first);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      nowMs = Date.parse("2026-06-16T00:01:00+08:00");
      const nextDay = await read();
      expect(nextDay?.status).toBe("stale");
      expect(nextDay?.windows?.["1"].prs).toBe(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      nowMs = Date.parse("2026-06-15T23:57:00+08:00");
      writeFileSync(file, JSON.stringify(makePayload(3)));
      const updated = await read();
      expect(updated?.status).toBe("ready");
      expect(updated?.windows?.["1"].prs).toBe(3);
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally { parseSpy.mockRestore(); }
  });

  it("projects a large 191-day snapshot with 2,000 PRs and 10,000 commits quickly and hits cache on repeat polls", async () => {
    const file = makeTempFile(), asOfAt = "2026-06-15T08:00:00+08:00";
    const nowMs = Date.parse("2026-06-15T08:05:00+08:00"), endMs = Date.parse("2026-06-15T00:00:00+08:00");
    const cats = ["work", "personal", "unclassified"] as const;
    const repos = Array.from({ length: 50 }, (_, i) => ({ id: hash(`r-${i}`), name: `org/r-${i}` }));
    const sources = Array.from({ length: 2 }, (_, s) => ({
      id: hash(`perf-src-${s}`), provider: s === 0 ? "github" : "ado", status: "ready",
      category: s === 0 ? "work" : "personal", capturedAt: asOfAt, startDay: "2025-12-07",
      items: Array.from({ length: 1000 }, (_, i) => {
        const idx = s * 1000 + i;
        return { key: hash(`perf-pr-${idx}`), at: new Date(endMs - (idx % 191) * 86_400_000 + (i % 7) * 3_600_000).toISOString(),
          category: cats[idx % 3]!, repository: repos[idx % repos.length]!,
          commits: Array.from({ length: 5 }, (_, c) => hash(`perf-c-${idx}-${c}`)) };
      }),
    }));
    writeFileSync(file, JSON.stringify({ version: 1, asOfAt, capturedAt: asOfAt, windowStartDay: "2025-12-07", sources }));

    const read = createLocalUsageMergedReader(file, () => nowMs);
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const start = performance.now();
      const first = await read();
      expect(performance.now() - start).toBeLessThan(3_000);
      expect(first?.status).toBe("ready");
      expect(first?.history).toHaveLength(MAX_USAGE_HISTORY_DAYS);
      expect(first?.windows?.["30"].repositories.rows.length).toBe(50);
      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(await read()).toEqual(first);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally { parseSpy.mockRestore(); }
  });
});
