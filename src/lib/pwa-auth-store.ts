// Persistent IndexedDB/localStorage auth & DPoP key store helpers for Remote PWA.
import { OMB_PWA_DPOP_STORE } from "./pwa-dpop.ts";
import type { PwaAuthRecord } from "./pwa-transport.ts";

export const OMB_PWA_DB_NAME = "omb-pwa-v1";
export const OMB_PWA_DB_VERSION = 4;
export const OMB_PWA_AUTH_STORE = "auth";
export const OMB_PWA_PREFS_STORE = "prefs";
export const OMB_PWA_SNAPSHOT_STORE = "snapshot";
export const OMB_PWA_OUTBOX_STORE = "outbox";
export const OMB_PWA_OUTBOX_THREAD_INDEX = "byOwnerThreadSeq";
export const OMB_PWA_OUTBOX_LEASES_STORE = "outbox_leases";
export const OMB_PWA_AUTH_ACTIVE_KEY = "active";

const OMB_PWA_AUTH_BACKUP_KEY = "omb.pwa.auth.v1";
const OMB_PWA_AUTH_LAST_RESET_KEY = "omb.pwa.auth.lastReset.v1";
const IDB_OPEN_TIMEOUT_MS = 5000;
const IDB_OPEN_BLOCKED_MS = 1500;
const IDB_TX_TIMEOUT_MS = 5000;

export type PwaAuthResetCode = "dpop_key_missing" | "idb_transient_error";

export interface PwaAuthResetNotice {
  code: PwaAuthResetCode;
  at: number;
  detail?: string;
}

export type DpopKeyReadResult =
  | { status: "ok"; pair: CryptoKeyPair }
  | { status: "missing" }
  | { status: "error" };

export type StoredAuthReadResult =
  | { status: "ok"; record: PwaAuthRecord; dpop: DpopKeyReadResult | null }
  | { status: "missing" }
  | { status: "error" };

let lastAuthResetNotice: PwaAuthResetNotice | null = null;

export function ignoreWebStorageError(op: string, error: unknown): void {
  if (typeof console !== "undefined" && typeof console.debug === "function") {
    console.debug(`[pwa-config] ${op} ignored`, error instanceof Error ? error.message : String(error));
  }
}

export function recordAuthResetNotice(notice: PwaAuthResetNotice | null): void {
  lastAuthResetNotice = notice;
  try {
    if (notice) globalThis.sessionStorage?.setItem(OMB_PWA_AUTH_LAST_RESET_KEY, JSON.stringify(notice));
    else globalThis.sessionStorage?.removeItem(OMB_PWA_AUTH_LAST_RESET_KEY);
  } catch (err) {
    ignoreWebStorageError("auth reset notice", err);
  }
}

export function getLastPwaAuthResetNotice(): PwaAuthResetNotice | null {
  if (lastAuthResetNotice) return lastAuthResetNotice;
  try {
    const raw = globalThis.sessionStorage?.getItem(OMB_PWA_AUTH_LAST_RESET_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PwaAuthResetNotice> | null;
    if (parsed && (parsed.code === "dpop_key_missing" || parsed.code === "idb_transient_error") && typeof parsed.at === "number") {
      return {
        code: parsed.code,
        at: parsed.at,
        ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
      };
    }
  } catch {
  }
  return null;
}

export function clearLastPwaAuthResetNotice(): void {
  recordAuthResetNotice(null);
}

export function resolveIdbFactory(override?: IDBFactory): IDBFactory | null {
  if (override) return override;
  try {
    return typeof indexedDB !== "undefined" ? indexedDB : null;
  } catch {
    return null;
  }
}

export function openPwaDb(
  idbFactory?: IDBFactory,
  { timeoutMs = IDB_OPEN_TIMEOUT_MS, blockedMs = IDB_OPEN_BLOCKED_MS }: { timeoutMs?: number; blockedMs?: number } = {},
): Promise<IDBDatabase | null> {
  const idb = resolveIdbFactory(idbFactory);
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      clearTimeout(timer);
      if (blockedTimer !== null) clearTimeout(blockedTimer);
    };
    const finishResolve = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(db);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const timer = setTimeout(() => {
      finishReject(new Error("Timed out opening IndexedDB"));
    }, timeoutMs);

    let req: IDBOpenDBRequest;
    try {
      req = idb.open(OMB_PWA_DB_NAME, OMB_PWA_DB_VERSION);
    } catch (err) {
      finishReject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OMB_PWA_AUTH_STORE)) {
        db.createObjectStore(OMB_PWA_AUTH_STORE);
      }
      if (!db.objectStoreNames.contains(OMB_PWA_PREFS_STORE)) {
        db.createObjectStore(OMB_PWA_PREFS_STORE);
      }
      if (!db.objectStoreNames.contains(OMB_PWA_SNAPSHOT_STORE)) {
        db.createObjectStore(OMB_PWA_SNAPSHOT_STORE);
      }
      if (!db.objectStoreNames.contains(OMB_PWA_OUTBOX_STORE)) {
        const outbox = db.createObjectStore(OMB_PWA_OUTBOX_STORE, { keyPath: "sendId" });
        outbox?.createIndex?.(OMB_PWA_OUTBOX_THREAD_INDEX, ["ownerKey", "threadId", "seq"], { unique: false });
      }
      if (!db.objectStoreNames.contains(OMB_PWA_OUTBOX_LEASES_STORE)) {
        db.createObjectStore(OMB_PWA_OUTBOX_LEASES_STORE);
      }
      if (!db.objectStoreNames.contains(OMB_PWA_DPOP_STORE)) {
        db.createObjectStore(OMB_PWA_DPOP_STORE);
      }
    };
    req.onblocked = () => {
      if (blockedTimer !== null || settled) return;
      blockedTimer = setTimeout(() => {
        finishReject(new Error("IndexedDB open blocked"));
      }, blockedMs);
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) {
        try { db?.close?.(); } catch (err) { ignoreWebStorageError("close settled idb", err); }
        return;
      }
      if (db && typeof db === "object") {
        db.onversionchange = () => {
          try { db.close(); } catch (err) { ignoreWebStorageError("close versionchange idb", err); }
        };
      }
      finishResolve(db);
    };
    req.onerror = () => finishReject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

export function readBackupAuth(isValid: (value: unknown) => value is PwaAuthRecord): PwaAuthRecord | null {
  try {
    const raw = globalThis.localStorage?.getItem(OMB_PWA_AUTH_BACKUP_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeBackupAuth(record: PwaAuthRecord): void {
  try { globalThis.localStorage?.setItem(OMB_PWA_AUTH_BACKUP_KEY, JSON.stringify(record)); } catch (err) { ignoreWebStorageError("write backup auth", err); }
}

export function deleteBackupAuth(): void {
  try { globalThis.localStorage?.removeItem(OMB_PWA_AUTH_BACKUP_KEY); } catch (err) { ignoreWebStorageError("delete backup auth", err); }
}

function withIdbTimeout<T>(fallback: T, run: (finish: (val: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (val: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(fallback), IDB_TX_TIMEOUT_MS);
    try {
      run(finish);
    } catch {
      finish(fallback);
    }
  });
}

function hasObjectStore(db: IDBDatabase, name: string): boolean | null {
  try {
    return db.objectStoreNames.contains(name);
  } catch {
    return null;
  }
}

async function openPwaDbState(idbFactory?: IDBFactory): Promise<{ db: IDBDatabase | null; error: boolean }> {
  try {
    return { db: await openPwaDb(idbFactory), error: false };
  } catch {
    return { db: null, error: true };
  }
}

function isCryptoKeyPair(value: unknown): value is CryptoKeyPair {
  if (!value || typeof value !== "object") return false;
  const pair = value as { privateKey?: unknown; publicKey?: unknown };
  return Boolean(
    pair.privateKey &&
      typeof pair.privateKey === "object" &&
      pair.publicKey &&
      typeof pair.publicKey === "object",
  );
}

function readDpopKeyFromDb(db: IDBDatabase, ownerKey: string): Promise<DpopKeyReadResult> {
  if (!ownerKey) return Promise.resolve({ status: "missing" });
  const hasStore = hasObjectStore(db, OMB_PWA_DPOP_STORE);
  if (hasStore !== true) return Promise.resolve({ status: hasStore === false ? "missing" : "error" });
  return withIdbTimeout<DpopKeyReadResult>({ status: "error" }, (finish) => {
    const tx = db.transaction(OMB_PWA_DPOP_STORE, "readonly");
    tx.onerror = () => finish({ status: "error" });
    tx.onabort = () => finish({ status: "error" });
    const req = tx.objectStore(OMB_PWA_DPOP_STORE).get(ownerKey);
    req.onsuccess = () =>
      finish(isCryptoKeyPair(req.result) ? { status: "ok", pair: req.result } : { status: "missing" });
    req.onerror = () => finish({ status: "error" });
  });
}

function readStoredAuthFromDb(
  db: IDBDatabase,
  isValid: (value: unknown) => value is PwaAuthRecord,
): Promise<StoredAuthReadResult> {
  const hasAuth = hasObjectStore(db, OMB_PWA_AUTH_STORE);
  if (hasAuth !== true) return Promise.resolve({ status: hasAuth === false ? "missing" : "error" });
  const hasDpop = hasObjectStore(db, OMB_PWA_DPOP_STORE);
  if (hasDpop === null) return Promise.resolve({ status: "error" });
  return withIdbTimeout<StoredAuthReadResult>({ status: "error" }, (finish) => {
    const tx = db.transaction(hasDpop ? [OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE] : OMB_PWA_AUTH_STORE, "readonly");
    tx.onerror = () => finish({ status: "error" });
    tx.onabort = () => finish({ status: "error" });
    const authReq = tx.objectStore(OMB_PWA_AUTH_STORE).get(OMB_PWA_AUTH_ACTIVE_KEY);
    authReq.onerror = () => finish({ status: "error" });
    authReq.onsuccess = () => {
      if (!isValid(authReq.result)) {
        finish({ status: "missing" });
        return;
      }
      const record = authReq.result;
      if (record.dpopBound !== true) {
        finish({ status: "ok", record, dpop: null });
        return;
      }
      if (!hasDpop) {
        finish({ status: "ok", record, dpop: { status: "missing" } });
        return;
      }
      try {
        const dpopReq = tx.objectStore(OMB_PWA_DPOP_STORE).get(record.ownerKey);
        dpopReq.onsuccess = () =>
          finish({
            status: "ok",
            record,
            dpop: isCryptoKeyPair(dpopReq.result) ? { status: "ok", pair: dpopReq.result } : { status: "missing" },
          });
        dpopReq.onerror = () => finish({ status: "ok", record, dpop: { status: "error" } });
      } catch {
        finish({ status: "ok", record, dpop: { status: "error" } });
      }
    };
  });
}

export async function readStoredAuthState(
  isValid: (value: unknown) => value is PwaAuthRecord,
  idbFactory?: IDBFactory,
): Promise<StoredAuthReadResult> {
  const { db, error: openError } = await openPwaDbState(idbFactory);
  let dbResult: StoredAuthReadResult = { status: openError ? "error" : "missing" };
  let backup: PwaAuthRecord | null = null;
  let backupDpop: DpopKeyReadResult | null = null;

  if (db) {
    try {
      dbResult = await readStoredAuthFromDb(db, isValid);
      if (dbResult.status === "ok") {
        if (idbFactory === undefined && (dbResult.dpop === null || dbResult.dpop.status === "ok")) deleteBackupAuth();
        return dbResult;
      }
      if (dbResult.status === "missing" && idbFactory === undefined) {
        backup = readBackupAuth(isValid);
        if (backup?.dpopBound === true) backupDpop = await readDpopKeyFromDb(db, backup.ownerKey);
      }
    } finally {
      db.close();
    }
  }

  if (idbFactory !== undefined) return dbResult;
  backup ??= readBackupAuth(isValid);
  if (!backup) return dbResult;
  if (!backup.dpopBound) {
    void writeStoredAuth(backup).then((ok) => { if (ok) deleteBackupAuth(); }).catch(() => undefined);
    return { status: "ok", record: backup, dpop: null };
  }
  const dpop: DpopKeyReadResult = backupDpop ?? { status: dbResult.status === "error" ? "error" : "missing" };
  return { status: "ok", record: backup, dpop };
}

export async function writeStoredAuth(record: PwaAuthRecord, idbFactory?: IDBFactory): Promise<boolean> {
  const db = await openPwaDb(idbFactory);
  if (!db) return false;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OMB_PWA_AUTH_STORE, "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(record, OMB_PWA_AUTH_ACTIVE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to persist PWA auth"));
      tx.onabort = () => reject(tx.error ?? new Error("Failed to persist PWA auth"));
    });
    return true;
  } finally {
    db.close();
  }
}

export async function clearAllStoredPwaData(idbFactory?: IDBFactory): Promise<void> {
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return;
  try {
    const storeNames = [
      OMB_PWA_AUTH_STORE,
      OMB_PWA_SNAPSHOT_STORE,
      OMB_PWA_OUTBOX_STORE,
      OMB_PWA_OUTBOX_LEASES_STORE,
      OMB_PWA_PREFS_STORE,
      OMB_PWA_DPOP_STORE,
    ].filter((name) => {
      try {
        return db.objectStoreNames?.contains?.(name) !== false;
      } catch {
        return true;
      }
    });
    if (storeNames.length === 0) return;
    await withIdbTimeout<void>(undefined, (done) => {
      const tx = db.transaction(storeNames, "readwrite");
      for (const name of storeNames) {
        try {
          const store = tx.objectStore(name);
          if (typeof store.clear === "function") store.clear();
          else if (name === OMB_PWA_AUTH_STORE) store.delete(OMB_PWA_AUTH_ACTIVE_KEY);
        } catch (err) { ignoreWebStorageError(`clear store ${name}`, err); }
      }
      tx.oncomplete = () => done(undefined);
      tx.onerror = () => done(undefined);
      tx.onabort = () => done(undefined);
    });
  } finally {
    db.close();
  }
}

async function runDpopStoreTx<T>(
  mode: IDBTransactionMode,
  fallback: T,
  idbFactory: IDBFactory | undefined,
  run: (store: IDBObjectStore, tx: IDBTransaction, finish: (val: T) => void) => void,
): Promise<T> {
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return fallback;
  try {
    if (!db.objectStoreNames.contains(OMB_PWA_DPOP_STORE)) return fallback;
    // Some runtimes reject structured clone of non-extractable CryptoKey objects.
    return await withIdbTimeout(fallback, (finish) => {
      const tx = db.transaction(OMB_PWA_DPOP_STORE, mode);
      tx.onerror = () => finish(fallback);
      tx.onabort = () => finish(fallback);
      run(tx.objectStore(OMB_PWA_DPOP_STORE), tx, finish);
    });
  } finally {
    db.close();
  }
}

export async function readDpopKey(ownerKey: string, idbFactory?: IDBFactory): Promise<CryptoKeyPair | null> {
  if (!ownerKey) return null;
  const { db } = await openPwaDbState(idbFactory);
  if (!db) return null;
  try {
    const result = await readDpopKeyFromDb(db, ownerKey);
    return result.status === "ok" ? result.pair : null;
  } finally {
    db.close();
  }
}

export function writeDpopKey(
  ownerKey: string,
  keyPair: CryptoKeyPair,
  idbFactory?: IDBFactory,
): Promise<boolean> {
  if (!ownerKey) return Promise.resolve(false);
  return runDpopStoreTx("readwrite", false, idbFactory, (store, tx, finish) => {
    const req = store.put(keyPair, ownerKey);
    req.onerror = () => finish(false);
    tx.oncomplete = () => finish(true);
  });
}

export function deleteDpopKey(ownerKey: string, idbFactory?: IDBFactory): Promise<void> {
  if (!ownerKey) return Promise.resolve();
  return runDpopStoreTx("readwrite", undefined, idbFactory, (store, tx, finish) => {
    const req = store.delete(ownerKey);
    req.onerror = () => finish(undefined);
    tx.oncomplete = () => finish(undefined);
  });
}

export function clearStoredDpopKeys(idbFactory?: IDBFactory): Promise<void> {
  return runDpopStoreTx("readwrite", undefined, idbFactory, (store, tx, finish) => {
    if (typeof store.clear !== "function") {
      finish(undefined);
      return;
    }
    const req = store.clear();
    req.onerror = () => finish(undefined);
    tx.oncomplete = () => finish(undefined);
  });
}
