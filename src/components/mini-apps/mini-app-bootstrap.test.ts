import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";
import { MiniAppClientCache } from "./mini-app-client-cache";

const {
  apiMock,
  writeDocMock,
  writeStateMock,
  writeQueryMock,
  writeKvMock,
  writeDashboardMock,
  readBundleMock,
  hydrateBundleMock,
} = vi.hoisted(() => ({
  apiMock: vi.fn(),
  writeDocMock: vi.fn(async () => undefined),
  writeStateMock: vi.fn(async () => undefined),
  writeQueryMock: vi.fn(async () => undefined),
  writeKvMock: vi.fn(async () => undefined),
  writeDashboardMock: vi.fn(async () => undefined),
  readBundleMock: vi.fn(async () => null),
  hydrateBundleMock: vi.fn(() => ({ queries: 0, kv: 0, dashboards: 0 })),
}));

vi.mock("@/state/store", async () => {
  const { ApiError } = await import("@/state/api");
  return { api: apiMock, ApiError };
});

vi.mock("./mini-app-pwa-idb", () => ({
  writeCachedMiniAppDocument: writeDocMock,
  writeCachedMiniAppState: writeStateMock,
  writeCachedMiniAppInitialQuery: writeQueryMock,
  writeCachedMiniAppKv: writeKvMock,
  writeCachedMiniAppDashboard: writeDashboardMock,
  readCachedMiniAppBundle: readBundleMock,
  hydrateMiniAppBundleIntoCache: hydrateBundleMock,
}));

import { ApiError } from "@/state/store";
import {
  applyMiniAppBootstrapInitialData,
  createMiniAppBootstrapPrefetcher,
  fetchMiniAppBootstrap,
  miniAppStateChanged,
  type MiniAppBootstrapResponse,
} from "./mini-app-bootstrap";

function makeState(overrides: Partial<MiniAppState> = {}): MiniAppState {
  return {
    appId: "app-1",
    revision: 3,
    templateVersion: 2,
    status: "active",
    data: [{ datasetId: "ds-1", revision: 10 }],
    ...overrides,
  };
}

function makeDoc(overrides: Partial<MiniAppDocument["app"]> = {}): MiniAppDocument {
  return {
    app: {
      id: "app-1",
      slug: "budget",
      title: "Budget",
      description: "Tracker",
      status: "active",
      revision: 3,
      templateVersion: 2,
      publisherBotIds: [],
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    html: "<!doctype html><html><body>ok</body></html>",
    bindings: [],
    versions: [{ version: 2, createdAt: 2000, title: "Budget" }],
  };
}

describe("src/components/mini-apps/mini-app-bootstrap", () => {
  async function flushMicrotasks(turns = 8): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  beforeEach(() => {
    vi.resetAllMocks();
    writeDocMock.mockResolvedValue(undefined);
    writeStateMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("miniAppStateChanged", () => {
    it("detects null left, metadata changes, dataset length/order/id/revision changes, and identical states", () => {
      const base = makeState({
        data: [
          { datasetId: "ds-1", revision: 1 },
          { datasetId: "ds-2", revision: 2 },
        ],
      });

      expect(miniAppStateChanged(null, base)).toBe(true);
      expect(miniAppStateChanged(base, makeState({ data: [...base.data] }))).toBe(false);
      expect(miniAppStateChanged(base, makeState({ appId: "app-2", data: base.data }))).toBe(true);
      expect(miniAppStateChanged(base, makeState({ revision: 4, data: base.data }))).toBe(true);
      expect(miniAppStateChanged(base, makeState({ templateVersion: 3, data: base.data }))).toBe(true);
      expect(miniAppStateChanged(base, makeState({ status: "archived", data: base.data }))).toBe(true);
      expect(miniAppStateChanged(base, makeState({ data: [{ datasetId: "ds-1", revision: 1 }] }))).toBe(true);
      expect(
        miniAppStateChanged(
          base,
          makeState({
            data: [
              { datasetId: "ds-1", revision: 1 },
              { datasetId: "ds-3", revision: 2 },
            ],
          }),
        ),
      ).toBe(true);
      expect(
        miniAppStateChanged(
          base,
          makeState({
            data: [
              { datasetId: "ds-1", revision: 1 },
              { datasetId: "ds-2", revision: 9 },
            ],
          }),
        ),
      ).toBe(true);
    });
  });

  describe("fetchMiniAppBootstrap", () => {
    it("posts encoded appId and known validators (omitting null etag) with default/custom timeout", async () => {
      const response: MiniAppBootstrapResponse = {
        state: makeState(),
        document: null,
        notModified: true,
        etag: "etag-1",
      };
      apiMock.mockResolvedValueOnce(response);

      const controller = new AbortController();
      const result = await fetchMiniAppBootstrap({
        appId: "app/with spaces",
        known: { doc: makeDoc({ revision: 3, templateVersion: 2 }), etag: "etag-1" },
        signal: controller.signal,
        timeoutMs: 4500,
      });

      expect(result).toBe(response);
      expect(apiMock).toHaveBeenCalledWith("/api/mini-apps/app%2Fwith%20spaces/bootstrap", {
        method: "POST",
        body: JSON.stringify({ knownEtag: "etag-1", knownRevision: 3, knownTemplateVersion: 2 }),
        background: true,
        signal: controller.signal,
        timeoutMs: 4500,
      });

      apiMock.mockResolvedValueOnce(response);
      await fetchMiniAppBootstrap({
        appId: "app-1",
        known: { doc: makeDoc(), etag: null },
      });
      expect(apiMock).toHaveBeenLastCalledWith("/api/mini-apps/app-1/bootstrap", {
        method: "POST",
        body: JSON.stringify({ knownRevision: 3, knownTemplateVersion: 2 }),
        background: true,
        signal: undefined,
        timeoutMs: 10_000,
      });

      apiMock.mockResolvedValueOnce(response);
      await fetchMiniAppBootstrap({ appId: "app-1", known: null });
      expect(apiMock).toHaveBeenLastCalledWith("/api/mini-apps/app-1/bootstrap", {
        method: "POST",
        body: JSON.stringify({}),
        background: true,
        signal: undefined,
        timeoutMs: 10_000,
      });
    });

    it("rethrows non-404/405 errors without falling back", async () => {
      apiMock.mockRejectedValueOnce(new ApiError("Server error", 500));
      await expect(fetchMiniAppBootstrap({ appId: "app-1", known: null })).rejects.toThrow("Server error");
      expect(apiMock).toHaveBeenCalledTimes(1);

      apiMock.mockRejectedValueOnce(new Error("Network down"));
      await expect(fetchMiniAppBootstrap({ appId: "app-1", known: null })).rejects.toThrow("Network down");
      expect(apiMock).toHaveBeenCalledTimes(2);
    });

    it("falls back on 404/405 to /state and returns notModified when known cache matches state", async () => {
      const state = makeState({ revision: 3, templateVersion: 2 });
      apiMock
        .mockRejectedValueOnce(new ApiError("Not Found", 404))
        .mockResolvedValueOnce(state);

      const res = await fetchMiniAppBootstrap({
        appId: "app-1",
        known: { doc: makeDoc({ revision: 3, templateVersion: 2 }), etag: "etag-old" },
      });

      expect(res).toEqual({
        state,
        document: null,
        notModified: true,
        etag: "etag-old",
      });
      // Only POST /bootstrap and GET /state should be issued when known doc matches
      expect(apiMock).toHaveBeenCalledTimes(2);
      expect(apiMock).toHaveBeenNthCalledWith(2, "/api/mini-apps/app-1/state", {
        background: true,
        signal: undefined,
        timeoutMs: 10_000,
      });
    });

    it("falls back on 405 with stale known cache by fetching fresh document once state advances", async () => {
      const nextState = makeState({ revision: 4, templateVersion: 3 });
      const nextDoc = makeDoc({ revision: 4, templateVersion: 3 });
      apiMock
        .mockRejectedValueOnce(new ApiError("Method Not Allowed", 405))
        .mockResolvedValueOnce(nextState)
        .mockResolvedValueOnce(nextDoc);

      const res = await fetchMiniAppBootstrap({
        appId: "app-1",
        known: { doc: makeDoc({ revision: 3, templateVersion: 2 }), etag: "etag-old" },
      });

      expect(res).toEqual({
        state: nextState,
        document: nextDoc,
        notModified: false,
        etag: null,
      });
      expect(apiMock).toHaveBeenCalledTimes(3);
      expect(apiMock).toHaveBeenNthCalledWith(3, "/api/mini-apps/app-1", {
        background: true,
        signal: undefined,
        timeoutMs: 10_000,
      });
    });

    it("re-fetches document in 404 fallback when parallel doc read lags behind state revision", async () => {
      const nextState = makeState({ revision: 5, templateVersion: 2 });
      const staleDoc = makeDoc({ revision: 4, templateVersion: 2 });
      const freshDoc = makeDoc({ revision: 5, templateVersion: 2 });
      apiMock
        .mockRejectedValueOnce(new ApiError("Not Found", 404))
        .mockResolvedValueOnce(nextState)
        .mockResolvedValueOnce(staleDoc)
        .mockResolvedValueOnce(freshDoc);

      const res = await fetchMiniAppBootstrap({ appId: "app-1", known: null });

      expect(res).toEqual({
        state: nextState,
        document: freshDoc,
        notModified: false,
        etag: null,
      });
      expect(apiMock).toHaveBeenCalledTimes(4);
    });
  });

  describe("createMiniAppBootstrapPrefetcher", () => {
    it("deduplicates inflight requests, respects cooldown, populates memory & IDB cache, and supports notModified", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);

      const cache = new MiniAppClientCache();
      let resolveFirst!: (value: MiniAppBootstrapResponse) => void;
      apiMock.mockImplementationOnce(
        () => new Promise<MiniAppBootstrapResponse>((resolve) => {
          resolveFirst = resolve;
        }),
      );

      const prefetcher = createMiniAppBootstrapPrefetcher({
        getStorageKey: () => "scope-a",
        getCache: () => cache,
        cooldownMs: 10_000,
      });

      prefetcher.warm("");
      expect(apiMock).not.toHaveBeenCalled();

      prefetcher.warm("app-1");
      prefetcher.warm("app-1"); // inflight dedup
      expect(apiMock).toHaveBeenCalledTimes(1);

      const doc1 = makeDoc({ revision: 3, templateVersion: 2 });
      const state1 = makeState({ revision: 3, templateVersion: 2 });
      resolveFirst({ state: state1, document: doc1, notModified: false, etag: "etag-v3" });
      await flushMicrotasks();

      expect(cache.getState("app-1")).toEqual(state1);
      expect(cache.getLatestDocument("app-1")).toEqual({ doc: doc1, etag: "etag-v3" });
      expect(writeDocMock).toHaveBeenCalledWith("scope-a", doc1, "etag-v3");
      expect(writeStateMock).toHaveBeenCalledWith("scope-a", state1);

      // Within cooldown -> skipped
      vi.advanceTimersByTime(9_999);
      prefetcher.warm("app-1");
      expect(apiMock).toHaveBeenCalledTimes(1);

      // Past cooldown -> issues conditional request using cached doc + etag, handles notModified
      vi.advanceTimersByTime(1);
      const state2 = makeState({ revision: 3, templateVersion: 2, data: [{ datasetId: "ds-1", revision: 11 }] });
      apiMock.mockResolvedValueOnce({ state: state2, document: null, notModified: true, etag: null });
      prefetcher.warm("app-1");
      await flushMicrotasks();

      expect(apiMock).toHaveBeenNthCalledWith(2, "/api/mini-apps/app-1/bootstrap", expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          knownEtag: "etag-v3",
          knownRevision: 3,
          knownTemplateVersion: 2,
          includeInitialData: true,
          includeKv: true,
          includeDashboard: true,
        }),
      }));
      expect(cache.getState("app-1")).toEqual(state2);
      expect(cache.getLatestDocument("app-1")).toEqual({ doc: doc1, etag: "etag-v3" });
      expect(writeDocMock).toHaveBeenLastCalledWith("scope-a", doc1, "etag-v3");
      expect(writeStateMock).toHaveBeenLastCalledWith("scope-a", state2);
    });

    it("clears cooldown on failure so immediate retry succeeds, and skips mismatched doc/state revisions", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(2_000_000);

      const cache = new MiniAppClientCache();
      const prefetcher = createMiniAppBootstrapPrefetcher({
        getStorageKey: () => "scope-b",
        getCache: () => cache,
        cooldownMs: 30_000,
      });

      apiMock.mockRejectedValueOnce(new Error("transient"));
      prefetcher.warm("app-1");
      await flushMicrotasks();
      expect(apiMock).toHaveBeenCalledTimes(1);

      // Immediate retry succeeds because failed fetch cleared lastFetchedAt & inflight
      const mismatchedState = makeState({ revision: 9, templateVersion: 2 });
      const mismatchedDoc = makeDoc({ revision: 8, templateVersion: 2 });
      apiMock.mockResolvedValueOnce({
        state: mismatchedState,
        document: mismatchedDoc,
        notModified: false,
        etag: "etag-bad",
      });
      prefetcher.warm("app-1");
      await flushMicrotasks();
      expect(apiMock).toHaveBeenCalledTimes(2);

      expect(cache.getState("app-1")).toBeNull();
      expect(cache.getLatestDocument("app-1")).toBeNull();
      expect(writeDocMock).not.toHaveBeenCalled();
      expect(writeStateMock).not.toHaveBeenCalled();
    });

    it("aborts inflight requests on dispose and ignores late resolutions", async () => {
      const cache = new MiniAppClientCache();
      let capturedSignal: AbortSignal | undefined;
      let resolveLate!: (value: MiniAppBootstrapResponse) => void;
      apiMock.mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
        capturedSignal = init?.signal;
        return new Promise<MiniAppBootstrapResponse>((resolve) => {
          resolveLate = resolve;
        });
      });

      const prefetcher = createMiniAppBootstrapPrefetcher({
        getStorageKey: () => "scope-c",
        getCache: () => cache,
      });

      prefetcher.warm("app-1");
      expect(capturedSignal?.aborted).toBe(false);

      prefetcher.dispose();
      expect(capturedSignal?.aborted).toBe(true);

      resolveLate({
        state: makeState(),
        document: makeDoc(),
        notModified: false,
        etag: "etag-late",
      });
      await flushMicrotasks();

      expect(cache.getState("app-1")).toBeNull();
      expect(writeDocMock).not.toHaveBeenCalled();
      expect(writeStateMock).not.toHaveBeenCalled();
    });

    it("populates initialQueries, initialKv, and initialDashboard into memory cache and IDB", async () => {
      const cache = new MiniAppClientCache();
      const state = makeState({ revision: 3, data: [{ datasetId: "ds-1", revision: 10 }] });
      const queryResult = { columns: [{ name: "v", type: "decimal" as const }], rows: [[12]], revision: 10 };
      const dashResult = { appId: "app-1", revision: 3, resource: "usage" as const, snapshot: { status: "ready" } } as unknown as MiniAppBootstrapResponse["initialDashboard"] extends { result: infer R } ? R : never;

      applyMiniAppBootstrapInitialData({
        appId: "app-1",
        state,
        bootstrap: {
          initialQueries: [{ queryId: "summary", datasetId: "ds-1", dataRevision: 10, result: queryResult }],
          initialKv: { revision: 3, namespaces: { prefs: { currency: "USD" } } },
          initialDashboard: { resource: "usage", revision: 3, result: dashResult },
        },
        cache,
        scopeKey: "scope-init",
      });

      const key = cache.queryKey({
        appId: "app-1",
        appRevision: 3,
        datasetId: "ds-1",
        dataRevision: 10,
        queryId: "summary",
        parameters: {},
      });
      expect(cache.getQuery(key)).toEqual(queryResult);
      expect(cache.getKv("app-1", 3, "prefs")).toEqual({ currency: "USD" });
      expect(cache.getDashboard("app-1", 3, "usage")).toEqual(dashResult);
      expect(writeQueryMock).toHaveBeenCalledWith("scope-init", expect.objectContaining({ queryId: "summary", cacheKey: key }));
      expect(writeKvMock).toHaveBeenCalledWith("scope-init", { appId: "app-1", revision: 3, namespace: "prefs", entries: { currency: "USD" } });
      expect(writeDashboardMock).toHaveBeenCalledWith("scope-init", { appId: "app-1", revision: 3, resource: "usage", result: dashResult });
    });

    it("warms top 3 active non-Hongguo apps sequentially (concurrency=1) on warmGrid and aborts immediately on cancelPolite", async () => {
      const cache = new MiniAppClientCache();
      let resolveFirst!: (value: MiniAppBootstrapResponse) => void;
      let firstSignal: AbortSignal | undefined;
      apiMock
        .mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) => {
          firstSignal = init?.signal;
          return new Promise<MiniAppBootstrapResponse>((resolve) => { resolveFirst = resolve; });
        })
        .mockResolvedValue({
          state: makeState({ appId: "app-2", revision: 1, templateVersion: 1 }),
          document: makeDoc({ id: "app-2", revision: 1, templateVersion: 1 }),
          notModified: false,
          etag: "e2",
        });

      const prefetcher = createMiniAppBootstrapPrefetcher({
        getStorageKey: () => "scope-grid",
        getCache: () => cache,
      });

      const apps = [
        { ...makeDoc({ id: "app-1", revision: 3, templateVersion: 2 }).app },
        { ...makeDoc({ id: "hongguo", revision: 1, templateVersion: 1, nativeIdentity: "hongguo" }).app },
        { ...makeDoc({ id: "app-2", revision: 1, templateVersion: 1 }).app },
        { ...makeDoc({ id: "app-3", revision: 1, templateVersion: 1 }).app },
        { ...makeDoc({ id: "app-4", revision: 1, templateVersion: 1 }).app },
      ];

      prefetcher.warmGrid(apps);
      await flushMicrotasks();
      expect(apiMock).toHaveBeenCalledTimes(1);
      expect(apiMock).toHaveBeenLastCalledWith("/api/mini-apps/app-1/bootstrap", expect.objectContaining({
        method: "POST",
        background: true,
      }));
      expect(firstSignal?.aborted).toBe(false);

      // Cancel polite warm while app-1 is in flight: aborts app-1 and never warms app-2/app-3/app-4.
      prefetcher.cancelPolite();
      expect(firstSignal?.aborted).toBe(true);
      resolveFirst({ state: makeState(), document: makeDoc(), notModified: false, etag: "e1" });
      await flushMicrotasks();
      expect(apiMock).toHaveBeenCalledTimes(1);
    });
  });
});
