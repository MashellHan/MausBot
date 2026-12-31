import type { MiniAppDocument, MiniAppQueryResult, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps.ts";
import type { MiniAppClientCache } from "./mini-app-client-cache.ts";

export const OMB_PWA_MINIAPP_CACHE_DB_NAME = "omb-pwa-miniapp-cache-v1";
export const OMB_PWA_MINIAPP_CACHE_DB_VERSION = 1;
export const OMB_PWA_MINIAPP_INVENTORY_STORE = "inventory";
export const OMB_PWA_MINIAPP_DOC_STORE = "documents";
export const OMB_PWA_MINIAPP_STATE_STORE = "states";
export const OMB_PWA_MINIAPP_QUERY_STORE = "queries";

export const MINIAPP_IDB_MAX_DOCS = 12;
export const MINIAPP_IDB_MAX_DOC_BYTES = 8 * 1024 * 1024;
export const MINIAPP_IDB_MAX_QUERY_BYTES = 4 * 1024 * 1024;
export const MINIAPP_IDB_MAX_QUERY_ENTRY_BYTES = 512 * 1024;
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

function resolveIdbFactory(idbFactory?: IDBFactory): IDBFactory | null {
  if (idbFactory) return idbFactory;
  try {
    return typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(fallback: T, run: (finish: (value: T) => boolean) => void): Promise<T> {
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
    } catch {
      finish(fallback);
    }
  });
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

export function openMiniAppCacheDb(idbFactory?: IDBFactory): Promise<IDBDatabase | null> {
  const factory = resolveIdbFactory(idbFactory);
  if (!factory || typeof factory.open !== "function") return Promise.resolve(null);
  return withTimeout<IDBDatabase | null>(null, (finish) => {
    const req = factory.open(OMB_PWA_MINIAPP_CACHE_DB_NAME, OMB_PWA_MINIAPP_CACHE_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OMB_PWA_MINIAPP_INVENTORY_STORE)) {
        db.createObjectStore(OMB_PWA_MINIAPP_INVENTORY_STORE, { keyPath: "ownerKey" });
      }
      if (!db.objectStoreNames.contains(OMB_PWA_MINIAPP_DOC_STORE)) {
        db.createObjectStore(OMB_PWA_MINIAPP_DOC_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(OMB_PWA_MINIAPP_STATE_STORE)) {
        db.createObjectStore(OMB_PWA_MINIAPP_STATE_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(OMB_PWA_MINIAPP_QUERY_STORE)) {
        db.createObjectStore(OMB_PWA_MINIAPP_QUERY_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!finish(db)) {
        try {
          db?.close?.();
        } catch {}
      }
    };
    req.onerror = () => finish(null);
    req.onblocked = () => finish(null);
  });
}

async function runTx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fallback: T,
  idbFactory: IDBFactory | undefined,
  work: (store: IDBObjectStore, tx: IDBTransaction, finish: (value: T) => void) => void,
): Promise<T> {
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return fallback;
  try {
    if (!db.objectStoreNames.contains(storeName)) return fallback;
    return await withTimeout(fallback, (finish) => {
      const tx = db.transaction(storeName, mode);
      tx.onerror = () => finish(fallback);
      tx.onabort = () => finish(fallback);
      work(tx.objectStore(storeName), tx, finish);
    });
  } finally {
    db.close();
  }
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
    const expectedKey = targetCache.queryKey({
      appId: row.appId,
      appRevision: row.appRevision,
      datasetId: row.datasetId,
      dataRevision: row.dataRevision,
      queryId: row.queryId,
      parameters: {},
    });
    if (row.cacheKey !== expectedKey) continue;
    if (targetCache.getQuery(expectedKey) === null) {
      targetCache.setQuery(expectedKey, { appId: row.appId, datasetId: row.datasetId, dataRevision: row.dataRevision }, row.result);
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
  const key = entryKey(ownerKey, appId);
  await Promise.all([
    runTx<void>(OMB_PWA_MINIAPP_DOC_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      store.delete(key);
      tx.oncomplete = () => finish(undefined);
    }),
    runTx<void>(OMB_PWA_MINIAPP_STATE_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      store.delete(key);
      tx.oncomplete = () => finish(undefined);
    }),
    runTx<void>(OMB_PWA_MINIAPP_QUERY_STORE, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      getAllFromStore<CachedMiniAppQuery>(store, (rows) => {
        for (const row of rows) {
          if (row.ownerKey === ownerKey && row.appId === appId) store.delete(row.key);
        }
      });
      tx.oncomplete = () => finish(undefined);
    }),
  ]);
}

export async function deleteMiniAppOwnerCache(
  ownerKey: string | null | undefined,
  idbFactory?: IDBFactory,
): Promise<void> {
  if (!ownerKey) return;
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return;
  const stores = [
    OMB_PWA_MINIAPP_INVENTORY_STORE,
    OMB_PWA_MINIAPP_DOC_STORE,
    OMB_PWA_MINIAPP_STATE_STORE,
    OMB_PWA_MINIAPP_QUERY_STORE,
  ].filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) {
    db.close();
    return;
  }
  try {
    await withTimeout<void>(undefined, (finish) => {
      const tx = db.transaction(stores, "readwrite");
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
    db.close();
  }
}

export async function clearAllMiniAppPwaCache(idbFactory?: IDBFactory): Promise<void> {
  const db = await openMiniAppCacheDb(idbFactory);
  if (!db) return;
  const stores = [
    OMB_PWA_MINIAPP_INVENTORY_STORE,
    OMB_PWA_MINIAPP_DOC_STORE,
    OMB_PWA_MINIAPP_STATE_STORE,
    OMB_PWA_MINIAPP_QUERY_STORE,
  ].filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) {
    db.close();
    return;
  }
  try {
    await withTimeout<void>(undefined, (finish) => {
      const tx = db.transaction(stores, "readwrite");
      tx.oncomplete = () => finish(undefined);
      tx.onerror = () => finish(undefined);
      tx.onabort = () => finish(undefined);
      for (const storeName of stores) {
        try {
          const store = tx.objectStore(storeName);
          if (typeof store.clear === "function") store.clear();
        } catch {}
      }
    });
  } finally {
    db.close();
  }
}
