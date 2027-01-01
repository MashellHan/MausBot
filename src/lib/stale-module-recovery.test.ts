import { describe, expect, it, vi } from "vitest";
import {
  attemptStaleModuleAutoReload,
  clearPwaBootRecoveryLocks,
  clearPwaShellCaches,
  isStaleModuleError,
  STALE_MODULE_RELOAD_KEY,
} from "./stale-module-recovery";
import { PWA_BOOT_SENTINEL_KEY, PWA_RELOAD_GUARD_KEY } from "./pwa-reload-guard";

describe("stale-module-recovery", () => {
  it("recognizes WebKit/Chromium dynamic module import errors", () => {
    expect(isStaleModuleError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isStaleModuleError(new Error("Failed to fetch dynamically imported module: https://mausbot.mxhan.com/assets/App-abc.js"))).toBe(true);
    expect(isStaleModuleError(new Error("Regular runtime error"))).toBe(false);
  });

  it("clears shell caches and reloads once, then enforces cooldown to prevent reload loops", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const reload = vi.fn();
    const clearCaches = vi.fn(async () => {});

    expect(attemptStaleModuleAutoReload(new TypeError("Importing a module script failed."), {
      now: 100_000,
      storage,
      reload,
      clearCaches,
    })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(clearCaches).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);

    // Within cooldown: do not trigger another reload loop
    expect(attemptStaleModuleAutoReload(new TypeError("Importing a module script failed."), {
      now: 130_000,
      storage,
      reload,
      clearCaches,
    })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After 90s cooldown expires: allow recovery again
    expect(attemptStaleModuleAutoReload(new TypeError("Importing a module script failed."), {
      now: 195_000,
      storage,
      reload,
      clearCaches,
    })).toBe(true);
  });

  it("falls back to sessionStorage when localStorage getter throws SecurityError and refuses unwritable storage", async () => {
    const sessionStore = new Map<string, string>();
    const reload = vi.fn(), clearCaches = vi.fn(async () => {});
    const err = new TypeError("Importing a module script failed.");
    const origLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const origSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new DOMException("Blocked", "SecurityError"); },
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: { getItem: (k: string) => sessionStore.get(k) ?? null, setItem: (k: string, v: string) => { sessionStore.set(k, v); } },
    });
    try {
      expect(attemptStaleModuleAutoReload(err, { now: 200_000, reload, clearCaches })).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(sessionStore.get("omb-stale-module-reload-at")).toBe("200000");
      expect(attemptStaleModuleAutoReload(err, { now: 210_000, reload, clearCaches })).toBe(false);
    } finally {
      if (origLocal) Object.defineProperty(globalThis, "localStorage", origLocal);
      else Reflect.deleteProperty(globalThis, "localStorage");
      if (origSession) Object.defineProperty(globalThis, "sessionStorage", origSession);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    }

    const quotaStorage = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    expect(attemptStaleModuleAutoReload(err, { now: 300_000, storage: quotaStorage, reload, clearCaches })).toBe(false);
    expect(attemptStaleModuleAutoReload(err, { now: 300_000, storage: null, reload, clearCaches })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("clearPwaShellCaches deletes both omb-pwa-shell-* and omb-pwa-assets-* caches and clearPwaBootRecoveryLocks resets cooldown/sentinel keys", async () => {
    const deleted: string[] = [];
    vi.stubGlobal("caches", {
      keys: async () => ["omb-pwa-shell-v36", "omb-pwa-assets-v6", "other-cache"],
      delete: async (k: string) => {
        deleted.push(k);
        return true;
      },
    });
    try {
      await clearPwaShellCaches();
      expect(deleted).toEqual(["omb-pwa-shell-v36", "omb-pwa-assets-v6"]);
    } finally {
      vi.unstubAllGlobals();
    }

    const map = new Map<string, string>([
      [STALE_MODULE_RELOAD_KEY, "1234"],
      [PWA_RELOAD_GUARD_KEY, '{"lastReloadAt":1234}'],
      [PWA_BOOT_SENTINEL_KEY, '{"status":"dirty"}'],
      ["omb.pwa.auth.v1", "keep"],
    ]);
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    };
    clearPwaBootRecoveryLocks(storage);
    expect(map.has(STALE_MODULE_RELOAD_KEY)).toBe(false);
    expect(map.has(PWA_RELOAD_GUARD_KEY)).toBe(false);
    expect(map.has(PWA_BOOT_SENTINEL_KEY)).toBe(false);
    expect(map.get("omb.pwa.auth.v1")).toBe("keep");
  });
});
