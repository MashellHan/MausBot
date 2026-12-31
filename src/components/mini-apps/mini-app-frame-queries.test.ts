import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding } from "../../../shared/mini-app-data";
import type { MiniAppDocument, MiniAppQueryResult, MiniAppState } from "../../../shared/mini-apps";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  canRunMiniAppFrame: vi.fn(() => true),
  writeCachedMiniAppInitialQuery: vi.fn(async () => undefined),
}));

vi.mock("@/state/store", () => ({
  api: mocks.api,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
  },
}));
vi.mock("./native-frame-guard", () => ({ canRunMiniAppFrame: mocks.canRunMiniAppFrame }));
vi.mock("./mini-app-pwa-idb", () => ({ writeCachedMiniAppInitialQuery: mocks.writeCachedMiniAppInitialQuery }));

import { ApiError } from "@/state/store";
import { clearMiniAppClientCache, miniAppClientCache } from "./mini-app-client-cache";
import { createMiniAppFrameQueryBridge, parseFrameQuery } from "./mini-app-frame-queries";

const makeBinding = (id: string, datasetId: string, queryIds: string[]): MiniAppDataBinding => ({
  id, datasetId, source: { schema: "main", table: id },
  fields: { amount: { column: "amount", sourceType: "VARCHAR", as: "decimal", scale: 2 } },
  queries: Object.fromEntries(queryIds.map((queryId) => [queryId, {
    kind: "rows" as const, columns: ["amount"], filters: [], orderBy: [], pageSize: 100,
    parameters: { currency: { type: "text" as const, optional: true }, tags: { type: "text" as const, list: true, optional: true } },
  }])),
});

const baseBindings: MiniAppDataBinding[] = [
  makeBinding("ledger", "ds_ledger", ["summary", "entries"]),
  makeBinding("budget", "ds_budget", ["targets"]),
];

const makeDocument = (overrides?: Partial<MiniAppDocument["app"]>, bindings = baseBindings): MiniAppDocument => ({
  app: {
    id: "app/demo 1", slug: "demo", title: "Demo", description: "Synthetic fixture", status: "active",
    revision: 3, templateVersion: 1, publisherBotIds: [], createdAt: 1, updatedAt: 2, ...overrides,
  },
  html: "<!DOCTYPE html><html><body></body></html>",
  versions: [{ version: 1, createdAt: 1, title: "Demo" }],
  bindings,
});

const makeState = (overrides?: Partial<MiniAppState>): MiniAppState => ({
  appId: "app/demo 1", revision: 3, templateVersion: 1, status: "active",
  data: [{ datasetId: "ds_ledger", revision: 7 }, { datasetId: "ds_budget", revision: 11 }],
  ...overrides,
});

const makePage = (revision: number, value: string | number = "12.34"): MiniAppQueryResult => ({
  columns: [{ name: "amount", type: "decimal" }], rows: [[value]], revision,
});

function createHarness(overrides?: {
  document?: MiniAppDocument; state?: MiniAppState; active?: boolean; storageKey?: string | null; getStorageKey?: () => string | null; budget?: boolean;
}) {
  let doc = overrides?.document ?? makeDocument();
  let state = overrides?.state ?? makeState();
  let active = overrides?.active ?? true;
  let budget = overrides?.budget ?? true;
  const reply = vi.fn();
  const replyBatch = vi.fn();
  const onRevoked = vi.fn();
  const controllers = new Map<AbortController, { kind: "single" | "batch"; ids: string[] }>();
  const untrackCalls = vi.fn();
  const bridge = createMiniAppFrameQueryBridge({
    getDocument: () => doc, getState: () => state, isActive: () => active,
    storageKey: overrides && "storageKey" in overrides ? overrides.storageKey : "owner-scope",
    ...(overrides?.getStorageKey ? { getStorageKey: overrides.getStorageKey } : {}),
    consumeReadBudget: vi.fn(() => budget),
    trackController: (controller, ids, kind) => {
      controllers.set(controller, { kind, ids });
      return () => { controllers.delete(controller); untrackCalls(); };
    },
    reply, replyBatch, onRevoked,
  });
  return {
    bridge, reply, replyBatch, onRevoked, controllers, untrackCalls,
    setDocument: (next: MiniAppDocument) => { doc = next; },
    setState: (next: MiniAppState) => { state = next; },
    setActive: (next: boolean) => { active = next; },
    setBudget: (next: boolean) => { budget = next; },
  };
}

const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

beforeEach(() => {
  clearMiniAppClientCache();
  mocks.api.mockReset().mockResolvedValue(makePage(7));
  mocks.canRunMiniAppFrame.mockReset().mockReturnValue(true);
  mocks.writeCachedMiniAppInitialQuery.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  clearMiniAppClientCache();
  vi.restoreAllMocks();
});

describe("parseFrameQuery", () => {
  it("accepts valid queries at exact id, cursor, and option boundaries and resolves the binding", () => {
    const req = {
      mausMiniApp: 1 as const, type: "query" as const, id: "r".repeat(100), queryId: "summary",
      parameters: { currency: "CNY", tags: ["ops", "qa"] },
      options: { cursor: "c".repeat(4_096), expectedDataRevision: 0 },
    };
    expect(parseFrameQuery(req, baseBindings)).toEqual({ request: req, binding: baseBindings[0] });
    expect(parseFrameQuery({ ...req, options: undefined }, baseBindings)?.binding.datasetId).toBe("ds_ledger");
  });

  it("rejects malformed envelopes, undeclared or duplicate queries, and prototype-chain keys", () => {
    const base = { mausMiniApp: 1, type: "query", id: "q1", queryId: "summary", parameters: {} };
    const dupBindings = [...baseBindings, makeBinding("dup", "ds_dup", ["summary"])];
    const invalid: Array<[unknown, MiniAppDataBinding[]]> = [
      [null, baseBindings], [[], baseBindings],
      [{ ...base, mausMiniApp: 2 }, baseBindings], [{ ...base, type: "query-batch" }, baseBindings],
      [{ ...base, id: "" }, baseBindings], [{ ...base, id: "x".repeat(101) }, baseBindings],
      [{ ...base, id: 42 }, baseBindings], [{ ...base, queryId: 123 }, baseBindings],
      [{ ...base, parameters: null }, baseBindings], [{ ...base, parameters: [] }, baseBindings],
      [{ ...base, queryId: "undeclared" }, baseBindings], [{ ...base, queryId: "toString" }, baseBindings],
      [{ ...base, queryId: "summary" }, dupBindings],
    ];
    for (const [candidate, bindings] of invalid) expect(parseFrameQuery(candidate, bindings)).toBeNull();
  });

  it("rejects invalid parameters, unsupported options, and oversized or unserializable arguments", () => {
    const base = { mausMiniApp: 1, type: "query", id: "q1", queryId: "summary", parameters: {} };
    let reads = 0;
    const unserializableParams = {};
    Object.defineProperty(unserializableParams, "currency", {
      enumerable: true,
      get() { reads += 1; if (reads > 1) throw new Error("stringify failed"); return "USD"; },
    });
    const invalid: unknown[] = [
      { ...base, parameters: { unknown: "1" } }, { ...base, parameters: { constructor: "x" } },
      { ...base, parameters: { currency: 123 } }, { ...base, parameters: { tags: ["ok", 2] } },
      { ...base, options: null }, { ...base, options: [] }, { ...base, options: { limit: 10 } },
      { ...base, options: { cursor: 123 } }, { ...base, options: { cursor: "c".repeat(4_097) } },
      { ...base, options: { expectedDataRevision: -1 } }, { ...base, options: { expectedDataRevision: 1.5 } },
      { ...base, options: { expectedDataRevision: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, options: { expectedDataRevision: "7" } },
      { ...base, parameters: { currency: "汉".repeat(22_000) } },
      { ...base, parameters: unserializableParams },
    ];
    for (const candidate of invalid) expect(parseFrameQuery(candidate, baseBindings)).toBeNull();
  });
});

describe("createMiniAppFrameQueryBridge single queries", () => {
  it("ignores non-query frames and replies with validation errors for malformed query messages", () => {
    const h = createHarness();
    h.bridge.handle(null);
    h.bridge.handle({ mausMiniApp: 1, type: "other", id: "x" });
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: 99, queryId: "bad", parameters: {} });
    expect(h.reply).not.toHaveBeenCalled();
    expect(h.replyBatch).not.toHaveBeenCalled();
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "bad-1", queryId: "missing", parameters: {} });
    expect(h.reply).toHaveBeenCalledExactlyOnceWith("bad-1", undefined, "This query or its parameters are unavailable.");
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it("enforces frame guard, active status, revisions, dataset availability, and read budget", () => {
    const h = createHarness();
    const msg = (id: string, options?: Record<string, unknown>) => ({
      mausMiniApp: 1, type: "query", id, queryId: "summary", parameters: {}, ...(options ? { options } : {}),
    });
    const cases: Array<[string, () => void, Record<string, unknown> | undefined, string]> = [
      ["g1", () => { mocks.canRunMiniAppFrame.mockReturnValueOnce(false); }, undefined, "This Mini App requires the guarded desktop window."],
      ["g2", () => h.setState(makeState({ status: "archived" })), undefined, "This app is archived and cannot read data."],
      ["g3", () => h.setState(makeState({ appId: "other-app" })), undefined, "This app is archived and cannot read data."],
      ["g4", () => h.setState(makeState({ revision: 4 })), undefined, "Data changed while this report was being read. Refresh and try again."],
      ["g5", () => h.setState(makeState({ data: [{ datasetId: "ds_budget", revision: 11 }] })), undefined, "This app's data is unavailable. Refresh and try again."],
      ["g6", () => h.setState(makeState()), { expectedDataRevision: 6 }, "Data changed while this report was being read. Refresh and try again."],
      ["g7", () => h.setBudget(false), undefined, "Too many reads. Wait a minute and try again."],
    ];
    for (const [id, setup, options, expectedError] of cases) {
      setup();
      h.bridge.handle(msg(id, options));
      expect(h.reply).toHaveBeenLastCalledWith(id, undefined, expectedError);
    }
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it("uses memory cache, persists only eligible initial queries to IDB, and coalesces same-tick reads", async () => {
    const h = createHarness();
    const initialPage = makePage(7, "10.00");
    mocks.api.mockResolvedValueOnce(initialPage);
    mocks.writeCachedMiniAppInitialQuery.mockRejectedValueOnce(new Error("idb unavailable"));
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "q1", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledWith("q1", initialPage, undefined));
    expect(mocks.api).toHaveBeenCalledWith("/api/mini-apps/app%2Fdemo%201/query", expect.objectContaining({
      method: "POST", timeoutMs: 15_000,
      body: JSON.stringify({ queryId: "summary", parameters: {}, expectedRevision: 3, expectedDataRevision: 7 }),
    }));
    expect(mocks.writeCachedMiniAppInitialQuery).toHaveBeenCalledTimes(1);
    expect(h.untrackCalls).toHaveBeenCalledTimes(1);

    h.setBudget(false);
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "q1-hit", queryId: "summary", parameters: {} });
    expect(h.reply).toHaveBeenLastCalledWith("q1-hit", initialPage);
    expect(mocks.api).toHaveBeenCalledTimes(1);

    h.setBudget(true);
    mocks.api.mockResolvedValueOnce({
      appId: "app/demo 1", revision: 3,
      results: [{ ok: true as const, result: makePage(7, "20.00") }, { ok: false as const, status: 400, error: "Bad filter" }],
    });
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "q2", queryId: "entries", parameters: { currency: "USD" } });
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "q3", queryId: "targets", parameters: {}, options: { cursor: "next-1" } });
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledWith("q3", undefined, "Bad filter"));
    expect(h.reply).toHaveBeenCalledWith("q2", makePage(7, "20.00"), undefined);
    expect(mocks.api).toHaveBeenLastCalledWith("/api/mini-apps/app%2Fdemo%201/query-batch", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        expectedRevision: 3,
        queries: [
          { queryId: "entries", parameters: { currency: "USD" }, expectedDataRevision: 7 },
          { queryId: "targets", parameters: {}, expectedDataRevision: 11, cursor: "next-1" },
        ],
      }),
    }));
    expect(mocks.writeCachedMiniAppInitialQuery).toHaveBeenCalledTimes(2);
    expect(mocks.writeCachedMiniAppInitialQuery).toHaveBeenLastCalledWith(
      "owner-scope",
      expect.objectContaining({ queryId: "entries", datasetId: "ds_ledger", dataRevision: 7 }),
    );
  });

  it("drops stale, cleared, inactive, or unguarded single completions and revokes cache on 401/403", async () => {
    const h = createHarness();
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "drop-1", queryId: "summary", parameters: {} });
    h.bridge.clear("This app was closed.");
    expect(h.reply).toHaveBeenCalledExactlyOnceWith("drop-1", undefined, "This app was closed.");
    await flushMicrotasks();
    expect(mocks.api).not.toHaveBeenCalled();

    let resolveInflight!: (value: MiniAppQueryResult) => void;
    mocks.api.mockImplementationOnce(() => new Promise<MiniAppQueryResult>((resolve) => { resolveInflight = resolve; }));
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "stale", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(h.controllers.size).toBe(1));
    h.setState(makeState({ data: [{ datasetId: "ds_ledger", revision: 8 }, { datasetId: "ds_budget", revision: 11 }] }));
    resolveInflight(makePage(7));
    await flushMicrotasks();
    expect(h.reply).toHaveBeenCalledTimes(1);
    expect(h.controllers.size).toBe(0);

    h.setState(makeState());
    mocks.api.mockImplementationOnce(() => new Promise<MiniAppQueryResult>((resolve) => { resolveInflight = resolve; }));
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "unguarded", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(h.controllers.size).toBe(1));
    mocks.canRunMiniAppFrame.mockReturnValue(false);
    resolveInflight(makePage(7));
    await vi.waitFor(() => expect(h.reply).toHaveBeenLastCalledWith("unguarded", undefined, "This Mini App requires the guarded desktop window."));
    expect(miniAppClientCache("owner-scope").queryCount).toBe(0);

    mocks.canRunMiniAppFrame.mockReturnValue(true);
    const cache = miniAppClientCache("owner-scope");
    cache.setQuery("seed", { appId: "app/demo 1", datasetId: "ds_ledger", dataRevision: 7 }, makePage(7));
    mocks.api.mockRejectedValueOnce(new ApiError("Session expired", 401));
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "auth", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(h.onRevoked).toHaveBeenCalledTimes(1));
    expect(cache.queryCount).toBe(0);
    expect(h.reply).toHaveBeenLastCalledWith("auth", undefined, "Session expired");
  });
});

describe("createMiniAppFrameQueryBridge query-batch", () => {
  it("validates batch id, size bounds, item schemas, and state guards", () => {
    const h = createHarness();
    h.bridge.handle({ mausMiniApp: 1, type: "query-batch", id: "", queries: [] });
    h.bridge.handle({ mausMiniApp: 1, type: "query-batch", id: "b".repeat(101), queries: [] });
    expect(h.replyBatch).not.toHaveBeenCalled();

    const q = { queryId: "summary", parameters: {} };
    const cases: Array<[string, () => void, unknown, string]> = [
      ["b1", () => {}, [], "This query batch is invalid."],
      ["b2", () => {}, Array.from({ length: 17 }, () => q), "This query batch is invalid."],
      ["b3", () => { mocks.canRunMiniAppFrame.mockReturnValueOnce(false); }, [q], "This Mini App requires the guarded desktop window."],
      ["b4", () => h.setDocument(makeDocument({ status: "archived" })), [q], "This app is archived and cannot read data."],
      ["b5", () => { h.setDocument(makeDocument()); h.setState(makeState({ revision: 9 })); }, [q], "Data changed while this report was being read. Refresh and try again."],
      ["b6", () => h.setState(makeState()), [{ queryId: "unknown", parameters: {} }], "This query or its parameters are unavailable."],
      ["b7", () => {}, [{ queryId: "summary", parameters: {}, options: { expectedDataRevision: 99 } }], "Data changed while this report was being read. Refresh and try again."],
    ];
    for (const [id, setup, queries, expectedError] of cases) {
      setup();
      h.bridge.handle({ mausMiniApp: 1, type: "query-batch", id, queries });
      expect(h.replyBatch).toHaveBeenLastCalledWith(id, undefined, expectedError);
    }
    expect(mocks.api).not.toHaveBeenCalled();
  });

  it("merges partial cache hits with network misses in order, serves full hits, and checks read budget", async () => {
    const h = createHarness();
    const cache = miniAppClientCache("owner-scope");
    const cachedSummary = makePage(7, "1.00");
    const key = cache.queryKey({
      appId: "app/demo 1", appRevision: 3, datasetId: "ds_ledger", dataRevision: 7, queryId: "summary", parameters: {},
    });
    cache.setQuery(key, { appId: "app/demo 1", datasetId: "ds_ledger", dataRevision: 7 }, cachedSummary);

    h.setBudget(false);
    h.bridge.handle({ mausMiniApp: 1, type: "query-batch", id: "all-hit", queries: [{ queryId: "summary", parameters: {} }] });
    expect(h.replyBatch).toHaveBeenLastCalledWith("all-hit", [cachedSummary]);
    expect(mocks.api).not.toHaveBeenCalled();

    h.bridge.handle({
      mausMiniApp: 1, type: "query-batch", id: "budget-block",
      queries: [{ queryId: "summary", parameters: {} }, { queryId: "targets", parameters: {} }],
    });
    expect(h.replyBatch).toHaveBeenLastCalledWith("budget-block", undefined, "Too many reads. Wait a minute and try again.");

    h.setBudget(true);
    const fetchedTargets = makePage(11, "99.00");
    mocks.api.mockResolvedValueOnce({ appId: "app/demo 1", revision: 3, results: [{ ok: true as const, result: fetchedTargets }] });
    h.bridge.handle({
      mausMiniApp: 1, type: "query-batch", id: "partial",
      queries: [{ queryId: "summary", parameters: {} }, { queryId: "targets", parameters: {} }],
    });
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith("partial", [cachedSummary, fetchedTargets]));
    expect(mocks.api).toHaveBeenCalledWith("/api/mini-apps/app%2Fdemo%201/query-batch", expect.objectContaining({
      body: JSON.stringify({ expectedRevision: 3, queries: [{ queryId: "targets", parameters: {}, expectedDataRevision: 11 }] }),
    }));
    expect(mocks.writeCachedMiniAppInitialQuery).toHaveBeenCalledExactlyOnceWith("owner-scope", expect.objectContaining({
      queryId: "targets", datasetId: "ds_budget", dataRevision: 11, result: fetchedTargets,
    }));
  });

  it("validates batch responses, suppresses aborted or inactive completions, and revokes on 403", async () => {
    const h = createHarness({ storageKey: null });
    const req = (id: string) => ({ mausMiniApp: 1, type: "query-batch", id, queries: [{ queryId: "summary", parameters: {} }] });

    mocks.api.mockResolvedValueOnce({ appId: "app/demo 1", revision: 3, results: [{ ok: false as const, status: 400, error: "Item failed" }] });
    h.bridge.handle(req("err-item"));
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith("err-item", undefined, "Item failed"));

    mocks.api.mockResolvedValueOnce({
      appId: "app/demo 1", revision: 3,
      results: [{ ok: true as const, result: { columns: [{ name: "a", type: "text" }], rows: Array.from({ length: 101 }, () => ["x"]), revision: 7 } }],
    });
    h.bridge.handle(req("too-many-rows"));
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith(
      "too-many-rows", undefined, "This result is too large. Narrow the query or use the next page.",
    ));

    let resolveBatch!: (value: unknown) => void;
    mocks.api.mockImplementationOnce(() => new Promise((resolve) => { resolveBatch = resolve; }));
    h.bridge.handle(req("aborted"));
    const [controller] = [...h.controllers.keys()];
    controller!.abort();
    resolveBatch({ appId: "app/demo 1", revision: 3, results: [{ ok: true, result: makePage(7) }] });
    await flushMicrotasks();
    expect(h.replyBatch).toHaveBeenCalledTimes(2);
    expect(h.controllers.size).toBe(0);

    mocks.api.mockImplementationOnce(() => new Promise((resolve) => { resolveBatch = resolve; }));
    h.bridge.handle(req("rev-changed"));
    h.setState(makeState({ data: [{ datasetId: "ds_ledger", revision: 8 }, { datasetId: "ds_budget", revision: 11 }] }));
    resolveBatch({ appId: "app/demo 1", revision: 3, results: [{ ok: true, result: makePage(7) }] });
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith(
      "rev-changed", undefined, "Data changed while this report was being read. Refresh and try again.",
    ));

    h.setState(makeState());
    const defaultCache = miniAppClientCache(null);
    defaultCache.setQuery("seed", { appId: "app/demo 1", datasetId: "ds_ledger", dataRevision: 7 }, makePage(7));
    mocks.api.mockRejectedValueOnce(new ApiError("Forbidden", 403));
    h.bridge.handle(req("revoked"));
    await vi.waitFor(() => expect(h.onRevoked).toHaveBeenCalledTimes(1));
    expect(defaultCache.queryCount).toBe(0);
    expect(h.replyBatch).toHaveBeenLastCalledWith("revoked", undefined, "Forbidden");

    mocks.api.mockRejectedValueOnce("non-error-failure");
    h.bridge.handle(req("non-error"));
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith("non-error", undefined, "The data read failed. Try again."));

    h.setActive(false);
    mocks.api.mockImplementationOnce(() => new Promise((resolve) => { resolveBatch = resolve; }));
    h.bridge.handle(req("inactive"));
    resolveBatch({ appId: "app/demo 1", revision: 3, results: [{ ok: true, result: makePage(7) }] });
    await flushMicrotasks();
    expect(h.replyBatch).toHaveBeenCalledTimes(5);
    expect(mocks.writeCachedMiniAppInitialQuery).not.toHaveBeenCalled();
  });

  it("replies with an error when app revision changes mid-batch and resolves getStorageKey dynamically", async () => {
    let dynamicStorageKey: string | null = null;
    const h = createHarness({ storageKey: null, getStorageKey: () => dynamicStorageKey });

    let resolveBatch!: (value: unknown) => void;
    mocks.api.mockImplementationOnce(() => new Promise((resolve) => { resolveBatch = resolve; }));
    h.bridge.handle({ mausMiniApp: 1, type: "query-batch", id: "app-rev-shift", queries: [{ queryId: "summary", parameters: {} }] });
    const trackedBatch = [...h.controllers.values()][0];
    expect(trackedBatch).toEqual({ kind: "batch", ids: ["app-rev-shift"] });
    h.setState(makeState({ revision: 4 }));
    resolveBatch({ appId: "app/demo 1", revision: 3, results: [{ ok: true, result: makePage(7) }] });
    await vi.waitFor(() => expect(h.replyBatch).toHaveBeenLastCalledWith(
      "app-rev-shift", undefined, "Data changed while this report was being read. Refresh and try again.",
    ));

    h.setState(makeState());
    dynamicStorageKey = "omb-mini-app:late-env";
    const resolvedPage = makePage(7, "42.00");
    mocks.api.mockResolvedValueOnce(resolvedPage);
    h.bridge.handle({ mausMiniApp: 1, type: "query", id: "late-key-single", queryId: "summary", parameters: {} });
    await vi.waitFor(() => expect(h.reply).toHaveBeenLastCalledWith("late-key-single", resolvedPage, undefined));
    expect(mocks.writeCachedMiniAppInitialQuery).toHaveBeenCalledWith(
      "omb-mini-app:late-env",
      expect.objectContaining({ queryId: "summary", result: resolvedPage }),
    );
    expect(miniAppClientCache("omb-mini-app:late-env").queryCount).toBe(1);
    expect(miniAppClientCache(null).queryCount).toBe(0);
  });
});
