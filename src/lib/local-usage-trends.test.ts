import { describe, expect, it } from "vitest";
import { formatAgentTypeLabel, tokenTrendStacks, weeklyUsageTrend } from "./local-usage-trends";
import type { UsageTrendDay } from "./local-usage-view";

const counts = { prs: 1, knownPrs: 1, commits: 2, knownCommits: 2 };
const day = (date: string, patch: Partial<UsageTrendDay> = {}): UsageTrendDay => ({
  day: date, ...counts, coverage: "ready", tokenStatus: "ready", newTokens: 3, cacheRead: 4, totalTokens: 7,
  categories: { work: counts, personal: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
    unclassified: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 } },
  wow: { prs: null, commits: null, newTokens: null, totalTokens: null }, ...patch,
});

describe("Monday-based Usage weeks", () => {
  it("keeps partial boundary weeks and sums only the selected real dates", () => {
    const daily = [day("2026-11-01"), ...Array.from({ length: 7 }, (_, index) => day(`2026-11-0${index + 2}`)), day("2026-11-09")];
    const weeks = weeklyUsageTrend(daily);
    expect(weeks.map(({ day, endDay, prs, commits, totalTokens }) => ({ day, endDay, prs, commits, totalTokens }))).toEqual([
      { day: "2026-11-01", endDay: "2026-11-01", prs: 1, commits: 2, totalTokens: 7 },
      { day: "2026-11-02", endDay: "2026-11-08", prs: 7, commits: 14, totalTokens: 49 },
      { day: "2026-11-09", endDay: "2026-11-09", prs: 1, commits: 2, totalTokens: 7 },
    ]);
    expect(weeks.reduce((total, week) => total + week.totalTokens!, 0)).toBe(daily.reduce((total, day) => total + day.totalTokens!, 0));
    expect(weeks[1]?.categories.work.commits).toBe(14);
  });

  it("keeps observed lower bounds, missing dates, partial tokens and confirmed zero distinct", () => {
    const missing = { prs: null, knownPrs: null, commits: null, knownCommits: null };
    const week = weeklyUsageTrend([day("2026-11-02"), day("2026-11-03", { ...missing, coverage: "unavailable", tokenStatus: "unavailable",
      newTokens: null, cacheRead: null, totalTokens: null, categories: { work: missing, personal: missing, unclassified: missing } })])[0]!;
    expect(week).toMatchObject({ prs: null, knownPrs: 1, commits: null, knownCommits: 2,
      coverage: "partial", tokenStatus: "partial", totalTokens: 7, categories: { work: { prs: null, knownPrs: 1 } } });
    const unknown = day("2026-11-09", { ...missing, coverage: "unavailable", tokenStatus: "unavailable", totalTokens: null });
    expect(weeklyUsageTrend([unknown])[0]).toMatchObject({ coverage: "unavailable", tokenStatus: "unavailable", totalTokens: null });
    expect(weeklyUsageTrend([day("2026-11-09", { ...counts, prs: 0, knownPrs: 0, commits: 0, knownCommits: 0, totalTokens: 0 })])[0])
      .toMatchObject({ prs: 0, commits: 0, totalTokens: 0, coverage: "ready", tokenStatus: "ready" });
  });
});

describe("Agent team token trend stacks", () => {
  it("aggregates agentTokens by teamId using latest teamName and tracks unattributed slices across daily and weekly buckets", () => {
    const d1 = day("2026-11-02", {
      totalTokens: 100,
      agentTokens: [
        { id: "m1", name: "Lead", teamId: "w1", teamName: "Alpha Old", totalTokens: 30 },
        { id: "m2", name: "Dev", teamId: "w1", teamName: "Alpha Old", totalTokens: 20 },
        { id: "m3", name: "Ops", teamId: "w2", teamName: "Beta", totalTokens: 10 },
      ],
    });
    const d2 = day("2026-11-03", {
      totalTokens: 80,
      agentTokens: [
        { id: "m1", name: "Lead", teamId: "w1", teamName: "Alpha", totalTokens: 25 },
      ],
    });
    const d3 = day("2026-11-04", {
      totalTokens: 40,
      agentTokens: [],
    });

    const dailyStack = tokenTrendStacks([d1, d2, d3], [d1, d2, d3], "teams");
    expect(dailyStack.series).toEqual([
      { kind: "team", key: "w1", name: "Alpha" },
      { kind: "team", key: "w2", name: "Beta" },
      { kind: "unknown", key: "unknown" },
    ]);
    expect(dailyStack.points).toEqual([
      [50, 10, 40],
      [25, null, 55],
      [null, null, 40],
    ]);

    const weekly = weeklyUsageTrend([d1, d2, d3]);
    const weeklyStack = tokenTrendStacks([d1, d2, d3], weekly, "teams");
    expect(weeklyStack.series).toEqual([
      { kind: "team", key: "w1", name: "Alpha" },
      { kind: "team", key: "w2", name: "Beta" },
      { kind: "unknown", key: "unknown" },
    ]);
    expect(weeklyStack.points).toEqual([[75, 10, 135]]);
  });

  it("drops over-attributed or invalid daily rows into unattributed tokens", () => {
    const invalid = day("2026-11-05", {
      totalTokens: 50,
      agentTokens: [
        { id: "m1", name: "Lead", teamId: "w1", teamName: "Alpha", totalTokens: 60 },
      ],
    });
    const stack = tokenTrendStacks([invalid], [invalid], "teams");
    expect(stack.series).toEqual([{ kind: "unknown", key: "unknown" }]);
    expect(stack.points).toEqual([[50]]);
  });
});

describe("Agent type token trend stacks", () => {
  const unavailableCost = { coverage: "unavailable" as const, usd: null };
  const agentTypeRow = (agentType: string, totalTokens: number) => ({
    agentType,
    totalTokens,
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    estimatedCost: unavailableCost,
  });

  it("formats known agent type labels cleanly and preserves unknown ids", () => {
    expect(formatAgentTypeLabel("agy")).toBe("Antigravity");
    expect(formatAgentTypeLabel("opencode")).toBe("OpenCode");
    expect(formatAgentTypeLabel("freehand")).toBe("Freehand");
    expect(formatAgentTypeLabel("pi")).toBe("Pi");
    expect(formatAgentTypeLabel("codex")).toBe("Codex");
    expect(formatAgentTypeLabel("claude")).toBe("Claude");
    expect(formatAgentTypeLabel("copilot")).toBe("Copilot");
    expect(formatAgentTypeLabel("hermes")).toBe("Hermes");
    expect(formatAgentTypeLabel("custom-cli")).toBe("custom-cli");
  });

  it("stacks agentTypes rows and unattributed remainder across daily and weekly buckets", () => {
    const d1 = day("2026-11-02", {
      totalTokens: 200,
      tokenDetails: {
        input: 200,
        output: 0,
        cacheRead: 0,
        estimatedCost: unavailableCost,
        models: { coverage: "partial", rows: [] },
        agentTypes: {
          coverage: "partial",
          rows: [
            agentTypeRow("agy", 60),
            agentTypeRow("opencode", 50),
            agentTypeRow("freehand", 40),
            agentTypeRow("codex", 20),
            agentTypeRow("pi", 10),
          ],
        },
      },
    });
    const d2 = day("2026-11-03", {
      totalTokens: 100,
      tokenDetails: {
        input: 100,
        output: 0,
        cacheRead: 0,
        estimatedCost: unavailableCost,
        models: { coverage: "ready", rows: [] },
        agentTypes: {
          coverage: "ready",
          rows: [
            agentTypeRow("freehand", 50),
            agentTypeRow("agy", 30),
          ],
        },
      },
    });
    const d3 = day("2026-11-04", {
      totalTokens: 40,
      tokenDetails: {
        input: 40,
        output: 0,
        cacheRead: 0,
        estimatedCost: unavailableCost,
        models: { coverage: "unavailable", rows: [] },
        agentTypes: { coverage: "unavailable", rows: [] },
      },
    });

    const dailyStack = tokenTrendStacks([d1, d2, d3], [d1, d2, d3], "agents");
    expect(dailyStack.series).toEqual([
      { kind: "agentType", key: "agy" },
      { kind: "agentType", key: "freehand" },
      { kind: "agentType", key: "opencode" },
      { kind: "agentType", key: "codex" },
      { kind: "agentType", key: "pi" },
      { kind: "unknown", key: "unknown" },
    ]);
    expect(dailyStack.points).toEqual([
      [60, 40, 50, 20, 10, 20],
      [30, 50, null, null, null, 20],
      [null, null, null, null, null, 40],
    ]);

    const weekly = weeklyUsageTrend([d1, d2, d3]);
    const weeklyStack = tokenTrendStacks([d1, d2, d3], weekly, "agents");
    expect(weeklyStack.series).toEqual(dailyStack.series);
    expect(weeklyStack.points).toEqual([[90, 90, 50, 20, 10, 80]]);
  });

  it("drops over-attributed or negative agentTypes rows into unknown", () => {
    const invalid = day("2026-11-05", {
      totalTokens: 50,
      tokenDetails: {
        input: 50,
        output: 0,
        cacheRead: 0,
        estimatedCost: unavailableCost,
        models: { coverage: "partial", rows: [] },
        agentTypes: {
          coverage: "partial",
          rows: [agentTypeRow("codex", 60)],
        },
      },
    });
    const stack = tokenTrendStacks([invalid], [invalid], "agents");
    expect(stack.series).toEqual([{ kind: "unknown", key: "unknown" }]);
    expect(stack.points).toEqual([[50]]);
  });
});
