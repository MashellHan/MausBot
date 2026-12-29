// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  beginPwaBootSentinel,
  claimPwaAutoReloadBudget,
  clearPwaReloadGuard,
  hasRecentDirtyPwaBoot,
  isPwaCrashLoopSafeMode,
  markPwaBootHealthy,
  PWA_BOOT_SENTINEL_KEY,
  PWA_CRASH_LOOP_WINDOW_MS,
  PWA_RELOAD_BUDGET_MS,
  PWA_RELOAD_GUARD_KEY,
  pwaReloadGuardStorageFailureCount,
  readPwaBootSentinel,
  resetPwaReloadGuardForTests,
} from "./pwa-reload-guard";
import { guardStaleChunk } from "./stale-chunk";
import { attemptStaleModuleAutoReload } from "./stale-module-recovery";
import { attemptPwaStorageBootAutoHeal } from "./pwa-config";
import { setActivePwaAuth } from "./pwa-transport";
import { setBootPwaCache, writePwaLastPlaceSync, resetPwaCacheForTests } from "./pwa-cache";
import { initialStoreStateFromPwaCache, resolveLiveResumeId, resolveLiveResumeThreadId } from "@/state/pwa-boot";
import { initialState, type Bot } from "@/state/store";

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

describe("pwa-reload-guard cross-module circuit breaker and crash-loop safe mode", () => {
  let local: Storage;
  let session: Storage;
  const origLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const origSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

  beforeEach(() => {
    resetPwaReloadGuardForTests();
    local = makeMemoryStorage();
    session = makeMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: session });
  });

  afterEach(() => {
    setActivePwaAuth(null);
    resetPwaCacheForTests();
    resetPwaReloadGuardForTests();
    if (origLocal) Object.defineProperty(globalThis, "localStorage", origLocal);
    if (origSession) Object.defineProperty(globalThis, "sessionStorage", origSession);
    vi.restoreAllMocks();
  });

  it("enforces a single 90-second auto-reload budget across stale-chunk, stale-module-recovery, and storage auto-heal", async () => {
    let now = 500_000;
    const reload = vi.fn();
    const clearCaches = vi.fn(async () => {});

    // First auto-reload via stale-module-recovery succeeds and records shared guard key.
    expect(attemptStaleModuleAutoReload(new TypeError("Importing a module script failed."), {
      now,
      storage: local,
      reload,
      clearCaches,
    })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(local.getItem(PWA_RELOAD_GUARD_KEY)).toContain("stale-module-recovery");

    // Second auto-reload from stale-chunk within 90s is blocked.
    const preloadEvt = new Event("vite:preloadError", { cancelable: true });
    expect(guardStaleChunk(preloadEvt, {
      now: () => now + 30_000,
      read: () => session.getItem("omb.stale-chunk-reload"),
      write: (v) => session.setItem("omb.stale-chunk-reload", v),
      remove: () => session.removeItem("omb.stale-chunk-reload"),
      reload,
    })).toBe(false);
    expect(preloadEvt.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Third auto-reload from storage auto-heal within 90s is also blocked.
    expect(attemptPwaStorageBootAutoHeal({ now: now + 89_999, storage: local, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After 90 seconds, auto-reload budget opens again.
    now += PWA_RELOAD_BUDGET_MS + 1;
    expect(attemptPwaStorageBootAutoHeal({ now, storage: local, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("blocks automatic reloads after a dirty boot and enters Crash-Loop Safe Mode after 2 consecutive dirty boots within 2 minutes", () => {
    const reload = vi.fn();
    const clearCaches = vi.fn(async () => {});

    // Boot 1 starts and dies before markPwaBootHealthy (simulated iOS WebKit Jetsam crash).
    const boot1 = beginPwaBootSentinel({ now: 1_000_000, bootId: "b1" });
    expect(boot1.previousDirty).toBe(false);
    expect(boot1.dirtyCount).toBe(0);
    expect(boot1.safeMode).toBe(false);

    // Boot 2 starts 15s later: detects 1 dirty boot -> blocks automatic reload, not yet Safe Mode.
    resetPwaReloadGuardForTests();
    const boot2 = beginPwaBootSentinel({ now: 1_015_000, bootId: "b2" });
    expect(boot2.previousDirty).toBe(true);
    expect(boot2.dirtyCount).toBe(1);
    expect(boot2.safeMode).toBe(false);
    expect(hasRecentDirtyPwaBoot({ now: 1_015_000 })).toBe(true);
    expect(claimPwaAutoReloadBudget({ source: "test", now: 1_015_000 })).toBe(false);

    // Boot 3 starts 15s later after Boot 2 also died uncleanly -> 2 consecutive dirty boots => Safe Mode!
    resetPwaReloadGuardForTests();
    const boot3 = beginPwaBootSentinel({ now: 1_030_000, bootId: "b3" });
    expect(boot3.previousDirty).toBe(true);
    expect(boot3.dirtyCount).toBe(2);
    expect(boot3.safeMode).toBe(true);
    expect(isPwaCrashLoopSafeMode()).toBe(true);

    const stored = readPwaBootSentinel();
    expect(stored).toMatchObject({
      bootId: "b3",
      dirtyCount: 2,
      safeMode: true,
      reason: "safe_mode_entered",
    });
    expect(local.getItem(PWA_BOOT_SENTINEL_KEY)).toContain("safe_mode_entered");

    // All auto-reload paths remain suppressed in Safe Mode.
    expect(attemptStaleModuleAutoReload(new TypeError("Importing a module script failed."), {
      now: 1_030_500,
      storage: local,
      reload,
      clearCaches,
    })).toBe(false);
    expect(attemptPwaStorageBootAutoHeal({ now: 1_030_500, storage: local, reload })).toBe(false);
    expect(guardStaleChunk(new Event("vite:preloadError", { cancelable: true }), {
      now: () => 1_030_500,
      read: () => null,
      write: () => {},
      remove: () => {},
      reload,
    })).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    // Marking boot healthy clears dirtyCount while retaining the safe_mode_entered marker for PR 2 diagnostics pickup.
    markPwaBootHealthy({ now: 1_031_000 });
    const healthy = readPwaBootSentinel();
    expect(healthy?.mountedAt).toBe(1_031_000);
    expect(healthy?.dirtyCount).toBe(0);
    expect(healthy?.reason).toBe("safe_mode_entered");

    // Next fresh boot after the 2-minute window exits Safe Mode cleanly.
    resetPwaReloadGuardForTests();
    clearPwaReloadGuard(local);
    const boot4 = beginPwaBootSentinel({ now: 1_031_000 + PWA_CRASH_LOOP_WINDOW_MS + 10_000, bootId: "b4" });
    expect(boot4.safeMode).toBe(false);
    expect(boot4.dirtyCount).toBe(0);
    expect(boot4.previousDirty).toBe(false);
  });

  it("ignores persisted lastPlace and cached snapshot in pwa-boot helpers while Crash-Loop Safe Mode is active", () => {
    const ownerKey = "https://relay.mxhan.com::env-1::ses-1";
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      environmentId: "env-1",
      sessionId: "ses-1",
      deviceId: "dev-1",
      serverName: "Mac",
      scopes: ["read", "write"],
      token: "tok",
      ownerKey,
      defaultBotId: "bot-2",
      pairedAt: 1,
    });
    writePwaLastPlaceSync(ownerKey, { kind: "mini-apps", appId: "poisoned-app" }, 1_000, local);
    const bots: Bot[] = [
      { id: "bot-1", name: "First", threadId: "t-1", title: "", description: "", color: "green", unread: false, notifications: true, messages: [], modelSelection: { instanceId: "c", model: "m" }, tasks: [{ threadId: "t-1", title: "Main", createdAt: 1 }] },
      { id: "bot-2", name: "Second", threadId: "t-2", title: "", description: "", color: "blue", unread: false, notifications: true, messages: [], modelSelection: { instanceId: "c", model: "m" }, tasks: [{ threadId: "t-2", title: "Main", createdAt: 2 }, { threadId: "t-2-alt", title: "Alt", createdAt: 3 }] },
    ];
    setBootPwaCache({
      ownerKey,
      snapshot: { ownerKey, savedAt: 1_000, bots, groups: [], sections: [], config: null },
      prefs: { ownerKey, openPinnedOnLaunch: false, lastBotId: "bot-2", lastThreadId: "t-2-alt", lastPlace: { kind: "mini-apps", appId: "poisoned-app" }, updatedAt: 1_000 },
      queryBotId: null,
      defaultBotId: "bot-2",
    });

    // Simulate 2 consecutive dirty boots -> Safe Mode active.
    beginPwaBootSentinel({ now: 2_000_000, bootId: "s1" });
    resetPwaReloadGuardForTests();
    beginPwaBootSentinel({ now: 2_005_000, bootId: "s2" });
    resetPwaReloadGuardForTests();
    const s3 = beginPwaBootSentinel({ now: 2_010_000, bootId: "s3" });
    expect(s3.safeMode).toBe(true);

    // Safe Mode skips cached hydration and lands on clean chat/home instead of poisoned mini-app lastPlace.
    const hydrated = initialStoreStateFromPwaCache(initialState);
    expect(hydrated.cachedHydrated).toBeFalsy();
    expect(hydrated.activeView).toBe("chat");
    expect(hydrated.requestedMiniAppId).toBeNull();
    expect(resolveLiveResumeId(bots, [])).toBe("bot-1");
    expect(resolveLiveResumeThreadId(bots, [], "bot-2")).toBeUndefined();
  });

  it("records storage guard failures without throwing when storage getters, writes, or removals fail", () => {
    const throwingStorage: Storage = {
      length: 0,
      clear: () => {},
      key: () => null,
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => { throw new Error("SecurityError"); },
    };

    expect(pwaReloadGuardStorageFailureCount()).toBe(0);
    beginPwaBootSentinel({ now: 3_000_000, storage: throwingStorage, bootId: "quota-1" });
    expect(claimPwaAutoReloadBudget({ source: "test", now: 3_000_500, storage: throwingStorage })).toBe(false);
    expect(claimPwaAutoReloadBudget({ source: "test", now: 3_000_500, storage: throwingStorage, allowUnwritableStorage: true })).toBe(true);
    clearPwaReloadGuard(throwingStorage);
    expect(pwaReloadGuardStorageFailureCount()).toBeGreaterThanOrEqual(4);

    // Privacy-mode throwing global storage getters fall back cleanly without throwing.
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => { throw new Error("SecurityError"); },
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get: () => { throw new Error("SecurityError"); },
    });
    const before = pwaReloadGuardStorageFailureCount();
    expect(readPwaBootSentinel()).toBeNull();
    expect(claimPwaAutoReloadBudget({ source: "privacy", now: 3_001_000 })).toBe(false);
    expect(pwaReloadGuardStorageFailureCount()).toBeGreaterThan(before);
  });
});
