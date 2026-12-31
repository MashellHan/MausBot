import { api, ApiError } from "@/state/store";
import type {
  MiniAppBootstrapInitialDashboard,
  MiniAppBootstrapInitialKv,
  MiniAppBootstrapInitialQuery,
  MiniAppBootstrapRequest,
  MiniAppBootstrapResponse,
  MiniAppDocument,
  MiniAppState,
  MiniAppSummary,
} from "../../../shared/mini-apps";
import type { MiniAppClientCache } from "./mini-app-client-cache";
import {
  hydrateMiniAppBundleIntoCache,
  readCachedMiniAppBundle,
  writeCachedMiniAppDashboard,
  writeCachedMiniAppDocument,
  writeCachedMiniAppInitialQuery,
  writeCachedMiniAppKv,
  writeCachedMiniAppState,
} from "./mini-app-pwa-idb";

export type {
  MiniAppBootstrapInitialDashboard,
  MiniAppBootstrapInitialKv,
  MiniAppBootstrapInitialQuery,
  MiniAppBootstrapRequest,
  MiniAppBootstrapResponse,
};

export interface MiniAppKnownCache {
  doc: MiniAppDocument;
  etag: string | null;
}

export function miniAppStateChanged(left: MiniAppState | null, right: MiniAppState): boolean {
  return !left || left.appId !== right.appId || left.revision !== right.revision
    || left.templateVersion !== right.templateVersion || left.status !== right.status
    || left.data.length !== right.data.length
    || right.data.some((entry, index) => entry.datasetId !== left.data[index]?.datasetId || entry.revision !== left.data[index]?.revision);
}

export function applyMiniAppBootstrapInitialData(options: {
  appId: string;
  state: MiniAppState;
  bootstrap: Pick<MiniAppBootstrapResponse, "initialQueries" | "initialKv" | "initialDashboard">;
  cache: MiniAppClientCache;
  scopeKey: string | null;
}): void {
  const { appId, state, bootstrap, cache, scopeKey } = options;
  const datasetRevs = new Map(state.data.map((entry) => [entry.datasetId, entry.revision]));

  if (Array.isArray(bootstrap.initialQueries)) {
    for (const item of bootstrap.initialQueries) {
      if (!item || typeof item.queryId !== "string" || typeof item.datasetId !== "string") continue;
      if (datasetRevs.get(item.datasetId) !== item.dataRevision) continue;
      if (!item.result || item.result.revision !== item.dataRevision) continue;
      const cacheKey = cache.queryKey({
        appId,
        appRevision: state.revision,
        datasetId: item.datasetId,
        dataRevision: item.dataRevision,
        queryId: item.queryId,
        parameters: {},
      });
      cache.setQuery(
        cacheKey,
        { appId, appRevision: state.revision, datasetId: item.datasetId, dataRevision: item.dataRevision },
        item.result,
      );
      if (scopeKey) {
        void writeCachedMiniAppInitialQuery(scopeKey, {
          appId,
          appRevision: state.revision,
          datasetId: item.datasetId,
          dataRevision: item.dataRevision,
          queryId: item.queryId,
          cacheKey,
          result: item.result,
        }).catch(() => undefined);
      }
    }
  }

  if (
    bootstrap.initialKv
    && bootstrap.initialKv.revision === state.revision
    && bootstrap.initialKv.namespaces
    && typeof bootstrap.initialKv.namespaces === "object"
  ) {
    for (const [namespace, entries] of Object.entries(bootstrap.initialKv.namespaces)) {
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
      cache.setKvNamespace(appId, state.revision, namespace, entries);
      if (scopeKey) {
        void writeCachedMiniAppKv(scopeKey, {
          appId,
          revision: state.revision,
          namespace,
          entries,
        }).catch(() => undefined);
      }
    }
  }

  if (
    bootstrap.initialDashboard
    && bootstrap.initialDashboard.revision === state.revision
    && bootstrap.initialDashboard.result
    && bootstrap.initialDashboard.result.appId === appId
    && bootstrap.initialDashboard.result.revision === state.revision
    && bootstrap.initialDashboard.result.resource === bootstrap.initialDashboard.resource
  ) {
    cache.setDashboard(appId, state.revision, bootstrap.initialDashboard.resource, bootstrap.initialDashboard.result);
    if (scopeKey) {
      void writeCachedMiniAppDashboard(scopeKey, {
        appId,
        revision: state.revision,
        resource: bootstrap.initialDashboard.resource,
        result: bootstrap.initialDashboard.result,
      }).catch(() => undefined);
    }
  }
}

export async function fetchMiniAppBootstrap(options: {
  appId: string;
  known: MiniAppKnownCache | null;
  includeInitialData?: boolean;
  knownDataRevisions?: Record<string, number>;
  includeKv?: boolean;
  includeDashboard?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<MiniAppBootstrapResponse> {
  const {
    appId,
    known,
    includeInitialData,
    knownDataRevisions,
    includeKv,
    includeDashboard,
    signal,
    timeoutMs = 10_000,
  } = options;
  const encodedId = encodeURIComponent(appId);
  const hasKnownDataRevs = knownDataRevisions && Object.keys(knownDataRevisions).length > 0;
  const body: MiniAppBootstrapRequest = {
    ...(known
      ? {
          ...(known.etag ? { knownEtag: known.etag } : {}),
          knownRevision: known.doc.app.revision,
          knownTemplateVersion: known.doc.app.templateVersion,
        }
      : {}),
    ...(includeInitialData ? { includeInitialData: true } : {}),
    ...(hasKnownDataRevs ? { knownDataRevisions } : {}),
    ...(includeKv ? { includeKv: true } : {}),
    ...(includeDashboard ? { includeDashboard: true } : {}),
  };

  try {
    return await api<MiniAppBootstrapResponse>(`/api/mini-apps/${encodedId}/bootstrap`, {
      method: "POST",
      body: JSON.stringify(body),
      background: true,
      signal,
      timeoutMs,
    });
  } catch (cause) {
    if (!(cause instanceof ApiError) || (cause.status !== 404 && cause.status !== 405)) {
      throw cause;
    }
    // Older hosts without POST /bootstrap fall back to parallel /state + /:id reads.
    const statePromise = api<MiniAppState>(`/api/mini-apps/${encodedId}/state`, {
      background: true,
      signal,
      timeoutMs,
    });
    const docPromise = known
      ? Promise.resolve<MiniAppDocument | null>(null)
      : api<MiniAppDocument>(`/api/mini-apps/${encodedId}`, {
          background: true,
          signal,
          timeoutMs,
        });
    const [nextState, fetchedDoc] = await Promise.all([statePromise, docPromise]);
    if (
      known
      && known.doc.app.revision === nextState.revision
      && known.doc.app.templateVersion === nextState.templateVersion
    ) {
      return { state: nextState, document: null, notModified: true, etag: known.etag };
    }
    const nextDoc = fetchedDoc
      && fetchedDoc.app.revision === nextState.revision
      && fetchedDoc.app.templateVersion === nextState.templateVersion
      ? fetchedDoc
      : await api<MiniAppDocument>(`/api/mini-apps/${encodedId}`, {
          background: true,
          signal,
          timeoutMs,
        });
    return { state: nextState, document: nextDoc, notModified: false, etag: null };
  }
}

export function createMiniAppBootstrapPrefetcher(options: {
  getStorageKey: () => string | null;
  getCache: () => MiniAppClientCache;
  cooldownMs?: number;
  politeMaxApps?: number;
}) {
  const cooldownMs = options.cooldownMs ?? 15_000;
  const politeMaxApps = options.politeMaxApps ?? 3;
  const inflight = new Map<string, AbortController>();
  const lastFetchedAt = new Map<string, number>();
  let politeController: AbortController | null = null;

  const persistBootstrapResponse = (
    appId: string,
    scopeKey: string | null,
    cache: MiniAppClientCache,
    known: MiniAppKnownCache | null,
    res: MiniAppBootstrapResponse,
    signal: AbortSignal,
  ): void => {
    if (signal.aborted) return;
    const nextDoc = res.document ?? (res.notModified && known ? known.doc : null);
    if (
      nextDoc
      && nextDoc.app.revision === res.state.revision
      && nextDoc.app.templateVersion === res.state.templateVersion
    ) {
      const nextEtag = res.etag ?? known?.etag ?? null;
      cache.setDocument(nextDoc, nextEtag);
      cache.setState(res.state);
      applyMiniAppBootstrapInitialData({
        appId,
        state: res.state,
        bootstrap: res,
        cache,
        scopeKey,
      });
      void writeCachedMiniAppDocument(scopeKey, nextDoc, nextEtag).catch(() => undefined);
      void writeCachedMiniAppState(scopeKey, res.state).catch(() => undefined);
    }
  };

  const warmOnePolite = async (
    appId: string,
    signal: AbortSignal,
    expectedSummary: Pick<MiniAppSummary, "revision" | "templateVersion">,
  ): Promise<void> => {
    const scopeKey = options.getStorageKey();
    const cache = options.getCache();
    let known = cache.getLatestDocument(appId);
    let cachedState = cache.getState(appId);

    if ((!known || !cachedState) && scopeKey) {
      const bundle = await readCachedMiniAppBundle(scopeKey, appId).catch(() => null);
      if (signal.aborted) return;
      if (bundle) {
        if (!known && bundle.document) {
          known = { doc: bundle.document.doc, etag: bundle.document.etag };
          cache.setDocument(bundle.document.doc, bundle.document.etag);
        }
        if (!cachedState && bundle.state) {
          cachedState = bundle.state;
          cache.setState(bundle.state);
        }
        if (cachedState) {
          hydrateMiniAppBundleIntoCache(bundle, appId, cachedState, cache);
        }
      }
    }

    // Polite grid warm skips apps whose matching document + state + data are already fresh in memory.
    if (
      known
      && cachedState
      && known.doc.app.revision === expectedSummary.revision
      && known.doc.app.templateVersion === expectedSummary.templateVersion
      && cachedState.revision === expectedSummary.revision
      && cachedState.templateVersion === expectedSummary.templateVersion
      && (cachedState.data.length === 0 || Object.keys(cache.getKnownDataRevisions(appId)).length >= cachedState.data.length)
    ) {
      return;
    }

    const res = await fetchMiniAppBootstrap({
      appId,
      known,
      includeInitialData: true,
      knownDataRevisions: cache.getKnownDataRevisions(appId),
      includeKv: true,
      includeDashboard: true,
      signal,
      timeoutMs: 10_000,
    });
    persistBootstrapResponse(appId, scopeKey, cache, known, res, signal);
  };

  const warm = (appId: string): void => {
    if (!appId || inflight.has(appId)) return;
    const now = Date.now();
    const prev = lastFetchedAt.get(appId) ?? 0;
    if (now - prev < cooldownMs) return;
    lastFetchedAt.set(appId, now);

    const controller = new AbortController();
    inflight.set(appId, controller);
    const scopeKey = options.getStorageKey();
    const cache = options.getCache();
    const known = cache.getLatestDocument(appId);

    void fetchMiniAppBootstrap({
      appId,
      known,
      includeInitialData: true,
      knownDataRevisions: cache.getKnownDataRevisions(appId),
      includeKv: true,
      includeDashboard: true,
      signal: controller.signal,
      timeoutMs: 10_000,
    })
      .then((res) => {
        persistBootstrapResponse(appId, scopeKey, cache, known, res, controller.signal);
      })
      .catch(() => {
        lastFetchedAt.delete(appId);
      })
      .finally(() => {
        if (inflight.get(appId) === controller) inflight.delete(appId);
      });
  };

  const cancelPolite = (): void => {
    if (politeController) {
      politeController.abort();
      politeController = null;
    }
  };

  const warmGrid = (apps: readonly MiniAppSummary[]): void => {
    cancelPolite();
    const targets = apps
      .filter((app) => app.status === "active" && app.nativeIdentity !== "hongguo" && app.nativeKind !== "hongguo")
      .slice(0, politeMaxApps);
    if (targets.length === 0) return;

    const controller = new AbortController();
    politeController = controller;
    void (async () => {
      for (const app of targets) {
        if (controller.signal.aborted) break;
        if (inflight.has(app.id)) continue;
        const now = Date.now();
        const prev = lastFetchedAt.get(app.id) ?? 0;
        if (now - prev < cooldownMs) continue;
        lastFetchedAt.set(app.id, now);
        inflight.set(app.id, controller);
        try {
          await warmOnePolite(app.id, controller.signal, app);
        } catch {
          if (!controller.signal.aborted) lastFetchedAt.delete(app.id);
        } finally {
          if (inflight.get(app.id) === controller) inflight.delete(app.id);
        }
      }
      if (politeController === controller) politeController = null;
    })();
  };

  const cancel = (appId?: string): void => {
    if (appId !== undefined) {
      const controller = inflight.get(appId);
      if (controller) {
        inflight.delete(appId);
        controller.abort();
      }
      lastFetchedAt.delete(appId);
      return;
    }
    cancelPolite();
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
    lastFetchedAt.clear();
  };

  const dispose = (): void => {
    cancel();
  };

  return { warm, warmGrid, cancelPolite, cancel, dispose };
}
