import { afterEach, describe, expect, it, vi } from "vitest";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import * as lazyScreens from "./lazy-screens";
import { preloadScreens, shouldPreloadBackgroundScreens, shouldPreloadRemotePwaMiniApps } from "./lazy-screens";

describe("shouldPreloadBackgroundScreens & preloadScreens mobile/PWA guard", () => {
  afterEach(() => {
    setActivePwaAuth(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("skips background screen preloads on localhost, Remote PWA, Save-Data, slow cellular, and coarse pointers", () => {
    expect(shouldPreloadBackgroundScreens({ hostname: "127.0.0.1", remotePwa: false })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "localhost", remotePwa: false })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "mausbot.mxhan.com", remotePwa: true })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "cloud.openmausbot.com", remotePwa: false, saveData: true })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "cloud.openmausbot.com", remotePwa: false, effectiveType: "3g" })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "cloud.openmausbot.com", remotePwa: false, effectiveType: "2g" })).toBe(false);
    expect(shouldPreloadBackgroundScreens({ hostname: "cloud.openmausbot.com", remotePwa: false, coarsePointer: true })).toBe(false);
  });

  it("allows background screen preloads on desktop Cloud over 4g/Wi-Fi", () => {
    expect(
      shouldPreloadBackgroundScreens({
        hostname: "cloud.openmausbot.com",
        remotePwa: false,
        saveData: false,
        effectiveType: "4g",
        coarsePointer: false,
      }),
    ).toBe(true);
  });

  it("schedules zero timers when gated off", () => {
    vi.useFakeTimers();
    const stop = preloadScreens("127.0.0.1");
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("preloads only PwaMiniAppsView on Remote PWA idle without preloading desktop screens", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    setActivePwaAuth({
      ownerKey: "owner-1",
      relayUrl: "https://relay.mxhan.com",
      token: "tok-1",
      deviceId: "dev-1",
      environmentId: "env-1",
      sessionId: "sess-1",
      serverName: "Mac Mini",
      scopes: ["mini-apps:read"],
      pairedAt: 1,
    });

    expect(shouldPreloadRemotePwaMiniApps({ hostname: "mausbot.mxhan.com", remotePwa: true })).toBe(true);
    expect(shouldPreloadRemotePwaMiniApps({ hostname: "mausbot.mxhan.com", remotePwa: true, saveData: true })).toBe(false);
    expect(shouldPreloadRemotePwaMiniApps({ hostname: "mausbot.mxhan.com", remotePwa: true, effectiveType: "2g" })).toBe(false);
    expect(shouldPreloadRemotePwaMiniApps({ hostname: "mausbot.mxhan.com", remotePwa: false })).toBe(false);

    const pwaPreload = vi.spyOn(lazyScreens.PwaMiniAppsView, "preload").mockResolvedValue(() => null);
    const settingsPreload = vi.spyOn(lazyScreens.SettingsModal, "preload").mockResolvedValue(() => null);
    const pluginsPreload = vi.spyOn(lazyScreens.PluginsPanel, "preload").mockResolvedValue(() => null);

    const stop = preloadScreens("mausbot.mxhan.com");
    await vi.advanceTimersByTimeAsync(1_499);
    expect(pwaPreload).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pwaPreload).toHaveBeenCalledTimes(1);
    expect(settingsPreload).not.toHaveBeenCalled();
    expect(pluginsPreload).not.toHaveBeenCalled();
    stop();
  });
});
