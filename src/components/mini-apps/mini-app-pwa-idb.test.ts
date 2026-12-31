import { describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppQueryResult, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { clearAllStoredPwaData } from "@/lib/pwa-auth-store";
import { MiniAppClientCache, miniAppClientCache } from "./mini-app-client-cache";
import {
  clearAllMiniAppPwaCache,
  deleteMiniAppOwnerCache,
  hydrateCachedMiniAppQueries,
  MINIAPP_IDB_MAX_DOCS,
  OMB_PWA_MINIAPP_CACHE_DB_NAME,
  openMiniAppCacheDb,
  readCachedMiniAppDocument,
  readCachedMiniAppInventory,
  readCachedMiniAppState,
  writeCachedMiniAppDocument,
  writeCachedMiniAppInitialQuery,
  writeCachedMiniAppInventory,
  writeCachedMiniAppState,
} from "./mini-app-pwa-idb";

function createFakeIdbFactory() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const makeStore = (map: Map<string, unknown>, keyPath: string) => {
    const req = <T,>(value: T) => {
      const r: Record<string, unknown> = { result: value, onsuccess: null, onerror: null };
      queueMicrotask(() => (r.onsuccess as (() => void) | null)?.());
      return r;
    };
    return {
      get(key: string) { return req(map.get(key)); },
      getAll() { return req([...map.values()]); },
      put(value: Record<string, unknown>, explicitKey?: string) {
        const k = explicitKey ?? String(value[keyPath]);
        map.set(k, structuredClone(value));
        return req(k);
      },
      delete(key: string) {
        map.delete(key);
        return req(undefined);
      },
      clear() {
        map.clear();
        return req(undefined);
      },
    };
  };

  const factory = {
    open(name: string) {
      const isNew = !databases.has(name);
      if (isNew) databases.set(name, new Map());
      const stores = databases.get(name)!;
      const keyPaths = new Map<string, string>();
      const db = {
        objectStoreNames: {
          contains: (storeName: string) => stores.has(storeName),
        },
        createObjectStore(storeName: string, opts?: { keyPath?: string }) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          if (opts?.keyPath) keyPaths.set(storeName, opts.keyPath);
          return makeStore(stores.get(storeName)!, opts?.keyPath ?? "key");
        },
        transaction(storeNames: string | string[]) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const tx: Record<string, unknown> = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(storeName: string) {
              if (!names.includes(storeName) || !stores.has(storeName)) {
                throw new Error(`Unknown store ${storeName}`);
              }
              return makeStore(stores.get(storeName)!, keyPaths.get(storeName) ?? (storeName === "inventory" ? "ownerKey" : "key"));
            },
          };
          queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
          return tx;
        },
        close() {},
      };
      const openReq: Record<string, unknown> = {
        result: db,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (isNew) (openReq.onupgradeneeded as (() => void) | null)?.();
        (openReq.onsuccess as (() => void) | null)?.();
      });
      return openReq;
    },
  } as unknown as IDBFactory;

  return { factory, databases };
}

const makeSummary = (id: string, revision = 1): MiniAppSummary => ({
  id,
  slug: id,
  title: id,
  description: "",
  status: "active",
  revision,
  templateVersion: 1,
  publisherBotIds: [],
  createdAt: 1,
  updatedAt: 2,
});

const makeDoc = (id: string, revision = 1, html = "<p>ok</p>"): MiniAppDocument => ({
  app: makeSummary(id, revision),
  html,
  bindings: [],
  versions: [],
});

const makeState = (appId: string, revision = 1, dataRevision = 5): MiniAppState => ({
  appId,
  revision,
  templateVersion: 1,
  status: "active",
  data: [{ datasetId: "ds_1", revision: dataRevision }],
});

const makeResult = (revision: number, value: number): MiniAppQueryResult => ({
  columns: [{ name: "v", type: "decimal" }],
  rows: [[value]],
  revision,
});

describe("mini-app-pwa-idb", () => {
  it("isolates inventory, documents, states, and initial queries by ownerKey and enforces LRU cap", async () => {
    const { factory, databases } = createFakeIdbFactory();
    const ownerA = "omb-mini-app:env-a";
    const ownerB = "omb-mini-app:env-b";

    await writeCachedMiniAppInventory(ownerA, [makeSummary("app-1")], factory);
    await writeCachedMiniAppInventory(ownerB, [makeSummary("app-2")], factory);
    expect((await readCachedMiniAppInventory(ownerA, factory))?.map((a) => a.id)).toEqual(["app-1"]);
    expect((await readCachedMiniAppInventory(ownerB, factory))?.map((a) => a.id)).toEqual(["app-2"]);

    await writeCachedMiniAppDocument(ownerA, makeDoc("app-1", 2), '"etag-a"', factory);
    await writeCachedMiniAppState(ownerA, makeState("app-1", 2, 9), factory);
    expect(await readCachedMiniAppDocument(ownerB, "app-1", factory)).toBeNull();
    expect((await readCachedMiniAppDocument(ownerA, "app-1", factory))?.etag).toBe('"etag-a"');
    expect((await readCachedMiniAppState(ownerA, "app-1", factory))?.revision).toBe(2);

    const cache = new MiniAppClientCache();
    const queryKey = cache.queryKey({
      appId: "app-1",
      appRevision: 2,
      datasetId: "ds_1",
      dataRevision: 9,
      queryId: "summary",
      parameters: {},
    });
    await writeCachedMiniAppInitialQuery(
      ownerA,
      {
        appId: "app-1",
        appRevision: 2,
        datasetId: "ds_1",
        dataRevision: 9,
        queryId: "summary",
        cacheKey: queryKey,
        result: makeResult(9, 77),
      },
      factory,
    );

    const hydratedCount = await hydrateCachedMiniAppQueries(ownerA, "app-1", makeState("app-1", 2, 9), cache, factory);
    expect(hydratedCount).toBe(1);
    expect(cache.getQuery(queryKey)?.rows).toEqual([[77]]);

    // Revision mismatch must not hydrate stale query data.
    const cache2 = new MiniAppClientCache();
    expect(await hydrateCachedMiniAppQueries(ownerA, "app-1", makeState("app-1", 2, 10), cache2, factory)).toBe(0);
    expect(cache2.queryCount).toBe(0);

    // LRU cap keeps at most MINIAPP_IDB_MAX_DOCS entries.
    for (let i = 0; i < MINIAPP_IDB_MAX_DOCS + 3; i += 1) {
      await writeCachedMiniAppDocument(ownerA, makeDoc(`lru-${i}`, 1), `"e-${i}"`, factory);
    }
    expect(databases.get(OMB_PWA_MINIAPP_CACHE_DB_NAME)!.get("documents")!.size).toBeLessThanOrEqual(MINIAPP_IDB_MAX_DOCS);

    // Owner-scoped deletion removes only ownerA while keeping ownerB intact.
    await deleteMiniAppOwnerCache(ownerA, factory);
    expect(await readCachedMiniAppInventory(ownerA, factory)).toBeNull();
    expect((await readCachedMiniAppInventory(ownerB, factory))?.map((a) => a.id)).toEqual(["app-2"]);

    // clearAllMiniAppPwaCache clears all stores in the isolated DB without touching omb-pwa-auth-v1.
    await clearAllMiniAppPwaCache(factory);
    expect(await readCachedMiniAppInventory(ownerB, factory)).toBeNull();
    expect(databases.has("omb-pwa-auth-v1")).toBe(false);
  });

  it("purges both memory and IDB Mini App caches when clearAllStoredPwaData runs", async () => {
    const { factory } = createFakeIdbFactory();
    const owner = "omb-mini-app:env-clear";
    miniAppClientCache(owner).setDocument(makeDoc("app-clear", 1), '"etag-1"');
    await writeCachedMiniAppInventory(owner, [makeSummary("app-clear")], factory);
    await writeCachedMiniAppDocument(owner, makeDoc("app-clear", 1), '"etag-1"', factory);

    await clearAllStoredPwaData(factory);
    expect(miniAppClientCache(owner).docCount).toBe(0);
    expect(await readCachedMiniAppInventory(owner, factory)).toBeNull();
    expect(await readCachedMiniAppDocument(owner, "app-clear", factory)).toBeNull();
  });

  it("closes a late IDBDatabase handle when openMiniAppCacheDb resolves after timeout", async () => {
    vi.useFakeTimers();
    try {
      const close = vi.fn();
      const lateDb = { close } as unknown as IDBDatabase;
      const openReq: Record<string, unknown> = {
        result: lateDb,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      const slowFactory = {
        open: () => openReq,
      } as unknown as IDBFactory;

      const opening = openMiniAppCacheDb(slowFactory);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(await opening).toBeNull();
      expect(close).not.toHaveBeenCalled();

      (openReq.onsuccess as (() => void) | null)?.();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
