import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type {
  LocalUsageCategory, LocalUsageCoverage, LocalUsagePrSourceCoverage, LocalUsageResponse,
  LocalUsageSourceCoverage, LocalUsageTeamBreakdown, LocalUsageTeamMemberRow, LocalUsageTeamRow,
  LocalUsageTeamUnattributed, LocalUsageTokenStatus, LocalUsageTrendDay, LocalUsageWindow,
  LocalUsageComparison, LocalUsageCountComparison, LocalUsageCounts, LocalUsageRepositories, LocalUsageWeekChange,
} from "../shared/local-dashboard.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { createLocalUsageMergedReader } from "./local-usage-merged.ts";
import { createLocalUsageGithubReader } from "./local-usage-github.ts";
import { createLocalTeamPrProvider, type LocalTeamPrProvider } from "./local-team-pr.ts";
import { publicAgentTokens, retainedAgentTokens, type RetainedAgentTokenRow } from "./local-usage-agents.ts";
import {
  createLocalTokenProjector, retainedTokenObservation, sameTokenAmounts,
  type DailyTokenObservation, type ModelObservation, type TokenAmounts,
} from "./local-usage-models.ts";
import { createLocalContributionsReader } from "./local-usage-contributions.ts";
import { MAX_USAGE_HISTORY_DAYS } from "../shared/local-usage-range.ts";

const CATEGORIES: LocalUsageCategory[] = ["work", "personal", "unclassified"];
const WINDOWS = [1, 7, 30] as const;
const DAY_MS = 86_400_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const STALE_AFTER_MS = 15 * 60 * 1000;
const DEFAULT_LOCAL_FILE = join(homedir(), ".local", "share", "agent-town", "activity", "latest.json");
const DEFAULT_CONTRIBUTIONS_FILE = join(homedir(), ".local", "share", "mymausbot", "usage", "contributions-v2.json");
const CHINA_DATE = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

interface DailyCategory {
  prs: number | null;
  knownPrs: number;
  commits: number;
  commitObserved: boolean;
  input: number;
  output: number;
  cacheRead: number;
}

type CommitCoverage = "ready" | "local-ref-ready" | "partial" | "unavailable";
type CategoryCommitScopes = Record<LocalUsageCategory, CommitObservationScope>;

interface DailyRow {
  day: string;
  tokenStatus: LocalUsageTokenStatus;
  commitStatus?: CommitCoverage;
  commitCategoryStatus?: Partial<Record<LocalUsageCategory, CommitCoverage>>;
  categories: Record<LocalUsageCategory, DailyCategory>;
}

function commitCoverage(value: unknown, label: string): CommitCoverage {
  if (value !== "ready" && value !== "local-ref-ready" && value !== "partial" && value !== "unavailable") {
    throw new Error(label);
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid activity aggregate");
  return value as Record<string, unknown>;
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("Invalid activity count");
  return value as number;
}

function sum(values: number[]): number {
  return count(values.reduce((total, value) => total + value, 0));
}

function dayNumber(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Invalid activity date");
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) throw new Error("Invalid activity date");
  return timestamp;
}

function offsetDay(day: string, offset: number): string {
  return new Date(dayNumber(day) + offset * DAY_MS).toISOString().slice(0, 10);
}

function chinaDay(timestamp: number): string {
  const parts = Object.fromEntries(CHINA_DATE.formatToParts(new Date(timestamp)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function category(raw: unknown): DailyCategory {
  const row = object(raw);
  const knownPrs = count(row.knownPrs);
  const prs = row.prs === null ? null : count(row.prs);
  const input = count(row.input);
  const output = count(row.output);
  const cacheRead = count(row.cacheRead);
  const totalTokens = sum([input, output, cacheRead]);
  if (prs !== null && prs !== knownPrs || count(row.cacheWrite) > input || count(row.reasoning) > output ||
      count(row.newTokens) !== input + output || row.totalTokens !== undefined && count(row.totalTokens) !== totalTokens) throw new Error("Invalid activity accounting");
  return { prs, knownPrs, commits: row.commits === null ? 0 : count(row.commits),
    commitObserved: row.commits !== null, input, output, cacheRead };
}

function rows(raw: unknown, captureDay: string, span = 31): Map<string, DailyRow> {
  if (!Array.isArray(raw) || raw.length > span) throw new Error("Invalid activity days");
  const daily = new Map<string, DailyRow>();
  const oldest = offsetDay(captureDay, 1 - span);
  for (const value of raw) {
    const row = object(value);
    const day = row.day;
    dayNumber(day);
    if (typeof day !== "string" || day < oldest || day > captureDay || daily.has(day)) throw new Error("Invalid activity day range");
    if (row.tokenStatus !== "ready" && row.tokenStatus !== "partial" && row.tokenStatus !== "unavailable") throw new Error("Invalid token coverage");
    const commitStatus = row.commitStatus === undefined ? undefined : commitCoverage(row.commitStatus, "Invalid commit coverage");
    const rawCategoryStatuses = row.commitCategoryStatus === undefined ? undefined : object(row.commitCategoryStatus);
    const commitCategoryStatus = rawCategoryStatuses === undefined ? undefined : Object.fromEntries(CATEGORIES
      .filter((key) => rawCategoryStatuses[key] !== undefined)
      .map((key) => [key, commitCoverage(rawCategoryStatuses[key], "Invalid category commit coverage")])) as
      Partial<Record<LocalUsageCategory, CommitCoverage>>;
    const rawCategories = object(row.categories);
    const categories = {} as Record<LocalUsageCategory, DailyCategory>;
    for (const key of CATEGORIES) categories[key] = category(rawCategories[key]);
    daily.set(day, { day, tokenStatus: row.tokenStatus,
      ...(commitStatus !== undefined ? { commitStatus } : {}),
      ...(commitCategoryStatus !== undefined ? { commitCategoryStatus } : {}), categories });
  }
  return daily;
}

type CommitObservationScope = "exact" | "local-ref" | "unknown";

function sourceCoverage(raw: unknown): {
  coverage: LocalUsageSourceCoverage; activityScopeReady: boolean; commitScope: CommitObservationScope;
  categoryCommitScopes: CategoryCommitScopes; categoryCommitSourceMetadata: Record<LocalUsageCategory, boolean>;
  categoryCommitLegacyExact: Record<LocalUsageCategory, boolean>; tokenScopeReady: boolean;
} {
  if (!Array.isArray(raw) || raw.length > 100) throw new Error("Invalid activity sources");
  const coverage = { total: raw.length, ready: 0, partial: 0, stale: 0, missing: 0 };
  let missingSourcesUnsampled = true;
  let tokenReady = 0, tokenIncomplete = false;
  let commitExactReady = 0, commitLocalRefReady = 0, commitIncomplete = false;
  const categoryCommitStatus = Object.fromEntries(CATEGORIES.map((key) => [key, [] as CommitCoverage[]])) as
    Record<LocalUsageCategory, CommitCoverage[]>;
  const categoryCommitSourceMetadata = Object.fromEntries(CATEGORIES.map((key) => [key, false])) as
    Record<LocalUsageCategory, boolean>;
  const categoryCommitSourceOk = Object.fromEntries(CATEGORIES.map((key) => [key, [] as boolean[]])) as
    Record<LocalUsageCategory, boolean[]>;
  for (const value of raw) {
    const source = object(value);
    const status = source.status;
    if (source.tokenStatus !== undefined && source.tokenStatus !== "ready" && source.tokenStatus !== "partial" &&
        source.tokenStatus !== "unavailable") throw new Error("Invalid token source status");
    if (source.commitStatus !== undefined && source.commitStatus !== "ready" && source.commitStatus !== "local-ref-ready" &&
        source.commitStatus !== "partial" && source.commitStatus !== "unavailable") throw new Error("Invalid commit source status");
    if (status === "missing") {
      const unsampled = source.capturedAt == null && source.logFiles == null && source.repositoryCount == null &&
        source.firstUsageDay == null && source.lastUsageDay == null;
      if (!unsampled) for (const key of CATEGORIES) categoryCommitStatus[key].push("unavailable");
    } else if (status === "stale") {
      for (const key of CATEGORIES) categoryCommitStatus[key].push("unavailable");
    } else {
      const statuses = source.commitCategoryStatus === undefined ? undefined : object(source.commitCategoryStatus);
      const fallback: CommitCoverage = source.commitStatus as CommitCoverage | undefined ??
        (status === "ok" ? "ready" : "partial");
      for (const key of CATEGORIES) {
        if (statuses?.[key] !== undefined) categoryCommitSourceMetadata[key] = true;
        categoryCommitSourceOk[key].push(status === "ok");
        categoryCommitStatus[key].push(commitCoverage(statuses?.[key] ?? fallback,
          "Invalid category commit source status"));
      }
    }
    if (status === "ok" && (source.tokenStatus === undefined || source.tokenStatus === "ready") ||
        status === "partial" && source.tokenStatus === "ready") tokenReady++;
    else if (status !== "missing") tokenIncomplete = true;
    if (status === "ok" && (source.commitStatus === undefined || source.commitStatus === "ready")) commitExactReady++;
    else if ((status === "ok" || status === "partial") && source.commitStatus === "local-ref-ready") commitLocalRefReady++;
    else if (status !== "missing") commitIncomplete = true;
    if (status === "ok") coverage.ready++;
    else if (status === "missing") {
      coverage.missing++;
      if (source.capturedAt != null || source.logFiles != null || source.repositoryCount != null ||
          source.firstUsageDay != null || source.lastUsageDay != null) missingSourcesUnsampled = false;
    } else if (status === "partial" || status === "stale") coverage[status]++;
    else throw new Error("Invalid activity source status");
  }
  const activityScopeReady = commitExactReady > 0 && commitLocalRefReady === 0 && !commitIncomplete && missingSourcesUnsampled;
  const commitScope: CommitObservationScope = activityScopeReady ? "exact"
    : !commitIncomplete && missingSourcesUnsampled && commitExactReady + commitLocalRefReady > 0 ? "local-ref" : "unknown";
  const categoryCommitScopes = Object.fromEntries(CATEGORIES.map((key) => {
    const statuses = categoryCommitStatus[key];
    if (!statuses.length || statuses.some((status) => status === "partial" || status === "unavailable")) {
      return [key, "unknown"];
    }
    return [key, statuses.every((status) => status === "ready") ? "exact" : "local-ref"];
  })) as CategoryCommitScopes;
  const categoryCommitLegacyExact = Object.fromEntries(CATEGORIES.map((key) => [key,
    categoryCommitScopes[key] === "exact" && !categoryCommitSourceMetadata[key] &&
      categoryCommitSourceOk[key].length > 0 && categoryCommitSourceOk[key].every(Boolean)])) as
    Record<LocalUsageCategory, boolean>;
  return { coverage, activityScopeReady, commitScope, categoryCommitScopes, categoryCommitSourceMetadata,
    categoryCommitLegacyExact, tokenScopeReady: tokenReady > 0 && !tokenIncomplete && missingSourcesUnsampled };
}

function prSourceCoverage(raw: unknown): LocalUsagePrSourceCoverage {
  if (!Array.isArray(raw) || raw.length > 100) throw new Error("Invalid PR sources");
  const coverage = { total: raw.length, ready: 0, stale: 0, unavailable: 0, missing: 0 };
  for (const value of raw) {
    const status = object(value).status;
    if (status === "ok") coverage.ready++;
    else if (status === "stale" || status === "unavailable" || status === "missing") coverage[status]++;
    else throw new Error("Invalid PR source status");
  }
  return coverage;
}

function totals(row: DailyRow) {
  const categories = CATEGORIES.map((key) => row.categories[key]);
  return {
    knownPrs: sum(categories.map((value) => value.knownPrs)),
    prs: categories.every((value) => value.prs !== null) ? sum(categories.map((value) => value.prs!)) : null,
    commits: categories.every((value) => value.commitObserved) ? sum(categories.map((value) => value.commits)) : null,
    knownCommits: categories.some((value) => value.commitObserved)
      ? sum(categories.filter((value) => value.commitObserved).map((value) => value.commits)) : null,
    input: sum(categories.map((value) => value.input)),
    output: sum(categories.map((value) => value.output)),
    newTokens: sum(categories.map((value) => value.input + value.output)),
    cacheRead: sum(categories.map((value) => value.cacheRead)),
    totalTokens: sum(categories.map((value) => value.input + value.output + value.cacheRead)),
  };
}

const emptyCountComparison = (): LocalUsageCountComparison => ({ prs: null, commits: null });
function emptyComparison(days: 1 | 7 | 30 | 60, startDay: string): LocalUsageComparison {
  return { startDay: offsetDay(startDay, -days), endDay: offsetDay(startDay, -1),
    missingDays: [], unavailableTokenDays: [], prs: null, commits: null, totalTokens: null,
    categories: { work: emptyCountComparison(), personal: emptyCountComparison(), unclassified: emptyCountComparison() } };
}

function buildWindow<Days extends 1 | 7 | 30 | 60>(days: Days, endDay: string, asOf: number, daily: Map<string, DailyRow>,
  sources: LocalUsageSourceCoverage, prs: LocalUsagePrSourceCoverage, prComplete: boolean,
  prCoverage: Record<LocalUsageCategory, "ready" | "partial">, observedCategories: Set<LocalUsageCategory>,
  commitScope: CommitObservationScope, categoryCommitScopes: CategoryCommitScopes): LocalUsageWindow<Days> {
  const startDay = offsetDay(endDay, 1 - days);
  const dates = Array.from({ length: days }, (_, index) => offsetDay(startDay, index));
  const present = dates.map((day) => daily.get(day)).filter((row): row is DailyRow => !!row);
  const missingDays = dates.filter((day) => !daily.has(day));
  const sourceObserved = sources.ready + sources.partial + sources.stale > 0;
  const unavailableTokenDays = dates.filter((day) => !sourceObserved || daily.get(day)?.tokenStatus === "unavailable" || !daily.has(day));
  const tokenDays = sourceObserved ? present.filter((row) => row.tokenStatus !== "unavailable") : [];
  const prObserved = prs.ready + prs.stale > 0;
  const sourceReady = sources.total > 0 && sources.ready === sources.total;
  const observed = present.map(totals);
  const tokenCoverage: LocalUsageTokenStatus = tokenDays.length === 0 ? "unavailable"
    : tokenDays.length === days && tokenDays.every((row) => row.tokenStatus === "ready") && sourceReady ? "ready" : "partial";
  const knownPrs = prObserved && present.length ? sum(observed.map((row) => row.knownPrs)) : null;
  const exactPrs = prObserved && prComplete && missingDays.length === 0 && observed.every((row) => row.prs !== null);
  const knownCommits = sourceObserved && observed.some((row) => row.knownCommits !== null)
    ? sum(observed.map((row) => row.knownCommits ?? 0)) : null;
  const commits = sourceObserved && commitScope !== "unknown" && missingDays.length === 0 &&
    observed.every((row) => row.commits !== null) ? sum(observed.map((row) => row.commits!)) : null;
  const newTokens = tokenDays.length ? sum(tokenDays.map((row) => totals(row).newTokens)) : null;
  const cacheRead = tokenDays.length ? sum(tokenDays.map((row) => totals(row).cacheRead)) : null;
  const totalTokens = tokenDays.length ? sum(tokenDays.map((row) => totals(row).totalTokens)) : null;
  const coverage: LocalUsageCoverage = !present.length || [knownPrs, commits, knownCommits, newTokens].every((value) => value === null) ? "unavailable"
    : tokenCoverage === "ready" && exactPrs && commits !== null ? "ready" : "partial";
  const categories = {} as Record<LocalUsageCategory, LocalUsageCounts>;
  for (const key of CATEGORIES) {
    const observed = present.map((row) => row.categories[key]);
    const categoryObserved = prObserved && (observedCategories.has(key) || prCoverage[key] === "ready");
    const categoryPrs = categoryObserved && present.length ? sum(observed.map((row) => row.knownPrs)) : null;
    const knownCategoryCommits = sourceObserved && observed.some((row) => row.commitObserved)
      ? sum(observed.filter((row) => row.commitObserved).map((row) => row.commits)) : null;
    categories[key] = {
      knownPrs: categoryPrs,
      prs: prCoverage[key] === "ready" && missingDays.length === 0 && observed.every((row) => row.prs !== null) ? categoryPrs : null,
      commits: categoryCommitScopes[key] !== "unknown" && missingDays.length === 0 &&
        observed.every((row) => row.commitObserved) ? sum(observed.map((row) => row.commits)) : null,
      knownCommits: knownCategoryCommits,
    };
  }
  return { days, startDay, endDay, asOf, coverage, tokenCoverage, missingDays, unavailableTokenDays,
    prs: exactPrs ? sum(observed.map((row) => row.prs!)) : null, knownPrs, commits, knownCommits,
    newTokens, cacheRead, totalTokens, categories,
    repositories: { coverage: "unavailable", rows: [], unattributedPrs: knownPrs, unattributedCommits: knownCommits, sharedCommits: 0 },
    comparison: emptyComparison(days, startDay) };
}

function weekChange(current: number | null, previous: number | null): LocalUsageWeekChange {
  if (current === null || previous === null) return null;
  return previous === 0 ? current === 0 ? 0 : "new" : (current - previous) / previous * 100;
}

function tokenComparisonReady(window: LocalUsageWindow, sources: LocalUsageSourceCoverage,
  tokenScopeReady: boolean): boolean {
  return tokenScopeReady && (window.tokenCoverage === "ready" ||
    sources.missing + sources.partial > 0 && window.unavailableTokenDays.length === 0);
}

function trend(window: LocalUsageWindow, daily: Map<string, DailyRow>, sources: LocalUsageSourceCoverage,
  activityScopeReady: boolean, commitScope: CommitObservationScope, categoryCommitScopes: CategoryCommitScopes,
  tokenScopeReady: boolean,
  prs: LocalUsagePrSourceCoverage, prComplete: boolean, prCoverage: Record<LocalUsageCategory, "ready" | "partial">,
  observedCategories: Set<LocalUsageCategory>, span = 30,
  repositories: RepositorySnapshot | null = null): LocalUsageTrendDay[] {
  return Array.from({ length: span }, (_, index) => {
    const day = offsetDay(window.startDay, index);
    const current = buildWindow(1, day, window.asOf, daily, sources, prs, prComplete, prCoverage, observedCategories, commitScope, categoryCommitScopes);
    const previous = buildWindow(1, offsetDay(day, -7), window.asOf, daily, sources, prs, prComplete, prCoverage, observedCategories, commitScope, categoryCommitScopes);
    const tokenReady = tokenComparisonReady(current, sources, tokenScopeReady) && tokenComparisonReady(previous, sources, tokenScopeReady);
    const wow = {
      prs: weekChange(current.prs, previous.prs),
      commits: activityScopeReady ? weekChange(current.commits, previous.commits) : null,
      newTokens: tokenReady ? weekChange(current.newTokens, previous.newTokens) : null,
      totalTokens: tokenReady ? weekChange(current.totalTokens, previous.totalTokens) : null,
    };
    current.repositories = repositoryWindow(repositories, current);
    if (sources.total === 0 || sources.ready !== sources.total || !datesCovered(current, repositories)) current.repositories.coverage = current.repositories.coverage === "unavailable" ? "unavailable" : "partial";
    return { day, coverage: current.coverage, repositories: current.repositories, tokenStatus: current.tokenCoverage,
      prs: current.prs, knownPrs: current.knownPrs, commits: current.commits, knownCommits: current.knownCommits,
      newTokens: current.newTokens, cacheRead: current.cacheRead,
      totalTokens: current.totalTokens,
      categories: current.categories, wow };
  });
}

interface RepositoryActivity {
  id: string;
  name: string;
  category: LocalUsageCategory;
  daily: { day: string; knownPrs: number; commits: number }[];
}

interface RepositorySnapshot {
  rows: RepositoryActivity[];
  attribution: Map<string, { knownPrs: number; commits: number }>;
  coveredDays: Set<string> | null;
}

function repositoryRows(raw: unknown, daily: Map<string, DailyRow>, span = 31): RepositorySnapshot | null {
  if (raw === undefined) return null;
  try {
    const data = object(raw);
    if (data.version !== 1 || !Array.isArray(data.rows) || data.rows.length > 1000 || !Array.isArray(data.attribution) || data.attribution.length > span) throw new Error("Invalid repositories");
    let coveredDays: Set<string> | null = null;
    if (data.coveredDays !== undefined) {
      if (!Array.isArray(data.coveredDays) || data.coveredDays.length > span) throw new Error("Invalid repository coverage");
      coveredDays = new Set<string>();
      for (const date of data.coveredDays) {
        if (typeof date !== "string" || !daily.has(date) || coveredDays.has(date)) throw new Error("Invalid repository coverage date");
        coveredDays.add(date);
      }
    }
    const ids = new Set<string>();
    const accounting = new Map<string, { knownPrs: number; commits: number }>();
    const rows = data.rows.map((value) => {
      const row = object(value);
      if (typeof row.id !== "string" || !/^[a-f0-9]{64}$/.test(row.id) || ids.has(row.id) ||
          typeof row.name !== "string" || row.name.length > 240 || redactSecretsInText(row.name) !== row.name || !/^[\p{L}\p{N}_.~-][\p{L}\p{N}\p{M}._~ %+-]*(\/[\p{L}\p{N}_.~-][\p{L}\p{N}\p{M}._~ %+-]*){0,3}$/u.test(row.name) || row.name.split("/").some((part) => part === "." || part === "..") ||
          !CATEGORIES.includes(row.category as LocalUsageCategory) || !Array.isArray(row.daily) || row.daily.length > span) throw new Error("Invalid repository identity");
      ids.add(row.id);
      const category = row.category as LocalUsageCategory;
      const seen = new Set<string>();
      const records = row.daily.map((value) => {
        const item = object(value);
        const date = item.day;
        if (typeof date !== "string" || !daily.has(date) || seen.has(date)) throw new Error("Invalid repository day");
        seen.add(date);
        const knownPrs = count(item.knownPrs), commits = count(item.commits);
        const categoryLimit = daily.get(date)!.categories[category];
        if (knownPrs > categoryLimit.knownPrs || categoryLimit.commitObserved && commits > categoryLimit.commits) throw new Error("Invalid repository accounting");
        const total = accounting.get(date) ?? { knownPrs: 0, commits: 0 };
        total.knownPrs = sum([total.knownPrs, knownPrs]); total.commits = sum([total.commits, commits]);
        const limit = totals(daily.get(date)!);
        if (total.knownPrs > limit.knownPrs || limit.commits !== null && commits > limit.commits) throw new Error("Invalid repository accounting");
        accounting.set(date, total);
        return { day: date, knownPrs, commits };
      });
      return { id: row.id, name: row.name, category, daily: records };
    });
    const attribution = new Map<string, { knownPrs: number; commits: number }>();
    for (const value of data.attribution) {
      const row = object(value);
      if (typeof row.day !== "string" || !daily.has(row.day) || attribution.has(row.day)) throw new Error("Invalid repository attribution date");
      const knownPrs = count(row.knownPrs), commits = count(row.commits);
      const limit = totals(daily.get(row.day)!);
      if (knownPrs > limit.knownPrs || limit.commits !== null && commits > limit.commits) throw new Error("Invalid repository attribution");
      attribution.set(row.day, { knownPrs, commits });
    }
    for (const date of new Set([...accounting.keys(), ...attribution.keys()])) {
      const assigned = attribution.get(date) ?? { knownPrs: 0, commits: 0 };
      const counted = accounting.get(date) ?? { knownPrs: 0, commits: 0 };
      if (counted.knownPrs !== assigned.knownPrs || counted.commits < assigned.commits || counted.commits > 0 && assigned.commits === 0) throw new Error("Invalid repository attribution totals");
    }
    return { rows, attribution, coveredDays };
  } catch { return null; }
}

function localHistory(raw: unknown, endDay: string, current: Map<string, DailyRow>): {
  daily: Map<string, DailyRow>; repositories: RepositorySnapshot;
} | null {
  if (raw === undefined) return null;
  try {
    const data = object(raw);
    if (data.version !== 1) throw new Error("Invalid activity history");
    const daily = rows(data.daily, endDay, 60);
    for (const [day, historical] of daily) {
      const recent = current.get(day);
      if (!recent) continue;
      for (const key of CATEGORIES) {
        const old = historical.categories[key], now = recent.categories[key];
        if (old.knownPrs !== now.knownPrs || old.input !== now.input || old.output !== now.output ||
            old.cacheRead !== now.cacheRead || old.commitObserved && old.commits !== now.commits ||
            old.prs !== null && old.prs !== now.prs) throw new Error("Inconsistent activity history");
      }
    }
    const repositories = repositoryRows(data.localRepositories, daily, 60);
    if (!repositories) throw new Error("Invalid repository history");
    repositories.coveredDays ??= new Set(daily.keys());
    return { daily, repositories };
  } catch { return null; }
}

function repositoryWindow(repositories: RepositorySnapshot | null, window: LocalUsageWindow<1 | 7 | 30 | 60>): LocalUsageRepositories {
  if (repositories === null) return window.repositories;
  const rows = repositories.rows.map((row) => {
    const days = row.daily.filter((day) => day.day >= window.startDay && day.day <= window.endDay);
    const category = window.categories[row.category];
    const knownPrs = category.knownPrs === null ? null : sum(days.map((day) => day.knownPrs));
    const knownCommits = category.knownCommits === null || category.knownCommits === undefined
      ? null : sum(days.map((day) => day.commits));
    const commits = category.commits === null ? null : knownCommits;
    return { id: row.id, name: row.name, category: row.category, knownPrs, commits, knownCommits,
      prs: category.prs === null ? null : knownPrs,
      comparison: emptyCountComparison() };
  }).filter((row) => (row.knownPrs ?? 0) + (row.knownCommits ?? 0) > 0)
    .sort((a, b) => (b.knownPrs ?? 0) - (a.knownPrs ?? 0) || (b.knownCommits ?? 0) - (a.knownCommits ?? 0) || a.name.localeCompare(b.name));
  const attribution = [...repositories.attribution].filter(([date]) => date >= window.startDay && date <= window.endDay).map(([, row]) => row);
  const assignedPrs = sum(attribution.map((row) => row.knownPrs)), assignedCommits = sum(attribution.map((row) => row.commits));
  const unattributedPrs = window.knownPrs === null ? null : window.knownPrs - assignedPrs;
  const unattributedCommits = window.knownCommits === null || window.knownCommits === undefined
    ? null : window.knownCommits - assignedCommits;
  const sharedCommits = window.knownCommits === null || window.knownCommits === undefined
    ? 0 : sum(rows.map((row) => row.knownCommits ?? 0)) - assignedCommits;
  const coverage = window.knownPrs === null && window.knownCommits == null ? "unavailable"
    : window.prs !== null && window.missingDays.length === 0 && unattributedPrs === 0 && unattributedCommits === 0 ? "ready" : "partial";
  return { coverage, rows, unattributedPrs, unattributedCommits, sharedCommits };
}

function datesCovered(window: LocalUsageWindow<1 | 7 | 30 | 60>, repositories: RepositorySnapshot | null): boolean {
  if (!repositories || window.missingDays.length) return false;
  if (!repositories.coveredDays) return true;
  return Array.from({ length: window.days }, (_, index) => offsetDay(window.startDay, index))
    .every((day) => repositories.coveredDays!.has(day));
}

function repositoryPrCovered(window: LocalUsageWindow, category: LocalUsageCategory,
  repositories: RepositorySnapshot | null): boolean {
  const exact = window.categories[category].prs;
  return exact !== null && datesCovered(window, repositories) &&
    sum(window.repositories.rows.filter((row) => row.category === category).map((row) => row.knownPrs ?? 0)) === exact;
}

function repositoryCommitsCovered(window: LocalUsageWindow, category: LocalUsageCategory,
  repositories: RepositorySnapshot | null, scope: CommitObservationScope): boolean {
  const commits = window.categories[category].commits;
  return scope !== "unknown" && commits !== null && datesCovered(window, repositories) &&
    (window.repositories.unattributedCommits === 0 || window.repositories.sharedCommits === 0) &&
    sum(window.repositories.rows.filter((row) => row.category === category).map((row) => row.knownCommits ?? 0)) === commits;
}

function windowCommitScope(window: LocalUsageWindow, daily: Map<string, DailyRow>, commitScope: CommitObservationScope): CommitObservationScope {
  if (commitScope !== "local-ref" || window.missingDays.length > 0) return "unknown";
  const dates = Array.from({ length: window.days }, (_, index) => offsetDay(window.startDay, index));
  const statuses = dates.map((day) => daily.get(day)?.commitStatus);
  if (statuses.some((status) => status !== "ready" && status !== "local-ref-ready")) return "unknown";
  return "local-ref";
}

function windowCategoryCommitScope(window: Pick<LocalUsageWindow, "days" | "startDay" | "endDay" | "missingDays">,
  daily: Map<string, DailyRow>, category: LocalUsageCategory, sourceScope: CommitObservationScope,
  sourceHasCategoryMetadata: boolean, legacyExact: boolean): CommitObservationScope {
  if (sourceScope === "unknown" || window.missingDays.length > 0) return "unknown";
  const dates = Array.from({ length: window.days }, (_, index) => offsetDay(window.startDay, index));
  const rows = dates.map((day) => daily.get(day));
  const hasDailyCategoryMetadata = rows.some((row) => row?.commitCategoryStatus?.[category] !== undefined);
  let statuses: (CommitCoverage | undefined)[] | undefined;
  if (hasDailyCategoryMetadata) statuses = rows.map((row) => row?.commitCategoryStatus?.[category]);
  else if (!sourceHasCategoryMetadata) {
    if (rows.some((row) => row?.commitStatus !== undefined)) statuses = rows.map((row) => row?.commitStatus);
    else if (legacyExact) statuses = dates.map(() => "ready");
  }
  if (!statuses || statuses.some((status) => status !== "ready" && status !== "local-ref-ready")) return "unknown";
  return sourceScope === "exact" && statuses.every((status) => status === "ready") ? "exact" : "local-ref";
}

function compareWindows(current: LocalUsageWindow, previous: LocalUsageWindow,
  currentRepositories: RepositorySnapshot | null, previousRepositories: RepositorySnapshot | null,
  currentDaily: Map<string, DailyRow>, previousDaily: Map<string, DailyRow>, comparisonDailyIsHistory: boolean,
  sources: LocalUsageSourceCoverage, activityScopeReady: boolean, commitScope: CommitObservationScope,
  categoryCommitScopes: CategoryCommitScopes, categoryCommitSourceMetadata: Record<LocalUsageCategory, boolean>,
  categoryCommitLegacyExact: Record<LocalUsageCategory, boolean>, tokenScopeReady: boolean): void {
  const complete = current.missingDays.length === 0 && previous.missingDays.length === 0;
  const tokenReady = tokenComparisonReady(current, sources, tokenScopeReady) && tokenComparisonReady(previous, sources, tokenScopeReady);
  const localRefCommits = (current.days === 1 || current.days === 7) && complete && !activityScopeReady &&
    (current.days === 1 || comparisonDailyIsHistory) &&
    windowCommitScope(current, currentDaily, commitScope) === "local-ref" &&
    windowCommitScope(previous, previousDaily, commitScope) === "local-ref";
  const categories = {} as LocalUsageComparison["categories"];
  const knownCategories = {} as Record<LocalUsageCategory, LocalUsageCountComparison>;
  const comparableCategoryScopes = {} as CategoryCommitScopes;
  let hasKnownCategoryCommits = false;
  for (const key of CATEGORIES) {
    const currentScope = windowCategoryCommitScope(current, currentDaily, key, categoryCommitScopes[key],
      categoryCommitSourceMetadata[key], categoryCommitLegacyExact[key]);
    const previousScope = windowCategoryCommitScope(previous, previousDaily, key, categoryCommitScopes[key],
      categoryCommitSourceMetadata[key], categoryCommitLegacyExact[key]);
    const scope = currentScope === previousScope ? currentScope : "unknown";
    const historyQualified = scope === "exact" || (scope === "local-ref" &&
      (current.days === 1 || current.days === 7 && comparisonDailyIsHistory));
    const comparable = complete && historyQualified;
    comparableCategoryScopes[key] = comparable ? scope : "unknown";
    categories[key] = {
      prs: complete ? weekChange(current.categories[key].prs, previous.categories[key].prs) : null,
      commits: comparable && scope === "exact" ? weekChange(current.categories[key].commits, previous.categories[key].commits) : null,
    };
    knownCategories[key] = { prs: null, commits: comparable && scope === "local-ref"
      ? weekChange(current.categories[key].commits, previous.categories[key].commits) : null };
    if (knownCategories[key].commits !== null) hasKnownCategoryCommits = true;
  }
  current.comparison = { startDay: previous.startDay, endDay: previous.endDay,
    missingDays: previous.missingDays, unavailableTokenDays: previous.unavailableTokenDays,
    prs: complete ? weekChange(current.prs, previous.prs) : null,
    commits: complete && activityScopeReady ? weekChange(current.commits, previous.commits) : null,
    ...(localRefCommits ? { known: { prs: null, commits: weekChange(current.commits, previous.commits) } } : {}),
    ...(hasKnownCategoryCommits ? { knownCategories } : {}),
    totalTokens: complete && tokenReady
      ? weekChange(current.totalTokens, previous.totalTokens) : null, categories };
  const priorRows = new Map(previous.repositories.rows.map((row) => [row.id, row]));
  for (const row of current.repositories.rows) {
    const prior = priorRows.get(row.id);
    const scope = comparableCategoryScopes[row.category];
    const categoryCovered = repositoryCommitsCovered(current, row.category, currentRepositories, scope) &&
      repositoryCommitsCovered(previous, row.category, previousRepositories, scope);
    const comparison = categoryCovered ? weekChange(row.commits, prior?.commits ?? 0) : null;
    row.comparison = {
      prs: repositoryPrCovered(current, row.category, currentRepositories) &&
        repositoryPrCovered(previous, row.category, previousRepositories)
        ? weekChange(row.prs, prior?.prs ?? 0) : null,
      commits: scope === "exact" ? comparison : null,
    };
    if (scope === "local-ref") row.knownComparison = { prs: null, commits: comparison };
  }
}

function project(raw: unknown, now: number): LocalUsageResponse {
  const snapshot = object(raw);
  const asOf = count(snapshot.updatedAt);
  if (snapshot.version !== 1 || snapshot.timeZone !== "Asia/Shanghai" || !asOf || asOf > now + 5 * 60_000 ||
      (snapshot.status !== "ready" && snapshot.status !== "partial")) throw new Error("Invalid activity snapshot");
  const endDay = chinaDay(asOf);
  const daily = rows(snapshot.daily, endDay);
  const { coverage: sources, activityScopeReady, commitScope, categoryCommitScopes, categoryCommitSourceMetadata,
    categoryCommitLegacyExact, tokenScopeReady } = sourceCoverage(snapshot.sources);
  const prs = prSourceCoverage(snapshot.prSources);
  const rawPrCoverage = object(snapshot.prCoverage);
  const prCoverage = {} as Record<LocalUsageCategory, "ready" | "partial">;
  for (const key of CATEGORIES) {
    const value = rawPrCoverage[key];
    if (value !== "ready" && value !== "partial") throw new Error("Invalid PR coverage");
    prCoverage[key] = value;
  }
  const rawSources = snapshot.prSources as Record<string, unknown>[];
  const categorized = rawSources.every((source) => CATEGORIES.includes(source.category as LocalUsageCategory));
  if (prs.total > 0 && categorized && !rawSources.some((source) => source.category === "unclassified") &&
      [...daily.values()].every((row) => row.categories.unclassified.knownPrs === 0)) {
    prCoverage.unclassified = "ready";
    for (const row of daily.values()) row.categories.unclassified.prs = 0;
  }
  const observedCategories = new Set(categorized ? rawSources.filter((source) => source.status === "ok" || source.status === "stale").map((source) => source.category as LocalUsageCategory) : CATEGORIES);
  const prComplete = prs.total > 0 && prs.ready === prs.total && CATEGORIES.every((key) => prCoverage[key] === "ready");
  const repositories = repositoryRows(snapshot.localRepositories, daily);
  const historical = localHistory(snapshot.localHistory, endDay, daily);
  const comparisonDaily = historical?.daily ?? daily;
  const comparisonRepositories = historical?.repositories ?? repositories;
  const stale = chinaDay(now) !== endDay || now - asOf > STALE_AFTER_MS;
  const effectiveCommitScope: CommitObservationScope = stale ? "unknown" : commitScope;
  const effectiveCategoryCommitScopes = Object.fromEntries(CATEGORIES.map((key) => [key,
    stale ? "unknown" : categoryCommitScopes[key]])) as CategoryCommitScopes;
  const effectiveActivityScopeReady = !stale && activityScopeReady;
  const windows = {} as Record<"1" | "7" | "30", LocalUsageWindow>;
  for (const days of WINDOWS) {
    const window = buildWindow(days, endDay, asOf, daily, sources, prs, prComplete, prCoverage, observedCategories,
      effectiveCommitScope, effectiveCategoryCommitScopes);
    window.repositories = repositoryWindow(repositories, window);
    if (sources.total === 0 || sources.ready !== sources.total) window.repositories.coverage = window.repositories.coverage === "unavailable" ? "unavailable" : "partial";
    const previous = buildWindow(days, offsetDay(window.startDay, -1), asOf, comparisonDaily,
      sources, prs, prComplete, prCoverage, observedCategories, effectiveCommitScope, effectiveCategoryCommitScopes);
    previous.repositories = repositoryWindow(comparisonRepositories, previous);
    compareWindows(window, previous, historical?.repositories ?? repositories, comparisonRepositories,
      daily, comparisonDaily, historical !== null, sources, effectiveActivityScopeReady, effectiveCommitScope,
      effectiveCategoryCommitScopes, categoryCommitSourceMetadata, categoryCommitLegacyExact, tokenScopeReady);
    windows[String(days) as "1" | "7" | "30"] = window;
  }
  const status = stale ? "stale" : snapshot.status === "ready" && windows["30"].coverage === "ready" ? "ready" : "partial";
  const recentTrend = trend(windows["30"], daily, sources, effectiveActivityScopeReady, effectiveCommitScope,
    effectiveCategoryCommitScopes, tokenScopeReady,
    prs, prComplete, prCoverage, observedCategories, 30, repositories);
  const baseline = trend({ ...windows["30"], startDay: offsetDay(endDay, -59) }, comparisonDaily,
    sources, effectiveActivityScopeReady, effectiveCommitScope, effectiveCategoryCommitScopes, tokenScopeReady,
    prs, prComplete, prCoverage,
    observedCategories, 60, comparisonRepositories);
  const { history, retained, retainedAgents } = tokenHistory(snapshot.trendHistory, endDay, recentTrend, baseline);
  const projectTokens = createLocalTokenProjector(new Date(now));
  const recentObservations = new Map<string, DailyTokenObservation>();
  const recentAgentRows = new Map<string, RetainedAgentTokenRow[]>();

  function observe(row: LocalUsageTrendDay, rawDay: DailyRow | undefined) {
    if (row.tokenStatus === "unavailable") return;
    const saved = retained.get(row.day);
    const matches = (tokens: DailyTokenObservation) => tokens.cacheRead === row.cacheRead && tokens.input + tokens.output === row.newTokens;
    if (rawDay && rawDay.tokenStatus !== "unavailable") {
      const { input, output, cacheRead } = totals(rawDay);
      const current = { input, output, cacheRead, models: [] };
      if (matches(current)) return saved && sameTokenAmounts(current, saved) ? saved : current;
    }
    if (saved && matches(saved)) return saved;
  }

  function attachAgentTokens(row: LocalUsageTrendDay, rawDay: DailyRow | undefined): RetainedAgentTokenRow[] | undefined {
    if (row.tokenStatus === "unavailable" || row.totalTokens === null) return undefined;
    const saved = retainedAgents.get(row.day);
    if (!saved) return undefined;
    if (saved.newTokens !== row.newTokens || saved.cacheRead !== row.cacheRead || saved.totalTokens !== row.totalTokens) return undefined;
    if (rawDay && rawDay.tokenStatus !== "unavailable" && saved.input !== undefined && saved.output !== undefined) {
      const { input, output, cacheRead } = totals(rawDay);
      if (input !== saved.input || output !== saved.output || cacheRead !== saved.cacheRead) return undefined;
    }
    if (!row.agentTokens) row.agentTokens = publicAgentTokens(saved.agentTokens);
    return saved.agentTokens;
  }

  for (const row of recentTrend) {
    const rawDay = daily.get(row.day);
    const attached = attachAgentTokens(row, rawDay);
    if (attached) recentAgentRows.set(row.day, attached);
    const observation = observe(row, rawDay);
    if (!observation) continue;
    recentObservations.set(row.day, observation);
    row.tokenDetails = { ...projectTokens([observation], row.tokenStatus), cacheRead: observation.cacheRead };
  }
  for (const row of history) {
    const rawDay = daily.get(row.day) ?? comparisonDaily.get(row.day);
    attachAgentTokens(row, rawDay);
    if (row.tokenDetails) continue;
    const observation = observe(row, rawDay);
    if (observation) row.tokenDetails = { ...projectTokens([observation], row.tokenStatus), cacheRead: observation.cacheRead };
  }
  for (const window of Object.values(windows)) {
    const windowDays = recentTrend.filter((row) => row.day >= window.startDay && row.day <= window.endDay);
    const observations = windowDays
      .map((row) => recentObservations.get(row.day))
      .filter((obs): obs is DailyTokenObservation => obs !== undefined);
    const tokenDetails = projectTokens(observations, window.tokenCoverage);
    tokenDetails.teams = buildTeamBreakdown(window, windowDays, recentObservations, recentAgentRows, projectTokens);
    window.tokenDetails = tokenDetails;
  }

  const sixty = buildWindow(60, endDay, asOf, comparisonDaily, sources, prs, prComplete, prCoverage, observedCategories,
    effectiveCommitScope, effectiveCategoryCommitScopes);
  sixty.repositories = repositoryWindow(comparisonRepositories, sixty);
  if (sources.total === 0 || sources.ready !== sources.total || !datesCovered(sixty, comparisonRepositories)) sixty.repositories.coverage = sixty.repositories.coverage === "unavailable" ? "unavailable" : "partial";
  return { status, asOf, timeZone: "Asia/Shanghai", sourceCoverage: sources, prSourceCoverage: prs,
    prCoverage, windows, trend: recentTrend, history, sixtyDayRepositories: { startDay: sixty.startDay, endDay: sixty.endDay, repositories: sixty.repositories } };
}

interface RetainedAgentDay {
  input?: number;
  output?: number;
  newTokens: number;
  cacheRead: number;
  totalTokens: number;
  agentTokens: RetainedAgentTokenRow[];
}

function sumModelAmounts(models: ModelObservation[]): TokenAmounts {
  return models.reduce(
    (acc, row) => ({
      input: acc.input + row.input,
      output: acc.output + row.output,
      cacheRead: acc.cacheRead + row.cacheRead,
    }),
    { input: 0, output: 0, cacheRead: 0 },
  );
}

function buildTeamBreakdown(
  window: LocalUsageWindow,
  windowDays: LocalUsageTrendDay[],
  recentObservations: Map<string, DailyTokenObservation>,
  recentAgentRows: Map<string, RetainedAgentTokenRow[]>,
  projectTokens: ReturnType<typeof createLocalTokenProjector>,
): LocalUsageTeamBreakdown {
  if (window.tokenCoverage === "unavailable") {
    return { coverage: "unavailable", rows: [] };
  }

  interface MemberAcc {
    id: string;
    name: string;
    totalTokens: number;
    input: number;
    output: number;
    cacheRead: number;
    splitComplete: boolean;
    models: ModelObservation[];
    modelsComplete: boolean;
  }

  interface TeamAcc {
    teamId: string;
    teamName: string;
    totalTokens: number;
    input: number;
    output: number;
    cacheRead: number;
    splitComplete: boolean;
    models: ModelObservation[];
    modelsComplete: boolean;
    members: Map<string, MemberAcc>;
  }

  const teamsMap = new Map<string, TeamAcc>();
  let allAttributedHaveSplits = true;
  let allDaysWithTokensQualified = true;
  let attributedTotal = 0;
  let attributedInput = 0;
  let attributedOutput = 0;
  let attributedCacheRead = 0;
  const unattributedModels: ModelObservation[] = [];
  let unattributedModelsComplete = true;
  let windowObsInput = 0;
  let windowObsOutput = 0;
  let windowObsCacheRead = 0;
  let windowSplitsComplete = true;

  for (const dayRow of windowDays) {
    if (dayRow.tokenStatus === "unavailable" || dayRow.totalTokens === null) continue;
    const dayObs = recentObservations.get(dayRow.day);
    if (dayObs) {
      windowObsInput += dayObs.input;
      windowObsOutput += dayObs.output;
      windowObsCacheRead += dayObs.cacheRead;
    } else {
      windowSplitsComplete = false;
    }

    const agentRows = recentAgentRows.get(dayRow.day);
    if (!agentRows || agentRows.length === 0) {
      if (dayRow.totalTokens > 0) {
        allDaysWithTokensQualified = false;
        if (dayObs && sameTokenAmounts(sumModelAmounts(dayObs.models), dayObs)) {
          unattributedModels.push(...dayObs.models);
        } else {
          unattributedModelsComplete = false;
        }
      }
      continue;
    }

    let dayAttributedTotal = 0;
    const dayAttributedModelMap = new Map<string, ModelObservation>();
    let dayModelsComplete = Boolean(dayObs && sameTokenAmounts(sumModelAmounts(dayObs.models), dayObs));

    for (const row of agentRows) {
      dayAttributedTotal += row.totalTokens;
      attributedTotal += row.totalTokens;
      const hasSplit = row.input !== undefined && row.output !== undefined && row.cacheRead !== undefined;
      if (hasSplit) {
        attributedInput += row.input!;
        attributedOutput += row.output!;
        attributedCacheRead += row.cacheRead!;
      } else {
        allAttributedHaveSplits = false;
        allDaysWithTokensQualified = false;
      }

      const rowModels = row.models ?? [];
      const rowModelsComplete =
        row.totalTokens === 0 ||
        (hasSplit &&
          rowModels.length > 0 &&
          sameTokenAmounts(sumModelAmounts(rowModels), {
            input: row.input!,
            output: row.output!,
            cacheRead: row.cacheRead!,
          }));
      if (!rowModelsComplete) dayModelsComplete = false;

      if (rowModels.length > 0) {
        for (const m of rowModels) {
          const key = `${m.provider}\0${m.model}`;
          const prev = dayAttributedModelMap.get(key);
          if (prev) {
            prev.input += m.input;
            prev.output += m.output;
            prev.cacheRead += m.cacheRead;
          } else {
            dayAttributedModelMap.set(key, { ...m });
          }
        }
      }

      let team = teamsMap.get(row.teamId);
      if (!team) {
        team = {
          teamId: row.teamId,
          teamName: row.teamName,
          totalTokens: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          splitComplete: true,
          models: [],
          modelsComplete: true,
          members: new Map(),
        };
        teamsMap.set(row.teamId, team);
      } else {
        team.teamName = row.teamName;
      }

      team.totalTokens += row.totalTokens;
      if (hasSplit) {
        team.input += row.input!;
        team.output += row.output!;
        team.cacheRead += row.cacheRead!;
      } else {
        team.splitComplete = false;
      }
      if (!rowModelsComplete) team.modelsComplete = false;
      team.models.push(...rowModels);

      const memberKey = `${row.id}\0${row.name}`;
      let member = team.members.get(memberKey);
      if (!member) {
        member = {
          id: row.id,
          name: row.name,
          totalTokens: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          splitComplete: true,
          models: [],
          modelsComplete: true,
        };
        team.members.set(memberKey, member);
      }
      member.totalTokens += row.totalTokens;
      if (hasSplit) {
        member.input += row.input!;
        member.output += row.output!;
        member.cacheRead += row.cacheRead!;
      } else {
        member.splitComplete = false;
      }
      if (!rowModelsComplete) member.modelsComplete = false;
      member.models.push(...rowModels);
    }

    const dayUnattributed = dayRow.totalTokens - dayAttributedTotal;
    if (dayUnattributed > 0) {
      if (dayModelsComplete && dayObs) {
        const dayModelMap = new Map<string, ModelObservation>();
        for (const m of dayObs.models) {
          const key = `${m.provider}\0${m.model}`;
          const prev = dayModelMap.get(key);
          if (prev) {
            prev.input += m.input;
            prev.output += m.output;
            prev.cacheRead += m.cacheRead;
          } else {
            dayModelMap.set(key, { ...m });
          }
        }
        let covered = true;
        for (const [key, attr] of dayAttributedModelMap) {
          const total = dayModelMap.get(key);
          if (!total || total.input < attr.input || total.output < attr.output || total.cacheRead < attr.cacheRead) {
            covered = false;
            break;
          }
          total.input -= attr.input;
          total.output -= attr.output;
          total.cacheRead -= attr.cacheRead;
        }
        if (covered) {
          for (const rem of dayModelMap.values()) {
            if (rem.input + rem.output + rem.cacheRead > 0) unattributedModels.push(rem);
          }
        } else {
          unattributedModelsComplete = false;
        }
      } else {
        unattributedModelsComplete = false;
      }
    }
  }

  const windowReady = window.tokenCoverage === "ready";
  const rows: LocalUsageTeamRow[] = [...teamsMap.values()]
    .map((team) => {
      const members: LocalUsageTeamMemberRow[] = [...team.members.values()]
        .map((member) => ({
          id: member.id,
          name: member.name,
          totalTokens: member.totalTokens,
          input: member.splitComplete ? member.input : null,
          output: member.splitComplete ? member.output : null,
          cacheRead: member.splitComplete ? member.cacheRead : null,
          estimatedCost: projectTokens.estimateModels(member.models, windowReady && member.modelsComplete),
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return {
        teamId: team.teamId,
        teamName: team.teamName,
        totalTokens: team.totalTokens,
        input: team.splitComplete ? team.input : null,
        output: team.splitComplete ? team.output : null,
        cacheRead: team.splitComplete ? team.cacheRead : null,
        estimatedCost: projectTokens.estimateModels(team.models, windowReady && team.modelsComplete),
        members,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.teamName.localeCompare(b.teamName) || a.teamId.localeCompare(b.teamId));

  let unattributed: LocalUsageTeamUnattributed | undefined;
  const windowTotal = window.totalTokens ?? 0;
  if (window.totalTokens !== null && windowTotal > attributedTotal) {
    const canComputeResidualSplit =
      windowSplitsComplete &&
      allAttributedHaveSplits &&
      windowObsInput >= attributedInput &&
      windowObsOutput >= attributedOutput &&
      windowObsCacheRead >= attributedCacheRead;
    unattributed = {
      totalTokens: windowTotal - attributedTotal,
      input: canComputeResidualSplit ? windowObsInput - attributedInput : null,
      output: canComputeResidualSplit ? windowObsOutput - attributedOutput : null,
      cacheRead: canComputeResidualSplit ? windowObsCacheRead - attributedCacheRead : null,
      estimatedCost: projectTokens.estimateModels(unattributedModels, windowReady && unattributedModelsComplete),
    };
  }

  const coverage: LocalUsageCoverage =
    windowReady && (windowTotal === 0 || (windowSplitsComplete && allDaysWithTokensQualified))
      ? "ready"
      : rows.length > 0 || unattributed !== undefined
        ? "partial"
        : "unavailable";

  return {
    coverage,
    rows,
    ...(unattributed !== undefined ? { unattributed } : {}),
  };
}

function tokenHistory(raw: unknown, endDay: string, recent: LocalUsageTrendDay[], baseline: LocalUsageTrendDay[]) {
  const result = new Map<string, LocalUsageTrendDay>();
  const retained = new Map<string, DailyTokenObservation>();
  const retainedAgents = new Map<string, RetainedAgentDay>();
  try {
    if (raw !== undefined) {
      const data = object(raw);
      if (data.version !== 1 || !Array.isArray(data.daily) || data.daily.length > MAX_USAGE_HISTORY_DAYS) throw new Error("Invalid token history");
      for (const value of data.daily) {
        const row = object(value), day = row.day;
        dayNumber(day);
        if (typeof day !== "string" || day < offsetDay(endDay, 1 - MAX_USAGE_HISTORY_DAYS) || day > endDay || result.has(day)
          || !["ready", "partial", "unavailable"].includes(String(row.tokenStatus))) throw new Error("Invalid token history day");
        const missing = row.tokenStatus === "unavailable";
        const newTokens = missing && row.newTokens === null ? null : count(row.newTokens);
        const cacheRead = missing && row.cacheRead === null ? null : count(row.cacheRead);
        const totalTokens = missing && row.totalTokens === null ? null : count(row.totalTokens);
        if (missing ? [newTokens, cacheRead, totalTokens].some((value) => value !== null)
          : newTokens === null || cacheRead === null || totalTokens !== sum([newTokens, cacheRead])) throw new Error("Invalid token history accounting");
        if (newTokens !== null && cacheRead !== null) {
          const observation = retainedTokenObservation(row, newTokens, cacheRead);
          if (observation) retained.set(day, observation);
          if (totalTokens !== null) {
            const agentTokens = retainedAgentTokens(row.agentTokens, totalTokens, observation);
            if (agentTokens) {
              const split = observation ? { input: observation.input, output: observation.output } : {};
              retainedAgents.set(day, { ...split, newTokens, cacheRead, totalTokens, agentTokens });
            }
          }
        }
        const empty = () => ({ prs: null, knownPrs: null, commits: null });
        result.set(day, { day, coverage: "unavailable", tokenStatus: row.tokenStatus as LocalUsageTokenStatus,
          ...empty(), newTokens, cacheRead, totalTokens, categories: { work: empty(), personal: empty(), unclassified: empty() },
          wow: { prs: null, commits: null, newTokens: null, totalTokens: null } });
      }
    }
  } catch { result.clear(); retained.clear(); retainedAgents.clear(); }
  for (const row of [...baseline, ...recent]) {
    const known = result.get(row.day);
    result.set(row.day, row.tokenStatus === "unavailable" && known && known.tokenStatus !== "unavailable"
      ? { ...row, tokenStatus: "partial", newTokens: known.newTokens, cacheRead: known.cacheRead, totalTokens: known.totalTokens,
        wow: { ...row.wow, newTokens: null, totalTokens: null } } : row);
  }
  for (const row of result.values()) {
    if (recent.some((recent) => recent.day === row.day)) continue;
    const previous = result.get(offsetDay(row.day, -7));
    if (row.tokenStatus === "ready" && previous?.tokenStatus === "ready") row.wow = { ...row.wow,
      newTokens: weekChange(row.newTokens, previous.newTokens), totalTokens: weekChange(row.totalTokens, previous.totalTokens) };
  }
  return { history: [...result.values()].sort((a, b) => a.day.localeCompare(b.day)), retained, retainedAgents };
}

const unavailable: LocalUsageResponse = { status: "unavailable", asOf: null, timeZone: "Asia/Shanghai",
  sourceCoverage: null, prSourceCoverage: null, prCoverage: null, windows: null, trend: [] };

export function createLocalUsageProvider({ file = DEFAULT_LOCAL_FILE,
  mergedFile = join(homedir(), ".local", "share", "mymausbot", "usage", "merged-v1.json"),
  githubFile = join(homedir(), ".local", "share", "mymausbot", "usage", "github-profile-v1.json"),
  contributionsFile, teamPrProvider, teamPrFile, now = Date.now }: {
  file?: string; mergedFile?: string; githubFile?: string; contributionsFile?: string;
  teamPrProvider?: Pick<LocalTeamPrProvider, "getOptional">; teamPrFile?: string; now?: () => number;
} = {}) {
  let lastGood: LocalUsageResponse | null = null;
  const readMerged = createLocalUsageMergedReader(mergedFile, now);
  const readGithub = createLocalUsageGithubReader(githubFile, now);
  const readContributions = createLocalContributionsReader(contributionsFile ??
    (file === DEFAULT_LOCAL_FILE ? DEFAULT_CONTRIBUTIONS_FILE : join(dirname(file), "contributions-v2.json")), now);
  const effectiveTeamPr = teamPrProvider ?? createLocalTeamPrProvider({
    ...(teamPrFile ? { file: teamPrFile } : file !== DEFAULT_LOCAL_FILE ? { file: join(dirname(file), "team-pr-latest.json") } : {}),
    autoRefreshOnStale: file === DEFAULT_LOCAL_FILE && !teamPrFile,
    now,
  });
  return {
    async get(): Promise<LocalUsageResponse> {
      let local: LocalUsageResponse;
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("Invalid activity file");
        const data = await readFile(file, "utf8");
        if (Buffer.byteLength(data) > MAX_FILE_BYTES) throw new Error("Invalid activity file");
        lastGood = project(JSON.parse(data), now());
        local = lastGood;
      } catch {
        local = lastGood ? {
          ...lastGood,
          status: "stale",
          windows: lastGood.windows ? Object.fromEntries(
            Object.entries(lastGood.windows).map(([key, window]) => [key, {
              ...window,
              repositories: { ...window.repositories, rows: window.repositories.rows.map((row) => {
                const { knownComparison: _unused, ...rest } = row;
                return rest;
              }) },
              comparison: (() => {
                const { known: _unusedKnown, knownCategories: _unusedCategories, ...rest } = window.comparison;
                return rest;
              })(),
            }]),
          ) as LocalUsageResponse["windows"] : null,
        } : unavailable;
      }
      const merged = await readMerged();
      const github = await readGithub();
      const contributions = await readContributions();
      const teamPr = await effectiveTeamPr.getOptional();
      return {
        ...local,
        ...(merged ? { merged } : {}),
        ...(github ? { github } : {}),
        contributions,
        ...(teamPr ? { teamPr } : {}),
      };
    },
  };
}
