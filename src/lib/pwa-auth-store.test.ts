import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OMB_PWA_DPOP_STORE } from "./pwa-dpop";
import type { PwaAuthRecord } from "./pwa-transport";
import {
  OMB_PWA_AUTH_ACTIVE_KEY,
  OMB_PWA_AUTH_DB_NAME,
  OMB_PWA_AUTH_STORE,
  OMB_PWA_DB_NAME,
  OMB_PWA_OUTBOX_LEASES_STORE,
  OMB_PWA_OUTBOX_STORE,
  OMB_PWA_OUTBOX_THREAD_INDEX,
  OMB_PWA_PREFS_STORE,
  OMB_PWA_SNAPSHOT_STORE,
  beginPwaIdbActivity,
  clearAllStoredPwaData,
  clearLastPwaAuthResetNotice,
  clearStoredDpopKeys,
  deleteBackupAuth,
  deleteDpopKey,
  flushPendingPwaAuthMigrations,
  getLastPwaAuthResetNotice,
  openPwaAuthDb,
  openPwaDb,
  pruneStalePendingDpopKeys,
  readBackupAuth,
  readDpopKey,
  readStoredAuthState,
  recordAuthResetNotice,
  resolveIdbFactory,
  whenPwaStorageIdle,
  writeBackupAuth,
  writeDpopKey,
  writeStoredAuth,
  writeStoredAuthAndDpop,
} from "./pwa-auth-store";

interface FakeIdbOptions {
  failOpen?: (dbName: string) => boolean;
  throwOpen?: (dbName: string) => boolean;
  blockOpen?: (dbName: string) => boolean;
  neverFinishOpen?: (dbName: string) => boolean;
  throwOnDeleteKey?: (key: string, dbName: string) => boolean;
  throwOnStoreClear?: (storeName: string, dbName: string) => boolean;
  omitStores?: (dbName: string) => Set<string>;
}

function createFakeIdb(options: FakeIdbOptions = {}) {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();
  const createdIndexes = new Map<string, string[]>();
  const ensureDb = (dbName: string) => {
    let dbStores = databases.get(dbName);
    if (!dbStores) {
      dbStores = new Map();
      databases.set(dbName, dbStores);
    }
    return dbStores;
  };
  const makeRequest = <T>(run: () => T): IDBRequest<T> => {
    const req: {
      result?: T;
      error?: DOMException | null;
      onsuccess: ((ev: Event) => void) | null;
      onerror: ((ev: Event) => void) | null;
    } = { onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const factory = {
    open(dbName: string) {
      if (options.throwOpen?.(dbName)) {
        throw new Error(`open threw for ${dbName}`);
      }
      const stores = ensureDb(dbName);
      const omitted = options.omitStores?.(dbName) ?? new Set<string>();
      const openReq: {
        result?: IDBDatabase;
        error?: DOMException | null;
        onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
        onblocked: ((ev: Event) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
      } = { onupgradeneeded: null, onblocked: null, onsuccess: null, onerror: null };

      if (options.neverFinishOpen?.(dbName)) {
        return openReq as unknown as IDBOpenDBRequest;
      }
      if (options.blockOpen?.(dbName)) {
        queueMicrotask(() => openReq.onblocked?.(new Event("blocked")));
        return openReq as unknown as IDBOpenDBRequest;
      }
      if (options.failOpen?.(dbName)) {
        queueMicrotask(() => {
          openReq.error = new DOMException(`open failed for ${dbName}`, "UnknownError");
          openReq.onerror?.(new Event("error"));
        });
        return openReq as unknown as IDBOpenDBRequest;
      }

      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore(name: string) {
          if (!omitted.has(name) && !stores.has(name)) {
            stores.set(name, new Map());
          }
          return {
            createIndex(indexName: string) {
              const list = createdIndexes.get(`${dbName}:${name}`) ?? [];
              list.push(indexName);
              createdIndexes.set(`${dbName}:${name}`, list);
            },
          };
        },
        transaction(storeNames: string | string[]) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const tx: {
            error?: DOMException | null;
            oncomplete: ((ev: Event) => void) | null;
            onerror: ((ev: Event) => void) | null;
            onabort: ((ev: Event) => void) | null;
            objectStore: (name: string) => unknown;
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(name: string) {
              if (!names.includes(name) || !stores.has(name)) {
                throw new DOMException(`Missing store ${name}`, "NotFoundError");
              }
              const map = stores.get(name)!;
              return {
                get: (key: string) => makeRequest(() => map.get(key)),
                put: (value: unknown, key: string) => makeRequest(() => {
                  map.set(key, value);
                  return key;
                }),
                delete: (key: string) => {
                  if (options.throwOnDeleteKey?.(key, dbName)) {
                    throw new Error(`delete failed for ${key}`);
                  }
                  return makeRequest(() => {
                    map.delete(key);
                    return undefined;
                  });
                },
                clear: () => {
                  if (options.throwOnStoreClear?.(name, dbName)) {
                    throw new Error(`clear failed for ${name}`);
                  }
                  return makeRequest(() => {
                    map.clear();
                    return undefined;
                  });
                },
                getAllKeys: () => makeRequest(() => [...map.keys()]),
              };
            },
          };
          queueMicrotask(() => {
            queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
          });
          return tx;
        },
        close: vi.fn(),
        onversionchange: null as (() => void) | null,
      };

      queueMicrotask(() => {
        openReq.result = db as unknown as IDBDatabase;
        openReq.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
        openReq.onsuccess?.(new Event("success"));
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, databases, createdIndexes };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    } as unknown as Storage,
  };
}

function sampleAuth(overrides: Partial<PwaAuthRecord> = {}): PwaAuthRecord {
  return {
    ownerKey: "https://relay.example.com::env-1::sess-1",
    relayUrl: "https://relay.example.com",
    token: "tok-123",
    deviceId: "dev-1",
    environmentId: "env-1",
    sessionId: "sess-1",
    serverName: "Mac Mini",
    scopes: ["chat"],
    pairedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function isValidAuth(value: unknown): value is PwaAuthRecord {
  if (!value || typeof value !== "object") return false;
  const rec = value as Partial<PwaAuthRecord>;
  return typeof rec.ownerKey === "string" && typeof rec.token === "string" && typeof rec.relayUrl === "string";
}

function sampleKeyPair(overrides: { privateKey?: unknown; publicKey?: unknown } = {}): CryptoKeyPair {
  return {
    privateKey: ("privateKey" in overrides ? overrides.privateKey : { type: "private", usages: ["sign"] }) as CryptoKey,
    publicKey: ("publicKey" in overrides ? overrides.publicKey : { type: "public", usages: ["verify"] }) as CryptoKey,
  };
}

describe("pwa-auth-store", () => {
  let localMem: ReturnType<typeof makeMemoryStorage>;
  let sessionMem: ReturnType<typeof makeMemoryStorage>;

  beforeEach(() => {
    localMem = makeMemoryStorage();
    sessionMem = makeMemoryStorage();
    vi.stubGlobal("localStorage", localMem.storage);
    vi.stubGlobal("sessionStorage", sessionMem.storage);
    clearLastPwaAuthResetNotice();
  });

  afterEach(() => {
    clearLastPwaAuthResetNotice();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("IDB activity & idle tracking", () => {
    it("resolves immediately when idle and waits for all active ops to release", async () => {
      await expect(whenPwaStorageIdle()).resolves.toBeUndefined();

      const releaseA = beginPwaIdbActivity();
      const releaseB = beginPwaIdbActivity();
      let settled = false;
      const waiting = whenPwaStorageIdle(500).then(() => { settled = true; });

      // Double-releasing A must not decrement B's counter.
      releaseA();
      releaseA();
      await Promise.resolve();
      expect(settled).toBe(false);

      releaseB();
      await waiting;
      expect(settled).toBe(true);
    });

    it("resolves whenPwaStorageIdle on timeout even if an activity never releases", async () => {
      const release = beginPwaIdbActivity();
      try {
        await expect(whenPwaStorageIdle(10)).resolves.toBeUndefined();
      } finally {
        release();
      }
    });
  });

  describe("auth reset notice & diagnostic log", () => {
    it("records, reads, clears notices and caps diagnostic entries at 10 with 160-char details", () => {
      expect(getLastPwaAuthResetNotice()).toBeNull();

      const longDetail = "x".repeat(220);
      for (let i = 0; i < 12; i++) {
        recordAuthResetNotice({ code: "idb_transient_error", at: 1000 + i, detail: i === 11 ? longDetail : `err-${i}` });
      }
      expect(getLastPwaAuthResetNotice()).toEqual({
        code: "idb_transient_error",
        at: 1011,
        detail: longDetail,
      });

      const diagRaw = localMem.map.get("omb.pwa.auth.diag.v1");
      expect(diagRaw).toBeTruthy();
      const diag = JSON.parse(diagRaw!) as Array<{ code: string; at: number; detail?: string }>;
      expect(diag).toHaveLength(10);
      expect(diag[0]?.at).toBe(1002);
      expect(diag[9]?.detail).toHaveLength(160);

      clearLastPwaAuthResetNotice();
      expect(getLastPwaAuthResetNotice()).toBeNull();
      expect(sessionMem.map.has("omb.pwa.auth.lastReset.v1")).toBe(false);
    });

    it("reads persisted notice from sessionStorage and tolerates corrupt JSON or invalid codes", () => {
      sessionMem.map.set("omb.pwa.auth.lastReset.v1", JSON.stringify({ code: "dpop_key_missing", at: 42, detail: "lost" }));
      expect(getLastPwaAuthResetNotice()).toEqual({ code: "dpop_key_missing", at: 42, detail: "lost" });

      sessionMem.map.set("omb.pwa.auth.lastReset.v1", JSON.stringify({ code: "bogus_code", at: 42 }));
      expect(getLastPwaAuthResetNotice()).toBeNull();

      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      sessionMem.map.set("omb.pwa.auth.lastReset.v1", "{not-json");
      expect(getLastPwaAuthResetNotice()).toBeNull();
      expect(debugSpy).toHaveBeenCalledWith("[pwa-config] read auth reset notice ignored", expect.any(String));
    });

    it("survives throwing sessionStorage and localStorage on read/write/clear", () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const throwingStorage = {
        getItem: () => { throw new Error("storage blocked"); },
        setItem: () => { throw new Error("quota exceeded"); },
        removeItem: () => { throw new Error("remove blocked"); },
      } as unknown as Storage;
      vi.stubGlobal("sessionStorage", throwingStorage);
      vi.stubGlobal("localStorage", throwingStorage);

      expect(() => recordAuthResetNotice({ code: "dpop_key_corrupt", at: 99 })).not.toThrow();
      expect(getLastPwaAuthResetNotice()).toEqual({ code: "dpop_key_corrupt", at: 99 });
      expect(() => clearLastPwaAuthResetNotice()).not.toThrow();
      expect(getLastPwaAuthResetNotice()).toBeNull();
      expect(debugSpy).toHaveBeenCalled();
    });
  });

  describe("backup auth & IDB factory resolution", () => {
    it("round-trips valid backup auth, rejects invalid/corrupt payloads, and survives throwing localStorage", () => {
      const record = sampleAuth();
      writeBackupAuth(record);
      expect(readBackupAuth(isValidAuth)).toEqual(record);

      localMem.map.set("omb.pwa.auth.v1", JSON.stringify({ ownerKey: 123 }));
      expect(readBackupAuth(isValidAuth)).toBeNull();

      localMem.map.set("omb.pwa.auth.v1", "{corrupt");
      expect(readBackupAuth(isValidAuth)).toBeNull();

      deleteBackupAuth();
      expect(localMem.map.has("omb.pwa.auth.v1")).toBe(false);

      vi.spyOn(console, "debug").mockImplementation(() => {});
      vi.stubGlobal("localStorage", {
        getItem: () => { throw new Error("denied"); },
        setItem: () => { throw new Error("denied"); },
        removeItem: () => { throw new Error("denied"); },
      });
      expect(() => writeBackupAuth(record)).not.toThrow();
      expect(readBackupAuth(isValidAuth)).toBeNull();
      expect(() => deleteBackupAuth()).not.toThrow();
    });

    it("resolves explicit factory, global indexedDB, or null when getter throws", () => {
      const { factory } = createFakeIdb();
      expect(resolveIdbFactory(factory)).toBe(factory);

      vi.stubGlobal("indexedDB", undefined);
      expect(resolveIdbFactory()).toBeNull();

      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        get() { throw new Error("SecurityError"); },
      });
      expect(resolveIdbFactory()).toBeNull();
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        writable: true,
        value: undefined,
      });
    });
  });

  describe("openPwaDb / openPwaAuthDb", () => {
    it("creates expected object stores and outbox index on upgrade", async () => {
      const { factory, databases, createdIndexes } = createFakeIdb();
      const db = await openPwaDb(factory);
      expect(db).not.toBeNull();
      const mainStores = databases.get(OMB_PWA_DB_NAME)!;
      expect([...mainStores.keys()].sort()).toEqual([
        OMB_PWA_AUTH_STORE,
        OMB_PWA_DPOP_STORE,
        OMB_PWA_OUTBOX_STORE,
        OMB_PWA_OUTBOX_LEASES_STORE,
        OMB_PWA_PREFS_STORE,
        OMB_PWA_SNAPSHOT_STORE,
      ].sort());
      expect(createdIndexes.get(`${OMB_PWA_DB_NAME}:${OMB_PWA_OUTBOX_STORE}`)).toEqual([OMB_PWA_OUTBOX_THREAD_INDEX]);

      const authDb = await openPwaAuthDb(factory);
      expect(authDb).not.toBeNull();
      expect([...databases.get(OMB_PWA_AUTH_DB_NAME)!.keys()].sort()).toEqual([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE].sort());
    });

    it("rejects on open error, synchronous throw, blocked timeout, and overall timeout", async () => {
      await expect(openPwaDb(createFakeIdb({ failOpen: () => true }).factory)).rejects.toThrow("open failed");
      await expect(openPwaAuthDb(createFakeIdb({ throwOpen: () => true }).factory)).rejects.toThrow("open threw");
      await expect(openPwaAuthDb(createFakeIdb({ blockOpen: () => true }).factory, { blockedMs: 5, timeoutMs: 200 })).rejects.toThrow("IndexedDB open blocked");
      await expect(openPwaDb(createFakeIdb({ neverFinishOpen: () => true }).factory, { timeoutMs: 5 })).rejects.toThrow("Timed out opening IndexedDB");
    });
  });

  describe("readStoredAuthState, writeStoredAuth & clearAllStoredPwaData", () => {
    it("writes auth to both DBs, survives one DB failing, and reads from primary auth-db", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth();
      expect(await writeStoredAuth(record, factory)).toBe(true);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);
      expect(databases.get(OMB_PWA_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);

      const read = await readStoredAuthState(isValidAuth, factory);
      expect(read).toEqual({ status: "ok", record, dpop: null, source: "auth-db" });

      const partialFail = createFakeIdb({ failOpen: (name) => name === OMB_PWA_AUTH_DB_NAME });
      expect(await writeStoredAuth(record, partialFail.factory)).toBe(true);

      const bothFail = createFakeIdb({ failOpen: () => true });
      expect(await writeStoredAuth(record, bothFail.factory)).toBe(false);
    });

    it("classifies DPoP keys (ok, missing, corrupt) and recovers missing auth-db key from legacy-db", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth({ dpopBound: true });
      const pair = sampleKeyPair();

      await writeStoredAuth(record, factory);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_AUTH_STORE)!.delete(OMB_PWA_AUTH_ACTIVE_KEY);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(record.ownerKey, pair);

      const recovered = await readStoredAuthState(isValidAuth, factory);
      expect(recovered).toEqual({ status: "ok", record, dpop: { status: "ok", pair }, source: "auth-db" });
      await vi.waitFor(() => {
        expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(pair);
      });

      // Corrupt privateKey type in auth-db (with no legacy key) surfaces corrupt status.
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.delete(record.ownerKey);
      databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(
        record.ownerKey,
        sampleKeyPair({ privateKey: { type: "public", usages: ["sign"] } }),
      );
      const badType = await readStoredAuthState(isValidAuth, factory);
      expect(badType).toEqual({
        status: "ok",
        record,
        dpop: { status: "corrupt", detail: "bad_private_type:public" },
        source: "auth-db",
      });

      // Missing sign usage surfaces corrupt status.
      databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(
        record.ownerKey,
        sampleKeyPair({ privateKey: { type: "private", usages: ["verify"] } }),
      );
      const missingSign = await readStoredAuthState(isValidAuth, factory);
      expect(missingSign).toEqual({
        status: "ok",
        record,
        dpop: { status: "corrupt", detail: "missing_sign_usage" },
        source: "auth-db",
      });
    });

    it("falls back to legacy-db and migrates into auth-db", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth({ dpopBound: true });
      const pair = sampleKeyPair();

      // Seed only legacy DB.
      const legacyDb = await openPwaDb(factory);
      legacyDb?.close();
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_AUTH_STORE)!.set(OMB_PWA_AUTH_ACTIVE_KEY, record);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(record.ownerKey, pair);

      const res = await readStoredAuthState(isValidAuth, factory);
      expect(res).toEqual({ status: "ok", record, dpop: { status: "ok", pair }, source: "legacy-db" });

      await flushPendingPwaAuthMigrations();
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(pair);
    });

    it("falls back to legacy-db when auth-db DPoP key fails signing probe, and repairs auth-db with usable legacy key", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth({ dpopBound: true });
      const brokenPair = sampleKeyPair({ privateKey: { type: "private", usages: ["sign"], tag: "dead" } });
      const healthyPair = sampleKeyPair({ privateKey: { type: "private", usages: ["sign"], tag: "healthy" } });

      await writeStoredAuth(record, factory);
      databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(record.ownerKey, brokenPair);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(record.ownerKey, healthyPair);

      const probeDpopKey = vi.fn(async (key: CryptoKey) =>
        (key as unknown as { tag?: string }).tag === "healthy"
          ? ({ status: "ok" } as const)
          : ({ status: "corrupt", detail: "sign_probe_InvalidAccessError" } as const),
      );
      const res = await readStoredAuthState(isValidAuth, factory, { probeDpopKey });
      expect(res).toEqual({ status: "ok", record, dpop: { status: "ok", pair: healthyPair }, source: "legacy-db" });
      expect(probeDpopKey).toHaveBeenCalledTimes(2);

      await flushPendingPwaAuthMigrations();
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(healthyPair);
    });

    it("never masks a transient legacy-db error with auth-db missing DPoP key", async () => {
      let failLegacy = false;
      const { factory, databases } = createFakeIdb({
        failOpen: (dbName) => failLegacy && dbName === OMB_PWA_DB_NAME,
      });
      const record = sampleAuth({ dpopBound: true });
      await writeStoredAuth(record, factory);
      databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.delete(record.ownerKey);
      failLegacy = true;

      const res = await readStoredAuthState(isValidAuth, factory);
      expect(res).toEqual({
        status: "ok",
        record,
        dpop: { status: "error", detail: `open failed for ${OMB_PWA_DB_NAME}` },
        source: "auth-db",
      });
    });

    it("writes auth and DPoP keypair atomically via writeStoredAuthAndDpop", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth({ dpopBound: true });
      const pair = sampleKeyPair();
      const persisted = await writeStoredAuthAndDpop(record, pair, factory);
      expect(persisted).toEqual({ authOk: true, dpopOk: true });
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(pair);
      expect(databases.get(OMB_PWA_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);
      expect(databases.get(OMB_PWA_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(pair);

      // Does not write a dpopBound auth record into a DB missing dpop_keys store.
      const noDpop = createFakeIdb({ omitStores: () => new Set([OMB_PWA_DPOP_STORE]) });
      const missingStore = await writeStoredAuthAndDpop(record, pair, noDpop.factory);
      expect(missingStore).toEqual({ authOk: false, dpopOk: false });
      expect(noDpop.databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.size).toBe(0);
    });

    it("serializes background migration writes so concurrent reads do not race or spawn duplicate migrations", async () => {
      const { factory, databases } = createFakeIdb();
      const record = sampleAuth({ dpopBound: true });
      const pair = sampleKeyPair();
      const legacyDb = await openPwaDb(factory);
      legacyDb?.close();
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_AUTH_STORE)!.set(OMB_PWA_AUTH_ACTIVE_KEY, record);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.set(record.ownerKey, pair);

      const [first, second] = await Promise.all([
        readStoredAuthState(isValidAuth, factory),
        readStoredAuthState(isValidAuth, factory),
      ]);
      expect(first).toEqual({ status: "ok", record, dpop: { status: "ok", pair }, source: "legacy-db" });
      expect(second.status).toBe("ok");
      await flushPendingPwaAuthMigrations();
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_AUTH_STORE)?.get(OMB_PWA_AUTH_ACTIVE_KEY)).toEqual(record);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)?.get(OMB_PWA_DPOP_STORE)?.get(record.ownerKey)).toEqual(pair);
    });

    it("falls back to localStorage backup when default indexedDB is unavailable or empty", async () => {
      vi.stubGlobal("indexedDB", undefined);
      const record = sampleAuth();
      writeBackupAuth(record);

      const res = await readStoredAuthState(isValidAuth);
      expect(res).toEqual({ status: "ok", record, dpop: null, source: "backup" });

      const dpopRecord = sampleAuth({ dpopBound: true });
      writeBackupAuth(dpopRecord);
      const dpopRes = await readStoredAuthState(isValidAuth);
      expect(dpopRes).toEqual({ status: "ok", record: dpopRecord, dpop: { status: "missing" }, source: "backup" });
    });

    it("clears all stores across both DBs while tolerating a failing store.clear()", async () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const { factory, databases } = createFakeIdb({
        throwOnStoreClear: (storeName) => storeName === OMB_PWA_PREFS_STORE,
      });
      const record = sampleAuth();
      await writeStoredAuth(record, factory);
      await writeDpopKey(record.ownerKey, sampleKeyPair(), factory);
      databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_SNAPSHOT_STORE)!.set("snap", { v: 1 });

      await clearAllStoredPwaData(factory);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_AUTH_STORE)!.size).toBe(0);
      expect(databases.get(OMB_PWA_AUTH_DB_NAME)!.get(OMB_PWA_DPOP_STORE)!.size).toBe(0);
      expect(databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_AUTH_STORE)!.size).toBe(0);
      expect(databases.get(OMB_PWA_DB_NAME)!.get(OMB_PWA_SNAPSHOT_STORE)!.size).toBe(0);
      expect(debugSpy).toHaveBeenCalledWith(`[pwa-config] clear store ${OMB_PWA_PREFS_STORE} ignored`, expect.any(String));
    });
  });

  describe("DPoP key helpers & pending key pruning", () => {
    it("supports write, read, delete, clear and guards empty ownerKey", async () => {
      const { factory } = createFakeIdb();
      const pair = sampleKeyPair();

      expect(await readDpopKey("", factory)).toBeNull();
      expect(await writeDpopKey("", pair, factory)).toBe(false);
      await expect(deleteDpopKey("", factory)).resolves.toBeUndefined();

      expect(await writeDpopKey("owner-a", pair, factory)).toBe(true);
      expect(await readDpopKey("owner-a", factory)).toEqual(pair);

      await deleteDpopKey("owner-a", factory);
      expect(await readDpopKey("owner-a", factory)).toBeNull();

      await writeDpopKey("owner-b", pair, factory);
      await clearStoredDpopKeys(factory);
      expect(await readDpopKey("owner-b", factory)).toBeNull();
    });

    it("prunes stale pending:* keys while keeping keepKey, non-pending keys, and tolerating per-key delete throws", async () => {
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const { factory, databases } = createFakeIdb({
        throwOnDeleteKey: (key) => key === "pending:broken",
      });
      const pair = sampleKeyPair();

      await writeDpopKey("pending:old-1", pair, factory);
      await writeDpopKey("pending:broken", pair, factory);
      await writeDpopKey("pending:keep-me", pair, factory);
      await writeDpopKey("owner:active", pair, factory);

      await pruneStalePendingDpopKeys("pending:keep-me", factory);

      for (const dbName of [OMB_PWA_AUTH_DB_NAME, OMB_PWA_DB_NAME]) {
        const dpopStore = databases.get(dbName)!.get(OMB_PWA_DPOP_STORE)!;
        expect(dpopStore.has("pending:old-1")).toBe(false);
        expect(dpopStore.has("pending:keep-me")).toBe(true);
        expect(dpopStore.has("owner:active")).toBe(true);
      }
      expect(debugSpy).toHaveBeenCalledWith("[pwa-config] prune pending dpop key ignored", "delete failed for pending:broken");
    });
  });
});
