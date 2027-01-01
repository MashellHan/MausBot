import { describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppQueryResult, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { clearAllStoredPwaData } from "@/lib/pwa-auth-store";
import { MiniAppClientCache, miniAppClientCache } from "./mini-app-client-cache";
import {
  clearAllMiniAppPwaCache,
  closeMiniAppCacheDb,
  deleteCachedMiniAppDashboard,
  deleteCachedMiniAppKv,
  deleteMiniAppOwnerCache,
  hydrateCachedMiniAppQueries,
  hydrateMiniAppBundleIntoCache,
  MINIAPP_IDB_MAX_DOCS,
  OMB_PWA_MINIAPP_CACHE_DB_NAME,
  openMiniAppCacheDb,
  readCachedMiniAppBundle,
  readCachedMiniAppDocument,
  readCachedMiniAppInventory,
  readCachedMiniAppState,
  writeCachedMiniAppDashboard,
  writeCachedMiniAppDocument,
  writeCachedMiniAppInitialQuery,
  writeCachedMiniAppInventory,
  writeCachedMiniAppKv,
  writeCachedMiniAppState,
} from "./mini-app-pwa-idb";

function createFakeIdbFactory() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();
  let openCount = 0;
  let txCount = 0;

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
      openCount += 1;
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
          txCount += 1;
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

  return { factory, databases, getOpenCount: () => openCount, getTxCount: () => txCount };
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

  it("reuses a singleton IDB connection, reads full bundle in one transaction, and persists parameterized queries, KV, and dashboards", async () => {
    const { factory, getOpenCount, getTxCount } = createFakeIdbFactory();
    const owner = "omb-mini-app:env-singleton";
    const state = makeState("app-p", 2, 9);
    const cache = new MiniAppClientCache();
    const paramKey = cache.queryKey({
      appId: "app-p",
      appRevision: 2,
      datasetId: "ds_1",
      dataRevision: 9,
      queryId: "entries",
      parameters: { range: "30d", currency: "CNY" },
    });
    const dashResult = {
      appId: "app-p",
      revision: 2,
      resource: "usage" as const,
      snapshot: { status: "ready" },
    } as unknown as Parameters<typeof writeCachedMiniAppDashboard>[1]["result"];

    await writeCachedMiniAppInventory(owner, [makeSummary("app-p", 2)], factory);
    await writeCachedMiniAppDocument(owner, makeDoc("app-p", 2), '"etag-p"', factory);
    await writeCachedMiniAppState(owner, state, factory);
    await writeCachedMiniAppInitialQuery(
      owner,
      {
        appId: "app-p",
        appRevision: 2,
        datasetId: "ds_1",
        dataRevision: 9,
        queryId: "entries",
        cacheKey: paramKey,
        result: makeResult(9, 123),
      },
      factory,
    );
    await writeCachedMiniAppKv(owner, { appId: "app-p", revision: 2, namespace: "prefs", entries: { tab: "summary" } }, factory);
    await writeCachedMiniAppDashboard(owner, { appId: "app-p", revision: 2, resource: "usage", result: dashResult }, factory);

    // All writes reused the exact same singleton open handle.
    expect(getOpenCount()).toBe(1);

    const txBefore = getTxCount();
    const bundle = await readCachedMiniAppBundle(owner, "app-p", factory);
    expect(getTxCount() - txBefore).toBe(1);
    expect(getOpenCount()).toBe(1);
    expect(bundle.inventory?.map((a) => a.id)).toEqual(["app-p"]);
    expect(bundle.document?.etag).toBe('"etag-p"');
    expect(bundle.state?.revision).toBe(2);

    const hydrated = hydrateMiniAppBundleIntoCache(bundle, "app-p", state, cache);
    expect(hydrated).toEqual({ queries: 1, kv: 1, dashboards: 1 });
    expect(cache.getQuery(paramKey)?.rows).toEqual([[123]]);
    expect(cache.getKv("app-p", 2, "prefs")).toEqual({ tab: "summary" });
    expect(cache.getDashboard("app-p", 2, "usage")).toEqual(dashResult);

    await deleteCachedMiniAppKv(owner, "app-p", "prefs", factory);
    await deleteCachedMiniAppDashboard(owner, "app-p", "usage", factory);
    const afterDelete = await readCachedMiniAppBundle(owner, "app-p", factory);
    expect(afterDelete.kv).toEqual([]);
    expect(afterDelete.dashboards).toEqual([]);

    closeMiniAppCacheDb(factory);
  });

  it("handles benign vs unexpected teardown errors explicitly without swallowing non-benign exceptions", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let closeError: Error | null = null;
      const versionChangeHandlers: Array<() => void> = [];
      const db = {
        objectStoreNames: { contains: () => true },
        set onclose(_fn: (() => void) | null) {},
        set onerror(_fn: (() => void) | null) {},
        set onversionchange(fn: (() => void) | null) {
          if (fn) versionChangeHandlers.push(fn);
        },
        close() {
          if (closeError) throw closeError;
        },
      } as unknown as IDBDatabase;
      const factory = {
        open: () => {
          const req: Record<string, unknown> = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
          queueMicrotask(() => (req.onsuccess as (() => void) | null)?.());
          return req;
        },
      } as unknown as IDBFactory;

      await openMiniAppCacheDb(factory);
      closeError = Object.assign(new Error("already closed"), { name: "InvalidStateError" });
      closeMiniAppCacheDb(factory);
      expect(warnSpy).not.toHaveBeenCalled();

      await openMiniAppCacheDb(factory);
      closeError = new Error("unexpected close failure");
      versionChangeHandlers.at(-1)?.();
      expect(warnSpy).toHaveBeenCalledWith("[mini-app-idb] onversionchange close:", closeError);

      warnSpy.mockClear();
      const listenerError = new Error("cannot attach onclose");
      const hostileDb = {
        objectStoreNames: { contains: () => true },
        set onclose(_fn: (() => void) | null) {
          throw listenerError;
        },
        close() {},
      } as unknown as IDBDatabase;
      const hostileFactory = {
        open: () => {
          const req: Record<string, unknown> = { result: hostileDb, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
          queueMicrotask(() => (req.onsuccess as (() => void) | null)?.());
          return req;
        },
      } as unknown as IDBFactory;
      await openMiniAppCacheDb(hostileFactory);
      expect(warnSpy).toHaveBeenCalledWith("[mini-app-idb] attachSingletonListeners:", listenerError);
      closeMiniAppCacheDb(hostileFactory);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs and runs per-store fallback when a store.clear() throws during clearAllMiniAppPwaCache", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { factory, databases } = createFakeIdbFactory();
    const owner = "omb-mini-app:env-fallback";
    try {
      await writeCachedMiniAppInventory(owner, [makeSummary("app-fb")], factory);
      await writeCachedMiniAppDocument(owner, makeDoc("app-fb", 1), '"etag-fb"', factory);
      closeMiniAppCacheDb(factory);

      let threwOnceForDocuments = false;
      const wrappedFactory = {
        open(name: string, version?: number) {
          const req = (factory as unknown as { open: (n: string, v?: number) => Record<string, unknown> }).open(name, version);
          const originalOnSuccessSetter = Object.getOwnPropertyDescriptor(req, "onsuccess");
          let userOnSuccess: (() => void) | null = null;
          Object.defineProperty(req, "onsuccess", {
            configurable: true,
            get: () => userOnSuccess,
            set: (fn: (() => void) | null) => {
              userOnSuccess = fn
                ? () => {
                    const db = req.result as IDBDatabase;
                    const origTx = db.transaction.bind(db);
                    (db as unknown as { transaction: typeof db.transaction }).transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
                      const tx = origTx(storeNames, mode);
                      const origObjectStore = tx.objectStore.bind(tx);
                      tx.objectStore = (storeName: string) => {
                        const store = origObjectStore(storeName);
                        if (Array.isArray(storeNames) && storeName === "documents" && !threwOnceForDocuments) {
                          threwOnceForDocuments = true;
                          return {
                            ...store,
                            clear() {
                              throw new Error("documents clear boom");
                            },
                          } as unknown as IDBObjectStore;
                        }
                        return store;
                      };
                      return tx;
                    }) as typeof db.transaction;
                    fn();
                  }
                : null;
              if (originalOnSuccessSetter?.set) originalOnSuccessSetter.set.call(req, userOnSuccess);
            },
          });
          return req;
        },
      } as unknown as IDBFactory;

      await clearAllMiniAppPwaCache(wrappedFactory);
      expect(threwOnceForDocuments).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        "[mini-app-idb] failed to clear store documents:",
        expect.objectContaining({ message: "documents clear boom" }),
      );
      expect(databases.get(OMB_PWA_MINIAPP_CACHE_DB_NAME)!.get("inventory")!.size).toBe(0);
      expect(databases.get(OMB_PWA_MINIAPP_CACHE_DB_NAME)!.get("documents")!.size).toBe(0);
      expect(databases.has("omb-pwa-auth-v1")).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("resets a poisoned singleton when db.transaction() throws InvalidStateError and cleanly reopens on the next read", async () => {
    const { factory, getOpenCount } = createFakeIdbFactory();
    const owner = "omb-mini-app:env-recover";
    await writeCachedMiniAppInventory(owner, [makeSummary("app-rec")], factory);
    await writeCachedMiniAppDocument(owner, makeDoc("app-rec", 2), '"etag-rec"', factory);
    await writeCachedMiniAppState(owner, makeState("app-rec", 2, 7), factory);
    expect(getOpenCount()).toBe(1);

    // Poison the live singleton handle so db.transaction() synchronously throws InvalidStateError (Safari background suspend).
    const firstDb = await openMiniAppCacheDb(factory);
    expect(firstDb).not.toBeNull();
    const closeSpy = vi.spyOn(firstDb!, "close");
    (firstDb as unknown as { transaction: () => never }).transaction = () => {
      throw Object.assign(new Error("The database connection is closing."), { name: "InvalidStateError" });
    };

    // First read fails gracefully with fallback, AND evicts/closes the poisoned singleton.
    expect(await readCachedMiniAppInventory(owner, factory)).toBeNull();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Next read re-opens a fresh connection and succeeds.
    expect((await readCachedMiniAppInventory(owner, factory))?.map((a) => a.id)).toEqual(["app-rec"]);
    expect(getOpenCount()).toBe(2);

    // Also verify readCachedMiniAppBundle recovers from a poisoned singleton.
    const secondDb = await openMiniAppCacheDb(factory);
    const secondCloseSpy = vi.spyOn(secondDb!, "close");
    (secondDb as unknown as { transaction: () => never }).transaction = () => {
      throw Object.assign(new Error("The database connection is closing."), { name: "InvalidStateError" });
    };
    const failedBundle = await readCachedMiniAppBundle(owner, "app-rec", factory);
    expect(failedBundle.document).toBeNull();
    expect(secondCloseSpy).toHaveBeenCalledTimes(1);

    const recoveredBundle = await readCachedMiniAppBundle(owner, "app-rec", factory);
    expect(recoveredBundle.document?.etag).toBe('"etag-rec"');
    expect(recoveredBundle.state?.revision).toBe(2);
    expect(getOpenCount()).toBe(3);

    closeMiniAppCacheDb(factory);
  });

  it("closes an in-flight openMiniAppCacheDb handle and does not store it when closeMiniAppCacheDb is called mid-open", async () => {
    const firstClose = vi.fn();
    const secondClose = vi.fn();
    const firstDb = {
      objectStoreNames: { contains: () => true },
      close: firstClose,
    } as unknown as IDBDatabase;
    const secondDb = {
      objectStoreNames: { contains: () => true },
      close: secondClose,
    } as unknown as IDBDatabase;

    const reqs: Array<Record<string, unknown>> = [];
    const raceFactory = {
      open: () => {
        const idx = reqs.length;
        const req: Record<string, unknown> = {
          result: idx === 0 ? firstDb : secondDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        reqs.push(req);
        return req;
      },
    } as unknown as IDBFactory;

    const firstOpen = openMiniAppCacheDb(raceFactory);
    expect(reqs).toHaveLength(1);

    // Logout / clearAllMiniAppPwaCache calls closeMiniAppCacheDb while the first open is still in flight.
    closeMiniAppCacheDb(raceFactory);

    // Now the stale first open finally completes.
    (reqs[0]!.onsuccess as (() => void) | null)?.();
    expect(await firstOpen).toBeNull();
    expect(firstClose).toHaveBeenCalledTimes(1);

    // A subsequent open must NOT see firstDb cached in the singleton; it opens fresh secondDb.
    const secondOpen = openMiniAppCacheDb(raceFactory);
    expect(reqs).toHaveLength(2);
    (reqs[1]!.onsuccess as (() => void) | null)?.();
    expect(await secondOpen).toBe(secondDb);
    expect(secondClose).not.toHaveBeenCalled();

    closeMiniAppCacheDb(raceFactory);
    expect(secondClose).toHaveBeenCalledTimes(1);
  });
});
