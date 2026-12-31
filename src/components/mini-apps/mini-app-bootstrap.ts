import { api, ApiError } from "@/state/store";
import type { MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";
import type { MiniAppClientCache } from "./mini-app-client-cache";
import { writeCachedMiniAppDocument, writeCachedMiniAppState } from "./mini-app-pwa-idb";

export interface MiniAppBootstrapRequest {
  knownEtag?: string;
  knownRevision?: number;
  knownTemplateVersion?: number;
}

export interface MiniAppBootstrapResponse {
  state: MiniAppState;
  document: MiniAppDocument | null;
  notModified: boolean;
  etag: string | null;
}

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

export async function fetchMiniAppBootstrap(options: {
  appId: string;
  known: MiniAppKnownCache | null;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<MiniAppBootstrapResponse> {
  const { appId, known, signal, timeoutMs = 10_000 } = options;
  const encodedId = encodeURIComponent(appId);
  const body: MiniAppBootstrapRequest = known
    ? {
        ...(known.etag ? { knownEtag: known.etag } : {}),
        knownRevision: known.doc.app.revision,
        knownTemplateVersion: known.doc.app.templateVersion,
      }
    : {};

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
}) {
  const cooldownMs = options.cooldownMs ?? 15_000;
  const inflight = new Map<string, AbortController>();
  const lastFetchedAt = new Map<string, number>();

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

    void fetchMiniAppBootstrap({ appId, known, signal: controller.signal, timeoutMs: 10_000 })
      .then((res) => {
        if (controller.signal.aborted) return;
        const nextDoc = res.document ?? (res.notModified && known ? known.doc : null);
        if (
          nextDoc
          && nextDoc.app.revision === res.state.revision
          && nextDoc.app.templateVersion === res.state.templateVersion
        ) {
          cache.setDocument(nextDoc, res.etag ?? known?.etag ?? null);
          cache.setState(res.state);
          void writeCachedMiniAppDocument(scopeKey, nextDoc, res.etag ?? known?.etag ?? null).catch(() => undefined);
          void writeCachedMiniAppState(scopeKey, res.state).catch(() => undefined);
        }
      })
      .catch(() => {
        lastFetchedAt.delete(appId);
      })
      .finally(() => {
        if (inflight.get(appId) === controller) inflight.delete(appId);
      });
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
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
    lastFetchedAt.clear();
  };

  const dispose = (): void => {
    cancel();
  };

  return { warm, cancel, dispose };
}
