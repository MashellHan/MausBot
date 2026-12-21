import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { createLocalUsageProvider } from "./local-usage.ts";
import { withGithubUsageFixture } from "../scripts/testing/merged-usage-fixture.ts";
import { primaryUsageSnapshotFixture } from "../scripts/testing/primary-usage-fixture.ts";
import { localUsageView, profileUsageView, mergedUsageView, retainUsageSnapshot } from "../src/lib/local-usage-view.ts";
import { weeklyUsageTrend } from "../src/lib/local-usage-trends.ts";

const folders: string[] = [];
const day = (date: string, offset: number) => new Date(Date.parse(`${date}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const chinaDay = (timestamp: number) => new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

afterEach(async () => {
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

async function fixture(asOf: number, options: { partialPr?: boolean; missingDay?: string; unavailableDay?: string; oldestExtra?: boolean } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "mausbot-usage-"));
  folders.push(folder);
  const file = join(folder, "latest.json");
  const captureDay = chinaDay(asOf);
  const categories = (date: string) => ({
    work: { prs: options.partialPr ? null : 1, knownPrs: 1, commits: date === day(captureDay, -30) && options.oldestExtra ? 999 : 2,
      input: 10, output: 4, cacheRead: 50, cacheWrite: 3, reasoning: 2, newTokens: 14 },
    personal: { prs: 0, knownPrs: 0, commits: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0 },
    unclassified: { prs: 0, knownPrs: 0, commits: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0 },
  });
  const daily = Array.from({ length: 31 }, (_, index) => {
    const date = day(captureDay, index - 30);
    return { day: date, tokenStatus: date === options.unavailableDay ? "unavailable" : "ready", categories: categories(date) };
  }).filter((row) => row.day !== options.missingDay);
  const snapshot = {
    version: 1, updatedAt: asOf, timeZone: "Asia/Shanghai", status: options.partialPr ? "partial" : "ready",
    sources: [{ status: "ok" }],
    prSources: [{ status: "ok" }, ...(options.partialPr ? [{ status: "unavailable" }] : [])],
    prCoverage: { work: options.partialPr ? "partial" : "ready", personal: "ready", unclassified: "ready" },
    daily,
  };
  await writeFile(file, JSON.stringify(snapshot));
  return { file, snapshot };
}

async function historyFixture(asOf: number) {
  const { file, snapshot: base } = await fixture(asOf);
  const captureDay = chinaDay(asOf);
  const category = (level: number) => ({ prs: level, knownPrs: level, commits: level * 2,
    input: level * 10, output: level * 4, cacheRead: level * 50, cacheWrite: level * 3,
    reasoning: level * 2, newTokens: level * 14, totalTokens: level * 64 });
  const daily = Array.from({ length: 60 }, (_, index) => {
    const offset = index - 59;
    const level = offset === 0 ? 4 : offset >= -6 ? 2 : 1;
    return { day: day(captureDay, offset), tokenStatus: "ready", categories: {
      work: category(level), personal: category(0), unclassified: category(0),
    } };
  });
  const repositoryDaily = daily.map((row) => ({ day: row.day,
    knownPrs: row.categories.work.knownPrs, commits: row.categories.work.commits }));
  const repository = { id: "a".repeat(64), name: "github.com/example/sample", category: "work",
    daily: repositoryDaily };
  const snapshot = { ...base, daily: daily.slice(-31),
    prSources: [{ category: "work", status: "ok" }, { category: "personal", status: "ok" }],
    localRepositories: { version: 1, rows: [{ ...repository, daily: repositoryDaily.slice(-31) }], attribution: repositoryDaily.slice(-31) },
    localHistory: { version: 1, daily, localRepositories: { version: 1, rows: [repository], attribution: repositoryDaily } } };
  await writeFile(file, JSON.stringify(snapshot));
  return { file, snapshot };
}

describe("local Usage projection", () => {
  it("carries observed repository comparisons through the actual provider without mixing Profile or earlier definitions", async () => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file } = await historyFixture(asOf);
    const response = await createLocalUsageProvider({ file, githubFile: join(file, "..", "absent-profile.json"), mergedFile: join(file, "..", "absent-merged.json"), now: () => asOf }).get();
    const snapshot = withGithubUsageFixture(response);
    for (const window of Object.values(snapshot.github!.windows!)) {
      window.knownPrs = 444; window.knownCommits = 888;
      window.repositories.rows = [];
    }
    const view = localUsageView(snapshot);
    for (const key of ["1", "7", "30"] as const) {
      expect(view.windows![key]).toMatchObject(response.windows![key]);
      expect(view.windows![key].repositories.rows[0]!.name).toBe("github.com/example/sample");
      expect(view.windows![key].comparison.prs).not.toBeNull();
      expect(view.windows![key].comparison.commits).not.toBeNull();
      expect(profileUsageView(snapshot).windows![key]).toMatchObject({ prs: null, commits: null, knownPrs: 444, knownCommits: 888,
        comparison: { prs: null, commits: null } });
    }
    expect(view.trend.at(-1)).toMatchObject({ prs: 4, commits: 8, wow: { prs: 300, commits: 300 } });
    expect(view.windows!["30"].comparison.startDay).toBe("2026-09-11");
    expect(localUsageView({ ...snapshot, github: undefined })).toEqual(view);
  });

  it("projects fresh, partial and recovered commit evidence without turning unavailable data into zero", async () => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const read = async (now = asOf) => {
      const response = await createLocalUsageProvider({ file, now: () => now }).get();
      return { response, view: localUsageView(response) };
    };
    const fresh = await read();
    expect(fresh.view.windows!["1"]).toMatchObject({ commits: 8, knownCommits: 8 });

    const prior = structuredClone(snapshot);
    const partialSource = { status: "partial", commitStatus: "partial" };
    snapshot.sources = [partialSource];
    snapshot.status = "partial";
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      const today = rows.at(-1)!;
      today.categories.work.commits = 1;
      Object.assign(today, { commitStatus: "partial" });
    }
    snapshot.localRepositories.rows[0]!.daily.at(-1)!.commits = 1;
    snapshot.localRepositories.attribution.at(-1)!.commits = 1;
    snapshot.localHistory.localRepositories.rows[0]!.daily.at(-1)!.commits = 1;
    snapshot.localHistory.localRepositories.attribution.at(-1)!.commits = 1;
    await writeFile(file, JSON.stringify(snapshot));
    const partial = await read(asOf + 16 * 60_000);
    expect(partial.response.status).toBe("stale");
    expect(partial.response.windows!["1"]).toMatchObject({ commits: null, knownCommits: 1,
      coverage: "partial", categories: { work: { commits: null, knownCommits: 1 } } });
    expect(partial.view.windows!["1"]).toMatchObject({ commits: null, knownCommits: 1 });
    expect(partial.view.trend.at(-1)).toMatchObject({ commits: null, knownCommits: 1 });

    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      const today = rows.at(-1)!;
      (today.categories.personal as { commits: number | null }).commits = null;
    }
    await writeFile(file, JSON.stringify(snapshot));
    const stillKnown = await read();
    expect(stillKnown.view.windows!["1"]).toMatchObject({ commits: null, knownCommits: 1 });
    const unavailable = structuredClone(snapshot);
    for (const rows of [unavailable.daily, unavailable.localHistory.daily]) {
      for (const category of Object.values(rows.at(-1)!.categories)) {
        (category as { commits: number | null }).commits = null;
      }
    }
    await writeFile(file, JSON.stringify(unavailable));
    expect((await read()).view.windows!["1"].knownCommits).toBeNull();

    await writeFile(file, JSON.stringify(prior));
    const recovered = await read();
    expect(recovered.view.windows!["1"]).toMatchObject({ commits: 8, knownCommits: 8 });
  });

  it("keeps partial and unavailable legacy counts while retaining attributable repository commits", async () => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const today = snapshot.daily.at(-1)!;
    const yesterday = snapshot.daily.at(-2)!;
    const historyToday = snapshot.localHistory.daily.at(-1)!;
    const historyYesterday = snapshot.localHistory.daily.at(-2)!;
    (today.categories.personal as { commits: number | null }).commits = null;
    (historyToday.categories.personal as { commits: number | null }).commits = null;
    Object.assign(today, { commitStatus: "partial" });
    Object.assign(historyToday, { commitStatus: "partial" });
    for (const category of Object.values(yesterday.categories)) (category as { commits: number | null }).commits = null;
    for (const category of Object.values(historyYesterday.categories)) (category as { commits: number | null }).commits = null;
    Object.assign(yesterday, { commitStatus: "unavailable" });
    Object.assign(historyYesterday, { commitStatus: "unavailable" });
    snapshot.sources.push({ status: "missing" });
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows!["1"]).toMatchObject({ commits: null, coverage: "partial",
      repositories: { rows: [{ id: "a".repeat(64), commits: 8 }] } });
    expect(response.trend.at(-2)).toMatchObject({ commits: null, coverage: "partial" });
    expect(response.windows!["7"].commits).toBeNull();
  });

  it.each(["ready", "partial"] as const)("retains %s token history through unavailable baseline and recent rows without changing short windows", async (tokenStatus) => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const dates = ["2026-10-01", "2026-11-01"], missing = ["2026-10-02", "2026-11-02"];
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) if ([...dates, ...missing].includes(row.day)) row.tokenStatus = "unavailable";
    }
    await writeFile(file, JSON.stringify(snapshot));
    const baseline = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const history = { version: 1, daily: dates.map((day) => ({ day, tokenStatus, newTokens: 100, cacheRead: 20, totalTokens: 120 })) };
    await writeFile(file, JSON.stringify({ ...snapshot, trendHistory: history }));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows).toEqual(baseline.windows);
    expect(response.trend).toEqual(baseline.trend);
    expect(localUsageView(response)).toEqual(localUsageView(baseline));
    for (const date of dates) expect(response.history?.find((row) => row.day === date)).toMatchObject({
      tokenStatus: "partial", newTokens: 100, cacheRead: 20, totalTokens: 120, wow: { newTokens: null, totalTokens: null },
    });
    for (const range of ["60", "90", "6m"] as const) {
      const view = localUsageView(response, range);
      expect(view.windows).toEqual(localUsageView(baseline).windows);
      for (const date of dates) expect(view.trend.find((row) => row.day === date)).toMatchObject({ tokenStatus: "partial", totalTokens: 120 });
      for (const date of missing) expect(view.trend.find((row) => row.day === date)).toMatchObject({ tokenStatus: "unavailable", totalTokens: null });
    }
    const laterAsOf = Date.parse("2027-01-15T08:00:00Z"), later = await historyFixture(laterAsOf);
    expect(later.snapshot.localHistory.daily.some((row) => dates.includes(row.day))).toBe(false);
    await writeFile(later.file, JSON.stringify({ ...later.snapshot,
      trendHistory: { version: 1, daily: history.daily.map((row) => ({ ...row, tokenStatus: "partial" })) } }));
    const retained = localUsageView(await createLocalUsageProvider({ file: later.file, now: () => laterAsOf }).get(), "6m");
    for (const date of dates) expect(retained.trend.find((row) => row.day === date)).toMatchObject({
      tokenStatus: "partial", newTokens: 100, cacheRead: 20, totalTokens: 120,
    });
  });

  it("reads bounded token history while retaining legacy windows and rejecting invalid extensions", async () => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const baseline = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const history = { version: 1, daily: [
      { day: "2026-06-01", tokenStatus: "ready", newTokens: 10, cacheRead: 2, totalTokens: 12 },
      { day: "2026-06-02", tokenStatus: "partial", newTokens: 0, cacheRead: 0, totalTokens: 0 },
      { day: "2026-06-03", tokenStatus: "unavailable", newTokens: null, cacheRead: null, totalTokens: null },
    ] };
    await writeFile(file, JSON.stringify({ ...snapshot, trendHistory: history }));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows).toEqual(baseline.windows);
    expect(response.trend).toEqual(baseline.trend);
    expect(response.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ day: "2026-06-01", tokenStatus: "ready", totalTokens: 12 }),
      expect.objectContaining({ day: "2026-06-02", tokenStatus: "partial", totalTokens: 0 }),
      expect.objectContaining({ day: "2026-06-03", tokenStatus: "unavailable", totalTokens: null }),
      expect.objectContaining({ day: "2026-09-11", totalTokens: 64 }),
    ]));
    for (const patch of [{ day: "2026-11-10" }, { day: "2025-01-01" }, { totalTokens: 99 }, { newTokens: -1 }, { tokenStatus: "ready", cacheRead: null }]) {
      await writeFile(file, JSON.stringify({ ...snapshot, trendHistory: { version: 1, daily: [{ ...history.daily[0], ...patch }] } }));
      const invalid = await createLocalUsageProvider({ file, now: () => asOf }).get();
      expect(invalid.windows).toEqual(baseline.windows);
      expect(invalid.history?.some((row) => row.day === "2026-06-01")).toBe(false);
    }
  });

  it("keeps the original 60-day card deduplication independent of longer merge history", async () => {
    const asOf = Date.parse("2026-11-09T08:00:00Z");
    const { file } = await fixture(asOf);
    const mergedFile = join(dirname(file), "merged-v1.json");
    const id = (value: number) => value.toString(16).padStart(64, "0");
    const repository = { id: id(2), name: "github.com/example/project" };
    const source = { id: id(1), provider: "github", category: "work", status: "ready", capturedAt: new Date(asOf).toISOString(), items: [
      { key: id(3), at: "2026-11-08T01:00:00Z", category: "work", repository, commits: [id(10)] },
      { key: id(4), at: "2026-08-01T01:00:00Z", category: "personal", repository, commits: [id(10), id(11)] },
    ] };
    const raw = { version: 1, asOfAt: new Date(asOf).toISOString(), capturedAt: new Date(asOf).toISOString(),
      windowStartDay: day("2026-11-09", -59), sources: [source] };
    await writeFile(mergedFile, JSON.stringify(raw));
    const baseline = (await createLocalUsageProvider({ file, mergedFile, now: () => asOf }).get()).merged!;
    expect(baseline.history?.find((row) => row.day === "2026-08-01")?.coverage).toBe("unavailable");
    await writeFile(mergedFile, JSON.stringify({ ...raw, windowStartDay: day("2026-11-09", -190) }));
    const extended = (await createLocalUsageProvider({ file, mergedFile, now: () => asOf }).get()).merged!;
    expect(extended.windows).toEqual(baseline.windows);
    expect(extended.overlaps).toEqual(baseline.overlaps);
    expect(extended.trend).toEqual(baseline.trend);
    expect(extended.windows?.["7"]).toMatchObject({ prs: 1, commits: 1 });
    expect(extended.history?.find((row) => row.day === "2026-08-01")).toMatchObject({ prs: 1, commits: 2 });
    expect(extended.history?.find((row) => row.day === "2026-11-08")).toMatchObject({ prs: 1, commits: 0 });
    expect(extended.history).toHaveLength(191);
    const response = { status: "unavailable" as const, asOf: null, timeZone: "Asia/Shanghai" as const,
      sourceCoverage: null, prSourceCoverage: null, prCoverage: null, windows: null, trend: [], merged: extended };
    const history = extended.history!;
    expect(history.reduce((sum, row) => sum + (row.commits ?? 0), 0)).toBe(2);
    const daily = history.filter((row) => row.day >= "2026-05-10");
    const withTokens = daily.map((row) => ({ ...row, tokenStatus: "unavailable" as const, newTokens: null, cacheRead: null,
      totalTokens: null, wow: { ...row.wow, newTokens: null, totalTokens: null } }));
    expect(weeklyUsageTrend(withTokens).reduce((sum, row) => sum + (row.commits ?? 0), 0)).toBe(2);
    expect(history.find((row) => row.day === "2026-08-01")?.categories.unclassified.commits).toBe(1);
    for (const range of ["30", "60", "90", "6m"] as const) {
      expect(localUsageView(response, range).windows).toBeNull();
      expect(localUsageView(response, range).trend).toEqual([]);
    }

    await writeFile(mergedFile, JSON.stringify({ ...raw, windowStartDay: day("2026-11-09", -190), sources: [{ ...source,
      status: "stale", startDay: raw.windowStartDay }] }));
    const stale = (await createLocalUsageProvider({ file, mergedFile, now: () => asOf }).get()).merged!;
    expect(stale.history?.find((row) => row.day === "2026-05-10")?.coverage).toBe("unavailable");
    for (const windowStartDay of [day("2026-11-09", -191), "2026-02-30", "2026-11-08"]) {
      await writeFile(mergedFile, JSON.stringify({ ...raw, windowStartDay }));
      expect((await createLocalUsageProvider({ file, mergedFile, now: () => asOf }).get()).merged).toBeUndefined();
    }
  });

  it("keeps remotely merged PRs independent of local logs and deduplicates original commits across PRs", async () => {
    const asOf = Date.parse("2026-11-06T08:00:00Z");
    const { file } = await fixture(asOf);
    const mergedFile = join(dirname(file), "merged-v1.json");
    const id = (value: number) => value.toString(16).padStart(64, "0");
    const personal = { id: id(21), name: "github.com/example/personal" };
    const work = { id: id(22), name: "github.com/workorg/shared" };
    const source = { id: id(1), provider: "github", category: "personal", status: "ready", capturedAt: new Date(asOf).toISOString(), items: [
      { key: id(11), at: "2026-11-06T01:00:00Z", category: "personal", repository: personal,
        commits: [id(101), id(102), id(103), id(104), id(105)] },
      { key: id(12), at: "2026-11-05T01:00:00Z", category: "work", repository: work, commits: [id(101), id(106)] },
      { key: id(13), at: "2026-10-01T01:00:00Z", category: "personal", repository: personal, commits: [id(107)] },
    ] };
    const snapshot = { version: 1, asOfAt: new Date(asOf).toISOString(), capturedAt: new Date(asOf).toISOString(),
      windowStartDay: day(chinaDay(asOf), -59), sources: [source] };
    await writeFile(mergedFile, JSON.stringify(snapshot));
    const provider = createLocalUsageProvider({ file: join(dirname(file), "missing-local.json"), mergedFile, now: () => asOf });
    const result = await provider.get();
    expect(result.status).toBe("unavailable");
    expect(result.merged).toMatchObject({ status: "ready", asOf, overlaps: { repeatedShas: 1, categoryConflicts: 1, dayConflicts: 1 },
      windows: { "1": { prs: 1, commits: 4, knownCommits: 4 }, "7": { prs: 2, commits: 6 },
        "30": { prs: 2, commits: 6, comparison: { prs: 100, commits: 500 }, repositories: { sharedCommits: 1,
          rows: expect.arrayContaining([expect.objectContaining({ name: personal.name, knownCommits: 5 }),
            expect.objectContaining({ name: work.name, knownCommits: 2 })]) } } },
      trend: expect.arrayContaining([expect.objectContaining({ day: "2026-11-06", prs: 1, commits: 4,
        wow: { prs: "new", commits: "new" } })]) });
    expect(result.merged?.windows?.["30"].categories.unclassified.knownCommits).toBe(1);
    expect(result.merged?.windows?.["30"].repositories.rows.find((row) => row.name === personal.name)?.comparison)
      .toEqual({ prs: 0, commits: 400 });
    expect(JSON.stringify(result.merged)).not.toContain(id(11));
    expect(JSON.stringify(result.merged)).not.toContain(id(101));
    source.status = "stale";
    await writeFile(mergedFile, JSON.stringify(snapshot));
    const stale = await provider.get();
    expect(stale.merged).toMatchObject({ status: "stale", windows: { "30": { prs: null, knownPrs: 2,
      commits: null, knownCommits: 6, comparison: { prs: null, commits: null } } } });
    source.status = "partial";
    await writeFile(mergedFile, JSON.stringify(snapshot));
    const partial = await provider.get();
    expect(partial.merged).toMatchObject({ status: "partial", windows: { "30": { prs: null, knownPrs: 2,
      commits: null, knownCommits: 6, comparison: { prs: null, commits: null } } } });
    await writeFile(mergedFile, "broken");
    expect((await provider.get()).merged?.status).toBe("stale");
    const fresh = createLocalUsageProvider({ file, mergedFile: join(dirname(file), "missing-remote.json"), now: () => asOf });
    expect((await fresh.get()).merged).toBeUndefined();
  });

  it("assigns a repeated original SHA to its earliest merge day in the same repository row", async () => {
    const asOf = Date.parse("2026-11-06T08:00:00Z");
    const { file } = await fixture(asOf);
    const mergedFile = join(dirname(file), "merged-v1.json");
    const id = (value: number) => value.toString(16).padStart(64, "0");
    const repository = { id: id(1), name: "github.com/example/shared" };
    await writeFile(mergedFile, JSON.stringify({ version: 1, asOfAt: new Date(asOf).toISOString(),
      capturedAt: new Date(asOf).toISOString(), windowStartDay: day(chinaDay(asOf), -59), sources: [{
        id: id(2), provider: "github", category: "personal", status: "ready",
        capturedAt: new Date(asOf).toISOString(), items: [
          { key: id(3), at: "2026-11-05T01:00:00Z", category: "personal", repository, commits: [id(5)] },
          { key: id(4), at: "2026-11-06T01:00:00Z", category: "personal", repository, commits: [id(5)] },
        ],
      }] }));
    const result = await createLocalUsageProvider({ file: join(dirname(file), "missing.json"), mergedFile, now: () => asOf }).get();
    expect(result.merged).toMatchObject({ overlaps: { repeatedShas: 1, dayConflicts: 1 },
      windows: { "1": { prs: 1, commits: 0, repositories: { rows: [{ name: repository.name, knownPrs: 1, knownCommits: 0 }] } },
        "7": { prs: 2, commits: 1, repositories: { rows: [{ name: repository.name, knownPrs: 2, knownCommits: 1 }] } } } });
  });
  it("compares adjacent China-calendar periods and keeps total tokens separate from new tokens", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file } = await historyFixture(asOf);
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ startDay: "2026-11-03", endDay: "2026-11-03",
      prs: 4, commits: 8, newTokens: 56, cacheRead: 200, totalTokens: 256,
      comparison: { startDay: "2026-11-02", endDay: "2026-11-02", prs: 100, commits: 100, totalTokens: 100,
        missingDays: [], unavailableTokenDays: [], categories: { work: { prs: 100, commits: 100 }, personal: { prs: 0, commits: 0 } } },
      repositories: { rows: [{ prs: 4, commits: 8, comparison: { prs: 100, commits: 100 } }] } });
    expect(response.windows?.["7"].comparison).toMatchObject({ startDay: "2026-10-21", endDay: "2026-10-27",
      prs: (16 - 7) / 7 * 100, commits: (16 - 7) / 7 * 100, totalTokens: (16 - 7) / 7 * 100 });
    expect(response.windows?.["30"]).toMatchObject({ startDay: "2026-10-05", endDay: "2026-11-03",
      newTokens: 39 * 14, cacheRead: 39 * 50, totalTokens: 39 * 64,
      comparison: { startDay: "2026-09-05", endDay: "2026-10-04", prs: 30, commits: 30, totalTokens: 30 },
      repositories: { rows: [{ comparison: { prs: 30, commits: 30 } }] } });
    expect(response.trend).toHaveLength(30);
    expect(response.trend.at(-1)).toMatchObject({ day: "2026-11-03", newTokens: 56, cacheRead: 200, totalTokens: 256,
      categories: { work: { prs: 4, knownPrs: 4, commits: 8 }, personal: { prs: 0, commits: 0 } },
      wow: { prs: 300, commits: 300, newTokens: 300, totalTokens: 300 } });
  });

  it("distinguishes an observed zero from missing repository attribution", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const yesterday = "2026-11-02";
    for (const row of [snapshot.daily, snapshot.localHistory.daily].flat().filter((row) => row.day === yesterday)) {
      Object.assign(row.categories.work, { prs: 0, knownPrs: 0, commits: 0, input: 0, output: 0,
        cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0, totalTokens: 0 });
    }
    for (const repositories of [snapshot.localRepositories, snapshot.localHistory.localRepositories]) {
      repositories.rows[0]!.daily = repositories.rows[0]!.daily.filter((row) => row.day !== yesterday);
      repositories.attribution = repositories.attribution.filter((row) => row.day !== yesterday);
    }
    await writeFile(file, JSON.stringify(snapshot));
    const observed = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(observed.windows?.["1"].comparison).toMatchObject({ prs: "new", commits: "new", totalTokens: "new",
      categories: { work: { prs: "new", commits: "new" }, personal: { prs: 0, commits: 0 } } });
    expect(observed.windows?.["1"].repositories.rows[0]?.comparison).toEqual({ prs: "new", commits: "new" });

    Object.assign(snapshot.localHistory.localRepositories, { coveredDays: snapshot.localHistory.daily
      .map((row) => row.day).filter((day) => day !== yesterday) });
    await writeFile(file, JSON.stringify(snapshot));
    const unknown = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(unknown.windows?.["1"].comparison).toMatchObject({ prs: "new", commits: "new", totalTokens: "new" });
    expect(unknown.windows?.["1"].repositories.rows[0]?.comparison).toEqual({ prs: null, commits: null });
  });

  it("keeps independent metrics comparable through unrelated PR gaps and token absences", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    snapshot.prSources[1]!.status = "unavailable";
    snapshot.prCoverage.personal = "partial";
    for (const row of snapshot.localHistory.daily) Object.assign(row.categories.personal, { prs: null });
    for (const row of snapshot.daily) Object.assign(row.categories.personal, { prs: null });
    await writeFile(file, JSON.stringify(snapshot));
    const partial = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(partial.windows?.["30"].comparison).toMatchObject({ prs: null, commits: 30, totalTokens: 30,
      categories: { work: { prs: 30, commits: 30 }, personal: { prs: null, commits: 0 } } });
    expect(partial.windows?.["30"].repositories.rows[0]?.comparison).toEqual({ prs: 30, commits: 30 });

    Object.assign(snapshot.localHistory.daily.find((row) => row.day === "2026-11-02")!.categories.work, { prs: null });
    snapshot.localHistory.daily.find((row) => row.day === "2026-11-02")!.tokenStatus = "unavailable";
    await writeFile(file, JSON.stringify(snapshot));
    const gaps = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(gaps.windows?.["1"].comparison).toMatchObject({ prs: null, commits: 100, totalTokens: null,
      unavailableTokenDays: ["2026-11-02"], categories: { work: { prs: null, commits: 100 } } });
    expect(gaps.windows?.["1"].repositories.rows[0]?.comparison).toEqual({ prs: null, commits: 100 });
  });

  it.each(["ready", "partial"])("compares observed commits and cached-inclusive tokens with %s days and an unsampled machine", async (tokenStatus) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    snapshot.sources.push({ status: "missing" });
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) row.tokenStatus = tokenStatus;
      Object.assign(rows.at(-1)!.categories.work, { cacheRead: 456, totalTokens: 512 });
    }
    for (const [date, commits] of [["2026-11-03", 64], ["2026-11-02", 24]] as const) {
      for (const daily of [snapshot.daily, snapshot.localHistory.daily]) {
        daily.find((row) => row.day === date)!.categories.work.commits = commits;
      }
      for (const repositories of [snapshot.localRepositories, snapshot.localHistory.localRepositories]) {
        repositories.rows[0]!.daily.find((row) => row.day === date)!.commits = commits;
        repositories.attribution.find((row) => row.day === date)!.commits = commits;
      }
    }
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const dayChange = (64 - 24) / 24 * 100;
    expect(response.sourceCoverage).toMatchObject({ ready: 1, missing: 1 });
    expect(response.windows?.["1"]).toMatchObject({ commits: 64, totalTokens: 512, tokenCoverage: "partial",
      comparison: { prs: 100, commits: dayChange, totalTokens: 300,
        categories: { work: { prs: 100, commits: dayChange } } },
      repositories: { rows: [{ commits: 64, comparison: { prs: 100, commits: dayChange } }] } });
    expect(response.windows?.["7"].comparison).toMatchObject({ commits: (108 - 14) / 14 * 100, totalTokens: (1280 - 448) / 448 * 100 });
    expect(response.windows?.["30"].comparison).toMatchObject({ commits: (154 - 60) / 60 * 100, totalTokens: (2752 - 1920) / 1920 * 100 });
    expect(response.trend.at(-1)).toMatchObject({ commits: 64, wow: { prs: 300, commits: 3100,
      newTokens: 300, totalTokens: 700 } });

    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) rows.at(-8)!.tokenStatus = "unavailable";
    await writeFile(file, JSON.stringify(snapshot));
    const gap = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(gap.windows?.["7"].comparison.totalTokens).toBeNull();
    expect(gap.trend.at(-1)?.wow).toMatchObject({ commits: 3100, newTokens: null, totalTokens: null });
  });

  it.each([
    { name: "partial machine", source: { status: "partial" } },
    { name: "incomplete token source", source: { status: "partial", tokenStatus: "partial" } },
    { name: "incomplete commit source", source: { status: "partial", commitStatus: "partial" } },
    { name: "stale machine", source: { status: "stale" } },
    { name: "stale machine with ready tokens", source: { status: "stale", tokenStatus: "ready" } },
    { name: "stale machine with ready commits", source: { status: "stale", commitStatus: "ready" } },
    { name: "missing machine with prior capture", source: { status: "missing", capturedAt: "2026-11-02T00:00:00Z" } },
    { name: "missing sampled machine with ready tokens", source: { status: "missing", tokenStatus: "ready", capturedAt: "2026-11-02T00:00:00Z" } },
    { name: "missing sampled machine with ready commits", source: { status: "missing", commitStatus: "ready", capturedAt: "2026-11-02T00:00:00Z" } },
    { name: "missing machine with sample metadata", source: { status: "missing", repositoryCount: 0 } },
  ])("keeps observed amounts but suppresses changes for $name", async ({ source }) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    snapshot.sources.push(source);
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"].comparison.known).toBeUndefined();
    expect(response.windows?.["1"]).toMatchObject({ prs: 4, commits: null, knownCommits: 8, newTokens: 56, totalTokens: 256,
      tokenCoverage: "partial", comparison: { prs: 100, commits: null, totalTokens: null,
        categories: { work: { prs: 100, commits: null } } },
      categories: { work: { commits: null, knownCommits: 8 } },
      repositories: { rows: [{ prs: 4, commits: null, knownCommits: 8, comparison: { prs: 100, commits: null } }] } });
    expect(response.windows?.["7"].comparison).toMatchObject({ prs: (16 - 7) / 7 * 100, commits: null, totalTokens: null });
    expect(response.windows?.["30"].comparison).toMatchObject({ prs: 30, commits: null, totalTokens: null });
    expect(response.trend.at(-1)).toMatchObject({ commits: null, knownCommits: 8, newTokens: 56, totalTokens: 256,
      wow: { prs: 300, commits: null, newTokens: null, totalTokens: null } });
  });

  it.each([false, true])("compares complete token logs independently of partial Git coverage, unsampled machine: %s", async (unsampled) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    Object.assign(snapshot.sources[0]!, { status: "partial", tokenStatus: "ready" });
    if (unsampled) snapshot.sources.push({ status: "missing" });
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) for (const row of rows) row.tokenStatus = "partial";
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.sourceCoverage).toMatchObject({ ready: 0, partial: 1, missing: Number(unsampled) });
    expect(response.windows?.["1"]).toMatchObject({ tokenCoverage: "partial", totalTokens: 256,
      comparison: { commits: null, totalTokens: 100 } });
    expect(response.windows?.["7"].comparison).toMatchObject({ commits: null, totalTokens: (16 - 7) / 7 * 100 });
    expect(response.windows?.["30"].comparison).toMatchObject({ commits: null, totalTokens: 30 });
    expect(response.trend.at(-1)?.wow).toMatchObject({ commits: null, totalTokens: 300 });

    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) rows.at(-8)!.tokenStatus = "unavailable";
    await writeFile(file, JSON.stringify(snapshot));
    const gap = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(gap.windows?.["1"].comparison.totalTokens).toBe(100);
    expect(gap.windows?.["7"].comparison.totalTokens).toBeNull();
    expect(gap.windows?.["30"].comparison.totalTokens).toBeNull();
    expect(gap.trend.at(-1)?.wow.totalTokens).toBeNull();
  });

  it.each(["ready", "local-ref-ready"] as const)("keeps comparable Personal commits independent of incomplete Work coverage with %s scope", async (personalScope) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const end = snapshot.daily.at(-1)!.day;
    const shift = (value: number) => day(end, value);
    Object.assign(snapshot.sources[0]!, { status: "partial", tokenStatus: "partial", commitStatus: "partial",
      commitCategoryStatus: { work: "partial", personal: personalScope, unclassified: personalScope } });
    const personalCommits = (date: string) => date === shift(-1) || date === shift(-7) ? 12
      : date >= shift(-6) ? 3 : 1;
    const repositoryDaily = snapshot.localHistory.daily.map((row) => ({ day: row.day,
      knownPrs: 0, commits: personalCommits(row.day) }));
    const personalRepository = { id: "b".repeat(64), name: "github.com/example/personal", category: "personal",
      daily: repositoryDaily };
    for (const repositories of [snapshot.localRepositories, snapshot.localHistory.localRepositories]) {
      repositories.rows.push({ ...personalRepository, daily: repositories === snapshot.localRepositories
        ? repositoryDaily.slice(-31) : repositoryDaily });
      repositories.attribution = repositories.attribution.map((row) => ({ ...row,
        commits: row.commits + personalCommits(row.day) }));
    }
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) {
        row.categories.personal.commits = personalCommits(row.day);
        Object.assign(row, { tokenStatus: "partial", commitCategoryStatus: {
          personal: personalScope, unclassified: personalScope } });
      }
    }
    snapshot.sources.push({ status: "missing" });
    await writeFile(file, JSON.stringify(snapshot));
    const provider = createLocalUsageProvider({ file, now: () => asOf });
    const response = await provider.get();
    const dayWindow = response.windows!["1"];
    const week = response.windows!["7"];
    expect(dayWindow).toMatchObject({ commits: null,
      categories: { personal: { commits: 3, knownCommits: 3 }, work: { commits: null } },
      comparison: { commits: null, categories: { personal: { commits: personalScope === "ready" ? -75 : null },
        work: { commits: null } } } });
    expect(week.categories.personal.commits).toBe(30);
    expect(week.comparison.categories.personal.commits).toBe(personalScope === "ready" ? (30 - 18) / 18 * 100 : null);
    if (personalScope === "local-ref-ready") {
      expect(dayWindow.comparison.knownCategories?.personal.commits).toBe(-75);
      expect(week.comparison.knownCategories?.personal.commits).toBe((30 - 18) / 18 * 100);
      expect(dayWindow.repositories.rows.find((row) => row.id === "b".repeat(64))?.knownComparison?.commits).toBe(-75);
      const retained = retainUsageSnapshot(response, { ...response, windows: null });
      expect(retained.windows!["1"].comparison.knownCategories?.personal.commits).toBeNull();
      expect(retained.windows!["1"].comparison.categories.personal.commits).toBeNull();
      const retainedRepo = retained.windows!["1"].repositories.rows.find((row) => row.id === "b".repeat(64));
      expect(retainedRepo?.knownComparison).toBeUndefined();
      expect(retainedRepo?.comparison.commits).toBeNull();

      await writeFile(file, "{invalid");
      const corrupt = await provider.get();
      expect(corrupt.status).toBe("stale");
      expect(corrupt.windows!["1"]).toMatchObject({ prs: 4, totalTokens: 256,
        comparison: { prs: 100, categories: { personal: { prs: 0 } } } });
      expect(corrupt.windows!["1"].comparison.knownCategories).toBeUndefined();
      const corruptRepo = corrupt.windows!["1"].repositories.rows.find((row) => row.id === "b".repeat(64));
      expect(corruptRepo?.knownComparison).toBeUndefined();
      expect(corruptRepo?.comparison.prs).toBe(0);
      await writeFile(file, JSON.stringify(snapshot));
    } else {
      expect(dayWindow.repositories.rows.find((row) => row.id === "b".repeat(64))?.comparison.commits).toBe(-75);
    }
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      rows.find((row) => row.day === end)!.categories.personal.commits++;
    }
    const sharedCommitRepository = { id: "c".repeat(64), name: "github.com/example/personal-shared",
      category: "personal", daily: [{ day: end, knownPrs: 0, commits: 1 }] };
    snapshot.localRepositories.rows.push(sharedCommitRepository);
    snapshot.localHistory.localRepositories.rows.push(sharedCommitRepository);
    await writeFile(file, JSON.stringify(snapshot));
    const ambiguous = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const ambiguousDay = ambiguous.windows!["1"];
    expect(ambiguousDay.repositories.unattributedCommits).toBeGreaterThan(0);
    expect(ambiguousDay.repositories.sharedCommits).toBeGreaterThan(0);
    const originalRepository = ambiguousDay.repositories.rows.find((row) => row.id === "b".repeat(64))!;
    expect(personalScope === "ready" ? originalRepository.comparison.commits
      : originalRepository.knownComparison?.commits).toBeNull();

    snapshot.sources[1] = { status: "missing", capturedAt: "2026-11-02T00:00:00Z" } as never;
    await writeFile(file, JSON.stringify(snapshot));
    const sampledMissing = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(sampledMissing.windows!["1"].comparison.knownCategories?.personal.commits).toBeUndefined();
    expect(sampledMissing.windows!["1"].categories.personal.commits).toBeNull();
  });

  it.each([
    { name: "same-day capturedAt", asOf: Date.parse("2026-11-03T08:00:00Z"), capturedAt: "2026-11-03T07:59:00Z" },
    { name: "cross-midnight capturedAt", asOf: Date.parse("2026-11-02T16:01:00Z"), capturedAt: "2026-11-02T15:59:00Z" },
  ])("requires category daily markers from active category metadata after $name", async ({ asOf, capturedAt }) => {
    const { file, snapshot } = await historyFixture(asOf);
    Object.assign(snapshot.sources[0]!, { status: "ok", capturedAt });
    await writeFile(file, JSON.stringify(snapshot));
    const legacy = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(legacy.windows!["1"].comparison.categories.work.commits).toBe(100);

    Object.assign(snapshot.sources[0]!, { commitCategoryStatus: {
      work: "ready", personal: "ready", unclassified: "ready" } });
    await writeFile(file, JSON.stringify(snapshot));
    const unmarked = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(unmarked.windows!["1"].comparison.categories.work.commits).toBeNull();
    expect(unmarked.windows!["1"].repositories.rows[0]?.comparison.commits).toBeNull();

    const marked = { work: "ready", personal: "ready", unclassified: "ready" } as const;
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) Object.assign(row, { commitCategoryStatus: marked });
    }
    const currentDay = chinaDay(asOf);
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      delete (rows.find((row) => row.day === currentDay) as { commitCategoryStatus?: unknown }).commitCategoryStatus;
    }
    await writeFile(file, JSON.stringify(snapshot));
    const missingCurrentMarker = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(missingCurrentMarker.windows!["1"].comparison.categories.work.commits).toBeNull();

    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      Object.assign(rows.find((row) => row.day === currentDay)!, { commitCategoryStatus: marked });
    }
    await writeFile(file, JSON.stringify(snapshot));
    const fullyMarked = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(fullyMarked.windows!["1"].comparison.categories.work.commits).toBe(100);
    expect(fullyMarked.windows!["1"].repositories.rows[0]?.comparison.commits).toBe(100);
  });

  it.each([false, true])("routes qualified local-ref 1-day and 7-day commit deltas through comparison.known.commits, unsampled machine: %s", async (unsampled) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    Object.assign(snapshot.sources[0]!, { status: "partial", tokenStatus: "partial", commitStatus: "local-ref-ready" });
    if (unsampled) snapshot.sources.push({ status: "missing" });
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) Object.assign(row, { tokenStatus: "partial", commitStatus: "local-ref-ready" });
    }
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.sourceCoverage).toMatchObject({ ready: 0, partial: 1, missing: Number(unsampled) });
    expect(response.windows?.["1"]).toMatchObject({ commits: 8,
      comparison: { prs: 100, commits: null, known: { prs: null, commits: 100 }, totalTokens: null, categories: { work: { commits: null } } },
      repositories: { rows: [{ commits: 8, comparison: { commits: null } }] } });
    expect(response.windows?.["7"].comparison).toMatchObject({ commits: null, known: { prs: null, commits: (16 - 7) / 7 * 100 }, totalTokens: null });
    expect(response.windows?.["30"].comparison).toMatchObject({ commits: null, totalTokens: null });
    expect(response.windows?.["30"].comparison.known).toBeUndefined();
    expect(response.windows?.["30"].comparison.knownCategories).toBeUndefined();
    expect(response.windows?.["30"].repositories.rows[0]?.knownComparison).toBeUndefined();
    expect(response.trend.at(-1)?.wow).toMatchObject({ commits: null, totalTokens: null });
    const view = localUsageView(response);
    expect(view.windows?.["1"].comparison.known).toEqual({ prs: null, commits: 100 });
    expect(view.windows?.["7"].comparison.known).toEqual({ prs: null, commits: (16 - 7) / 7 * 100 });
    expect(view.windows?.["30"].comparison.known).toBeUndefined();
  });

  it("keeps local-ref commit comparison unknown when daily scope is missing, mismatched, stale, or falls back from invalid history", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    Object.assign(snapshot.sources[0]!, { status: "partial", tokenStatus: "partial", commitStatus: "local-ref-ready" });
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) Object.assign(row, { tokenStatus: "partial", commitStatus: "local-ref-ready" });
    }
    // Mixed commitStatus in 7-day history keeps 7-day unknown while 1-day stays qualified.
    (snapshot.localHistory.daily.find((row) => row.day === "2026-10-25") as { commitStatus?: string }).commitStatus = "partial";
    await writeFile(file, JSON.stringify(snapshot));
    const mixed = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(mixed.windows?.["1"].comparison.known).toEqual({ prs: null, commits: 100 });
    expect(mixed.windows?.["7"].comparison.known).toBeUndefined();

    // Missing per-day commitStatus (older snapshot) keeps comparison.known absent.
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) delete (row as { commitStatus?: string }).commitStatus;
    }
    await writeFile(file, JSON.stringify(snapshot));
    const undated = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(undated.windows?.["1"].comparison.known).toBeUndefined();
    expect(undated.windows?.["7"].comparison.known).toBeUndefined();

    // Invalid localHistory fallback keeps 7-day unknown, while 1-day stays qualified if daily rows independently prove coverage; stale readback strips comparison.known.
    for (const rows of [snapshot.daily, snapshot.localHistory.daily]) {
      for (const row of rows) Object.assign(row, { commitStatus: "local-ref-ready" });
    }
    snapshot.localHistory.version = 2;
    await writeFile(file, JSON.stringify(snapshot));
    const provider = createLocalUsageProvider({ file, now: () => asOf });
    const fallback = await provider.get();
    expect(fallback.windows?.["1"].comparison.known).toEqual({ prs: null, commits: 100 });
    expect(fallback.windows?.["7"].comparison.known).toBeUndefined();
    const retainedClient = retainUsageSnapshot(fallback, { ...fallback, windows: null });
    expect(retainedClient.status).toBe("stale");
    expect(retainedClient.windows?.["1"].commits).toBe(8);
    expect(retainedClient.windows?.["1"].comparison.known).toBeUndefined();
    await writeFile(file, "{invalid");
    const staleFallback = await provider.get();
    expect(staleFallback.status).toBe("stale");
    expect(staleFallback.windows?.["1"].comparison.known).toBeUndefined();
    expect(staleFallback.windows?.["7"].comparison.known).toBeUndefined();
  });

  it("keeps legacy ready commitStatus as exact when source is ok or rejects invalid commitStatus", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    Object.assign(snapshot.sources[0]!, { status: "partial", commitStatus: "ready" });
    await writeFile(file, JSON.stringify(snapshot));
    const partialReady = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(partialReady.windows?.["1"].comparison.commits).toBeNull();
    expect(partialReady.windows?.["1"].comparison.known).toBeUndefined();

    Object.assign(snapshot.sources[0]!, { status: "ok", commitStatus: "ready" });
    await writeFile(file, JSON.stringify(snapshot));
    const provider = createLocalUsageProvider({ file, now: () => asOf });
    expect((await provider.get()).status).toBe("ready");
    Object.assign(snapshot.sources[0]!, { commitStatus: "bogus" });
    await writeFile(file, JSON.stringify(snapshot));
    expect((await provider.get()).status).toBe("stale");
  });

  it("uses a verified zero within the collected scope for commit and token New", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const yesterday = "2026-11-02";
    Object.assign(snapshot.daily.find((row) => row.day === yesterday)!.categories.work, { prs: 0, knownPrs: 0,
      commits: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0, totalTokens: 0 });
    snapshot.localRepositories.rows[0]!.daily = snapshot.localRepositories.rows[0]!.daily.filter((row) => row.day !== yesterday);
    snapshot.localRepositories.attribution = snapshot.localRepositories.attribution.filter((row) => row.day !== yesterday);
    snapshot.sources.push({ status: "missing" });
    const { localHistory: _unused, ...withoutHistory } = snapshot;
    await writeFile(file, JSON.stringify(withoutHistory));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ commits: 8, totalTokens: 256,
      comparison: { prs: "new", commits: "new", totalTokens: "new",
        categories: { work: { prs: "new", commits: "new" } } } });
    expect(response.windows?.["1"].repositories.rows[0]?.comparison).toEqual({ prs: "new", commits: "new" });
  });

  it("requires ready token coverage on both dates without suppressing complete PR and commit changes", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    for (const date of ["2026-11-02", "2026-10-27"]) {
      snapshot.daily.find((row) => row.day === date)!.tokenStatus = "partial";
      snapshot.localHistory.daily.find((row) => row.day === date)!.tokenStatus = "partial";
    }
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ commits: 8, totalTokens: 256,
      comparison: { prs: 100, commits: 100, totalTokens: null,
        categories: { work: { prs: 100, commits: 100 } } },
      repositories: { rows: [{ comparison: { prs: 100, commits: 100 } }] } });
    expect(response.windows?.["7"].comparison).toMatchObject({ prs: (16 - 7) / 7 * 100,
      commits: (16 - 7) / 7 * 100, totalTokens: null });
    expect(response.trend.at(-1)).toMatchObject({ commits: 8, totalTokens: 256,
      wow: { prs: 300, commits: 300, newTokens: null, totalTokens: null } });
  });

  it("falls back to the public 31 dates when private history is invalid or missing", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    snapshot.localHistory.version = 2;
    await writeFile(file, JSON.stringify(snapshot));
    const invalid = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(invalid.status).toBe("ready");
    expect(invalid.windows?.["1"].comparison).toMatchObject({ prs: 100, commits: 100, totalTokens: 100 });
    expect(invalid.windows?.["30"].comparison).toMatchObject({ startDay: "2026-09-05", endDay: "2026-10-04",
      prs: null, commits: null, totalTokens: null });
    expect(invalid.windows?.["30"].comparison.missingDays).toHaveLength(29);
    expect(invalid.windows?.["30"].totalTokens).toBe(39 * 64);
    expect(invalid.trend).toHaveLength(30);
    const { localHistory: _unused, ...withoutHistory } = snapshot;
    await writeFile(file, JSON.stringify(withoutHistory));
    expect((await createLocalUsageProvider({ file, now: () => asOf }).get()).windows?.["30"].comparison.totalTokens).toBeNull();
  });

  it("reports missing prior dates without treating a partial period as zero", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    const absent = "2026-09-19";
    snapshot.localHistory.daily = snapshot.localHistory.daily.filter((row) => row.day !== absent);
    snapshot.localHistory.localRepositories.rows[0]!.daily = snapshot.localHistory.localRepositories.rows[0]!.daily.filter((row) => row.day !== absent);
    snapshot.localHistory.localRepositories.attribution = snapshot.localHistory.localRepositories.attribution.filter((row) => row.day !== absent);
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["30"].comparison).toMatchObject({ missingDays: [absent], prs: null, commits: null, totalTokens: null,
      categories: { work: { prs: null, commits: null } } });
    expect(response.windows?.["30"].repositories.rows[0]?.comparison).toEqual({ prs: null, commits: null });
    expect(response.windows?.["7"].comparison.commits).toBe((16 - 7) / 7 * 100);
  });

  it("includes the capture date in all windows and uses exactly the same 30 dates for the trend", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file } = await fixture(asOf, { partialPr: true, oldestExtra: true });
    const response = await createLocalUsageProvider({ file, now: () => asOf + 60_000 }).get();
    expect(response.status).toBe("partial");
    expect(response.windows?.["1"]).toMatchObject({ startDay: "2026-11-03", endDay: "2026-11-03", asOf, prs: null, knownPrs: 1, commits: 2, newTokens: 14, cacheRead: 50, totalTokens: 64 });
    expect(response.windows?.["7"]).toMatchObject({ startDay: "2026-10-28", endDay: "2026-11-03", asOf, knownPrs: 7, commits: 14, newTokens: 98, totalTokens: 7 * 64 });
    expect(response.windows?.["30"]).toMatchObject({ startDay: "2026-10-05", endDay: "2026-11-03", asOf, knownPrs: 30, commits: 60, newTokens: 420, totalTokens: 30 * 64 });
    expect(response.trend).toHaveLength(30);
    expect([response.trend[0]?.day, response.trend.at(-1)?.day]).toEqual(["2026-10-05", "2026-11-03"]);
    expect(JSON.stringify(response)).not.toMatch(/device|email|session/);
    expect(JSON.stringify(response.windows)).not.toContain("999");
  });

  it("crosses China midnight and year boundaries without moving a stale capture to today", async () => {
    const before = Date.parse("2026-11-02T15:59:59Z");
    const { file } = await fixture(before);
    const provider = createLocalUsageProvider({ file, now: () => Date.parse("2026-11-02T16:01:00Z") });
    expect(await provider.get()).toMatchObject({ status: "stale", asOf: before, windows: { "1": {
      startDay: "2026-11-02", endDay: "2026-11-02", totalTokens: 64,
      comparison: { startDay: "2026-11-01", endDay: "2026-11-01" } } } });
    const next = Date.parse("2026-11-02T16:00:00Z");
    const after = await fixture(next);
    expect((await createLocalUsageProvider({ file: after.file, now: () => next }).get()).windows?.["1"])
      .toMatchObject({ endDay: "2026-11-03", comparison: { startDay: "2026-11-02", endDay: "2026-11-02" } });
    const january = Date.parse("2027-01-01T00:00:00Z");
    const rollover = await fixture(january);
    expect((await createLocalUsageProvider({ file: rollover.file, now: () => january }).get()).windows?.["30"]).toMatchObject({
      startDay: "2026-12-03", endDay: "2027-01-01",
      comparison: { startDay: "2026-11-03", endDay: "2026-12-02", totalTokens: null } });
  });

  it("marks a snapshot stale after fifteen minutes and recovers when collection resumes", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    let now = asOf + 15 * 60 * 1000;
    const provider = createLocalUsageProvider({ file, now: () => now });
    const fresh = await provider.get();
    expect(fresh.status).toBe("ready");
    now++;
    const stale = await provider.get();
    expect(stale.status).toBe("stale");
    expect(stale.windows?.["1"]).toMatchObject({ commits: null, knownCommits: 2 });
    expect(stale.trend.at(-1)).toMatchObject({ commits: null, knownCommits: 2 });
    snapshot.updatedAt = now;
    await writeFile(file, JSON.stringify(snapshot));
    expect(await provider.get()).toMatchObject({ status: "ready", asOf: now, windows: { "1": { prs: 1, commits: 2 } } });
  });

  it("shows missing dates and wholly unavailable token windows without invented zeros", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file } = await fixture(asOf, { missingDay: "2026-10-30", unavailableDay: "2026-11-03" });
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ tokenCoverage: "unavailable", newTokens: null, cacheRead: null, totalTokens: null });
    expect(response.windows?.["30"].missingDays).toEqual(["2026-10-30"]);
    expect(response.windows?.["30"].unavailableTokenDays).toEqual(["2026-10-30", "2026-11-03"]);
    expect(response.trend.find((row) => row.day === "2026-10-30")).toMatchObject({ coverage: "unavailable", commits: null, newTokens: null, knownPrs: null });
    expect(response.trend.at(-1)).toMatchObject({ tokenStatus: "unavailable", newTokens: null, cacheRead: null, totalTokens: null });
  });

  it("makes PRs unavailable without a covered PR source, and preserves a last good read after corruption", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    snapshot.prSources = [];
    await writeFile(file, JSON.stringify(snapshot));
    const provider = createLocalUsageProvider({ file, now: () => asOf });
    const good = await provider.get();
    expect(good.windows?.["1"]).toMatchObject({ prs: null, knownPrs: null });
    await writeFile(file, "{invalid");
    expect(await provider.get()).toEqual({ ...good, status: "stale" });
  });

  it("uses null for every metric when no source covers the window", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    snapshot.sources = [];
    snapshot.prSources = [];
    for (const row of snapshot.daily) row.tokenStatus = "unavailable";
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ coverage: "unavailable", tokenCoverage: "unavailable",
      prs: null, knownPrs: null, commits: null, newTokens: null, cacheRead: null, totalTokens: null });
    expect(response.trend.at(-1)).toMatchObject({ coverage: "unavailable", commits: null, newTokens: null, totalTokens: null, knownPrs: null });
  });

  it.each(["tokenStatus", "status"])("rejects a non-string %s on first read and preserves the last good result", async (field) => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    const invalid = structuredClone(snapshot);
    if (field === "tokenStatus") (invalid.daily.at(-1)! as { tokenStatus: unknown }).tokenStatus = ["unavailable"];
    else (invalid as { status: unknown }).status = ["ready"];
    await writeFile(file, JSON.stringify(invalid));
    const first = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(first).toMatchObject({ status: "unavailable", asOf: null, windows: null, trend: [] });

    const provider = createLocalUsageProvider({ file, now: () => asOf });
    await writeFile(file, JSON.stringify(snapshot));
    const good = await provider.get();
    expect(good.status).toBe("ready");
    await writeFile(file, JSON.stringify(invalid));
    expect(await provider.get()).toEqual({ ...good, status: "stale" });
  });

  it("has no fabricated windows before any valid aggregate", async () => {
    const root = await mkdtemp(join(tmpdir(), "no-such-usage-aggregate-"));
    folders.push(root);
    const provider = createLocalUsageProvider({ file: join(root, "latest.json"),
      mergedFile: join(root, "merged.json"), githubFile: join(root, "github.json"), contributionsFile: join(root, "contributions.json") });
    expect(await provider.get()).toMatchObject({ status: "unavailable", asOf: null, timeZone: "Asia/Shanghai",
      sourceCoverage: null, prSourceCoverage: null, prCoverage: null, windows: null, trend: [],
      contributions: { status: "unavailable", windows: null, accounts: [] } });
  });

  it("serves the versioned primary definition beside separate legacy observations", async () => {
    const asOf = Date.parse("2026-11-03T08:31:00Z");
    const { file } = await fixture(asOf);
    const contributionsFile = join(dirname(file), "contributions-v2.json");
    await writeFile(contributionsFile, JSON.stringify(primaryUsageSnapshotFixture()));
    const response = await createLocalUsageProvider({ file, contributionsFile, now: () => asOf }).get();
    expect(response.contributions).toMatchObject({ metricDefinition: "contributions-v2", status: "ready",
      timeZone: "Asia/Shanghai", windows: { "1": { prs: 5, commits: 9 } } });
    expect(response.windows?.["1"].prs).toBe(1);
    expect(response.contributions?.accounts.map((account) => account.windows["1"].prs)).toEqual([3, 2]);
  });

  it("does not turn a verified PR count into a lower bound for an unused unclassified category", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    const input = { ...snapshot, prSources: [{ category: "work", status: "ok" }, { category: "personal", status: "ok" }],
      prCoverage: { work: "ready", personal: "ready", unclassified: "partial" },
      daily: snapshot.daily.map((row) => ({ ...row, categories: { ...row.categories, unclassified: { ...row.categories.unclassified, prs: null } } })) };
    await writeFile(file, JSON.stringify(input));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["30"].prs).toBe(30);
    expect(response.windows?.["7"].categories).toMatchObject({ work: { prs: 7, commits: 14 }, personal: { prs: 0, commits: 0 } });
    input.prSources[0]!.status = "unavailable";
    input.prCoverage.work = "partial";
    await writeFile(file, JSON.stringify(input));
    const partial = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(partial.windows?.["1"].prs).toBeNull();
    expect(partial.windows?.["1"].categories.work.knownPrs).toBeNull();
    expect(partial.windows?.["1"].categories.personal.prs).toBe(0);
  });

  it("preserves stale observed PR zero as a lower bound in windows, trends, categories and repositories", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await historyFixture(asOf);
    snapshot.prSources[0]!.status = "stale";
    snapshot.prCoverage.work = "partial";
    for (const row of snapshot.localHistory.daily) Object.assign(row.categories.work, { prs: null, knownPrs: 0 });
    for (const row of snapshot.localHistory.localRepositories.rows[0]!.daily) row.knownPrs = 0;
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const counts = { prs: null, knownPrs: 0, categories: { work: { prs: null, knownPrs: 0 }, personal: { prs: 0 } },
      repositories: { coverage: "partial", rows: [{ prs: null, knownPrs: 0, commits: 8 }] } };
    expect(response.windows?.["1"]).toMatchObject(counts);
    expect(response.trend.at(-1)).toMatchObject(counts);
  });

  it("compares all three metrics with the same date seven days earlier, including zero and missing baselines", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    const previous = snapshot.daily.find((row) => row.day === "2026-10-27")!.categories.work;
    Object.assign(previous, { prs: 0, knownPrs: 0, commits: 4, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0 });
    await writeFile(file, JSON.stringify(snapshot));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.trend.at(-1)?.wow).toEqual({ prs: "new", commits: -50, newTokens: "new", totalTokens: "new" });
    expect(response.trend[0]?.wow).toEqual({ prs: null, commits: null, newTokens: null, totalTokens: null });
    expect(response.trend[10]?.wow).toEqual({ prs: 0, commits: 0, newTokens: 0, totalTokens: 0 });
    snapshot.sources[0]!.status = "missing";
    await writeFile(file, JSON.stringify(snapshot));
    const missing = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(missing.trend.at(-1)?.wow).toEqual({ prs: "new", commits: null, newTokens: null, totalTokens: null });
  });

  it("projects local repository counts into matching windows and accounts for unattributed events", async () => {
    const asOf = Date.parse("2026-11-03T08:00:00Z");
    const { file, snapshot } = await fixture(asOf);
    const records = [{ day: "2026-11-03", knownPrs: 1, commits: 2 }, { day: "2026-10-27", knownPrs: 1, commits: 1 }];
    const input = { ...snapshot, localRepositories: { version: 1, rows: [{ id: "a".repeat(64), name: "github.com/example/sample", category: "work",
      checkoutPath: "/private/source", daily: structuredClone(records) }], attribution: records } };
    await writeFile(file, JSON.stringify(input));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"].repositories).toMatchObject({ coverage: "ready", unattributedPrs: 0, unattributedCommits: 0,
      rows: [{ name: "github.com/example/sample", category: "work", prs: 1, knownPrs: 1, commits: 2 }] });
    expect(response.windows?.["7"].repositories).toMatchObject({ coverage: "partial", unattributedPrs: 6, unattributedCommits: 12 });
    expect(response.windows?.["30"].repositories.rows[0]).toMatchObject({ prs: 2, commits: 3 });
    expect(JSON.stringify(response)).not.toMatch(/checkoutPath|private\/source/);
    input.localRepositories.rows.push({ id: "b".repeat(64), name: "github.com/example/fork", category: "work", checkoutPath: "/private/fork",
      daily: [{ day: "2026-11-03", knownPrs: 0, commits: 1 }] });
    await writeFile(file, JSON.stringify(input));
    const shared = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(shared.windows?.["1"].repositories).toMatchObject({ sharedCommits: 1, unattributedCommits: 0 });
    expect(shared.windows?.["1"].repositories.rows.map((row) => row.commits)).toEqual([2, 1]);
    input.localRepositories.rows[0]!.daily[0]!.commits = 3;
    await writeFile(file, JSON.stringify(input));
    expect((await createLocalUsageProvider({ file, now: () => asOf }).get()).windows?.["1"]).toMatchObject({ prs: 1,
      repositories: { coverage: "unavailable", rows: [] } });
    Object.assign(input.daily.find((row) => row.day === "2026-11-03")!.categories.personal, { commits: null });
    await writeFile(file, JSON.stringify(input));
    expect((await createLocalUsageProvider({ file, now: () => asOf }).get()).windows?.["1"]).toMatchObject({ commits: null,
      repositories: { coverage: "unavailable", rows: [] } });
  });
});


it("reads nested sixty-day repository observations even when the top-level repository snapshot only has 31 dates", async () => {
  const asOf = Date.parse("2026-11-09T08:00:00Z"), { file, snapshot } = await historyFixture(asOf);
  const options = { file, githubFile: join(dirname(file), "no-profile.json"), mergedFile: join(dirname(file), "no-merged.json"), now: () => asOf };
  const response = await createLocalUsageProvider(options).get(), view = localUsageView(response, "60");
  expect(snapshot.localRepositories.rows[0]!.daily[0]!.day).toBe("2026-10-10");
  expect(snapshot.localHistory.localRepositories.rows[0]!.daily[0]!.day).toBe("2026-09-11");
  expect(view.trend[0]).toMatchObject({ day: "2026-09-11", prs: 1, commits: 2,
    repositories: { coverage: "ready", rows: [{ name: "github.com/example/sample", category: "work", prs: 1, commits: 2 }] } });
  expect(view.sixtyDayRepositories!.repositories).toMatchObject({ coverage: "ready", rows: [{ knownPrs: 69, knownCommits: 138 }] });
  expect(view.windows).toEqual(localUsageView(response).windows);
  const malformed = structuredClone(snapshot);
  malformed.localHistory.localRepositories.rows[0]!.daily[0]!.commits = 9999;
  await writeFile(file, JSON.stringify(malformed));
  const unknown = localUsageView(await createLocalUsageProvider(options).get(), "60");
  expect(unknown.trend[0]).toMatchObject({ coverage: "unavailable", prs: null, commits: null, repositories: undefined });
  expect(unknown.sixtyDayRepositories!.repositories.coverage).toBe("partial");
});

it("projects retained enterprise and personal PR repository history separately from local and Profile metrics", async () => {
  const asOf = Date.parse("2026-11-09T08:00:00Z"), { file } = await historyFixture(asOf);
  const mergedFile = join(dirname(file), "remote.json"), id = (number: number) => number.toString(16).padStart(64, "0");
  const work = { id: id(1), provider: "ado", category: "work", status: "ready", capturedAt: new Date(asOf).toISOString(),
    items: [{ key: id(2), at: "2026-09-11T01:00:00Z", category: "work", repository: { id: id(3), name: "ado.example/work/repo" }, commits: [id(4), id(5)] }] };
  const personal = { ...work, id: id(6), provider: "github", category: "personal",
    items: [{ key: id(7), at: "2026-09-22T01:00:00Z", category: "personal", repository: { id: id(8), name: "github.com/fixture/mini-apps" }, commits: [id(9)] }] };
  await writeFile(mergedFile, JSON.stringify({ version: 1, asOfAt: new Date(asOf).toISOString(), capturedAt: new Date(asOf).toISOString(),
    windowStartDay: "2026-09-11", sources: [work, personal] }));
  const response = await createLocalUsageProvider({ file, mergedFile, githubFile: join(dirname(file), "no-profile.json"), now: () => asOf }).get();
  const view = mergedUsageView(response, "60");
  expect(view.trend[0]!.repositories!.rows[0]).toMatchObject({ name: "ado.example/work/repo", category: "work", prs: 1, commits: 2 });
  expect(view.trend.find(row => row.day === "2026-09-22")!.repositories!.rows[0]).toMatchObject({ name: "github.com/fixture/mini-apps", category: "personal", prs: 1, commits: 1 });
  expect(view.sixtyDayRepositories!.repositories.rows).toHaveLength(2);
  expect(localUsageView(response, "60").sixtyDayRepositories!.repositories.rows.map(row => row.name)).toEqual(["github.com/example/sample"]);
  expect(profileUsageView(response, "60").sixtyDayRepositories!.repositories.rows).toEqual([]);
});

it("keeps sixty-day repository totals source-deduplicated across days and shared repositories instead of summing daily history", async () => {
  const asOf = Date.parse("2026-11-09T08:00:00Z"), { file } = await historyFixture(asOf);
  const mergedFile = join(dirname(file), "dedup.json"), id = (number: number) => number.toString(16).padStart(64, "0");
  const first = { id: id(1), name: "github.com/fixture/work" }, second = { id: id(2), name: "github.com/fixture/personal" };
  const items = [
    { key: id(3), at: "2026-08-01T01:00:00Z", category: "work", repository: first, commits: [id(10)] },
    { key: id(4), at: "2026-10-01T01:00:00Z", category: "work", repository: first, commits: [id(10)] },
    { key: id(5), at: "2026-11-08T01:00:00Z", category: "work", repository: first, commits: [id(10)] },
    { key: id(6), at: "2026-10-02T01:00:00Z", category: "personal", repository: second, commits: [id(10)] },
  ];
  const source = { id: id(7), provider: "github", category: "work", status: "ready", capturedAt: new Date(asOf).toISOString(), items };
  await writeFile(mergedFile, JSON.stringify({ version: 1, asOfAt: source.capturedAt, capturedAt: source.capturedAt,
    windowStartDay: "2026-05-03", sources: [source] }));
  const response = await createLocalUsageProvider({ file, mergedFile, githubFile: join(dirname(file), "absent.json"), now: () => asOf }).get();
  const view = mergedUsageView(response, "60"), repositoryWindow = view.sixtyDayRepositories!.repositories;
  expect(repositoryWindow).toMatchObject({ coverage: "ready", sharedCommits: 1, unattributedCommits: 0,
    rows: [{ name: first.name, prs: 2, commits: 1, comparison: { prs: null, commits: null } },
      { name: second.name, prs: 1, commits: 1 }] });
  expect(view.windows!["7"].commits).toBe(0); // Its original 60-day projection assigns the SHA to October 1.
  expect(view.trend.reduce((sum, row) => sum + (row.commits ?? 0), 0)).toBe(0); // The 191-day projection assigns it to August 1.
  expect(view.trend.reduce((sum, row) => sum + (row.repositories?.rows.find(value => value.id === first.id)?.knownCommits ?? 0), 0)).toBe(0);
  const short = response.merged!.windows;
  for (const range of ["30", "90", "6m"] as const) expect(mergedUsageView(response, range).windows).toEqual(view.windows);
  await writeFile(mergedFile, JSON.stringify({ version: 1, asOfAt: source.capturedAt, capturedAt: source.capturedAt,
    windowStartDay: "2026-09-11", sources: [source] }));
  const bounded = await createLocalUsageProvider({ file, mergedFile, now: () => asOf }).get();
  expect(bounded.merged!.windows).toEqual(short);
  expect(bounded.merged!.sixtyDayRepositories).toEqual(response.merged!.sixtyDayRepositories);
});

it("keeps nested sixty-day shared repository appearances separate from global local attribution", async () => {
  const asOf = Date.parse("2026-11-09T08:00:00Z"), { file, snapshot } = await historyFixture(asOf);
  snapshot.localHistory.localRepositories.rows.push({ id: "c".repeat(64), name: "github.com/fixture/shared", category: "work",
    daily: [{ day: "2026-09-21", knownPrs: 0, commits: 2 }] });
  await writeFile(file, JSON.stringify(snapshot));
  const response = await createLocalUsageProvider({ file, githubFile: join(dirname(file), "absent.json"), mergedFile: join(dirname(file), "absent-remote.json"), now: () => asOf }).get();
  const view = localUsageView(response, "60");
  expect(response.sixtyDayRepositories!.repositories).toMatchObject({ coverage: "ready", sharedCommits: 2, unattributedCommits: 0 });
  expect(view.sixtyDayRepositories!.repositories.rows.map(row => row.knownCommits)).toEqual([138, 2]);
  expect(view.trend.find(row => row.day === "2026-09-21")).toMatchObject({ commits: 2, repositories: { sharedCommits: 2 } });
  expect(response.windows!["1"].repositories.rows).toHaveLength(1);
});

describe("daily model attribution and Activities list estimates", () => {
  const asOf = Date.parse("2026-11-18T16:01:00Z");
  const endDay = "2026-11-19";
  const model = (label = "gpt-6.2-sol", input = 10, output = 4, cacheRead = 50, provider = "codex") =>
    ({ provider, model: label, input, output, cacheRead });
  const retained = (date: string, rows = [model()]) => ({
    day: date, tokenStatus: "ready", input: 10, output: 4, cacheRead: 50, newTokens: 14, totalTokens: 64, models: rows,
  });

  it("uses the same reconciled days in China-calendar windows and trends with coverage-qualified prices", async () => {
    const { file, snapshot } = await fixture(asOf);
    const priced = [model("gpt-6.2-sol", 2, 4, 45), model("gpt-6.2-sol", 1, 0, 1, "pi"),
      model("gemini-4-hydrogen", 5, 0, 2, "opencode")];
    const unknown = model("activities-unpriced-fixture", 2, 0, 2);
    const older = day(endDay, -61), legacy = day(endDay, -62);
    await writeFile(file, JSON.stringify({ ...snapshot, trendHistory: { version: 1, daily: [
      { day: legacy, tokenStatus: "ready", newTokens: 14, cacheRead: 50, totalTokens: 64 },
      retained(older),
      ...snapshot.daily.map(({ day }) => retained(day, day === endDay ? [...priced, unknown] : [model()])),
    ] } }));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const windows = response.windows!;
    expect(windows["1"]).toMatchObject({ startDay: endDay, endDay, newTokens: 14, cacheRead: 50, totalTokens: 64,
      tokenDetails: { input: 10, output: 4, estimatedCost: { coverage: "partial" }, models: { coverage: "ready", rows: [
        { model: "gpt-6.2-sol", input: 3, output: 4, cacheRead: 46, totalTokens: 53, estimatedCost: { coverage: "ready" } },
        { model: "gemini-4-hydrogen", input: 5, output: 0, cacheRead: 2, totalTokens: 7, estimatedCost: { coverage: "ready" } },
        { model: "activities-unpriced-fixture", totalTokens: 4, estimatedCost: { coverage: "unavailable", usd: null } },
      ] } } });
    expect(windows["1"].tokenDetails!.estimatedCost.usd).toBeCloseTo(58.25 / 1e6, 12);
    const { teams: _winTeams, ...windowDetailsWithoutTeams } = windows["1"].tokenDetails!;
    expect(response.trend.at(-1)?.tokenDetails).toEqual({ ...windowDetailsWithoutTeams, cacheRead: 50 });
    expect(response.history?.find((row) => row.day === endDay)?.tokenDetails).toEqual(response.trend.at(-1)?.tokenDetails);
    expect(response.history?.find((row) => row.day === older)?.tokenDetails).toMatchObject({
      input: 10, output: 4, cacheRead: 50, models: { coverage: "ready", rows: [{ totalTokens: 64 }] },
    });
    expect(response.history?.find((row) => row.day === legacy)).toMatchObject({ totalTokens: 64 });
    expect(response.history?.find((row) => row.day === legacy)?.tokenDetails).toBeUndefined();
    for (const key of ["7", "30"] as const) {
      const window = windows[key];
      expect(window.tokenDetails).toMatchObject({ input: window.days * 10, output: window.days * 4,
        models: { rows: [{ totalTokens: window.days * 64 - 11 }, { totalTokens: 7 }, { totalTokens: 4 }] } });
      expect(window.tokenDetails!.estimatedCost.usd).toBeCloseTo((58.25 + (window.days - 1) * 65) / 1e6, 12);
    }
  });

  it("keeps activity and token totals when daily models conflict, and prices only the observed lower bound", async () => {
    const { file, snapshot } = await fixture(asOf);
    const unsafe = "sk-" + "x".repeat(25);
    await writeFile(file, JSON.stringify({ ...snapshot, trendHistory: { version: 1, daily: [
      retained(endDay, [model("gpt-6.2-sol", 2, 0, 15)]),
      retained(day(endDay, -1), [model("gpt-6.2-sol", 11, 3, 50)]),
      { ...retained(day(endDay, -2)), input: 4, output: 10 },
      retained(day(endDay, -3), [model(unsafe)]),
      retained(day(endDay, -4), [model(), model()]),
    ] } }));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.windows?.["1"]).toMatchObject({ prs: 1, commits: 2, totalTokens: 64, tokenDetails: {
      input: 10, output: 4, models: { coverage: "partial", rows: [{ totalTokens: 17, estimatedCost: { coverage: "partial" } }] },
      estimatedCost: { coverage: "partial" },
    } });
    expect(response.windows?.["1"].tokenDetails?.estimatedCost.usd).toBeCloseTo(5.5 / 1e6, 12);
    for (const row of response.trend.slice(-5, -1)) {
      expect(row.tokenDetails).toEqual({ input: 10, output: 4, cacheRead: 50,
        estimatedCost: { coverage: "unavailable", usd: null }, models: { coverage: "unavailable", rows: [] },
        agentTypes: { coverage: "unavailable", rows: [] } });
    }
    expect(JSON.stringify(response)).not.toContain(unsafe);
  });

  it("treats a complete measured zero separately from missing attribution and unknown rates", async () => {
    const { file, snapshot } = await fixture(asOf);
    const today = snapshot.daily.at(-1)!;
    Object.assign(today.categories.work, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0 });
    const usage = createLocalUsageProvider({ file, now: () => asOf });
    await writeFile(file, JSON.stringify(snapshot));
    expect((await usage.get()).windows?.["1"].tokenDetails).toEqual({
      input: 0, output: 0, estimatedCost: { coverage: "ready", usd: 0 }, models: { coverage: "ready", rows: [] },
      agentTypes: { coverage: "ready", rows: [] },
      teams: { coverage: "ready", rows: [] },
    });
    today.tokenStatus = "unavailable";
    await writeFile(file, JSON.stringify(snapshot));
    expect((await usage.get()).windows?.["1"].tokenDetails).toEqual({
      input: null, output: null, estimatedCost: { coverage: "unavailable", usd: null }, models: { coverage: "unavailable", rows: [] },
      agentTypes: { coverage: "unavailable", rows: [] },
      teams: { coverage: "unavailable", rows: [] },
    });
  });

  it("attaches valid retained agentTokens and rejects mismatched splits, overflow sums, duplicates, and secret labels", async () => {
    const { file, snapshot } = await fixture(asOf);
    const unsafe = "sk-" + "x".repeat(25);
    const older = day(endDay, -45);
    const agent = (id: string, name: string, totalTokens: number) => ({
      id, name, teamId: "w6", teamName: "MausBot", totalTokens,
    });
    const baseRow = (date: string, extra: Record<string, unknown> = {}) => ({
      day: date, tokenStatus: "ready", input: 10, output: 4, cacheRead: 50, newTokens: 14, totalTokens: 64,
      models: [model()], ...extra,
    });
    await writeFile(file, JSON.stringify({
      ...snapshot,
      trendHistory: {
        version: 1,
        daily: [
          baseRow(older, { agentTokens: [agent("w6:p1", "mausbot-back", 40)] }),
          baseRow(endDay, { agentTokens: [agent("w6:p1", "mausbot-back", 32), agent("w6:p2", "mausbot-front", 18)] }),
          // Same newTokens/cacheRead/totalTokens (14/50/64), but mismatched input/output split (4/10 vs 10/4) -> discard stale agentTokens.
          { ...baseRow(day(endDay, -1), { agentTokens: [agent("w6:p1", "mausbot-back", 64)] }), input: 4, output: 10 },
          // Overflow sum (> 64) -> discard.
          baseRow(day(endDay, -2), { agentTokens: [agent("w6:p1", "mausbot-back", 65)] }),
          // Same-day historical pane reuse: two distinct verified names sharing (teamId, id) are retained.
          baseRow(day(endDay, -5), { agentTokens: [agent("w6:p1", "alice", 20), agent("w6:p1", "bob", 15)] }),
          // Duplicate (teamId, id, name) -> discard.
          baseRow(day(endDay, -3), { agentTokens: [agent("w6:p1", "a", 10), agent("w6:p1", "a", 10)] }),
          // Secret-bearing label -> discard and never leak.
          baseRow(day(endDay, -4), { agentTokens: [agent("w6:p1", unsafe, 10)] }),
        ],
      },
    }));
    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(response.trend.at(-1)?.agentTokens).toEqual([
      agent("w6:p1", "mausbot-back", 32),
      agent("w6:p2", "mausbot-front", 18),
    ]);
    expect(response.history?.find((row) => row.day === day(endDay, -5))?.agentTokens).toEqual([
      agent("w6:p1", "alice", 20),
      agent("w6:p1", "bob", 15),
    ]);
    expect(response.history?.find((row) => row.day === older)?.agentTokens).toEqual([
      agent("w6:p1", "mausbot-back", 40),
    ]);
    for (const offset of [-1, -2, -3, -4]) {
      const target = response.trend.find((row) => row.day === day(endDay, offset));
      expect(target?.totalTokens).toBe(64);
      expect(target?.agentTokens).toBeUndefined();
    }
    expect(JSON.stringify(response)).not.toContain(unsafe);
  });

  it("attaches valid teamPr snapshots when present and omits the field when absent", async () => {
    const asOf = Date.parse("2026-11-20T08:00:00Z");
    const { file } = await fixture(asOf);
    const baseline = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect("teamPr" in baseline).toBe(false);

    const teamPrFile = join(dirname(file), "team-pr-latest.json");
    const windowSummary = (key: "7d" | "14d" | "30d" | "60d" | "90d" | "mtd", days: number) => ({
      key,
      days,
      startDay: "2026-11-14",
      endDay: "2026-11-20",
      distribution: { memberCount: 1, activeMemberCount: 1, totalPrs: 3, median: 3, mean: 3, max: 3, min: 3 },
      self: { alias: "alice", displayName: "Alice One", prs: 3, rank: 1, percentile: 100 },
      members: [{ alias: "alice", displayName: "Alice One", jobTitle: "Engineer", isVendor: false, prs: 3, activeDays: 1 }],
    });
    const cohort = {
      daily: [{ day: "2026-11-20", selfPrs: 3, totalPrs: 3, activeMemberCount: 1, median: 3, mean: 3, max: 3, min: 3 }],
      windows: [
        windowSummary("7d", 7),
        windowSummary("14d", 14),
        windowSummary("30d", 30),
        windowSummary("60d", 60),
        windowSummary("90d", 90),
        windowSummary("mtd", 20),
      ],
    };
    await writeFile(teamPrFile, JSON.stringify({
      status: "ready",
      asOf,
      timeZone: "Asia/Shanghai",
      defaultScopeId: "team-alpha",
      defaultCohort: "fte",
      scopes: [{ id: "team-alpha", label: "Team Alpha", levelField: "OrgLevel6", cohorts: { fte: cohort, all: cohort } }],
      unavailableReason: null,
      error: null,
    }));
    const attached = await createLocalUsageProvider({ file, teamPrFile, now: () => asOf }).get();
    expect(attached.teamPr?.status).toBe("ready");
    expect(attached.teamPr?.scopes[0]?.id).toBe("team-alpha");
  });

  it("projects 1/7/30d agent team and member token/cost breakdowns with honest partial and unattributed residuals", async () => {
    const { file, snapshot } = await fixture(asOf);
    const enrichedRow = (
      date: string,
      agentTokens: Array<Record<string, unknown>>,
      models = [model("gpt-6.2-sol", 10, 4, 50)],
    ) => ({
      day: date,
      tokenStatus: "ready",
      input: 10,
      output: 4,
      cacheRead: 50,
      newTokens: 14,
      cacheWrite: 0,
      totalTokens: 64,
      models,
      agentTokens,
    });

    await writeFile(
      file,
      JSON.stringify({
        ...snapshot,
        trendHistory: {
          version: 1,
          daily: [
            // Today: 2 teams attributed (50/64), leaving 14 unattributed tokens (4 input, 0 output, 10 cacheRead).
            enrichedRow(endDay, [
              {
                id: "w6:p1",
                name: "mausbot-back",
                teamId: "w6",
                teamName: "MausBot",
                totalTokens: 32,
                input: 4,
                output: 2,
                cacheRead: 26,
                models: [model("gpt-6.2-sol", 4, 2, 26)],
              },
              {
                id: "w2:p1",
                name: "helper",
                teamId: "w2",
                teamName: "Ops",
                totalTokens: 18,
                input: 2,
                output: 2,
                cacheRead: 14,
                models: [model("gpt-6.2-sol", 2, 2, 14)],
              },
            ]),
            // Yesterday: legacy agentTokens row without split/models for w6:p1 -> makes 7d/30d splits null and cost partial.
            enrichedRow(day(endDay, -1), [
              {
                id: "w6:p1",
                name: "mausbot-back",
                teamId: "w6",
                teamName: "MausBot",
                totalTokens: 64,
              },
            ]),
            // 10 days ago: only in 30d window, fully enriched for w2:p1.
            enrichedRow(day(endDay, -10), [
              {
                id: "w2:p1",
                name: "helper",
                teamId: "w2",
                teamName: "Ops",
                totalTokens: 64,
                input: 10,
                output: 4,
                cacheRead: 50,
                models: [model("gpt-6.2-sol", 10, 4, 50)],
              },
            ]),
          ],
        },
      }),
    );

    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    // Public trend[].agentTokens strips server-internal models while preserving optional splits.
    expect(response.trend.at(-1)?.agentTokens).toEqual([
      { id: "w6:p1", name: "mausbot-back", teamId: "w6", teamName: "MausBot", totalTokens: 32, input: 4, output: 2, cacheRead: 26 },
      { id: "w2:p1", name: "helper", teamId: "w2", teamName: "Ops", totalTokens: 18, input: 2, output: 2, cacheRead: 14 },
    ]);

    const teams1 = response.windows!["1"].tokenDetails!.teams!;
    expect(teams1.coverage).toBe("ready");
    expect(teams1.rows).toHaveLength(2);
    expect(teams1.rows[0]).toMatchObject({
      teamId: "w6",
      teamName: "MausBot",
      totalTokens: 32,
      input: 4,
      output: 2,
      cacheRead: 26,
      estimatedCost: { coverage: "ready" },
      members: [{ id: "w6:p1", name: "mausbot-back", totalTokens: 32, input: 4, output: 2, cacheRead: 26, estimatedCost: { coverage: "ready" } }],
    });
    expect(teams1.unattributed).toMatchObject({
      totalTokens: 14,
      input: 4,
      output: 0,
      cacheRead: 10,
      estimatedCost: { coverage: "ready" },
    });
    const total1Usd = teams1.rows.reduce((sum, row) => sum + (row.estimatedCost.usd ?? 0), 0) + (teams1.unattributed?.estimatedCost.usd ?? 0);
    expect(total1Usd).toBeCloseTo(response.windows!["1"].tokenDetails!.estimatedCost.usd!, 12);

    // 7d: w6 includes legacy day -> null splits + partial cost; w2 only has today -> exact splits + ready cost.
    const teams7 = response.windows!["7"].tokenDetails!.teams!;
    expect(teams7.coverage).toBe("partial");
    expect(teams7.rows[0]).toMatchObject({
      teamId: "w6",
      totalTokens: 96,
      input: null,
      output: null,
      cacheRead: null,
      estimatedCost: { coverage: "partial" },
    });
    expect(teams7.rows[1]).toMatchObject({
      teamId: "w2",
      totalTokens: 18,
      input: 2,
      output: 2,
      cacheRead: 14,
      estimatedCost: { coverage: "ready" },
    });
    expect(teams7.unattributed?.input).toBeNull();

    // 30d: includes day -10 for w2:p1 (18 + 64 = 82).
    const teams30 = response.windows!["30"].tokenDetails!.teams!;
    expect(teams30.rows.find((row) => row.teamId === "w2")).toMatchObject({
      totalTokens: 82,
      input: 12,
      output: 6,
      cacheRead: 64,
      estimatedCost: { coverage: "ready" },
    });
  });

  it("keeps teams.coverage ready on unattributed-only days with complete models, and partial when unattributed models are incomplete", async () => {
    const { file, snapshot } = await fixture(asOf);

    // Case 1: unattributed-only day with complete day models -> coverage is "ready", not "partial".
    await writeFile(
      file,
      JSON.stringify({
        ...snapshot,
        trendHistory: {
          version: 1,
          daily: [
            {
              day: endDay,
              tokenStatus: "ready",
              input: 10,
              output: 4,
              cacheRead: 50,
              newTokens: 14,
              cacheWrite: 0,
              totalTokens: 64,
              models: [model("gpt-6.2-sol", 10, 4, 50)],
            },
          ],
        },
      }),
    );
    const unattributedReady = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(unattributedReady.windows!["1"].tokenDetails!.teams).toMatchObject({
      coverage: "ready",
      rows: [],
      unattributed: {
        totalTokens: 64,
        input: 10,
        output: 4,
        cacheRead: 50,
        estimatedCost: { coverage: "ready" },
      },
    });
    expect(unattributedReady.windows!["1"].tokenDetails!.teams!.unattributed!.estimatedCost.usd).toBeCloseTo(
      unattributedReady.windows!["1"].tokenDetails!.estimatedCost.usd!,
      12,
    );

    // Case 2: attributed day with unattributed remainder but incomplete day models -> teams.coverage is "partial" and unattributed cost is NOT ready/0.
    await writeFile(
      file,
      JSON.stringify({
        ...snapshot,
        trendHistory: {
          version: 1,
          daily: [
            {
              day: endDay,
              tokenStatus: "ready",
              input: 10,
              output: 4,
              cacheRead: 50,
              newTokens: 14,
              cacheWrite: 0,
              totalTokens: 64,
              // Incomplete day models (only 50/64 tokens) -> residual unattributed models are incomplete.
              models: [model("gpt-6.2-sol", 6, 4, 40)],
              agentTokens: [
                {
                  id: "w6:p1",
                  name: "mausbot-back",
                  teamId: "w6",
                  teamName: "MausBot",
                  totalTokens: 50,
                  input: 6,
                  output: 4,
                  cacheRead: 40,
                  models: [model("gpt-6.2-sol", 6, 4, 40)],
                },
              ],
            },
          ],
        },
      }),
    );
    const incompleteUnattributed = await createLocalUsageProvider({ file, now: () => asOf }).get();
    expect(incompleteUnattributed.windows!["1"].tokenDetails!.teams).toMatchObject({
      coverage: "partial",
      unattributed: {
        totalTokens: 14,
        input: 4,
        output: 0,
        cacheRead: 10,
        estimatedCost: { coverage: "unavailable", usd: null },
      },
    });
  });

  it("projects multi-provider agentTypes breakdown in windows and trends with per-model pricing and partial/unavailable isolation", async () => {
    const { file, snapshot } = await fixture(asOf);
    // Custom daily totals for endDay (100 input, 20 output, 200 cacheRead) and yesterday (20 input, 4 output, 40 cacheRead).
    const setDayTotals = (date: string, input: number, output: number, cacheRead: number) => {
      const row = snapshot.daily.find((item) => item.day === date)!;
      Object.assign(row.categories.work, { input, output, cacheRead, cacheWrite: 0, reasoning: 0, newTokens: input + output });
    };
    setDayTotals(endDay, 100, 20, 200);
    setDayTotals(day(endDay, -1), 20, 4, 40);
    // 2 days ago has no retained models (backward compatibility).
    const legacyDay = day(endDay, -2);

    const todayModels = [
      model("gemini-4-neon", 40, 10, 100, "freehand"),          // 150 tokens: 40*2 + 100*0.1 + 10*10 = 190 / 1e6
      model("gemini-4-hydrogen", 10, 2, 20, "opencode"),        // 32 tokens: 10*1.5 + 20*0.075 + 2*7.5 = 31.5 / 1e6
      model("gemini-4-neon", 20, 4, 40, "agy"),                 // 64 tokens: 20*2 + 40*0.1 + 4*10 = 84 / 1e6
      model("gpt-6.2-sol", 10, 2, 20, "codex"),                 // 32 tokens: 10*2 + 20*0.1 + 2*10 = 42 / 1e6
      model("gpt-6.2-sol", 10, 1, 10, "pi"),                    // 21 tokens: 10*2 + 10*0.1 + 1*10 = 31 / 1e6
      model("activities-unpriced-fixture", 10, 1, 10, "pi"),    // 21 tokens (unpriced -> pi becomes partial 42 tokens)
    ];
    const yesterdayModels = [
      model("gemini-4-hydrogen", 15, 4, 30, "freehand"),        // 49 tokens: 15*1.5 + 30*0.075 + 4*7.5 = 54.75 / 1e6
      model("claude-fixture-unpriced", 5, 0, 10, "claude"),     // 15 tokens (unpriced -> claude is unavailable)
    ];

    await writeFile(file, JSON.stringify({
      ...snapshot,
      trendHistory: {
        version: 1,
        daily: [
          { day: legacyDay, tokenStatus: "ready", input: 10, output: 4, cacheRead: 50, newTokens: 14, totalTokens: 64 },
          { day: day(endDay, -1), tokenStatus: "ready", input: 20, output: 4, cacheRead: 40, newTokens: 24, totalTokens: 64, models: yesterdayModels },
          { day: endDay, tokenStatus: "ready", input: 100, output: 20, cacheRead: 200, newTokens: 120, totalTokens: 320, models: todayModels },
        ],
      },
    }));

    const response = await createLocalUsageProvider({ file, now: () => asOf }).get();
    const day1 = response.windows!["1"].tokenDetails!.agentTypes!;
    expect(day1.coverage).toBe("ready");
    expect(day1.rows.map((r) => [r.agentType, r.totalTokens])).toEqual([
      ["freehand", 150],
      ["agy", 64],
      ["pi", 42],
      ["codex", 32],
      ["opencode", 32],
    ]);
    expect(day1.rows[0]).toMatchObject({ agentType: "freehand", input: 40, output: 10, cacheRead: 100, estimatedCost: { coverage: "ready" } });
    expect(day1.rows[0]!.estimatedCost.usd).toBeCloseTo(190 / 1e6, 12);
    expect(day1.rows[1]).toMatchObject({ agentType: "agy", input: 20, output: 4, cacheRead: 40, estimatedCost: { coverage: "ready" } });
    expect(day1.rows[1]!.estimatedCost.usd).toBeCloseTo(84 / 1e6, 12);
    // pi has one priced model (gpt-6.2-sol = 31/1e6) and one unpriced model -> partial lower bound without affecting others.
    expect(day1.rows[2]).toMatchObject({ agentType: "pi", input: 20, output: 2, cacheRead: 20, estimatedCost: { coverage: "partial" } });
    expect(day1.rows[2]!.estimatedCost.usd).toBeCloseTo(31 / 1e6, 12);
    expect(day1.rows[3]).toMatchObject({ agentType: "codex", estimatedCost: { coverage: "ready" } });
    expect(day1.rows[3]!.estimatedCost.usd).toBeCloseTo(42 / 1e6, 12);
    expect(day1.rows[4]).toMatchObject({ agentType: "opencode", estimatedCost: { coverage: "ready" } });
    expect(day1.rows[4]!.estimatedCost.usd).toBeCloseTo(31.5 / 1e6, 12);

    // Daily trend row matches window 1 agentTypes.
    expect(response.trend.at(-1)!.tokenDetails!.agentTypes).toEqual(day1);

    // Legacy day without models produces unavailable/empty agentTypes cleanly.
    const legacyTrendRow = response.trend.find((row) => row.day === legacyDay)!;
    expect(legacyTrendRow.tokenDetails!.agentTypes).toEqual({ coverage: "unavailable", rows: [] });

    // 7d window combines freehand across today (150) + yesterday (49) = 199 tokens, exact sum of both models' costs.
    const week = response.windows!["7"].tokenDetails!.agentTypes!;
    expect(week.coverage).toBe("partial");
    const freehand7 = week.rows.find((row) => row.agentType === "freehand")!;
    expect(freehand7).toMatchObject({ totalTokens: 199, input: 55, output: 14, cacheRead: 130, estimatedCost: { coverage: "partial" } });
    expect(freehand7.estimatedCost.usd).toBeCloseTo((190 + 54.75) / 1e6, 12);
    const claude7 = week.rows.find((row) => row.agentType === "claude")!;
    expect(claude7).toEqual({
      agentType: "claude", totalTokens: 15, input: 5, output: 0, cacheRead: 10,
      estimatedCost: { coverage: "unavailable", usd: null },
    });
  });

  it("caches unchanged latest.json by stat, flips stale on clock/day rollover without re-parsing, and invalidates on rewrite", async () => {
    const asOf = Date.parse("2026-06-15T23:55:00+08:00");
    let nowMs = Date.parse("2026-06-15T23:56:00+08:00");
    const { file, snapshot } = await fixture(asOf);
    const provider = createLocalUsageProvider({
      file,
      mergedFile: join(dirname(file), "absent-merged.json"),
      githubFile: join(dirname(file), "absent-github.json"),
      contributionsFile: join(dirname(file), "absent-contributions.json"),
      teamPrProvider: { getOptional: async () => undefined },
      now: () => nowMs,
    });
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const first = await provider.get();
      expect(first.status).toBe("ready");
      expect(first.windows?.["1"].prs).toBe(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const second = await provider.get();
      expect(second.status).toBe("ready");
      expect(second.windows?.["1"].prs).toBe(1);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Day rollover flips stale and recomputes stale commit scope, then subsequent stale polls hit cache.
      nowMs = Date.parse("2026-06-16T00:01:00+08:00");
      const rolled = await provider.get();
      expect(rolled.status).toBe("stale");
      expect(rolled.windows?.["1"]).toMatchObject({ prs: 1, commits: null, knownCommits: 2 });
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect((await provider.get()).status).toBe("stale");
      expect(parseSpy).toHaveBeenCalledTimes(2);

      // Rewriting latest.json invalidates the stat cache.
      nowMs = Date.parse("2026-06-15T23:57:00+08:00");
      snapshot.daily.at(-1)!.categories.work.prs = 4;
      snapshot.daily.at(-1)!.categories.work.knownPrs = 4;
      await writeFile(file, JSON.stringify(snapshot));
      const rewritten = await provider.get();
      expect(rewritten.status).toBe("ready");
      expect(rewritten.windows?.["1"].prs).toBe(4);
      expect(parseSpy).toHaveBeenCalledTimes(3);
    } finally { parseSpy.mockRestore(); }
  });
});
