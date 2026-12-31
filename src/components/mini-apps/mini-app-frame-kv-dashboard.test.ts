import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDashboardReadResult, MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  writeKv: vi.fn(async () => undefined),
  deleteKv: vi.fn(async () => undefined),
  writeDashboard: vi.fn(async () => undefined),
  deleteDashboard: vi.fn(async () => undefined),
}));

vi.mock("@/state/store", () => ({
  api: mocks.api,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) {
      super(message);
    }
  },
}));

vi.mock("./mini-app-pwa-idb", () => ({
  writeCachedMiniAppKv: mocks.writeKv,
  deleteCachedMiniAppKv: mocks.deleteKv,
  writeCachedMiniAppDashboard: mocks.writeDashboard,
  deleteCachedMiniAppDashboard: mocks.deleteDashboard,
}));

import { ApiError } from "@/state/store";
import { clearMiniAppClientCache, miniAppClientCache } from "./mini-app-client-cache";
import { createMiniAppFrameKvDashboardBridge } from "./mini-app-frame-kv-dashboard";

const makeDoc = (id = "app-usage", revision = 3): MiniAppDocument => ({
  app: {
    id,
    slug: id,
    title: "Activities",
    description: "",
    status: "active",
    revision,
    templateVersion: 1,
    dashboardIdentity: "usage",
    dashboard: {
      kind: "usage",
      renderer: "html",
      htmlRole: "primary",
      editableFields: ["title", "description"],
      resources: ["usage"],
    },
    publisherBotIds: [],
    createdAt: 1,
    updatedAt: 2,
  },
  html: "<html></html>",
  bindings: [],
  versions: [],
});

const makeState = (appId = "app-usage", revision = 3): MiniAppState => ({
  appId,
  revision,
  templateVersion: 1,
  status: "active",
  data: [],
});

describe("createMiniAppFrameKvDashboardBridge", () => {
  beforeEach(() => {
    clearMiniAppClientCache();
    mocks.api.mockReset();
    mocks.writeKv.mockReset().mockResolvedValue(undefined);
    mocks.deleteKv.mockReset().mockResolvedValue(undefined);
    mocks.writeDashboard.mockReset().mockResolvedValue(undefined);
    mocks.deleteDashboard.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearMiniAppClientCache();
  });

  function setup(scopeKey = "omb-mini-app:env-1") {
    const doc = makeDoc();
    const state = makeState();
    const replyKv = vi.fn();
    const replyDashboard = vi.fn();
    const replyRpcSuccess = vi.fn();
    const replyRpcError = vi.fn();
    const onRevoked = vi.fn();
    const onChanged = vi.fn();
    const bridge = createMiniAppFrameKvDashboardBridge({
      getDocument: () => doc,
      getState: () => state,
      isActive: () => true,
      isUsageFrame: () => true,
      resolveStorageKey: () => scopeKey,
      acceptsDashboardRequest: () => true,
      consumeReadBudget: () => true,
      maxResultBytes: 1_000_000,
      trackDashboardController: () => () => {},
      replyKv,
      replyDashboard,
      replyRpcSuccess,
      replyRpcError,
      onRevoked,
      onChanged,
    });
    return { bridge, replyKv, replyDashboard, replyRpcSuccess, replyRpcError, onRevoked, onChanged, scopeKey };
  }

  it("serves kv-get from cache in 0ms, writes through on kv-set and kv-delete, and clears cache on 401", async () => {
    const { bridge, replyKv, onRevoked, scopeKey } = setup();
    const cache = miniAppClientCache(scopeKey);
    cache.setKvNamespace("app-usage", 3, "prefs", { theme: "dark", range: "7d" });

    expect(bridge.handleKvMessage({ mausMiniApp: 1, type: "kv-get", id: "k1", namespace: "prefs" }, "null", true)).toBe(true);
    expect(replyKv).toHaveBeenLastCalledWith("k1", { theme: "dark", range: "7d" });
    expect(mocks.api).not.toHaveBeenCalled();

    // Sub-key read also hits memory cache with zero network traffic.
    bridge.handleKvMessage({ mausMiniApp: 1, type: "kv-get", id: "k2", namespace: "prefs", keys: ["range"] }, "null", true);
    expect(replyKv).toHaveBeenLastCalledWith("k2", { range: "7d" });
    expect(mocks.api).not.toHaveBeenCalled();

    // kv-set writes through to memory cache and IDB.
    mocks.api.mockResolvedValueOnce({ entries: { theme: "light", range: "7d" } });
    bridge.handleKvMessage({ mausMiniApp: 1, type: "kv-set", id: "k3", namespace: "prefs", entries: { theme: "light" } }, "null", true);
    await vi.waitFor(() => expect(replyKv).toHaveBeenCalledWith("k3", undefined));
    expect(cache.getKv("app-usage", 3, "prefs")).toEqual({ theme: "light", range: "7d" });
    expect(mocks.writeKv).toHaveBeenCalledWith(scopeKey, {
      appId: "app-usage",
      revision: 3,
      namespace: "prefs",
      entries: { theme: "light", range: "7d" },
    });

    // kv-delete updates memory cache and IDB.
    mocks.api.mockResolvedValueOnce({ entries: { theme: "light" } });
    bridge.handleKvMessage({ mausMiniApp: 1, type: "kv-delete", id: "k4", namespace: "prefs", keys: ["range"] }, "null", true);
    await vi.waitFor(() => expect(replyKv).toHaveBeenCalledWith("k4", undefined));
    expect(cache.getKv("app-usage", 3, "prefs")).toEqual({ theme: "light" });

    // 401 on kv-set clears memory cache and invokes onRevoked.
    mocks.api.mockRejectedValueOnce(new ApiError("Unauthorized", 401));
    bridge.handleKvMessage({ mausMiniApp: 1, type: "kv-set", id: "k5", namespace: "prefs", entries: { x: 1 } }, "null", true);
    await vi.waitFor(() => expect(onRevoked).toHaveBeenCalledTimes(1));
    expect(cache.kvCount).toBe(0);
  });

  it("serves both legacy dashboard-read and JSON-RPC maus/dashboard.read from cache on initial mount, refreshes live on subsequent reads, and revokes on 403", async () => {
    const legacyMount = setup();
    const rpcMount = setup();
    const cache = miniAppClientCache(legacyMount.scopeKey);
    const snapshot = {
      appId: "app-usage",
      revision: 3,
      resource: "usage",
      snapshot: { status: "ready" },
    } as unknown as MiniAppDashboardReadResult;
    cache.setDashboard("app-usage", 3, "usage", snapshot);

    legacyMount.bridge.handleDashboardRead("legacy", "d1", { resource: "usage" });
    rpcMount.bridge.handleDashboardRead("rpc", "r1", { resource: "usage" });
    expect(legacyMount.replyDashboard).toHaveBeenCalledWith("d1", snapshot);
    expect(rpcMount.replyRpcSuccess).toHaveBeenCalledWith("r1", snapshot);
    expect(mocks.api).not.toHaveBeenCalled();

    // Subsequent in-app read on the same mounted frame fetches fresh live data and updates IDB.
    mocks.api.mockResolvedValueOnce(snapshot);
    rpcMount.bridge.handleDashboardRead("rpc", "r2", { resource: "usage" });
    await vi.waitFor(() => expect(rpcMount.replyRpcSuccess).toHaveBeenCalledWith("r2", snapshot));
    expect(mocks.api).toHaveBeenCalledTimes(1);
    expect(mocks.writeDashboard).toHaveBeenCalledWith(rpcMount.scopeKey, {
      appId: "app-usage",
      revision: 3,
      resource: "usage",
      result: snapshot,
    });

    // Explicit invalidation clears memory and IDB caches.
    rpcMount.bridge.invalidateDashboard();
    expect(cache.getDashboard("app-usage", 3, "usage")).toBeNull();
    expect(mocks.deleteDashboard).toHaveBeenCalledWith(rpcMount.scopeKey, "app-usage");

    // 403 revokes cache and notifies host.
    mocks.api.mockRejectedValueOnce(new ApiError("Forbidden", 403));
    legacyMount.bridge.handleDashboardRead("legacy", "d2", { resource: "usage" });
    await vi.waitFor(() => expect(legacyMount.onRevoked).toHaveBeenCalledTimes(1));
    expect(cache.dashboardCount).toBe(0);
  });
});
