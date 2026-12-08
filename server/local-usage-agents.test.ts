import { describe, expect, it } from "vitest";

import type {
  LocalUsageCategory,
  LocalUsageCounts,
  LocalUsageRepositories,
  LocalUsageTrendDay,
  LocalUsageWindow,
} from "../shared/local-dashboard.ts";
import { buildTeamBreakdown, publicAgentTokens, retainedAgentTokens, type RetainedAgentTokenRow } from "./local-usage-agents.ts";
import { createLocalTokenProjector, type DailyTokenObservation } from "./local-usage-models.ts";

const EMPTY_COUNTS: LocalUsageCounts = { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 };
const EMPTY_CATEGORIES: Record<LocalUsageCategory, LocalUsageCounts> = {
  work: { ...EMPTY_COUNTS },
  personal: { ...EMPTY_COUNTS },
  unclassified: { ...EMPTY_COUNTS },
};
const EMPTY_REPOS: LocalUsageRepositories = {
  coverage: "ready",
  rows: [],
  unattributedPrs: 0,
  unattributedCommits: 0,
  sharedCommits: 0,
};

function makeWindow(overrides: Partial<LocalUsageWindow> = {}): LocalUsageWindow {
  return {
    days: 7,
    startDay: "2026-06-01",
    endDay: "2026-06-07",
    asOf: Date.parse("2026-06-07T12:00:00Z"),
    coverage: "ready",
    tokenCoverage: "ready",
    missingDays: [],
    unavailableTokenDays: [],
    prs: 0,
    knownPrs: 0,
    commits: 0,
    knownCommits: 0,
    newTokens: 0,
    cacheRead: 0,
    totalTokens: 0,
    categories: EMPTY_CATEGORIES,
    repositories: EMPTY_REPOS,
    comparison: {
      startDay: "2026-05-25",
      endDay: "2026-05-31",
      missingDays: [],
      unavailableTokenDays: [],
      prs: null,
      commits: null,
      totalTokens: null,
      categories: {
        work: { prs: null, commits: null },
        personal: { prs: null, commits: null },
        unclassified: { prs: null, commits: null },
      },
    },
    ...overrides,
  };
}

function makeDay(day: string, overrides: Partial<LocalUsageTrendDay> = {}): LocalUsageTrendDay {
  return {
    day,
    coverage: "ready",
    tokenStatus: "ready",
    prs: 0,
    knownPrs: 0,
    commits: 0,
    knownCommits: 0,
    newTokens: 0,
    cacheRead: 0,
    totalTokens: 0,
    categories: EMPTY_CATEGORIES,
    wow: { prs: null, commits: null, newTokens: null, totalTokens: null },
    ...overrides,
  };
}

describe("retainedAgentTokens", () => {
  it("accepts valid rows without splits and strips models in publicAgentTokens", () => {
    const raw = [
      { id: "p1", name: "Ada", teamId: "w1", teamName: "Core", totalTokens: 600 },
      { id: "p2", name: "Bea", teamId: "w1", teamName: "Core", totalTokens: 0 },
    ];
    const retained = retainedAgentTokens(raw, 600);
    expect(retained).toEqual(raw);
    expect(publicAgentTokens(retained!)).toEqual(raw);
  });

  it("validates split totals, dayTotals bounds, and per-row model observations", () => {
    const raw = [
      {
        id: "p1",
        name: "Ada",
        teamId: "w1",
        teamName: "Core",
        totalTokens: 1000,
        input: 600,
        output: 250,
        cacheRead: 150,
        models: [{ provider: "codex", model: "gpt-5", input: 600, output: 250, cacheRead: 150 }],
      },
    ];

    const retained = retainedAgentTokens(raw, 1000, { input: 600, output: 250, cacheRead: 150 });
    expect(retained).toHaveLength(1);
    expect(retained![0]!.models).toEqual([
      { provider: "codex", model: "gpt-5", input: 600, output: 250, cacheRead: 150 },
    ]);

    const pub = publicAgentTokens(retained!);
    expect(pub).toEqual([
      {
        id: "p1",
        name: "Ada",
        teamId: "w1",
        teamName: "Core",
        totalTokens: 1000,
        input: 600,
        output: 250,
        cacheRead: 150,
      },
    ]);
    expect("models" in pub[0]!).toBe(false);
  });

  it("enforces MAX_DAILY_AGENTS (64 allowed, 65 rejected)", () => {
    const makeRows = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: `p${idx}`,
        name: `Agent ${idx}`,
        teamId: "w1",
        teamName: "Core",
        totalTokens: 1,
      }));

    expect(retainedAgentTokens(makeRows(64), 64)).toHaveLength(64);
    expect(retainedAgentTokens(makeRows(65), 65)).toBeUndefined();
  });

  it("rejects malformed arrays, invalid dayTotalTokens, bad labels, secrets, duplicates, and split mismatches", () => {
    const base = { id: "p1", name: "Ada", teamId: "w1", teamName: "Core", totalTokens: 100 };

    expect(retainedAgentTokens(null, 100)).toBeUndefined();
    expect(retainedAgentTokens([], 100)).toBeUndefined();
    expect(retainedAgentTokens(["bad"], 100)).toBeUndefined();
    expect(retainedAgentTokens([[base]], 100)).toBeUndefined();
    expect(retainedAgentTokens([base], -1)).toBeUndefined();
    expect(retainedAgentTokens([base], 100.5)).toBeUndefined();
    expect(retainedAgentTokens([base], 99)).toBeUndefined();

    // Label validation: empty, overlong, untrimmed, control char, secret-like text.
    expect(retainedAgentTokens([{ ...base, id: "" }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, name: "x".repeat(121) }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, teamName: " Core" }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, name: "Ada\nBot" }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, name: "Ada\x7f" }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, name: "sk-proj-1234567890abcdef1234567890abcdef" }], 100)).toBeUndefined();

    // Duplicate (teamId, id, name).
    expect(retainedAgentTokens([base, { ...base, totalTokens: 0 }], 100)).toBeUndefined();

    // Partial split, negative split, split != totalTokens, split > dayTotals.
    expect(retainedAgentTokens([{ ...base, input: 100 }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, input: -1, output: 101, cacheRead: 0 }], 100)).toBeUndefined();
    expect(retainedAgentTokens([{ ...base, input: 50, output: 40, cacheRead: 0 }], 100)).toBeUndefined();
    expect(
      retainedAgentTokens([{ ...base, input: 60, output: 30, cacheRead: 10 }], 100, { input: 50, output: 50, cacheRead: 10 }),
    ).toBeUndefined();

    // Models without splits, empty models array, or invalid model rows.
    expect(
      retainedAgentTokens([{ ...base, models: [{ provider: "codex", model: "gpt-5", input: 60, output: 30, cacheRead: 10 }] }], 100),
    ).toBeUndefined();
    expect(
      retainedAgentTokens([{ ...base, input: 60, output: 30, cacheRead: 10, models: [] }], 100),
    ).toBeUndefined();
    expect(
      retainedAgentTokens(
        [{ ...base, input: 60, output: 30, cacheRead: 10, models: [{ provider: "codex", model: "gpt-5", input: 70, output: 30, cacheRead: 10 }] }],
        100,
      ),
    ).toBeUndefined();
  });
});

describe("buildTeamBreakdown", () => {
  const projector = createLocalTokenProjector(new Date("2026-06-07T00:00:00Z"));

  it("returns unavailable when window tokenCoverage is unavailable", () => {
    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "unavailable", totalTokens: null }),
      [],
      new Map(),
      new Map(),
      projector,
    );
    expect(result).toEqual({ coverage: "unavailable", rows: [] });
  });

  it("returns ready with empty rows when ready window has zero totalTokens", () => {
    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 0 }),
      [makeDay("2026-06-07", { totalTokens: 0 })],
      new Map(),
      new Map(),
      projector,
    );
    expect(result).toEqual({ coverage: "ready", rows: [] });
  });

  it("aggregates multi-day teams and members, updates latest teamName, sorts deterministically, and computes ready cost", () => {
    const day1 = "2026-06-06";
    const day2 = "2026-06-07";

    const obs = new Map<string, DailyTokenObservation>([
      [
        day1,
        {
          input: 1_000_000,
          output: 200_000,
          cacheRead: 500_000,
          models: [{ provider: "codex", model: "gpt-6.2-sol", input: 1_000_000, output: 200_000, cacheRead: 500_000 }],
        },
      ],
      [
        day2,
        {
          input: 1_500_000,
          output: 300_000,
          cacheRead: 500_000,
          models: [{ provider: "codex", model: "gpt-6.2-sol", input: 1_500_000, output: 300_000, cacheRead: 500_000 }],
        },
      ],
    ]);

    const agents = new Map<string, RetainedAgentTokenRow[]>([
      [
        day1,
        [
          {
            id: "p1",
            name: "Zoe",
            teamId: "w1",
            teamName: "Alpha Old",
            totalTokens: 1_000_000,
            input: 600_000,
            output: 100_000,
            cacheRead: 300_000,
            models: [{ provider: "codex", model: "gpt-6.2-sol", input: 600_000, output: 100_000, cacheRead: 300_000 }],
          },
          {
            id: "p2",
            name: "Amy",
            teamId: "w2",
            teamName: "Beta",
            totalTokens: 700_000,
            input: 400_000,
            output: 100_000,
            cacheRead: 200_000,
            models: [{ provider: "codex", model: "gpt-6.2-sol", input: 400_000, output: 100_000, cacheRead: 200_000 }],
          },
        ],
      ],
      [
        day2,
        [
          {
            id: "p1",
            name: "Zoe",
            teamId: "w1",
            teamName: "Alpha New",
            totalTokens: 1_300_000,
            input: 800_000,
            output: 200_000,
            cacheRead: 300_000,
            models: [{ provider: "codex", model: "gpt-6.2-sol", input: 800_000, output: 200_000, cacheRead: 300_000 }],
          },
          {
            id: "p3",
            name: "Bob",
            teamId: "w2",
            teamName: "Beta",
            totalTokens: 1_000_000,
            input: 700_000,
            output: 100_000,
            cacheRead: 200_000,
            models: [{ provider: "codex", model: "gpt-6.2-sol", input: 700_000, output: 100_000, cacheRead: 200_000 }],
          },
        ],
      ],
    ]);

    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 4_000_000 }),
      [
        makeDay(day1, { totalTokens: 1_700_000 }),
        makeDay(day2, { totalTokens: 2_300_000 }),
        makeDay("2026-06-05", { tokenStatus: "unavailable", totalTokens: null }),
      ],
      obs,
      agents,
      projector,
    );

    expect(result.coverage).toBe("ready");
    expect(result.unattributed).toBeUndefined();
    expect(result.rows.map((r) => [r.teamId, r.teamName, r.totalTokens])).toEqual([
      ["w1", "Alpha New", 2_300_000],
      ["w2", "Beta", 1_700_000],
    ]);

    const alpha = result.rows[0]!;
    expect(alpha.input).toBe(1_400_000);
    expect(alpha.output).toBe(300_000);
    expect(alpha.cacheRead).toBe(600_000);
    expect(alpha.estimatedCost.coverage).toBe("ready");
    expect(alpha.estimatedCost.usd).toBeGreaterThan(0);

    // Beta members sorted by totalTokens desc: Bob (1_000_000), Amy (700_000).
    expect(result.rows[1]!.members.map((m) => [m.id, m.totalTokens])).toEqual([
      ["p3", 1_000_000],
      ["p2", 700_000],
    ]);
  });

  it("computes unattributed residual tokens, split, and cost when day observations cover attributed models", () => {
    const day = "2026-06-07";
    const obs = new Map<string, DailyTokenObservation>([
      [
        day,
        {
          input: 1_000,
          output: 400,
          cacheRead: 200,
          models: [
            { provider: "codex", model: "gpt-6.2-sol", input: 700, output: 300, cacheRead: 100 },
            { provider: "pi", model: "gemini-4-hydrogen", input: 300, output: 100, cacheRead: 100 },
          ],
        },
      ],
    ]);
    const agents = new Map<string, RetainedAgentTokenRow[]>([
      [
        day,
        [
          {
            id: "p1",
            name: "Ada",
            teamId: "w1",
            teamName: "Core",
            totalTokens: 900,
            input: 600,
            output: 200,
            cacheRead: 100,
            models: [{ provider: "codex", model: "gpt-6.2-sol", input: 600, output: 200, cacheRead: 100 }],
          },
        ],
      ],
    ]);

    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 1_600 }),
      [makeDay(day, { totalTokens: 1_600 })],
      obs,
      agents,
      projector,
    );

    expect(result.coverage).toBe("ready");
    expect(result.unattributed).toMatchObject({
      totalTokens: 700,
      input: 400,
      output: 200,
      cacheRead: 100,
      estimatedCost: { coverage: "ready" },
    });
    expect(result.unattributed!.estimatedCost.usd).toBeGreaterThan(0);
  });

  it("attributes entire day to unattributed when no agent rows exist and day observation models are complete", () => {
    const day = "2026-06-07";
    const obs = new Map<string, DailyTokenObservation>([
      [
        day,
        {
          input: 500,
          output: 200,
          cacheRead: 100,
          models: [{ provider: "codex", model: "gpt-6.2-sol", input: 500, output: 200, cacheRead: 100 }],
        },
      ],
    ]);

    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 800 }),
      [makeDay(day, { totalTokens: 800 })],
      obs,
      new Map(),
      projector,
    );

    expect(result.coverage).toBe("ready");
    expect(result.rows).toEqual([]);
    expect(result.unattributed).toMatchObject({
      totalTokens: 800,
      input: 500,
      output: 200,
      cacheRead: 100,
      estimatedCost: { coverage: "ready" },
    });
  });

  it("downgrades splits, cost, and coverage to partial when splits, models, or pricing are incomplete", () => {
    const day = "2026-06-07";
    const obs = new Map<string, DailyTokenObservation>([
      [
        day,
        {
          input: 500,
          output: 200,
          cacheRead: 100,
          models: [{ provider: "freehand", model: "custom-unpriced-model", input: 500, output: 200, cacheRead: 100 }],
        },
      ],
    ]);
    const agents = new Map<string, RetainedAgentTokenRow[]>([
      [
        day,
        [
          {
            id: "p1",
            name: "Legacy",
            teamId: "w1",
            teamName: "Team A",
            totalTokens: 300,
          },
          {
            id: "p2",
            name: "Zero",
            teamId: "w2",
            teamName: "Team B",
            totalTokens: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
          },
        ],
      ],
    ]);

    const result = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 800 }),
      [makeDay(day, { totalTokens: 800 })],
      obs,
      agents,
      projector,
    );

    expect(result.coverage).toBe("partial");
    expect(result.rows[0]).toMatchObject({
      teamId: "w1",
      totalTokens: 300,
      input: null,
      output: null,
      cacheRead: null,
      estimatedCost: { coverage: "unavailable", usd: null },
    });
    expect(result.rows[1]).toMatchObject({
      teamId: "w2",
      totalTokens: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      estimatedCost: { coverage: "ready", usd: 0 },
    });
    expect(result.unattributed).toMatchObject({
      totalTokens: 500,
      input: null,
      output: null,
      cacheRead: null,
      estimatedCost: { coverage: "unavailable", usd: null },
    });
  });

  it("downgrades unattributed when attributed models exceed day observation models or day observation is missing", () => {
    const day = "2026-06-07";
    const obs = new Map<string, DailyTokenObservation>([
      [
        day,
        {
          input: 400,
          output: 100,
          cacheRead: 0,
          models: [{ provider: "codex", model: "gpt-5", input: 400, output: 100, cacheRead: 0 }],
        },
      ],
    ]);
    const agents = new Map<string, RetainedAgentTokenRow[]>([
      [
        day,
        [
          {
            id: "p1",
            name: "Ada",
            teamId: "w1",
            teamName: "Core",
            totalTokens: 300,
            input: 200,
            output: 100,
            cacheRead: 0,
            // Different provider than dayObs so subtraction fails (!covered).
            models: [{ provider: "claude", model: "claude-sonnet-4-5", input: 200, output: 100, cacheRead: 0 }],
          },
        ],
      ],
    ]);

    const mismatched = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "ready", totalTokens: 500 }),
      [makeDay(day, { totalTokens: 500 })],
      obs,
      agents,
      projector,
    );

    expect(mismatched.coverage).toBe("partial");
    expect(mismatched.unattributed).toEqual({
      totalTokens: 200,
      input: 200,
      output: 0,
      cacheRead: 0,
      estimatedCost: { coverage: "unavailable", usd: null },
    });

    // Missing day observation on partial window with zero rows -> unavailable.
    const emptyPartial = buildTeamBreakdown(
      makeWindow({ tokenCoverage: "partial", totalTokens: null }),
      [makeDay(day, { tokenStatus: "unavailable", totalTokens: null })],
      new Map(),
      new Map(),
      projector,
    );
    expect(emptyPartial).toEqual({ coverage: "unavailable", rows: [] });
  });
});
