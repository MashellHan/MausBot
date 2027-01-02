import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DPOP_HEADER,
  EMPTY_BODY_SHA256,
  canonicalDpopInput,
  isDpopPublicJwk,
  parseDpopProof,
  type DpopPublicJwk,
} from "../../shared/pwa-dpop.ts";
import {
  OMB_PWA_AUTH_ACTIVE_KEY,
  OMB_PWA_AUTH_DB_NAME,
  OMB_PWA_AUTH_STORE,
  OMB_PWA_DB_NAME,
  OMB_PWA_DB_VERSION,
  OMB_PWA_DPOP_STORE,
  PWA_STORAGE_AUTO_HEAL_COOLDOWN_MS,
  activatePwaPairing,
  attemptPwaStorageBootAutoHeal,
  beginPwaIdbActivity,
  bootstrapPwaConfig,
  clearPendingPwaPairHash,
  clearPwaAuth,
  clearPwaStorageBootAutoHeal,
  getActiveDpopKey,
  getLastPwaAuthResetNotice,
  getPwaAuth,
  initPwaAuth,
  isRemotePwaMode,
  openPwaAuthDb,
  openPwaDb,
  parsePwaPairHash,
  pwaReady,
  readDpopKey,
  remoteFetch,
  remoteFetchInit,
  remoteUrl,
  resetPwaConfigForTests,
  takePwaPairFromLocation,
  validateRelayUrl,
  whenPwaStorageIdle,
} from "./pwa-config";
import {
  clearCachedMediaBlob,
  downloadRemoteUrl,
  resolveRemoteMediaUrl,
  revokeMediaBlobCache,
} from "./pwa-media";

function encodeBase64Url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createMemoryIdb(
  options: {
    rejectDpopPut?: boolean | ((key: string) => boolean);
    failOpen?: (dbName?: string) => boolean;
    failDpopGet?: () => boolean;
    onOpen?: (dbName?: string) => void;
    onTransaction?: (storeNames: string | string[], dbName?: string) => void;
  } = {},
): IDBFactory {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();
  const keyPaths = new Map<string, Map<string, string>>();
  const ensureDbStores = (dbName: string) => {
    let dbStores = databases.get(dbName);
    if (!dbStores) {
      dbStores = new Map();
      databases.set(dbName, dbStores);
    }
    if (!keyPaths.has(dbName)) keyPaths.set(dbName, new Map());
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

  return {
    open(dbName: string) {
      options.onOpen?.(dbName);
      const stores = ensureDbStores(dbName);
      const ensureStore = (name: string) => {
        let store = stores.get(name);
        if (!store) {
          store = new Map();
          stores.set(name, store);
        }
        return store;
      };
      const openReq: {
        result?: IDBDatabase;
        error?: DOMException | null;
        onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
      } = { onupgradeneeded: null, onsuccess: null, onerror: null };

      if (options.failOpen?.(dbName)) {
        queueMicrotask(() => {
          openReq.error = new DOMException("IndexedDB temporarily unavailable", "UnknownError");
          openReq.onerror?.(new Event("error"));
        });
        return openReq as unknown as IDBOpenDBRequest;
      }

      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          ensureStore(name);
          if (opts?.keyPath) keyPaths.get(dbName)?.set(name, opts.keyPath);
          return {} as IDBObjectStore;
        },
        close: () => {},
        transaction: (storeName: string | string[]) => {
          options.onTransaction?.(storeName, dbName);
          const defaultStore = Array.isArray(storeName) ? storeName[0] : storeName;
          const tx: {
            error?: DOMException | null;
            oncomplete: ((ev: Event) => void) | null;
            onerror: ((ev: Event) => void) | null;
            onabort: ((ev: Event) => void) | null;
            objectStore: (name: string) => IDBObjectStore;
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (name: string) => {
              const targetStore = name || defaultStore;
              const store = ensureStore(targetStore);
              return {
                get: (key: string) =>
                  makeRequest(() => {
                    if (targetStore === OMB_PWA_DPOP_STORE && options.failDpopGet?.()) {
                      throw new DOMException("Transient IDB read failure", "AbortError");
                    }
                    return store.get(key);
                  }),
                getAll: () => makeRequest(() => Array.from(store.values())),
                getAllKeys: () => makeRequest(() => Array.from(store.keys())),
                put: (value: unknown, key?: string) => {
                  const keyPath = keyPaths.get(dbName)?.get(targetStore);
                  const resolvedKey = key ?? (keyPath && value && typeof value === "object" ? String((value as Record<string, unknown>)[keyPath]) : undefined);
                  const shouldReject =
                    typeof options.rejectDpopPut === "function"
                      ? options.rejectDpopPut(resolvedKey ?? "")
                      : Boolean(options.rejectDpopPut);
                  if (shouldReject && targetStore === OMB_PWA_DPOP_STORE) {
                    throw new DOMException("CryptoKey cannot be cloned", "DataCloneError");
                  }
                  const req = makeRequest(() => {
                    if (resolvedKey !== undefined) store.set(resolvedKey, value);
                    return resolvedKey;
                  });
                  queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
                  return req;
                },
                delete: (key: string) => {
                  const req = makeRequest(() => {
                    store.delete(key);
                    return undefined;
                  });
                  queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
                  return req;
                },
                clear: () => {
                  const req = makeRequest(() => {
                    store.clear();
                    return undefined;
                  });
                  queueMicrotask(() => tx.oncomplete?.(new Event("complete")));
                  return req;
                },
              } as unknown as IDBObjectStore;
            },
          };
          return tx as unknown as IDBTransaction;
        },
      } as unknown as IDBDatabase;

      queueMicrotask(() => {
        openReq.result = db;
        if (!stores.has(OMB_PWA_AUTH_STORE)) {
          openReq.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
        }
        openReq.onsuccess?.(new Event("success"));
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

afterEach(() => {
  resetPwaConfigForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("pwa relay validation and #pair= parsing", () => {
  it("accepts only trusted relay origins and rejects paths, queries, or non-https relays", () => {
    expect(validateRelayUrl("https://relay.mxhan.com")).toEqual({ ok: true, origin: "https://relay.mxhan.com" });
    expect(validateRelayUrl("https://evil.example.test").ok).toBe(false);
    expect(validateRelayUrl("https://relay.mxhan.com/path").ok).toBe(false);
    expect(validateRelayUrl("https://relay.mxhan.com?x=1").ok).toBe(false);
    expect(validateRelayUrl("http://relay.mxhan.com").ok).toBe(false);
    expect(validateRelayUrl("http://127.0.0.1:4199", { allowLoopbackHttp: true })).toEqual({
      ok: true,
      origin: "http://127.0.0.1:4199",
    });
  });

  it("extracts #pair= payload and strips location.hash immediately", () => {
    const credential = `omb_pair_${"a".repeat(43)}`;
    const hash = `#pair=${encodeBase64Url({
      relayUrl: "https://relay.mxhan.com",
      credential,
      defaultBotId: "acct-bot",
    })}`;
    const replaceState = vi.fn();
    vi.stubGlobal("history", { replaceState });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      hostname: "mausbot.mxhan.com",
      pathname: "/pair",
      search: "?next=%2F",
      hash,
    });

    const parsed = takePwaPairFromLocation();
    expect(parsed).toEqual({
      ok: true,
      payload: {
        relayUrl: "https://relay.mxhan.com",
        credential,
        defaultBotId: "acct-bot",
      },
    });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/pair?next=%2F");
    expect(parsePwaPairHash("#pair=not_valid_base64").ok).toBe(false);
  });
});

describe("pwa pairing lifecycle, IndexedDB persistence, and authenticated fetch", () => {
  it("activates a #pair= payload, verifies environment identity, persists across reload, and clears on sign-out", async () => {
    const idb = createMemoryIdb();
    const credential = `omb_pair_${"c".repeat(43)}`;
    const hash = `#pair=${encodeBase64Url({
      relayUrl: "https://relay.mxhan.com",
      credential,
      defaultBotId: "accounting",
    })}`;
    const replaceState = vi.fn();
    vi.stubGlobal("history", { replaceState });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      hostname: "mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash,
    });

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "https://relay.mxhan.com/api/pair") {
        return new Response(
          JSON.stringify({
            token: "tok-pwa-1",
            device: { id: "dev-1", name: "Safari on iPhone" },
            serverName: "Home Mac mini",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://relay.mxhan.com/api/auth/session") {
        return new Response(
          JSON.stringify({
            kind: "session",
            id: "ses-1",
            environmentId: "env-mac-1",
            scopes: ["admin", "client"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://relay.mxhan.com/.well-known/openmausbot/environment") {
        return new Response(
          JSON.stringify({
            environmentId: "env-mac-1",
            label: "Home Mac mini",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://relay.mxhan.com/api/bots") {
        return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const boot = await bootstrapPwaConfig({
      idb,
      fetchImpl: fetchMock,
      deviceName: "Test iPhone",
      now: () => 1700000000000,
    });
    expect(boot.status).toBe("paired");
    expect(isRemotePwaMode()).toBe(true);
    expect(getPwaAuth()).toEqual({
      ownerKey: "https://relay.mxhan.com::env-mac-1::ses-1",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-pwa-1",
      deviceId: "dev-1",
      environmentId: "env-mac-1",
      sessionId: "ses-1",
      serverName: "Home Mac mini",
      scopes: ["admin", "client"],
      defaultBotId: "accounting",
      dpopBound: true,
      pairedAt: 1700000000000,
    });
    expect(OMB_PWA_DB_NAME).toBe("omb-pwa-v1");
    expect(OMB_PWA_DB_VERSION).toBe(4);
    expect(OMB_PWA_AUTH_ACTIVE_KEY).toBe("active");

    await remoteFetch("/api/bots", undefined, fetchMock);
    await remoteFetch("https://third-party.example.test/asset.png", undefined, fetchMock);
    const botCall = calls.find((c) => c.url === "https://relay.mxhan.com/api/bots");
    const externalCall = calls.find((c) => c.url === "https://third-party.example.test/asset.png");
    expect(botCall?.init?.credentials).toBe("omit");
    expect(new Headers(botCall?.init?.headers).get("authorization")).toBe("Bearer tok-pwa-1");
    expect(new Headers(botCall?.init?.headers).has(DPOP_HEADER)).toBe(true);
    expect(new Headers(externalCall?.init?.headers).has("authorization")).toBe(false);
    expect(new Headers(externalCall?.init?.headers).has(DPOP_HEADER)).toBe(false);
    expect(remoteUrl("/api/events?window=1")).toBe("https://relay.mxhan.com/api/events?window=1");
    expect(remoteFetchInit({ method: "POST" }).credentials).toBe("omit");

    // Simulate reload: clear in-memory cache and re-read from IndexedDB.
    const ownerKey = "https://relay.mxhan.com::env-mac-1::ses-1";
    resetPwaConfigForTests();
    expect(isRemotePwaMode()).toBe(false);
    expect(getActiveDpopKey()).toBeNull();
    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-pwa-1");
    expect(isRemotePwaMode()).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();

    // Media blob URL resolution deduplicates requests and revokes cached blob URLs on logout.
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:https://mausbot.mxhan.com/1");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const mediaFetch = vi.fn(
      async () =>
        new Response(new Blob(["img"], { type: "image/png" }), {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    ) as unknown as typeof fetch;
    const [u1, u2] = await Promise.all([
      resolveRemoteMediaUrl("/api/attachments/pic.png", mediaFetch),
      resolveRemoteMediaUrl("/api/attachments/pic.png", mediaFetch),
    ]);
    expect(u1).toBe("blob:https://mausbot.mxhan.com/1");
    expect(u2).toBe("blob:https://mausbot.mxhan.com/1");
    expect(mediaFetch).toHaveBeenCalledTimes(1);

    await clearPwaAuth(idb);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://mausbot.mxhan.com/1");
    expect(isRemotePwaMode()).toBe(false);
    expect(getActiveDpopKey()).toBeNull();
    expect(await readDpopKey(ownerKey, idb)).toBeNull();
    expect(await initPwaAuth(idb)).toBeNull();
  });

  it("rejects pairing when session and environment descriptors disagree on environmentId", async () => {
    const idb = createMemoryIdb();
    const credential = `omb_pair_${"d".repeat(43)}`;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok", device: { id: "d1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s1", environmentId: "env-a", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ environmentId: "env-b", label: "Other" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential },
      { idb, fetchImpl: fetchMock },
    );
    expect(res.ok).toBe(false);
    expect(isRemotePwaMode()).toBe(false);
  });

  it("rejects openPwaDb cleanly when blocked instead of hanging", async () => {
    const blockedIdb = {
      open() {
        const openReq: {
          onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
          onsuccess: ((ev: Event) => void) | null;
          onerror: ((ev: Event) => void) | null;
          onblocked: ((ev: Event) => void) | null;
        } = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => {
          openReq.onblocked?.(new Event("blocked"));
        });
        return openReq as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    await expect(openPwaDb(blockedIdb, { timeoutMs: 2000, blockedMs: 20 })).rejects.toThrow("IndexedDB open blocked");
  });

  it("keeps pairing working in-memory when IndexedDB storage is unavailable or rejects writes", async () => {
    const throwingIdb = {
      open() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    } as unknown as IDBFactory;
    const credential = `omb_pair_${"e".repeat(43)}`;
    const encoded = encodeBase64Url({
      relayUrl: "https://relay.mxhan.com",
      credential,
    });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash: `#pair=${encoded}`,
    });
    vi.stubGlobal("history", { replaceState: vi.fn() });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-mem-1", device: { id: "dev-m1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "sess-m1", environmentId: "env-m1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ environmentId: "env-m1", label: "Mac" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const boot = await bootstrapPwaConfig({ idb: throwingIdb, fetchImpl: fetchMock });
    expect(boot.status).toBe("paired");
    expect(getPwaAuth()?.token).toBe("tok-mem-1");
    expect(isRemotePwaMode()).toBe(true);
  });

  it("persists and restores PWA auth via localStorage backup when IndexedDB is unavailable across restart", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal("indexedDB", {
      open() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
    const credential = `omb_pair_${"f".repeat(43)}`;
    const encoded = encodeBase64Url({
      relayUrl: "https://relay.mxhan.com",
      credential,
    });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash: `#pair=${encoded}`,
    });
    vi.stubGlobal("history", { replaceState: vi.fn() });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-ls-1", device: { id: "dev-ls1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "sess-ls1", environmentId: "env-ls1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ environmentId: "env-ls1", label: "Mac" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const boot1 = await bootstrapPwaConfig({ fetchImpl: fetchMock });
    expect(boot1.status).toBe("paired");
    expect(store.has("omb.pwa.auth.v1")).toBe(true);

    // Simulate full browser restart: reset in-memory state and clear #pair= from location.
    resetPwaConfigForTests();
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash: "",
    });
    const boot2 = await bootstrapPwaConfig({ fetchImpl: fetchMock });
    expect(boot2.status).toBe("existing");
    expect(getPwaAuth()?.token).toBe("tok-ls-1");
    expect(isRemotePwaMode()).toBe(true);

    await clearPwaAuth();
    expect(store.has("omb.pwa.auth.v1")).toBe(false);
  });

  it("rejects stored auth records with disallowed relayUrl in localStorage backup", async () => {
    const store = new Map<string, string>([
      [
        "omb.pwa.auth.v1",
        JSON.stringify({
          ownerKey: "https://evil.example.test::env-1::ses-1",
          relayUrl: "https://evil.example.test",
          token: "tok-bad",
          deviceId: "d1",
          environmentId: "env-1",
          sessionId: "ses-1",
          serverName: "Evil",
          scopes: ["client"],
          pairedAt: 1700000000000,
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal("indexedDB", {
      open() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
    expect(await initPwaAuth()).toBeNull();
    expect(isRemotePwaMode()).toBe(false);
  });

  it("returns status: 'confirm' instead of overwriting an existing session when #pair= is present", async () => {
    const idb = createMemoryIdb();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    const fetchMockFn = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-existing", device: { id: "dev-1" }, serverName: "Existing Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-existing", environmentId: "env-1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ environmentId: "env-1", label: "Existing Mac" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const fetchMock = fetchMockFn as unknown as typeof fetch;

    const first = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"a".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(first.ok).toBe(true);
    fetchMockFn.mockClear();

    resetPwaConfigForTests();
    const nextCred = `omb_pair_${"b".repeat(43)}`;
    vi.stubGlobal("history", { replaceState: vi.fn() });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      hostname: "mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash: `#pair=${encodeBase64Url({ relayUrl: "https://relay.mxhan.com", credential: nextCred })}`,
    });

    const boot = await bootstrapPwaConfig({ idb, fetchImpl: fetchMock });
    expect(boot.status).toBe("confirm");
    if (boot.status === "confirm") {
      expect(boot.existing.token).toBe("tok-existing");
      expect(boot.payload.credential).toBe(nextCred);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPwaAuth()?.token).toBe("tok-existing");
  });

  it("rejects non-media MIME types in resolveRemoteMediaUrl and forces application/octet-stream in downloadRemoteUrl", async () => {
    const idb = createMemoryIdb();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-media", device: { id: "d1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s1", environmentId: "e1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e1", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await activatePwaPairing({ relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"m".repeat(43)}` }, { idb, fetchImpl: fetchMock });

    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) createdBlobs.push(obj);
      return `blob:https://mausbot.mxhan.com/${createdBlobs.length}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    for (const badType of ["image/svg+xml", "text/html", "application/javascript", ""]) {
      const badFetch = vi.fn(async () =>
        new Response(new Blob(["<svg/>"]), {
          status: 200,
          ...(badType ? { headers: { "content-type": badType } } : {}),
        }),
      ) as unknown as typeof fetch;
      await expect(resolveRemoteMediaUrl(`/api/attachments/bad-${badType || "none"}`, badFetch)).rejects.toThrow();
    }

    for (const goodType of ["image/png", "audio/mpeg", "video/mp4"]) {
      const goodFetch = vi.fn(async () =>
        new Response(new Blob(["ok"], { type: goodType }), {
          status: 200,
          headers: { "content-type": goodType },
        }),
      ) as unknown as typeof fetch;
      const url = await resolveRemoteMediaUrl(`/api/attachments/good-${goodType.replace("/", "-")}`, goodFetch);
      expect(url.startsWith("blob:")).toBe(true);
    }

    const untypedVideoFetch = vi.fn(async () =>
      new Response(new Blob(["mp4-bytes"]), {
        status: 200,
        headers: { "content-type": "video/mp4; charset=binary" },
      }),
    ) as unknown as typeof fetch;
    const untypedVideoUrl = await resolveRemoteMediaUrl("/api/attachments/safari-clip.mp4", untypedVideoFetch);
    expect(untypedVideoUrl.startsWith("blob:")).toBe(true);
    expect(createdBlobs.at(-1)?.type).toBe("video/mp4");

    const link = { href: "", download: "", style: { display: "" }, click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", {
      createElement: vi.fn(() => link),
      body: { append: vi.fn() },
    });
    const htmlDownloadFetch = vi.fn(async () =>
      new Response("<script>alert(1)</script>", { status: 200, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof fetch;
    await downloadRemoteUrl("/api/threads/t1/messages/m1/file", "report.html", htmlDownloadFetch);
    expect(createdBlobs.at(-1)?.type).toBe("application/octet-stream");
    expect(link.click).toHaveBeenCalledTimes(1);
  });

  it("invalidates in-flight media requests on clearCachedMediaBlob and revokeMediaBlobCache, and keeps download blobs alive past 1s", async () => {
    const idb = createMemoryIdb();
    const pairFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-race", device: { id: "d1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s1", environmentId: "e1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e1", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    await activatePwaPairing({ relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"r".repeat(43)}` }, { idb, fetchImpl: pairFetch });

    let blobSeq = 0;
    const revoked: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:https://mausbot.mxhan.com/race-${++blobSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => { revoked.push(url); });

    const deferred = () => {
      let resolve!: (res: Response) => void;
      const promise = new Promise<Response>((res) => { resolve = res; });
      return { promise, resolve };
    };

    const first = deferred();
    const second = deferred();
    const mediaFetch = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise) as unknown as typeof fetch;

    const p1 = resolveRemoteMediaUrl("/api/attachments/race.png", mediaFetch);
    clearCachedMediaBlob("/api/attachments/race.png");
    const p2 = resolveRemoteMediaUrl("/api/attachments/race.png", mediaFetch);

    second.resolve(new Response(new Blob(["fresh"], { type: "image/png" }), { status: 200, headers: { "content-type": "image/png" } }));
    const freshUrl = await p2;
    expect(mediaFetch).toHaveBeenCalledTimes(2);
    expect(freshUrl).toBe("blob:https://mausbot.mxhan.com/race-1");

    first.resolve(new Response(new Blob(["stale"], { type: "image/png" }), { status: 200, headers: { "content-type": "image/png" } }));
    await expect(p1).rejects.toThrow("invalidated");
    expect(blobSeq).toBe(1);
    expect(revoked).toEqual([]);
    expect(await resolveRemoteMediaUrl("/api/attachments/race.png", mediaFetch)).toBe(freshUrl);

    const third = deferred();
    const wipeFetch = vi.fn().mockReturnValueOnce(third.promise) as unknown as typeof fetch;
    const p3 = resolveRemoteMediaUrl("/api/attachments/wipe.png", wipeFetch);
    revokeMediaBlobCache();
    third.resolve(new Response(new Blob(["wiped"], { type: "image/png" }), { status: 200, headers: { "content-type": "image/png" } }));
    await expect(p3).rejects.toThrow("invalidated");

    vi.useFakeTimers();
    try {
      const link = { href: "", download: "", style: { display: "" }, click: vi.fn(), remove: vi.fn() };
      vi.stubGlobal("document", { createElement: vi.fn(() => link), body: { append: vi.fn() } });
      const dlFetch = vi.fn(async () => new Response("bytes", { status: 200 })) as unknown as typeof fetch;
      await downloadRemoteUrl("/api/attachments/big.mp4", "big.mp4", dlFetch);
      const downloadUrl = link.href;
      expect(revoked).not.toContain(downloadUrl);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(revoked).not.toContain(downloadUrl);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(revoked).toContain(downloadUrl);
    } finally {
      vi.useRealTimers();
    }
  });

  it("generates a valid v4 pairRequestId when crypto.randomUUID is unavailable", async () => {
    const idb = createMemoryIdb();
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    let sentPairRequestId: string | undefined;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { pairRequestId?: string };
        sentPairRequestId = body.pairRequestId;
        return new Response(JSON.stringify({ token: "tok-http-1", device: { id: "dev-http-1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "sess-http-1", environmentId: "env-http-1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "env-http-1", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"u".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.auth.dpopBound).toBe(false);
    }
    expect(getActiveDpopKey()).toBeNull();
    expect(sentPairRequestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("omits localStorage backup when IndexedDB succeeds, deletes stale backup on IDB read, and purges all stores on clearPwaAuth", async () => {
    const lsStore = new Map<string, string>([
      [
        "omb.pwa.auth.v1",
        JSON.stringify({
          ownerKey: "https://relay.mxhan.com::env-stale::ses-stale",
          relayUrl: "https://relay.mxhan.com",
          token: "tok-stale",
          deviceId: "dev-stale",
          environmentId: "env-stale",
          sessionId: "ses-stale",
          serverName: "Mac",
          scopes: ["client"],
          pairedAt: 1700000000000,
        }),
      ],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v); },
      removeItem: (k: string) => { lsStore.delete(k); },
    });

    const idb = createMemoryIdb();
    vi.stubGlobal("indexedDB", idb);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-idb-only", device: { id: "dev-1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-1", environmentId: "env-1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "env-1", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"z".repeat(43)}` },
      { fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    expect(lsStore.has("omb.pwa.auth.v1")).toBe(false);

    // Populate offline cache stores before clearing auth.
    const {
      OMB_PWA_OUTBOX_LEASES_STORE,
      OMB_PWA_OUTBOX_STORE,
      OMB_PWA_PREFS_STORE,
      OMB_PWA_SNAPSHOT_STORE,
    } = await import("./pwa-config");
    const { setBootPwaCache, peekBootPwaCache, setActivePwaPrefs, getActivePwaPrefs } = await import("./pwa-cache");
    const db = (await openPwaDb())!;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(
        [OMB_PWA_SNAPSHOT_STORE, OMB_PWA_OUTBOX_STORE, OMB_PWA_OUTBOX_LEASES_STORE, OMB_PWA_PREFS_STORE],
        "readwrite",
      );
      tx.objectStore(OMB_PWA_SNAPSHOT_STORE).put({ ownerKey: "k", savedAt: 1, bots: [], groups: [], sections: [], config: null }, "k");
      tx.objectStore(OMB_PWA_OUTBOX_STORE).put({ sendId: "s1", ownerKey: "k" }, "s1");
      tx.objectStore(OMB_PWA_OUTBOX_LEASES_STORE).put({ leasedUntil: 999 }, "k");
      tx.objectStore(OMB_PWA_PREFS_STORE).put({ ownerKey: "k", openPinnedOnLaunch: true, updatedAt: 1 }, "k");
      tx.oncomplete = () => resolve();
    });
    db.close();
    setBootPwaCache({ ownerKey: "k", snapshot: { ownerKey: "k", savedAt: 1, bots: [], groups: [], sections: [], config: null }, prefs: null, queryBotId: null });
    setActivePwaPrefs({ ownerKey: "k", openPinnedOnLaunch: true, updatedAt: 1 });

    // Reading valid IDB auth also deletes any lingering localStorage backup.
    lsStore.set("omb.pwa.auth.v1", "{\"stale\":true}");
    resetPwaConfigForTests();
    const restored = await initPwaAuth();
    expect(restored?.token).toBe("tok-idb-only");
    expect(lsStore.has("omb.pwa.auth.v1")).toBe(false);

    await clearPwaAuth();
    expect(peekBootPwaCache()).toBeNull();
    expect(getActivePwaPrefs()).toBeNull();

    const dbAfter = (await openPwaDb())!;
    const checkEmpty = async (storeName: string, key: string) =>
      await new Promise<unknown>((resolve) => {
        const tx = dbAfter.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result);
      });
    expect(await checkEmpty(OMB_PWA_AUTH_STORE, OMB_PWA_AUTH_ACTIVE_KEY)).toBeUndefined();
    expect(await checkEmpty(OMB_PWA_SNAPSHOT_STORE, "k")).toBeUndefined();
    expect(await checkEmpty(OMB_PWA_OUTBOX_STORE, "s1")).toBeUndefined();
    expect(await checkEmpty(OMB_PWA_OUTBOX_LEASES_STORE, "k")).toBeUndefined();
    expect(await checkEmpty(OMB_PWA_PREFS_STORE, "k")).toBeUndefined();
    expect(await checkEmpty(OMB_PWA_DPOP_STORE, paired.ok ? paired.auth.ownerKey : "k")).toBeUndefined();
    dbAfter.close();
  });

  it("sends dpopPublicKey on /api/pair, signs verification and remoteFetch calls, and preserves DPoP across reload", async () => {
    const idb = createMemoryIdb();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let sentPublicJwk: DpopPublicJwk | undefined;

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/api/pair")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { dpopPublicKey?: unknown };
        expect(isDpopPublicJwk(body.dpopPublicKey)).toBe(true);
        sentPublicJwk = body.dpopPublicKey as DpopPublicJwk;
        return new Response(
          JSON.stringify({ token: "tok-dpop-1", device: { id: "dev-dpop-1" }, serverName: "Mac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-dpop-1", environmentId: "env-dpop-1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/.well-known/openmausbot/environment")) {
        return new Response(
          JSON.stringify({ environmentId: "env-dpop-1", label: "Mac" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const verifyProof = async (call: { url: string; init?: RequestInit }, expectedBodySha256: string) => {
      const header = new Headers(call.init?.headers).get(DPOP_HEADER);
      expect(header).toBeTruthy();
      const parsed = parseDpopProof(header!);
      expect(parsed).not.toBeNull();
      expect(parsed!.payload.bodySha256).toBe(expectedBodySha256);
      const u = new URL(call.url);
      const canonical = canonicalDpopInput({
        method: (call.init?.method ?? "GET").toUpperCase(),
        target: `${u.pathname}${u.search}`,
        ts: parsed!.payload.ts,
        nonce: parsed!.payload.nonce,
        bodySha256: parsed!.payload.bodySha256,
      });
      const verifyKey = await crypto.subtle.importKey(
        "jwk",
        sentPublicJwk!,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      const sig = new Uint8Array(parsed!.signature.byteLength);
      sig.set(parsed!.signature);
      const encoded = new TextEncoder().encode(canonical);
      const msg = new Uint8Array(encoded.byteLength);
      msg.set(encoded);
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, sig, msg)).toBe(true);
    };

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"p".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    expect(sentPublicJwk).toBeDefined();

    // Both post-pair verification requests must be signed with the newly bound DPoP key.
    await verifyProof(calls.find((c) => c.url.endsWith("/api/auth/session"))!, EMPTY_BODY_SHA256);
    await verifyProof(calls.find((c) => c.url.endsWith("/.well-known/openmausbot/environment"))!, EMPTY_BODY_SHA256);

    const postBody = JSON.stringify({ text: "hello" });
    await remoteFetch(
      "/api/bots/b1/messages",
      { method: "POST", headers: { "content-type": "application/json" }, body: postBody },
      fetchMock,
    );
    const postCall = calls.find((c) => c.url.endsWith("/api/bots/b1/messages"))!;
    await verifyProof(postCall, createHash("sha256").update(postBody).digest("hex"));

    // Simulate reload and verify DPoP signing resumes with the persisted keypair.
    resetPwaConfigForTests();
    const restored = await initPwaAuth(idb);
    expect(restored?.dpopBound).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();

    await remoteFetch("/api/bots?after=reload", undefined, fetchMock);
    const reloadCall = calls.find((c) => c.url.endsWith("/api/bots?after=reload"))!;
    await verifyProof(reloadCall, EMPTY_BODY_SHA256);
  });

  it("preserves backward compatibility for legacy non-DPoP stored sessions and IDB clone errors", async () => {
    const idb = createMemoryIdb();
    const db = (await openPwaDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(OMB_PWA_AUTH_STORE, "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(
        {
          ownerKey: "https://relay.mxhan.com::env-legacy::ses-legacy",
          relayUrl: "https://relay.mxhan.com",
          token: "tok-legacy",
          deviceId: "dev-legacy",
          environmentId: "env-legacy",
          sessionId: "ses-legacy",
          serverName: "Legacy Mac",
          scopes: ["client"],
          pairedAt: 1700000000000,
        },
        OMB_PWA_AUTH_ACTIVE_KEY,
      );
      tx.oncomplete = () => resolve();
    });
    db.close();

    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-legacy");
    expect(getActiveDpopKey()).toBeNull();

    let sawDpopHeader = false;
    const legacyFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      sawDpopHeader = new Headers(init?.headers).has(DPOP_HEADER);
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    await remoteFetch("/api/bots", undefined, legacyFetch);
    expect(sawDpopHeader).toBe(false);

    // IDB rejecting structured clone of CryptoKeyPair omits dpopPublicKey so pairing falls back cleanly without bricking reload.
    resetPwaConfigForTests();
    const cloneRejectingIdb = createMemoryIdb({ rejectDpopPut: true });
    let pairBodySeen: Record<string, unknown> | null = null;

    const pairFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        pairBodySeen = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ token: "tok-clone", device: { id: "d-clone" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-clone", environmentId: "e-clone", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-clone", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"z".repeat(43)}` },
      { idb: cloneRejectingIdb, fetchImpl: pairFetch },
    );
    expect(paired.ok).toBe(true);
    expect(pairBodySeen).not.toBeNull();
    expect("dpopPublicKey" in (pairBodySeen ?? {})).toBe(false);
    expect(getActiveDpopKey()).toBeNull();
    if (paired.ok) {
      expect(paired.auth.dpopBound).toBe(false);
      expect(await readDpopKey(paired.auth.ownerKey, cloneRejectingIdb)).toBeNull();
    }

    // Reloading the non-DPoP session succeeds cleanly without requiring a persisted DPoP key.
    resetPwaConfigForTests();
    const reloaded = await initPwaAuth(cloneRejectingIdb);
    expect(reloaded?.token).toBe("tok-clone");
    expect(reloaded?.dpopBound).toBe(false);
    expect(getActiveDpopKey()).toBeNull();
  });

  it("reuses staged dpopPublicKey on idempotent retry and fails closed if final ownerKey write fails", async () => {
    const idb = createMemoryIdb();
    const credential = `omb_pair_${"r".repeat(43)}`;
    const sentJwks: DpopPublicJwk[] = [];
    const sentRequestIds: string[] = [];
    let attempt = 0;

    const retryFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        attempt += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          pairRequestId?: string;
          dpopPublicKey?: DpopPublicJwk;
        };
        sentRequestIds.push(body.pairRequestId ?? "");
        if (body.dpopPublicKey) sentJwks.push(body.dpopPublicKey);
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "temporary outage" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ token: "tok-retry", device: { id: "d-retry" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-retry", environmentId: "e-retry", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-retry", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const firstTry = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential },
      { idb, fetchImpl: retryFetch },
    );
    expect(firstTry.ok).toBe(false);
    expect(sentRequestIds).toHaveLength(1);
    expect(await readDpopKey(`pending:${sentRequestIds[0]}`, idb)).not.toBeNull();

    const secondTry = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential },
      { idb, fetchImpl: retryFetch },
    );
    expect(secondTry.ok).toBe(true);
    expect(sentRequestIds).toHaveLength(2);
    expect(sentRequestIds[1]).toBe(sentRequestIds[0]);
    expect(sentJwks).toHaveLength(2);
    expect(sentJwks[1]).toEqual(sentJwks[0]);
    expect(await readDpopKey(`pending:${sentRequestIds[0]}`, idb)).toBeNull();
    if (secondTry.ok) {
      expect(await readDpopKey(secondTry.auth.ownerKey, idb)).not.toBeNull();
    }

    // If staging succeeds but persisting under ownerKey fails, do not save a broken dpopBound record.
    resetPwaConfigForTests();
    let failedStagingId = "";
    const ownerWriteFailIdb = createMemoryIdb({
      rejectDpopPut: (key) => !key.startsWith("pending:"),
    });
    const failFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { pairRequestId?: string };
        failedStagingId = body.pairRequestId ?? "";
        return new Response(JSON.stringify({ token: "tok-fail", device: { id: "d-fail" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-fail", environmentId: "e-fail", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-fail", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const failed = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"w".repeat(43)}` },
      { idb: ownerWriteFailIdb, fetchImpl: failFetch },
    );
    expect(failed.ok).toBe(false);
    expect(getPwaAuth()).toBeNull();
    expect(getActiveDpopKey()).toBeNull();
    expect(await readDpopKey(`pending:${failedStagingId}`, ownerWriteFailIdb)).toBeNull();
    expect(await initPwaAuth(ownerWriteFailIdb)).toBeNull();
  });

  it("fails closed in initPwaAuth when IndexedDB loses dpop_keys while localStorage backup holds a dpopBound record", async () => {
    const lsStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v); },
      removeItem: (k: string) => { lsStore.delete(k); },
    });
    const initialIdb = createMemoryIdb();
    vi.stubGlobal("indexedDB", initialIdb);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-evict", device: { id: "d-evict" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-evict", environmentId: "e-evict", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-evict", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"v".repeat(43)}` },
      { fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    expect(lsStore.has("omb.pwa.auth.v1")).toBe(false);

    // Explicitly populate legacy localStorage backup for a dpopBound session when IndexedDB has lost dpop_keys.
    if (paired.ok) {
      lsStore.set("omb.pwa.auth.v1", JSON.stringify(paired.auth));
    }

    // Simulate iOS evicting IndexedDB while localStorage backup survives.
    resetPwaConfigForTests();
    const evictedIdb = createMemoryIdb();
    vi.stubGlobal("indexedDB", evictedIdb);

    const restored = await initPwaAuth();
    expect(restored).toBeNull();
    expect(getPwaAuth()).toBeNull();
    expect(getActiveDpopKey()).toBeNull();
    expect(isRemotePwaMode()).toBe(false);
    expect(lsStore.has("omb.pwa.auth.v1")).toBe(false);
  });

  it("does not tear activeDpopPrivateKey during re-pairing before commit", async () => {
    const idb = createMemoryIdb();
    const verifySignature = async (call: { url: string; init?: RequestInit }, publicJwk: DpopPublicJwk) => {
      const header = new Headers(call.init?.headers).get(DPOP_HEADER);
      expect(header).toBeTruthy();
      const parsed = parseDpopProof(header!);
      expect(parsed).not.toBeNull();
      const u = new URL(call.url);
      const canonical = canonicalDpopInput({
        method: (call.init?.method ?? "GET").toUpperCase(),
        target: `${u.pathname}${u.search}`,
        ts: parsed!.payload.ts,
        nonce: parsed!.payload.nonce,
        bodySha256: parsed!.payload.bodySha256,
      });
      const verifyKey = await crypto.subtle.importKey(
        "jwk",
        publicJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      const sig = new Uint8Array(parsed!.signature.byteLength);
      sig.set(parsed!.signature);
      const encoded = new TextEncoder().encode(canonical);
      const msg = new Uint8Array(encoded.byteLength);
      msg.set(encoded);
      return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, sig, msg);
    };

    let jwk1: DpopPublicJwk | undefined;
    const fetch1 = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { dpopPublicKey?: DpopPublicJwk };
        jwk1 = body.dpopPublicKey;
        return new Response(JSON.stringify({ token: "tok-s1", device: { id: "d-s1" }, serverName: "Mac 1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-1", environmentId: "env-1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "env-1", label: "Mac 1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const first = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"1".repeat(43)}` },
      { idb, fetchImpl: fetch1 },
    );
    expect(first.ok).toBe(true);
    expect(jwk1).toBeDefined();
    const key1 = getActiveDpopKey();
    expect(key1).not.toBeNull();

    // Pause session 2 mid-verification and verify background remoteFetch still uses session 1's token + key1.
    let jwk2: DpopPublicJwk | undefined;
    let releaseSessionVerify!: () => void;
    let notifySessionStarted!: () => void;
    const sessionStarted = new Promise<void>((resolve) => { notifySessionStarted = resolve; });
    const sessionGate = new Promise<void>((resolve) => { releaseSessionVerify = resolve; });

    const fetch2 = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/pair")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { dpopPublicKey?: DpopPublicJwk };
        jwk2 = body.dpopPublicKey;
        return new Response(JSON.stringify({ token: "tok-s2", device: { id: "d-s2" }, serverName: "Mac 2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        notifySessionStarted();
        await sessionGate;
        return new Response(
          JSON.stringify({ kind: "session", id: "ses-2", environmentId: "env-2", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "env-2", label: "Mac 2" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const repairPromise = activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"2".repeat(43)}` },
      { idb, fetchImpl: fetch2 },
    );

    await sessionStarted;
    expect(getPwaAuth()?.token).toBe("tok-s1");
    expect(getActiveDpopKey()).toBe(key1);

    let bgCall: { url: string; init?: RequestInit } | null = null;
    const bgFetch = vi.fn(async (url: string, init?: RequestInit) => {
      bgCall = { url, init };
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    await remoteFetch("/api/bots?inFlight=1", undefined, bgFetch);
    expect(bgCall).not.toBeNull();
    expect(new Headers(bgCall!.init?.headers).get("authorization")).toBe("Bearer tok-s1");
    expect(await verifySignature(bgCall!, jwk1!)).toBe(true);

    releaseSessionVerify();
    const second = await repairPromise;
    expect(second.ok).toBe(true);
    expect(jwk2).toBeDefined();
    expect(getPwaAuth()?.token).toBe("tok-s2");
    expect(getActiveDpopKey()).not.toBeNull();
    expect(getActiveDpopKey()).not.toBe(key1);

    let afterCall: { url: string; init?: RequestInit } | null = null;
    const afterFetch = vi.fn(async (url: string, init?: RequestInit) => {
      afterCall = { url, init };
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    await remoteFetch("/api/bots?afterCommit=1", undefined, afterFetch);
    expect(afterCall).not.toBeNull();
    expect(new Headers(afterCall!.init?.headers).get("authorization")).toBe("Bearer tok-s2");
    expect(await verifySignature(afterCall!, jwk2!)).toBe(true);
  });

  it("restores a dpopBound pairing in initPwaAuth using a single IndexedDB open and transaction", async () => {
    let openCount = 0;
    const txScopes: Array<string | string[]> = [];
    const idb = createMemoryIdb({
      onOpen: () => { openCount += 1; },
      onTransaction: (stores) => { txScopes.push(stores); },
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-single-open", device: { id: "d-single" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-single", environmentId: "e-single", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-single", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"s".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);

    resetPwaConfigForTests();
    openCount = 0;
    txScopes.length = 0;

    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-single-open");
    expect(restored?.dpopBound).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();
    expect(openCount).toBe(1);
    expect(txScopes).toEqual([[OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE]]);
  });

  it("preserves stored pairing and resets initPromise on transient dpop_keys read error so a later initPwaAuth succeeds", async () => {
    let failDpopGet = false;
    const idb = createMemoryIdb({
      failDpopGet: () => failDpopGet,
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-transient-tx", device: { id: "d-tx" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-tx", environmentId: "e-tx", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-tx", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"t".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    const ownerKey = paired.ok ? paired.auth.ownerKey : "";

    resetPwaConfigForTests();
    failDpopGet = true;

    const failedAttempt = await initPwaAuth(idb);
    expect(failedAttempt).toBeNull();
    expect(getPwaAuth()).toBeNull();
    expect(getActiveDpopKey()).toBeNull();

    // Neither auth nor dpop_keys was wiped, and initPromise was reset so calling initPwaAuth again recovers.
    failDpopGet = false;
    expect(await readDpopKey(ownerKey, idb)).not.toBeNull();

    const recovered = await initPwaAuth(idb);
    expect(recovered?.token).toBe("tok-transient-tx");
    expect(recovered?.dpopBound).toBe(true);
    expect(getPwaAuth()?.token).toBe("tok-transient-tx");
    expect(getActiveDpopKey()).not.toBeNull();
  });

  it("preserves localStorage backup and dpop_keys on transient IndexedDB open error and recovers on subsequent initPwaAuth", async () => {
    const lsStore = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v); },
      removeItem: (k: string) => { lsStore.delete(k); },
    });
    let failOpen = false;
    const idb = createMemoryIdb({
      failOpen: () => failOpen,
    });
    vi.stubGlobal("indexedDB", idb);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-transient-open", device: { id: "d-open" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-open", environmentId: "e-open", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-open", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"o".repeat(43)}` },
      { fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    if (paired.ok) {
      lsStore.set("omb.pwa.auth.v1", JSON.stringify(paired.auth));
    }

    resetPwaConfigForTests();
    failOpen = true;

    const failedAttempt = await initPwaAuth();
    expect(failedAttempt).toBeNull();
    expect(lsStore.has("omb.pwa.auth.v1")).toBe(true);

    failOpen = false;
    const recovered = await initPwaAuth();
    expect(recovered?.token).toBe("tok-transient-open");
    expect(recovered?.dpopBound).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();
  });

  it("retries once automatically after a single transient dpop_keys read error", async () => {
    let remainingFailures = 1;
    const idb = createMemoryIdb({
      failDpopGet: () => {
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          return true;
        }
        return false;
      },
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-auto-retry", device: { id: "d-retry1" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-retry1", environmentId: "e-retry1", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-retry1", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"k".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);

    resetPwaConfigForTests();
    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-auto-retry");
    expect(restored?.dpopBound).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();
    expect(remainingFailures).toBe(0);
  });

  it("auto-calibrates DPoP clock skew from the server Date header and retries once without forcing re-pair", async () => {
    const idb = createMemoryIdb();
    const pairFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-skew", device: { id: "d-skew" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-skew", environmentId: "e-skew", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-skew", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"c".repeat(43)}` },
      { idb, fetchImpl: pairFetch },
    );
    expect(paired.ok).toBe(true);

    const serverNowMs = Date.now() + 10 * 60_000;
    const seenProofTs: number[] = [];
    const skewedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const header = new Headers(init?.headers).get(DPOP_HEADER);
      const parsed = header ? parseDpopProof(header) : null;
      if (parsed) seenProofTs.push(parsed.payload.ts);
      if (seenProofTs.length === 1) {
        return new Response(JSON.stringify({ error: "unauthorized: DPoP proof timestamp out of range" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            date: new Date(serverNowMs).toUTCString(),
          },
        });
      }
      return new Response(JSON.stringify({ kind: "session", id: "s-skew", scopes: ["client"] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const res = await remoteFetch("/api/auth/session", undefined, skewedFetch);
    expect(res.status).toBe(200);
    expect(seenProofTs).toHaveLength(2);
    expect(Math.abs(seenProofTs[1]! - Math.floor(serverNowMs / 1000))).toBeLessThanOrEqual(3);
  });

  it("retries missing dpop_keys reads before failing closed and preserves IndexedDB auth record without wiping", async () => {
    let dropDpopReads = 2;
    const baseIdb = createMemoryIdb();
    const flakyIdb: IDBFactory = {
      ...baseIdb,
      open(name: string, version?: number) {
        const req = baseIdb.open(name, version);
        const origSetSuccess = Object.getOwnPropertyDescriptor(req, "onsuccess");
        void origSetSuccess;
        const wrapped = new Proxy(req, {
          set(target, prop, value) {
            if (prop === "onsuccess" && typeof value === "function") {
              (target as unknown as Record<string, unknown>)[prop] = (ev: Event) => {
                const db = target.result;
                const origTx = db.transaction.bind(db);
                db.transaction = ((storeNames: string | string[], mode?: IDBTransactionMode) => {
                  const tx = origTx(storeNames, mode);
                  const origStore = tx.objectStore.bind(tx);
                  tx.objectStore = ((storeName: string) => {
                    const store = origStore(storeName);
                    if (storeName === OMB_PWA_DPOP_STORE && mode === "readonly") {
                      const origGet = store.get.bind(store);
                      store.get = ((key: IDBValidKey) => {
                        if (dropDpopReads > 0) {
                          dropDpopReads -= 1;
                          const fakeReq: { result?: unknown; onsuccess: ((e: Event) => void) | null; onerror: ((e: Event) => void) | null } = {
                            onsuccess: null,
                            onerror: null,
                          };
                          queueMicrotask(() => {
                            fakeReq.result = undefined;
                            fakeReq.onsuccess?.(new Event("success"));
                          });
                          return fakeReq as unknown as IDBRequest;
                        }
                        return origGet(key);
                      }) as typeof store.get;
                    }
                    return store;
                  }) as typeof tx.objectStore;
                  return tx;
                }) as typeof db.transaction;
                value(ev);
              };
              return true;
            }
            (target as unknown as Record<PropertyKey, unknown>)[prop] = value;
            return true;
          },
        });
        return wrapped;
      },
    };

    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-dpop-flaky", device: { id: "d-flaky" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-flaky", environmentId: "e-flaky", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-flaky", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"f".repeat(43)}` },
      { idb: baseIdb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);

    // 2 transient missing reads recover automatically during initPwaAuth retries.
    resetPwaConfigForTests();
    const recovered = await initPwaAuth(flakyIdb);
    expect(recovered?.token).toBe("tok-dpop-flaky");
    expect(getActiveDpopKey()).not.toBeNull();
    expect(getLastPwaAuthResetNotice()).toBeNull();

    // Even if all retries return missing, initPwaAuth fails closed WITHOUT wiping IndexedDB, so a subsequent launch recovers.
    resetPwaConfigForTests();
    dropDpopReads = 50;
    const failed = await initPwaAuth(flakyIdb);
    expect(failed).toBeNull();
    expect(getPwaAuth()).toBeNull();
    expect(getLastPwaAuthResetNotice()?.code).toBe("dpop_key_missing");

    dropDpopReads = 0;
    const recoveredAfterMiss = await initPwaAuth(flakyIdb);
    expect(recoveredAfterMiss?.token).toBe("tok-dpop-flaky");
    expect(getActiveDpopKey()).not.toBeNull();
    expect(getLastPwaAuthResetNotice()).toBeNull();
  });

  it("returns storage-error from bootstrapPwaConfig when IndexedDB fails transiently and pwaReady does not clobber the settled failure", async () => {
    let openCalls = 0;
    const failingIdb = createMemoryIdb({
      failOpen: () => true,
      onOpen: () => { openCalls += 1; },
    });
    vi.stubGlobal("indexedDB", failingIdb);
    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", origin: "https://mausbot.mxhan.com", hostname: "mausbot.mxhan.com" });
    const boot = await bootstrapPwaConfig({ idb: failingIdb });
    expect(boot.status).toBe("storage-error");
    expect(getLastPwaAuthResetNotice()?.code).toBe("idb_transient_error");

    const opensAfterBoot = openCalls;
    expect(await pwaReady()).toBeNull();
    expect(openCalls).toBe(opensAfterBoot);
    expect(getLastPwaAuthResetNotice()?.code).toBe("idb_transient_error");
  });

  it("isolates auth + DPoP keys in omb-pwa-auth-v1 so corrupting/failing omb-pwa-v1 cache DB preserves pairing", async () => {
    let failLegacyDb = false;
    const idb = createMemoryIdb({
      failOpen: (dbName) => failLegacyDb && dbName === OMB_PWA_DB_NAME,
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-iso", device: { id: "d-iso" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-iso", environmentId: "e-iso", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-iso", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"i".repeat(43)}` },
      { idb, fetchImpl: fetchMock },
    );
    expect(paired.ok).toBe(true);
    expect(OMB_PWA_AUTH_DB_NAME).toBe("omb-pwa-auth-v1");

    // Even if omb-pwa-v1 becomes completely unreadable/corrupted, omb-pwa-auth-v1 restores pairing cleanly.
    resetPwaConfigForTests();
    failLegacyDb = true;
    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-iso");
    expect(restored?.dpopBound).toBe(true);
    expect(getActiveDpopKey()).not.toBeNull();
  });

  it("migrates legacy omb-pwa-v1 auth + DPoP key into omb-pwa-auth-v1 on first read", async () => {
    const idb = createMemoryIdb();
    const { generateDpopKeyPair } = await import("./pwa-dpop");
    const generated = (await generateDpopKeyPair())!;
    const ownerKey = "https://relay.mxhan.com::env-mig::ses-mig";
    const legacyDb = (await openPwaDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = legacyDb.transaction([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(
        {
          ownerKey,
          relayUrl: "https://relay.mxhan.com",
          token: "tok-mig",
          deviceId: "d-mig",
          environmentId: "env-mig",
          sessionId: "ses-mig",
          serverName: "Migrated Mac",
          scopes: ["client"],
          dpopBound: true,
          pairedAt: 1700000000000,
        },
        OMB_PWA_AUTH_ACTIVE_KEY,
      );
      tx.objectStore(OMB_PWA_DPOP_STORE).put(generated.keyPair, ownerKey);
      tx.oncomplete = () => resolve();
    });
    legacyDb.close();

    const restored = await initPwaAuth(idb);
    expect(restored?.token).toBe("tok-mig");
    expect(getActiveDpopKey()).not.toBeNull();

    // Give background migration microtasks a tick and verify omb-pwa-auth-v1 now owns the migrated record.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const authDb = (await openPwaAuthDb(idb))!;
    const migratedAuth = await new Promise<unknown>((resolve) => {
      const req = authDb.transaction(OMB_PWA_AUTH_STORE, "readonly").objectStore(OMB_PWA_AUTH_STORE).get(OMB_PWA_AUTH_ACTIVE_KEY);
      req.onsuccess = () => resolve(req.result);
    });
    authDb.close();
    expect((migratedAuth as { token?: string } | undefined)?.token).toBe("tok-mig");
  });

  it("detects a corrupt/un-signable CryptoKey handle during initPwaAuth and returns dpop-key-missing from bootstrapPwaConfig", async () => {
    const idb = createMemoryIdb();
    const ownerKey = "https://relay.mxhan.com::env-bad::ses-bad";
    const authDb = (await openPwaAuthDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = authDb.transaction([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(
        {
          ownerKey,
          relayUrl: "https://relay.mxhan.com",
          token: "tok-corrupt",
          deviceId: "d-corrupt",
          environmentId: "env-bad",
          sessionId: "ses-bad",
          serverName: "Mac",
          scopes: ["client"],
          dpopBound: true,
          pairedAt: 1700000000000,
        },
        OMB_PWA_AUTH_ACTIVE_KEY,
      );
      // Deserialized dead handle: looks like a CryptoKeyPair object, but subtle.sign rejects.
      tx.objectStore(OMB_PWA_DPOP_STORE).put(
        {
          privateKey: { type: "private", usages: ["sign"] },
          publicKey: { type: "public", usages: ["verify"] },
        },
        ownerKey,
      );
      tx.oncomplete = () => resolve();
    });
    authDb.close();

    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", origin: "https://mausbot.mxhan.com", hostname: "mausbot.mxhan.com" });
    const boot = await bootstrapPwaConfig({ idb });
    expect(boot.status).toBe("dpop-key-missing");
    if (boot.status === "dpop-key-missing") {
      expect(boot.code).toBe("dpop_key_corrupt");
    }
    expect(getPwaAuth()).toBeNull();
    expect(getActiveDpopKey()).toBeNull();
  });

  it("retries ALL concurrent remoteFetch calls after DPoP clock-skew calibration and retries idempotent DPoP replay once", async () => {
    const idb = createMemoryIdb();
    const pairFetch = vi.fn(async (url: string) => {
      if (url.endsWith("/api/pair")) {
        return new Response(JSON.stringify({ token: "tok-conc", device: { id: "d-conc" }, serverName: "Mac" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/session")) {
        return new Response(
          JSON.stringify({ kind: "session", id: "s-conc", environmentId: "e-conc", scopes: ["client"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ environmentId: "e-conc", label: "Mac" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const paired = await activatePwaPairing(
      { relayUrl: "https://relay.mxhan.com", credential: `omb_pair_${"q".repeat(43)}` },
      { idb, fetchImpl: pairFetch },
    );
    expect(paired.ok).toBe(true);

    const serverNowMs = Date.now() + 12 * 60_000;
    const serverNowSec = Math.floor(serverNowMs / 1000);
    const concurrentFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const header = new Headers(init?.headers).get(DPOP_HEADER);
      const parsed = header ? parseDpopProof(header) : null;
      if (!parsed || Math.abs(parsed.payload.ts - serverNowSec) > 300) {
        return new Response(JSON.stringify({ error: "unauthorized: DPoP proof timestamp out of range" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            date: new Date(serverNowMs).toUTCString(),
          },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const results = await Promise.all([
      remoteFetch("/api/auth/session", undefined, concurrentFetch),
      remoteFetch("/api/bots", undefined, concurrentFetch),
      remoteFetch("/api/notifications", undefined, concurrentFetch),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);

    let replayAttempts = 0;
    const replayFetch = vi.fn(async () => {
      replayAttempts += 1;
      if (replayAttempts === 1) {
        return new Response(JSON.stringify({ error: "unauthorized: DPoP proof replay" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const replayRes = await remoteFetch("/api/bots", undefined, replayFetch);
    expect(replayRes.status).toBe(200);
    expect(replayAttempts).toBe(2);
  });

  it("preserves #pair= payload in sessionStorage across a mid-boot reload until pairing settles", () => {
    const ss = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => ss.get(k) ?? null,
      setItem: (k: string, v: string) => { ss.set(k, v); },
      removeItem: (k: string) => { ss.delete(k); },
    });
    const credential = `omb_pair_${"x".repeat(43)}`;
    const hash = `#pair=${encodeBase64Url({ relayUrl: "https://relay.mxhan.com", credential })}`;
    vi.stubGlobal("history", { replaceState: vi.fn() });
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      hostname: "mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash,
    });

    const first = takePwaPairFromLocation();
    expect(first?.ok).toBe(true);

    // Simulate reload after location.hash was stripped by replaceState.
    vi.stubGlobal("location", {
      origin: "https://mausbot.mxhan.com",
      hostname: "mausbot.mxhan.com",
      pathname: "/",
      search: "",
      hash: "",
    });
    const recovered = takePwaPairFromLocation();
    expect(recovered).toEqual(first);

    clearPendingPwaPairHash();
    expect(takePwaPairFromLocation()).toBeNull();

    // Expired stashed #pair= entry is discarded automatically.
    ss.set("omb.pwa.pendingPairHash.v1", JSON.stringify({ hash, at: Date.now() - 10 * 60_000 }));
    expect(takePwaPairFromLocation()).toBeNull();
    expect(ss.has("omb.pwa.pendingPairHash.v1")).toBe(false);
  });

  it("prefers storage-error over a broken legacy omb-pwa-v1 record when omb-pwa-auth-v1 fails transiently", async () => {
    const idb = createMemoryIdb({
      failOpen: (dbName) => dbName === OMB_PWA_AUTH_DB_NAME,
    });
    const ownerKey = "https://relay.mxhan.com::env-legacy-bad::ses-legacy-bad";
    const legacyDb = (await openPwaDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = legacyDb.transaction(OMB_PWA_AUTH_STORE, "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(
        {
          ownerKey,
          relayUrl: "https://relay.mxhan.com",
          token: "tok-legacy-bad",
          deviceId: "d-lb",
          environmentId: "env-legacy-bad",
          sessionId: "ses-legacy-bad",
          serverName: "Mac",
          scopes: ["client"],
          dpopBound: true,
          pairedAt: 1700000000000,
        },
        OMB_PWA_AUTH_ACTIVE_KEY,
      );
      tx.oncomplete = () => resolve();
    });
    legacyDb.close();

    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", origin: "https://mausbot.mxhan.com", hostname: "mausbot.mxhan.com" });
    const boot = await bootstrapPwaConfig({ idb });
    expect(boot.status).toBe("storage-error");
    expect(getLastPwaAuthResetNotice()?.code).toBe("idb_transient_error");
  });

  it("waits for active IndexedDB activity before resolving whenPwaStorageIdle", async () => {
    const release = beginPwaIdbActivity();
    let settled = false;
    const wait = whenPwaStorageIdle(1000).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await wait;
    expect(settled).toBe(true);
  });

  it("falls back to legacy-db DPoP keypair when auth-db handle fails subtle.sign probe", async () => {
    const idb = createMemoryIdb();
    const { generateDpopKeyPair } = await import("./pwa-dpop");
    const goodPair = (await generateDpopKeyPair())!.keyPair;
    const ownerKey = "https://relay.mxhan.com::env-fb::ses-fb";
    const authRecord = {
      ownerKey,
      relayUrl: "https://relay.mxhan.com",
      token: "tok-fallback-sign",
      deviceId: "d-fb",
      environmentId: "env-fb",
      sessionId: "ses-fb",
      serverName: "Mac",
      scopes: ["client"],
      dpopBound: true,
      pairedAt: 1700000000000,
    };

    const authDb = (await openPwaAuthDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = authDb.transaction([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(authRecord, OMB_PWA_AUTH_ACTIVE_KEY);
      // Dead auth-db handle: passes shape check, fails subtle.sign.
      tx.objectStore(OMB_PWA_DPOP_STORE).put(
        { privateKey: { type: "private", usages: ["sign"] }, publicKey: { type: "public", usages: ["verify"] } },
        ownerKey,
      );
      tx.oncomplete = () => resolve();
    });
    authDb.close();

    const legacyDb = (await openPwaDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = legacyDb.transaction([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(authRecord, OMB_PWA_AUTH_ACTIVE_KEY);
      tx.objectStore(OMB_PWA_DPOP_STORE).put(goodPair, ownerKey);
      tx.oncomplete = () => resolve();
    });
    legacyDb.close();

    vi.stubGlobal("location", { pathname: "/", search: "", hash: "", origin: "https://mausbot.mxhan.com", hostname: "mausbot.mxhan.com" });
    const boot = await bootstrapPwaConfig({ idb });
    expect(boot.status).toBe("existing");
    expect(getPwaAuth()?.token).toBe("tok-fallback-sign");
    expect(getActiveDpopKey()).toBe(goodPair.privateKey);
    expect(getLastPwaAuthResetNotice()).toBeNull();
  });

  it("classifies transient WebCrypto sign probe OperationError as storage-error rather than dpop_key_corrupt", async () => {
    const idb = createMemoryIdb();
    const { generateDpopKeyPair } = await import("./pwa-dpop");
    const goodPair = (await generateDpopKeyPair())!.keyPair;
    const ownerKey = "https://relay.mxhan.com::env-op::ses-op";
    const authRecord = {
      ownerKey,
      relayUrl: "https://relay.mxhan.com",
      token: "tok-op-err",
      deviceId: "d-op",
      environmentId: "env-op",
      sessionId: "ses-op",
      serverName: "Mac",
      scopes: ["client"],
      dpopBound: true,
      pairedAt: 1700000000000,
    };

    const authDb = (await openPwaAuthDb(idb))!;
    await new Promise<void>((resolve) => {
      const tx = authDb.transaction([OMB_PWA_AUTH_STORE, OMB_PWA_DPOP_STORE], "readwrite");
      tx.objectStore(OMB_PWA_AUTH_STORE).put(authRecord, OMB_PWA_AUTH_ACTIVE_KEY);
      tx.objectStore(OMB_PWA_DPOP_STORE).put(goodPair, ownerKey);
      tx.oncomplete = () => resolve();
    });
    authDb.close();

    vi.useFakeTimers();
    try {
      vi.spyOn(crypto.subtle, "sign").mockRejectedValue(new DOMException("CoreCrypto unavailable", "OperationError"));
      vi.stubGlobal("location", { pathname: "/", search: "", hash: "", origin: "https://mausbot.mxhan.com", hostname: "mausbot.mxhan.com" });
      const bootPromise = bootstrapPwaConfig({ idb });
      await vi.runAllTimersAsync();
      const boot = await bootPromise;
      expect(boot.status).toBe("storage-error");
      expect(getLastPwaAuthResetNotice()?.code).toBe("idb_transient_error");
      expect(getLastPwaAuthResetNotice()?.detail).toContain("sign_probe_OperationError");
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards one-shot silent storage auto-heal with sessionStorage cooldown to prevent reload loops", () => {
    const ss = new Map<string, string>();
    const storage = {
      getItem: (k: string) => ss.get(k) ?? null,
      setItem: (k: string, v: string) => { ss.set(k, v); },
      removeItem: (k: string) => { ss.delete(k); },
    };
    const reload = vi.fn();

    expect(attemptPwaStorageBootAutoHeal({ now: 10_000, storage, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Second attempt within cooldown is blocked.
    expect(attemptPwaStorageBootAutoHeal({ now: 20_000, storage, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After cooldown expires, one more attempt is permitted.
    expect(
      attemptPwaStorageBootAutoHeal({ now: 10_000 + PWA_STORAGE_AUTO_HEAL_COOLDOWN_MS + 1, storage, reload }),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);

    // Clearing the guard (e.g. after successful boot) re-enables auto-heal.
    clearPwaStorageBootAutoHeal(storage);
    expect(attemptPwaStorageBootAutoHeal({ now: 10_000 + PWA_STORAGE_AUTO_HEAL_COOLDOWN_MS + 5, storage, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(3);

    // Throwing storage refuses automatic reload to avoid infinite WebKit reload traps.
    const brokenStorage = {
      getItem: () => { throw new Error("SecurityError"); },
      setItem: () => { throw new Error("SecurityError"); },
    };
    expect(attemptPwaStorageBootAutoHeal({ now: 999_999, storage: brokenStorage, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it("purges Mini App memory and IDB caches on same-environment re-pairing when ownerKey changes", async () => {
    const idb = createMemoryIdb();
    const { setPwaAuth } = await import("./pwa-config");
    const { clearMiniAppClientCache, miniAppClientCache } = await import("../components/mini-apps/mini-app-client-cache");
    const {
      readCachedMiniAppInventory,
      writeCachedMiniAppInventory,
    } = await import("../components/mini-apps/mini-app-pwa-idb");

    const envId = "env-same-repair";
    const storageKey = `omb-mini-app:${envId}`;
    clearMiniAppClientCache(storageKey);

    await setPwaAuth(
      {
        ownerKey: `https://relay.mxhan.com::${envId}::ses-1`,
        relayUrl: "https://relay.mxhan.com",
        token: "tok-ses-1",
        deviceId: "dev-1",
        environmentId: envId,
        sessionId: "ses-1",
        serverName: "Mac",
        scopes: ["client"],
        pairedAt: 1_700_000_000_000,
      },
      idb,
    );

    const sampleApp = {
      id: "app-1",
      slug: "app-1",
      title: "App 1",
      description: "",
      status: "active" as const,
      revision: 1,
      templateVersion: 1,
      publisherBotIds: [],
      createdAt: 1,
      updatedAt: 2,
    };
    miniAppClientCache(storageKey).setInventory([sampleApp]);
    await writeCachedMiniAppInventory(storageKey, [sampleApp], idb);
    expect(miniAppClientCache(storageKey).getInventory()).toHaveLength(1);
    expect(await readCachedMiniAppInventory(storageKey, idb)).toHaveLength(1);

    await setPwaAuth(
      {
        ownerKey: `https://relay.mxhan.com::${envId}::ses-2`,
        relayUrl: "https://relay.mxhan.com",
        token: "tok-ses-2",
        deviceId: "dev-2",
        environmentId: envId,
        sessionId: "ses-2",
        serverName: "Mac",
        scopes: ["client"],
        pairedAt: 1_700_000_010_000,
      },
      idb,
    );

    expect(miniAppClientCache(storageKey).getInventory()).toBeNull();
    expect(await readCachedMiniAppInventory(storageKey, idb)).toBeNull();
    clearMiniAppClientCache(storageKey);
  });

  it("clears omb-unsent-sends in localStorage and failedComposerSends in memory on clearPwaAuth", async () => {
    const idb = createMemoryIdb();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    const { failedComposerSends, holdUnsentSend, rememberFailedComposerSend } = await import("./drafts");

    holdUnsentSend("bot:b1:t1", {
      sendId: "unsent-before-signout",
      text: "hello",
      requestText: "hello",
      threadId: "t1",
    });
    rememberFailedComposerSend("bot:b1:t1", {
      sendId: "failed-before-signout",
      text: "world",
      requestText: "world",
      threadId: "t1",
    });
    expect(store.get("omb-unsent-sends")).toContain("unsent-before-signout");
    expect(failedComposerSends("bot:b1:t1").map((s) => s.sendId)).toEqual(["failed-before-signout"]);

    await clearPwaAuth(idb);

    expect(store.has("omb-unsent-sends")).toBe(false);
    expect(failedComposerSends("bot:b1:t1")).toEqual([]);
  });

  it("awaits Mini App IDB owner cache deletion in setPwaAuth before resolving so immediate writes are preserved", async () => {
    const idb = createMemoryIdb();
    const { setPwaAuth } = await import("./pwa-config");
    const { clearMiniAppClientCache } = await import("../components/mini-apps/mini-app-client-cache");
    const {
      OMB_PWA_MINIAPP_CACHE_DB_NAME,
      OMB_PWA_MINIAPP_DOC_STORE,
      readCachedMiniAppDocument,
      writeCachedMiniAppDocument,
    } = await import("../components/mini-apps/mini-app-pwa-idb");

    const envId = "env-await-idb-purge";
    const storageKey = `omb-mini-app:${envId}`;
    clearMiniAppClientCache(storageKey);

    await setPwaAuth(
      {
        ownerKey: `https://relay.mxhan.com::${envId}::ses-old`,
        relayUrl: "https://relay.mxhan.com",
        token: "tok-old",
        deviceId: "dev-old",
        environmentId: envId,
        sessionId: "ses-old",
        serverName: "Mac",
        scopes: ["client"],
        pairedAt: 1_700_000_000_000,
      },
      idb,
    );

    const makeDoc = (title: string, revision: number) => ({
      app: {
        id: "app-race",
        slug: "app-race",
        title,
        description: "",
        status: "active" as const,
        revision,
        templateVersion: 1,
        publisherBotIds: [],
        createdAt: 1,
        updatedAt: revision,
      },
      html: "<div>race</div>",
      bindings: [],
      versions: [],
    });

    await writeCachedMiniAppDocument(storageKey, makeDoc("Old Session Doc", 1), "\"etag-1\"", idb);
    expect((await readCachedMiniAppDocument(storageKey, "app-race", idb))?.doc.app.title).toBe("Old Session Doc");

    let releaseDeleteOpen!: () => void;
    let delayedDeleteOpenStarted = false;
    const delayedIdb: IDBFactory = {
      ...idb,
      open(dbName: string, version?: number) {
        if (dbName === OMB_PWA_MINIAPP_CACHE_DB_NAME && !delayedDeleteOpenStarted) {
          delayedDeleteOpenStarted = true;
          const delayedReq: {
            result?: IDBDatabase;
            error?: DOMException | null;
            onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
            onsuccess: ((ev: Event) => void) | null;
            onerror: ((ev: Event) => void) | null;
            onblocked: ((ev: Event) => void) | null;
          } = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
          const realReq = idb.open(dbName, version);
          let openedDb: IDBDatabase | null = null;
          const gate = new Promise<void>((resolve) => {
            releaseDeleteOpen = resolve;
          });
          realReq.onupgradeneeded = (ev) => {
            delayedReq.result = realReq.result;
            delayedReq.onupgradeneeded?.(ev);
          };
          realReq.onsuccess = () => {
            openedDb = realReq.result;
            void gate.then(() => {
              delayedReq.result = openedDb!;
              delayedReq.onsuccess?.(new Event("success"));
            });
          };
          realReq.onerror = (ev) => {
            delayedReq.error = realReq.error;
            delayedReq.onerror?.(ev);
          };
          return delayedReq as unknown as IDBOpenDBRequest;
        }
        return idb.open(dbName, version);
      },
    } as unknown as IDBFactory;

    let setAuthSettled = false;
    const rePairPromise = setPwaAuth(
      {
        ownerKey: `https://relay.mxhan.com::${envId}::ses-new`,
        relayUrl: "https://relay.mxhan.com",
        token: "tok-new",
        deviceId: "dev-new",
        environmentId: envId,
        sessionId: "ses-new",
        serverName: "Mac",
        scopes: ["client"],
        pairedAt: 1_700_000_010_000,
      },
      delayedIdb,
    ).then(() => {
      setAuthSettled = true;
    });

    await vi.waitFor(() => {
      expect(delayedDeleteOpenStarted).toBe(true);
    });
    expect(setAuthSettled).toBe(false);
    expect(getPwaAuth()?.sessionId).toBe("ses-old");

    releaseDeleteOpen();
    await rePairPromise;
    expect(setAuthSettled).toBe(true);
    expect(getPwaAuth()?.sessionId).toBe("ses-new");

    await writeCachedMiniAppDocument(storageKey, makeDoc("New Session Doc", 2), "\"etag-2\"", idb);
    const afterWrite = await readCachedMiniAppDocument(storageKey, "app-race", idb);
    expect(afterWrite?.doc.app.title).toBe("New Session Doc");
    expect(afterWrite?.doc.app.revision).toBe(2);
    expect(OMB_PWA_MINIAPP_DOC_STORE).toBe("documents");
    clearMiniAppClientCache(storageKey);
  });
});
