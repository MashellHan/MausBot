// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setActivePwaAuth, type PwaAuthRecord } from "./pwa-transport";
import {
  PWA_BOOT_SENTINEL_KEY,
  PWA_CLIENT_LOG_ENDPOINT,
  clearPwaLocalCachePreservingPairing,
  detectCurrentBundleName,
  flushPwaCrashLogQueue,
  initPwaCrashSentinel,
  installPwaGlobalCrashHandlers,
  markPwaBootSentinelPhase,
  pwaCrashLogBestEffortFailureCount,
  readPwaBootSentinel,
  readPwaCrashQueue,
  recordPwaCrashBreadcrumb,
  recordPwaSafeModeEntered,
  resetPwaCrashLogStateForTests,
} from "./pwa-crash-log";
import { PWA_LAST_PLACE_STORAGE_PREFIX } from "./pwa-last-place";
import { OMB_PWA_AUTH_DB_NAME, OMB_PWA_DB_NAME } from "./pwa-auth-store";
import { beginPwaBootSentinel, markPwaBootHealthy, resetPwaReloadGuardForTests } from "./pwa-reload-guard";

const ROOT = resolve(__dirname, "../..");
const BOOT_THEME_JS = readFileSync(resolve(ROOT, "public/boot-theme.js"), "utf8");

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
}

const SAMPLE_AUTH: PwaAuthRecord = {
  ownerKey: "https://relay.mxhan.com|env-1|sess-1",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_testtoken123456",
  deviceId: "dev-1",
  environmentId: "env-1",
  sessionId: "sess-1",
  serverName: "My Mac",
  scopes: ["client"],
  pairedAt: 1_735_300_000_000,
};

afterEach(() => {
  setActivePwaAuth(null);
  resetPwaCrashLogStateForTests();
  resetPwaReloadGuardForTests();
  const win = window as unknown as { __ombBootId?: string; __ombBootMounted?: boolean; __ombDisarmBootRecovery?: () => void };
  try { win.__ombDisarmBootRecovery?.(); } catch {}
  delete win.__ombBootId;
  delete win.__ombBootMounted;
  delete win.__ombDisarmBootRecovery;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("pwa-crash-log sentinel, queue auto-flush, global handlers, and pairing-preserving recovery", () => {
  it("detects previous dirty boot (WebKit Jetsam), enqueues unclean_exit_recovered + safe_mode_entered, and flushes/clears on auth ready", async () => {
    const storage = makeMemoryStorage();
    let nowMs = 1_735_300_000_000;

    // Simulate a previous session that never finished mounting (dirty boot #1).
    storage.setItem(
      PWA_BOOT_SENTINEL_KEY,
      JSON.stringify({
        bootId: "b_prev_1",
        origin: "https://mausbot.mxhan.com",
        bundle: "assets/index-old.js",
        startedAt: nowMs - 15_000,
        updatedAt: nowMs - 10_000,
        phase: "pwa_config_ready",
        status: "dirty",
        reloadCount: 1,
        dirtyCount: 1,
        dirtyWindowStart: nowMs - 15_000,
        recentEvents: [{ at: nowMs - 12_000, type: "api_response", code: "/api/bots", bytes: 2_600_000, ms: 850 }],
      }),
    );

    const init = initPwaCrashSentinel({ storage, now: () => nowMs });
    expect(init.recoveredDirtyBoot).toBe(true);
    expect(init.safeMode).toBe(true);

    const queued = readPwaCrashQueue(storage);
    expect(queued.map((q) => q.payload.kind)).toEqual(["unclean_exit_recovered", "safe_mode_entered"]);

    // While unauthenticated, flush does nothing and preserves queue.
    const uploaded: Array<{ url: string; body: Record<string, unknown>; keepalive?: boolean }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, reqInit?: RequestInit) => {
      uploaded.push({
        url: String(input),
        body: JSON.parse(String(reqInit?.body ?? "{}")) as Record<string, unknown>,
        keepalive: reqInit?.keepalive,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const beforeAuth = await flushPwaCrashLogQueue({ storage, fetchImpl: fetchMock });
    expect(beforeAuth).toEqual({ sent: 0, remaining: 2 });
    expect(fetchMock).not.toHaveBeenCalled();

    // Once PWA auth is ready, queue auto-flushes with keepalive and clears.
    setActivePwaAuth(SAMPLE_AUTH);
    const afterAuth = await flushPwaCrashLogQueue({ storage, fetchImpl: fetchMock });
    expect(afterAuth).toEqual({ sent: 2, remaining: 0 });
    expect(uploaded).toHaveLength(2);
    expect(uploaded[0]!.url).toBe(`${SAMPLE_AUTH.relayUrl}${PWA_CLIENT_LOG_ENDPOINT}`);
    expect(uploaded[0]!.keepalive).toBe(true);
    expect(uploaded[0]!.body.kind).toBe("unclean_exit_recovered");
    expect(uploaded[1]!.body.kind).toBe("safe_mode_entered");
    expect(readPwaCrashQueue(storage)).toEqual([]);

    // Marking mounted clears dirty status.
    markPwaBootSentinelPhase("root_render_called", "mounted", { storage, now: () => nowMs + 500 });
    expect(readPwaBootSentinel(storage)?.status).toBe("mounted");
  });

  it("throttles repeated window.onerror and unhandledrejection events and redacts bearer tokens", async () => {
    setActivePwaAuth(SAMPLE_AUTH);
    const storage = makeMemoryStorage();
    let nowMs = 1_735_300_100_000;
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const uninstall = installPwaGlobalCrashHandlers({ storage, now: () => nowMs, fetchImpl: fetchMock });
    try {
      const err = new TypeError("Cannot read property Bearer omb_sess_secretvalue1234");
      window.dispatchEvent(new ErrorEvent("error", { error: err, message: err.message }));
      // Immediate duplicate within 15s is throttled.
      window.dispatchEvent(new ErrorEvent("error", { error: err, message: err.message }));

      const rejEvent = new Event("unhandledrejection") as Event & { reason: unknown };
      rejEvent.reason = new Error("Promise rejected with token=sk-ant-secret1234567890abcdef");
      window.dispatchEvent(rejEvent);
      window.dispatchEvent(rejEvent);

      await new Promise((r) => setTimeout(r, 10));
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0]!.kind).toBe("window_error");
      expect(String(sentBodies[0]!.errorMessage)).not.toContain("omb_sess_secretvalue1234");
      expect(sentBodies[1]!.kind).toBe("unhandled_rejection");
      expect(String(sentBodies[1]!.errorMessage)).not.toContain("sk-ant-secret1234567890abcdef");
    } finally {
      uninstall();
    }
  });

  it("coordinates with pwa-reload-guard beginPwaBootSentinel without double-counting dirty boots and queues safe_mode_entered", () => {
    const storage = makeMemoryStorage();
    const b1 = beginPwaBootSentinel({ now: 2_000_000, storage, bootId: "g1" });
    initPwaCrashSentinel({ storage, now: () => 2_000_000, bootStart: b1 });
    expect(readPwaBootSentinel(storage)?.dirtyCount).toBe(0);
    expect(readPwaCrashQueue(storage)).toEqual([]);

    // Boot 2 after unclean Boot 1 -> dirtyCount=1 (not double-counted to 2).
    resetPwaReloadGuardForTests();
    const b2 = beginPwaBootSentinel({ now: 2_010_000, storage, bootId: "g2" });
    const c2 = initPwaCrashSentinel({ storage, now: () => 2_010_000, bootStart: b2 });
    expect(b2.dirtyCount).toBe(1);
    expect(c2.recoveredDirtyBoot).toBe(true);
    expect(c2.safeMode).toBe(false);
    expect(readPwaBootSentinel(storage)?.dirtyCount).toBe(1);
    expect(readPwaCrashQueue(storage).map((item) => item.payload.kind)).toEqual(["unclean_exit_recovered"]);

    // Boot 3 after unclean Boot 2 -> dirtyCount=2 => Safe Mode entered & queued.
    resetPwaReloadGuardForTests();
    const b3 = beginPwaBootSentinel({ now: 2_020_000, storage, bootId: "g3" });
    const c3 = initPwaCrashSentinel({ storage, now: () => 2_020_000, bootStart: b3 });
    expect(b3.dirtyCount).toBe(2);
    expect(b3.safeMode).toBe(true);
    expect(c3.safeMode).toBe(true);
    expect(readPwaCrashQueue(storage).map((item) => item.payload.kind)).toContain("safe_mode_entered");

    markPwaBootHealthy({ now: 2_021_000, storage });
    expect(readPwaBootSentinel(storage)?.mountedAt).toBe(2_021_000);
    expect(readPwaBootSentinel(storage)?.dirtyCount).toBe(0);
  });

  it("supports explicit safe_mode_entered recording and breadcrumbs", () => {
    const storage = makeMemoryStorage();
    initPwaCrashSentinel({ storage, now: () => 1_735_300_200_000 });
    recordPwaCrashBreadcrumb({ type: "api_response", code: "/api/bots", status: 200, bytes: 120_000, ms: 90 }, { storage });
    const entry = recordPwaSafeModeEntered(2, { storage, now: () => 1_735_300_201_000 });
    expect(entry.payload.kind).toBe("safe_mode_entered");
    expect(readPwaCrashQueue(storage).some((item) => item.payload.kind === "safe_mode_entered")).toBe(true);
  });

  it("clearPwaLocalCachePreservingPairing deletes omb-pwa-v1, lastPlace, and shell caches while strictly preserving omb-pwa-auth-v1", async () => {
    const storage = makeMemoryStorage();
    storage.setItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-1`, JSON.stringify({ ownerKey: "owner-1", place: { kind: "chat", selectedId: "b1" }, updatedAt: 1 }));
    storage.setItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-2`, JSON.stringify({ ownerKey: "owner-2", place: { kind: "home" }, updatedAt: 2 }));
    storage.setItem("omb.pwa.auth.v1", JSON.stringify({ token: "keep-pairing-backup" }));
    storage.setItem(PWA_BOOT_SENTINEL_KEY, JSON.stringify({ bootId: "b1", startedAt: 1, updatedAt: 1, phase: "boot", status: "dirty", reloadCount: 0 }));

    const deletedDbs: string[] = [];
    const fakeIdb: Pick<IDBFactory, "deleteDatabase"> = {
      deleteDatabase: (name: string) => {
        deletedDbs.push(name);
        const req = {} as IDBOpenDBRequest;
        queueMicrotask(() => req.onsuccess?.(new Event("success")));
        return req;
      },
    };
    const clearShellCachesFn = vi.fn(async () => {});
    const navigate = vi.fn();

    await clearPwaLocalCachePreservingPairing({
      storage,
      idb: fakeIdb,
      clearShellCachesFn,
      navigate,
    });

    expect(deletedDbs).toEqual([OMB_PWA_DB_NAME]);
    expect(deletedDbs).not.toContain(OMB_PWA_AUTH_DB_NAME);
    expect(storage.getItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-1`)).toBeNull();
    expect(storage.getItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-2`)).toBeNull();
    expect(storage.getItem(PWA_BOOT_SENTINEL_KEY)).toBeNull();
    expect(storage.getItem("omb.pwa.auth.v1")).toContain("keep-pairing-backup");
    expect(clearShellCachesFn).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("hands off pre-React boot-theme.js dirty sentinel, 25s watchdog queue entry, and cache recovery button clearing shell+asset caches and SW while preserving omb-pwa-auth-v1", async () => {
    vi.useFakeTimers();
    const local = makeMemoryStorage();
    local.setItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-a`, "poisoned-place");
    local.setItem("omb.pwa.auth.v1", "keep-auth");
    local.setItem("omb-stale-module-reload-at", "123456");
    local.setItem("omb.pwa.reload.guard.v1", '{"lastReloadAt":123456}');
    document.body.innerHTML = '<div id="root"><div data-boot-shell aria-hidden="true"></div></div>';

    const assign = vi.fn();
    const reload = vi.fn();
    const prevLoc = Object.getOwnPropertyDescriptor(window, "location");
    const prevLs = Object.getOwnPropertyDescriptor(window, "localStorage");
    const prevSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(window, "location", {
      configurable: true,
      get: () => ({ origin: "https://mausbot.mxhan.com", pathname: "/", href: "https://mausbot.mxhan.com/", assign, reload }),
    });
    Object.defineProperty(window, "localStorage", { configurable: true, value: local });
    const swUpdate = vi.fn(async () => {});
    const swUnregister = vi.fn(async () => true);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        addEventListener: () => {},
        removeEventListener: () => {},
        getRegistrations: async () => [{ update: swUpdate, unregister: swUnregister }],
      },
    });

    const deletedDbs: string[] = [];
    const deletedCaches: string[] = [];
    vi.stubGlobal("indexedDB", {
      deleteDatabase: (name: string) => {
        deletedDbs.push(name);
        const req = {} as { onsuccess?: () => void };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    vi.stubGlobal("caches", {
      keys: async () => ["omb-pwa-shell-v37", "omb-pwa-assets-v6", "unrelated-cache"],
      delete: async (k: string) => {
        deletedCaches.push(k);
        return true;
      },
    });

    try {
      vm.runInThisContext(BOOT_THEME_JS);
      const sentinel = readPwaBootSentinel(local);
      expect(sentinel?.status).toBe("dirty");
      expect(sentinel?.phase).toBe("boot_theme");

      vi.advanceTimersByTime(25_000);
      const queued = readPwaCrashQueue(local);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.payload.kind).toBe("boot_recovery");
      expect(queued[0]!.payload.errorName).toBe("BootWatchdogTimeout");

      const clearBtn = document.querySelector<HTMLButtonElement>("[data-boot-clear-cache]");
      expect(clearBtn).not.toBeNull();
      clearBtn!.click();
      await vi.runAllTimersAsync();

      expect(deletedDbs).toEqual(["omb-pwa-v1"]);
      expect(deletedDbs).not.toContain("omb-pwa-auth-v1");
      expect(deletedCaches).toEqual(["omb-pwa-shell-v37", "omb-pwa-assets-v6"]);
      expect(swUpdate).toHaveBeenCalledTimes(1);
      expect(swUnregister).toHaveBeenCalledTimes(1);
      expect(local.getItem(`${PWA_LAST_PLACE_STORAGE_PREFIX}owner-a`)).toBeNull();
      expect(local.getItem("omb-stale-module-reload-at")).toBeNull();
      expect(local.getItem("omb.pwa.reload.guard.v1")).toBeNull();
      expect(local.getItem("omb.pwa.auth.v1")).toBe("keep-auth");
      expect(assign).toHaveBeenCalledWith("/");
    } finally {
      vi.useRealTimers();
      if (prevLoc) Object.defineProperty(window, "location", prevLoc);
      if (prevLs) Object.defineProperty(window, "localStorage", prevLs);
      if (prevSw) Object.defineProperty(navigator, "serviceWorker", prevSw);
    }
  });

  it("tracks best-effort browser and storage failures without throwing during crash logging or recovery", async () => {
    const throwingStorage: Storage = {
      length: 0,
      clear: () => {},
      key: () => null,
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => { throw new Error("SecurityError"); },
    };

    expect(pwaCrashLogBestEffortFailureCount()).toBe(0);
    const qsaSpy = vi.spyOn(document, "querySelectorAll").mockImplementation(() => {
      throw new Error("DOM access denied");
    });
    expect(detectCurrentBundleName()).toBeUndefined();
    qsaSpy.mockRestore();

    const mmSpy = vi.spyOn(window, "matchMedia").mockImplementation(() => {
      throw new Error("matchMedia unsupported");
    });
    const entry = recordPwaSafeModeEntered(2, { storage: throwingStorage, now: () => 1_735_300_500_000 });
    expect(entry.payload.displayMode).toBe("unknown");
    mmSpy.mockRestore();

    initPwaCrashSentinel({ storage: throwingStorage, now: () => 1_735_300_501_000 });

    const navigate = vi.fn();
    await clearPwaLocalCachePreservingPairing({
      storage: throwingStorage,
      idb: null,
      clearShellCachesFn: async () => {},
      navigate,
    });
    expect(navigate).toHaveBeenCalledWith("/");
    expect(pwaCrashLogBestEffortFailureCount()).toBeGreaterThanOrEqual(4);
  });
});
