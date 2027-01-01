import { api, ApiError } from "@/state/store";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import {
  applyMiniAppBootstrapInitialData,
  fetchMiniAppBootstrap,
  miniAppStateChanged,
  type MiniAppKnownCache,
} from "./mini-app-bootstrap";
import type { MiniAppClientCache } from "./mini-app-client-cache";
import {
  hydrateMiniAppBundleIntoCache,
  readCachedMiniAppBundle,
  readCachedMiniAppInventory,
  writeCachedMiniAppDocument,
  writeCachedMiniAppInventory,
  writeCachedMiniAppState,
} from "./mini-app-pwa-idb";

type InventoryResponse = { apps: MiniAppSummary[] };

export interface PwaMiniAppsSyncContext {
  scopeKey: string | null;
  clientCache: MiniAppClientCache;
  target: string | null;
  signal: AbortSignal;
  isActive: () => boolean;
  isCurrentTarget: (appId: string) => boolean;
  getApps: () => MiniAppSummary[] | null;
  setApps: (apps: MiniAppSummary[]) => void;
  getDocument: () => MiniAppDocument | null;
  getState: () => MiniAppState | null;
  setDocumentAndState: (doc: MiniAppDocument, state: MiniAppState) => void;
  onInventoryMissingTarget: () => void;
  onTargetHydratedFromIdb: () => void;
  onAppsReadyForGrid: (apps: MiniAppSummary[]) => void;
  onUnauthorized: () => void;
  onSmallInventory: () => void;
  changedDuringReadMessage: () => string;
}

export async function runPwaMiniAppsSync(ctx: PwaMiniAppsSyncContext): Promise<void> {
  const { scopeKey, clientCache, target, signal } = ctx;

  const syncInventory = async (): Promise<MiniAppSummary[] | null> => {
    const inventory = await api<InventoryResponse>("/api/mini-apps", {
      background: true,
      signal,
      timeoutMs: 10_000,
    });
    if (!ctx.isActive() || !Array.isArray(inventory.apps)) return null;
    const activeApps = inventory.apps.filter((app) => app.status === "active");
    ctx.setApps(activeApps);
    clientCache.setInventory(activeApps);
    void writeCachedMiniAppInventory(scopeKey, activeApps).catch(() => undefined);
    if (activeApps.length < 2) ctx.onSmallInventory();
    return inventory.apps;
  };

  if (!target) {
    // Launch network inventory fetch in parallel with IDB inventory hydration so IDB never delays the network RTT.
    const networkInventoryPromise = syncInventory();
    if (!ctx.getApps() && scopeKey) {
      void readCachedMiniAppInventory(scopeKey)
        .then((idbApps) => {
          if (!ctx.isActive() || !idbApps || ctx.getApps()) return;
          ctx.setApps(idbApps);
          clientCache.setInventory(idbApps);
        })
        .catch(() => undefined);
    }
    const listed = await networkInventoryPromise;
    if (!ctx.isActive()) return;
    if (listed) {
      ctx.onAppsReadyForGrid(listed.filter((app) => app.status === "active"));
    }
    return;
  }

  let known: MiniAppKnownCache | null = clientCache.getLatestDocument(target);
  let cachedState: MiniAppState | null = clientCache.getState(target);
  const initialKnownDataRevisions = clientCache.getKnownDataRevisions(target);

  let bootstrapSucceeded = false;
  let bootstrapTerminated = false;
  let idbHydrated = false;
  // Start POST /bootstrap immediately in parallel with single-transaction IDB hydration so cold open pays zero IDB latency before network dispatch.
  const bootstrapPromise = fetchMiniAppBootstrap({
    appId: target,
    known,
    includeInitialData: true,
    knownDataRevisions: initialKnownDataRevisions,
    includeKv: true,
    includeDashboard: true,
    signal,
    timeoutMs: 10_000,
  });
  void bootstrapPromise.then(
    () => { bootstrapSucceeded = true; },
    (cause) => {
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403 || cause.status === 404)) {
        bootstrapTerminated = true;
      }
    },
  );

  const inventoryPromise = syncInventory()
    .then((listedApps) => {
      if (!ctx.isActive() || !listedApps || !ctx.isCurrentTarget(target)) return;
      if (!listedApps.some((app) => app.id === target)) {
        ctx.onInventoryMissingTarget();
      }
    })
    .catch((cause) => {
      if (!ctx.isActive() || signal.aborted) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
        ctx.onUnauthorized();
      }
    });

  const hydrateFromIdbBundle = (bundle: Awaited<ReturnType<typeof readCachedMiniAppBundle>> | null): void => {
    if (!bundle || idbHydrated || signal.aborted || !ctx.isActive() || !ctx.isCurrentTarget(target)) return;
    idbHydrated = true;
    if (!ctx.getApps() && bundle.inventory) {
      ctx.setApps(bundle.inventory);
      clientCache.setInventory(bundle.inventory);
    }
    if (!known && bundle.document) {
      known = { doc: bundle.document.doc, etag: bundle.document.etag };
      clientCache.setDocument(bundle.document.doc, bundle.document.etag);
    }
    if (!cachedState && bundle.state) {
      cachedState = bundle.state;
      clientCache.setState(bundle.state);
    }
    if (
      known && cachedState
      && known.doc.app.revision === cachedState.revision
      && known.doc.app.templateVersion === cachedState.templateVersion
    ) {
      hydrateMiniAppBundleIntoCache(bundle, target, cachedState, clientCache);
      const currentDoc = ctx.getDocument();
      if (!currentDoc || currentDoc.app.id !== target) {
        ctx.setDocumentAndState(known.doc, cachedState);
        ctx.onTargetHydratedFromIdb();
      }
    }
  };

  let idbBundlePromise: Promise<Awaited<ReturnType<typeof readCachedMiniAppBundle>> | null> = Promise.resolve(null);
  if (scopeKey) {
    idbBundlePromise = readCachedMiniAppBundle(scopeKey, target).catch(() => null);
    void idbBundlePromise.then((bundle) => {
      if (bootstrapSucceeded || bootstrapTerminated) return;
      hydrateFromIdbBundle(bundle);
    });
  }

  let bootstrap: Awaited<ReturnType<typeof fetchMiniAppBootstrap>>;
  try {
    bootstrap = await bootstrapPromise;
  } catch (cause) {
    const isTerminalApiError =
      cause instanceof ApiError && (cause.status === 401 || cause.status === 403 || cause.status === 404);
    if (!isTerminalApiError && !signal.aborted && ctx.isActive() && ctx.isCurrentTarget(target)) {
      const bundle = await idbBundlePromise;
      hydrateFromIdbBundle(bundle);
    }
    throw cause;
  }
  if (!ctx.isActive() || !ctx.isCurrentTarget(target)) return;

  const nextState = bootstrap.state;
  const bootstrapHasMatchingDoc = Boolean(
    bootstrap.document
      && bootstrap.document.app.revision === nextState.revision
      && bootstrap.document.app.templateVersion === nextState.templateVersion,
  );
  const bootstrapHasAllDatasetQueries = nextState.data.every((entry) =>
    initialKnownDataRevisions[entry.datasetId] === entry.revision
    || (Array.isArray(bootstrap.initialQueries)
      && bootstrap.initialQueries.some(
        (item) => item.datasetId === entry.datasetId && item.dataRevision === entry.revision && item.result?.revision === entry.revision,
      )),
  );
  const bootstrapHasCompleteInitialData = bootstrapHasMatchingDoc && bootstrapHasAllDatasetQueries;

  let bundle: Awaited<ReturnType<typeof readCachedMiniAppBundle>> | null = null;
  if (bootstrapHasCompleteInitialData) {
    void idbBundlePromise.then((lateBundle) => {
      if (!lateBundle || signal.aborted || !ctx.isActive() || !ctx.isCurrentTarget(target)) return;
      hydrateMiniAppBundleIntoCache(lateBundle, target, nextState, clientCache);
    });
  } else {
    bundle = await idbBundlePromise;
    if (!ctx.isActive() || !ctx.isCurrentTarget(target)) return;
  }

  const nextEtag = bootstrap.etag ?? known?.etag ?? null;

  if (bundle) {
    hydrateMiniAppBundleIntoCache(bundle, target, nextState, clientCache);
  }
  applyMiniAppBootstrapInitialData({
    appId: target,
    state: nextState,
    bootstrap,
    cache: clientCache,
    scopeKey,
  });

  const currentDocument = ctx.getDocument();
  if (miniAppStateChanged(ctx.getState(), nextState) || !currentDocument || currentDocument.app.id !== target) {
    let nextDocument = bootstrap.document
      && bootstrap.document.app.revision === nextState.revision
      && bootstrap.document.app.templateVersion === nextState.templateVersion
      ? bootstrap.document
      : bootstrap.notModified && known
        && known.doc.app.revision === nextState.revision
        && known.doc.app.templateVersion === nextState.templateVersion
        ? known.doc
        : clientCache.getDocument(target, nextState.revision, nextState.templateVersion);
    if (!nextDocument) {
      nextDocument = await api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(target)}`, {
        background: true,
        signal,
        timeoutMs: 10_000,
      });
    }
    if (!ctx.isActive() || !ctx.isCurrentTarget(target)) return;
    if (nextDocument.app.revision !== nextState.revision || nextDocument.app.templateVersion !== nextState.templateVersion) {
      throw new Error(ctx.changedDuringReadMessage());
    }
    clientCache.setDocument(nextDocument, nextEtag);
    clientCache.setState(nextState);
    if (scopeKey) {
      void writeCachedMiniAppDocument(scopeKey, nextDocument, nextEtag).catch(() => undefined);
      void writeCachedMiniAppState(scopeKey, nextState).catch(() => undefined);
    }
    ctx.setDocumentAndState(nextDocument, nextState);
  } else if (scopeKey) {
    const hadDoc = Boolean(clientCache.getLatestDocument(target));
    clientCache.setState(nextState);
    if (nextEtag || !hadDoc) clientCache.setDocument(currentDocument, nextEtag);
    if (!hadDoc) void writeCachedMiniAppDocument(scopeKey, currentDocument, nextEtag).catch(() => undefined);
    void writeCachedMiniAppState(scopeKey, nextState).catch(() => undefined);
  }

  await inventoryPromise;
}
