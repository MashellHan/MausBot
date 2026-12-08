// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { UsageWindow } from "@/lib/local-usage-view";
import { UsageBreakdownPanel } from "./LocalUsageBreakdown";
import { UsageTeamPanel } from "./LocalUsageTeams";

const asOf = Date.UTC(2026, 10, 3, 8, 30);

function makeWindow(days: 1 | 7 | 30, startDay: string, endDay: string, patch: Partial<UsageWindow> = {}): UsageWindow {
  return {
    days,
    startDay,
    endDay,
    asOf,
    coverage: "ready",
    tokenCoverage: "ready",
    missingDays: [],
    unavailableTokenDays: [],
    prs: 1,
    knownPrs: 1,
    commits: 2,
    knownCommits: 2,
    newTokens: 80,
    cacheRead: 20,
    totalTokens: 100,
    comparison: {
      startDay: "2026-10-01",
      endDay: "2026-10-01",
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
    categories: {
      work: { prs: 1, knownPrs: 1, commits: 2, knownCommits: 2 },
      personal: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
      unclassified: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
    },
    repositories: {
      coverage: "ready",
      rows: [],
      unattributedPrs: 0,
      unattributedCommits: 0,
      sharedCommits: 0,
    },
    ...patch,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setLocale("en");
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setLocale("en");
});

describe("UsageTeamPanel", () => {
  it("switches 1/7/30d periods, expands team rows to show members, and renders unattributed and legacy unavailable splits cleanly", async () => {
    const windows: Record<"1" | "7" | "30", UsageWindow> = {
      "1": makeWindow(1, "2026-11-03", "2026-11-03", {
        totalTokens: 200,
        tokenCoverage: "ready",
        tokenDetails: {
          input: 100,
          output: 50,
          estimatedCost: { coverage: "ready", usd: 1.5 },
          models: { coverage: "ready", rows: [] },
          teams: {
            coverage: "ready",
            rows: [
              {
                teamId: "w1",
                teamName: "Research",
                totalTokens: 120,
                input: 60,
                output: 40,
                cacheRead: 20,
                estimatedCost: { coverage: "ready", usd: 1.2 },
                members: [
                  {
                    id: "p1",
                    name: "Lead",
                    totalTokens: 80,
                    input: 40,
                    output: 25,
                    cacheRead: 15,
                    estimatedCost: { coverage: "ready", usd: 0.9 },
                  },
                  {
                    id: "p2",
                    name: "Reviewer",
                    totalTokens: 40,
                    input: 20,
                    output: 15,
                    cacheRead: 5,
                    estimatedCost: { coverage: "ready", usd: 0.3 },
                  },
                ],
              },
            ],
            unattributed: {
              totalTokens: 80,
              input: 40,
              output: 10,
              cacheRead: 30,
              estimatedCost: { coverage: "ready", usd: 0.3 },
            },
          },
        },
      }),
      "7": makeWindow(7, "2026-10-28", "2026-11-03", {
        totalTokens: 500,
        tokenCoverage: "partial",
        tokenDetails: {
          input: null,
          output: null,
          estimatedCost: { coverage: "unavailable", usd: null },
          models: { coverage: "unavailable", rows: [] },
          teams: {
            coverage: "partial",
            rows: [
              {
                teamId: "w2",
                teamName: "Legacy Team",
                totalTokens: 300,
                input: null,
                output: null,
                cacheRead: null,
                estimatedCost: { coverage: "unavailable", usd: null },
                members: [],
              },
            ],
            unattributed: {
              totalTokens: 200,
              input: null,
              output: null,
              cacheRead: null,
              estimatedCost: { coverage: "unavailable", usd: null },
            },
          },
        },
      }),
      "30": makeWindow(30, "2026-10-05", "2026-11-03", {
        totalTokens: 0,
        tokenCoverage: "ready",
        tokenDetails: {
          input: 0,
          output: 0,
          estimatedCost: { coverage: "ready", usd: 0 },
          models: { coverage: "ready", rows: [] },
          teams: { coverage: "ready", rows: [] },
        },
      }),
    };

    await act(async () => root.render(createElement(UsageTeamPanel, { windows })));

    const section = host.querySelector('[data-usage-period="teams"]')!;
    expect([...section.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "Agent team",
      "Total tokens",
      "Cached input",
      "Fresh input",
      "Output",
      "Estimated cost (USD)",
    ]);

    const teamRow = section.querySelector<HTMLTableRowElement>('[data-usage-team-row="w1"]')!;
    expect([...teamRow.cells].map((cell) => cell.textContent)).toEqual([
      "Research",
      "120Share 60%",
      "20 (25%)",
      "60",
      "40",
      "$1.2080%80% of estimated cost",
    ]);

    const unattributedRow = section.querySelector<HTMLTableRowElement>("[data-usage-team-unattributed]")!;
    expect(unattributedRow.cells[0]?.textContent).toContain("Unattributed");
    expect(unattributedRow.cells[0]?.textContent).toContain("Main chat or non-Herdr-panel sessions");
    expect(unattributedRow.cells[1]?.textContent).toBe("80Share 40%");
    expect(unattributedRow.cells[5]?.textContent).toBe("$0.3020%20% of estimated cost");

    expect(section.querySelector('[data-usage-team-member="w1:p1"]')).toBeNull();
    const toggle = section.querySelector<HTMLButtonElement>('[data-usage-team-toggle="w1"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const member1 = section.querySelector<HTMLTableRowElement>('[data-usage-team-member="w1:p1"]')!;
    const member2 = section.querySelector<HTMLTableRowElement>('[data-usage-team-member="w1:p2"]')!;
    expect([...member1.cells].map((cell) => cell.textContent)).toEqual([
      "Lead",
      "80Share 40%",
      "15 (27.3%)",
      "40",
      "25",
      "$0.9060%60% of estimated cost",
    ]);
    expect(member2.cells[0]?.textContent).toBe("Reviewer");

    const tabs = [...section.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    await act(async () => tabs[1]!.click());
    const legacyRow = section.querySelector<HTMLTableRowElement>('[data-usage-team-row="w2"]')!;
    expect([...legacyRow.cells].map((cell) => cell.textContent)).toEqual([
      "Legacy Team",
      "300Share 60%",
      "—",
      "—",
      "—",
      "Unavailable",
    ]);
    const legacyUnattributed = section.querySelector<HTMLTableRowElement>("[data-usage-team-unattributed]")!;
    expect(legacyUnattributed.cells[2]?.textContent).toBe("—");
    expect(legacyUnattributed.cells[5]?.textContent).toBe("Unavailable");

    await act(async () => tabs[2]!.click());
    expect(section.textContent).toContain("No agent team usage recorded in this period.");
  });

  it("renders partial estimatedCost coverage with lower-bound cost share", async () => {
    const partialWindow = makeWindow(1, "2026-11-03", "2026-11-03", {
      totalTokens: 200,
      tokenCoverage: "ready",
      tokenDetails: {
        input: 100,
        output: 50,
        estimatedCost: { coverage: "partial", usd: 1.0 },
        models: { coverage: "ready", rows: [] },
        teams: {
          coverage: "partial",
          rows: [
            {
              teamId: "w1",
              teamName: "Research",
              totalTokens: 150,
              input: 80,
              output: 40,
              cacheRead: 30,
              estimatedCost: { coverage: "partial", usd: 0.75 },
              members: [],
            },
          ],
          unattributed: {
            totalTokens: 50,
            input: 20,
            output: 10,
            cacheRead: 20,
            estimatedCost: { coverage: "ready", usd: 0.25 },
          },
        },
      },
    });
    const windows = { "1": partialWindow, "7": partialWindow, "30": partialWindow };

    await act(async () => root.render(createElement(UsageTeamPanel, { windows })));
    const section = host.querySelector('[data-usage-period="teams"]')!;
    const teamRow = section.querySelector<HTMLTableRowElement>('[data-usage-team-row="w1"]')!;
    const costCell = teamRow.cells[5]!;
    expect(costCell.querySelector("[data-usage-cost-amount]")?.getAttribute("title")).toBe("Partial coverage");
    expect(costCell.querySelector("[data-usage-cost-share]")?.getAttribute("title")).toBe("75% of recorded estimated cost");
  });
});

describe("UsageBreakdownPanel", () => {
  it("switches across Model usage, Agent type usage, and Agent team with shared 1/7/30d period and team expansion", async () => {
    const windows: Record<"1" | "7" | "30", UsageWindow> = {
      "1": makeWindow(1, "2026-11-03", "2026-11-03", {
        totalTokens: 200,
        tokenCoverage: "ready",
        tokenDetails: {
          input: 100,
          output: 50,
          estimatedCost: { coverage: "partial", usd: 1.0 },
          models: {
            coverage: "ready",
            rows: [
              { model: "gpt-6.2-sol", totalTokens: 200, input: 100, output: 50, cacheRead: 50, estimatedCost: { coverage: "ready", usd: 1.0 } },
            ],
          },
          agentTypes: {
            coverage: "partial",
            rows: [
              { agentType: "freehand", totalTokens: 120, input: 60, output: 30, cacheRead: 30, estimatedCost: { coverage: "ready", usd: 0.7 } },
              { agentType: "pi", totalTokens: 50, input: 25, output: 15, cacheRead: 10, estimatedCost: { coverage: "partial", usd: 0.3 } },
              { agentType: "claude", totalTokens: 30, input: 15, output: 5, cacheRead: 10, estimatedCost: { coverage: "unavailable", usd: null } },
            ],
          },
          teams: {
            coverage: "ready",
            rows: [
              {
                teamId: "w1",
                teamName: "Research",
                totalTokens: 140,
                input: 70,
                output: 40,
                cacheRead: 30,
                estimatedCost: { coverage: "ready", usd: 0.8 },
                members: [
                  { id: "p1", name: "Lead", totalTokens: 140, input: 70, output: 40, cacheRead: 30, estimatedCost: { coverage: "ready", usd: 0.8 } },
                ],
              },
            ],
          },
        },
      }),
      "7": makeWindow(7, "2026-10-28", "2026-11-03", {
        totalTokens: 500,
        tokenCoverage: "partial",
        tokenDetails: {
          input: 300,
          output: 100,
          estimatedCost: { coverage: "unavailable", usd: null },
          models: { coverage: "unavailable", rows: [] },
          agentTypes: { coverage: "unavailable", rows: [] },
          teams: { coverage: "unavailable", rows: [] },
        },
      }),
      "30": makeWindow(30, "2026-10-05", "2026-11-03", {
        totalTokens: 0,
        tokenCoverage: "ready",
        tokenDetails: {
          input: 0,
          output: 0,
          estimatedCost: { coverage: "ready", usd: 0 },
          models: { coverage: "ready", rows: [] },
          agentTypes: { coverage: "ready", rows: [] },
          teams: { coverage: "ready", rows: [] },
        },
      }),
    };

    await act(async () => root.render(createElement(UsageBreakdownPanel, { windows })));
    const section = host.querySelector('[data-usage-period="breakdown"]')!;
    const breakdownTabs = [...section.querySelectorAll<HTMLButtonElement>('[data-usage-breakdown-tabs] [role="tab"]')];
    const periodTabs = [...section.querySelectorAll<HTMLButtonElement>('[data-usage-period-tabs] [role="tab"]')];

    expect(breakdownTabs.map((tab) => tab.textContent)).toEqual(["Model usage", "Agent type usage", "Agent team"]);
    expect(breakdownTabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(section.querySelector("[data-usage-model-table]")?.textContent).toContain("gpt-6.2-sol");

    await act(async () => breakdownTabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(document.activeElement).toBe(breakdownTabs[1]);
    expect(breakdownTabs[1]!.getAttribute("aria-selected")).toBe("true");
    const agentRows = [...section.querySelectorAll<HTMLTableRowElement>("[data-usage-agent-type-table] tbody tr")];
    expect(agentRows.map((row) => row.cells[0]?.textContent)).toEqual(["Freehand", "Pi", "Claude"]);
    expect(agentRows[0]!.cells[1]?.textContent).toBe("120Share 60%");
    expect(agentRows[0]!.cells[2]?.textContent).toBe("30 (33.3%)");
    expect(agentRows[0]!.cells[5]?.querySelector("[data-usage-cost-share]")?.getAttribute("title")).toBe("70% of recorded estimated cost");
    expect(agentRows[1]!.cells[5]?.querySelector("[data-usage-cost-amount]")?.getAttribute("title")).toBe("Partial coverage");
    expect(agentRows[2]!.cells[5]?.textContent).toBe("Unavailable");

    await act(async () => breakdownTabs[2]!.click());
    expect(breakdownTabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(section.querySelector('[data-usage-team-row="w1"]')?.textContent).toContain("Research");
    await act(async () => section.querySelector<HTMLButtonElement>('[data-usage-team-toggle="w1"]')!.click());
    expect(section.querySelector('[data-usage-team-member="w1:p1"]')?.textContent).toContain("Lead");

    await act(async () => periodTabs[1]!.click());
    expect(periodTabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(section.textContent).toContain("Agent team usage is unavailable for this period.");

    await act(async () => breakdownTabs[1]!.click());
    expect(periodTabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(section.textContent).toContain("Agent type usage is unavailable for this period.");

    await act(async () => periodTabs[2]!.click());
    expect(section.textContent).toContain("No agent type usage recorded in this period.");
  });
});
