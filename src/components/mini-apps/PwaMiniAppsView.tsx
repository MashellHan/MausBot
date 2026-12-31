import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, Check, ChevronDown, Loader2, Pin, RotateCw } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePageVisible } from "@/lib/page-visible";
import { getPwaAuth } from "@/lib/pwa-transport";
import { randomUuid } from "@/lib/random-uuid";
import { api, ApiError, useStore } from "@/state/store";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { SidebarPopoverMenu, type SidebarMenuItem } from "../SidebarPopoverMenu";
import { HongguoView } from "./HongguoView";
import { MiniAppDashboard } from "./MiniAppDashboard";
import { MiniAppFrame } from "./MiniAppFrame";
import { MiniAppIcon, iconKindForApp } from "./MiniAppIcon";
import { createMiniAppBootstrapPrefetcher, fetchMiniAppBootstrap, miniAppStateChanged, type MiniAppKnownCache } from "./mini-app-bootstrap";
import { clearMiniAppClientCache, miniAppClientCache } from "./mini-app-client-cache";
import {
  clearAllMiniAppPwaCache,
  hydrateCachedMiniAppQueries,
  invalidateCachedMiniAppInIdb,
  readCachedMiniAppDocument,
  readCachedMiniAppInventory,
  readCachedMiniAppState,
  writeCachedMiniAppDocument,
  writeCachedMiniAppInventory,
  writeCachedMiniAppState,
} from "./mini-app-pwa-idb";
import { miniAppDisplayName } from "./mini-app-display";
import { applyMiniAppDataChanged, MINI_APP_FALLBACK_POLL_MS, useMiniAppLiveSync } from "./mini-app-live-sync";
import { applyMiniAppOrder, reorderMiniAppByOffset, useMiniAppLongPressReorder, withMiniAppMove } from "./mini-app-reorder";
import { MiniAppDragOverlay, MiniAppDropLine } from "./MiniAppDragOverlay";
import { canRunMiniAppFrame } from "./native-frame-guard";
import { createMiniAppExtensionRegistry, MiniAppExtensionsProvider } from "./extensions";
import { parseMiniAppUpdateInfo, type MiniAppUpdateApply, type MiniAppUpdateCandidate, type MiniAppUpdateCheckResult } from "./mini-app-update";
import { PwaMiniAppUpdateBanner, PwaMiniAppUpdateButton, type PwaMiniAppUpdateNotice } from "./PwaMiniAppUpdateButton";

function createUpdateRequestKey(): string {
  return randomUuid();
}

type InventoryResponse = { apps: MiniAppSummary[] };

function resolveInitialStorageKey(): string | null {
  const envId = getPwaAuth()?.environmentId;
  return typeof envId === "string" && envId ? `omb-mini-app:${envId}` : null;
}

function isHongguoApp(selected: MiniAppSummary | null, doc: MiniAppDocument | null): boolean {
  return selected?.nativeIdentity === "hongguo" || doc?.app.nativeIdentity === "hongguo"
    || selected?.nativeKind === "hongguo" || doc?.app.nativeKind === "hongguo";
}

function isNativeFallbackDashboard(selected: MiniAppSummary | null, doc: MiniAppDocument | null): boolean {
  const dashboard = doc?.app.dashboard ?? selected?.dashboard;
  return Boolean(dashboard && dashboard.renderer === "native" && dashboard.htmlRole === "fallback-only");
}

function archivedApp(selected: MiniAppSummary | null, doc: MiniAppDocument | null, appState: MiniAppState | null): boolean {
  return selected?.status === "archived" || doc?.app.status === "archived" || (appState !== null && appState.status !== "active");
}

function appTypeLabel(app: MiniAppSummary): string {
  if (app.nativeIdentity === "hongguo" || app.nativeKind === "hongguo") return t("computer.miniApps.pwa.typeDrama");
  if (app.dashboard || app.dashboardIdentity) return t("computer.miniApps.pwa.typeDashboard");
  if (app.shippedTemplateKind === "x_ai_digest" || app.shippedTemplateKind === "github_activity" || app.shippedTemplateKind === "mojo") {
    return t("computer.miniApps.pwa.typeReport");
  }
  return t("computer.miniApps.pwa.typeData");
}

// #root already applies env(safe-area-inset-*) on standalone mobile PWAs; repeating it here would double the notch/home-indicator insets.
const GRID_HEADER_CLASS = "shrink-0 min-h-14 py-2.5 ps-14 pe-4 md:ps-4 border-b border-hairline/40 bg-app flex items-center justify-between gap-2";
const RUNNER_HEADER_CLASS = "shrink-0 min-h-14 py-2 px-3 border-b border-hairline/40 bg-app flex items-center gap-2";

export function PwaMiniAppsView() {
  const { state, dispatch } = useStore();
  const visible = usePageVisible();
  const canRunFrame = canRunMiniAppFrame();
  const initialStorageKey = useMemo(() => resolveInitialStorageKey(), []);
  const initialSelectedId = state.requestedMiniAppId ?? null;
  const initialCache = miniAppClientCache(initialStorageKey);
  const initialCachedDoc = initialSelectedId ? initialCache.getLatestDocument(initialSelectedId)?.doc ?? null : null;
  const initialCachedState = initialSelectedId ? initialCache.getState(initialSelectedId) : null;
  const initialMatchedDoc = initialCachedDoc && initialCachedState
    && initialCachedDoc.app.revision === initialCachedState.revision
    && initialCachedDoc.app.templateVersion === initialCachedState.templateVersion
    ? initialCachedDoc
    : null;
  const [apps, setApps] = useState<MiniAppSummary[] | null>(() => initialCache.getInventory());
  const [selectedId, setSelectedId] = useState<string | null>(() => initialSelectedId);
  const [sortMode, setSortMode] = useState(false);
  const [storageKey, setStorageKey] = useState<string | null>(() => initialStorageKey);
  const [documentData, setDocumentData] = useState<MiniAppDocument | null>(() => initialMatchedDoc);
  const [appState, setAppState] = useState<MiniAppState | null>(() => (initialMatchedDoc ? initialCachedState : null));
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState("");
  const [reorderError, setReorderError] = useState("");
  const [reorderingId, setReorderingId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [frameEpoch, setFrameEpoch] = useState(0);
  const [updateCheckingId, setUpdateCheckingId] = useState<string | null>(null);
  const [updatingAppId, setUpdatingAppId] = useState<string | null>(null);
  const [updateByApp, setUpdateByApp] = useState<Record<string, MiniAppUpdateCheckResult>>({});
  const [updateApplyError, setUpdateApplyError] = useState("");
  const [updateNotice, setUpdateNotice] = useState<PwaMiniAppUpdateNotice | null>(null);

  const selectedRef = useRef(selectedId);
  const visibleRef = useRef(visible);
  const viewRef = useRef<HTMLElement>(null);
  const appsRef = useRef(apps);
  const documentRef = useRef(documentData);
  const stateRef = useRef(appState);
  const storageKeyRef = useRef(storageKey);
  const prevRequestedIdRef = useRef<string | null | undefined>(state.requestedMiniAppId);
  const gridRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const updateCheckSeqRef = useRef(0);
  const updateApplySeqRef = useRef(0);
  const pwaExtensionRegistry = useMemo(() => createMiniAppExtensionRegistry(), []);
  const bootstrapPrefetcher = useMemo(() => createMiniAppBootstrapPrefetcher({
    getStorageKey: () => storageKeyRef.current,
    getCache: () => miniAppClientCache(storageKeyRef.current),
  }), []);

  selectedRef.current = selectedId;
  visibleRef.current = visible;
  appsRef.current = apps;
  documentRef.current = documentData;
  stateRef.current = appState;
  storageKeyRef.current = storageKey;

  const selected = apps?.find((app) => app.id === selectedId) ?? null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      bootstrapPrefetcher.dispose();
    };
  }, [bootstrapPrefetcher]);

  useEffect(() => {
    const syncKey = resolveInitialStorageKey();
    if (syncKey) {
      if (syncKey !== storageKeyRef.current) setStorageKey(syncKey);
      return;
    }
    let active = true;
    void api<{ environmentId?: string }>("/.well-known/openmausbot/environment", { timeoutMs: 5_000 })
      .then((env) => {
        if (active && typeof env.environmentId === "string" && env.environmentId) {
          setStorageKey(`omb-mini-app:${env.environmentId}`);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const seedFromMemory = useCallback((id: string) => {
    const cache = miniAppClientCache(storageKeyRef.current);
    const cachedDoc = cache.getLatestDocument(id)?.doc ?? null;
    const cachedState = cache.getState(id);
    if (
      cachedDoc && cachedState
      && cachedDoc.app.revision === cachedState.revision
      && cachedDoc.app.templateVersion === cachedState.templateVersion
    ) {
      documentRef.current = cachedDoc;
      stateRef.current = cachedState;
      setDocumentData(cachedDoc);
      setAppState(cachedState);
      return;
    }
    documentRef.current = null;
    stateRef.current = null;
    setDocumentData(null);
    setAppState(null);
  }, []);

  useEffect(() => {
    const prev = prevRequestedIdRef.current ?? null;
    const next = state.requestedMiniAppId ?? null;
    prevRequestedIdRef.current = next;
    if (prev === next) return;
    if (next) {
      setSortMode(false);
      if (next !== selectedRef.current) {
        selectedRef.current = next;
        setSelectedId(next);
        seedFromMemory(next);
        setError("");
        setStale(false);
      }
    } else if (selectedRef.current !== null) {
      selectedRef.current = null;
      setSelectedId(null);
      documentRef.current = null;
      stateRef.current = null;
      setDocumentData(null);
      setAppState(null);
      setError("");
      setStale(false);
    }
  }, [state.requestedMiniAppId, seedFromMemory]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();

    const handleUnauthorized = () => {
      bootstrapPrefetcher.cancel();
      clearMiniAppClientCache(storageKeyRef.current);
      if (storageKeyRef.current !== null) clearMiniAppClientCache(null);
      void clearAllMiniAppPwaCache().catch(() => undefined);
      documentRef.current = null;
      stateRef.current = null;
      setDocumentData(null);
      setAppState(null);
      setError(t("computer.miniApps.accessEnded"));
    };

    const syncInventory = async (scopeKey: string | null, clientCache: ReturnType<typeof miniAppClientCache>) => {
      const inventory = await api<InventoryResponse>("/api/mini-apps", {
        background: true,
        signal: controller.signal,
        timeoutMs: 10_000,
      });
      if (!active || !Array.isArray(inventory.apps)) return null;
      const activeApps = inventory.apps.filter((app) => app.status === "active");
      appsRef.current = activeApps;
      setApps(activeApps);
      clientCache.setInventory(activeApps);
      void writeCachedMiniAppInventory(scopeKey, activeApps).catch(() => undefined);
      if (activeApps.length < 2) setSortMode(false);
      return inventory.apps;
    };

    const sync = async () => {
      const scopeKey = storageKeyRef.current;
      const clientCache = miniAppClientCache(scopeKey);
      const target = selectedRef.current;

      setChecking(true);
      if (!appsRef.current || (target && !documentRef.current)) setLoading(true);

      // Hydrate inventory from IDB immediately on cold mount so the grid paints without waiting for network.
      if (!appsRef.current && scopeKey) {
        const idbApps = await readCachedMiniAppInventory(scopeKey).catch(() => null);
        if (!active) return;
        if (idbApps && !appsRef.current) {
          appsRef.current = idbApps;
          setApps(idbApps);
          clientCache.setInventory(idbApps);
        }
      }

      try {
        if (!target) {
          await syncInventory(scopeKey, clientCache);
          if (!active) return;
          setStale(false);
          setError("");
          return;
        }

        // Hydrate document + state + parameterless initial queries from memory or IDB for instant SWR mount.
        let known: MiniAppKnownCache | null = clientCache.getLatestDocument(target);
        let cachedState: MiniAppState | null = clientCache.getState(target);
        if ((!known || !cachedState) && scopeKey) {
          const [idbDoc, idbState] = await Promise.all([
            known ? Promise.resolve(null) : readCachedMiniAppDocument(scopeKey, target).catch(() => null),
            cachedState ? Promise.resolve(null) : readCachedMiniAppState(scopeKey, target).catch(() => null),
          ]);
          if (!active || target !== selectedRef.current) return;
          if (!known && idbDoc) {
            known = { doc: idbDoc.doc, etag: idbDoc.etag };
            clientCache.setDocument(idbDoc.doc, idbDoc.etag);
          }
          if (!cachedState && idbState) {
            cachedState = idbState;
            clientCache.setState(idbState);
          }
        }
        if (
          known && cachedState
          && known.doc.app.revision === cachedState.revision
          && known.doc.app.templateVersion === cachedState.templateVersion
        ) {
          if (scopeKey) {
            await hydrateCachedMiniAppQueries(scopeKey, target, cachedState, clientCache).catch(() => 0);
            if (!active || target !== selectedRef.current) return;
          }
          if (!documentRef.current || documentRef.current.app.id !== target) {
            documentRef.current = known.doc;
            stateRef.current = cachedState;
            setDocumentData(known.doc);
            setAppState(cachedState);
            setLoading(false);
          }
        }

        // Run bootstrap immediately without waiting for GET /api/mini-apps; refresh inventory in parallel for the switcher.
        const inventoryPromise = syncInventory(scopeKey, clientCache)
          .then((listedApps) => {
            if (!active || !listedApps || target !== selectedRef.current) return;
            if (!listedApps.some((app) => app.id === target)) {
              selectedRef.current = null;
              setSelectedId(null);
              dispatch({ type: "showMiniApps", appId: null });
              documentRef.current = null;
              stateRef.current = null;
              setDocumentData(null);
              setAppState(null);
              setStale(false);
              setError("");
            }
          })
          .catch((cause) => {
            if (!active || controller.signal.aborted) return;
            if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
              handleUnauthorized();
            }
          });

        const bootstrap = await fetchMiniAppBootstrap({
          appId: target,
          known,
          signal: controller.signal,
          timeoutMs: 10_000,
        });
        if (!active || target !== selectedRef.current) return;

        const nextState = bootstrap.state;
        const nextEtag = bootstrap.etag ?? known?.etag ?? null;
        const currentDocument = documentRef.current;
        if (miniAppStateChanged(stateRef.current, nextState) || !currentDocument || currentDocument.app.id !== target) {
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
              signal: controller.signal,
              timeoutMs: 10_000,
            });
          }
          if (!active || target !== selectedRef.current) return;
          if (nextDocument.app.revision !== nextState.revision || nextDocument.app.templateVersion !== nextState.templateVersion) {
            throw new Error(t("computer.miniApps.changedDuringRead"));
          }
          clientCache.setDocument(nextDocument, nextEtag);
          clientCache.setState(nextState);
          if (scopeKey) {
            await hydrateCachedMiniAppQueries(scopeKey, target, nextState, clientCache).catch(() => 0);
            if (!active || target !== selectedRef.current) return;
            void writeCachedMiniAppDocument(scopeKey, nextDocument, nextEtag).catch(() => undefined);
            void writeCachedMiniAppState(scopeKey, nextState).catch(() => undefined);
          }
          documentRef.current = nextDocument;
          setDocumentData(nextDocument);
          stateRef.current = nextState;
          setAppState(nextState);
        } else if (scopeKey) {
          const hadDoc = Boolean(clientCache.getLatestDocument(target));
          clientCache.setState(nextState);
          if (nextEtag || !hadDoc) clientCache.setDocument(currentDocument, nextEtag);
          if (!hadDoc) void writeCachedMiniAppDocument(scopeKey, currentDocument, nextEtag).catch(() => undefined);
          void writeCachedMiniAppState(scopeKey, nextState).catch(() => undefined);
        }
        setStale(false);
        setError("");
        await inventoryPromise;
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          handleUnauthorized();
        } else if (cause instanceof ApiError && cause.status === 404 && selectedRef.current) {
          selectedRef.current = null;
          setSelectedId(null);
          dispatch({ type: "showMiniApps", appId: null });
          documentRef.current = null;
          stateRef.current = null;
          setDocumentData(null);
          setAppState(null);
          setStale(false);
          setError("");
        } else {
          setStale(Boolean(selectedRef.current ? documentRef.current : appsRef.current));
          setError(cause instanceof Error && cause.message ? cause.message : t("computer.miniApps.loadFailed"));
        }
      } finally {
        if (active) {
          setChecking(false);
          setLoading(false);
          timer = setTimeout(sync, MINI_APP_FALLBACK_POLL_MS);
        }
      }
    };

    void sync();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [selectedId, refreshKey, visible, dispatch, storageKey]);

  useMiniAppLiveSync({
    enabled: visible,
    onAppChanged: () => setRefreshKey((k) => k + 1),
    onDataChanged: (event) => {
      const next = applyMiniAppDataChanged(stateRef.current, event.datasetId, event.revision);
      if (!next) return;
      stateRef.current = next;
      setAppState(next);
      miniAppClientCache(storageKeyRef.current).setState(next);
      void writeCachedMiniAppState(storageKeyRef.current, next).catch(() => undefined);
    },
    onMissed: () => setRefreshKey((k) => k + 1),
  });

  const openApp = (id: string) => {
    setSortMode(false);
    setReorderError("");
    setUpdateApplyError("");
    setUpdateNotice(null);
    selectedRef.current = id;
    setSelectedId(id);
    dispatch({ type: "showMiniApps", appId: id });
    seedFromMemory(id);
    setError("");
    setStale(false);
  };

  const backToGrid = () => {
    setUpdateApplyError("");
    setUpdateNotice(null);
    selectedRef.current = null;
    setSelectedId(null);
    dispatch({ type: "showMiniApps", appId: null });
    documentRef.current = null;
    stateRef.current = null;
    setDocumentData(null);
    setAppState(null);
    setError("");
    setStale(false);
  };

  const revoked = () => {
    bootstrapPrefetcher.cancel();
    clearMiniAppClientCache(storageKeyRef.current);
    if (storageKeyRef.current !== null) clearMiniAppClientCache(null);
    void clearAllMiniAppPwaCache().catch(() => undefined);
    documentRef.current = null;
    stateRef.current = null;
    setDocumentData(null);
    setAppState(null);
    setError(t("computer.miniApps.accessEnded"));
  };

  const changed = () => {
    bootstrapPrefetcher.cancel();
    const activeId = selectedRef.current;
    if (activeId) {
      miniAppClientCache(storageKeyRef.current).invalidateApp(activeId);
      void invalidateCachedMiniAppInIdb(storageKeyRef.current, activeId).catch(() => undefined);
    }
    documentRef.current = null;
    stateRef.current = null;
    setDocumentData(null);
    setAppState(null);
    setFrameEpoch((k) => k + 1);
    setRefreshKey((k) => k + 1);
  };

  const refresh = () => {
    bootstrapPrefetcher.cancel();
    const activeId = selectedRef.current;
    if (activeId) {
      miniAppClientCache(storageKeyRef.current).invalidateApp(activeId);
      void invalidateCachedMiniAppInIdb(storageKeyRef.current, activeId).catch(() => undefined);
      setFrameEpoch((k) => k + 1);
    }
    setRefreshKey((k) => k + 1);
  };

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const onExtensionRefresh = useCallback(() => {
    refreshRef.current();
  }, []);
  const currentRunnerApp = selected ?? documentData?.app ?? null;
  const extensionHost = useMemo(() => ({
    app: currentRunnerApp,
    document: documentData,
    appState,
    storageKey,
    canRestore: false,
    onRefresh: onExtensionRefresh,
  }), [currentRunnerApp, documentData, appState, storageKey, onExtensionRefresh]);

  const checkAppUpdate = async (targetApp: MiniAppSummary) => {
    if (updateCheckingId === targetApp.id || updatingAppId === targetApp.id) return;
    const seq = ++updateCheckSeqRef.current;
    setUpdateCheckingId(targetApp.id);
    setUpdateApplyError("");
    setUpdateNotice((prev) => (prev?.appId === targetApp.id ? null : prev));
    try {
      const raw = await api<unknown>(`/api/mini-apps/${encodeURIComponent(targetApp.id)}/update`, {
        timeoutMs: 15_000,
      });
      if (!mountedRef.current || seq !== updateCheckSeqRef.current) return;
      const parsed = parseMiniAppUpdateInfo(raw);
      if (!parsed) throw new Error(t("computer.miniApps.update.checkFailed"));
      setUpdateByApp((prev) => ({ ...prev, [targetApp.id]: parsed }));
      if (parsed.status === "available") return;
      const message = parsed.status === "current"
        ? t("sidebar.update.upToDateOther", { name: miniAppDisplayName(targetApp) })
        : parsed.status === "custom"
          ? t("computer.miniApps.update.custom")
          : parsed.status === "incompatible"
            ? t("computer.miniApps.update.incompatible")
            : t("computer.miniApps.update.unavailable");
      setUpdateNotice({ appId: targetApp.id, tone: "neutral", message });
    } catch (cause) {
      if (!mountedRef.current || seq !== updateCheckSeqRef.current) return;
      const message = cause instanceof Error && cause.message
        ? cause.message
        : t("computer.miniApps.update.checkFailed");
      setUpdateNotice({ appId: targetApp.id, tone: "error", message });
    } finally {
      if (mountedRef.current && seq === updateCheckSeqRef.current) {
        setUpdateCheckingId(null);
      }
    }
  };

  const applyAppUpdate = async (targetApp: MiniAppSummary, candidate: MiniAppUpdateCandidate) => {
    if (updatingAppId === targetApp.id) return;
    const seq = ++updateApplySeqRef.current;
    setUpdatingAppId(targetApp.id);
    setUpdateApplyError("");
    const body: MiniAppUpdateApply = {
      appVersion: candidate.appVersion,
      sourceCommit: candidate.sourceCommit,
      expectedRevision: targetApp.revision,
      requestKey: createUpdateRequestKey(),
    };
    try {
      await api<{ app?: MiniAppSummary }>(`/api/mini-apps/${encodeURIComponent(targetApp.id)}/update`, {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 15_000,
      });
      if (!mountedRef.current || seq !== updateApplySeqRef.current) return;
      bootstrapPrefetcher.cancel(targetApp.id);
      miniAppClientCache(storageKeyRef.current).invalidateApp(targetApp.id);
      void invalidateCachedMiniAppInIdb(storageKeyRef.current, targetApp.id).catch(() => undefined);
      setUpdateByApp((prev) => ({
        ...prev,
        [targetApp.id]: {
          installedVersion: candidate.appVersion,
          status: "current",
          available: null,
        },
      }));
      setUpdateApplyError("");
      setUpdateNotice({
        appId: targetApp.id,
        tone: "neutral",
        message: t("settings.app.upToDateLine", { version: candidate.appVersion }),
      });
      documentRef.current = null;
      stateRef.current = null;
      setDocumentData(null);
      setAppState(null);
      setFrameEpoch((k) => k + 1);
      setRefreshKey((k) => k + 1);
    } catch (cause) {
      if (!mountedRef.current || seq !== updateApplySeqRef.current) return;
      setUpdateApplyError(
        cause instanceof Error && cause.message
          ? cause.message
          : t("computer.miniApps.update.failed"),
      );
    } finally {
      if (mountedRef.current && seq === updateApplySeqRef.current) {
        setUpdatingAppId(null);
      }
    }
  };

  useEffect(() => window.ogb?.onMiniAppReload?.(() => {
    if (!visibleRef.current || !viewRef.current || viewRef.current.closest("[hidden]")) return;
    refreshRef.current();
  }), []);

  const commitOrder = async (orderedIds: string[], focusAppId: string) => {
    if (!apps || reorderingId !== null) return;
    const previousApps = apps;
    const optimistic = applyMiniAppOrder(apps, orderedIds);
    appsRef.current = optimistic;
    withMiniAppMove(() => setApps(optimistic));
    setReorderError("");
    setReorderingId(focusAppId);
    try {
      const res = await api<InventoryResponse>("/api/mini-apps/order", {
        method: "PUT",
        body: JSON.stringify({ appIds: orderedIds }),
        timeoutMs: 10_000,
      });
      if (!mountedRef.current) return;
      if (Array.isArray(res?.apps)) {
        const nextActive = res.apps.filter((entry) => entry.status === "active");
        appsRef.current = nextActive;
        setApps(nextActive);
      }
    } catch {
      if (!mountedRef.current) return;
      appsRef.current = previousApps;
      setApps(previousApps);
      setReorderError(t("computer.miniApps.pwa.reorderFailed"));
    } finally {
      if (mountedRef.current) setReorderingId(null);
    }
  };

  const pinToTop = async (appId: string) => {
    if (!apps || reorderingId !== null) return;
    const activeIds = apps.map((entry) => entry.id);
    if (activeIds[0] === appId) return;
    await commitOrder([appId, ...activeIds.filter((id) => id !== appId)], appId);
  };

  const moveByOffset = (appId: string, delta: -1 | 1) => {
    if (!apps || reorderingId !== null) return;
    const activeIds = apps.map((entry) => entry.id);
    const nextIds = reorderMiniAppByOffset(activeIds, appId, delta);
    if (!nextIds) return;
    void commitOrder(nextIds, appId);
  };

  const activeIds = apps?.map((entry) => entry.id) ?? [];
  const { draggingId, dropTarget, dragPreview, startPress, consumeSuppressedClick } = useMiniAppLongPressReorder({
    appIds: activeIds,
    enabled: sortMode && reorderingId === null && (apps?.length ?? 0) > 1,
    tabListRef: gridRef,
    onReorder: (orderedIds) => {
      if (orderedIds[0]) void commitOrder(orderedIds, orderedIds[0]);
    },
  });
  const draggedApp = draggingId ? apps?.find((app) => app.id === draggingId) ?? null : null;

  if (selectedId) {
    const currentSummary = selected ?? documentData?.app ?? null;
    const title = currentSummary ? miniAppDisplayName(currentSummary) : t("computer.miniApps.heading");
    const hongguo = isHongguoApp(selected, documentData);
    const nativeFallbackDashboard = isNativeFallbackDashboard(selected, documentData);
    const isArchived = archivedApp(selected, documentData, appState);
    const runnable = canRunFrame && !isArchived;
    const switcherItems: SidebarMenuItem[] = [
      ...(apps ?? []).map((app) => ({
        key: app.id,
        label: miniAppDisplayName(app),
        icon: <MiniAppIcon kind={iconKindForApp(app)} app={app} />,
        active: app.id === selectedId,
        checked: app.id === selectedId,
        onSelect: () => {
          if (app.id !== selectedId) openApp(app.id);
        },
      })),
      {
        key: "__back_to_grid__",
        label: t("computer.miniApps.pwa.back"),
        icon: <ArrowLeft size={16} className="rtl:-scale-x-100" />,
        separatorBefore: true,
        onSelect: backToGrid,
      },
    ];

    const activeUpdateInfo = currentSummary ? updateByApp[currentSummary.id] ?? null : null;

    return (
      <MiniAppExtensionsProvider registry={pwaExtensionRegistry} host={extensionHost}>
        <main ref={viewRef} data-testid="pwa-mini-apps-view" data-view="runner" data-mini-app-surface="true" className="@container/mini-apps flex h-full min-h-0 min-w-0 flex-1 flex-col bg-app">
          <header className={RUNNER_HEADER_CLASS}>
            <button
              type="button"
              data-pwa-mini-app-back=""
              onClick={backToGrid}
              aria-label={t("computer.miniApps.pwa.back")}
              title={t("computer.miniApps.pwa.back")}
              className="flex size-11 shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              <ArrowLeft size={18} aria-hidden="true" className="rtl:-scale-x-100" />
            </button>

            <div className="flex min-w-0 flex-1 justify-center">
              <SidebarPopoverMenu
                items={switcherItems}
                ariaLabel={t("computer.miniApps.chooseApp")}
                triggerLabel={title}
                triggerClassName="inline-flex min-h-11 max-w-full min-w-0 items-center justify-center rounded-xl px-2.5 hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus"
                renderTrigger={() => (
                  <span className="inline-flex min-w-0 max-w-full items-center gap-2">
                    {currentSummary && <MiniAppIcon kind={iconKindForApp(currentSummary)} app={currentSummary} />}
                    <span className="min-w-0 truncate text-[17px] font-semibold text-ink">{title}</span>
                    <ChevronDown size={15} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                  </span>
                )}
              />
            </div>

            {currentSummary && !isArchived && (
              <PwaMiniAppUpdateButton
                checking={updateCheckingId === currentSummary.id}
                updating={updatingAppId === currentSummary.id}
                hasUpdate={activeUpdateInfo?.status === "available"}
                onCheck={() => void checkAppUpdate(currentSummary)}
              />
            )}

            <button
              type="button"
              data-pwa-mini-app-refresh=""
              disabled={checking}
              onClick={refresh}
              aria-label={t("computer.miniApps.refresh")}
              title={t("computer.miniApps.refresh")}
              className="flex size-11 shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
            >
              <RotateCw size={17} aria-hidden="true" className={checking ? "animate-spin motion-reduce:animate-none" : undefined} />
            </button>
          </header>

          <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-row overflow-hidden">
            <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
              {currentSummary && !isArchived && (
                <PwaMiniAppUpdateBanner
                  app={currentSummary}
                  updateInfo={activeUpdateInfo}
                  updating={updatingAppId === currentSummary.id}
                  applyError={updateApplyError}
                  notice={updateNotice}
                  onApply={() => {
                    if (activeUpdateInfo?.status === "available" && activeUpdateInfo.available) {
                      void applyAppUpdate(currentSummary, activeUpdateInfo.available);
                    }
                  }}
                  onDismissToast={() => {
                    setUpdateApplyError("");
                    setUpdateByApp((prev) => {
                      const next = { ...prev };
                      delete next[currentSummary.id];
                      return next;
                    });
                  }}
                  onDismissNotice={() => setUpdateNotice(null)}
                />
              )}
              {stale && (
                <p role="status" className="mx-4 mt-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">
                  {t("computer.miniApps.stale")}
                </p>
              )}
              {error && (
                <div role="alert" className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
                  <span>{error}</span>
                  <button
                    type="button"
                    onClick={refresh}
                    className="shrink-0 rounded-md bg-control px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover"
                  >
                    {t("computer.miniApps.preview.retry")}
                  </button>
                </div>
              )}
              {runnable && documentData && appState ? (
                hongguo ? (
                  <HongguoView
                    key={JSON.stringify([storageKey, documentData.app.id, documentData.app.revision])}
                    document={documentData}
                    state={appState}
                    storageKey={storageKey}
                    refreshKey={refreshKey}
                    onRevoked={revoked}
                    onChanged={changed}
                  />
                ) : nativeFallbackDashboard ? (
                  <MiniAppDashboard
                    key={`${documentData.app.id}:${documentData.app.revision}:${frameEpoch}`}
                    document={documentData}
                    state={appState}
                    refreshKey={refreshKey}
                    onRevoked={revoked}
                    onChanged={changed}
                  />
                ) : (
                  <MiniAppFrame
                    key={`${documentData.app.id}:${frameEpoch}`}
                    document={documentData}
                    state={appState}
                    storageKey={storageKey}
                    onRevoked={revoked}
                    onChanged={changed}
                    refreshKey={refreshKey}
                  />
                )
              ) : (documentData || appState || selected?.status === "archived") && isArchived && !error ? (
                <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">
                  {t("computer.miniApps.archivedContent")}
                </p>
              ) : (documentData || selected) && !canRunFrame && !error ? (
                <p role="status" className="mx-4 mt-4 rounded-lg bg-inset px-3 py-3 text-[13px] text-ink-secondary">
                  {t("computer.miniApps.desktopRequired")}
                </p>
              ) : !error ? (
                <p role="status" className="flex items-center gap-2 px-4 py-8 text-[13px] text-ink-secondary">
                  <Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  <span>{t("computer.miniApps.opening")}</span>
                </p>
              ) : null}
            </div>
          </div>
        </main>
      </MiniAppExtensionsProvider>
    );
  }

  return (
    <main ref={viewRef} data-testid="pwa-mini-apps-view" data-view="grid" data-mini-app-surface="true" className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-app">
      <header className={GRID_HEADER_CLASS}>
        <h1 className="min-w-0 truncate text-[17px] font-semibold text-ink">{t("sidebar.nav.miniApps")}</h1>
        <div className="flex shrink-0 items-center gap-1">
          {apps && apps.length > 1 && (
            <button
              type="button"
              data-pwa-mini-apps-sort=""
              aria-pressed={sortMode}
              onClick={() => setSortMode((current) => !current)}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-xl px-2.5 text-[13px] font-medium text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
            >
              {sortMode ? <Check size={15} aria-hidden="true" /> : <ArrowUpDown size={15} aria-hidden="true" />}
              <span>{t(sortMode ? "computer.miniApps.pwa.done" : "computer.miniApps.pwa.sort")}</span>
            </button>
          )}
          <button
            type="button"
            data-pwa-mini-apps-refresh=""
            disabled={checking}
            onClick={refresh}
            aria-label={t("computer.miniApps.refresh")}
            title={t("computer.miniApps.refresh")}
            className="flex size-11 shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
          >
            <RotateCw size={17} aria-hidden="true" className={checking ? "animate-spin motion-reduce:animate-none" : undefined} />
          </button>
        </div>
      </header>

      <div data-pwa-scroll-container="" className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4">
        {stale && (
          <p role="status" className="mb-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">
            {t("computer.miniApps.stale")}
          </p>
        )}
        {reorderError && (
          <p role="alert" className="mb-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {reorderError}
          </p>
        )}
        {error && (
          <div role="alert" className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">
            <span>{error}</span>
            <button
              type="button"
              onClick={refresh}
              className="shrink-0 rounded-md bg-control px-2.5 py-1 text-[12px] font-medium text-ink hover:bg-raised-hover"
            >
              {t("computer.miniApps.preview.retry")}
            </button>
          </div>
        )}

        {loading && apps === null ? (
          <p role="status" className="flex items-center gap-2 py-8 text-[13px] text-ink-secondary">
            <Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span>{t("computer.miniApps.loading")}</span>
          </p>
        ) : apps && apps.length === 0 ? (
          <div data-pwa-mini-apps-empty="" className="mx-auto mt-10 max-w-sm rounded-xl border border-hairline bg-card px-5 py-6 text-center">
            <p className="text-[17px] font-semibold text-ink">{t("computer.miniApps.pwa.emptyTitle")}</p>
            <p className="mt-1.5 text-[13px] text-ink-secondary">{t("computer.miniApps.pwa.emptyBody")}</p>
          </div>
        ) : apps ? (
          <div ref={gridRef} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {apps.map((app, index) => {
              const title = miniAppDisplayName(app);
              const isPinnedFirst = index === 0;
              const isDragging = draggingId === app.id;
              const drop = dropTarget?.id === app.id && !isDragging ? dropTarget.place : null;
              return (
                <div
                  key={app.id}
                  data-pwa-mini-app-card={app.id}
                  data-mini-app-item={app.id}
                  data-mini-app-dragging={isDragging ? "true" : undefined}
                  data-mini-app-drop={drop ?? undefined}
                  className={cn(
                    "group relative flex flex-col rounded-xl border border-hairline bg-card transition-[opacity,transform,border-color] duration-150 ease-out motion-reduce:transition-none",
                    isDragging && "opacity-40 scale-[0.985] motion-reduce:scale-100",
                    drop ? "border-accent/60" : "hover:border-edge",
                  )}
                >
                  <MiniAppDropLine place={drop} />
                  <button
                    type="button"
                    data-pwa-mini-app-open={app.id}
                    draggable={false}
                    onDragStart={(event) => event.preventDefault()}
                    onPointerEnter={sortMode ? undefined : () => bootstrapPrefetcher.warm(app.id)}
                    onPointerDown={sortMode ? (event) => startPress(app.id, event) : () => bootstrapPrefetcher.warm(app.id)}
                    onClick={() => {
                      if (consumeSuppressedClick()) return;
                      if (!sortMode) openApp(app.id);
                    }}
                    className={`flex min-h-[44px] flex-1 flex-col items-start gap-2.5 rounded-xl p-3.5 text-start transition-colors motion-reduce:transition-none active:bg-raised focus-visible:outline-2 focus-visible:outline-focus ${sortMode ? "cursor-grab select-none pe-10 touch:pe-12" : !isPinnedFirst && apps.length > 1 ? "pe-10 touch:pe-12" : ""}`}
                  >
                    <MiniAppIcon kind={iconKindForApp(app)} app={app} launcher />
                    <span className="line-clamp-2 w-full text-[14px] font-medium leading-5 text-ink">{title}</span>
                    <span className="w-full truncate text-[11px] font-normal text-ink-secondary">{appTypeLabel(app)}</span>
                  </button>

                  {!sortMode && apps.length > 1 && !isPinnedFirst && (
                    <button
                      type="button"
                      data-pwa-mini-app-pin={app.id}
                      disabled={reorderingId !== null}
                      onClick={() => void pinToTop(app.id)}
                      aria-label={`${t("computer.miniApps.pwa.pinToTop")}: ${title}`}
                      title={t("computer.miniApps.pwa.pinToTop")}
                      className="absolute end-1.5 top-1.5 flex size-9 touch:size-11 items-center justify-center rounded-lg text-ink-secondary opacity-0 transition-opacity motion-reduce:transition-none hover:bg-raised hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-focus group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100 disabled:opacity-40"
                    >
                      <Pin size={15} aria-hidden="true" />
                    </button>
                  )}

                  {sortMode && (
                    <div className="absolute end-1.5 top-1.5 flex flex-col gap-1">
                      <button
                        type="button"
                        data-pwa-mini-app-move-up={app.id}
                        disabled={reorderingId !== null || index === 0}
                        onClick={() => moveByOffset(app.id, -1)}
                        aria-label={`${t("computer.miniApps.pwa.moveUp")}: ${title}`}
                        title={t("computer.miniApps.pwa.moveUp")}
                        className="flex size-9 touch:size-11 items-center justify-center rounded-lg border border-hairline bg-app text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-35"
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-pwa-mini-app-move-down={app.id}
                        disabled={reorderingId !== null || index === apps.length - 1}
                        onClick={() => moveByOffset(app.id, 1)}
                        aria-label={`${t("computer.miniApps.pwa.moveDown")}: ${title}`}
                        title={t("computer.miniApps.pwa.moveDown")}
                        className="flex size-9 touch:size-11 items-center justify-center rounded-lg border border-hairline bg-app text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-35"
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
      <MiniAppDragOverlay
        preview={dragPreview}
        app={draggedApp}
        variant="card"
        subtitle={draggedApp ? appTypeLabel(draggedApp) : undefined}
      />
    </main>
  );
}
