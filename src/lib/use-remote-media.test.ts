// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class MockRemoteMediaError extends Error {
    readonly status?: number;
    readonly code?: string;
    readonly retryable: boolean;

    constructor(message: string, opts: { status?: number; code?: string; retryable?: boolean } = {}) {
      super(message);
      this.name = "RemoteMediaError";
      this.status = opts.status;
      this.code = opts.code;
      this.retryable = Boolean(opts.retryable);
    }
  }

  return {
    RemoteMediaError: MockRemoteMediaError,
    clearCachedMediaBlob: vi.fn(),
    getPwaAuth: vi.fn(),
    isRelayMediaPath: vi.fn(),
    isRemotePwaMode: vi.fn(),
    resolveRemoteMediaUrl: vi.fn(),
    retainMediaBlobUrl: vi.fn(),
    subscribePwaMediaReconnect: vi.fn(),
  };
});

vi.mock("./pwa-config", () => ({
  getPwaAuth: mocks.getPwaAuth,
  isRelayMediaPath: mocks.isRelayMediaPath,
  isRemotePwaMode: mocks.isRemotePwaMode,
}));
vi.mock("./pwa-media", () => ({
  RemoteMediaError: mocks.RemoteMediaError,
  clearCachedMediaBlob: mocks.clearCachedMediaBlob,
  resolveRemoteMediaUrl: mocks.resolveRemoteMediaUrl,
  retainMediaBlobUrl: mocks.retainMediaBlobUrl,
  subscribePwaMediaReconnect: mocks.subscribePwaMediaReconnect,
}));

import { RemoteMediaError } from "./pwa-media";
import { useRemoteMediaUrl, type RemoteMediaState, type UseRemoteMediaOptions } from "./use-remote-media";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const restorers: Array<() => void> = [];
function overrideProp(target: object, key: PropertyKey, desc: PropertyDescriptor): void {
  const prev = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, desc);
  restorers.push(() => {
    if (prev) Object.defineProperty(target, key, prev);
    else delete (target as Record<PropertyKey, unknown>)[key];
  });
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;
let latest: RemoteMediaState | null = null;
let reconnectListeners = new Set<() => void>();

function Probe({
  src,
  attempt,
  options,
}: {
  src: string | null | undefined;
  attempt?: number;
  options?: UseRemoteMediaOptions;
}) {
  latest = useRemoteMediaUrl(src, attempt, options);
  return null;
}

async function renderHook(
  src: string | null | undefined,
  attempt?: number,
  options?: UseRemoteMediaOptions,
): Promise<RemoteMediaState> {
  if (!host || !root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => {
    root!.render(createElement(Probe, { src, attempt, options }));
  });
  return latest!;
}

async function unmountHook(): Promise<void> {
  if (!root) return;
  const current = root;
  root = null;
  await act(async () => {
    current.unmount();
  });
  host?.remove();
  host = null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  latest = null;
  reconnectListeners = new Set();

  mocks.clearCachedMediaBlob.mockReset();
  mocks.getPwaAuth.mockReset().mockReturnValue({ token: "tok" });
  mocks.isRemotePwaMode.mockReset().mockReturnValue(true);
  mocks.isRelayMediaPath.mockReset().mockImplementation(
    (src: string) => src.startsWith("/api/") && !src.startsWith("//"),
  );
  mocks.resolveRemoteMediaUrl.mockReset();
  mocks.retainMediaBlobUrl.mockReset().mockImplementation(() => vi.fn());
  mocks.subscribePwaMediaReconnect.mockReset().mockImplementation((cb: () => void) => {
    reconnectListeners.add(cb);
    return () => {
      reconnectListeners.delete(cb);
    };
  });

  overrideProp(document, "visibilityState", { configurable: true, get: () => "visible" });
  overrideProp(navigator, "onLine", { configurable: true, get: () => true });
});

afterEach(async () => {
  await unmountHook();
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("useRemoteMediaUrl", () => {
  describe("short-circuit and passive paths", () => {
    it.each([null, undefined, ""])(
      "returns idle state and does not resolve when src is %j",
      async (src) => {
        const state = await renderHook(src);

        expect(state).toMatchObject({
          url: null,
          loading: false,
          failed: false,
          errorCode: null,
          errorStatus: null,
        });
        expect(mocks.resolveRemoteMediaUrl).not.toHaveBeenCalled();
        expect(state.recoverBrokenBlob()).toBe(false);
        expect(mocks.clearCachedMediaBlob).not.toHaveBeenCalled();
      },
    );

    it("returns src immediately when not in remote PWA mode", async () => {
      mocks.isRemotePwaMode.mockReturnValue(false);
      const src = "/api/threads/t1/messages/m1/image";

      const state = await renderHook(src);

      expect(state).toMatchObject({
        url: src,
        loading: false,
        failed: false,
        errorCode: null,
        errorStatus: null,
      });
      expect(mocks.resolveRemoteMediaUrl).not.toHaveBeenCalled();
      expect(state.recoverBrokenBlob()).toBe(false);
    });

    it("returns src immediately when path is not a relay media path", async () => {
      mocks.isRelayMediaPath.mockReturnValue(false);
      const src = "https://cdn.example.com/photo.png";

      const state = await renderHook(src);

      expect(state).toMatchObject({
        url: src,
        loading: false,
        failed: false,
        errorCode: null,
        errorStatus: null,
      });
      expect(mocks.resolveRemoteMediaUrl).not.toHaveBeenCalled();
      expect(state.recoverBrokenBlob()).toBe(false);
    });

    it("stays loading without resolving when enabled is false in remote relay mode", async () => {
      const src = "/api/threads/t1/messages/m1/image";

      const state = await renderHook(src, 0, { enabled: false });

      expect(state).toMatchObject({
        url: null,
        loading: true,
        failed: false,
        errorCode: null,
        errorStatus: null,
      });
      expect(mocks.resolveRemoteMediaUrl).not.toHaveBeenCalled();
      expect(state.recoverBrokenBlob()).toBe(false);
      expect(mocks.clearCachedMediaBlob).not.toHaveBeenCalled();

      const pending = deferred<string>();
      mocks.resolveRemoteMediaUrl.mockReturnValueOnce(pending.promise);
      await renderHook(src, 0, { enabled: true });
      expect(mocks.resolveRemoteMediaUrl).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve("blob:https://relay.example/enabled");
      });
      expect(latest).toMatchObject({
        url: "blob:https://relay.example/enabled",
        loading: false,
        failed: false,
      });
    });
  });

  describe("async resolution, retain/release cleanup, and race protection", () => {
    it("resolves blob url, retains it, forwards options, and aborts + releases on unmount", async () => {
      const src = "/api/threads/t1/messages/m1/video";
      const pending = deferred<string>();
      const releaseBlob = vi.fn();
      let capturedSignal: AbortSignal | undefined;

      mocks.resolveRemoteMediaUrl.mockImplementationOnce(
        (_url: string, opts: { signal?: AbortSignal }) => {
          capturedSignal = opts.signal;
          return pending.promise;
        },
      );
      mocks.retainMediaBlobUrl.mockReturnValueOnce(releaseBlob);

      const initial = await renderHook(src, 0, { kind: "video", priority: "high" });
      expect(initial).toMatchObject({
        url: null,
        loading: true,
        failed: false,
        errorCode: null,
        errorStatus: null,
      });
      expect(mocks.resolveRemoteMediaUrl).toHaveBeenCalledWith(src, {
        signal: expect.any(AbortSignal),
        kind: "video",
        priority: "high",
      });
      expect(capturedSignal?.aborted).toBe(false);
      expect(mocks.retainMediaBlobUrl).not.toHaveBeenCalled();

      await act(async () => {
        pending.resolve("blob:https://relay.example/video-1");
      });

      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledTimes(1);
      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledWith("blob:https://relay.example/video-1");
      expect(latest).toMatchObject({
        url: "blob:https://relay.example/video-1",
        loading: false,
        failed: false,
        errorCode: null,
        errorStatus: null,
      });
      expect(releaseBlob).not.toHaveBeenCalled();

      await unmountHook();
      expect(capturedSignal?.aborted).toBe(true);
      expect(releaseBlob).toHaveBeenCalledTimes(1);
    });

    it("aborts and releases previous blob when src changes", async () => {
      const src1 = "/api/threads/t1/messages/m1/image";
      const src2 = "/api/threads/t1/messages/m2/image";
      const d1 = deferred<string>();
      const d2 = deferred<string>();
      const release1 = vi.fn();
      const release2 = vi.fn();
      const signals: AbortSignal[] = [];

      mocks.resolveRemoteMediaUrl
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d1.promise;
        })
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d2.promise;
        });
      mocks.retainMediaBlobUrl.mockReturnValueOnce(release1).mockReturnValueOnce(release2);

      await renderHook(src1);
      await act(async () => {
        d1.resolve("blob:1");
      });
      expect(latest?.url).toBe("blob:1");

      await renderHook(src2);
      expect(signals[0]?.aborted).toBe(true);
      expect(release1).toHaveBeenCalledTimes(1);
      expect(latest).toMatchObject({ url: null, loading: true, failed: false });

      await act(async () => {
        d2.resolve("blob:2");
      });
      expect(latest).toMatchObject({ url: "blob:2", loading: false, failed: false });
      expect(release2).not.toHaveBeenCalled();
    });

    it("ignores stale resolution after src change or unmount without calling retainMediaBlobUrl", async () => {
      const src1 = "/api/threads/t1/messages/m1/image";
      const src2 = "/api/threads/t1/messages/m2/image";
      const d1 = deferred<string>();
      const d2 = deferred<string>();
      const d3 = deferred<string>();
      const signals: AbortSignal[] = [];

      mocks.resolveRemoteMediaUrl
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d1.promise;
        })
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d2.promise;
        })
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d3.promise;
        });

      await renderHook(src1);
      await renderHook(src2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);

      await act(async () => {
        d2.resolve("blob:fresh");
      });
      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledTimes(1);
      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledWith("blob:fresh");

      await act(async () => {
        d1.resolve("blob:stale");
      });
      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledTimes(1);
      expect(latest).toMatchObject({ url: "blob:fresh", loading: false, failed: false });

      await renderHook("/api/threads/t1/messages/m3/image");
      expect(signals[2]?.aborted).toBe(false);
      await unmountHook();
      expect(signals[2]?.aborted).toBe(true);

      await act(async () => {
        d3.resolve("blob:after-unmount");
      });
      expect(mocks.retainMediaBlobUrl).toHaveBeenCalledTimes(1);
    });

    it("clears cached media blob for external attempt > 0 only when getPwaAuth() is truthy", async () => {
      const src = "/api/threads/t1/messages/m1/image";
      const d0 = deferred<string>();
      const d1 = deferred<string>();
      const d2 = deferred<string>();

      mocks.resolveRemoteMediaUrl
        .mockReturnValueOnce(d0.promise)
        .mockReturnValueOnce(d1.promise)
        .mockReturnValueOnce(d2.promise);

      // attempt = 0 with auth present does not clear cache.
      await renderHook(src, 0);
      expect(mocks.clearCachedMediaBlob).not.toHaveBeenCalled();

      // attempt = 1 with null auth does not clear cache.
      mocks.getPwaAuth.mockReturnValue(null);
      await renderHook(src, 1);
      expect(mocks.clearCachedMediaBlob).not.toHaveBeenCalled();

      // attempt = 2 with truthy auth clears cache before resolving.
      mocks.getPwaAuth.mockReturnValue({ token: "tok" });
      await renderHook(src, 2);
      expect(mocks.clearCachedMediaBlob).toHaveBeenCalledTimes(1);
      expect(mocks.clearCachedMediaBlob).toHaveBeenCalledWith(src);
      expect(mocks.clearCachedMediaBlob.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.resolveRemoteMediaUrl.mock.invocationCallOrder[2],
      );
    });
  });

  describe("error handling and auto-recovery", () => {
    it("sets status/code for RemoteMediaError, null for non-RemoteMediaError, and ignores aborted rejections", async () => {
      const src1 = "/api/threads/t1/messages/m1/image";
      const src2 = "/api/threads/t1/messages/m2/image";
      const src3 = "/api/threads/t1/messages/m3/image";
      const d1 = deferred<string>();
      const d2 = deferred<string>();
      const d3 = deferred<string>();
      const signals: AbortSignal[] = [];

      mocks.resolveRemoteMediaUrl
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d1.promise;
        })
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d2.promise;
        })
        .mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
          signals.push(opts.signal);
          return d3.promise;
        });

      await renderHook(src1);
      await act(async () => {
        d1.reject(new RemoteMediaError("Relay unavailable", { status: 503, code: "relay_unavailable", retryable: true }));
      });
      expect(latest).toMatchObject({
        url: null,
        loading: false,
        failed: true,
        errorStatus: 503,
        errorCode: "relay_unavailable",
      });

      await renderHook(src2);
      await act(async () => {
        d2.reject(new Error("generic failure"));
      });
      expect(latest).toMatchObject({
        url: null,
        loading: false,
        failed: true,
        errorStatus: null,
        errorCode: null,
      });

      // Aborted rejection after src change or unmount must be ignored.
      const src4 = "/api/threads/t1/messages/m4/image";
      const d4 = deferred<string>();
      mocks.resolveRemoteMediaUrl.mockImplementationOnce((_u: string, opts: { signal: AbortSignal }) => {
        signals.push(opts.signal);
        return d4.promise;
      });

      await renderHook(src3);
      await renderHook(src4);
      expect(signals[2]?.aborted).toBe(true);
      await act(async () => {
        d3.reject(new RemoteMediaError("Aborted on src change", { status: 500, code: "aborted" }));
      });
      expect(latest).toMatchObject({
        url: null,
        loading: true,
        failed: false,
        errorStatus: null,
        errorCode: null,
      });

      await unmountHook();
      expect(signals[3]?.aborted).toBe(true);
      await act(async () => {
        d4.reject(new RemoteMediaError("Aborted on unmount", { status: 500, code: "aborted" }));
      });
      expect(latest).toMatchObject({
        url: null,
        loading: true,
        failed: false,
        errorStatus: null,
        errorCode: null,
      });
    });

    it("auto-recovers on window online, visible visibilitychange, and subscribePwaMediaReconnect", async () => {
      const src = "/api/threads/t1/messages/m1/image";
      let visibility: DocumentVisibilityState = "visible";
      let onLine = true;
      overrideProp(document, "visibilityState", { configurable: true, get: () => visibility });
      overrideProp(navigator, "onLine", { configurable: true, get: () => onLine });

      const calls: Array<{ url: string; signal: AbortSignal; deferred: Deferred<string> }> = [];
      mocks.resolveRemoteMediaUrl.mockImplementation((url: string, opts: { signal: AbortSignal }) => {
        const d = deferred<string>();
        calls.push({ url, signal: opts.signal, deferred: d });
        return d.promise;
      });
      const latestCall = () => calls[calls.length - 1]!;

      // 1) Recover via window "online"
      await renderHook(src, 0);
      await act(async () => {
        latestCall().deferred.reject(
          new RemoteMediaError("Unavailable", { status: 503, code: "relay_unavailable" }),
        );
      });
      expect(reconnectListeners.size).toBe(1);

      // Hidden document skips online, visibilitychange, and reconnect triggers.
      const countBeforeHidden = calls.length;
      visibility = "hidden";
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
        for (const listener of reconnectListeners) listener();
      });
      expect(calls).toHaveLength(countBeforeHidden);

      // Offline navigator skips visible visibilitychange and reconnect triggers.
      visibility = "visible";
      onLine = false;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        for (const listener of reconnectListeners) listener();
      });
      expect(calls).toHaveLength(countBeforeHidden);

      // Online + visible triggers recovery via "online" and caps at 2 attempts per (src, attempt).
      onLine = true;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(calls).toHaveLength(countBeforeHidden + 1);
      expect(mocks.clearCachedMediaBlob).toHaveBeenCalledWith(src);
      expect(latest).toMatchObject({ loading: true, failed: false, url: null });

      await act(async () => {
        latestCall().deferred.reject(
          new RemoteMediaError("Still unavailable", { status: 503, code: "relay_unavailable" }),
        );
      });
      expect(calls).toHaveLength(countBeforeHidden + 1);

      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      expect(calls).toHaveLength(countBeforeHidden + 2);

      await act(async () => {
        latestCall().deferred.reject(
          new RemoteMediaError("Still unavailable", { status: 503, code: "relay_unavailable" }),
        );
      });

      // Attempt 3 is blocked by MAX_AUTO_RECOVERY_ATTEMPTS = 2.
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
        for (const listener of reconnectListeners) listener();
      });
      expect(calls).toHaveLength(countBeforeHidden + 2);

      // 2) Changing attempt resets the cap; recover via document "visibilitychange" -> "visible".
      await renderHook(src, 1);
      expect(latestCall().signal.aborted).toBe(false);
      await act(async () => {
        latestCall().deferred.reject(
          new RemoteMediaError("Unavailable", { status: 503, code: "relay_unavailable" }),
        );
      });

      const countBeforeHiddenChange = calls.length;
      visibility = "hidden";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(calls).toHaveLength(countBeforeHiddenChange);

      visibility = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(calls).toHaveLength(countBeforeHiddenChange + 1);
      await act(async () => {
        latestCall().deferred.resolve("blob:recovered-visible");
      });
      expect(latest).toMatchObject({ url: "blob:recovered-visible", loading: false, failed: false });
      expect(reconnectListeners.size).toBe(0);

      // 3) Changing src resets the cap; recover via subscribePwaMediaReconnect callback.
      const src2 = "/api/threads/t1/messages/m2/image";
      await renderHook(src2, 1);
      expect(latestCall().signal.aborted).toBe(false);
      await act(async () => {
        latestCall().deferred.reject(
          new RemoteMediaError("Unavailable", { status: 503, code: "relay_unavailable" }),
        );
      });
      expect(reconnectListeners.size).toBe(1);

      const countBeforeReconnect = calls.length;
      await act(async () => {
        for (const listener of reconnectListeners) listener();
      });
      expect(calls).toHaveLength(countBeforeReconnect + 1);
      await act(async () => {
        latestCall().deferred.resolve("blob:recovered-reconnect");
      });
      expect(latest).toMatchObject({ url: "blob:recovered-reconnect", loading: false, failed: false });
      expect(reconnectListeners.size).toBe(0);
    });

    it("unsubscribes window, document, and reconnect listeners on unmount", async () => {
      const addWinSpy = vi.spyOn(window, "addEventListener");
      const removeWinSpy = vi.spyOn(window, "removeEventListener");
      const addDocSpy = vi.spyOn(document, "addEventListener");
      const removeDocSpy = vi.spyOn(document, "removeEventListener");
      const unsubReconnect = vi.fn();
      mocks.subscribePwaMediaReconnect.mockImplementationOnce((cb: () => void) => {
        reconnectListeners.add(cb);
        return () => {
          reconnectListeners.delete(cb);
          unsubReconnect();
        };
      });

      const d1 = deferred<string>();
      mocks.resolveRemoteMediaUrl.mockReturnValueOnce(d1.promise);

      await renderHook("/api/threads/t1/messages/m1/image");
      await act(async () => {
        d1.reject(new RemoteMediaError("Gateway timeout", { status: 504, code: "timeout" }));
      });

      const onlineAdd = addWinSpy.mock.calls.find(([type]) => type === "online");
      const visAdd = addDocSpy.mock.calls.find(([type]) => type === "visibilitychange");
      expect(onlineAdd).toBeDefined();
      expect(visAdd).toBeDefined();
      expect(reconnectListeners.size).toBe(1);

      await unmountHook();

      expect(removeWinSpy).toHaveBeenCalledWith("online", onlineAdd![1]);
      expect(removeDocSpy).toHaveBeenCalledWith("visibilitychange", visAdd![1]);
      expect(unsubReconnect).toHaveBeenCalledTimes(1);
      expect(reconnectListeners.size).toBe(0);
    });

    it.each([
      ["401 unauthorized", 401, "unauthorized", {}],
      ["403 forbidden", 403, "forbidden", {}],
      ["404 without code", 404, undefined, {}],
      ["404 with non-expired code", 404, "not_found", {}],
      ["503 with autoRecover false", 503, "relay_unavailable", { autoRecover: false }],
    ] as const)(
      "does not register auto-recovery for %s",
      async (_label, status, code, options) => {
        const d1 = deferred<string>();
        mocks.resolveRemoteMediaUrl.mockReturnValueOnce(d1.promise);

        await renderHook("/api/threads/t1/messages/m1/image", 0, options);
        await act(async () => {
          d1.reject(new RemoteMediaError("Denied or disabled", { status, code }));
        });

        expect(latest).toMatchObject({
          failed: true,
          errorStatus: status,
          errorCode: code ?? null,
        });
        expect(mocks.subscribePwaMediaReconnect).not.toHaveBeenCalled();

        await act(async () => {
          window.dispatchEvent(new Event("online"));
          document.dispatchEvent(new Event("visibilitychange"));
        });
        expect(mocks.resolveRemoteMediaUrl).toHaveBeenCalledTimes(1);
      },
    );

    it("registers and runs auto-recovery for 404 with code media_link_expired", async () => {
      const d1 = deferred<string>();
      const d2 = deferred<string>();
      mocks.resolveRemoteMediaUrl.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise);

      await renderHook("/api/threads/t1/messages/m1/image");
      await act(async () => {
        d1.reject(new RemoteMediaError("Expired link", { status: 404, code: "media_link_expired" }));
      });

      expect(latest).toMatchObject({
        failed: true,
        errorStatus: 404,
        errorCode: "media_link_expired",
      });
      expect(mocks.subscribePwaMediaReconnect).toHaveBeenCalledTimes(1);
      expect(reconnectListeners.size).toBe(1);

      await act(async () => {
        for (const listener of reconnectListeners) listener();
      });
      expect(mocks.resolveRemoteMediaUrl).toHaveBeenCalledTimes(2);

      await act(async () => {
        d2.resolve("blob:refreshed-expired-link");
      });
      expect(latest).toMatchObject({
        url: "blob:refreshed-expired-link",
        loading: false,
        failed: false,
      });
    });
  });

  describe("recoverBrokenBlob", () => {
    it("clears cache, increments internal attempt once per (src, attempt), and resets on attempt or src change", async () => {
      const src1 = "/api/threads/t1/messages/m1/image";
      const src2 = "/api/threads/t1/messages/m2/image";
      const calls: Array<{ url: string; signal: AbortSignal; deferred: Deferred<string> }> = [];
      const releaseInitial = vi.fn();

      mocks.retainMediaBlobUrl
        .mockReturnValueOnce(releaseInitial)
        .mockReturnValue(vi.fn());
      mocks.resolveRemoteMediaUrl.mockImplementation((url: string, opts: { signal: AbortSignal }) => {
        const d = deferred<string>();
        calls.push({ url, signal: opts.signal, deferred: d });
        return d.promise;
      });
      const latestCall = () => calls[calls.length - 1]!;

      await renderHook(src1, 0);
      await act(async () => {
        latestCall().deferred.resolve("blob:initial");
      });
      expect(latest?.url).toBe("blob:initial");

      // First recoverBrokenBlob() for (src1, 0) succeeds.
      let accepted = false;
      await act(async () => {
        accepted = latest!.recoverBrokenBlob();
      });
      expect(accepted).toBe(true);
      expect(releaseInitial).toHaveBeenCalledTimes(1);
      expect(mocks.clearCachedMediaBlob).toHaveBeenCalledWith(src1);
      expect(calls).toHaveLength(2);
      expect(latest).toMatchObject({ url: null, loading: true, failed: false });

      await act(async () => {
        latestCall().deferred.resolve("blob:recovered-1");
      });
      expect(latest).toMatchObject({ url: "blob:recovered-1", loading: false, failed: false });

      // Second recoverBrokenBlob() for same (src1, 0) is rejected.
      const callsBeforeDuplicate = calls.length;
      const clearCallsBeforeDuplicate = mocks.clearCachedMediaBlob.mock.calls.length;
      await act(async () => {
        accepted = latest!.recoverBrokenBlob();
      });
      expect(accepted).toBe(false);
      expect(calls).toHaveLength(callsBeforeDuplicate);
      expect(mocks.clearCachedMediaBlob).toHaveBeenCalledTimes(clearCallsBeforeDuplicate);

      // Changing external attempt resets the single-use cap.
      await renderHook(src1, 1);
      expect(latestCall().signal.aborted).toBe(false);
      await act(async () => {
        latestCall().deferred.resolve("blob:attempt-1");
      });
      expect(latest?.url).toBe("blob:attempt-1");

      await act(async () => {
        accepted = latest!.recoverBrokenBlob();
      });
      expect(accepted).toBe(true);
      await act(async () => {
        latestCall().deferred.resolve("blob:recovered-2");
      });
      expect(latest?.url).toBe("blob:recovered-2");

      await act(async () => {
        accepted = latest!.recoverBrokenBlob();
      });
      expect(accepted).toBe(false);

      // Changing src resets the single-use cap.
      await renderHook(src2, 1);
      expect(latestCall().signal.aborted).toBe(false);
      await act(async () => {
        latestCall().deferred.resolve("blob:src2");
      });
      expect(latest?.url).toBe("blob:src2");

      await act(async () => {
        accepted = latest!.recoverBrokenBlob();
      });
      expect(accepted).toBe(true);
      await act(async () => {
        latestCall().deferred.resolve("blob:recovered-3");
      });
      expect(latest?.url).toBe("blob:recovered-3");
    });
  });
});
