// Persistent IndexedDB/localStorage auth & DPoP key store helpers for Remote PWA.
import { OMB_PWA_DPOP_STORE } from "./pwa-dpop.ts";
import type { PwaAuthRecord } from "./pwa-transport.ts";

export const OMB_PWA_DB_NAME = "omb-pwa-v1";
export const OMB_PWA_DB_VERSION = 4;
export const OMB_PWA_AUTH_DB_NAME = "omb-pwa-auth-v1";
export const OMB_PWA_AUTH_DB_VERSION = 1;
export const OMB_PWA_AUTH_STORE = "auth";
export const OMB_PWA_PREFS_STORE = "prefs";
export const OMB_PWA_SNAPSHOT_STORE = "snapshot";
export const OMB_PWA_OUTBOX_STORE = "outbox";
export const OMB_PWA_OUTBOX_THREAD_INDEX = "byOwnerThreadSeq";
export const OMB_PWA_OUTBOX_LEASES_STORE = "outbox_leases";
export const OMB_PWA_AUTH_ACTIVE_KEY = "active";

const OMB_PWA_AUTH_BACKUP_KEY = "omb.pwa.auth.v1";
const OMB_PWA_AUTH_LAST_RESET_KEY = "omb.pwa.auth.lastReset.v1";
const OMB_PWA_AUTH_DIAG_LOG_KEY = "omb.pwa.auth.diag.v1";
const MAX_AUTH_DIAG_ENTRIES = 10;
const IDB_OPEN_TIMEOUT_MS = 5000;
const IDB_OPEN_BLOCKED_MS = 1500;
const IDB_TX_TIMEOUT_MS = 5000;

export type PwaAuthResetCode = "dpop_key_missing" | "dpop_key_corrupt" | "idb_transient_error";

export interface PwaAuthResetNotice {
  code: PwaAuthResetCode;
  at: number;
  detail?: string;
}

export type DpopKeyReadResult =
  | { status: "ok"; pair: CryptoKeyPair }
  | { status: "missing" }
  | { status: "corrupt"; detail?: string }
  | { status: "error"; detail?: string };

export type StoredAuthReadResult =
  | { status: "ok"; record: PwaAuthRecord; dpop: DpopKeyReadResult | null; source?: "auth-db" | "legacy-db" | "backup" }
  | { status: "missing" }
  | { status: "error"; detail?: string };

let lastAuthResetNotice: PwaAuthResetNotice | null = null;
let activeIdbOps = 0;
const idleResolvers = new Set<() => void>();

export function beginPwaIdbActivity(): () => void {
  activeIdbOps += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeIdbOps = Math.max(0, activeIdbOps - 1);
    if (activeIdbOps === 0) {
      for (const resolve of idleResolvers) resolve();
      idleResolvers.clear();
    }
  };
}

export function whenPwaStorageIdle(timeoutMs = 2000): Promise<void> {
  if (activeIdbOps === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      idleResolvers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, timeoutMs));
    idleResolvers.add(done);
  });
}

export function ignoreWebStorageError(op: string, error: unknown): void {
  if (typeof console !== "undefined" && typeof console.debug === "function") {
    console.debug(`[pwa-config] ${op} ignored`, error instanceof Error ? error.message : String(error));
  }
}

function appendAuthDiagEntry(notice: PwaAuthResetNotice): void {
  try {
    const ls = globalThis.localStorage;
    if (!ls || typeof ls.getItem !== "function" || typeof ls.setItem !== "function") return;
    const raw = ls.getItem(OMB_PWA_AUTH_DIAG_LOG_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    const entries = Array.isArray(parsed) ? parsed.slice(-(MAX_AUTH_DIAG_ENTRIES - 1)) : [];
    entries.push({
      code: notice.code,
      at: notice.at,
      ...(notice.detail ? { detail: notice.detail.slice(0, 160) } : {}),
    });
    ls.setItem(OMB_PWA_AUTH_DIAG_LOG_KEY, JSON.stringify(entries));
  } catch (err) {
    ignoreWebStorageError("auth diag log", err);
  }
}

function isValidResetCode(code: unknown): code is PwaAuthResetCode {
  return code === "dpop_key_missing" || code === "dpop_key_corrupt" || code === "idb_transient_error";
}

export function recordAuthResetNotice(notice: PwaAuthResetNotice | null): void {
  lastAuthResetNotice = notice;
  try {
    if (notice) {
      globalThis.sessionStorage?.setItem(OMB_PWA_AUTH_LAST_RESET_KEY, JSON.stringify(notice));
      appendAuthDiagEntry(notice);
    } else {
      globalThis.sessionStorage?.removeItem(OMB_PWA_AUTH_LAST_RESET_KEY);
    }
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
    if (parsed && isValidResetCode(parsed.code) && typeof parsed.at === "number") {
      return {
        code: parsed.code,
        at: parsed.at,
        ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
      };
    }
  } catch (err) {
    ignoreWebStorageError("read auth reset notice", err);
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

function openNamedIdb(
  name: string,
  version: number,
  onUpgrade: (db: IDBDatabase) => void,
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
      req = idb.open(name, version);
    } catch (err) {
      finishReject(err);
      return;
    }
    req.onupgradeneeded = () => {
      onUpgrade(req.result);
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

export function openPwaDb(
  idbFactory?: IDBFactory,
  options?: { timeoutMs?: number; blockedMs?: number },
): Promise<IDBDatabase | null> {
  return openNamedIdb(
    OMB_PWA_DB_NAME,
    OMB_PWA_DB_VERSION,
    (db) => {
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
    },
    idbFactory,
    options,
  );
}

// Separate write-once IndexedDB isolating auth + DPoP keys from high-churn snapshot/outbox writes in omb-pwa-v1
// so iOS WebKit killing a pagehide snapshot transaction cannot corrupt or lock pairing credentials.
export function openPwaAuthDb(
  idbFactory?: IDBFactory,
  options?: { timeoutMs?: number; blockedMs?: number },
): Promise<IDBDatabase | null> {
  return openNamedIdb(
    OMB_PWA_AUTH_DB_NAME,
    OMB_PWA_AUTH_DB_VERSION,
    (db) => {
      if (!db.objectStoreNames.contains(OMB_PWA_AUTH_STORE)) {
        db.createObjectStore(OMB_PWA_AUTH_STORE);
      }
      if (!db.objectStoreNames.contains(OMB_PWA_DPOP_STORE)) {
        db.createObjectStore(OMB_PWA_DPOP_STORE);
      }
    },
    idbFactory,
    options,
  );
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
  const release = beginPwaIdbActivity();
  return new Promise<T>((resolve) => {
    let done = false;
    const finish = (val: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      release();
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

async function openDbState(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  idbFactory?: IDBFactory,
): Promise<{ db: IDBDatabase | null; error: boolean; detail?: string }> {
  try {
    return { db: await opener(idbFactory), error: false };
  } catch (err) {
    return { db: null, error: true, detail: err instanceof Error ? err.message : String(err) };
  }
}

function classifyDpopValue(value: unknown): DpopKeyReadResult {
  if (value === undefined || value === null) return { status: "missing" };
  if (typeof value !== "object") return { status: "corrupt", detail: `unexpected:${typeof value}` };
  const pair = value as { privateKey?: unknown; publicKey?: unknown };
  if (!pair.privateKey || typeof pair.privateKey !== "object" || !pair.publicKey || typeof pair.publicKey !== "object") {
    return { status: "corrupt", detail: "incomplete_keypair" };
  }
  const priv = pair.privateKey as { type?: unknown; usages?: unknown };
  if (priv.type !== undefined && priv.type !== "private") {
    return { status: "corrupt", detail: `bad_private_type:${String(priv.type)}` };
  }
  if (Array.isArray(priv.usages) && !priv.usages.includes("sign")) {
    return { status: "corrupt", detail: "missing_sign_usage" };
  }
  return { status: "ok", pair: value as CryptoKeyPair };
}

function readDpopKeyFromDb(db: IDBDatabase, ownerKey: string): Promise<DpopKeyReadResult> {
  if (!ownerKey) return Promise.resolve({ status: "missing" });
  const hasStore = hasObjectStore(db, OMB_PWA_DPOP_STORE);
  if (hasStore !== true) return Promise.resolve({ status: hasStore === false ? "missing" : "error" });
  return withIdbTimeout<DpopKeyReadResult>({ status: "error", detail: "dpop_tx_timeout" }, (finish) => {
    const tx = db.transaction(OMB_PWA_DPOP_STORE, "readonly");
    tx.onerror = () => finish({ status: "error", detail: tx.error?.name ?? "tx_error" });
    tx.onabort = () => finish({ status: "error", detail: tx.error?.name ?? "tx_abort" });
    const req = tx.objectStore(OMB_PWA_DPOP_STORE).get(ownerKey);
    req.onsuccess = () => finish(classifyDpopValue(req.result));
    req.onerror = () => finish({ status: "error", detail: req.error?.name ?? "req_error" });
  });
}

function readStoredAuthFromDb(
  db: IDBDatabase,
  isValid: (value: unknown) => value is PwaAuthRecord,
  source: "auth-db" | "legacy-db",
): Promise<StoredAuthReadResult> {
  const hasAuth = hasObjectStore(db, OMB_PWA_AUTH_STORE);
  if (hasAuth !== true) return Promise.resolve({ status: hasAuth === false ? "missing" : "error" });
  const hasDpop = hasObjectStore(db, OMB_PWA_DPOP_STORE);
  if (hasDpop === null) return Promise.resolve({ status: "error" });
  return withIdbTimeout<StoredAuthReadResult>({ status: "error", detail: "auth_tx_timeout" }, (finish) => {
    const tx = db.transaction(hasDpop ? [OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE] : OMB_PWA_AUTH_STORE, "readonly");
    tx.onerror = () => finish({ status: "error", detail: tx.error?.name ?? "tx_error" });
    tx.onabort = () => finish({ status: "error", detail: tx.error?.name ?? "tx_abort" });
    const authReq = tx.objectStore(OMB_PWA_AUTH_STORE).get(OMB_PWA_AUTH_ACTIVE_KEY);
    authReq.onerror = () => finish({ status: "error", detail: authReq.error?.name ?? "req_error" });
    authReq.onsuccess = () => {
      if (!isValid(authReq.result)) {
        finish({ status: "missing" });
        return;
      }
      const record = authReq.result;
      if (record.dpopBound !== true) {
        finish({ status: "ok", record, dpop: null, source });
        return;
      }
      if (!hasDpop) {
        finish({ status: "ok", record, dpop: { status: "missing" }, source });
        return;
      }
      try {
        const dpopReq = tx.objectStore(OMB_PWA_DPOP_STORE).get(record.ownerKey);
        dpopReq.onsuccess = () =>
          finish({
            status: "ok",
            record,
            dpop: classifyDpopValue(dpopReq.result),
            source,
          });
        dpopReq.onerror = () => finish({ status: "ok", record, dpop: { status: "error", detail: dpopReq.error?.name ?? "dpop_req_error" }, source });
      } catch (err) {
        finish({ status: "ok", record, dpop: { status: "error", detail: err instanceof Error ? err.name : "dpop_throw" }, source });
      }
    };
  });
}

async function writeAuthAndDpopToDb(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  record: PwaAuthRecord,
  dpopPair: CryptoKeyPair | null,
  idbFactory?: IDBFactory,
): Promise<boolean> {
  const db = await opener(idbFactory).catch(() => null);
  if (!db) return false;
  try {
    const includeDpop = Boolean(dpopPair) && hasObjectStore(db, OMB_PWA_DPOP_STORE) === true;
    const stores = includeDpop ? [OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE] : [OMB_PWA_AUTH_STORE];
    return await withIdbTimeout(false, (finish) => {
      const tx = db.transaction(stores, "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(record, OMB_PWA_AUTH_ACTIVE_KEY);
      if (includeDpop && dpopPair) {
        tx.objectStore(OMB_PWA_DPOP_STORE).put(dpopPair, record.ownerKey);
      }
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    });
  } finally {
    db.close();
  }
}

export async function readStoredAuthState(
  isValid: (value: unknown) => value is PwaAuthRecord,
  idbFactory?: IDBFactory,
): Promise<StoredAuthReadResult> {
  // Prefer dedicated low-churn auth DB; fall back to legacy omb-pwa-v1 and migrate in place when found there.
  let authDbResult: StoredAuthReadResult = { status: "missing" };
  let authDbDpopForBackup: DpopKeyReadResult | null = null;
  let backup: PwaAuthRecord | null = null;

  const authOpen = await openDbState(openPwaAuthDb, idbFactory);
  if (authOpen.error) {
    authDbResult = { status: "error", detail: authOpen.detail };
  } else if (authOpen.db) {
    try {
      authDbResult = await readStoredAuthFromDb(authOpen.db, isValid, "auth-db");
      if (authDbResult.status === "ok" && (authDbResult.dpop === null || authDbResult.dpop.status === "ok")) {
        if (idbFactory === undefined) deleteBackupAuth();
        return authDbResult;
      }
      if (authDbResult.status === "missing" && idbFactory === undefined) {
        backup = readBackupAuth(isValid);
        if (backup?.dpopBound === true) {
          authDbDpopForBackup = await readDpopKeyFromDb(authOpen.db, backup.ownerKey);
        }
      }
    } finally {
      authOpen.db.close();
    }
  }

  // Fallback to legacy omb-pwa-v1 (e.g. pre-migration device or if auth-db had missing/corrupt DPoP key).
  const legacyOpen = await openDbState(openPwaDb, idbFactory);
  let legacyResult: StoredAuthReadResult = { status: legacyOpen.error ? "error" : "missing", ...(legacyOpen.detail ? { detail: legacyOpen.detail } : {}) };
  let legacyDpopForBackup: DpopKeyReadResult | null = null;

  if (legacyOpen.db) {
    try {
      legacyResult = await readStoredAuthFromDb(legacyOpen.db, isValid, "legacy-db");
      if (legacyResult.status === "ok" && (legacyResult.dpop === null || legacyResult.dpop.status === "ok")) {
        // One-time lossless migration into the isolated auth DB without deleting legacy data.
        void writeAuthAndDpopToDb(
          openPwaAuthDb,
          legacyResult.record,
          legacyResult.dpop?.status === "ok" ? legacyResult.dpop.pair : null,
          idbFactory,
        ).catch(() => undefined);
        if (idbFactory === undefined) deleteBackupAuth();
        return legacyResult;
      }
      // If auth-db had the auth record but lacked a usable DPoP key, see if legacy DB still has the key.
      if (authDbResult.status === "ok" && authDbResult.record.dpopBound === true) {
        const recovered = await readDpopKeyFromDb(legacyOpen.db, authDbResult.record.ownerKey);
        if (recovered.status === "ok") {
          void writeDpopKeyToDb(openPwaAuthDb, authDbResult.record.ownerKey, recovered.pair, idbFactory).catch(() => undefined);
          if (idbFactory === undefined) deleteBackupAuth();
          return { status: "ok", record: authDbResult.record, dpop: recovered, source: "auth-db" };
        }
      }
      if (legacyResult.status === "missing" && idbFactory === undefined) {
        backup ??= readBackupAuth(isValid);
        if (backup?.dpopBound === true && authDbDpopForBackup?.status !== "ok") {
          legacyDpopForBackup = await readDpopKeyFromDb(legacyOpen.db, backup.ownerKey);
        }
      }
    } finally {
      legacyOpen.db.close();
    }
  }

  // Prefer any concrete ok-with-missing/corrupt-dpop result over a generic missing result,
  // but never let a broken legacy record mask a transient auth-db error (still allow localStorage backup below).
  if (authDbResult.status === "ok") return authDbResult;
  if (authDbResult.status !== "error" && legacyResult.status === "ok") return legacyResult;

  const combinedDbResult: StoredAuthReadResult =
    authDbResult.status === "error"
      ? authDbResult
      : legacyResult.status === "error"
        ? legacyResult
        : { status: "missing" };

  if (idbFactory !== undefined) return combinedDbResult;
  backup ??= readBackupAuth(isValid);
  if (!backup) return combinedDbResult;
  if (!backup.dpopBound) {
    void writeStoredAuth(backup).then((ok) => { if (ok) deleteBackupAuth(); }).catch(() => undefined);
    return { status: "ok", record: backup, dpop: null, source: "backup" };
  }
  const recoveredDpop =
    authDbDpopForBackup?.status === "ok"
      ? authDbDpopForBackup
      : legacyDpopForBackup?.status === "ok"
        ? legacyDpopForBackup
        : authDbDpopForBackup?.status === "error"
          ? authDbDpopForBackup
          : legacyDpopForBackup?.status === "error"
            ? legacyDpopForBackup
            : authDbDpopForBackup ?? legacyDpopForBackup ?? { status: combinedDbResult.status === "error" ? "error" : "missing" };
  return { status: "ok", record: backup, dpop: recoveredDpop, source: "backup" };
}

async function writeSingleAuthStore(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  record: PwaAuthRecord,
  idbFactory?: IDBFactory,
): Promise<boolean> {
  const db = await opener(idbFactory);
  if (!db) return false;
  try {
    return await withIdbTimeout(false, (finish) => {
      const tx = db.transaction(OMB_PWA_AUTH_STORE, "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(record, OMB_PWA_AUTH_ACTIVE_KEY);
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
    });
  } finally {
    db.close();
  }
}

export async function writeStoredAuth(record: PwaAuthRecord, idbFactory?: IDBFactory): Promise<boolean> {
  // Primary: isolated low-churn auth DB. Mirror into legacy DB best-effort for backward-compatible reads.
  let authOk = false;
  try {
    authOk = await writeSingleAuthStore(openPwaAuthDb, record, idbFactory);
  } catch {
    authOk = false;
  }
  let legacyOk = false;
  try {
    legacyOk = await writeSingleAuthStore(openPwaDb, record, idbFactory);
  } catch {
    legacyOk = false;
  }
  return authOk || legacyOk;
}

async function clearStoresInDb(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  storeNames: string[],
  idbFactory?: IDBFactory,
): Promise<void> {
  const db = await opener(idbFactory).catch(() => null);
  if (!db) return;
  try {
    const existing = storeNames.filter((name) => {
      try {
        return db.objectStoreNames?.contains?.(name) !== false;
      } catch {
        return true;
      }
    });
    if (existing.length === 0) return;
    await withIdbTimeout<void>(undefined, (done) => {
      const tx = db.transaction(existing, "readwrite");
      for (const name of existing) {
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

export async function clearAllStoredPwaData(idbFactory?: IDBFactory): Promise<void> {
  await clearStoresInDb(openPwaAuthDb, [OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], idbFactory);
  await clearStoresInDb(
    openPwaDb,
    [
      OMB_PWA_AUTH_STORE,
      OMB_PWA_SNAPSHOT_STORE,
      OMB_PWA_OUTBOX_STORE,
      OMB_PWA_OUTBOX_LEASES_STORE,
      OMB_PWA_PREFS_STORE,
      OMB_PWA_DPOP_STORE,
    ],
    idbFactory,
  );
}

async function runDpopStoreTxOnDb<T>(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  mode: IDBTransactionMode,
  fallback: T,
  idbFactory: IDBFactory | undefined,
  run: (store: IDBObjectStore, tx: IDBTransaction, finish: (val: T) => void) => void,
): Promise<T> {
  const db = await opener(idbFactory).catch(() => null);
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

function writeDpopKeyToDb(
  opener: (idbFactory?: IDBFactory) => Promise<IDBDatabase | null>,
  ownerKey: string,
  keyPair: CryptoKeyPair,
  idbFactory?: IDBFactory,
): Promise<boolean> {
  return runDpopStoreTxOnDb(opener, "readwrite", false, idbFactory, (store, tx, finish) => {
    const req = store.put(keyPair, ownerKey);
    req.onerror = () => finish(false);
    tx.oncomplete = () => finish(true);
  });
}

export async function readDpopKey(ownerKey: string, idbFactory?: IDBFactory): Promise<CryptoKeyPair | null> {
  if (!ownerKey) return null;
  for (const opener of [openPwaAuthDb, openPwaDb]) {
    const { db } = await openDbState(opener, idbFactory);
    if (!db) continue;
    try {
      const result = await readDpopKeyFromDb(db, ownerKey);
      if (result.status === "ok") return result.pair;
    } finally {
      db.close();
    }
  }
  return null;
}

export async function writeDpopKey(
  ownerKey: string,
  keyPair: CryptoKeyPair,
  idbFactory?: IDBFactory,
): Promise<boolean> {
  if (!ownerKey) return false;
  const authOk = await writeDpopKeyToDb(openPwaAuthDb, ownerKey, keyPair, idbFactory);
  const legacyOk = await writeDpopKeyToDb(openPwaDb, ownerKey, keyPair, idbFactory);
  return authOk || legacyOk;
}

export async function deleteDpopKey(ownerKey: string, idbFactory?: IDBFactory): Promise<void> {
  if (!ownerKey) return;
  for (const opener of [openPwaAuthDb, openPwaDb]) {
    await runDpopStoreTxOnDb(opener, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      const req = store.delete(ownerKey);
      req.onerror = () => finish(undefined);
      tx.oncomplete = () => finish(undefined);
    });
  }
}

export async function clearStoredDpopKeys(idbFactory?: IDBFactory): Promise<void> {
  for (const opener of [openPwaAuthDb, openPwaDb]) {
    await runDpopStoreTxOnDb(opener, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      if (typeof store.clear !== "function") {
        finish(undefined);
        return;
      }
      const req = store.clear();
      req.onerror = () => finish(undefined);
      tx.oncomplete = () => finish(undefined);
    });
  }
}

export async function pruneStalePendingDpopKeys(keepKey?: string, idbFactory?: IDBFactory): Promise<void> {
  for (const opener of [openPwaAuthDb, openPwaDb]) {
    await runDpopStoreTxOnDb(opener, "readwrite", undefined, idbFactory, (store, tx, finish) => {
      if (typeof store.getAllKeys !== "function") {
        finish(undefined);
        return;
      }
      const keysReq = store.getAllKeys();
      keysReq.onerror = () => finish(undefined);
      keysReq.onsuccess = () => {
        const keys = Array.isArray(keysReq.result) ? keysReq.result : [];
        for (const key of keys) {
          if (typeof key === "string" && key.startsWith("pending:") && key !== keepKey) {
            try { store.delete(key); } catch (err) { ignoreWebStorageError("prune pending dpop key", err); }
          }
        }
      };
      tx.oncomplete = () => finish(undefined);
    });
  }
}
