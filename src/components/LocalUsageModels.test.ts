// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalUsageEstimatedCost } from "../../shared/local-dashboard";
import type { UsageWindow } from "@/lib/local-usage-view";
import { setLocale } from "@/lib/i18n";
import {
  CostAmount,
  ShareBar,
  UsageAgentTypeTable,
  UsageModelPanel,
  UsageModelTable,
  usableCost,
} from "./LocalUsageModels";

let host: HTMLDivElement;
let root: Root;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const render = async (node: ReturnType<typeof createElement>) => {
  await act(async () => root.render(node));
};

function makeWindow(patch: Partial<UsageWindow> = {}): UsageWindow {
  return {
    days: 1,
    startDay: "2026-11-03",
    endDay: "2026-11-03",
    asOf: Date.UTC(2026, 10, 3, 8, 30),
    coverage: "ready",
    tokenCoverage: "ready",
    missingDays: [],
    unavailableTokenDays: [],
    prs: 0,
    knownPrs: 0,
    commits: 0,
    knownCommits: 0,
    newTokens: 100,
    cacheRead: 20,
    totalTokens: 120,
    comparison: {
      startDay: "2026-11-02",
      endDay: "2026-11-02",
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
      work: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
      personal: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
      unclassified: { prs: 0, knownPrs: 0, commits: 0, knownCommits: 0 },
    },
    repositories: {
      sharedCommits: 0,
      coverage: "ready",
      rows: [],
      unattributedPrs: 0,
      unattributedCommits: 0,
    },
    ...patch,
  };
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  setLocale("en");
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("usableCost & CostAmount", () => {
  it("validates usableCost boundaries for unavailable, non-finite, negative, zero, and positive estimates", () => {
    expect(usableCost(undefined)).toBeNull();
    expect(usableCost({ coverage: "unavailable", usd: null })).toBeNull();
    expect(usableCost({ coverage: "unavailable", usd: 1.5 })).toBeNull();
    expect(usableCost({ coverage: "ready", usd: Number.NaN })).toBeNull();
    expect(usableCost({ coverage: "ready", usd: Number.POSITIVE_INFINITY })).toBeNull();
    expect(usableCost({ coverage: "ready", usd: -0.01 })).toBeNull();
    expect(usableCost({ coverage: "ready", usd: 0 })).toBe(0);
    expect(usableCost({ coverage: "partial", usd: 0.42 })).toBe(0.42);
  });

  it("formats unavailable, zero, sub-mill, ready, and floored partial USD bounds with accessibility hints", async () => {
    const cases: Array<{ estimate?: LocalUsageEstimatedCost; text: string; priced: boolean; partial: boolean }> = [
      { estimate: undefined, text: "Unavailable", priced: false, partial: false },
      { estimate: { coverage: "unavailable", usd: 1.2 }, text: "Unavailable", priced: false, partial: false },
      { estimate: { coverage: "ready", usd: 0 }, text: "$0.00", priced: true, partial: false },
      { estimate: { coverage: "partial", usd: 0 }, text: "$0.00 priced · Partial", priced: true, partial: true },
      { estimate: { coverage: "ready", usd: 0.0004 }, text: "<$0.001", priced: true, partial: false },
      { estimate: { coverage: "partial", usd: 0.0009 }, text: "<$0.001 priced · Partial", priced: true, partial: true },
      { estimate: { coverage: "ready", usd: 0.0056 }, text: "$0.006", priced: true, partial: false },
      { estimate: { coverage: "partial", usd: 0.0099 }, text: "$0.009", priced: true, partial: true },
      { estimate: { coverage: "ready", usd: 1.239 }, text: "$1.24", priced: true, partial: false },
      { estimate: { coverage: "partial", usd: 1.239 }, text: "$1.23", priced: true, partial: true },
    ];

    await render(createElement("div", {}, ...cases.map((c, i) =>
      createElement(CostAmount, { key: i, estimate: c.estimate, className: "custom-cost" }),
    )));

    const nodes = [...host.querySelectorAll<HTMLSpanElement>("[data-usage-cost-amount]")];
    expect(nodes).toHaveLength(cases.length);
    for (const [index, entry] of cases.entries()) {
      const node = nodes[index]!;
      expect(node.textContent).toBe(entry.text);
      expect(node.className).toContain(entry.priced ? "text-warning" : "text-ink-secondary");
      expect(node.className).toContain("custom-cost");
      expect(node.getAttribute("title")).toBe(entry.partial ? "Partial coverage" : null);
      expect(node.getAttribute("aria-description")).toBe(entry.partial ? "Partial coverage" : null);
    }

    setLocale("zh");
    await render(createElement(CostAmount, { estimate: { coverage: "partial", usd: 0.0005 } }));
    const zhNode = host.querySelector("[data-usage-cost-amount]")!;
    expect(zhNode.textContent).toBe("已计价 低于 US$0.001 · 部分覆盖");
    expect(zhNode.getAttribute("title")).toBe("部分覆盖");
  });

  it("renders ShareBar width proportional to share", async () => {
    await render(createElement("div", {}, createElement(ShareBar, { share: 0.25 }), createElement(ShareBar, { share: 1 })));
    const bars = [...host.querySelectorAll<HTMLDivElement>("[aria-hidden='true'] > div")];
    expect(bars.map((bar) => bar.style.width)).toEqual(["25%", "100%"]);
  });
});

describe("UsageModelTable & UsageAgentTypeTable", () => {
  it("distinguishes empty ready periods from unavailable periods", async () => {
    const emptyReady = makeWindow({
      totalTokens: 0,
      newTokens: 0,
      cacheRead: 0,
      tokenDetails: {
        input: 0,
        output: 0,
        estimatedCost: { coverage: "ready", usd: 0 },
        models: { coverage: "ready", rows: [] },
        agentTypes: { coverage: "ready", rows: [] },
      },
    });
    await render(createElement("div", {}, createElement(UsageModelTable, { window: emptyReady }), createElement(UsageAgentTypeTable, { window: emptyReady })));
    expect(host.textContent).toContain("No model usage recorded in this period.");
    expect(host.textContent).toContain("No agent type usage recorded in this period.");

    const unavailableWithRows = makeWindow({
      totalTokens: 100,
      tokenDetails: {
        input: 80,
        output: 20,
        estimatedCost: { coverage: "unavailable", usd: null },
        models: {
          coverage: "unavailable",
          rows: [{ model: "hidden", totalTokens: 100, input: 80, output: 20, cacheRead: 0, estimatedCost: { coverage: "unavailable", usd: null } }],
        },
        agentTypes: {
          coverage: "unavailable",
          rows: [{ agentType: "agy", totalTokens: 100, input: 80, output: 20, cacheRead: 0, estimatedCost: { coverage: "unavailable", usd: null } }],
        },
      },
    });
    await render(createElement("div", {}, createElement(UsageModelTable, { window: unavailableWithRows }), createElement(UsageAgentTypeTable, { window: unavailableWithRows })));
    expect(host.textContent).toContain("Model usage is unavailable for this period.");
    expect(host.textContent).toContain("Agent type usage is unavailable for this period.");
    expect(host.querySelector("table")).toBeNull();
  });

  it("sorts rows, formats agent labels, renders ShareBars, and guards cost share reconciliation", async () => {
    const readyWindow = makeWindow({
      totalTokens: 250,
      tokenCoverage: "ready",
      tokenDetails: {
        input: 120,
        output: 90,
        estimatedCost: { coverage: "ready", usd: 1.0 },
        models: {
          coverage: "ready",
          rows: [
            { model: "zeta-model", totalTokens: 100, input: 60, output: 20, cacheRead: 20, estimatedCost: { coverage: "ready", usd: 0.65 } },
            { model: "alpha-model", totalTokens: 100, input: 60, output: 40, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 0.25 } },
            { model: "output-only", totalTokens: 50, input: 0, output: 50, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 0.1 } },
          ],
        },
        agentTypes: {
          coverage: "partial",
          rows: [
            { agentType: "custom-runner", totalTokens: 50, input: 50, output: 0, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 0.2 } },
            { agentType: "agy", totalTokens: 150, input: 70, output: 40, cacheRead: 40, estimatedCost: { coverage: "partial", usd: 0.8 } },
          ],
        },
      },
    });

    await render(createElement("div", {}, createElement(UsageModelTable, { window: readyWindow }), createElement(UsageAgentTypeTable, { window: readyWindow })));

    const modelRows = [...host.querySelectorAll<HTMLTableRowElement>("[data-usage-model-table] tbody tr")];
    // Tie on totalTokens (100 === 100) breaks alphabetically: alpha-model before zeta-model
    expect(modelRows.map((r) => r.querySelector("th")?.textContent)).toEqual(["alpha-model", "zeta-model", "output-only"]);
    expect(modelRows[0]!.querySelector("[data-usage-cache-rate]")?.textContent).toBe(" (0%)");
    expect(modelRows[1]!.querySelector("[data-usage-cache-rate]")?.textContent).toBe(" (25%)");
    expect(modelRows[2]!.querySelector("[data-usage-cache-rate]")).toBeNull();
    expect(modelRows[0]!.querySelector("[data-usage-cost-share]")?.getAttribute("title")).toBe("25% of estimated cost");
    expect(modelRows[1]!.querySelector("[data-usage-cost-share]")?.getAttribute("title")).toBe("65% of estimated cost");

    const agentRegion = host.querySelector("[data-usage-agent-type-table-region]")!;
    expect(agentRegion.querySelector("caption")?.textContent).toContain("Agent type breakdown is incomplete.");
    const agentRows = [...agentRegion.querySelectorAll<HTMLTableRowElement>("[data-usage-agent-type-table] tbody tr")];
    expect(agentRows.map((r) => r.querySelector("th")?.textContent)).toEqual(["Antigravity", "custom-runner"]);
    // Ready top-level estimate with a partial agent row suppresses cost share due to mismatched scope
    expect(agentRegion.querySelector("[data-usage-cost-share]")).toBeNull();

    // Unavailable tokenCoverage or row exceeding window total suppresses token share bar
    const mismatchedTokens = makeWindow({
      totalTokens: 50,
      tokenCoverage: "unavailable",
      tokenDetails: readyWindow.tokenDetails,
    });
    await render(createElement(UsageModelTable, { window: mismatchedTokens }));
    expect(host.querySelectorAll("[data-usage-model-share]")[0]?.textContent).toBe("Share unavailable");
  });
});

describe("UsageModelPanel", () => {
  it("switches 1d/7d/30d periods, toggles disclosure, and opens the cost hint", async () => {
    const windows = {
      "1": makeWindow({
        days: 1,
        startDay: "2026-11-03",
        endDay: "2026-11-03",
        totalTokens: 100,
        tokenDetails: {
          input: 80,
          output: 20,
          estimatedCost: { coverage: "ready", usd: 0.5 },
          models: {
            coverage: "ready",
            rows: [{ model: "day-model", totalTokens: 100, input: 80, output: 20, cacheRead: 0, estimatedCost: { coverage: "ready", usd: 0.5 } }],
          },
        },
      }),
      "7": makeWindow({
        days: 7,
        startDay: "2026-10-28",
        endDay: "2026-11-03",
        totalTokens: 0,
        tokenDetails: { input: 0, output: 0, estimatedCost: { coverage: "ready", usd: 0 }, models: { coverage: "ready", rows: [] } },
      }),
      "30": makeWindow({
        days: 30,
        startDay: "2026-10-05",
        endDay: "2026-11-03",
        tokenCoverage: "unavailable",
        totalTokens: null,
        tokenDetails: { input: 0, output: 0, estimatedCost: { coverage: "unavailable", usd: null }, models: { coverage: "unavailable", rows: [] } },
      }),
    };

    await render(createElement(UsageModelPanel, { windows }));
    const section = host.querySelector<HTMLElement>('[data-usage-period="models"]')!;
    const tabs = [...section.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    expect(section.textContent).toContain("day-model");

    await act(async () => tabs[1]!.click());
    expect(section.textContent).toContain("No model usage recorded in this period.");

    await act(async () => tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(section.textContent).toContain("Model usage is unavailable for this period.");

    await act(async () => section.querySelector<HTMLButtonElement>("[data-info-hint]")!.click());
    expect(document.querySelector("[data-info-hint-content]")?.textContent).toContain("Estimates use current standard list prices");

    const toggle = section.querySelector<HTMLButtonElement>("h3 button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(section.querySelector('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(true);
  });
});
