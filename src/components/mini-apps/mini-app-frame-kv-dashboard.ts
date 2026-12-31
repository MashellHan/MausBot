import { api, ApiError } from "@/state/store";
import { utf8Bytes } from "../../../shared/app";
import type {
  MiniAppDashboardReadResult,
  MiniAppDashboardRequest,
  MiniAppDashboardResource,
  MiniAppDocument,
  MiniAppState,
} from "../../../shared/mini-apps";
import type { MausAppErrorCode } from "../../../shared/mini-app-rpc";
import { mapStatusToMausErrorCode } from "../../../shared/mini-app-rpc";
import { miniAppClientCache } from "./mini-app-client-cache";
import {
  deleteCachedMiniAppDashboard,
  deleteCachedMiniAppKv,
  writeCachedMiniAppDashboard,
  writeCachedMiniAppKv,
} from "./mini-app-pwa-idb";

const CACHEABLE_DASHBOARD_RESOURCES = new Set<string>(["teams", "usage"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isCacheableDashboardSelection(selection: MiniAppDashboardRequest): boolean {
  return CACHEABLE_DASHBOARD_RESOURCES.has(selection.resource) && Object.keys(selection).length === 1;
}

export function createMiniAppFrameKvDashboardBridge(options: {
  getDocument: () => MiniAppDocument;
  getState: () => MiniAppState;
  isActive: () => boolean;
  isUsageFrame: () => boolean;
  resolveStorageKey: () => string | null;
  acceptsDashboardRequest: (resource: MiniAppDashboardResource) => boolean;
  consumeReadBudget: () => boolean;
  maxResultBytes: number;
  trackDashboardController: (
    controller: AbortController,
    entry: { kind: "legacy"; id: string } | { kind: "rpc"; id: string },
  ) => () => void;
  replyKv: (id: string, result?: unknown, error?: string) => void;
  replyDashboard: (id: string, result?: MiniAppDashboardReadResult, error?: string) => void;
  replyRpcSuccess: (id: string, result: unknown) => void;
  replyRpcError: (id: string, code: MausAppErrorCode, message: string, status?: number) => void;
  onRevoked: () => void;
  onChanged?: () => void;
}) {
  const clearCacheOnRevoke = (cacheBefore: ReturnType<typeof miniAppClientCache>) => {
    const liveCache = miniAppClientCache(options.resolveStorageKey());
    liveCache.clear();
    if (liveCache !== cacheBefore) cacheBefore.clear();
    options.onRevoked();
  };
  // Each mounted frame consumes cached dashboard snapshots once for 0ms initial paint;
  // subsequent reads for the same resource within the same mount fetch live server state.
  const servedInitialDashboards = new Set<string>();

  const handleKvMessage = (data: Record<string, unknown>, origin: string, canRunFrame: boolean): boolean => {
    if (data.mausMiniApp !== 1 || (data.type !== "kv-get" && data.type !== "kv-set" && data.type !== "kv-delete")) {
      return false;
    }
    const id = typeof data.id === "string" && data.id.length <= 100 ? data.id : "";
    if (!id) return true;
    const document = options.getDocument();
    const state = options.getState();
    if (
      origin !== "null"
      || !canRunFrame
      || state.status !== "active"
      || document.app.status !== "active"
      || state.revision !== document.app.revision
    ) {
      options.replyKv(id, undefined, "Preferences storage is unavailable.");
      return true;
    }

    const appId = document.app.id;
    const revision = state.revision;
    const namespace = data.namespace === "view-state" ? "view-state" : "prefs";
    const appUrl = `/api/mini-apps/${encodeURIComponent(appId)}/kv`;
    const scopeKey = options.resolveStorageKey();
    const cache = miniAppClientCache(scopeKey);

    if (data.type === "kv-get") {
      const requestedKeys = Array.isArray(data.keys)
        ? data.keys.filter((k): k is string => typeof k === "string")
        : undefined;
      const cached = cache.getKv(appId, revision, namespace, requestedKeys);
      if (cached !== null) {
        options.replyKv(id, cached);
        return true;
      }
      const params = new URLSearchParams({ namespace });
      if (requestedKeys) params.set("keys", requestedKeys.join(","));
      void api<{ entries: Record<string, unknown> }>(`${appUrl}?${params.toString()}`, {
        method: "GET",
        timeoutMs: 10_000,
      })
        .then((res) => {
          if (!options.isActive()) return;
          if (!requestedKeys && isPlainRecord(res.entries) && options.getState().revision === revision) {
            const liveScope = options.resolveStorageKey();
            miniAppClientCache(liveScope).setKvNamespace(appId, revision, namespace, res.entries);
            if (liveScope) {
              void writeCachedMiniAppKv(liveScope, {
                appId,
                revision,
                namespace,
                entries: res.entries,
              }).catch(() => undefined);
            }
          }
          options.replyKv(id, res.entries);
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            clearCacheOnRevoke(cache);
          }
          options.replyKv(id, undefined, err instanceof Error ? err.message : "Failed to read preferences.");
        });
      return true;
    }

    if (data.type === "kv-set") {
      const entries = isPlainRecord(data.entries) ? data.entries : null;
      if (!entries) {
        options.replyKv(id, undefined, "KV entries must be an object.");
        return true;
      }
      void api<{ entries?: Record<string, unknown> }>(appUrl, {
        method: "PUT",
        body: JSON.stringify({ namespace, entries, expectedRevision: revision }),
        timeoutMs: 10_000,
      })
        .then((res) => {
          const liveScope = options.resolveStorageKey();
          const liveCache = miniAppClientCache(liveScope);
          if (isPlainRecord(res?.entries)) {
            liveCache.setKvNamespace(appId, revision, namespace, res.entries);
            if (liveScope) {
              void writeCachedMiniAppKv(liveScope, {
                appId,
                revision,
                namespace,
                entries: res.entries,
              }).catch(() => undefined);
            }
          } else {
            const merged = liveCache.mergeKvNamespace(appId, revision, namespace, entries);
            if (merged && liveScope) {
              void writeCachedMiniAppKv(liveScope, {
                appId,
                revision,
                namespace,
                entries: merged,
              }).catch(() => undefined);
            } else {
              liveCache.invalidateKv(appId, namespace);
              if (liveScope) void deleteCachedMiniAppKv(liveScope, appId, namespace).catch(() => undefined);
            }
          }
          options.replyKv(id, undefined);
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            clearCacheOnRevoke(cache);
          }
          options.replyKv(id, undefined, err instanceof Error ? err.message : "Failed to save preferences.");
        });
      return true;
    }

    const keys = Array.isArray(data.keys) ? data.keys.filter((k): k is string => typeof k === "string") : [];
    void api<{ entries?: Record<string, unknown> }>(appUrl, {
      method: "DELETE",
      body: JSON.stringify({ namespace, keys, expectedRevision: revision }),
      timeoutMs: 10_000,
    })
      .then((res) => {
        const liveScope = options.resolveStorageKey();
        const liveCache = miniAppClientCache(liveScope);
        if (isPlainRecord(res?.entries)) {
          liveCache.setKvNamespace(appId, revision, namespace, res.entries);
          if (liveScope) {
            void writeCachedMiniAppKv(liveScope, {
              appId,
              revision,
              namespace,
              entries: res.entries,
            }).catch(() => undefined);
          }
        } else {
          const updated = liveCache.deleteKvKeys(appId, revision, namespace, keys);
          if (updated && liveScope) {
            void writeCachedMiniAppKv(liveScope, {
              appId,
              revision,
              namespace,
              entries: updated,
            }).catch(() => undefined);
          } else {
            liveCache.invalidateKv(appId, namespace);
            if (liveScope) void deleteCachedMiniAppKv(liveScope, appId, namespace).catch(() => undefined);
          }
        }
        options.replyKv(id, undefined);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          clearCacheOnRevoke(cache);
        }
        options.replyKv(id, undefined, err instanceof Error ? err.message : "Failed to delete preferences.");
      });
    return true;
  };

  const handleDashboardRead = (
    kind: "legacy" | "rpc",
    id: string,
    selection: MiniAppDashboardRequest,
  ): void => {
    if (!options.acceptsDashboardRequest(selection.resource)) {
      if (kind === "rpc") {
        options.replyRpcError(id, "UNAVAILABLE", "This dashboard is unavailable. Refresh and try again.");
      } else {
        options.replyDashboard(id, undefined, "This dashboard is unavailable. Refresh and try again.");
      }
      return;
    }

    const document = options.getDocument();
    const state = options.getState();
    const appId = document.app.id;
    const revision = state.revision;
    const cacheable = isCacheableDashboardSelection(selection);
    const scopeKey = options.resolveStorageKey();
    const cache = miniAppClientCache(scopeKey);
    const initialKey = `${appId}:${revision}:${selection.resource}`;

    if (cacheable && !servedInitialDashboards.has(initialKey)) {
      const cached = cache.getDashboard(appId, revision, selection.resource);
      if (
        cached
        && cached.appId === appId
        && cached.revision === revision
        && cached.resource === selection.resource
      ) {
        servedInitialDashboards.add(initialKey);
        if (kind === "rpc") options.replyRpcSuccess(id, cached);
        else options.replyDashboard(id, cached);
        return;
      }
    }

    if (!options.consumeReadBudget()) {
      if (kind === "rpc") {
        options.replyRpcError(id, "RATE_LIMITED", "Too many reads. Wait a minute and try again.", 429);
      } else {
        options.replyDashboard(id, undefined, "Too many reads. Wait a minute and try again.");
      }
      return;
    }

    const controller = new AbortController();
    const untrack = options.trackDashboardController(controller, { kind, id });
    void api<MiniAppDashboardReadResult>(`/api/mini-apps/${encodeURIComponent(appId)}/dashboard`, {
      method: "POST",
      body: JSON.stringify({ ...selection, expectedRevision: revision }),
      signal: controller.signal,
      timeoutMs: 15_000,
    })
      .then((result) => {
        if (!options.isActive() || options.getState().revision !== revision || controller.signal.aborted) return;
        if (
          !options.acceptsDashboardRequest(selection.resource)
          || result.appId !== appId
          || result.revision !== revision
          || result.resource !== selection.resource
          || utf8Bytes(JSON.stringify(result)) > options.maxResultBytes
        ) {
          if (kind === "rpc") {
            options.replyRpcError(id, "REVISION_CONFLICT", "This dashboard changed while its data was being read.", 409);
          } else {
            options.replyDashboard(id, undefined, "This dashboard changed while its data was being read.");
          }
          return;
        }
        if (cacheable) {
          servedInitialDashboards.add(initialKey);
          const liveScope = options.resolveStorageKey();
          miniAppClientCache(liveScope).setDashboard(appId, revision, selection.resource, result);
          if (liveScope) {
            void writeCachedMiniAppDashboard(liveScope, {
              appId,
              revision,
              resource: selection.resource,
              result,
            }).catch(() => undefined);
          }
        }
        if (kind === "rpc") options.replyRpcSuccess(id, result);
        else options.replyDashboard(id, result);
      })
      .catch((error: unknown) => {
        if (!options.isActive() || controller.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : undefined;
        const usageFrame = options.isUsageFrame();
        if (status === 401 || status === 403 || (usageFrame && status === 404)) {
          clearCacheOnRevoke(cache);
        } else if (usageFrame && status === 409) {
          miniAppClientCache(options.resolveStorageKey()).invalidateDashboard(appId);
          const liveScope = options.resolveStorageKey();
          if (liveScope) void deleteCachedMiniAppDashboard(liveScope, appId).catch(() => undefined);
          options.onChanged?.();
        }
        const message = error instanceof Error ? error.message : "The dashboard read failed. Try again.";
        if (kind === "rpc") {
          options.replyRpcError(id, mapStatusToMausErrorCode(status), message, status);
        } else {
          options.replyDashboard(id, undefined, message);
        }
      })
      .finally(untrack);
  };

  const invalidateDashboard = () => {
    servedInitialDashboards.clear();
    const appId = options.getDocument().app.id;
    const liveScope = options.resolveStorageKey();
    miniAppClientCache(liveScope).invalidateDashboard(appId);
    if (liveScope) void deleteCachedMiniAppDashboard(liveScope, appId).catch(() => undefined);
  };

  return { handleKvMessage, handleDashboardRead, invalidateDashboard };
}
