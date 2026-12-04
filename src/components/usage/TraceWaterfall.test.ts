// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { formatDuration } from "@/lib/usage-trace";
import { BotEditorStore, initialState, reducer, type Action, type AppState, type Bot, type InstanceInfo } from "@/state/store";
import type { TraceDetail, TraceGroup, TraceRootSummary, TraceStep, TraceTool, TraceTurn } from "../../../shared/usage-trace";
import { SettingsLook } from "../SettingsPrimitives";
import { labelPlace, LiveBadge, modelName, StatStrip, totalsStats, TraceWaterfall } from "./TraceWaterfall";

vi.mock("../bot-settings/useBotApps", () => ({
  loadAppCards: vi.fn(async () => new Map([["slack", { logo: null, domain: "slack.com", label: "Slack" }]])),
}));

function makeInstance(overrides: Partial<InstanceInfo> = {}): InstanceInfo {
  return {
    instanceId: "inst-1",
    driverKind: "codex",
    displayName: "Codex",
    snapshot: { state: "available" },
    models: {
      default: "gpt-5",
      options: [{ id: "gpt-5", label: "GPT-5" }],
    },
    ...overrides,
  };
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "th-1",
    name: "Renamed Planner",
    title: "",
    description: "",
    color: "blue",
    notifications: true,
    unread: false,
    messages: [],
    modelSelection: { instanceId: "inst-1", model: "gpt-5" },
    ...overrides,
  };
}

function makeRoot(overrides: Partial<TraceRootSummary> = {}): TraceRootSummary {
  return {
    id: "trace-1",
    title: "Investigate flaky test",
    source: "person",
    startedAt: 1_000,
    endedAt: 11_000,
    running: false,
    timed: true,
    bots: [{ id: "bot-1", name: "Booked Planner" }],
    usageStatus: "complete",
    durationMs: 10_000,
    costUsd: 0.042,
    tokens: 3_500,
    input: 2_000,
    cachedInput: 500,
    output: 1_000,
    steps: 2,
    tools: 3,
    errors: 0,
    ...overrides,
  };
}

function makeStep(overrides: Partial<TraceStep> = {}): TraceStep {
  return {
    kind: "step",
    id: "step-1",
    startedAt: 1_000,
    endedAt: 4_000,
    tokens: { input: 1_200, cachedInput: 200, cacheWrite: 100, output: 400, reasoning: 150 },
    contextTokens: 8_000,
    contextWindow: 128_000,
    costUsd: 0.025,
    ...overrides,
  };
}

function makeTool(overrides: Partial<TraceTool> = {}): TraceTool {
  return {
    kind: "tool",
    id: "tool-1",
    name: "read_file",
    icon: "files",
    detail: "src/app.ts",
    startedAt: 4_000,
    endedAt: 5_500,
    status: "ok",
    timedBy: "omb",
    ...overrides,
  };
}

function makeGroup(overrides: Partial<TraceGroup> = {}): TraceGroup {
  return {
    kind: "group",
    id: "group-1",
    icon: "files",
    name: "read_file",
    count: 2,
    errors: 0,
    startedAt: 4_000,
    endedAt: 7_000,
    children: [
      makeTool({ id: "tool-g1", startedAt: 4_000, endedAt: 5_200, detail: "a.ts" }),
      makeTool({ id: "tool-g2", startedAt: 5_200, endedAt: 7_000, detail: "b.ts" }),
    ],
    ...overrides,
  };
}

function makeTurn(overrides: Partial<TraceTurn> = {}): TraceTurn {
  return {
    kind: "turn",
    id: "turn-1",
    threadId: "th-1",
    botId: "bot-1",
    botName: "Booked Planner",
    model: "gpt-5",
    driverKind: "codex",
    startedAt: 1_000,
    endedAt: 11_000,
    timed: true,
    status: "ok",
    costUsd: 0.042,
    tokens: { input: 2_000, cachedInput: 500, output: 1_000 },
    usageStatus: "complete",
    children: [
      makeStep({ id: "step-1", startedAt: 1_000, endedAt: 4_000, costUsd: 0.03 }),
      makeGroup({ id: "group-1", startedAt: 4_000, endedAt: 7_000 }),
      makeTool({ id: "tool-slow", name: "run_command", icon: "terminal", detail: "pnpm test", startedAt: 7_000, endedAt: 11_000 }),
    ],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let state: AppState;

function renderWithStore(element: ReactNode) {
  const dispatch = (action: Action) => {
    state = reducer(state, action);
  };
  flushSync(() =>
    root.render(
      createElement(BotEditorStore, {
        value: {
          state,
          dispatch,
          flushBotPatches: async () => null,
          refreshInstances: async () => {},
          refreshModels: async () => {},
        },
        children: element,
      }),
    ),
  );
}

beforeEach(() => {
  setLocale("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  state = {
    ...initialState,
    bots: [makeBot()],
    instances: [makeInstance()],
  };
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLocale("en");
});

describe("TraceWaterfall pure helpers", () => {
  it("resolves modelName with driverKind preference, cross-driver fallback, and raw id fallback", () => {
    const instances = [
      makeInstance({
        instanceId: "inst-claude",
        driverKind: "claude",
        models: { default: "shared", options: [{ id: "shared", label: "Claude Shared" }] },
      }),
      makeInstance({
        instanceId: "inst-codex",
        driverKind: "codex",
        models: { default: "shared", options: [{ id: "shared", label: "Codex Shared" }] },
      }),
    ];

    expect(modelName("shared", instances, "codex")).toBe("Codex Shared");
    expect(modelName("shared", instances, "pi")).toBe("Claude Shared");
    expect(modelName("shared", instances)).toBe("Claude Shared");
    expect(modelName("unknown-model", instances, "codex")).toBe("unknown-model");
  });

  it("places bar labels after, before, or inside based on remaining track room", () => {
    expect(labelPlace(0, 40, 100, 600)).toBe("after");
    expect(labelPlace(50, 95, 100, 600)).toBe("before");
    expect(labelPlace(5, 95, 100, 600)).toBe("inside");
    expect(labelPlace(10, 80, 108, 600)).toBe("after");
    expect(labelPlace(10, 80, 109, 600)).toBe("inside");
  });

  it("formats totalsStats for complete, partial/unavailable, zero-token, and error states", () => {
    const complete = totalsStats(makeRoot({ durationMs: 0, costUsd: null, tokens: 0, errors: 0 }), "Duration");
    expect(complete[0]).toEqual({ label: "Duration", value: "0ms" });
    expect(complete[1]).toEqual({ label: t("trace.stat.cost"), value: "—" });
    expect(complete[2]?.value).toBe("0");
    expect(complete[5]).toEqual({ label: t("trace.stat.errors"), value: "0" });

    const invalidDuration = totalsStats(makeRoot({ durationMs: -5, tokens: 2_500, usageStatus: "partial", errors: 2 }), "Duration");
    expect(invalidDuration[0]?.value).toBe("—");
    expect(invalidDuration[2]?.value).toBe("2.5k*");
    expect(invalidDuration[2]?.hint).toContain(t("trace.partialHint"));
    expect(invalidDuration[5]).toEqual({ label: t("trace.stat.errors"), value: "2", tone: "danger" });

    const unavailableZero = totalsStats(makeRoot({ tokens: 0, usageStatus: "unavailable" }), "Duration");
    expect(unavailableZero[2]?.value).toBe(t("trace.partial"));
    expect(unavailableZero[2]?.hint).toContain(t("trace.partialHint"));
  });
});

describe("StatStrip and LiveBadge", () => {
  it("renders default and SettingsLook layouts with danger tone and hint tooltips", () => {
    const items = [
      { label: "Duration", value: "10s" },
      { label: "Cost", value: "$0.042" },
      { label: "Tokens", value: "1234567", hint: "Token breakdown" },
      { label: "Errors", value: "3", tone: "danger" as const },
    ];

    renderWithStore(createElement(StatStrip, { items }));
    expect(container.querySelector("dl")?.className).toContain("sm:grid-cols-6");
    expect(container.querySelector('[title="Token breakdown"]')).not.toBeNull();
    const dangerDd = [...container.querySelectorAll("dd")].find((node) => node.textContent === "3")!;
    expect(dangerDd.className).toContain("text-danger");

    renderWithStore(
      createElement(SettingsLook.Provider, {
        value: true,
        children: createElement(StatStrip, { items }),
      }),
    );
    expect(container.querySelector("dl")?.className).toBe("grid grid-cols-3");
    expect([...container.querySelectorAll("dd")].find((node) => node.textContent === "3")?.className).toContain("text-danger");

    renderWithStore(createElement(LiveBadge));
    expect(container.querySelector('[data-testid="trace-live"]')?.textContent).toBe(t("trace.live"));
  });
});

describe("TraceWaterfall component rendering, timeline math, and interactions", () => {
  it("renders header, current bot name, stat strip, ticks, slowest/costliest badges, and actions", () => {
    const detail: TraceDetail = {
      root: makeRoot({ title: "" }),
      turns: [makeTurn()],
    };
    renderWithStore(
      createElement(TraceWaterfall, {
        detail,
        now: 12_000,
        actions: createElement("button", { type: "button", "data-testid": "custom-action" }, "Close"),
      }),
    );

    const section = container.querySelector('[data-testid="trace-waterfall"]')!;
    expect(section).not.toBeNull();
    expect(section.querySelector('[data-testid="custom-action"]')?.textContent).toBe("Close");
    expect(section.querySelector('[data-testid="trace-live"]')).toBeNull();
    expect(section.textContent).toContain("Renamed Planner");
    expect(section.textContent).toContain("GPT-5");
    expect(section.textContent).toContain(t("trace.slowest"));
    expect(section.textContent).toContain(t("trace.costliest"));

    const treeItems = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(treeItems.map((row) => row.dataset.kind)).toEqual(["turn", "step", "group", "tool"]);
    expect(treeItems[0]?.getAttribute("aria-level")).toBe("1");
    expect(treeItems[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(treeItems[1]?.getAttribute("aria-level")).toBe("2");
    expect(treeItems[1]?.title).toContain(t("trace.cacheWrite", { tokens: "100" }));
    expect(treeItems[1]?.title).toContain(t("trace.reasoning", { tokens: "150" }));
    expect(treeItems[1]?.title).toContain(t("trace.context", { tokens: "8k", window: "128k" }));
    expect(treeItems[2]?.getAttribute("aria-expanded")).toBe("false");
  });

  it("toggles turn collapse and group expand states via tree buttons", () => {
    const detail: TraceDetail = {
      root: makeRoot(),
      turns: [makeTurn()],
    };
    renderWithStore(createElement(TraceWaterfall, { detail, now: 12_000 }));

    const rows = () => [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(rows().map((row) => row.dataset.kind)).toEqual(["turn", "step", "group", "tool"]);

    const groupExpandBtn = rows()[2]!.querySelector<HTMLButtonElement>("button")!;
    expect(groupExpandBtn.getAttribute("aria-label")).toBe(t("trace.expand"));
    flushSync(() => groupExpandBtn.click());
    expect(rows().map((row) => row.dataset.kind)).toEqual(["turn", "step", "group", "tool", "tool", "tool"]);
    expect(rows()[2]?.getAttribute("aria-expanded")).toBe("true");
    expect(rows()[3]?.getAttribute("aria-level")).toBe("3");

    const turnCollapseBtn = rows()[0]!.querySelector<HTMLButtonElement>("button")!;
    expect(turnCollapseBtn.getAttribute("aria-label")).toBe(t("trace.collapse"));
    flushSync(() => turnCollapseBtn.click());
    expect(rows().map((row) => row.dataset.kind)).toEqual(["turn"]);
    expect(rows()[0]?.getAttribute("aria-expanded")).toBe("false");

    flushSync(() => rows()[0]!.querySelector<HTMLButtonElement>("button")!.click());
    expect(rows().map((row) => row.dataset.kind)).toEqual(["turn", "step", "group", "tool", "tool", "tool"]);
  });

  it("renders live badge and now-line markers while running, and responds to ResizeObserver width changes", () => {
    let observerCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | null = null;
    const observe = vi.fn();
    const disconnect = vi.fn();
    class MockResizeObserver {
      constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
        observerCallback = cb;
      }
      observe = observe;
      disconnect = disconnect;
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const detail: TraceDetail = {
      root: makeRoot({ running: true, startedAt: 1_000, endedAt: 1_000 }),
      turns: [
        makeTurn({
          running: true,
          endedAt: undefined,
          children: [makeStep({ running: true, startedAt: 1_000, endedAt: undefined })],
        }),
      ],
    };

    renderWithStore(createElement(TraceWaterfall, { detail, now: 6_000 }));
    expect(container.querySelector('[data-testid="trace-live"]')).not.toBeNull();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".trace-bar-running").length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll("span.bg-accent\\/70").length).toBe(2);

    const expectedDuration = formatDuration(5_000);
    const stepLabelSpan = () =>
      [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')[1]!.querySelectorAll<HTMLSpanElement>("span")].find(
        (span) => span.textContent?.includes(expectedDuration),
      )!;
    expect(stepLabelSpan().style.left).toContain("calc(");

    flushSync(() => {
      observerCallback?.([{ contentRect: { width: 80 } }]);
    });
    expect(stepLabelSpan().style.right).toContain("calc(");

    flushSync(() => root.unmount());
    expect(disconnect).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });

  it("handles empty turns, untimed turns, point tools, failed rows, app tools, and partial steps safely", () => {
    const emptyDetail: TraceDetail = {
      root: makeRoot({ bots: [], title: "", durationMs: 0, startedAt: 5_000, endedAt: 5_000 }),
      turns: [],
    };
    renderWithStore(createElement(TraceWaterfall, { detail: emptyDetail, now: 5_000 }));
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(0);

    state.bots = [];
    const edgeDetail: TraceDetail = {
      root: makeRoot({ errors: 2, usageStatus: "partial" }),
      turns: [
        makeTurn({
          botId: "deleted-bot",
          botName: "",
          timed: false,
          status: "error",
          usageStatus: "partial",
          children: [
            makeStep({ id: "step-no-tokens", tokens: undefined, costUsd: null }),
            makeGroup({ id: "group-err", errors: 1, children: [] }),
            makeTool({
              id: "tool-point",
              icon: "app",
              app: "slack",
              name: "SLACK_SEND_MESSAGE",
              endedAt: undefined,
              running: false,
              status: "ended",
            }),
            makeTool({
              id: "tool-err",
              icon: "terminal",
              name: "run_command",
              status: "error",
              error: "exit 1",
            }),
          ],
        }),
      ],
    };

    renderWithStore(createElement(TraceWaterfall, { detail: edgeDetail, now: 12_000 }));
    const rows = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(rows).toHaveLength(5);

    expect(rows[0]?.textContent).toContain(t("trace.unknownBot"));
    expect(rows[0]?.textContent).toContain(t("trace.notTimed"));
    expect(rows[0]?.querySelector(`[aria-label="${t("trace.failed")}"]`)).not.toBeNull();
    expect(rows[0]?.querySelector(".rotate-45")).not.toBeNull();
    expect(rows[0]?.title).toContain(t("trace.partialHint"));

    expect(rows[1]?.title).toBe(t("trace.partialHint"));

    expect(rows[2]?.textContent).toContain(t("trace.groupErrors", { count: "1" }));
    expect(rows[2]?.querySelector(".trace-bar-span-error")).not.toBeNull();

    expect(rows[3]?.textContent).toContain(t("trace.endedWithTurn"));
    expect(rows[3]?.querySelector(".rotate-45")).not.toBeNull();

    expect(rows[4]?.textContent).toContain("exit 1");
    expect(rows[4]?.querySelector(".trace-bar-error")).not.toBeNull();
  });
});
