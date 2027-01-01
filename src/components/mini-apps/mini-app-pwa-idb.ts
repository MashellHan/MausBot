import type {
  MiniAppDashboardReadResult,
  MiniAppDocument,
  MiniAppQueryResult,
  MiniAppState,
  MiniAppSummary,
} from "../../../shared/mini-apps.ts";
import type { MiniAppClientCache } from "./mini-app-client-cache.ts";

export const OMB_PWA_MINIAPP_CACHE_DB_NAME = "omb-pwa-miniapp-cache-v1";
export const OMB_PWA_MINIAPP_CACHE_DB_VERSION = 2;
export const OMB_PWA_MINIAPP_INVENTORY_STORE = "inventory";
export const OMB_PWA_MINIAPP_DOC_STORE = "documents";
export const OMB_PWA_MINIAPP_STATE_STORE = "states";
export const OMB_PWA_MINIAPP_QUERY_STORE = "queries";
export const OMB_PWA_MINIAPP_KV_STORE = "kv";
export const OMB_PWA_MINIAPP_DASHBOARD_STORE = "dashboard";

const ALL_STORES = [
  OMB_PWA_MINIAPP_INVENTORY_STORE,
  OMB_PWA_MINIAPP_DOC_STORE,
  OMB_PWA_MINIAPP_STATE_STORE,
  OMB_PWA_MINIAPP_QUERY_STORE,
  OMB_PWA_MINIAPP_KV_STORE,
  OMB_PWA_MINIAPP_DASHBOARD_STORE,
] as const;

export const MINIAPP_IDB_MAX_DOCS = 12;
export const MINIAPP_IDB_MAX_DOC_BYTES = 8 * 1024 * 1024;
export const MINIAPP_IDB_MAX_QUERY_BYTES = 4 * 1024 * 1024;
export const MINIAPP_IDB_MAX_QUERY_ENTRY_BYTES = 512 * 1024;
export const MINIAPP_IDB_MAX_KV_BYTES = 256 * 1024;
export const MINIAPP_IDB_MAX_KV_ENTRY_BYTES = 64 * 1024;
export const MINIAPP_IDB_MAX_DASHBOARD_BYTES = 4 * 1024 * 1024;
export const MINIAPP_IDB_MAX_DASHBOARD_ENTRY_BYTES = 1_500_000;
const IDB_OP_TIMEOUT_MS = 2_000;

export interface CachedMiniAppInventory {
  ownerKey: string;
  apps: MiniAppSummary[];
  savedAt: number;
}

export interface CachedMiniAppDocument {
  key: string;
  ownerKey: string;
  appId: string;
  revision: number;
  templateVersion: number;
  etag: string | null;
  doc: MiniAppDocument;
  bytes: number;
  savedAt: number;
}

export interface CachedMiniAppState {
  key: string;
  ownerKey: string;
  appId: string;
  state: MiniAppState;
  savedAt: number;
}

export interface CachedMiniAppQuery {
  key: string;
  ownerKey: string;
  appId: string;
  appRevision: number;
  datasetId: string;
  dataRevision: number;
  queryId: string;
  cacheKey: string;
  result: MiniAppQueryResult;
  bytes: number;
  savedAt: number;
}

export interface CachedMiniAppKv {
  key: string;
  ownerKey: string;
  appId: string;
  revision: number;
  namespace: string;
  entries: Record<string, unknown>;
  bytes: number;
  savedAt: number;
}

export interface CachedMiniAppDashboard {
  key: string;
  ownerKey: string;
  appId: string;
  revision: number;
  resource: string;
  result: MiniAppDashboardReadResult;
  bytes: number;
  savedAt: number;
}

export interface CachedMiniAppBundle {
  inventory: MiniAppSummary[] | null;
  document: { doc: MiniAppDocument; etag: string | null; savedAt: number } | null;
  state: MiniAppState | null;
  queries: CachedMiniAppQuery[];
  kv: CachedMiniAppKv[];
  dashboards: CachedMiniAppDashboard[];
}

interface SingletonEntry {
  db: IDBDatabase | null;
  opening: Promise<IDBDatabase | null> | null;
  generation: number;
}

const singletonByFactory = new WeakMap<IDBFactory, SingletonEntry>();

function resolveIdbFactory(idbFactory?: IDBFactory): IDBFactory | null {
  if (idbFactory) return idbFactory;
  try {
    return typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    return null;
  }
}

function getSingletonEntry(factory: IDBFactory): SingletonEntry {
  let entry = singletonByFactory.get(factory);
  if (!entry) {
    entry = { db: null, opening: null, generation: 0 };
    singletonByFactory.set(factory, entry);
  }
  return entry;
}

const BENIGN_DB_TEARDOWN_ERROR_NAMES = new Set(["InvalidStateError", "AbortError", "NotFoundError"]);

function errorNameOf(error: unknown): string {
  return error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "";
}

function handleDbTeardownError(context: string, error: unknown): void {
  if (BENIGN_DB_TEARDOWN_ERROR_NAMES.has(errorNameOf(error))) return;
  console.warn(`[mini-app-idb] ${context}:`, error);
}

function closeDbSafely(db: IDBDatabase | null | undefined, context: string): void {
  if (!db) return;
  try {
    db.close?.();
  } catch (error) {
    handleDbTeardownError(context, error);
  }
}

export function closeMiniAppCacheDb(idbFactory?: IDBFactory): void {
  const factory = resolveIdbFactory(idbFactory);
  if (!factory) return;
  const entry = singletonByFactory.get(factory);
  if (!entry) return;
  const db = entry.db;
  entry.generation += 1;
  entry.db = null;
  entry.opening = null;
  closeDbSafely(db, "closeMiniAppCacheDb");
}

function withTimeout<T>(
  fallback: T,
  run: (finish: (value: T) => boolean) => void,
  onError?: (error: unknown) => void,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      resolve(value);
      return true;
    };
    const timer = setTimeout(() => finish(fallback), IDB_OP_TIMEOUT_MS);
    try {
      run(finish);
    } catch (error) {
      onError?.(error);
      finish(fallback);
    }
  });
}

function resetSingletonOnInvalidState(factory: IDBFactory | null, error: unknown): void {
  if (factory && errorNameOf(error) === "InvalidStateError") closeMiniAppCacheDb(factory);
}

function entryKey(ownerKey: string, suffix: string): string {
  return `${ownerKey}\0${suffix}`;
}

function approxBytes(value: unknown): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function attachSingletonListeners(factory: IDBFactory, db: IDBDatabase): void {
  const reset = () => {
    const entry = singletonByFactory.get(factory);
    if (entry && entry.db === db) entry.db = null;
  };
  try {
    db.onclose = reset;
    db.onerror = reset;
    db.onversionchange = () => {
      reset();
      closeDbSafely(db, "onversionchange close");
    };
  } catch (error) {
    reset();
    handleDbTeardownError("attachSingletonListeners", error);
  }
}

function ensureStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(OMB_PWA_MINIAPP_INVENTORY_STORE)) {
    db.createObjectStore(OMB_PWA_MINIAPP_INVENTORY_STORE, { keyPath: "ownerKey" });
  }
  for (const storeName of [
    OMB_PWA_MINIAPP_DOC_STORE,
    OMB_PWA_MINIAPP_STATE_STORE,
    OMB_PWA_MINIAPP_QUERY_STORE,
    OMB_PWA_MINIAPP_KV_STORE,
    OMB_PWA_MINIAPP_DASHBOARD_STORE,
  ]) {
    if (!db.objectStoreNames.contains(storeName)) {
      db.createObjectStore(storeName, { keyPath: "key" });
    }
  }
}

export function openMiniAppCacheDb(idbFactory?: IDBFactory): Promise<IDBDatabase | null> {
  const factory = resolveIdbFactory(idbFactory);
  if (!factory || typeof factory.open !== "function") return Promise.resolve(null);
  const entry = getSingletonEntry(factory);
  if (entry.db) return Promise.resolve(entry.db);
  if (entry.opening) return entry.opening;

  const openGen = entry.generation;
  const opening = withTimeout<IDBDatabase | null>(null, (finish) => {
    const req = factory.open(OMB_PWA_MINIAPP_CACHE_DB_NAME, OMB_PWA_MINIAPP_CACHE_DB_VERSION);
    req.onupgradeneeded = () => {
      ensureStores(req.result);
    };
    req.onsuccess = () => {
      const db = req.result;
      if (entry.generation !== openGen) {
        closeDbSafely(db, "stale openMiniAppCacheDb close");
        finish(null);
        return;
      }
      if (!finish(db)) {
        closeDbSafely(db, "late openMiniAppCacheDb close");
        return;
      }
      if (db) {
        entry.db = db;
        attachSingletonListeners(factory, db);
      }
    };
    req.onerror = () => finish(null);
    req.onblocked = () => finish(null);
  }).finally(() => {
    if (entry.opening === opening) entry.opening = null;
  });

  entry.opening = opening;
  return opening;
}

async function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fallback: T,
  idbFactory: IDBFactory | undefined,
  work: (store: IDBObjectStore, tx: IDBTransaction, finish: (value: T) => void) => void,
): Promise<T> {
  const factory = resolveIdbFactory(idbFactory);
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return fallback;
  if (!db.objectStoreNames.contains(storeName)) return fallback;
  return withTimeout(
    fallback,
    (finish) => {
      const tx = db.transaction(storeName, mode);
      tx.onerror = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(fallback);
      };
      tx.onabort = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(fallback);
      };
      work(tx.objectStore(storeName), tx, finish);
    },
    () => { if (factory) closeMiniAppCacheDb(factory); },
  );
}

function getAllFromStore<T>(store: IDBObjectStore, cb: (rows: T[]) => void): void {
  if (typeof store.getAll === "function") {
    const req = store.getAll();
    req.onsuccess = () => cb(Array.isArray(req.result) ? (req.result as T[]) : []);
    req.onerror = () => cb([]);
    return;
  }
  const rows: T[] = [];
  if (typeof store.openCursor !== "function") {
    cb(rows);
    return;
  }
  const req = store.openCursor();
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) {
      cb(rows);
      return;
    }
    rows.push(cursor.value as T);
    cursor.continue();
  };
  req.onerror = () => cb(rows);
}

export async function readCachedMiniAppBundle(
  ownerKey: string | null | undefined,
  appId: string,
  idbFactory?: IDBFactory,
): Promise<CachedMiniAppBundle> {
  const empty: CachedMiniAppBundle = {
    inventory: null,
    document: null,
    state: null,
    queries: [],
    kv: [],
    dashboards: [],
  };
  if (!ownerKey || !appId) return empty;
  const factory = resolveIdbFactory(idbFactory);
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return empty;
  const presentStores = ALL_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (presentStores.length === 0) return empty;
  const appKey = entryKey(ownerKey, appId);

  return withTimeout<CachedMiniAppBundle>(
    empty,
    (finish) => {
      const result: CachedMiniAppBundle = {
        inventory: null,
        document: null,
        state: null,
        queries: [],
        kv: [],
        dashboards: [],
      };
      let remaining = presentStores.length;
      const stepDone = () => {
        remaining -= 1;
        if (remaining <= 0) finish(result);
      };
      const tx = db.transaction([...presentStores], "readonly");
      tx.onerror = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(result);
      };
      tx.onabort = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(result);
      };

      if (presentStores.includes(OMB_PWA_MINIAPP_INVENTORY_STORE)) {
        const req = tx.objectStore(OMB_PWA_MINIAPP_INVENTORY_STORE).get(ownerKey);
        req.onsuccess = () => {
          const rec = req.result as CachedMiniAppInventory | undefined;
          if (rec && rec.ownerKey === ownerKey && Array.isArray(rec.apps)) result.inventory = rec.apps;
          stepDone();
        };
        req.onerror = () => stepDone();
      }
      if (presentStores.includes(OMB_PWA_MINIAPP_DOC_STORE)) {
        const req = tx.objectStore(OMB_PWA_MINIAPP_DOC_STORE).get(appKey);
        req.onsuccess = () => {
          const rec = req.result as CachedMiniAppDocument | undefined;
          if (rec && rec.ownerKey === ownerKey && rec.appId === appId && rec.doc?.app?.id === appId) {
            result.document = { doc: rec.doc, etag: rec.etag ?? null, savedAt: rec.savedAt };
          }
          stepDone();
        };
        req.onerror = () => stepDone();
      }
      if (presentStores.includes(OMB_PWA_MINIAPP_STATE_STORE)) {
        const req = tx.objectStore(OMB_PWA_MINIAPP_STATE_STORE).get(appKey);
        req.onsuccess = () => {
          const rec = req.result as CachedMiniAppState | undefined;
          if (rec && rec.ownerKey === ownerKey && rec.appId === appId && rec.state?.appId === appId) {
            result.state = rec.state;
          }
          stepDone();
        };
        req.onerror = () => stepDone();
      }
      if (presentStores.includes(OMB_PWA_MINIAPP_QUERY_STORE)) {
        getAllFromStore<CachedMiniAppQuery>(tx.objectStore(OMB_PWA_MINIAPP_QUERY_STORE), (rows) => {
          result.queries = rows.filter((row) => row.ownerKey === ownerKey && row.appId === appId);
          stepDone();
        });
      }
      if (presentStores.includes(OMB_PWA_MINIAPP_KV_STORE)) {
        getAllFromStore<CachedMiniAppKv>(tx.objectStore(OMB_PWA_MINIAPP_KV_STORE), (rows) => {
          result.kv = rows.filter((row) => row.ownerKey === ownerKey && row.appId === appId);
          stepDone();
        });
      }
      if (presentStores.includes(OMB_PWA_MINIAPP_DASHBOARD_STORE)) {
        getAllFromStore<CachedMiniAppDashboard>(tx.objectStore(OMB_PWA_MINIAPP_DASHBOARD_STORE), (rows) => {
          result.dashboards = rows.filter((row) => row.ownerKey === ownerKey && row.appId === appId);
          stepDone();
        });
      }
    },
    () => { if (factory) closeMiniAppCacheDb(factory); },
  );
}

export function hydrateMiniAppBundleIntoCache(
  bundle: CachedMiniAppBundle,
  appId: string,
  state: MiniAppState,
  targetCache: MiniAppClientCache,
): { queries: number; kv: number; dashboards: number } {
  const datasetRevs = new Map(state.data.map((entry) => [entry.datasetId, entry.revision]));
  let queries = 0;
  for (const row of bundle.queries) {
    if (row.appId !== appId || row.appRevision !== state.revision) continue;
    if (datasetRevs.get(row.datasetId) !== row.dataRevision) continue;
    const prefix = `${row.appId}:${row.appRevision}:${row.datasetId}:${row.dataRevision}:${row.queryId}:`;
    if (!row.cacheKey.startsWith(prefix) || !row.cacheKey.endsWith(":")) continue;
    if (targetCache.getQuery(row.cacheKey) === null) {
      targetCache.setQuery(
        row.cacheKey,
        { appId: row.appId, appRevision: row.appRevision, datasetId: row.datasetId, dataRevision: row.dataRevision },
        row.result,
      );
    }
    queries += 1;
  }
  let kv = 0;
  for (const row of bundle.kv) {
    if (row.appId !== appId || row.revision !== state.revision) continue;
    if (targetCache.getKv(appId, state.revision, row.namespace) === null) {
      targetCache.setKvNamespace(appId, state.revision, row.namespace, row.entries);
    }
    kv += 1;
  }
  let dashboards = 0;
  for (const row of bundle.dashboards) {
    if (row.appId !== appId || row.revision !== state.revision) continue;
    if (targetCache.getDashboard(appId, state.revision, row.resource) === null) {
      targetCache.setDashboard(appId, state.revision, row.resource, row.result);
    }
    dashboards += 1;
  }
  return { queries, kv, dashboards };
}

export async function readCachedMiniAppInventory(
  ownerKey: string | null | undefined,
  idbFactory?: IDBFactory,
): Promise<MiniAppSummary[] | null> {
  if (!ownerKey) return null;
  return runTx<MiniAppSummary[] | null>(
    OMB_PWA_MINIAPP_INVENTORY_STORE,
    "readonly",
    null,
    idbFactory,
    (store, _tx, finish) => {
      const req = store.get(ownerKey);
      req.onsuccess = () => {
        const record = req.result as CachedMiniAppInventory | undefined;
        if (record && record.ownerKey === ownerKey && Array.isArray(record.apps)) {
          finish(record.apps);
        } else {
          finish(null);
        }
      };
      req.onerror = () => finish(null);
    },
  );
}

export async function writeCachedMiniAppInventory(
  ownerKey: string | null | undefined,
  apps: MiniAppSummary[],
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey) return;
  const record: CachedMiniAppInventory = { ownerKey, apps, savedAt: Date.now() };
  await runTx<void>(OMB_PWA_MINIAPP_INVENTORY_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    store.put(record);
    tx.oncomplete = () => finish(undefined);
  });
}

export async function readCachedMiniAppDocument(
  ownerKey: string | null | undefined,
  appId: string,
  idbFactory?: IDBFactory,
): Promise<{ doc: MiniAppDocument; etag: string | null; savedAt: number } | null> {
  if (!ownerKey || !appId) return null;
  const key = entryKey(ownerKey, appId);
  return runTx<{ doc: MiniAppDocument; etag: string | null; savedAt: number } | null>(
    OMB_PWA_MINIAPP_DOC_STORE,
    "readonly",
    null,
    idbFactory,
    (store, _tx, finish) => {
      const req = store.get(key);
      req.onsuccess = () => {
        const record = req.result as CachedMiniAppDocument | undefined;
        if (record && record.ownerKey === ownerKey && record.appId === appId && record.doc?.app?.id === appId) {
          finish({ doc: record.doc, etag: record.etag ?? null, savedAt: record.savedAt });
        } else {
          finish(null);
        }
      };
      req.onerror = () => finish(null);
    },
  );
}

export async function writeCachedMiniAppDocument(
  ownerKey: string | null | undefined,
  doc: MiniAppDocument,
  etag: string | null,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !doc?.app?.id) return;
  const bytes = approxBytes(doc);
  if (!Number.isFinite(bytes) || bytes > MINIAPP_IDB_MAX_DOC_BYTES) return;
  const key = entryKey(ownerKey, doc.app.id);
  const record: CachedMiniAppDocument = {
    key,
    ownerKey,
    appId: doc.app.id,
    revision: doc.app.revision,
    templateVersion: doc.app.templateVersion,
    etag,
    doc,
    bytes,
    savedAt: Date.now(),
  };
  await runTx<void>(OMB_PWA_MINIAPP_DOC_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    getAllFromStore<CachedMiniAppDocument>(store, (rows) => {
      const others = rows
        .filter((row) => row.key !== key)
        .sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0));
      let totalBytes = bytes + others.reduce((sum, row) => sum + (row.bytes || 0), 0);
      let count = 1 + others.length;
      for (const candidate of others) {
        if (count <= MINIAPP_IDB_MAX_DOCS && totalBytes <= MINIAPP_IDB_MAX_DOC_BYTES) break;
        store.delete(candidate.key);
        totalBytes = Math.max(0, totalBytes - (candidate.bytes || 0));
        count -= 1;
      }
      store.put(record);
    });
    tx.oncomplete = () => finish(undefined);
  });
}

export async function readCachedMiniAppState(
  ownerKey: string | null | undefined,
  appId: string,
  idbFactory?: IDBFactory,
): Promise<MiniAppState | null> {
  if (!ownerKey || !appId) return null;
  const key = entryKey(ownerKey, appId);
  return runTx<MiniAppState | null>(OMB_PWA_MINIAPP_STATE_STORE, "readonly", null, idbFactory, (store, _tx, finish) => {
    const req = store.get(key);
    req.onsuccess = () => {
      const record = req.result as CachedMiniAppState | undefined;
      if (record && record.ownerKey === ownerKey && record.appId === appId && record.state?.appId === appId) {
        finish(record.state);
      } else {
        finish(null);
      }
    };
    req.onerror = () => finish(null);
  });
}

export async function writeCachedMiniAppState(
  ownerKey: string | null | undefined,
  state: MiniAppState,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !state?.appId) return;
  const record: CachedMiniAppState = {
    key: entryKey(ownerKey, state.appId),
    ownerKey,
    appId: state.appId,
    state,
    savedAt: Date.now(),
  };
  await runTx<void>(OMB_PWA_MINIAPP_STATE_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    store.put(record);
    tx.oncomplete = () => finish(undefined);
  });
}

export async function writeCachedMiniAppInitialQuery(
  ownerKey: string | null | undefined,
  input: {
    appId: string;
    appRevision: number;
    datasetId: string;
    dataRevision: number;
    queryId: string;
    cacheKey: string;
    result: MiniAppQueryResult;
  },
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey) return;
  const bytes = approxBytes(input.result);
  if (!Number.isFinite(bytes) || bytes > MINIAPP_IDB_MAX_QUERY_ENTRY_BYTES || bytes > MINIAPP_IDB_MAX_QUERY_BYTES) return;
  const key = entryKey(ownerKey, input.cacheKey);
  const record: CachedMiniAppQuery = {
    key,
    ownerKey,
    appId: input.appId,
    appRevision: input.appRevision,
    datasetId: input.datasetId,
    dataRevision: input.dataRevision,
    queryId: input.queryId,
    cacheKey: input.cacheKey,
    result: input.result,
    bytes,
    savedAt: Date.now(),
  };
  await runTx<void>(OMB_PWA_MINIAPP_QUERY_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    getAllFromStore<CachedMiniAppQuery>(store, (rows) => {
      const stale = rows.filter(
        (row) =>
          row.key === key
          || (row.ownerKey === ownerKey
            && row.appId === input.appId
            && row.queryId === input.queryId
            && (row.appRevision !== input.appRevision || row.dataRevision !== input.dataRevision)),
      );
      const staleKeys = new Set(stale.map((row) => row.key));
      for (const row of stale) {
        if (row.key !== key) store.delete(row.key);
      }
      const survivors = rows
        .filter((row) => !staleKeys.has(row.key))
        .sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0));
      let totalBytes = bytes + survivors.reduce((sum, row) => sum + (row.bytes || 0), 0);
      for (const candidate of survivors) {
        if (totalBytes <= MINIAPP_IDB_MAX_QUERY_BYTES) break;
        store.delete(candidate.key);
        totalBytes = Math.max(0, totalBytes - (candidate.bytes || 0));
      }
      store.put(record);
    });
    tx.oncomplete = () => finish(undefined);
  });
}

export async function writeCachedMiniAppKv(
  ownerKey: string | null | undefined,
  input: { appId: string; revision: number; namespace: string; entries: Record<string, unknown> },
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !input.appId || !input.namespace) return;
  const bytes = approxBytes(input.entries);
  if (!Number.isFinite(bytes) || bytes > MINIAPP_IDB_MAX_KV_ENTRY_BYTES || bytes > MINIAPP_IDB_MAX_KV_BYTES) return;
  const key = entryKey(ownerKey, `${input.appId}:${input.namespace}`);
  const record: CachedMiniAppKv = {
    key,
    ownerKey,
    appId: input.appId,
    revision: input.revision,
    namespace: input.namespace,
    entries: input.entries,
    bytes,
    savedAt: Date.now(),
  };
  await runTx<void>(OMB_PWA_MINIAPP_KV_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    getAllFromStore<CachedMiniAppKv>(store, (rows) => {
      const others = rows
        .filter((row) => row.key !== key)
        .sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0));
      let totalBytes = bytes + others.reduce((sum, row) => sum + (row.bytes || 0), 0);
      for (const candidate of others) {
        if (totalBytes <= MINIAPP_IDB_MAX_KV_BYTES) break;
        store.delete(candidate.key);
        totalBytes = Math.max(0, totalBytes - (candidate.bytes || 0));
      }
      store.put(record);
    });
    tx.oncomplete = () => finish(undefined);
  });
}

export async function deleteCachedMiniAppKv(
  ownerKey: string | null | undefined,
  appId: string,
  namespace?: string,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !appId) return;
  await runTx<void>(OMB_PWA_MINIAPP_KV_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    if (namespace) {
      store.delete(entryKey(ownerKey, `${appId}:${namespace}`));
    } else {
      getAllFromStore<CachedMiniAppKv>(store, (rows) => {
        for (const row of rows) {
          if (row.ownerKey === ownerKey && row.appId === appId) store.delete(row.key);
        }
      });
    }
    tx.oncomplete = () => finish(undefined);
  });
}

export async function writeCachedMiniAppDashboard(
  ownerKey: string | null | undefined,
  input: { appId: string; revision: number; resource: string; result: MiniAppDashboardReadResult },
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !input.appId || !input.resource) return;
  const bytes = approxBytes(input.result);
  if (!Number.isFinite(bytes) || bytes > MINIAPP_IDB_MAX_DASHBOARD_ENTRY_BYTES || bytes > MINIAPP_IDB_MAX_DASHBOARD_BYTES) return;
  const key = entryKey(ownerKey, `${input.appId}:${input.resource}`);
  const record: CachedMiniAppDashboard = {
    key,
    ownerKey,
    appId: input.appId,
    revision: input.revision,
    resource: input.resource,
    result: input.result,
    bytes,
    savedAt: Date.now(),
  };
  await runTx<void>(OMB_PWA_MINIAPP_DASHBOARD_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    getAllFromStore<CachedMiniAppDashboard>(store, (rows) => {
      const others = rows
        .filter((row) => row.key !== key)
        .sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0));
      let totalBytes = bytes + others.reduce((sum, row) => sum + (row.bytes || 0), 0);
      for (const candidate of others) {
        if (totalBytes <= MINIAPP_IDB_MAX_DASHBOARD_BYTES) break;
        store.delete(candidate.key);
        totalBytes = Math.max(0, totalBytes - (candidate.bytes || 0));
      }
      store.put(record);
    });
    tx.oncomplete = () => finish(undefined);
  });
}

export async function deleteCachedMiniAppDashboard(
  ownerKey: string | null | undefined,
  appId: string,
  resource?: string,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !appId) return;
  await runTx<void>(OMB_PWA_MINIAPP_DASHBOARD_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
    if (resource) {
      store.delete(entryKey(ownerKey, `${appId}:${resource}`));
    } else {
      getAllFromStore<CachedMiniAppDashboard>(store, (rows) => {
        for (const row of rows) {
          if (row.ownerKey === ownerKey && row.appId === appId) store.delete(row.key);
        }
      });
    }
    tx.oncomplete = () => finish(undefined);
  });
}

export async function hydrateCachedMiniAppQueries(
  ownerKey: string | null | undefined,
  appId: string,
  state: MiniAppState,
  targetCache: MiniAppClientCache,
  idbFactory?: IDBFactory,
): Promise<number> {
  if (!ownerKey || !appId) return 0;
  const datasetRevs = new Map(state.data.map((entry) => [entry.datasetId, entry.revision]));
  const rows = await runTx<CachedMiniAppQuery[]>(
    OMB_PWA_MINIAPP_QUERY_STORE,
    "readonly",
    [],
    idbFactory,
    (store, _tx, finish) => {
      getAllFromStore<CachedMiniAppQuery>(store, finish);
    },
  );
  let hydrated = 0;
  for (const row of rows) {
    if (row.ownerKey !== ownerKey || row.appId !== appId || row.appRevision !== state.revision) continue;
    if (datasetRevs.get(row.datasetId) !== row.dataRevision) continue;
    const prefix = `${row.appId}:${row.appRevision}:${row.datasetId}:${row.dataRevision}:${row.queryId}:`;
    if (!row.cacheKey.startsWith(prefix) || !row.cacheKey.endsWith(":")) continue;
    if (targetCache.getQuery(row.cacheKey) === null) {
      targetCache.setQuery(
        row.cacheKey,
        { appId: row.appId, appRevision: row.appRevision, datasetId: row.datasetId, dataRevision: row.dataRevision },
        row.result,
      );
    }
    hydrated += 1;
  }
  return hydrated;
}

export async function invalidateCachedMiniAppInIdb(
  ownerKey: string | null | undefined,
  appId: string,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey || !appId) return;
  const factory = resolveIdbFactory(idbFactory);
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return;
  const key = entryKey(ownerKey, appId);
  const stores = [
    OMB_PWA_MINIAPP_DOC_STORE,
    OMB_PWA_MINIAPP_STATE_STORE,
    OMB_PWA_MINIAPP_QUERY_STORE,
    OMB_PWA_MINIAPP_KV_STORE,
    OMB_PWA_MINIAPP_DASHBOARD_STORE,
  ].filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) return;
  await withTimeout<void>(
    undefined,
    (finish) => {
      const tx = db.transaction(stores, "readwrite");
      tx.oncomplete = () => finish(undefined);
      tx.onerror = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(undefined);
      };
      tx.onabort = () => {
        resetSingletonOnInvalidState(factory, tx.error);
        finish(undefined);
      };
      if (stores.includes(OMB_PWA_MINIAPP_DOC_STORE)) tx.objectStore(OMB_PWA_MINIAPP_DOC_STORE).delete(key);
      if (stores.includes(OMB_PWA_MINIAPP_STATE_STORE)) tx.objectStore(OMB_PWA_MINIAPP_STATE_STORE).delete(key);
      for (const storeName of [OMB_PWA_MINIAPP_QUERY_STORE, OMB_PWA_MINIAPP_KV_STORE, OMB_PWA_MINIAPP_DASHBOARD_STORE]) {
        if (!stores.includes(storeName)) continue;
        const store = tx.objectStore(storeName);
        getAllFromStore<{ key?: string; ownerKey?: string; appId?: string }>(store, (rows) => {
          for (const row of rows) {
            if (row.ownerKey === ownerKey && row.appId === appId && typeof row.key === "string") store.delete(row.key);
          }
        });
      }
    },
    () => { if (factory) closeMiniAppCacheDb(factory); },
  );
}

export async function deleteMiniAppOwnerCache(
  ownerKey: string | null | undefined,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey) return;
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return;
  const stores = ALL_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) {
    closeMiniAppCacheDb(idbFactory);
    return;
  }
  try {
    await withTimeout<void>(undefined, (finish) => {
      const tx = db.transaction([...stores], "readwrite");
      tx.oncomplete = () => finish(undefined);
      tx.onerror = () => finish(undefined);
      tx.onabort = () => finish(undefined);
      for (const storeName of stores) {
        const store = tx.objectStore(storeName);
        if (storeName === OMB_PWA_MINIAPP_INVENTORY_STORE) {
          store.delete(ownerKey);
          continue;
        }
        getAllFromStore<{ key?: string; ownerKey?: string }>(store, (rows) => {
          for (const row of rows) {
            if (row.ownerKey === ownerKey && typeof row.key === "string") store.delete(row.key);
          }
        });
      }
    });
  } finally {
    closeMiniAppCacheDb(idbFactory);
  }
}

async function clearSingleStoreFallback(
  db: IDBDatabase,
  storeName: string,
): Promise<boolean> {
  return withTimeout<boolean>(false, (finish) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.oncomplete = () => finish(true);
    tx.onerror = () => finish(false);
    tx.onabort = () => finish(false);
    const store = tx.objectStore(storeName);
    if (typeof store.clear === "function") {
      const req = store.clear();
      req.onerror = () => finish(false);
      return;
    }
    finish(true);
  });
}

export async function clearAllMiniAppPwaCache(idbFactory?: IDBFactory): Promise<void> {
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return;
  const stores = ALL_STORES.filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) {
    closeMiniAppCacheDb(idbFactory);
    return;
  }
  try {
    const failedStores: string[] = [];
    const txCompleted = await withTimeout<boolean>(false, (finish) => {
      const tx = db.transaction([...stores], "readwrite");
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      for (const storeName of stores) {
        try {
          const store = tx.objectStore(storeName);
          if (typeof store.clear === "function") {
            const req = store.clear();
            req.onerror = () => {
              failedStores.push(storeName);
              console.warn(`[mini-app-idb] store.clear() request failed for ${storeName}`);
            };
          }
        } catch (error) {
          failedStores.push(storeName);
          console.warn(`[mini-app-idb] failed to clear store ${storeName}:`, error);
        }
      }
    });
    if (!txCompleted || failedStores.length > 0) {
      const retryTargets = txCompleted ? [...new Set(failedStores)] : [...stores];
      for (const storeName of retryTargets) {
        const cleared = await clearSingleStoreFallback(db, storeName);
        if (!cleared) {
          console.warn(`[mini-app-idb] fallback clear failed for store ${storeName}`);
        }
      }
    }
  } finally {
    closeMiniAppCacheDb(idbFactory);
  }
}
