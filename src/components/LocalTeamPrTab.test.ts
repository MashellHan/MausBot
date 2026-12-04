// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import type {
  LocalTeamPrDailyPoint,
  LocalTeamPrScopeData,
  LocalTeamPrSnapshot,
  LocalTeamPrWindowSummary,
} from "../../shared/local-dashboard";
import { LocalTeamPrTab } from "./LocalTeamPrTab";

function makeWindow(overrides: Partial<LocalTeamPrWindowSummary> = {}): LocalTeamPrWindowSummary {
  return {
    key: "30d",
    days: 30,
    startDay: "2026-11-05",
    endDay: "2026-12-04",
    distribution: {
      memberCount: 5,
      activeMemberCount: 4,
      totalPrs: 42,
      median: 8,
      mean: 8.4,
      max: 15,
      min: 2,
    },
    self: {
      alias: "alice",
      displayName: "Alice Lin",
      prs: 12,
      rank: 2,
      percentile: 80,
    },
    members: [
      { alias: "bob", displayName: "Bob Chen", jobTitle: "Principal Engineer", isVendor: false, prs: 15, activeDays: 14 },
      { alias: "ALICE", displayName: "Alice Lin", jobTitle: "Senior Engineer", isVendor: false, prs: 12, activeDays: 11 },
      { alias: "v-carol", displayName: "Carol Wu", jobTitle: null, isVendor: true, prs: 6, activeDays: 5 },
    ],
    ...overrides,
  };
}

function makeDaily(): LocalTeamPrDailyPoint[] {
  return [
    { day: "2026-11-04", selfPrs: 9, totalPrs: 99, activeMemberCount: 5, median: 9, mean: 9, max: 20, min: 1 },
    { day: "2026-12-02", selfPrs: 0, totalPrs: 6, activeMemberCount: 2, median: 0, mean: 1.2, max: 3, min: 0 },
    { day: "2026-12-03", selfPrs: 2, totalPrs: 11, activeMemberCount: 3, median: 2, mean: 2.2, max: 5, min: 0 },
    { day: "2026-12-04", selfPrs: 4, totalPrs: 18, activeMemberCount: 4, median: 3.5, mean: 3.6, max: 6, min: 1 },
  ];
}

function makeScope(id: string, label: string, overrides?: Partial<LocalTeamPrScopeData>): LocalTeamPrScopeData {
  const fte30 = makeWindow();
  const fte7 = makeWindow({
    key: "7d",
    days: 7,
    startDay: "2026-11-28",
    endDay: "2026-12-04",
    distribution: { memberCount: 5, activeMemberCount: 3, totalPrs: 19, median: 4, mean: 3.8, max: 7, min: 0 },
    self: { alias: "alice", displayName: "Alice Lin", prs: 6, rank: 1, percentile: 100 },
    members: [
      { alias: "alice", displayName: "Alice Lin", jobTitle: "Senior Engineer", isVendor: false, prs: 6, activeDays: 3 },
      { alias: "bob", displayName: "Bob Chen", jobTitle: "Principal Engineer", isVendor: false, prs: 5, activeDays: 3 },
    ],
  });
  const all30 = makeWindow({
    key: "30d",
    distribution: { memberCount: 8, activeMemberCount: 6, totalPrs: 60, median: 7, mean: 7.5, max: 15, min: 0 },
    self: { alias: "alice", displayName: "Alice Lin", prs: 12, rank: null, percentile: null },
  });
  return {
    id,
    label,
    levelField: "org",
    cohorts: {
      fte: { daily: makeDaily(), windows: [fte7, fte30] },
      all: { daily: makeDaily(), windows: [all30] },
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<LocalTeamPrSnapshot> = {}): LocalTeamPrSnapshot {
  return {
    status: "ready",
    asOf: Date.parse("2026-12-04T08:30:00Z"),
    timeZone: "Asia/Shanghai",
    defaultScopeId: "team-b",
    defaultCohort: "fte",
    scopes: [
      makeScope("team-a", "Team Alpha", {
        cohorts: {
          fte: {
            daily: makeDaily(),
            windows: [makeWindow({
              key: "30d",
              distribution: { memberCount: 3, activeMemberCount: 3, totalPrs: 21, median: 7, mean: 7, max: 9, min: 5 },
              self: { alias: "alice", displayName: "Alice Lin", prs: 7, rank: 2, percentile: 50 },
              members: [{ alias: "alice", displayName: "Alice Lin", jobTitle: "Engineer", isVendor: false, prs: 7, activeDays: 6 }],
            })],
          },
          all: { daily: makeDaily(), windows: [makeWindow()] },
        },
      }),
      makeScope("team-b", "Team Beta"),
    ],
    ...overrides,
  };
}

describe("LocalTeamPrTab", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await loadLocale("en");
    setLocale("en");
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  async function render(props: Parameters<typeof LocalTeamPrTab>[0]) {
    await act(async () => {
      root.render(createElement(LocalTeamPrTab, props));
    });
  }

  it("renders loading, unavailable, stale badge, and error/not_configured alert states", async () => {
    await render({ snapshot: null, loading: true });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("computer.usage.loading"));
    expect(host.querySelector("[data-team-pr-error]")).toBeNull();

    // Unavailable snapshot with `not_configured` suppresses error banner.
    await render({
      snapshot: makeSnapshot({ status: "unavailable", asOf: null, scopes: [], error: "not_configured", unavailableReason: "not_configured" }),
      loading: false,
    });
    expect(host.querySelector("[data-team-pr-unavailable]")?.textContent).toContain(t("computer.usage.teamPr.unavailableTitle"));
    expect(host.querySelector("[data-team-pr-error]")).toBeNull();
    expect(host.textContent).toContain("—");

    // Stale snapshot with explicit refreshError displays both partial badge and alert banner.
    const onRefresh = vi.fn();
    await render({
      snapshot: makeSnapshot({ status: "stale", error: "backend stale" }),
      refreshing: true,
      refreshError: "timeout reaching ADO",
      onRefresh,
    });
    expect(host.textContent).toContain(t("computer.usage.coverage.partial"));
    expect(host.querySelector('[role="alert"][data-team-pr-error]')?.textContent).toContain("timeout reaching ADO");

    const refreshBtn = host.querySelector<HTMLButtonElement>("[data-team-pr-refresh]")!;
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.textContent).toContain(t("computer.usage.teamPr.refreshing"));

    // Enabled refresh triggers onRefresh callback.
    await render({
      snapshot: makeSnapshot({ status: "ready", unavailableReason: "cache expired" }),
      refreshing: false,
      onRefresh,
    });
    expect(host.querySelector("[data-team-pr-error]")?.textContent).toContain("cache expired");
    const readyRefreshBtn = host.querySelector<HTMLButtonElement>("[data-team-pr-refresh]")!;
    expect(readyRefreshBtn.disabled).toBe(false);
    await act(async () => { readyRefreshBtn.click(); });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("renders default scope summary, leaderboard self/vendor/null-title rows, and daily table ordered newest-first", async () => {
    await render({ snapshot: makeSnapshot() });

    const scopeSelect = host.querySelector<HTMLSelectElement>(`select[aria-label="${t("computer.usage.teamPr.scope")}"]`)!;
    expect(scopeSelect.value).toBe("team-b");

    const summary = host.querySelector("[data-team-pr-summary]")!;
    expect(summary.textContent).toContain("12");
    expect(summary.textContent).toContain("alice");
    expect(summary.textContent).toContain("#2 / 5");
    expect(summary.textContent).toContain("42");

    // Self row is matched case-insensitively (`ALICE` vs `alice`), vendor gets badge, null jobTitle renders `—`.
    const selfRow = host.querySelector('[data-team-pr-member="ALICE"]');
    expect(selfRow?.getAttribute("data-team-pr-self")).toBe("true");
    const vendorRow = host.querySelector('[data-team-pr-member="v-carol"]');
    expect(vendorRow?.textContent).toContain(t("computer.usage.teamPr.vendorBadge"));
    expect(vendorRow?.textContent).toContain("—");

    // Out-of-window day (2026-11-04) is excluded and daily table lists dates newest-first.
    const dailyRows = [...host.querySelectorAll("[data-team-pr-daily] tbody tr")];
    expect(dailyRows.map((row) => row.querySelector("td")?.textContent)).toEqual([
      "2026-12-04",
      "2026-12-03",
      "2026-12-02",
    ]);
  });

  it("switches scope, cohort (including null rank/percentile fallback), and timeframe window", async () => {
    await render({ snapshot: makeSnapshot() });

    const scopeSelect = host.querySelector<HTMLSelectElement>(`select[aria-label="${t("computer.usage.teamPr.scope")}"]`)!;
    await act(async () => {
      scopeSelect.value = "team-a";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("21");

    // Switch back to team-b and change timeframe to 7d.
    await act(async () => {
      scopeSelect.value = "team-b";
      scopeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const windowSelect = host.querySelector<HTMLSelectElement>(`select[aria-label="${t("computer.usage.teamPr.timeframe")}"]`)!;
    await act(async () => {
      windowSelect.value = "7d";
      windowSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("19");
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("#1 / 5");

    // Switch cohort to "all", which has only a 30d window and null rank/percentile.
    const cohortGroup = host.querySelector(`[role="group"][aria-label="${t("computer.usage.teamPr.cohort")}"]`)!;
    const allBtn = [...cohortGroup.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === t("computer.usage.teamPr.cohort.all"))!;
    await act(async () => { allBtn.click(); });
    expect(allBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain("60");
    expect(host.querySelector("[data-team-pr-summary]")?.textContent).toContain(t("computer.usage.teamPr.notInCohort"));
  });

  it("supports roving tabindex, hover/focus tooltip, and Arrow/Home/End/Escape keys on daily trend bars", async () => {
    await render({ snapshot: makeSnapshot() });

    const dayButtons = [...host.querySelectorAll<HTMLButtonElement>("[data-team-pr-day]")];
    expect(dayButtons.map((btn) => btn.dataset.teamPrDay)).toEqual(["2026-12-02", "2026-12-03", "2026-12-04"]);
    expect(dayButtons[0]!.tabIndex).toBe(0);
    expect(dayButtons[1]!.tabIndex).toBe(-1);

    // Focus opens tooltip and updates roving tabIndex.
    await act(async () => { dayButtons[0]!.focus(); });
    const tooltip = host.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("2026-12-02");
    expect(dayButtons[0]!.getAttribute("aria-describedby")).toBe(tooltip?.id);

    // ArrowRight moves focus to next day, End jumps to last, Home jumps to first, ArrowLeft wraps.
    await act(async () => {
      dayButtons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(dayButtons[1]);
    expect(dayButtons[1]!.tabIndex).toBe(0);

    await act(async () => {
      dayButtons[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(dayButtons[2]);

    await act(async () => {
      dayButtons[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(dayButtons[0]);

    await act(async () => {
      dayButtons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(dayButtons[2]);
    expect(host.querySelector('[role="tooltip"]')?.textContent).toContain("2026-12-04");

    // Escape dismisses tooltip cleanly.
    await act(async () => {
      dayButtons[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('[role="tooltip"]')).toBeNull();

    // Hover opens tooltip and mouseleave closes when not focused.
    await act(async () => { dayButtons[2]!.blur(); });
    await act(async () => {
      dayButtons[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(host.querySelector('[role="tooltip"]')?.textContent).toContain("2026-12-03");
    await act(async () => {
      dayButtons[1]!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
  });
});
