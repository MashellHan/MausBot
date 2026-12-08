// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LocalTeamPrDailyPoint,
  LocalTeamPrSnapshot,
  LocalUsageResponse,
  LocalUsageTrendDay,
  LocalUsageWindow,
} from "../../shared/local-dashboard";
import { UsageChange } from "./LocalUsageValues";
import { setLocale } from "@/lib/i18n";
import { selectTrigger } from "@/testing/select";
import { withGithubUsageFixture, withMergedUsageFixture } from "../../scripts/testing/merged-usage-fixture";
import { primaryUsageFixture } from "../../scripts/testing/primary-usage-fixture";

const calls = vi.hoisted(() => ({ api: vi.fn(), visible: true }));
vi.mock("@/state/store", () => ({
  api: calls.api,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
vi.mock("@/lib/page-visible", () => ({ usePageVisible: () => calls.visible }));

const { LocalUsagePanel, LocalUsageView } = await import("./LocalUsagePanel");
const { ApiError } = await import("@/state/store");

const asOf = Date.UTC(2026, 10, 3, 8, 30);
const shiftDay = (day: string, offset: number) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const window = (days: 1 | 7 | 30, startDay: string, endDay: string, patch: Partial<LocalUsageWindow> = {}): LocalUsageWindow => ({
  days, startDay, endDay, asOf, coverage: "partial", tokenCoverage: "partial", missingDays: [], unavailableTokenDays: [],
  prs: null, knownPrs: 2, commits: 4, newTokens: 100, cacheRead: 50, totalTokens: 150,
  comparison: { startDay: shiftDay(startDay, -days), endDay: shiftDay(startDay, -1), missingDays: [], unavailableTokenDays: [],
    prs: null, commits: null, totalTokens: null,
    categories: { work: { prs: null, commits: null }, personal: { prs: null, commits: null }, unclassified: { prs: null, commits: null } } },
  categories: { work: { prs: null, knownPrs: 1, commits: 3 }, personal: { prs: 1, knownPrs: 1, commits: 1 }, unclassified: { prs: 0, knownPrs: 0, commits: 0 } },
  repositories: { sharedCommits: 0, coverage: "partial", rows: [{ id: "repo", name: "sample/team-repo", category: "work", prs: null, knownPrs: days, commits: days * 2,
    comparison: { prs: null, commits: days === 1 ? 10 : days === 7 ? 20 : 30 } }], unattributedPrs: 0, unattributedCommits: 0 }, ...patch,
});
const trend: LocalUsageTrendDay[] = Array.from({ length: 30 }, (_, index) => ({
  day: new Date(Date.UTC(2026, 9, 5 + index)).toISOString().slice(0, 10),
  coverage: "partial", tokenStatus: "partial", prs: null, knownPrs: 1, commits: 2, newTokens: 100, cacheRead: 10, totalTokens: 110,
  categories: { work: { prs: null, knownPrs: 1, commits: 1 }, personal: { prs: 0, knownPrs: 0, commits: 1 }, unclassified: { prs: 0, knownPrs: 0, commits: 0 } },
  wow: { prs: null, commits: 20, newTokens: "new", totalTokens: "new" },
}));
trend[7] = { day: "2026-10-12", coverage: "unavailable", tokenStatus: "unavailable", prs: null, knownPrs: null, commits: null, newTokens: null, cacheRead: null, totalTokens: null,
  categories: { work: { prs: null, knownPrs: null, commits: null }, personal: { prs: null, knownPrs: null, commits: null }, unclassified: { prs: null, knownPrs: null, commits: null } },
  wow: { prs: null, commits: null, newTokens: null, totalTokens: null } };
trend[10] = { ...trend[10]!, tokenStatus: "unavailable", newTokens: null, cacheRead: null, totalTokens: null,
  wow: { prs: null, commits: null, newTokens: null, totalTokens: null } };

const sample: LocalUsageResponse = {
  status: "partial", asOf, timeZone: "Asia/Shanghai",
  sourceCoverage: { total: 2, ready: 1, partial: 0, stale: 0, missing: 1 },
  prSourceCoverage: { total: 4, ready: 3, stale: 0, unavailable: 1, missing: 0 },
  prCoverage: { work: "partial", personal: "ready", unclassified: "partial" },
  windows: {
    "1": window(1, "2026-11-03", "2026-11-03", { prs: 1, knownPrs: 1, commits: 2, newTokens: 100, cacheRead: 50, totalTokens: 150,
      comparison: { startDay: "2026-11-02", endDay: "2026-11-02", missingDays: [], unavailableTokenDays: [], prs: 10, commits: 50, totalTokens: 10,
        categories: { work: { prs: null, commits: 20 }, personal: { prs: 10, commits: 30 }, unclassified: { prs: null, commits: null } } } }),
    "7": window(7, "2026-10-28", "2026-11-03", { knownPrs: 4, commits: 12, newTokens: 600, cacheRead: 300, totalTokens: 900,
      comparison: { startDay: "2026-10-21", endDay: "2026-10-27", missingDays: [], unavailableTokenDays: [], prs: null, commits: 20, totalTokens: "new",
        categories: { work: { prs: null, commits: 10 }, personal: { prs: null, commits: 30 }, unclassified: { prs: null, commits: null } } } }),
    "30": window(30, "2026-10-05", "2026-11-03", { knownPrs: 9, commits: 58, newTokens: 2_800, cacheRead: 1_200, totalTokens: 4_000,
      missingDays: ["2026-10-12"], unavailableTokenDays: ["2026-10-12", "2026-10-15"] }),
  },
  trend,
};
const rolledWindow = (current: LocalUsageWindow, offset: number): LocalUsageWindow => ({
  ...current, startDay: shiftDay(current.startDay, offset), endDay: shiftDay(current.endDay, offset),
  comparison: { ...current.comparison, startDay: shiftDay(current.comparison.startDay, offset), endDay: shiftDay(current.comparison.endDay, offset) },
});
const rolled = (offset: number): LocalUsageResponse => ({ ...sample, asOf: asOf + offset * 86_400_000,
  windows: { "1": rolledWindow(sample.windows!["1"], offset), "7": rolledWindow(sample.windows!["7"], offset), "30": rolledWindow(sample.windows!["30"], offset) },
  trend: trend.map((day) => ({ ...day, day: shiftDay(day.day, offset) })),
});

let host: HTMLDivElement;
let root: Root;
const renderRaw = async (snapshot: LocalUsageResponse | null, panel = false) => {
  await act(async () => root.render(panel ? createElement(LocalUsagePanel) : createElement(LocalUsageView, { snapshot })));
};
const render = (snapshot: LocalUsageResponse | null, panel = false) => renderRaw(snapshot && withGithubUsageFixture(snapshot), panel);
const text = () => host.textContent ?? "";
const infoText = () => document.querySelector("[data-info-hint-content]")?.textContent ?? "";
const showSummaryInfo = async () => {
  await act(async () => host.querySelector<HTMLButtonElement>("header [data-info-hint]")!.click());
};

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setLocale("en");
  calls.api.mockReset();
  calls.visible = true;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("local Usage panel", () => {
  it("shows one Commits metric for all branches, independent of default-branch diagnostics", async () => {
    const snapshot = { ...structuredClone(sample), contributions: primaryUsageFixture() };
    snapshot.windows!["1"].commits = 86;
    const values = () => [...host.querySelectorAll("section")].slice(0, 3).map(card =>
      [...card.querySelectorAll("dt")].find(node => node.textContent === "Commits")?.nextElementSibling?.firstElementChild?.textContent);
    await renderRaw(snapshot);
    expect(values()).toEqual(["86", "12", "58"]);
    expect(host.querySelectorAll("section:first-of-type > dl dt")).toHaveLength(3);
    expect(host.querySelector("[data-usage-branch-commits], [data-usage-primary-sources]")).toBeNull();
    const visible = host.cloneNode(true) as HTMLElement;
    visible.querySelectorAll(".sr-only").forEach(node => node.remove());
    expect(visible.textContent).not.toMatch(/Default-branch|All-branch/);
    snapshot.windows!["1"].commits = 0;
    await renderRaw({ ...snapshot, status: "stale" });
    expect(values()[0]).toBe("0");
    await renderRaw({ ...rolled(1), contributions: snapshot.contributions });
    expect(values()).toEqual(["2", "12", "58"]);
    expect(text()).toContain("2026-11-04 – 2026-11-04");
    await renderRaw({ ...snapshot, status: "unavailable", windows: null });
    expect(host.querySelector("section dd")).toBeNull();
    expect(text()).toContain("Activity summary unavailable");
  });

  it("shows independently qualified model shares, recorded tokens and USD estimates across periods", async () => {
    const snapshot = structuredClone(sample);
    const windows = snapshot.windows!;
    windows["1"].tokenDetails = {
      input: 80, output: 20, estimatedCost: { coverage: "partial", usd: 1.239 },
      models: { coverage: "partial", rows: [
        { model: "activities-unpriced-fixture", totalTokens: 25, input: 10, output: 5, cacheRead: 10, estimatedCost: { coverage: "unavailable", usd: null } },
        { model: "fixture-large", totalTokens: 75, input: 50, output: 10, cacheRead: 15, estimatedCost: { coverage: "ready", usd: 0.0004 } },
      ] },
    };
    windows["7"].tokenDetails = {
      input: 400, output: 200, estimatedCost: { coverage: "partial", usd: 0 },
      models: { coverage: "unavailable", rows: [] },
    };
    Object.assign(windows["7"], { cacheRead: 0, totalTokens: 600 });
    Object.assign(windows["30"], { totalTokens: 0, newTokens: 0, cacheRead: 0, tokenCoverage: "ready",
      tokenDetails: { input: 0, output: 0, estimatedCost: { coverage: "ready", usd: 0 }, models: { coverage: "ready", rows: [] } } });
    await renderRaw(snapshot);
    const model = host.querySelector('[data-usage-period="breakdown"]')!;
    const tabs = [...model.querySelectorAll<HTMLButtonElement>('[data-usage-period-tabs] [role="tab"]')];
    const repo = host.querySelector('[data-usage-period="repositories"]')!;
    const modelRows = [...model.querySelectorAll<HTMLTableRowElement>("[data-usage-model-table] tbody tr")];
    expect([...model.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual([
      "Model", "Total tokens", "Cached input", "Fresh input", "Output", "Estimated cost (USD)",
    ]);
    expect(modelRows.map((row) => row.cells[0]?.textContent)).toEqual(["fixture-large", "activities-unpriced-fixture"]);
    expect([...modelRows[0]!.cells].map((cell) => cell.firstChild?.textContent)).toEqual(["fixture-large", "75", "15", "50", "10", "<$0.001"]);
    expect(modelRows[0]!.cells[2]?.textContent).toBe("15 (23.1%)");
    expect(modelRows[1]!.cells[2]?.textContent).toBe("10 (50%)");
    expect(modelRows[0]!.cells[5]?.querySelector("[data-usage-cost-amount]")?.className).toContain("text-warning");
    expect(modelRows[1]!.cells[5]?.querySelector("[data-usage-cost-amount]")?.className).toContain("text-ink-secondary");
    const tokenShare = (row: HTMLTableRowElement) => row.cells[1]?.querySelector("[data-usage-model-share]");
    expect(tokenShare(modelRows[0]!)?.textContent).toBe("Share 50%");
    expect(tokenShare(modelRows[1]!)?.textContent).toBe("Share 16.7%");
    expect(model.querySelector("[data-usage-cost-share]")).toBeNull();
    expect(model.textContent).toContain("Share of recorded tokens");
    expect(model.textContent).toContain("<$0.001");
    expect(model.textContent).toContain("Unavailable");
    const summaries = () => [...host.querySelectorAll("section [data-usage-token-breakdown]")].slice(0, 3).map((summary) => summary.textContent);
    expect(summaries()).toEqual([
      "Cached input50 (38.5%)Estimated cost (USD)$1.23",
      "Cached input0 (0%)Estimated cost (USD)$0.00 priced · Partial",
      "Cached input0Estimated cost (USD)$0.00",
    ]);
    expect(host.querySelector("section")?.textContent).not.toContain("Recorded tokens only");
    expect(host.querySelector('section [aria-description="Recorded tokens only"]')).not.toBeNull();
    await act(async () => tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(document.activeElement).toBe(tabs[1]);
    expect(model.textContent).toContain("Model usage is unavailable for this period.");
    await act(async () => tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement).toBe(tabs[2]);
    expect(model.textContent).toContain("No model usage recorded in this period.");
    expect(repo.querySelector('[aria-selected="true"]')?.textContent).toBe("1d");
    await renderRaw({ ...snapshot, status: "stale" });
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("[data-usage-latest-update]")?.textContent).toContain("Last successful capture");
    windows["1"].tokenDetails.input = 60;
    windows["7"].cacheRead = null;
    Object.assign(windows["30"], { cacheRead: 125, totalTokens: 125 });
    windows["30"].tokenDetails!.input = null;
    await renderRaw(snapshot);
    expect(summaries()).toEqual([
      "Cached input50Estimated cost (USD)$1.23",
      "Cached inputUnavailableEstimated cost (USD)$0.00 priced · Partial",
      "Cached input125Estimated cost (USD)$0.00",
    ]);
  });

  it("compacts large Cached input counts in the summary, model table and trend", async () => {
    const snapshot = structuredClone(sample);
    const cacheRead = 2_926_902_462, input = 85_000_000, output = 15_000_000;
    const totalTokens = cacheRead + input + output;
    const estimatedCost = { coverage: "unavailable", usd: null } as const;
    const row = { model: "fixture", totalTokens, cacheRead, input, output, estimatedCost };
    const tokens = { totalTokens, newTokens: input + output, cacheRead,
      tokenDetails: { input, output, cacheRead, estimatedCost, models: { coverage: "ready", rows: [row] } } } as const;
    Object.assign(snapshot.windows!["1"], tokens);
    const day = snapshot.trend.at(-1)!;
    Object.assign(day, tokens);
    await renderRaw(snapshot);
    expect(host.querySelector("[data-usage-token-breakdown] dd")?.textContent).toBe("2.9B (97.2%)");
    expect(host.querySelector("[data-usage-model-table] tbody td:nth-child(3)")?.textContent).toBe("2.9B (97.2%)");
    const trend = host.querySelector('[data-usage-trend="totalTokens"]')!;
    const types = trend.querySelector<HTMLButtonElement>('[role="group"] button')!;
    const point = trend.querySelector<HTMLButtonElement>(`[data-usage-day="${day.day}"]`)!;
    await act(async () => { types.click(); point.focus(); });
    const cachedLabel = [...trend.querySelectorAll('[role="tooltip"] dt')].find((label) => label.textContent === "Cached input");
    expect(cachedLabel?.nextElementSibling?.textContent).toBe("2.9B");
  });

  it("uses raw reconciled estimates for Model usage cost shares", async () => {
    const snapshot = structuredClone(sample);
    const window = snapshot.windows!["1"];
    window.tokenCoverage = "ready";
    const row = { input: 10, output: 0, cacheRead: 0, totalTokens: 10 };
    window.tokenDetails = {
      input: 40, output: 0, estimatedCost: { coverage: "partial", usd: 0.0153 },
      models: { coverage: "partial", rows: [
        { ...row, model: "fixture-large", estimatedCost: { coverage: "partial", usd: 0.0149 } },
        { ...row, model: "fixture-small", estimatedCost: { coverage: "ready", usd: 0.0004 } },
        { ...row, model: "fixture-zero", estimatedCost: { coverage: "ready", usd: 0 } },
        { ...row, model: "activities-unpriced-fixture", estimatedCost: { coverage: "unavailable", usd: null } },
      ] },
    };
    await renderRaw(snapshot);
    const model = host.querySelector('[data-usage-period="breakdown"]')!;
    const costShare = (name: string) => [...model.querySelectorAll("[data-usage-model-table] tbody tr")]
      .find((row) => row.querySelector("th")?.textContent === name)?.querySelector("[data-usage-cost-share]");
    expect(costShare("fixture-large")?.getAttribute("title")).toBe("97.4% of recorded estimated cost");
    expect(costShare("fixture-large")?.parentElement?.firstChild?.textContent).toBe("$0.01");
    const partialSummary = host.querySelector('[data-usage-token-breakdown] dd span[title="Partial coverage"]');
    expect(partialSummary?.textContent).toBe("$0.01");
    expect(partialSummary?.getAttribute("aria-description")).toBe("Partial coverage");
    expect(costShare("fixture-large")?.parentElement?.firstElementChild?.getAttribute("aria-description")).toBe("Partial coverage");
    expect(costShare("fixture-small")?.parentElement?.firstElementChild?.hasAttribute("aria-description")).toBe(false);
    expect(costShare("fixture-small")?.getAttribute("title")).toBe("2.6% of recorded estimated cost");
    expect(costShare("fixture-zero")?.getAttribute("title")).toBe("0% of recorded estimated cost");
    expect(costShare("activities-unpriced-fixture")).toBeNull();
    for (const estimate of [
      { coverage: "unavailable", usd: null },
      { coverage: "partial", usd: 0 },
      { coverage: "partial", usd: 0.02 },
      { coverage: "ready", usd: 0.0153 },
    ] as const) {
      window.tokenDetails.estimatedCost = estimate;
      await renderRaw(snapshot);
      expect(model.querySelector("[data-usage-cost-share]")).toBeNull();
    }
  });

  it("defaults to By model, supports Token types, and ranks models across the selected range", async () => {
    const snapshot = structuredClone(sample);
    const ranked = ["A", "B", "C", "D", "E", "F"];
    const day = snapshot.trend.at(-1)!;
    day.tokenStatus = "partial";
    day.tokenDetails = { cacheRead: 10, input: 65, output: 35, estimatedCost: { coverage: "unavailable", usd: null },
      models: { coverage: "partial", rows: [...ranked].reverse().map((model) => ({ model, totalTokens: 10,
        cacheRead: 0, input: 7, output: 3, estimatedCost: { coverage: "unavailable", usd: null } })) } };
    const prior = { ...day, day: "2026-09-10", totalTokens: 100, newTokens: 75, cacheRead: 25,
      tokenDetails: { ...day.tokenDetails, cacheRead: 25, input: 60, output: 15,
        models: { coverage: "partial" as const, rows: [{ ...day.tokenDetails.models.rows[0]!, model: "Past", totalTokens: 80, cacheRead: 15, input: 55, output: 10 }] } } };
    snapshot.history = [prior, ...snapshot.trend];
    await renderRaw(snapshot);
    const chart = host.querySelector('[data-usage-trend="totalTokens"]')!;
    const bar = chart.querySelector<HTMLButtonElement>(`[data-usage-day="${day.day}"]`)!;
    const [types, models] = chart.querySelectorAll<HTMLButtonElement>('[role="group"] button');
    const legend = () => chart.querySelector("[data-usage-token-legend]")?.textContent;
    const tooltip = () => chart.querySelector('[role="tooltip"]')?.textContent;
    const modelRows = () => [...chart.querySelectorAll<HTMLTableRowElement>("[data-usage-token-row]")]
      .map((row) => [...row.cells].map((cell) => cell.textContent));
    const highlighted = () => chart.querySelector('[data-usage-token-highlighted="true"]')?.getAttribute("data-usage-token-row");
    const segment = (button: HTMLButtonElement, key: string) => button.querySelector(`[data-usage-token-segment="${key}"]`)!;
    const hover = (button: HTMLButtonElement, key: string) =>
      act(async () => segment(button, key).dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(types!.getAttribute("aria-pressed")).toBe("false");
    expect(models!.getAttribute("aria-pressed")).toBe("true");
    expect(legend()).toContain("ABCDEOther modelsUnattributed tokens");
    await act(async () => bar.focus());
    expect(tooltip()).toContain("2026-11-03 · Tue");
    expect(tooltip()).toContain("Total tokens110");
    expect(modelRows().map(([name]) => name)).toEqual(["A", "B", "C", "Other models", "Unattributed tokens"]);
    expect(modelRows()[0]).toEqual(["A", "10", "9.1%"]);
    expect(modelRows()[3]).toEqual(["Other models", "30", "27.3%"]);
    expect(modelRows().at(-1)).toEqual(["Unattributed tokens", "50", "—"]);
    expect(chart.querySelector('[role="tooltip"] p.sr-only')?.textContent).toBe("Recorded tokens only");
    expect(bar.getAttribute("aria-label")).toContain("Partial coverage");
    expect(bar.getAttribute("aria-describedby")).toBe(chart.querySelector('[role="tooltip"]')?.id);
    expect(highlighted()).toBeUndefined();
    await hover(bar, "A");
    expect(highlighted()).toBe("A");
    await act(async () => segment(bar, "A").dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: bar })));
    expect(highlighted()).toBeUndefined();
    await hover(bar, "other");
    expect(highlighted()).toBe("other");
    await act(async () => types!.click());
    expect(types!.getAttribute("aria-pressed")).toBe("true");
    expect(models!.getAttribute("aria-pressed")).toBe("false");
    expect(tooltip()).toContain("Tokens110Cached input10Fresh input65Output35");
    expect(chart.querySelectorAll('[role="tooltip"] dt').length).toBeGreaterThanOrEqual(4);
    expect(chart.querySelector('[role="tooltip"] p:not(.sr-only)')?.textContent).toBe("Recorded tokens only");
    expect(highlighted()).toBeUndefined();
    expect(chart.querySelector('[data-usage-token-segment="unknown"]')).not.toBeNull();
    const range = host.querySelector<HTMLSelectElement>('select[aria-label="Trend range"]')!;
    await act(async () => { range.value = "60"; range.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(types!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => models!.click());
    expect(range.value).toBe("60");
    expect(legend()).toContain("PastABCDOther modelsUnattributed tokens");
    expect(highlighted()).toBeUndefined();
    await hover(bar, "A");
    expect(highlighted()).toBe("A");
    await act(async () => { range.value = "90"; range.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(tooltip()).toContain("Total tokens110");
    expect(highlighted()).toBeUndefined();
    await act(async () => { range.value = "6m"; range.dispatchEvent(new Event("change", { bubbles: true })); });
    const first = chart.querySelector<HTMLButtonElement>('[data-usage-day]')!;
    await act(async () => { first.focus(); first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(tooltip()).toContain("2026-11-02 – 2026-11-03");
    expect(tooltip()).toContain("Total tokens220");
    expect(modelRows().map(([name]) => name)).toEqual(["A", "B", "C", "Other models", "Unattributed tokens"]);
    expect(modelRows().slice(-2)).toEqual([["Other models", "30", "13.6%"], ["Unattributed tokens", "160", "—"]]);
    const last = document.activeElement as HTMLButtonElement;
    await hover(last, "other");
    expect(highlighted()).toBe("other");
    await act(async () => last.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(tooltip()).toBeUndefined();
  });

  it("shows a daily leader grouped by the chart's range-wide model stacks", async () => {
    const snapshot = structuredClone(sample);
    const day = snapshot.trend.at(-1)!;
    const earlier = snapshot.trend.find((row) => row.day === "2026-10-31")!;
    const estimatedCost = { coverage: "unavailable", usd: null } as const;
    const model = (name: string, totalTokens: number) => ({ model: name, totalTokens, input: totalTokens, output: 0, cacheRead: 0, estimatedCost });
    const details = (rows: ReturnType<typeof model>[]) => ({ input: rows.reduce((total, row) => total + row.totalTokens, 0), output: 0, cacheRead: 0,
      estimatedCost, models: { coverage: "ready" as const, rows } });
    Object.assign(earlier, { totalTokens: 1000, newTokens: 1000, cacheRead: 0,
      tokenDetails: details(["A", "B", "C", "D", "E"].map((name) => model(name, 200))) });
    day.tokenDetails = details([model("A", 40), model("Daily leader", 30), model("B", 20), model("C", 12), model("D", 5), model("E", 3)]);
    await renderRaw(snapshot);
    const chart = host.querySelector('[data-usage-trend="totalTokens"]')!;
    const bar = chart.querySelector<HTMLButtonElement>(`[data-usage-day="${day.day}"]`)!;
    const highlighted = () => [...chart.querySelectorAll('[data-usage-token-highlighted="true"]')]
      .map((row) => row.getAttribute("data-usage-token-row"));
    const hover = (key: string) => act(async () => bar.querySelector(`[data-usage-token-segment="${key}"]`)!
      .dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(chart.querySelector("[data-usage-token-legend]")?.textContent).not.toContain("Daily leader");
    await act(async () => bar.focus());
    expect([...chart.querySelectorAll<HTMLTableRowElement>("[data-usage-token-row]")]
      .map((row) => [...row.cells].map((cell) => cell.textContent))).toEqual([
      ["A", "40", "36.4%"], ["Daily leader", "30", "27.3%"], ["B", "20", "18.2%"], ["Other models", "20", "18.2%"],
    ]);
    await hover("other");
    expect(highlighted()).toEqual(["Daily leader"]);
    await hover("C");
    expect(highlighted()).toEqual(["other"]);
    await renderRaw(structuredClone(snapshot));
    expect(highlighted()).toEqual(["other"]);
    const refreshed = structuredClone(snapshot);
    for (const point of refreshed.trend) {
      const row = point.tokenDetails?.models?.rows.find(({ model }) => model === "C");
      if (row) row.model = "New stack model";
    }
    await renderRaw(refreshed);
    expect(highlighted()).toEqual([]);
  });

  it("breaks out Herdr teams in By team mode and agent types in By agent type mode on the same calendar", async () => {
    vi.useFakeTimers();
    const snapshot = structuredClone(sample);
    const lastDay = snapshot.trend.at(-1)!;
    const previousDay = snapshot.trend.at(-2)!;
    const { day: last } = lastDay;
    const { day: previous } = previousDay;
    const zero = snapshot.trend.find((day) => day.day === "2026-10-31")!;
    Object.assign(zero, { totalTokens: 0, newTokens: 0, cacheRead: 0, tokenStatus: "ready" });
    const research = { teamId: "research", teamName: "Research" };
    const operations = { teamId: "operations", teamName: "Operations" };
    const editor = { ...research, id: "shared-label", name: "Editor" };
    const checker = { ...editor, name: "Fact checker" };
    const ambiguous = { ...research, id: "duplicate", name: "Unverified duplicate" };
    zero.agentTokens = [{ ...editor, totalTokens: 0 }];
    previousDay.agentTokens = [{ ...checker, totalTokens: 30 }];
    lastDay.agentTokens = [
      { ...editor, totalTokens: 35 },
      { ...checker, totalTokens: 20 },
      { ...operations, id: "shared-label", name: "Editor", totalTokens: 15 },
      { ...ambiguous, totalTokens: 4 },
      { ...ambiguous, totalTokens: 6 },
    ];
    const unavailableCost = { coverage: "unavailable" as const, usd: null };
    const agentTypeRow = (agentType: string, totalTokens: number) => ({
      agentType, totalTokens, input: totalTokens, output: 0, cacheRead: 0, estimatedCost: unavailableCost,
    });
    previousDay.tokenDetails = {
      input: 30, output: 0, cacheRead: 0, estimatedCost: unavailableCost,
      models: { coverage: "partial", rows: [] },
      agentTypes: { coverage: "partial", rows: [agentTypeRow("agy", 30)] },
    };
    lastDay.tokenDetails = {
      input: 110, output: 0, cacheRead: 0, estimatedCost: unavailableCost,
      models: { coverage: "partial", rows: [] },
      agentTypes: {
        coverage: "partial",
        rows: [
          agentTypeRow("freehand", 40),
          agentTypeRow("agy", 25),
          agentTypeRow("opencode", 20),
          agentTypeRow("codex", 10),
          agentTypeRow("pi", 5),
        ],
      },
    };
    const retained = "2026-09-10";
    snapshot.history = [{
      ...snapshot.trend[0]!,
      day: retained,
      agentTokens: [{ ...editor, totalTokens: 42 }],
      tokenDetails: {
        input: 42, output: 0, cacheRead: 0, estimatedCost: unavailableCost,
        models: { coverage: "partial", rows: [] },
        agentTypes: { coverage: "partial", rows: [agentTypeRow("claude", 42)] },
      },
    }];
    calls.api.mockResolvedValue(snapshot);
    await renderRaw(null, true);
    expect(calls.api).toHaveBeenCalledWith("/api/local-dashboard/usage", expect.objectContaining({ background: true }));
    const chart = host.querySelector('[data-usage-trend="totalTokens"]')!;
    const modes = [...chart.querySelectorAll<HTMLButtonElement>('[role="group"] button')];
    expect(modes.map((mode) => mode.textContent)).toEqual(["Token types", "Models", "By team", "By agent type"]);
    expect(modes.find((mode) => mode.getAttribute("aria-pressed") === "true")?.textContent).toBe("Models");
    const dates = () => [...chart.querySelectorAll<HTMLButtonElement>("[data-usage-day]")];
    const initialDates = dates();
    const bar = dates().at(-1)!;
    const tooltip = () => chart.querySelector('[role="tooltip"]');
    const tableRows = (selector: string) => [...tooltip()!.querySelectorAll<HTMLTableRowElement>(selector)].map((row) =>
      [...row.cells].map((cell) => cell.textContent));
    await act(async () => bar.focus());
    await act(async () => modes[2]!.click());
    expect(modes[2]!.getAttribute("aria-pressed")).toBe("true");
    expect(tableRows("[data-usage-token-row]").map(([name, count]) => [name, count])).toEqual([
      ["Research", "55"], ["Unattributed", "40"], ["Operations", "15"],
    ]);
    await act(async () => modes[3]!.click());
    expect(dates()).toEqual(initialDates);
    expect(modes[3]!.getAttribute("aria-pressed")).toBe("true");
    expect(tooltip()?.querySelector("time")?.textContent).toBe(`${last} · Tue`);
    expect(bar.getAttribute("aria-describedby")).toBe(tooltip()?.id);
    expect(tableRows("[data-usage-token-total]")).toEqual([["Total tokens", "110", ""]]);
    expect(tableRows("[data-usage-token-row]").map(([name, count]) => [name, count])).toEqual([
      ["Freehand", "40"], ["Antigravity", "25"], ["OpenCode", "20"], ["Codex", "10"], ["Unattributed", "10"], ["Pi", "5"],
    ]);
    const segments = [...bar.querySelectorAll<HTMLElement>("[data-usage-token-segment]")];
    expect(segments.reduce((sum, segment) => sum + parseFloat(segment.style.height), 0)).toBeCloseTo(100);
    const agySegment = segments.find((segment) => segment.dataset.usageTokenSegment === "agy")!;
    await act(async () => agySegment.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(tooltip()?.querySelector('[data-usage-token-highlighted="true"]')?.textContent).toContain("Antigravity25");
    const old = dates().find((button) => button.dataset.usageDay === "2026-11-01")!;
    await act(async () => old.focus());
    expect(tableRows("[data-usage-token-row]")).toEqual([["Unattributed", "110", "100%"]]);
    await act(async () => dates().find((button) => button.dataset.usageDay === zero.day)!.focus());
    expect(tableRows("[data-usage-token-row]")).toEqual([]);
    const range = host.querySelector<HTMLSelectElement>('select[aria-label="Trend range"]')!;
    await act(async () => { range.value = "60"; range.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => dates().find((button) => button.dataset.usageDay === retained)!.focus());
    expect(tableRows('[data-usage-token-row="claude"]')[0]?.slice(0, 2)).toEqual(["Claude", "42"]);
    expect(tableRows('[data-usage-token-row="unknown"]')[0]?.slice(0, 2)).toEqual(["Unattributed", "68"]);
    await act(async () => { range.value = "6m"; range.dispatchEvent(new Event("change", { bubbles: true })); });
    const week = dates().at(-1)!;
    await act(async () => week.focus());
    expect(tooltip()?.querySelector("time")?.textContent).toBe(`${previous} – ${last}`);
    expect(tableRows("[data-usage-token-total]")).toEqual([["Total tokens", "220", ""]]);
    expect(tableRows("[data-usage-token-row]").map(([name, count]) => [name, count])).toEqual([
      ["Unattributed", "90"], ["Antigravity", "55"], ["Freehand", "40"], ["OpenCode", "20"], ["Codex", "10"], ["Pi", "5"],
    ]);
    const weeklySegments = [...week.querySelectorAll<HTMLElement>("[data-usage-token-segment]")];
    expect(weeklySegments.reduce((sum, segment) => sum + parseFloat(segment.style.height), 0)).toBeCloseTo(100);
    await act(async () => week.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(tooltip()).toBeNull();
  });

  it("shares the extended range across charts, keeps daily details and restores daily bars", async () => {
    const history = Array.from({ length: 184 }, (_, index) => ({ ...trend[0]!, day: shiftDay("2026-11-03", index - 183) }));
    Object.assign(history.find((day) => day.day === "2026-09-20")!, { tokenStatus: "partial", newTokens: 0, cacheRead: 0, totalTokens: 0 });
    Object.assign(history.find((day) => day.day === "2026-09-21")!, { tokenStatus: "unavailable", newTokens: null, cacheRead: null, totalTokens: null });
    Object.assign(history.find((day) => day.day === "2026-09-22")!, { tokenStatus: "ready", newTokens: 0, cacheRead: 0, totalTokens: 0 });
    Object.assign(history.find((day) => day.day === "2026-10-15")!, { tokenStatus: "ready", newTokens: 100, cacheRead: 20, totalTokens: 120 });
    const snapshot = withGithubUsageFixture({ ...structuredClone(sample), history });
    await renderRaw(snapshot);
    const select = host.querySelector<HTMLSelectElement>("select[aria-label='Trend range']")!;
    expect([...select.options].map((option) => option.value)).toEqual(["30", "60", "90", "6m"]);
    expect(select.value).toBe("30");
    expect(select.parentElement?.classList.contains("max-w-full")).toBe(true);
    const cards = [...host.querySelectorAll("section")].slice(0, 3).map((card) => card.textContent);
    const changeRange = async (value: string) => {
      await act(async () => { select.focus(); select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(document.activeElement).toBe(selectTrigger(select));
    };
    for (const range of ["60", "90"]) {
      await changeRange(range);
      for (const chart of host.querySelectorAll("[data-usage-trend]")) {
        expect(chart.getAttribute("data-usage-granularity")).toBe("day");
        expect(chart.querySelectorAll("[data-usage-day]")).toHaveLength(Number(range));
      }
      expect(host.querySelectorAll("[data-usage-daily] tbody tr")).toHaveLength(Number(range));
      const partial = host.querySelector<HTMLButtonElement>('[data-usage-trend="totalTokens"] [data-usage-day="2026-09-20"]')!;
      expect(partial.getAttribute("aria-label")).toContain("Partial coverage");
      await act(async () => partial.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
      expect(host.querySelector('[data-usage-trend="totalTokens"] [role=tooltip]')?.textContent).not.toContain("Some sources or dates are incomplete");
      expect(host.querySelector('[data-usage-trend="totalTokens"] [data-usage-day="2026-09-21"]')?.getAttribute("aria-label")).toContain("Unavailable");
      const zero = host.querySelector('[data-usage-trend="totalTokens"] [data-usage-day="2026-09-22"]')!;
      expect(zero.getAttribute("aria-label")).toContain("Tokens 0");
      expect(zero.getAttribute("aria-label")).not.toContain("Partial coverage");
      const retained = host.querySelector('[data-usage-trend="totalTokens"] [data-usage-day="2026-10-15"]')!;
      expect(retained.getAttribute("aria-label")).toContain("Tokens 120");
      expect(retained.getAttribute("aria-label")).toContain("Partial coverage");
    }
    await changeRange("6m");
    expect(host.querySelector("[data-usage-trend-range]")?.textContent).toBe("2026-05-04 – 2026-11-03");
    for (const chart of host.querySelectorAll("[data-usage-trend]")) {
      expect(chart.getAttribute("data-usage-granularity")).toBe("week");
      expect(chart.querySelectorAll("[data-usage-day]")).toHaveLength(27);
    }
    expect(host.querySelectorAll("[data-usage-daily] tbody tr")).toHaveLength(184);
    const tokenChart = host.querySelector('[data-usage-trend="totalTokens"]')!;
    const bars = [...tokenChart.querySelectorAll<HTMLButtonElement>("[data-usage-day]")];
    await act(async () => bars[0]!.focus());
    expect(tokenChart.querySelector("[role=tooltip]")?.textContent).toContain("2026-05-04 – 2026-05-10");
    expect(tokenChart.querySelector("[role=tooltip]")?.textContent).toContain("Total tokens770");
    await act(async () => bars[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement).toBe(bars.at(-1));
    expect(tokenChart.querySelector("[role=tooltip]")?.textContent).toContain("2026-11-02 – 2026-11-03");
    await changeRange("30");
    expect(host.querySelectorAll('[data-usage-trend="prs"] [data-usage-day]')).toHaveLength(30);
    expect(host.querySelector('[data-usage-trend="prs"]')?.getAttribute("data-usage-granularity")).toBe("day");
    expect(host.querySelector('[data-usage-trend="totalTokens"] [data-usage-day="2026-10-15"]')?.getAttribute("aria-label")).toContain("Unavailable");
    expect([...host.querySelectorAll("section")].slice(0, 3).map((card) => card.textContent)).toEqual(cards);
    setLocale("zh");
    await renderRaw(snapshot);
    expect(select.getAttribute("aria-label")).toBe("趋势范围");
    expect(select.querySelector('option[value="6m"]')?.textContent).toBe("6 个月");
  });

  it("shows today-inclusive windows, partial PR references, daily values and missing gaps", async () => {
    await render(sample);
    expect(text()).toContain("1-day window");
    expect(text()).toContain("2026-11-03 – 2026-11-03");
    expect(text()).toContain("2026-10-28 – 2026-11-03");
    expect(text()).toContain("2026-10-05 – 2026-11-03");
    expect(host.querySelector("[data-usage-metric-definition]")).toBeNull();
    const updated = host.querySelector<HTMLTimeElement>("header [data-usage-latest-update]")!;
    expect(updated.dateTime).toBe("2026-11-03T08:30:00.000Z");
    expect(updated.textContent).toContain("2026");
    expect(updated.textContent).toContain("16:30 Beijing time");
    expect(updated.classList.contains("ml-auto")).toBe(true);
    expect(updated.classList.contains("text-right")).toBe(true);
    expect(updated.classList.contains("min-w-0")).toBe(true);
    expect([...host.querySelectorAll("[data-usage-provisional]")].some((value) => value.textContent === "9")).toBe(true);
    expect(host.querySelector<HTMLDetailsElement>("[data-usage-daily]")?.open).toBe(false);
    expect(text()).toContain("4,000");
    const firstCard = host.querySelector<HTMLElement>("section")!;
    const visibleChanges = [...firstCard.querySelectorAll('[data-usage-change] > [aria-hidden="true"]')].map((value) => value.textContent);
    expect(visibleChanges.slice(0, 3)).toEqual(["+10%", "+50%", "+10%"]);
    const tokenChanges = [...host.querySelectorAll("section")].slice(0, 3)
      .map((card) => card.querySelectorAll('[data-usage-change] > [aria-hidden="true"]')[2]?.textContent);
    expect(tokenChanges).toEqual(["+10%", "New", "—"]);
    for (const change of host.querySelectorAll('[data-usage-change] > [aria-hidden="true"]')) {
      expect(change.textContent).not.toMatch(/DoD|WoW|30d|[()]/);
    }
    const comparisons = [
      ["2026-11-02", "DoD: compared with the preceding 1-day period."],
      ["2026-10-21–2026-10-27", "WoW: compared with the preceding 7-day period."],
      ["2026-09-05–2026-10-04", "30d: compared with the preceding 30-day period."],
    ];
    for (const [index, [previous, period]] of comparisons.entries()) {
      const change = host.querySelectorAll("section")[index]!.querySelectorAll('[data-usage-change]')[2]!;
      expect(change.getAttribute("title")).toContain(`Compared with ${previous} (China time):`);
      expect(change.getAttribute("title")).toContain(period);
      expect(change.querySelector(".sr-only")?.textContent).toBe(change.getAttribute("title"));
    }
    expect(firstCard.querySelector('[data-usage-change]')?.getAttribute("title")).toContain("Compared with 2026-11-02 (China time): +10%.");
    expect(firstCard.querySelector('[data-usage-change] .sr-only')?.textContent).toContain("Compared with 2026-11-02");
    expect([...firstCard.querySelectorAll('[data-usage-change]')][1]?.getAttribute("title")).toContain("Unique non-merge Git commits across local refs");
    expect([...firstCard.querySelectorAll('[data-usage-change]')][2]?.getAttribute("title")).toContain("Based on synced devices; devices not yet synced are excluded.");
    expect(host.querySelector('section [data-usage-category-row="work"]')?.textContent).toContain("—");
    expect(host.querySelector('section [data-usage-category-row="personal"]')?.textContent).toContain("+10%");
    expect(firstCard.querySelector('[data-usage-category-row="work"] [data-usage-change]')?.getAttribute("title")).toContain("Not enough comparable data.");
    expect(firstCard.querySelector('div[aria-hidden="true"]')?.textContent).toBe("PRsCommits");
    expect(text()).not.toContain("Some sources or dates are incomplete");
    expect(text()).not.toContain("Missing dates:");
    const visibleSummary = host.cloneNode(true) as HTMLElement;
    visibleSummary.querySelectorAll(".sr-only").forEach((element) => element.remove());
    expect(visibleSummary.textContent).not.toContain("Dates without token records:");
    expect([...host.querySelectorAll("section")].slice(0, 3).every(card => !card.querySelector("[data-info-hint]"))).toBe(true);
    expect(text()).not.toContain("Across connected tools and repositories");
    expect(text()).not.toContain("Source coverage");
    expect(text()).not.toContain("Activity sources:");
    expect(text()).not.toContain("Tokens = noncached");
    expect(text()).not.toContain("shared appearances");
    expect(host.querySelector("section h3")?.parentElement?.textContent).toContain("2026-11-03 – 2026-11-03");
    expect(host.querySelectorAll("[data-usage-daily] table tbody tr")).toHaveLength(30);
    expect([...host.querySelectorAll('[data-usage-daily] tbody th[scope="row"]')].map((cell) => cell.textContent)).not.toContain("2026-10-04");
    expect(host.querySelectorAll('[data-usage-trend="prs"] [data-usage-day]')).toHaveLength(30);
    expect(host.querySelectorAll('.bg-warning\\/15').length).toBeGreaterThan(0);
    await showSummaryInfo();
    expect(infoText()).toContain("Some sources or dates are incomplete");
  });

  it("explains missing token history and localizes the comparison periods", async () => {
    const snapshot = structuredClone(sample);
    snapshot.windows!["30"].comparison.unavailableTokenDays = ["2026-09-11", "2026-09-12"];
    await render(snapshot);
    const tokenChange = () => host.querySelectorAll("section")[2]!.querySelectorAll('[data-usage-change]')[2]!;
    expect(tokenChange().getAttribute("title")).toContain("Token history is missing for 2 dates in the comparison period.");
    expect(tokenChange().querySelector(".sr-only")?.textContent).toContain("preceding 30-day period");
    setLocale("zh");
    await render(snapshot);
    const visibleLabels = [...host.querySelectorAll("section")].slice(0, 3)
      .map((card) => card.querySelectorAll('[data-usage-change] > [aria-hidden="true"]')[2]?.textContent);
    expect(visibleLabels).toEqual(["+10%", "新增", "—"]);
    for (const [index, period] of ["日环比", "周环比", "30 日环比"].entries()) {
      const change = host.querySelectorAll("section")[index]!.querySelectorAll('[data-usage-change]')[2]!;
      expect(change.getAttribute("title")).toContain(period);
      expect(change.querySelector(".sr-only")?.textContent).toBe(change.getAttribute("title"));
    }
    expect(tokenChange().getAttribute("title")).toContain("对比周期缺少 2 天的 Token 历史记录");
  });

  it.each([[-25, "-25%"], [0, "0%"]] as const)("shows only the %s change while retaining its period explanation", async (value, label) => {
    await act(async () => root.render(createElement("div", {}, ...(["prs", "commits", "totalTokens"] as const).map((metric) =>
      createElement(UsageChange, { key: metric, value, metric, startDay: "2026-11-02", endDay: "2026-11-02", periodDays: 1 })))));
    const changes = [...host.querySelectorAll('[data-usage-change]')];
    expect(changes.map((change) => change.querySelector('[aria-hidden="true"]')?.textContent)).toEqual([label, label, label]);
    for (const [index, change] of changes.entries()) {
      expect(change.getAttribute("title")).toContain(index === 2
        ? `Compared with 2026-11-02 (China time): ${label}.`
        : `Compared with Beijing dates 2026-11-02: ${label}.`);
      expect(change.getAttribute("title")).toContain("DoD: compared with the preceding 1-day period.");
      expect(change.querySelector(".sr-only")?.textContent).toBe(change.getAttribute("title"));
    }
  });

  it("shows a visible PR tooltip on hover, focus and tap without treating synced zero as exact", async () => {
    await render({ ...sample, trend: [
      { ...trend[0]!, prs: null, knownPrs: 0, categories: { ...trend[0]!.categories, work: { prs: null, knownPrs: 0, commits: 1 } } },
      { ...trend[1]!, prs: null, knownPrs: 2, categories: { ...trend[1]!.categories, work: { prs: null, knownPrs: 2, commits: 1 } } },
      { ...trend[2]!, prs: 0, knownPrs: 0, categories: { work: { prs: 0, knownPrs: 0, commits: 1 }, personal: { prs: 0, knownPrs: 0, commits: 1 }, unclassified: { prs: 0, knownPrs: 0, commits: 0 } } },
      ...trend.slice(3),
    ] });
    const bars = [...host.querySelectorAll<HTMLButtonElement>('[data-usage-trend="prs"] [data-usage-day]')];
    expect(bars[0]!.getAttribute("aria-label")).toContain("PRs 0");
    expect(bars[0]!.getAttribute("aria-label")).not.toContain("observed");
    expect(bars[1]!.querySelector('[data-usage-category="work"]')?.className).toContain("bg-accent/35");
    expect(bars[2]!.getAttribute("aria-label")).toContain("PRs 0");
    expect(bars[2]!.getAttribute("aria-label")).not.toContain("observed");
    await act(async () => bars[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    const tooltip = host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')!;
    expect(tooltip.textContent).toMatch(/2026-10-06.*PRs: 2.*Enterprise: 2.*Personal:/s);
    expect(tooltip.textContent).not.toMatch(/observed|Verified subtotal|incomplete/);
    expect(tooltip.querySelector("p, [title], [aria-description]")).toBeNull();
    await act(async () => bars[2]!.focus());
    expect(host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')?.textContent).toContain("2026-10-07");
    await act(async () => bars[0]!.click());
    expect(host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')?.textContent).toContain("2026-10-05");
    await act(async () => bars[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(document.activeElement).toBe(bars[1]);
    await act(async () => bars[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')).toBeNull();
    expect(text()).not.toContain("Shaded columns: unavailable. Pale PR segments");
  });

  it("marks recovered partial commit lower bounds and removes the marker after exact recovery", async () => {
    const snapshot = structuredClone(sample);
    const current = snapshot.windows!["1"];
    current.commits = null;
    current.knownCommits = 1;
    current.categories.work.commits = null;
    current.categories.work.knownCommits = 1;
    current.repositories.rows[0]!.commits = null;
    current.repositories.rows[0]!.knownCommits = 1;
    Object.assign(snapshot.trend.at(-1)!, { commits: null, knownCommits: 1 });
    snapshot.trend.at(-1)!.categories.work.commits = null;
    snapshot.trend.at(-1)!.categories.work.knownCommits = 1;
    await renderRaw(snapshot);
    const card = host.querySelectorAll("section")[0]!;
    const count = card.querySelectorAll("dd")[1]!.querySelector("[data-usage-provisional]")!;
    expect(count.textContent).toBe("1");
    expect(count.getAttribute("title")).toContain("Missing sources or dates");
    expect(count.getAttribute("aria-description")).toBe(count.getAttribute("title"));
    expect(card.querySelector('[data-usage-category-row="work"] [data-usage-provisional]')?.textContent).toBe("1");

    current.commits = 1;
    current.knownCommits = 1;
    current.categories.work.commits = 1;
    current.repositories.rows[0]!.commits = 1;
    await renderRaw(snapshot);
    const recovered = host.querySelectorAll("section")[0]!;
    expect(recovered.querySelectorAll("dd")[1]!.querySelector("[data-usage-provisional]")).toBeNull();
    expect(recovered.querySelectorAll("dd")[1]!.textContent).toContain("1");
  });

  it("renders provisional local-ref commit deltas in DoD and WoW cards without altering exact, repo, or trend", async () => {
    const snapshot = structuredClone(sample);
    snapshot.windows!["1"].comparison = { ...snapshot.windows!["1"].comparison, commits: null, known: { prs: null, commits: 100 } };
    snapshot.windows!["7"].comparison = { ...snapshot.windows!["7"].comparison, commits: null, known: { prs: null, commits: -25 } };
    snapshot.windows!["30"].comparison = { ...snapshot.windows!["30"].comparison, commits: null };
    await render(snapshot);
    const cards = [...host.querySelectorAll("section")].slice(0, 3);
    const commitChanges = cards.map((card) => card.querySelectorAll("dd [data-usage-change]")[1]!);
    expect(commitChanges.map((el) => el.querySelector('[aria-hidden="true"]')?.textContent)).toEqual(["+100%", "-25%", "—"]);
    expect(commitChanges[0]!.hasAttribute("data-usage-provisional")).toBe(true);
    expect(commitChanges[1]!.hasAttribute("data-usage-provisional")).toBe(true);
    expect(commitChanges[2]!.hasAttribute("data-usage-provisional")).toBe(false);
    expect(commitChanges[0]!.getAttribute("title")).toContain("Known subtotal.");
    expect(commitChanges[1]!.getAttribute("title")).toContain("Known subtotal.");
  });

  it("keeps partial PR counts and same-source category and repository comparisons", async () => {
    const snapshot = structuredClone(sample);
    await renderRaw({ ...snapshot, contributions: primaryUsageFixture("2026-11-03", true) });
    expect([...host.querySelectorAll("section")].slice(0, 3).map(card => card.querySelector("dd > span")?.textContent))
      .toEqual(["1", "4", "9"]);
    for (const [index, period] of ["DoD", "WoW", "30d"].entries()) {
      const card = host.querySelectorAll("section")[index]!;
      expect(card.querySelector('[data-usage-category-row="work"] [data-usage-change]')?.getAttribute("title")).toContain(period);
      expect(card.querySelector('[data-usage-category-row="work"] [data-usage-change] [aria-hidden="true"]')?.textContent).toBe("—");
    }
    expect(host.querySelector('[data-usage-repositories] tbody [data-usage-change]')?.textContent).toContain("—");
    expect(host.querySelector('[data-usage-repositories] tbody tr')?.textContent).toContain("sample/team-repo");
    expect(snapshot.windows!["7"].prs).toBeNull();
    expect(host.querySelectorAll("section")[1]?.querySelector("dd [data-usage-provisional]")?.textContent).toBe("4");
    setLocale("zh");
    await renderRaw(snapshot);
    for (const [index, period] of ["日环比", "周环比", "30 日环比"].entries()) {
      expect(host.querySelectorAll("section")[index]!.querySelector('[data-usage-category-row="personal"] [data-usage-change]')?.getAttribute("title")).toContain(period);
    }
  });

  it("distinguishes unavailable hover values from measured zero", async () => {
    const snapshot = structuredClone(sample);
    snapshot.trend[0]!.coverage = "unavailable";
    Object.assign(snapshot.trend[1]!, { prs: 0, knownPrs: 0,
      categories: { work: { prs: 0, knownPrs: 0, commits: 0 }, personal: { prs: 0, knownPrs: 0, commits: 0 }, unclassified: { prs: 0, knownPrs: 0, commits: 0 } } });
    await renderRaw(snapshot);
    const bars = [...host.querySelectorAll<HTMLButtonElement>('[data-usage-trend="prs"] [data-usage-day]')];
    await act(async () => bars[0]!.focus());
    expect(host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')?.textContent).toMatch(/PRs: Unavailable.*Enterprise: Unavailable.*Personal: Unavailable/s);
    await act(async () => bars[1]!.focus());
    expect(host.querySelector('[data-usage-trend="prs"] [role="tooltip"]')?.textContent).toMatch(/PRs: 0.*Enterprise: 0.*Personal: 0/s);
  });

  it("separates calendar weeks without weekend columns and preserves localized hover values", async () => {
    const marked = trend.map((day) => day.day === "2026-10-10" ? { ...day, commits: 1_000 }
      : day.day === "2026-10-11" ? { ...day, commits: 0 }
        : day.day === "2026-10-17" ? { ...trend[7]!, day: day.day } : day);
    await render({ ...sample, trend: marked });
    for (const metric of ["prs", "commits", "totalTokens"]) {
      const chart = host.querySelector<HTMLElement>(`[data-usage-trend="${metric}"]`)!;
      const boundaries = [...chart.querySelectorAll("[data-usage-week-start]")];
      expect(boundaries.map((line) => line.getAttribute("data-usage-week-start"))).toEqual([
        "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02",
      ]);
      expect(boundaries[0]?.parentElement?.getAttribute("aria-hidden")).toBe("true");
      expect(chart.querySelector("[data-usage-weekend], [data-usage-weekend-tick]")).toBeNull();
    }
    const chart = host.querySelector<HTMLElement>('[data-usage-trend="commits"]')!;
    const saturday = chart.querySelector<HTMLButtonElement>('[data-usage-day="2026-10-10"]')!;
    expect(saturday.querySelector<HTMLElement>("span[style]")?.style.height).toBe("100%");
    expect(Number.parseFloat(chart.querySelector<HTMLElement>('[data-usage-day="2026-10-11"] span[style]')?.style.height ?? "NaN")).toBe(0);
    expect(chart.querySelector('[data-usage-day="2026-10-17"] span[style]')).toBeNull();
    expect(saturday.getAttribute("aria-label")).toContain("2026-10-10 Sat");
    await act(async () => saturday.focus());
    expect(chart.querySelector('[role="tooltip"]')?.textContent).toContain("2026-10-10 · Sat");

    setLocale("zh");
    await render({ ...sample, trend: marked });
    expect(chart.querySelector('[data-usage-day="2026-10-11"]')?.getAttribute("aria-label")).toMatch(/2026-10-11 周[日天]/);
  });

  it("keeps the focused date and tooltip aligned as the trend window rolls", async () => {
    await render(sample);
    const chart = () => host.querySelector<HTMLElement>('[data-usage-trend="commits"]')!;
    const nov2 = chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-11-02"]')!;
    await act(async () => nov2.focus());
    expect(chart().querySelector('[role="tooltip"]')?.textContent).toContain("2026-11-02");
    await render(rolled(1));
    expect(chart().querySelector('[data-usage-day="2026-11-02"]')).toBe(nov2);
    expect(document.activeElement).toBe(nov2);
    expect(nov2.tabIndex).toBe(0);
    expect(nov2.getAttribute("aria-describedby")).toBe(chart().querySelector('[role="tooltip"]')?.id);
    expect(chart().querySelector('[role="tooltip"]')?.textContent).toContain("2026-11-02");

    const oldest = chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-06"]')!;
    await act(async () => oldest.focus());
    await render(rolled(2));
    expect(chart().querySelector('[data-usage-day="2026-10-06"]')).toBeNull();
    const fallback = chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-07"]')!;
    expect(fallback.tabIndex).toBe(0);
    expect(document.activeElement).toBe(fallback);
    expect(fallback.getAttribute("aria-describedby")).toBe(chart().querySelector('[role="tooltip"]')?.id);
    expect(chart().querySelector('[role="tooltip"]')?.textContent).toContain("2026-10-07");
    await render(rolled(1));
    expect(chart().querySelector('[role="tooltip"]')?.textContent).toContain("2026-10-07");

    const external = document.createElement("input");
    document.body.append(external);
    try {
      await act(async () => chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-06"]')!.focus());
      external.focus();
      await render(rolled(2));
      expect(document.activeElement).toBe(external);
      expect(chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-07"]')?.tabIndex).toBe(0);
    } finally {
      external.remove();
    }
  });

  it("does not reclaim page focus after a chart bar is explicitly blurred", async () => {
    await render(rolled(1));
    const chart = () => host.querySelector<HTMLElement>('[data-usage-trend="commits"]')!;
    const oldest = chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-06"]')!;
    await act(async () => oldest.focus());
    await act(async () => oldest.blur());
    expect(document.activeElement).toBe(document.body);
    await render(rolled(2));
    expect(document.activeElement).toBe(document.body);
    expect(chart().querySelector('[role="tooltip"]')).toBeNull();
    expect(chart().querySelector<HTMLButtonElement>('[data-usage-day="2026-10-07"]')?.tabIndex).toBe(0);
  });

  it("shows total tokens including cache reads in cards, daily values and a focused trend tooltip", async () => {
    await render(sample);
    expect(host.querySelector("section dd > span")?.textContent).toBe("1");
    expect([...host.querySelectorAll("section dd")][2]?.firstElementChild?.textContent).toBe("150");
    expect(host.querySelector('[data-usage-daily] tbody tr:first-child td:nth-child(4)')?.textContent).toBe("110");
    const last = host.querySelectorAll<HTMLButtonElement>('[data-usage-trend="totalTokens"] [data-usage-day]')[29]!;
    await act(async () => last.focus());
    expect(host.querySelector('[data-usage-trend="totalTokens"] [role="tooltip"]')?.textContent).toContain("Total tokens110");
    expect(last.getAttribute("title")).toBeNull();
  });

  it("toggles Usage breakdown disclosure via keyboard while preserving the selected period, switching 3 tabs, and keeping Repository usage static", async () => {
    const snapshot = structuredClone(sample);
    snapshot.windows!["1"].tokenDetails = {
      input: 100, output: 50, estimatedCost: { coverage: "ready", usd: 1.0 },
      models: { coverage: "ready", rows: [{ model: "fixture-day-model", totalTokens: 150, input: 100, output: 50, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 1.0 } }] },
      agentTypes: { coverage: "ready", rows: [{ agentType: "agy", totalTokens: 150, input: 100, output: 50, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 1.0 } }] },
      teams: {
        coverage: "ready",
        rows: [{
          teamId: "w6", teamName: "MausBot", totalTokens: 150, input: 100, output: 50, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 1.0 },
          members: [{ id: "pM", name: "mausbot-dev3", totalTokens: 150, input: 100, output: 50, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 1.0 } }],
        }],
      },
    };
    snapshot.windows!["7"].tokenDetails = {
      input: 400, output: 200, estimatedCost: { coverage: "ready", usd: 1.5 },
      models: { coverage: "ready", rows: [{ model: "fixture-week-model", totalTokens: 600, input: 400, output: 200, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 1.5 } }] },
      agentTypes: { coverage: "partial", rows: [{ agentType: "opencode", totalTokens: 600, input: 400, output: 200, cacheRead: 0, estimatedCost: { coverage: "partial", usd: 1.5 } }] },
      teams: { coverage: "unavailable", rows: [] },
    };
    await renderRaw(snapshot);
    const breakdown = host.querySelector('[data-usage-period="breakdown"]')!;
    const repo = host.querySelector('[data-usage-period="repositories"]')!;
    const toggle = breakdown.querySelector<HTMLButtonElement>("h3 > button[aria-expanded]")!;
    const panel = breakdown.querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.hidden).toBe(false);
    expect(toggle.querySelector('[data-info-hint]')).toBeNull();
    expect(breakdown.querySelector('h3 ~ [data-info-hint]')).not.toBeNull();
    expect(repo.querySelector('h3 > button[aria-expanded]')).toBeNull();
    const tabs = [...breakdown.querySelectorAll<HTMLButtonElement>('[data-usage-period-tabs] [role="tab"]')];
    await act(async () => tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(panel.textContent).toContain("fixture-week-model");
    await act(async () => { toggle.focus(); toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    expect(breakdown.querySelector('[data-usage-period-tabs]')).toBeNull();
    expect(breakdown.querySelector('[data-info-hint]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);
    expect(breakdown.querySelector('[data-usage-period-tabs] [role="tab"][aria-selected="true"]')?.id).toBe(tabs[1]!.id);
    expect(breakdown.querySelector('[data-info-hint]')).not.toBeNull();
    expect(panel.textContent).toContain("fixture-week-model");

    // Switch breakdown tabs while keeping the shared 7d period, then back to 1d and Agent team.
    const breakdownTabs = [...breakdown.querySelectorAll<HTMLButtonElement>('[data-usage-breakdown-tabs] [role="tab"]')];
    const currentPeriodTabs = [...breakdown.querySelectorAll<HTMLButtonElement>('[data-usage-period-tabs] [role="tab"]')];
    expect(breakdownTabs.map((tab) => tab.textContent)).toEqual(["Model usage", "Agent type usage", "Agent team"]);
    await act(async () => breakdownTabs[1]!.click());
    expect(panel.textContent).toContain("OpenCode");
    expect(breakdown.querySelector('[data-usage-period-tabs] [role="tab"][aria-selected="true"]')?.textContent).toBe("7d");
    await act(async () => currentPeriodTabs[0]!.click());
    expect(panel.textContent).toContain("Antigravity");
    await act(async () => breakdownTabs[2]!.click());
    expect(breakdown.querySelector('h3 ~ [data-info-hint]')?.getAttribute("aria-label")).toBe("About agent team attribution");
    expect(panel.textContent).toContain("MausBot");
    await act(async () => breakdown.querySelector<HTMLButtonElement>('[data-usage-team-toggle="w6"]')!.click());
    expect(panel.textContent).toContain("mausbot-dev3");
  });

  it("stacks Enterprise and Personal trend values and adds Unclassified only when observed", async () => {
    await render(sample);
    const first = () => host.querySelector('[data-usage-trend="commits"] [data-usage-day]')!;
    expect(first().querySelector('[data-usage-category="work"]')).not.toBeNull();
    expect(first().querySelector('[data-usage-category="personal"]')).not.toBeNull();
    expect(host.querySelector('[data-usage-category-legend]')?.textContent).not.toContain("Unclassified");

    const withUnclassified = [{ ...trend[0]!, categories: { ...trend[0]!.categories,
      work: { ...trend[0]!.categories.work, commits: 0 }, unclassified: { prs: 0, knownPrs: 0, commits: 1 } } }, ...trend.slice(1)];
    await render({ ...sample, trend: withUnclassified });
    expect(host.querySelector('[data-usage-category-legend]')?.textContent).toContain("Unclassified");
    expect(first().querySelector('[data-usage-category="unclassified"]')).not.toBeNull();
    await act(async () => (first() as HTMLButtonElement).focus());
    expect(host.querySelector('[data-usage-trend="commits"] [role="tooltip"]')?.textContent).toMatch(/2026-10-05.*Enterprise.*Personal.*Unclassified/s);
  });

  it("anchors a stale previous-day snapshot to its real capture day, with no current-day claim", async () => {
    const previousAsOf = Date.UTC(2026, 10, 2, 15, 50);
    const windows = {
      "1": window(1, "2026-11-02", "2026-11-02", { asOf: previousAsOf }),
      "7": window(7, "2026-10-27", "2026-11-02", { asOf: previousAsOf }),
      "30": window(30, "2026-10-04", "2026-11-02", { asOf: previousAsOf }),
    };
    await render({ ...sample, status: "stale", asOf: previousAsOf, windows,
      trend: trend.map((day) => ({ ...day, day: new Date(Date.parse(day.day + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10) })) });
    await showSummaryInfo();
    expect(infoText()).toContain("Showing the last captured snapshot");
    expect(host.querySelector<HTMLTimeElement>("header [data-usage-latest-update]")?.dateTime).toBe("2026-11-02T15:50:00.000Z");
    expect(host.querySelector("header [data-usage-latest-update]")?.textContent).toContain("23:50 Beijing time");
    expect(text()).toContain("2026-11-02 – 2026-11-02");
    expect(text()).toContain("2026-10-04 – 2026-11-02");
    expect(text()).not.toContain("today");
  });

  it("renders a China-midnight year rollover without shifting dates or showing 24:05", async () => {
    const midnight = Date.UTC(2025, 11, 31, 16, 5);
    await render({ ...sample, status: "ready", asOf: midnight, windows: {
      "1": window(1, "2026-01-01", "2026-01-01", { asOf: midnight }),
      "7": window(7, "2025-12-26", "2026-01-01", { asOf: midnight }),
      "30": window(30, "2025-12-03", "2026-01-01", { asOf: midnight }),
    }, trend: trend.map((day, index) => ({ ...day, day: new Date(Date.UTC(2025, 11, 3 + index)).toISOString().slice(0, 10) })) });
    expect(text()).toContain("2025-12-26 – 2026-01-01");
    expect(text()).toContain("2025-12-03 – 2026-01-01");
    expect(host.querySelectorAll("header [data-info-hint]")).toHaveLength(1);
    expect(host.querySelector("header [data-info-hint]")?.getAttribute("aria-label")).toBe("Activity count definitions");
    expect(host.querySelector("header time")?.textContent).toContain("00:05");
    expect(host.querySelector("header time")?.textContent).not.toContain("24:05");
    expect(host.querySelectorAll("[data-usage-daily] table tbody tr")).toHaveLength(30);
  });

  it("uses unavailable instead of zero when the aggregate or a whole metric is missing", async () => {
    await render({ status: "unavailable", asOf: null, timeZone: "Asia/Shanghai", sourceCoverage: null,
      prSourceCoverage: null, prCoverage: null, windows: null, trend: [] });
    expect(host.querySelector("header [data-usage-latest-update]")?.textContent).toBe("Latest update: — Beijing time");
    expect(host.querySelector("header time[data-usage-latest-update]")).toBeNull();
    expect(text()).toContain("Activity summary unavailable");
    expect(text()).not.toContain("0 PRs");

    await render({ ...sample, windows: { ...sample.windows!, "1": window(1, "2026-11-03", "2026-11-03", {
      coverage: "unavailable", tokenCoverage: "unavailable", prs: null, knownPrs: null, commits: null, newTokens: null, cacheRead: null, totalTokens: null,
    }) } });
    const first = host.querySelector<HTMLElement>("section")!;
    expect([...first.querySelectorAll(":scope > dl dd")].map((value) => value.firstElementChild?.textContent)).toEqual(["Unavailable", "Unavailable", "Unavailable"]);

    await render({ ...sample, status: "ready", windows: { ...sample.windows!, "1": window(1, "2026-11-03", "2026-11-03", {
      coverage: "ready", tokenCoverage: "ready", prs: 0, knownPrs: 0, commits: 0, newTokens: 0, cacheRead: 0, totalTokens: 0,
    }) } });
    expect([...host.querySelector<HTMLElement>("section")!.querySelectorAll(":scope > dl dd")].map((value) => value.firstElementChild?.textContent)).toEqual(["0", "0", "0"]);
  });

  it("refreshes the local summary every five seconds and keeps the last good response on failure", async () => {
    vi.useFakeTimers();
    calls.api.mockResolvedValueOnce(withGithubUsageFixture(sample)).mockRejectedValueOnce(new Error("offline"));
    await render(null, true);
    expect(calls.api).toHaveBeenCalledWith("/api/local-dashboard/usage", expect.objectContaining({ background: true, signal: expect.any(AbortSignal) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(calls.api).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls.api).toHaveBeenCalledTimes(2);
    expect(host.querySelector<HTMLTimeElement>("header [data-usage-latest-update]")?.dateTime).toBe("2026-11-03T08:30:00.000Z");
    await showSummaryInfo();
    expect(infoText()).toContain("Showing the last captured snapshot");
    expect(text()).toContain("2026-10-05 – 2026-11-03");
  });

  it("refreshes repository activity and reads immediately on visibility return", async () => {
    vi.useFakeTimers();
    const first = { ...structuredClone(sample), contributions: primaryUsageFixture() };
    const next = structuredClone(first);
    next.asOf = asOf + 60_000;
    next.windows!["1"].commits = 86;
    calls.api.mockResolvedValueOnce(first).mockResolvedValue(next);
    const values = () => [...host.querySelectorAll("section dd > span:first-child")].slice(0, 3).map(value => value.textContent);
    await renderRaw(null, true);
    expect(values()).toEqual(["1", "2", "150"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(calls.api).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(values()).toEqual(["1", "86", "150"]);
    expect(host.querySelector<HTMLTimeElement>("header [data-usage-latest-update]")?.dateTime).toBe("2026-11-03T08:31:00.000Z");
    calls.visible = false;
    await renderRaw(null, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(calls.api).toHaveBeenCalledTimes(2);
    calls.visible = true;
    await renderRaw(null, true);
    expect(calls.api).toHaveBeenCalledTimes(3);
    expect(calls.api.mock.calls.every(([path]) => path === "/api/local-dashboard/usage")).toBe(true);
  });

  it("keeps daily details collapsed initially and changes repository windows with keyboard tabs", async () => {
    await render(sample);
    const daily = host.querySelector<HTMLDetailsElement>("[data-usage-daily]")!;
    expect(daily.open).toBe(false);
    daily.open = true;
    expect(daily.querySelector("summary")?.textContent).not.toContain("WoW");
    expect([...daily.querySelectorAll('thead th[scope="col"]')].map((header) => header.textContent))
      .toEqual(["Date", "PRs", "Commits", "Tokens", "Change", "Repository contributions"]);
    expect(daily.querySelector('[data-usage-change] > [aria-hidden="true"]')?.textContent).toMatch(/^(?:\+20%|New|—)$/);
    expect(daily.querySelector('p')?.textContent).not.toMatch(/DoD|WoW|MoM/);
    expect(daily.querySelector('[data-usage-change]')?.getAttribute("title")).toContain("Compared with 2026-10-27");
    expect(daily.querySelector('[data-usage-change]')?.getAttribute("title")).toContain("Same calendar day last week.");
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('[data-usage-period="repositories"] [role="tab"]')];
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
    const values = () => [...host.querySelectorAll("[data-usage-repositories] tbody tr:first-child td")].map((cell) => cell.textContent);
    expect(values()[0]).toBe("Enterprise");
    expect(values()[1]).toMatch(/^1/);
    expect(values()[2]).toContain("2");
    const repositoryChanges = () => [...host.querySelectorAll('[data-usage-repositories] tbody tr:first-child [data-usage-change] > [aria-hidden="true"]')].map((value) => value.textContent);
    expect(repositoryChanges()).toEqual(["—", "+10%"]);
    expect(host.querySelector('[data-usage-repositories] [data-usage-change]')?.getAttribute("title")).toContain("Compared with 2026-11-02");
    await act(async () => tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement).toBe(tabs[3]);
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[data-usage-period="repositories"] [role="tabpanel"]')?.textContent).toContain("Repository details are not available in this snapshot.");
    await act(async () => tabs[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(document.activeElement).toBe(tabs[2]);
    expect(values()[1]).toMatch(/^30/);
    expect(values()[2]).toContain("60");
    expect(repositoryChanges()).toEqual(["—", "+30%"]);
    expect(host.querySelector('[data-usage-repositories] [data-usage-change]')?.getAttribute("title")).toContain("Compared with 2026-09-05–2026-10-04");
    await render({ ...sample, status: "stale" });
    expect(daily.open).toBe(true);
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(text()).toContain("Personal");
    // Daily activity values sits at the very bottom after repositories and uses the same 16px semibold heading style.
    const panel = host.querySelector('[data-testid="local-usage-panel"]')!;
    const repoSection = panel.querySelector('[data-usage-period="repositories"]')!;
    expect(Boolean(repoSection.compareDocumentPosition(daily) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(panel.lastElementChild).toBe(daily);
    expect(daily.querySelector("summary")?.textContent).toContain("2026-10-05 – 2026-11-03");
    expect(daily.querySelector("summary span")?.className).toContain("text-[16px]");
    expect(daily.querySelector("summary span")?.className).toContain("font-semibold");
    // Positive, negative, and new deltas use distinct semantic trend classes.
    const posChange = host.querySelector('[data-usage-change][data-usage-trend-dir="up"]');
    const newChange = host.querySelector('[data-usage-change][data-usage-trend-dir="new"]');
    expect(posChange?.className).toContain("text-success");
    expect(newChange?.className).toContain("text-accent-text");
    const negSample = structuredClone(sample);
    negSample.windows!["1"].comparison.prs = -25;
    await render(negSample);
    const negChange = host.querySelector('[data-usage-change][data-usage-trend-dir="down"]');
    expect(negChange?.className).toContain("text-danger");
  });

  it.each([401, 403])("clears old activity data on HTTP %i", async (status) => {
    vi.useFakeTimers();
    calls.api.mockResolvedValueOnce(withGithubUsageFixture(sample)).mockRejectedValueOnce(new ApiError("forbidden", status));
    await render(null, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(text()).toContain("Activity summary unavailable");
    expect(text()).not.toContain("2026-10-05 – 2026-11-03");
  });

  it("shows repository observations without a contribution cache", async () => {
    await renderRaw(sample);
    expect([...host.querySelectorAll("section dd")].slice(0, 3).map(value => value.firstElementChild?.textContent))
      .toEqual(["1", "2", "150"]);
    expect(host.querySelector('[data-usage-trend="commits"] [data-usage-day]')?.getAttribute("aria-label")).toContain("Commits 2");
    expect(host.querySelector('[data-usage-repositories]')?.textContent).toContain("sample/team-repo");
    expect(host.querySelector('select[aria-label="Activity source"]')).toBeNull();
  });

  it("keeps repository activity when a refresh omits the independent contribution cache", async () => {
    vi.useFakeTimers();
    calls.api.mockResolvedValueOnce({ ...sample, contributions: primaryUsageFixture() }).mockResolvedValueOnce(sample);
    await renderRaw(null, true);
    const values = () => [...host.querySelectorAll("section dd")].slice(0, 3).map(value => value.firstElementChild?.textContent);
    expect(values()).toEqual(["1", "2", "150"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(values()).toEqual(["1", "2", "150"]);
  });

  it("retains repository activity on transport failure and clears on revoked access", async () => {
    vi.useFakeTimers();
    calls.api.mockResolvedValueOnce(sample).mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new ApiError("forbidden", 403));
    await renderRaw(null, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect([...host.querySelectorAll("section dd")][1]?.firstElementChild?.textContent).toBe("2");
    await showSummaryInfo();
    expect(infoText()).toContain("Showing the last captured snapshot");
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(text()).toContain("Activity summary unavailable");
    expect(host.querySelectorAll("section dd")).toHaveLength(0);
  });

  it("keeps diagnostic contribution sources out of the main surface", async () => {
    await renderRaw({ ...sample, contributions: primaryUsageFixture() });
    expect(host.querySelector('select[aria-label="Activity source"]')).toBeNull();
    expect(host.querySelector('[data-usage-metric-definition], [data-usage-primary-sources]')).toBeNull();
    expect([...host.querySelectorAll("section dd")].slice(0, 3).map(value => value.firstElementChild?.textContent))
      .toEqual(["1", "2", "150"]);
    expect(host.querySelector('[data-usage-repositories]')?.textContent).toContain("sample/team-repo");
    expect(text()).not.toContain("fixture/github-repo");
  });

  it("keeps all comparisons on the repository snapshot China dates", async () => {
    await render(sample);
    const descriptions = () => [...host.querySelectorAll<HTMLElement>("section:first-of-type [data-usage-change]")]
      .slice(0, 3).map((value) => value.getAttribute("title") ?? "");
    expect(descriptions()[0]).toContain("China time");
    expect(descriptions()[1]).toContain("China time");
    expect(descriptions()[2]).toContain("China time");
    setLocale("zh");
    await render(sample);
    expect(host.querySelector("header [data-usage-latest-update]")?.textContent).toContain("最近更新：北京时间");
    expect(host.querySelector("header [data-usage-latest-update]")?.textContent).toContain("16:30");
    expect(descriptions()[0]).toContain("北京时间");
    expect(descriptions()[1]).toContain("北京时间");
    expect(descriptions()[2]).toContain("北京时间");
  });
});


it("selects sixty-day repository detail with the trend and preserves source identities, unknown days and keyboard tabs", async () => {
  const snapshot = structuredClone(sample);
  const early = { ...trend[0]!, day: "2026-09-11", repositories: { ...snapshot.windows!["1"].repositories,
    rows: [{ ...snapshot.windows!["1"].repositories.rows[0]!, id: "old-personal", name: "fixture/retained-personal", category: "personal" as const, knownPrs: 3, commits: 11 }] } };
  snapshot.history = Array.from({ length: 60 }, (_, index) => ({ ...early, day: shiftDay("2026-11-09", index - 59) }));
  snapshot.windows = { "1": rolledWindow(snapshot.windows!["1"], 6), "7": rolledWindow(snapshot.windows!["7"], 6), "30": rolledWindow(snapshot.windows!["30"], 6) };
  snapshot.trend = snapshot.history.slice(-30);
  snapshot.sixtyDayRepositories = { startDay: "2026-09-11", endDay: "2026-11-09", repositories: early.repositories };
  const sources = withMergedUsageFixture(withGithubUsageFixture(snapshot));
  sources.github!.history = sources.github!.history!.slice(-7);
  sources.github!.trend = sources.github!.history!;
  for (const day of sources.merged!.history!) {
    day.repositories!.rows[0]!.name = "fixture/remote-pr-records";
    day.repositories!.rows[0]!.category = "work";
  }
  sources.merged!.sixtyDayRepositories!.repositories.rows[0]!.name = "fixture/remote-pr-records";
  sources.merged!.sixtyDayRepositories!.repositories.rows[0]!.category = "work";
  await renderRaw(sources);
  const range = host.querySelector<HTMLSelectElement>('select[aria-label="Trend range"]')!;
  await act(async () => { range.value = "60"; range.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector('[data-usage-trend-range]')!.textContent).toBe("2026-09-11 – 2026-11-09");
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(value => value.textContent === "60d")!;
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(host.querySelector('[data-usage-repositories]')!.textContent).toContain("fixture/retained-personal");
  expect(host.querySelectorAll('[data-usage-daily] tbody tr')).toHaveLength(60);
  const oldest = host.querySelector('[data-usage-daily] tbody tr:last-child [data-usage-day-repositories]')!;
  expect(oldest.textContent).toContain("fixture/retained-personal");
  expect(oldest.textContent).toContain("Personal");
  await act(async () => tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(host.querySelector('[data-usage-period="repositories"] [role="tab"][aria-selected="true"]')!.textContent).toBe("1d");
  expect(host.querySelector('select[aria-label="Activity source"]')).toBeNull();
  expect(range.value).toBe("60");
});

const teamPrDaily = (selfBase: number, maxBase: number): LocalTeamPrDailyPoint[] =>
  Array.from({ length: 30 }, (_, index) => ({
    day: shiftDay("2026-10-05", index),
    selfPrs: selfBase + (index % 2),
    totalPrs: maxBase + selfBase + 1,
    activeMemberCount: 2,
    median: 1.5,
    mean: 2,
    max: maxBase,
    min: 1,
  }));

const sampleTeamPr = (): LocalTeamPrSnapshot => ({
  status: "ready",
  asOf,
  timeZone: "Asia/Shanghai",
  defaultScopeId: "level6:team-alpha",
  defaultCohort: "fte",
  unavailableReason: null,
  scopes: [
    {
      id: "level6:team-alpha",
      label: "Team Alpha",
      levelField: "Level6",
      cohorts: {
        fte: {
          daily: teamPrDaily(1, 3),
          windows: [
            {
              key: "7d",
              days: 7,
              startDay: "2026-10-28",
              endDay: "2026-11-03",
              distribution: { memberCount: 2, activeMemberCount: 2, totalPrs: 9, median: 4.5, mean: 4.5, max: 6, min: 3 },
              self: { alias: "alice", displayName: "Alice Example", prs: 3, rank: 2, percentile: 50 },
              members: [
                { alias: "bob", displayName: "Bob Example", jobTitle: "Principal", isVendor: false, prs: 6, activeDays: 4 },
                { alias: "alice", displayName: "Alice Example", jobTitle: "Engineer", isVendor: false, prs: 3, activeDays: 3 },
              ],
            },
            {
              key: "30d",
              days: 30,
              startDay: "2026-10-05",
              endDay: "2026-11-03",
              distribution: { memberCount: 2, activeMemberCount: 2, totalPrs: 15, median: 7.5, mean: 7.5, max: 10, min: 5 },
              self: { alias: "alice", displayName: "Alice Example", prs: 10, rank: 1, percentile: 100 },
              members: [
                { alias: "alice", displayName: "Alice Example", jobTitle: "Engineer", isVendor: false, prs: 10, activeDays: 8 },
                { alias: "bob", displayName: "Bob Example", jobTitle: "Principal", isVendor: false, prs: 5, activeDays: 4 },
              ],
            },
          ],
        },
        all: {
          daily: teamPrDaily(2, 5),
          windows: [
            {
              key: "30d",
              days: 30,
              startDay: "2026-10-05",
              endDay: "2026-11-03",
              distribution: { memberCount: 3, activeMemberCount: 3, totalPrs: 27, median: 10, mean: 9, max: 12, min: 5 },
              self: { alias: "alice", displayName: "Alice Example", prs: 10, rank: 2, percentile: 66.7 },
              members: [
                { alias: "v-carol", displayName: "Carol Vendor", jobTitle: null, isVendor: true, prs: 12, activeDays: 9 },
                { alias: "alice", displayName: "Alice Example", jobTitle: "Engineer", isVendor: false, prs: 10, activeDays: 8 },
                { alias: "bob", displayName: "Bob Example", jobTitle: "Principal", isVendor: false, prs: 5, activeDays: 4 },
              ],
            },
          ],
        },
      },
    },
    {
      id: "level5:org-parent",
      label: "Parent Org",
      levelField: "Level5",
      cohorts: {
        fte: {
          daily: teamPrDaily(1, 6),
          windows: [
            {
              key: "30d",
              days: 30,
              startDay: "2026-10-05",
              endDay: "2026-11-03",
              distribution: { memberCount: 4, activeMemberCount: 4, totalPrs: 40, median: 10, mean: 10, max: 14, min: 6 },
              self: { alias: "alice", displayName: "Alice Example", prs: 10, rank: 3, percentile: 50 },
              members: [
                { alias: "alice", displayName: "Alice Example", jobTitle: "Engineer", isVendor: false, prs: 10, activeDays: 8 },
              ],
            },
          ],
        },
        all: {
          daily: teamPrDaily(1, 6),
          windows: [
            {
              key: "30d",
              days: 30,
              startDay: "2026-10-05",
              endDay: "2026-11-03",
              distribution: { memberCount: 5, activeMemberCount: 5, totalPrs: 52, median: 10, mean: 10.4, max: 14, min: 6 },
              self: { alias: "alice", displayName: "Alice Example", prs: 10, rank: 4, percentile: 40 },
              members: [
                { alias: "alice", displayName: "Alice Example", jobTitle: "Engineer", isVendor: false, prs: 10, activeDays: 8 },
              ],
            },
          ],
        },
      },
    },
  ],
});

describe("LocalUsagePanel Team PR tab", () => {
  it("switches to the Team PR tab, updates scope/cohort/timeframe, and supports keyboard trend tooltips", async () => {
    await render({ ...sample, teamPr: sampleTeamPr() });

    expect(host.querySelector('[data-usage-primary-tabs] [data-usage-tab="overview"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("[data-team-pr-panel]")).toBeNull();

    const teamPrTab = host.querySelector<HTMLButtonElement>('[data-usage-primary-tabs] [data-usage-tab="team-pr"]')!;
    await act(async () => teamPrTab.click());

    expect(teamPrTab.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("#1 / 2");
    expect(host.querySelector('[data-team-pr-member="alice"]')?.getAttribute("data-team-pr-self")).toBe("true");
    expect(host.querySelector('[data-team-pr-member="v-carol"]')).toBeNull();

    const cohortButtons = [...host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Cohort"] button')];
    await act(async () => cohortButtons[1]!.click());
    expect(cohortButtons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-team-pr-member="v-carol"]')?.textContent).toContain("Vendor");
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("#2 / 3");

    const scopeSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Team scope"]')!;
    await act(async () => {
      scopeSelect.value = "level5:org-parent";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("52");

    await act(async () => {
      scopeSelect.value = "level6:team-alpha";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      cohortButtons[0]!.click();
    });
    const timeframe = host.querySelector<HTMLSelectElement>('select[aria-label="Timeframe"]')!;
    await act(async () => {
      timeframe.value = "7d";
      timeframe.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelectorAll("[data-team-pr-day]")).toHaveLength(7);

    const firstDay = host.querySelector<HTMLButtonElement>('[data-team-pr-day]')!;
    await act(async () => firstDay.focus());
    expect(host.querySelector('[data-team-pr-trend] [role="tooltip"]')?.textContent).toContain("2026-10-28");
    await act(async () => firstDay.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(host.querySelector('[data-team-pr-trend] [role="tooltip"]')?.textContent).toContain("2026-10-29");
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector('[data-team-pr-trend] [role="tooltip"]')).toBeNull();
  });

  it("shows unavailable state when Team PR is missing, fetches on demand, and refreshes via POST", async () => {
    calls.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/local-dashboard/usage") return withGithubUsageFixture(sample);
      if (path === "/api/local-dashboard/team-pr") {
        return {
          status: "unavailable",
          asOf: null,
          timeZone: "Asia/Shanghai",
          defaultScopeId: null,
          defaultCohort: "fte",
          scopes: [],
          unavailableReason: "not_configured",
          error: null,
        } satisfies LocalTeamPrSnapshot;
      }
      if (path === "/api/local-dashboard/team-pr/refresh" && init?.method === "POST") {
        return sampleTeamPr();
      }
      throw new Error(`Unexpected call: ${path}`);
    });

    await renderRaw(null, true);
    expect(calls.api).toHaveBeenCalledTimes(1);
    expect(calls.api.mock.calls[0]![0]).toBe("/api/local-dashboard/usage");

    await act(async () => host.querySelector<HTMLButtonElement>('[data-usage-tab="team-pr"]')!.click());
    expect(calls.api).toHaveBeenCalledWith("/api/local-dashboard/team-pr", expect.objectContaining({ background: true }));
    expect(host.querySelector("[data-team-pr-unavailable]")?.textContent).toContain("Team PR benchmark not configured");
    expect(host.querySelector("[data-team-pr-error]")).toBeNull();

    await act(async () => host.querySelector<HTMLButtonElement>("[data-team-pr-refresh]")!.click());
    expect(calls.api).toHaveBeenCalledWith("/api/local-dashboard/team-pr/refresh", expect.objectContaining({ method: "POST" }));
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("#1 / 2");

    calls.api.mockRejectedValueOnce(new Error("collector failed"));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-team-pr-refresh]")!.click());
    expect(host.querySelector("[data-team-pr-error]")?.textContent).toContain("collector failed");
  });
});
