import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppQueryBatchResult, MiniAppState } from "../../../shared/mini-apps";
import { MiniAppClientCache } from "./mini-app-client-cache";
import {
  MINI_APP_HOVER_PREFETCH_DWELL_MS,
  createMiniAppPrefetcher,
  parameterlessInitialQueries,
} from "./mini-app-prefetch";

function makeDoc(overrides: Partial<MiniAppDocument> = {}): MiniAppDocument {
  return {
    app: {
      id: "app-1",
      slug: "sales",
      title: "Sales",
      description: "",
      status: "active",
      revision: 2,
      templateVersion: 1,
      createdAt: 1,
      updatedAt: 2,
    },
    html: "<html></html>",
    bindings: [
      {
        datasetId: "ds-1",
        queries: {
          summary: { parameters: {} },
          optionalOnly: { parameters: { region: { type: "string", optional: true } } },
          needsFilter: { parameters: { region: { type: "string", optional: false } } },
        },
      },
      {
        datasetId: "ds-missing",
        queries: {
          orphaned: { parameters: {} },
        },
      },
    ],
    ...overrides,
  } as unknown as MiniAppDocument;
}

function makeState(overrides: Partial<MiniAppState> = {}): MiniAppState {
  return {
    appId: "app-1",
    status: "active",
    revision: 2,
    templateVersion: 1,
    data: [{ datasetId: "ds-1", revision: 5 }],
    ...overrides,
  } as unknown as MiniAppState;
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe("src/components/mini-apps/mini-app-prefetch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("parameterlessInitialQueries keeps only parameterless/optional queries with known dataset revisions and caps at 8", () => {
    const doc = makeDoc();
    const state = makeState();
    expect(parameterlessInitialQueries(doc, state)).toEqual([
      { queryId: "summary", parameters: {}, expectedDataRevision: 5 },
      { queryId: "optionalOnly", parameters: {}, expectedDataRevision: 5 },
    ]);

    const manyQueries = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`q${i}`, { parameters: {} }]),
    );
    const capped = parameterlessInitialQueries(
      makeDoc({ bindings: [{ datasetId: "ds-1", queries: manyQueries }] as unknown as MiniAppDocument["bindings"] }),
      state,
    );
    expect(capped).toHaveLength(8);
    expect(capped[0]?.queryId).toBe("q0");
    expect(capped[7]?.queryId).toBe("q7");
  });

  it("debounces scheduleHover by dwellMs, cancels via cancelHover, and deduplicates concurrent prefetches", async () => {
    const cache = new MiniAppClientCache();
    let resolveState!: (value: MiniAppState) => void;
    const fetchState = vi.fn(() => new Promise<MiniAppState>((resolve) => { resolveState = resolve; }));
    const fetchDocument = vi.fn(async () => makeDoc());
    const fetchBatch = vi.fn(async (): Promise<MiniAppQueryBatchResult> => ({
      results: [
        { ok: true, result: { rows: [{ total: 10 }], columns: [], truncated: false, totalRows: 1 } },
        { ok: false, error: "failed" },
      ],
    }) as unknown as MiniAppQueryBatchResult);

    const prefetcher = createMiniAppPrefetcher({
      cache: () => cache,
      fetchState,
      fetchDocument,
      fetchBatch,
    });

    // Cancelled before dwell elapses -> zero network calls
    prefetcher.scheduleHover("app-1", 2, 1);
    await vi.advanceTimersByTimeAsync(MINI_APP_HOVER_PREFETCH_DWELL_MS - 1);
    prefetcher.cancelHover("app-1");
    await vi.advanceTimersByTimeAsync(50);
    expect(fetchState).not.toHaveBeenCalled();

    // Reschedule twice + idle call while inflight -> only 1 fetch starts
    prefetcher.scheduleHover("app-1", 2, 1);
    prefetcher.scheduleHover("app-1", 2, 1);
    await vi.advanceTimersByTimeAsync(MINI_APP_HOVER_PREFETCH_DWELL_MS);
    prefetcher.prefetchIdle("app-1", 2, 1);
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(fetchDocument).toHaveBeenCalledTimes(1);

    resolveState(makeState());
    await flush();

    expect(cache.getDocument("app-1", 2, 1)).not.toBeNull();
    expect(fetchBatch).toHaveBeenCalledTimes(1);
    expect(fetchBatch).toHaveBeenCalledWith(
      "app-1",
      {
        expectedRevision: 2,
        queries: [
          { queryId: "summary", parameters: {}, expectedDataRevision: 5 },
          { queryId: "optionalOnly", parameters: {}, expectedDataRevision: 5 },
        ],
      },
      expect.any(AbortSignal),
    );

    const okKey = cache.queryKey({
      appId: "app-1",
      appRevision: 2,
      datasetId: "ds-1",
      dataRevision: 5,
      queryId: "summary",
      parameters: {},
    });
    const failedKey = cache.queryKey({
      appId: "app-1",
      appRevision: 2,
      datasetId: "ds-1",
      dataRevision: 5,
      queryId: "optionalOnly",
      parameters: {},
    });
    expect(cache.getQuery(okKey)).toEqual({ rows: [{ total: 10 }], columns: [], truncated: false, totalRows: 1 });
    expect(cache.getQuery(failedKey)).toBeNull();
  });

  it("reuses a cached document without calling fetchDocument and skips caching/batch on revision mismatch or non-active status", async () => {
    const cache = new MiniAppClientCache();
    const cachedDoc = makeDoc();
    cache.setDocument(cachedDoc);

    const fetchState = vi.fn()
      .mockResolvedValueOnce(makeState({ revision: 9 }))
      .mockResolvedValueOnce(makeState({ status: "archived" }));
    const fetchDocument = vi.fn(async () => cachedDoc);
    const fetchBatch = vi.fn();

    const prefetcher = createMiniAppPrefetcher({
      dwellMs: 20,
      cache: () => cache,
      fetchState,
      fetchDocument,
      fetchBatch,
    });

    // Revision mismatch (state=9 vs doc=2) -> no batch
    prefetcher.prefetchIdle("app-1", 2, 1);
    await flush();
    expect(fetchDocument).not.toHaveBeenCalled();
    expect(fetchBatch).not.toHaveBeenCalled();

    // Non-active status -> doc stays cached, no batch
    prefetcher.prefetchIdle("app-1", 2, 1);
    await flush();
    expect(fetchState).toHaveBeenCalledTimes(2);
    expect(fetchBatch).not.toHaveBeenCalled();
  });

  it("swallows fetch failures silently and aborts pending timers and inflight requests on dispose()", async () => {
    const cache = new MiniAppClientCache();
    let capturedSignal!: AbortSignal;
    let resolveInflight!: (state: MiniAppState) => void;
    const fetchState = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce((_id: string, signal: AbortSignal) => {
        capturedSignal = signal;
        return new Promise<MiniAppState>((resolve) => { resolveInflight = resolve; });
      });
    const fetchDocument = vi.fn(async () => makeDoc());
    const fetchBatch = vi.fn();

    const prefetcher = createMiniAppPrefetcher({
      dwellMs: 50,
      cache: () => cache,
      fetchState,
      fetchDocument,
      fetchBatch,
    });

    // Error is swallowed and inflight slot is released for retry
    prefetcher.prefetchIdle("app-1", 2, 1);
    await flush();
    expect(cache.getDocument("app-1", 2, 1)).toBeNull();

    // Start one inflight prefetch and one pending hover timer, then dispose()
    prefetcher.prefetchIdle("app-1", 2, 1);
    prefetcher.scheduleHover("app-2", 1, 1);
    prefetcher.dispose();

    expect(capturedSignal.aborted).toBe(true);
    resolveInflight(makeState());
    await vi.advanceTimersByTimeAsync(200);
    await flush();

    // Neither aborted inflight nor cancelled hover populates cache or calls batch
    expect(cache.getDocument("app-1", 2, 1)).toBeNull();
    expect(fetchState).toHaveBeenCalledTimes(2);
    expect(fetchBatch).not.toHaveBeenCalled();
  });
});
