import { shiftUsageDay } from "../../shared/local-usage-range.ts";
import type { UsageTrendDay } from "./local-usage-view.ts";

export type UsageTrendBucket = UsageTrendDay & { endDay?: string };

function sum(values: (number | null)[], exact = false): number | null {
  if (!values.some((value) => value !== null) || exact && values.some((value) => value === null)) return null;
  const total = values.reduce<number>((total, value) => total + (value ?? 0), 0);
  return Number.isSafeInteger(total) ? total : null;
}

export function weeklyUsageTrend(days: UsageTrendDay[]): UsageTrendBucket[] {
  const weeks = new Map<string, UsageTrendDay[]>();
  for (const day of days) {
    const weekday = new Date(`${day.day}T00:00:00Z`).getUTCDay();
    const monday = shiftUsageDay(day.day, -((weekday + 6) % 7));
    const week = weeks.get(monday) ?? [];
    week.push(day); weeks.set(monday, week);
  }
  return [...weeks.values()].map((week) => {
    const counts = (rows: Pick<UsageTrendDay, "prs" | "knownPrs" | "commits" | "knownCommits">[]) => ({
      prs: sum(rows.map((row) => row.prs), true), knownPrs: sum(rows.map((row) => row.knownPrs)),
      commits: sum(rows.map((row) => row.commits), true), knownCommits: sum(rows.map((row) => row.knownCommits)),
    });
    return { day: week[0]!.day, endDay: week.at(-1)!.day, ...counts(week),
      coverage: week.every((day) => day.coverage === "unavailable") ? "unavailable"
        : week.every((day) => day.coverage === "ready") ? "ready" : "partial",
      tokenStatus: week.every((day) => day.tokenStatus === "unavailable") ? "unavailable"
        : week.every((day) => day.tokenStatus === "ready") ? "ready" : "partial",
      newTokens: sum(week.map((day) => day.newTokens)), cacheRead: sum(week.map((day) => day.cacheRead)),
      totalTokens: sum(week.map((day) => day.totalTokens)),
      categories: { work: counts(week.map((day) => day.categories.work)),
        personal: counts(week.map((day) => day.categories.personal)), unclassified: counts(week.map((day) => day.categories.unclassified)) },
      wow: { prs: null, commits: null, newTokens: null, totalTokens: null },
    };
  });
}

export type TokenTrendMode = "types" | "models" | "teams" | "agents";
export const tokenTypeKeys = ["cacheRead", "input", "output"] as const;
type TokenType = typeof tokenTypeKeys[number];

const AGENT_TYPE_LABELS: Record<string, string> = {
  agy: "Antigravity",
  opencode: "OpenCode",
  freehand: "Freehand",
  pi: "Pi",
  codex: "Codex",
  claude: "Claude",
  copilot: "Copilot",
  hermes: "Hermes",
};

export function formatAgentTypeLabel(agentType: string): string {
  return AGENT_TYPE_LABELS[agentType] ?? agentType;
}

type AgentTypeSeries = { kind: "agentType"; key: string };
type TeamSeries = { kind: "team"; key: string; name: string };
export type TokenTrendSeries = { kind: "type"; key: TokenType } | { kind: "model"; key: string } | TeamSeries | AgentTypeSeries
  | { kind: "other" | "unknown"; key: "other" | "unknown" };
export type TokenTrendRow = { series: TokenTrendSeries; amount: number };

type TokenTrendStack = {
  series: TokenTrendSeries[];
  points: (number | null)[][];
  modelTooltips?: TokenTrendRow[][];
};

function rankModels(models: ReadonlyMap<string, number>) {
  return [...models].filter(([, tokens]) => tokens > 0)
    .sort(([a, aTokens], [b, bTokens]) => bTokens - aTokens || (a < b ? -1 : 1));
}

function modelTooltipRows({ models, unknown }: { models: ReadonlyMap<string, number>; unknown: number | null }): TokenTrendRow[] {
  const ranked = rankModels(models);
  const rows: TokenTrendRow[] = ranked.slice(0, 3).map(([key, amount]) => ({ series: { kind: "model", key }, amount }));
  const other = ranked.slice(3).reduce((total, [, amount]) => total + amount, 0);
  if (other > 0) rows.push({ series: { kind: "other", key: "other" }, amount: other });
  if (unknown !== null && unknown > 0) rows.push({ series: { kind: "unknown", key: "unknown" }, amount: unknown });
  return rows;
}

function daysInBucket(byDay: ReadonlyMap<string, UsageTrendDay>, bucket: UsageTrendBucket) {
  const rows: UsageTrendDay[] = [];
  for (let date = bucket.day; date <= (bucket.endDay ?? bucket.day); date = shiftUsageDay(date, 1)) {
    const row = byDay.get(date);
    if (row && row.totalTokens !== null) rows.push(row);
  }
  return rows;
}

function agentTypeTokenStacks(byDay: ReadonlyMap<string, UsageTrendDay>, buckets: UsageTrendBucket[]): TokenTrendStack {
  const totals = new Map<string, number>();
  const points = buckets.map((bucket) => {
    const assigned = new Map<string, number>();
    for (const day of daysInBucket(byDay, bucket)) {
      const detail = day.tokenDetails?.agentTypes;
      if (!detail || detail.coverage === "unavailable") continue;
      const rows = detail.rows;
      if (day.totalTokens === null || rows.some(({ totalTokens }) => !Number.isSafeInteger(totalTokens) || totalTokens < 0)) continue;
      const dayTotal = rows.reduce((count, row) => count + row.totalTokens, 0);
      if (dayTotal > day.totalTokens) continue;
      for (const row of rows) {
        if (row.totalTokens > 0) {
          assigned.set(row.agentType, (assigned.get(row.agentType) ?? 0) + row.totalTokens);
        }
      }
    }
    const attributed = [...assigned.values()].reduce((count, value) => count + value, 0);
    if (bucket.totalTokens === null || attributed > bucket.totalTokens) {
      assigned.clear();
      return { assigned, unknown: bucket.totalTokens };
    }
    for (const [agentType, total] of assigned) {
      totals.set(agentType, (totals.get(agentType) ?? 0) + total);
    }
    return { assigned, unknown: bucket.totalTokens - attributed };
  });
  const series: TokenTrendSeries[] = [...totals.entries()]
    .sort(([a, aTotal], [b, bTotal]) => bTotal - aTotal || (a < b ? -1 : 1))
    .map(([key]) => ({ kind: "agentType" as const, key }));
  if (points.some(({ unknown }) => unknown !== null && unknown > 0)) series.push({ kind: "unknown", key: "unknown" });
  return {
    series,
    points: points.map((point) => series.map((item) =>
      item.kind === "agentType" ? point.assigned.get(item.key) ?? null : point.unknown)),
  };
}

function teamTokenStacks(byDay: ReadonlyMap<string, UsageTrendDay>, buckets: UsageTrendBucket[]) {
  const teams = new Map<string, { name: string; total: number }>();
  const points = buckets.map((bucket) => {
    const assigned = new Map<string, { name: string; total: number }>();
    for (const day of daysInBucket(byDay, bucket)) {
      const rows = day.agentTokens ?? [];
      const total = rows.reduce((count, row) => count + row.totalTokens, 0);
      if (day.totalTokens === null || total > day.totalTokens ||
        rows.some(({ totalTokens }) => !Number.isSafeInteger(totalTokens) || totalTokens < 0)) continue;
      const distinct = new Map<string, (typeof rows)[number] | null>();
      for (const row of rows) {
        const key = JSON.stringify([row.teamId, row.id, row.name]);
        distinct.set(key, distinct.has(key) ? null : row);
      }
      for (const row of distinct.values()) {
        if (!row) continue;
        const current = assigned.get(row.teamId);
        assigned.set(row.teamId, {
          name: row.teamName,
          total: (current?.total ?? 0) + row.totalTokens,
        });
      }
    }
    const total = [...assigned.values()].reduce((count, row) => count + row.total, 0);
    if (bucket.totalTokens === null || total > bucket.totalTokens) {
      assigned.clear();
      return { assigned, unknown: bucket.totalTokens };
    }
    for (const [teamId, row] of assigned) {
      teams.set(teamId, { name: row.name, total: (teams.get(teamId)?.total ?? 0) + row.total });
    }
    return { assigned, unknown: bucket.totalTokens - total };
  });
  const series: TokenTrendSeries[] = [...teams.entries()]
    .sort(([aId, a], [bId, b]) => b.total - a.total || aId.localeCompare(bId))
    .map(([key, team]) => ({ kind: "team" as const, key, name: team.name }));
  if (points.some(({ unknown }) => unknown !== null && unknown > 0)) series.push({ kind: "unknown", key: "unknown" });
  return { series, points: points.map((point) => series.map((item) =>
    item.kind === "team" ? point.assigned.get(item.key)?.total ?? null : point.unknown)) };
}

export function tokenTrendStacks(days: UsageTrendDay[], buckets: UsageTrendBucket[], mode: TokenTrendMode): TokenTrendStack {
  const byDay = new Map(days.map((day) => [day.day, day]));
  if (mode === "agents") return agentTypeTokenStacks(byDay, buckets);
  if (mode === "teams") return teamTokenStacks(byDay, buckets);
  const modelTotals = new Map<string, number>();
  const points = buckets.map((bucket) => {
    const rows = daysInBucket(byDay, bucket);
    const types = mode === "types" ? {
      cacheRead: sum(rows.map((day) => day.tokenDetails?.cacheRead ?? day.cacheRead)),
      input: sum(rows.map((day) => day.tokenDetails?.input ?? null)),
      output: sum(rows.map((day) => day.tokenDetails?.output ?? null)),
    } : null;
    const models = new Map<string, number>();
    if (mode === "models") {
      for (const day of rows) {
        const detail = day.tokenDetails?.models;
        if (!detail || detail.coverage === "unavailable") continue;
        for (const row of detail.rows) models.set(row.model, (models.get(row.model) ?? 0) + row.totalTokens);
      }
    }
    const knownTotal = types ? tokenTypeKeys.reduce((total, key) => total + (types[key] ?? 0), 0)
      : [...models.values()].reduce((total, tokens) => total + tokens, 0);
    if (bucket.totalTokens === null || knownTotal > bucket.totalTokens) {
      return { types: null, models: new Map<string, number>(), unknown: bucket.totalTokens };
    }
    for (const [model, tokens] of models) {
      if (tokens > 0) modelTotals.set(model, (modelTotals.get(model) ?? 0) + tokens);
    }
    return { types, models, unknown: bucket.totalTokens - knownTotal };
  });
  const ranked = rankModels(modelTotals);
  const top = new Set(ranked.slice(0, 5).map(([name]) => name));
  const series: TokenTrendSeries[] = mode === "types" ? tokenTypeKeys.map((key) => ({ kind: "type", key }))
    : [...top].map((key) => ({ kind: "model", key }));
  if (ranked.length > top.size) series.push({ kind: "other", key: "other" });
  if (points.some(({ unknown }) => unknown !== null && unknown > 0)) series.push({ kind: "unknown", key: "unknown" });
  return { series, modelTooltips: mode === "models" ? points.map(modelTooltipRows) : undefined, points: points.map((point) => {
    const other = [...point.models].reduce((total, [model, tokens]) => top.has(model) ? total : total + tokens, 0);
    return series.map((item) => item.kind === "type" ? point.types?.[item.key] ?? null
      : item.kind === "model" ? point.models.get(item.key) ?? 0 : item.kind === "other" ? other : point.unknown);
  }) };
}
