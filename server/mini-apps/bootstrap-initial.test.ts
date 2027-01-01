import { describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import type {
  MiniAppBootstrapResponse,
  MiniAppDashboardReadResult,
  MiniAppDocument,
  MiniAppQueryBatchResult,
  MiniAppState,
  MiniAppSummary,
} from "../../shared/mini-apps.ts";
import type { MiniAppActor } from "./registry.ts";
import {
  MINI_APP_BOOTSTRAP_INITIAL_DASHBOARD_MAX_BYTES,
  MINI_APP_BOOTSTRAP_INITIAL_KV_MAX_BYTES,
  MINI_APP_BOOTSTRAP_INITIAL_QUERIES_MAX_BYTES,
  MINI_APP_BOOTSTRAP_QUERY_MAX,
  attachBootstrapInitialData,
  type BootstrapInitialDeps,
} from "./bootstrap-initial.ts";

const HUMAN_ACTOR: MiniAppActor = { owner: "user-1" } as unknown as MiniAppActor;
const BOT_ACTOR: MiniAppActor = { owner: "user-1", botId: "bot-1" } as unknown as MiniAppActor;

function makeState(overrides: Partial<MiniAppState> = {}): MiniAppState {
  return {
    appId: "app-1",
    status: "active",
    revision: 4,
    templateVersion: 1,
    data: [
      { datasetId: "ds-1", revision: 10 },
      { datasetId: "ds-2", revision: 20 },
    ],
    ...overrides,
  } as unknown as MiniAppState;
}

function makeBindings(): MiniAppDataBinding[] {
  return [
    {
      datasetId: "ds-1",
      queries: {
        q_zero: { parameters: {} },
        q_param: { parameters: { region: { type: "string", optional: false } } },
        q_fail: { parameters: {} },
      },
    },
    {
      datasetId: "ds-2",
      queries: {
        q_skip_known: { parameters: {} },
      },
    },
    {
      datasetId: "ds-unknown",
      queries: {
        q_orphan: { parameters: {} },
      },
    },
  ] as unknown as MiniAppDataBinding[];
}

function makeBase(state: MiniAppState): MiniAppBootstrapResponse {
  return { state, document: null, notModified: false, etag: '"e4"' };
}

function makeAppSummary(dashboard?: MiniAppSummary["dashboard"]): MiniAppSummary {
  return {
    id: "app-1",
    slug: "dash",
    title: "Dash",
    description: "",
    status: "active",
    revision: 4,
    templateVersion: 1,
    createdAt: 1,
    updatedAt: 2,
    ...(dashboard ? { dashboard } : {}),
  } as unknown as MiniAppSummary;
}

describe("server/mini-apps/bootstrap-initial", () => {
  it("returns base unchanged when no include* flags are requested", async () => {
    const state = makeState();
    const base = makeBase(state);
    const queryBatch = vi.fn();
    const dashboardRead = vi.fn();
    const kvGet = vi.fn();

    const result = await attachBootstrapInitialData(base, {
      actor: HUMAN_ACTOR,
      appId: "app-1",
      state,
      app: makeAppSummary(),
      bindings: makeBindings(),
      document: null,
      request: {},
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet },
    });

    expect(result).toBe(base);
    expect(queryBatch).not.toHaveBeenCalled();
    expect(dashboardRead).not.toHaveBeenCalled();
    expect(kvGet).not.toHaveBeenCalled();
  });

  it("piggybacks parameterless queries skipping knownDataRevisions and failed entries, plus KV namespaces and HTML dashboard", async () => {
    const state = makeState();
    const base = makeBase(state);
    const queryBatch = vi.fn(async (): Promise<MiniAppQueryBatchResult> => ({
      results: [
        { ok: true, result: { rows: [{ n: 1 }], columns: [], truncated: false, totalRows: 1 } },
        { ok: false, error: "query error" },
      ],
    }) as unknown as MiniAppQueryBatchResult);
    const dashboardSnapshot = { appId: "app-1", revision: 4, resource: "teams", snapshot: { teams: [] } } as unknown as MiniAppDashboardReadResult;
    const dashboardRead = vi.fn(async () => dashboardSnapshot);
    const kvGet = vi.fn((_actor: MiniAppActor, _appId: string, input: { namespace: string }) => ({
      entries: { from: input.namespace },
    }));

    const deps: BootstrapInitialDeps = {
      actor: HUMAN_ACTOR,
      appId: "app-1",
      state,
      app: makeAppSummary({
        kind: "agent-team",
        renderer: "html",
        htmlRole: "primary",
        editableFields: ["title", "description"],
        resources: ["teams", "activity"],
      }),
      bindings: makeBindings(),
      document: null,
      request: {
        includeInitialData: true,
        includeKv: true,
        includeDashboard: true,
        knownDataRevisions: { "ds-2": 20 },
      },
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet as unknown as NonNullable<BootstrapInitialDeps["kvStore"]>["get"] },
    };

    const result = await attachBootstrapInitialData(base, deps);

    expect(queryBatch).toHaveBeenCalledWith(HUMAN_ACTOR, "app-1", {
      expectedRevision: 4,
      queries: [
        { queryId: "q_zero", parameters: {} },
        { queryId: "q_fail", parameters: {} },
      ],
    });
    expect(dashboardRead).toHaveBeenCalledWith(HUMAN_ACTOR, "app-1", {
      resource: "teams",
      expectedRevision: 4,
    });
    expect(result.initialQueries).toEqual([
      {
        queryId: "q_zero",
        datasetId: "ds-1",
        dataRevision: 10,
        result: { rows: [{ n: 1 }], columns: [], truncated: false, totalRows: 1 },
      },
    ]);
    expect(result.initialKv).toEqual({
      revision: 4,
      namespaces: {
        prefs: { from: "prefs" },
        "view-state": { from: "view-state" },
      },
    });
    expect(result.initialDashboard).toEqual({
      resource: "teams",
      revision: 4,
      result: dashboardSnapshot,
    });
  });

  it("caps planned queries at MINI_APP_BOOTSTRAP_QUERY_MAX and skips oversized query/KV/dashboard payloads", async () => {
    const state = makeState({ data: [{ datasetId: "ds-1", revision: 1 }] });
    const manyQueries = Object.fromEntries(
      Array.from({ length: MINI_APP_BOOTSTRAP_QUERY_MAX + 4 }, (_, i) => [`q${i}`, { parameters: {} }]),
    );
    const hugeRow = "x".repeat(MINI_APP_BOOTSTRAP_INITIAL_QUERIES_MAX_BYTES);
    const queryBatch = vi.fn(async (_actor: MiniAppActor, _id: string, raw: unknown): Promise<MiniAppQueryBatchResult> => {
      const req = raw as { queries: Array<{ queryId: string }> };
      return {
        results: req.queries.map((q, idx) => ({
          ok: true,
          result: { rows: [{ v: idx === 0 ? hugeRow : q.queryId }], columns: [], truncated: false, totalRows: 1 },
        })),
      } as unknown as MiniAppQueryBatchResult;
    });
    const dashboardRead = vi.fn(async () => ({
      appId: "app-1",
      revision: 4,
      resource: "usage",
      snapshot: { blob: "y".repeat(MINI_APP_BOOTSTRAP_INITIAL_DASHBOARD_MAX_BYTES) },
    }) as unknown as MiniAppDashboardReadResult);
    const kvGet = vi.fn(() => ({
      entries: { big: "z".repeat(MINI_APP_BOOTSTRAP_INITIAL_KV_MAX_BYTES) },
    }));

    const result = await attachBootstrapInitialData(makeBase(state), {
      actor: HUMAN_ACTOR,
      appId: "app-1",
      state,
      app: null,
      bindings: null,
      document: {
        app: makeAppSummary({
          kind: "usage",
          renderer: "html",
          htmlRole: "primary",
          editableFields: ["title", "description"],
          resources: ["usage"],
        }),
        html: "<html></html>",
        bindings: [{ datasetId: "ds-1", queries: manyQueries }],
      } as unknown as MiniAppDocument,
      request: { includeInitialData: true, includeKv: true, includeDashboard: true },
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet as unknown as NonNullable<BootstrapInitialDeps["kvStore"]>["get"] },
    });

    const sentRaw = queryBatch.mock.calls[0]?.[2] as { queries: unknown[] } | undefined;
    expect(sentRaw?.queries).toHaveLength(MINI_APP_BOOTSTRAP_QUERY_MAX);
    // Oversized q0 skipped, remaining 15 kept
    expect(result.initialQueries).toHaveLength(MINI_APP_BOOTSTRAP_QUERY_MAX - 1);
    expect(result.initialQueries?.[0]?.queryId).toBe("q1");
    expect(result.initialKv).toBeUndefined();
    expect(result.initialDashboard).toBeUndefined();
  });

  it("omits KV and dashboard for bot actors, non-active states, native dashboards, and swallows collector errors gracefully", async () => {
    const state = makeState();
    const base = makeBase(state);
    const queryBatch = vi.fn(async () => { throw new Error("db busy"); });
    const dashboardRead = vi.fn(async () => { throw new Error("dash down"); });
    const kvGet = vi.fn(() => { throw new Error("kv locked"); });

    // Bot actor cannot receive KV or dashboard even when requested
    const botRes = await attachBootstrapInitialData(base, {
      actor: BOT_ACTOR,
      appId: "app-1",
      state,
      app: makeAppSummary({
        kind: "usage",
        renderer: "html",
        htmlRole: "primary",
        editableFields: ["title", "description"],
        resources: ["usage"],
      }),
      bindings: makeBindings(),
      document: null,
      request: { includeInitialData: true, includeKv: true, includeDashboard: true },
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet as unknown as NonNullable<BootstrapInitialDeps["kvStore"]>["get"] },
    });
    expect(botRes).toBe(base);
    expect(dashboardRead).not.toHaveBeenCalled();
    expect(kvGet).not.toHaveBeenCalled();

    // Native dashboard renderer is ignored; collector exceptions return base cleanly
    const humanErr = await attachBootstrapInitialData(base, {
      actor: HUMAN_ACTOR,
      appId: "app-1",
      state,
      app: makeAppSummary({
        kind: "usage",
        renderer: "native",
        htmlRole: "fallback-only",
        editableFields: ["title", "description"],
        resources: ["usage"],
      }),
      bindings: makeBindings(),
      document: null,
      request: { includeInitialData: true, includeKv: true, includeDashboard: true },
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet as unknown as NonNullable<BootstrapInitialDeps["kvStore"]>["get"] },
    });
    expect(humanErr).toBe(base);
    expect(dashboardRead).not.toHaveBeenCalled();

    // Non-active state skips all collectors
    const archivedState = makeState({ status: "archived" });
    const archivedBase = makeBase(archivedState);
    queryBatch.mockClear();
    kvGet.mockClear();
    const archivedRes = await attachBootstrapInitialData(archivedBase, {
      actor: HUMAN_ACTOR,
      appId: "app-1",
      state: archivedState,
      app: makeAppSummary(),
      bindings: makeBindings(),
      document: null,
      request: { includeInitialData: true, includeKv: true, includeDashboard: true },
      queryBatch,
      dashboardRead,
      kvStore: { get: kvGet as unknown as NonNullable<BootstrapInitialDeps["kvStore"]>["get"] },
    });
    expect(archivedRes).toBe(archivedBase);
    expect(queryBatch).not.toHaveBeenCalled();
    expect(kvGet).not.toHaveBeenCalled();
  });
});
