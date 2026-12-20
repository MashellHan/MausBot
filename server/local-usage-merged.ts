import { readFile, stat } from "node:fs/promises";
import { MAX_USAGE_HISTORY_DAYS } from "../shared/local-usage-range.ts";
import type { LocalUsageCategory, LocalUsageCoverage, LocalUsageMergedCounts, LocalUsageMergedResponse,
  LocalUsageMergedTrendDay, LocalUsageMergedWindow, LocalUsagePeriodChange } from "../shared/local-dashboard.ts";

const CATEGORIES: LocalUsageCategory[] = ["work", "personal", "unclassified"];
const WINDOWS = [1, 7, 30] as const;
const DAY_MS = 86_400_000;
const STALE_MS = 15 * 60_000;
const MAX_BYTES = 16 * 1024 * 1024;
const OPAQUE = /^[0-9a-f]{64}$/;
const CHINA_DATE = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });
type Category = LocalUsageCategory;
type SourceStatus = "ready" | "partial" | "stale" | "unavailable";
type Repo = { id: string; name: string };
type Pr = { key: string; at: number; day: string; category: Category; repository: Repo; commits: string[] };
type Commit = { key: string; at: number; day: string; category: Category; repository: Repo };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid remote Usage record");
  return value as Record<string, unknown>;
}

function instant(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new Error("Invalid remote Usage instant");
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error("Invalid remote Usage instant");
  return at;
}

function day(at: number): string {
  const parts = Object.fromEntries(CHINA_DATE.formatToParts(new Date(at)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shift(value: string, offset: number): string {
  const at = Date.parse(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value) {
    throw new Error("Invalid remote Usage date");
  }
  return new Date(at + offset * DAY_MS).toISOString().slice(0, 10);
}

function category(value: unknown): Category {
  if (!CATEGORIES.includes(value as Category)) throw new Error("Invalid remote Usage category");
  return value as Category;
}

function opaque(value: unknown): string {
  if (typeof value !== "string" || !OPAQUE.test(value)) throw new Error("Invalid remote Usage identity");
  return value;
}

function repository(value: unknown): Repo {
  const row = object(value);
  const name = row.name;
  if (typeof name !== "string" || !name || name.length > 200 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error("Invalid remote repository name");
  return { id: opaque(row.id), name };
}

function change(current: number | null, previous: number | null): LocalUsagePeriodChange {
  if (current === null || previous === null) return null;
  if (previous === 0) return current === 0 ? 0 : "new";
  return (current - previous) / previous * 100;
}

function countsFrom(knownPrs: number, knownCommits: number, complete: boolean): LocalUsageMergedCounts {
  return { prs: complete ? knownPrs : null, knownPrs, commits: complete ? knownCommits : null, knownCommits };
}

function pushBucket<T>(map: Map<string, T[]>, key: string, item: T): void {
  const bucket = map.get(key);
  if (bucket) bucket.push(item); else map.set(key, [item]);
}

function collectRange<T>(byDay: Map<string, T[]>, startDay: string, days: number): T[] {
  if (days === 1) return byDay.get(startDay) ?? [];
  const out: T[] = [];
  for (let i = 0; i < days; i += 1) {
    const bucket = byDay.get(shift(startDay, i));
    if (bucket) for (const item of bucket) out.push(item);
  }
  return out;
}

type MergedMeta = {
  capturedAt: number; endDay: string; complete: boolean; unavailable: boolean; hasStaleSource: boolean;
  response: LocalUsageMergedResponse;
};

function mergedStatus(meta: Omit<MergedMeta, "response">, now: number, currentDay: string): SourceStatus {
  return meta.unavailable ? "unavailable"
    : now - meta.capturedAt > STALE_MS || currentDay !== meta.endDay || meta.hasStaleSource ? "stale"
      : meta.complete ? "ready" : "partial";
}

function projectionMeta(raw: unknown, now: number, currentDay: string): MergedMeta {
  const snapshot = object(raw);
  const asOf = instant(snapshot.asOfAt), capturedAt = instant(snapshot.capturedAt);
  if (snapshot.version !== 1 || asOf > now + 5 * 60_000 || capturedAt < asOf || capturedAt > now + 5 * 60_000) {
    throw new Error("Invalid remote Usage snapshot");
  }
  const endDay = day(asOf), sixtyFirstDay = shift(endDay, -59), extendedFirstDay = shift(endDay, 1 - MAX_USAGE_HISTORY_DAYS);
  const declaredStart = String(snapshot.windowStartDay);
  shift(declaredStart, 0);
  if (declaredStart < extendedFirstDay || declaredStart > sixtyFirstDay
    || !Array.isArray(snapshot.sources) || snapshot.sources.length > 24) {
    throw new Error("Invalid remote Usage window");
  }
  const sourceIds = new Set<string>();
  let hasOlderItems = false;
  const sources = snapshot.sources.map((value) => {
    const source = object(value);
    const status = source.status as SourceStatus;
    if (!["ready", "partial", "stale", "unavailable"].includes(status) || !["github", "ghe", "ado"].includes(String(source.provider)) ||
        !Array.isArray(source.items) || source.items.length > 1000) throw new Error("Invalid remote Usage source");
    const sourceId = opaque(source.id);
    if (sourceIds.has(sourceId)) throw new Error("Duplicate remote Usage source");
    sourceIds.add(sourceId);
    const observedAt = source.capturedAt === undefined ? null : instant(source.capturedAt);
    if (status === "ready" && observedAt !== asOf || status === "stale" && (observedAt === null || observedAt > asOf)) {
      throw new Error("Invalid remote Usage source time");
    }
    const startDay = source.startDay === undefined ? declaredStart : String(source.startDay);
    shift(startDay, 0);
    if (startDay < declaredStart || startDay > endDay) throw new Error("Invalid remote source history range");
    category(source.category);
    const items: Pr[] = source.items.map((value) => {
      const item = object(value), at = instant(item.at), repo = repository(item.repository);
      if (at > asOf || !Array.isArray(item.commits) || item.commits.length > 1000) throw new Error("Invalid remote PR");
      const commits = item.commits.map(opaque);
      if (new Set(commits).size !== commits.length) throw new Error("Duplicate original commit in PR");
      return { key: opaque(item.key), at, day: day(at), category: category(item.category), repository: repo, commits };
    }).filter((item) => {
      const kept = item.day >= extendedFirstDay && item.day >= declaredStart && item.day <= endDay;
      if (kept && item.day < sixtyFirstDay) hasOlderItems = true;
      return kept;
    });
    return { status, items, startDay, endDay: observedAt === null ? null : day(observedAt) };
  });
  const sourceCoverage = { total: sources.length, ready: 0, partial: 0, stale: 0, unavailable: 0 };
  for (const source of sources) sourceCoverage[source.status]++;
  const complete = sourceCoverage.total > 0 && sourceCoverage.ready === sourceCoverage.total;
  const indexSlice = (minDay: string) => {
    const byPr = new Map<string, Pr>();
    for (const source of sources) for (const item of source.items) {
      if (item.day < minDay) continue;
      const previous = byPr.get(item.key);
      if (!previous) { byPr.set(item.key, item); continue; }
      if (previous.at !== item.at || previous.repository.id !== item.repository.id || JSON.stringify(previous.commits) !== JSON.stringify(item.commits)) {
        throw new Error("Conflicting remote PR identity");
      }
      if (previous.category !== item.category) byPr.set(item.key, { ...previous, category: "unclassified" });
    }
    const prs = [...byPr.values()];
    const occurrences = prs.flatMap((pr) => pr.commits.map((key) => ({ key, at: pr.at, day: pr.day,
      category: pr.category, repository: pr.repository, prKey: pr.key }))).sort((a, b) => a.at - b.at || a.prKey.localeCompare(b.prKey));
    const byRepoCommit = new Map<string, (typeof occurrences)[number]>(), byCommit = new Map<string, Commit>();
    const categories = new Map<string, Set<Category>>(), days = new Map<string, Set<string>>(), repeats = new Map<string, number>();
    for (const item of occurrences) {
      const key = `${item.repository.id}:${item.key}`;
      if (!byRepoCommit.has(key)) byRepoCommit.set(key, item);
      if (!byCommit.has(item.key)) byCommit.set(item.key, item);
      const priorCategories = categories.get(item.key);
      if (priorCategories) priorCategories.add(item.category); else categories.set(item.key, new Set([item.category]));
      const priorDays = days.get(item.key);
      if (priorDays) priorDays.add(item.day); else days.set(item.key, new Set([item.day]));
      repeats.set(item.key, (repeats.get(item.key) ?? 0) + 1);
    }
    const prsByDay = new Map<string, Pr[]>(), commitsByDay = new Map<string, Commit[]>(), repoCommitsByDay = new Map<string, (typeof occurrences)[number][]>();
    for (const pr of prs) pushBucket(prsByDay, pr.day, pr);
    for (const item of byCommit.values()) pushBucket(commitsByDay, item.day, categories.get(item.key)!.size > 1 ? { ...item, category: "unclassified" } : item);
    for (const item of byRepoCommit.values()) pushBucket(repoCommitsByDay, item.day, item);
    const overlaps = { repeatedShas: [...repeats.values()].filter((count) => count > 1).length,
      categoryConflicts: [...categories.values()].filter((values) => values.size > 1).length,
      dayConflicts: [...days.values()].filter((values) => values.size > 1).length };
    return { prsByDay, commitsByDay, repoCommitsByDay, overlaps };
  };
  const extendedData = indexSlice(extendedFirstDay);
  const recentData = hasOlderItems ? indexSlice(sixtyFirstDay) : extendedData;

  const isComplete = (through: string, extended: boolean) => sourceCoverage.total > 0 && sources.every((source) =>
    source.status === "ready" && (!extended || through >= source.startDay && source.endDay !== null && through <= source.endDay));
  const categoryCountsFor = (selectedPrs: readonly Pr[], selectedCommits: readonly Commit[], done: boolean): Record<Category, LocalUsageMergedCounts> => {
    const p = { work: 0, personal: 0, unclassified: 0 }, c = { work: 0, personal: 0, unclassified: 0 };
    for (const item of selectedPrs) p[item.category] += 1;
    for (const item of selectedCommits) c[item.category] += 1;
    return { work: countsFrom(p.work, c.work, done), personal: countsFrom(p.personal, c.personal, done), unclassified: countsFrom(p.unclassified, c.unclassified, done) };
  };
  const totalsAt = (data: typeof extendedData, extended: boolean, days: 1 | 7 | 30 | 60, through: string) => {
    const startDay = shift(through, 1 - days), done = isComplete(through, extended);
    const selectedPrs = collectRange(data.prsByDay, startDay, days), selectedCommits = collectRange(data.commitsByDay, startDay, days);
    return { ...countsFrom(selectedPrs.length, selectedCommits.length, done), categories: categoryCountsFor(selectedPrs, selectedCommits, done) };
  };

  function makeWindow<Days extends 1 | 7 | 30 | 60>(
    data: typeof extendedData, extended: boolean, days: Days, through: string, withComparison = true,
  ): LocalUsageMergedWindow<Days> {
    const startDay = shift(through, 1 - days);
    const selectedPrs = collectRange(data.prsByDay, startDay, days), selectedCommits = collectRange(data.commitsByDay, startDay, days);
    const observed = !extended || sources.some((source) => source.status !== "unavailable" && through >= source.startDay
      && source.endDay !== null && through <= source.endDay) || selectedPrs.length > 0 || selectedCommits.length > 0;
    const done = isComplete(through, extended);
    const coverage: LocalUsageCoverage = !observed ? "unavailable" : done ? "ready"
      : sourceCoverage.total === 0 || sourceCoverage.unavailable === sourceCoverage.total ? "unavailable" : "partial";
    const total = countsFrom(selectedPrs.length, selectedCommits.length, done);
    const categoryCounts = categoryCountsFor(selectedPrs, selectedCommits, done);
    const repoRows = new Map<string, { repository: Repo; category: Category; prs: Set<string>; commits: Set<string> }>();
    const rowFor = (repo: Repo, kind: Category) => {
      const row = repoRows.get(repo.id) ?? { repository: repo, category: kind, prs: new Set<string>(), commits: new Set<string>() };
      if (row.category !== kind) row.category = "unclassified";
      repoRows.set(repo.id, row);
      return row;
    };
    for (const pr of selectedPrs) rowFor(pr.repository, pr.category).prs.add(pr.key);
    for (const item of collectRange(data.repoCommitsByDay, startDay, days)) rowFor(item.repository, item.category).commits.add(item.key);
    const repoAll = [...repoRows.values()].sort((a, b) => b.prs.size + b.commits.size - a.prs.size - a.commits.size || a.repository.name.localeCompare(b.repository.name));
    const displayed = repoAll.slice(0, 100);
    const shownPrs = done && displayed.length < repoAll.length ? new Set(displayed.flatMap((row) => [...row.prs])) : null;
    const shownCommits = done && displayed.length < repoAll.length ? new Set(displayed.flatMap((row) => [...row.commits])) : null;
    const sharedCommits = Math.max(0, repoAll.reduce((sum, row) => sum + row.commits.size, 0) - selectedCommits.length);
    const earlierStart = shift(startDay, -days), earlierEnd = shift(startDay, -1);
    let earlierPrs: Map<string, number> | null = null, earlierCommits: Map<string, number> | null = null;
    if (withComparison && done && displayed.length > 0) {
      earlierPrs = new Map();
      for (const pr of collectRange(data.prsByDay, earlierStart, days)) earlierPrs.set(pr.repository.id, (earlierPrs.get(pr.repository.id) ?? 0) + 1);
      earlierCommits = new Map();
      for (const item of collectRange(data.repoCommitsByDay, earlierStart, days)) earlierCommits.set(item.repository.id, (earlierCommits.get(item.repository.id) ?? 0) + 1);
    }
    const repoResults = displayed.map((row) => ({
      id: row.repository.id, name: row.repository.name, category: row.category,
      prs: done ? row.prs.size : null, knownPrs: row.prs.size,
      commits: done ? row.commits.size : null, knownCommits: row.commits.size,
      comparison: withComparison && done
        ? { prs: change(row.prs.size, earlierPrs?.get(row.repository.id) ?? 0), commits: change(row.commits.size, earlierCommits?.get(row.repository.id) ?? 0) }
        : { prs: null, commits: null },
    }));
    return { days, startDay, endDay: through, asOf, coverage, missingDays: [], ...total, categories: categoryCounts,
      repositories: { coverage: repoAll.length > displayed.length ? "partial" : coverage, rows: repoResults,
        unattributedPrs: !done ? null : shownPrs ? selectedPrs.length - shownPrs.size : 0,
        unattributedCommits: !done ? null : shownCommits ? selectedCommits.filter((item) => !shownCommits.has(item.key)).length : 0,
        sharedCommits },
      comparison: { startDay: earlierStart, endDay: earlierEnd, missingDays: [],
        prs: null, commits: null, categories: Object.fromEntries(CATEGORIES.map((key) => [key, { prs: null, commits: null }])) as LocalUsageMergedWindow["comparison"]["categories"] } };
  }

  const windows = {} as Record<"1" | "7" | "30", LocalUsageMergedWindow>;
  for (const size of WINDOWS) {
    const current = makeWindow(recentData, false, size, endDay, true), previous = totalsAt(recentData, false, size, shift(current.startDay, -1));
    current.comparison.prs = change(current.prs, previous.prs);
    current.comparison.commits = change(current.commits, previous.commits);
    for (const key of CATEGORIES) current.comparison.categories[key] = {
      prs: change(current.categories[key].prs, previous.categories[key].prs),
      commits: change(current.categories[key].commits, previous.categories[key].commits) };
    windows[String(size) as "1" | "7" | "30"] = current;
  }
  const makeTrend = (data: typeof extendedData, extended: boolean, span: number): LocalUsageMergedTrendDay[] =>
    Array.from({ length: span }, (_, index) => {
      const currentDay = shift(endDay, index + 1 - span);
      const current = makeWindow(data, extended, 1, currentDay, true), previous = totalsAt(data, extended, 1, shift(currentDay, -7));
      return { day: currentDay, coverage: current.coverage, prs: current.prs, knownPrs: current.knownPrs,
        commits: current.commits, knownCommits: current.knownCommits, categories: current.categories, repositories: current.repositories,
        wow: { prs: change(current.prs, previous.prs), commits: change(current.commits, previous.commits) } };
    });
  const trend = makeTrend(recentData, false, 30);
  const sixty = makeWindow(recentData, false, 60, endDay, false);
  const history = makeTrend(extendedData, true, MAX_USAGE_HISTORY_DAYS);
  const unavailable = sourceCoverage.total === 0 || sourceCoverage.unavailable === sourceCoverage.total;
  const meta = { capturedAt, endDay, complete, unavailable, hasStaleSource: sourceCoverage.stale > 0 };
  return { ...meta, response: { status: mergedStatus(meta, now, currentDay), asOf, timeZone: "Asia/Shanghai", sourceCoverage,
    overlaps: recentData.overlaps, windows, trend, history,
    sixtyDayRepositories: { startDay: sixty.startDay, endDay: sixty.endDay, repositories: sixty.repositories } } };
}

export function createLocalUsageMergedReader(file: string, now: () => number = Date.now) {
  let lastGood: LocalUsageMergedResponse | null = null;
  let cached: (MergedMeta & { ino: number; size: number; mtimeMs: number; ctimeMs: number }) | null = null;
  return async (): Promise<LocalUsageMergedResponse | undefined> => {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Invalid remote Usage file");
      const currentNow = now(), currentDay = day(currentNow);
      if (cached && cached.ino === info.ino && cached.size === info.size &&
          cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) {
        if (cached.capturedAt > currentNow + 5 * 60_000) throw new Error("Invalid remote Usage snapshot");
        const nextStatus = mergedStatus(cached, currentNow, currentDay);
        const result = cached.response.status === nextStatus ? cached.response : { ...cached.response, status: nextStatus };
        if (result.status !== "unavailable") lastGood = result;
        return result;
      }
      const bytes = await readFile(file);
      if (bytes.length > MAX_BYTES) throw new Error("Invalid remote Usage file");
      const meta = projectionMeta(JSON.parse(bytes.toString("utf8")), currentNow, currentDay);
      cached = { ...meta, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
      if (meta.response.status !== "unavailable") lastGood = meta.response;
      return meta.response;
    } catch {
      cached = null;
      return lastGood ? { ...lastGood, status: "stale" } : undefined;
    }
  };
}
