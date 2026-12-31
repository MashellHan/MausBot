import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { t } from "@/lib/i18n";
import { usePageVisible } from "@/lib/page-visible";
import { randomUuid } from "@/lib/random-uuid";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, ApiError } from "@/state/store";
import { LEGACY_MINI_APP_IDS } from "../../../shared/mini-app-release-packages";
import type { DefaultMiniAppKind, MiniAppArchive, MiniAppDefaultsResult, MiniAppDocument,
  MiniAppMutationResult, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import bookkeepingHtml from "../../../docs/examples/mini-apps/bookkeeping/index.html?raw";
import agentTeamHtml from "../../../docs/examples/mini-apps/agent-team/index.html?raw";
import { revealSelectedTab } from "../computer-panel-tabs";
import { ensureMiniAppDefaults } from "./MiniAppDefaultsBootstrap";
import { iconKindForApp } from "./MiniAppIcon";
import { MiniAppLibraryPopover } from "./MiniAppLibraryPopover";
import { MiniAppContent, MiniAppsEmptyState, MiniAppsHeader } from "./MiniAppsPanelViews";
import { MiniAppUpdateToast } from "./MiniAppUpdateToast";
import { forgetHongguoHome } from "./HongguoView";
import { miniAppDisplayName } from "./mini-app-display";
import { parseMiniAppUpdateInfo, rememberDismissedUpdateVersion } from "./mini-app-update";
import { isLocalDesktopMiniAppOwner, miniAppNativeFrameGuard } from "./native-frame-guard";
import { applyMiniAppOrder, withMiniAppMove } from "./mini-app-reorder";
import { applyMiniAppDataChanged, MINI_APP_FALLBACK_POLL_MS, shouldCheckMiniAppUpdate, useMiniAppLiveSync } from "./mini-app-live-sync";
import { clearMiniAppClientCache, miniAppClientCache, MiniAppClientCache } from "./mini-app-client-cache";
import { readPinnedMiniApp, togglePinnedMiniApp, useBotPinnedMiniAppSelection, usePinnedMiniApp, type MiniAppsBotContext } from "./mini-app-bot-pin";
import { RELEASE_REQUEST_TIMEOUT_MS, useMiniAppUpdateRecovery } from "./useMiniAppUpdateRecovery";
import { MiniAppExtensionsProvider, MiniAppFrameDrawerSlot } from "./extensions";

const REFRESH_MS = MINI_APP_FALLBACK_POLL_MS;
const INITIAL_LOAD_RETRY_MS = 2_000;
const DEFAULT_BAR_COLLAPSED_KEY = "omb-mini-apps-bar-collapsed";
type Inventory = { apps: MiniAppSummary[] };

function ignoreMiniAppStorageWrite(): void { /* QuotaExceededError or private-mode storage denial keeps preference in memory. */ }
function savedApp(key: string): string | null { try { return localStorage.getItem(key); } catch { return null; } }
function rememberApp(key: string | null, id: string): void { if (!key) return; try { localStorage.setItem(key, id); } catch { ignoreMiniAppStorageWrite(); } }
function barKey(storageKey: string | null): string { return storageKey ? `${storageKey}:bar-collapsed` : DEFAULT_BAR_COLLAPSED_KEY; }
function savedBarCollapsed(storageKey: string | null): boolean { try { const raw = (storageKey ? localStorage.getItem(barKey(storageKey)) : null) ?? localStorage.getItem(DEFAULT_BAR_COLLAPSED_KEY); return raw === "1" || raw === "true"; } catch { return false; } }
function rememberBarCollapsed(storageKey: string | null, collapsed: boolean): void {
  const value = collapsed ? "1" : "0";
  try { localStorage.setItem(DEFAULT_BAR_COLLAPSED_KEY, value); if (storageKey) localStorage.setItem(barKey(storageKey), value); } catch { ignoreMiniAppStorageWrite(); }
}
function changedState(left: MiniAppState | null, right: MiniAppState): boolean {
  return !left || left.appId !== right.appId || left.revision !== right.revision || left.templateVersion !== right.templateVersion || left.status !== right.status
    || left.data.length !== right.data.length || right.data.some((entry, index) => entry.datasetId !== left.data[index]?.datasetId || entry.revision !== left.data[index]?.revision);
}

export function MiniAppsPanel({ requestedApp, bot }: { requestedApp?: { id: string; nonce: number }; bot?: MiniAppsBotContext } = {}) {
  const pinnedAppId = usePinnedMiniApp(bot?.id);
  const owner = useOwnerOrAdmin();
  const nativeGuard = miniAppNativeFrameGuard();
  const visible = usePageVisible();
  const localOwnerPage = isLocalDesktopMiniAppOwner();
  const [apps, setApps] = useState<MiniAppSummary[] | null>(null);
  const [inventory, setInventory] = useState<MiniAppSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [storageKey, setStorageKey] = useState<string | null>(null);
  const [environmentResolved, setEnvironmentResolved] = useState(false);
  const [barCollapsed, setBarCollapsed] = useState(() => savedBarCollapsed(null));
  const [document, setDocument] = useState<MiniAppDocument | null>(null);
  const [appState, setAppState] = useState<MiniAppState | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryFocus, setLibraryFocus] = useState<DefaultMiniAppKind | null>(null);
  const [defaultIssues, setDefaultIssues] = useState<MiniAppDefaultsResult["issues"]>([]);
  const [defaultsReady, setDefaultsReady] = useState(() => !localOwnerPage);
  const [defaultsError, setDefaultsError] = useState("");
  const [busyKind, setBusyKind] = useState<DefaultMiniAppKind | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [frameEpochByApp, setFrameEpochByApp] = useState<Record<string, number>>({});
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pipOpen, setPipOpen] = useState(false);
  const [historyStack, setHistoryStack] = useState<string[]>([]);
  const [inAppGoBack, setInAppGoBack] = useState<(() => void) | null>(null);
  const dailyXUrlRef = useRef<string | undefined>(undefined);
  const documentRef = useRef(document);
  const stateRef = useRef(appState);
  const inventoryRef = useRef(inventory);
  const selectedRef = useRef(selectedId);
  const storageKeyRef = useRef(storageKey);
  const environmentResolvedRef = useRef(environmentResolved);
  const ownerRef = useRef(owner);
  const panelRef = useRef<HTMLDivElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<string | null>(null);
  const defaultsStarted = useRef(false);
  const restored = useRef(false);
  const openedRequest = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const manualRefreshRef = useRef(false);
  const updateCheckSeqRef = useRef(0);
  const updateCheckedAtRef = useRef<Record<string, { at: number; revision: number }>>({});
  const mutationEpochRef = useRef(0);
  const panelDocCacheRef = useRef<MiniAppClientCache | null>(null);
  if (!panelDocCacheRef.current) panelDocCacheRef.current = new MiniAppClientCache();
  documentRef.current = document;
  stateRef.current = appState;
  inventoryRef.current = inventory;
  selectedRef.current = selectedId;
  storageKeyRef.current = storageKey;
  environmentResolvedRef.current = environmentResolved;
  ownerRef.current = owner;
  const selected = apps?.find((app) => app.id === selectedId) ?? null;
  const currentHead = !!document && !!appState && !!selected && document.app.status === "active" && appState.status === "active"
    && appState.appId === document.app.id && appState.revision === document.app.revision
    && selected.id === document.app.id && selected.revision === document.app.revision
    && selected.templateVersion === document.app.templateVersion && appState.templateVersion === document.app.templateVersion;
  const previousReleaseTemplate = currentHead && !stale && owner === true && nativeGuard
    && window.ogb?.app?.ownPage === true && window.ogb?.remoteClient?.active !== true
    ? document.app.release?.previousTemplateVersion : undefined;
  const legacyMojoActive = apps?.some((app) => app.id === LEGACY_MINI_APP_IDS.mojo && iconKindForApp(app) === "mojo");
  const archived = owner === true && nativeGuard && localOwnerPage ? inventory?.find((app) => {
    const kind = iconKindForApp(app);
    return app.status === "archived" && kind !== null && !(legacyMojoActive && kind === "mojo");
  }) : undefined;
  const archivedKind = archived ? iconKindForApp(archived) : null;

  const updateInventoryEntry = (nextApp: MiniAppSummary) => {
    inventoryRef.current = inventoryRef.current?.map((entry) => entry.id === nextApp.id ? nextApp : entry) ?? null;
    setInventory((current) => current?.map((entry) => entry.id === nextApp.id ? nextApp : entry) ?? null);
    setApps((current) => {
      if (!current) return null;
      const mapped = current.map((entry) => entry.id === nextApp.id ? nextApp : entry);
      return mapped.filter((entry) => entry.status === "active");
    });
  };

  const {
    updateByApp, setUpdateByApp, toast, setToast, updatingAppId, updateSource, updateError, setUpdateError,
    updateCheckError, setUpdateCheckError, rollbackNotice, setRollbackNotice, finishPendingRecovery, pauseRecovery,
    resumeRecovery, applyPromotedUiState, reconcileInventory, isStaleStateRead, reconcileFetchedDocument,
    handleRuntimeReady, restorePreviousRelease, performUpdate,
  } = useMiniAppUpdateRecovery({
    owner, nativeGuard, environmentResolved, storageKey, selected, document, inventory, busyKind, previousReleaseTemplate,
    mountedRef, ownerRef, storageKeyRef, environmentResolvedRef, selectedRef, documentRef, stateRef,
    focusAfterRef: focusAfter, mutationEpochRef, updateCheckSeqRef, updateInventoryEntry,
    setDocument, setAppState, setStale, setError, setLibraryOpen, setFrameEpochByApp, setRefreshKey,
  });
  const selectedUpdate = selected ? (updateByApp[selected.id] ?? null) : null;

  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    if (target === "selected" && barCollapsed) {
      focusAfter.current = null;
      return;
    }
    const element = target === "selected"
      ? [...panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []].find((tab) => tab.dataset.appId === selectedId)
      : target === "all"
        ? panelRef.current?.querySelector<HTMLButtonElement>("[data-mini-app-all], [data-mini-apps-empty-open]")
        : target === "add" ? panelRef.current?.querySelector<HTMLButtonElement>("[data-mini-app-add]") : null;
    if (!element) return;
    element.focus();
    if (target === "selected" && tabListRef.current) revealSelectedTab(tabListRef.current);
    else element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    focusAfter.current = null;
  }, [apps, selectedId, libraryOpen, barCollapsed]);

  useLayoutEffect(() => {
    if (barCollapsed) return;
    const row = tabListRef.current;
    if (!row) return;
    revealSelectedTab(row);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => revealSelectedTab(row));
    observer.observe(row);
    return () => observer.disconnect();
  }, [selectedId, apps?.length, barCollapsed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    void api<{ environmentId?: string }>("/.well-known/openmausbot/environment", { timeoutMs: 5_000 }).then((environment) => {
      if (active && typeof environment.environmentId === "string" && environment.environmentId) {
        const nextKey = `omb-mini-app:${environment.environmentId}`;
        setStorageKey(nextKey);
        setBarCollapsed(savedBarCollapsed(nextKey));
      }
    }).catch(() => {}).finally(() => {
      if (active) setEnvironmentResolved(true);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!storageKey || !apps || restored.current) return;
    restored.current = true;
    if (requestedApp && apps.some((app) => app.id === requestedApp.id)) {
      rememberApp(storageKey, requestedApp.id);
      return;
    }
    const preferred = readPinnedMiniApp(bot?.id);
    const saved = savedApp(storageKey);
    const initial = preferred && apps.some((app) => app.id === preferred) ? preferred
      : saved && apps.some((app) => app.id === saved) ? saved : null;
    if (initial && initial !== selectedRef.current) {
      setSelectedId(initial);
      setDocument(null);
      setAppState(null);
      setError("");
      setStale(false);
    }
  }, [storageKey, apps, requestedApp, bot?.id]);

  useEffect(() => {
    if (!requestedApp || !apps?.some((app) => app.id === requestedApp.id) || openedRequest.current === requestedApp.nonce) return;
    openedRequest.current = requestedApp.nonce;
    focusAfter.current = "selected";
    rememberApp(storageKey, requestedApp.id);
    if (requestedApp.id === selectedRef.current) return;
    setSelectedId(requestedApp.id);
    setDocument(null);
    setAppState(null);
    setError("");
    setStale(false);
  }, [requestedApp, apps, storageKey]);

  useEffect(() => {
    if (!visible || !nativeGuard || owner !== true || !localOwnerPage || defaultsStarted.current) return;
    defaultsStarted.current = true;
    let settled = false;
    let active = true;
    setLoading(true);
    void ensureMiniAppDefaults().then((result) => {
      if (!active) return;
      setDefaultIssues(result.issues);
      setDefaultsError("");
      setDefaultsReady(true);
    }).catch((cause: unknown) => {
      if (!active) return;
      setDefaultsError(cause instanceof Error ? cause.message : t("computer.miniApps.loadFailed"));
      setDefaultsReady(true);
    }).finally(() => { settled = true; if (active) setLoading(false); });
    return () => { active = false; if (!settled) defaultsStarted.current = false; };
  }, [visible, nativeGuard, owner, localOwnerPage]);

  useEffect(() => {
    if (!visible || owner === null || (owner === true && nativeGuard && localOwnerPage && !defaultsReady)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const sync = async () => {
      const isManualCheck = manualRefreshRef.current;
      const startMutationEpoch = mutationEpochRef.current;
      let readingInventory = true;
      let initialLoadRetry = false;
      setChecking(true);
      if (!apps) setLoading(true);
      try {
        const inventory = await api<Inventory>("/api/mini-apps", { background: true, signal: controller.signal, timeoutMs: 10_000 });
        if (!active || !Array.isArray(inventory.apps)) return;
        readingInventory = false;
        if (startMutationEpoch !== mutationEpochRef.current) return;
        if (ownerRef.current === true) resumeRecovery();
        const { staleAppIds, promotedApps } = reconcileInventory(inventory.apps);
        applyPromotedUiState(promotedApps);
        const mergedInventory = staleAppIds.size === 0 || !inventoryRef.current
          ? inventory.apps
          : inventory.apps.map((entry) => {
              if (!staleAppIds.has(entry.id)) return entry;
              const existing = inventoryRef.current?.find((item) => item.id === entry.id);
              return existing && existing.revision > entry.revision ? existing : entry;
            });
        inventoryRef.current = mergedInventory;
        setInventory(mergedInventory);
        const activeApps = mergedInventory.filter((app) => app.status === "active");
        const activeEl = window.document.activeElement;
        const focusedTab = activeEl instanceof HTMLElement && tabListRef.current?.contains(activeEl)
          ? activeEl.closest<HTMLElement>('[role="tab"]')
          : null;
        const focusedTabRemoved = Boolean(focusedTab) && !activeApps.some((app) => app.id === focusedTab?.dataset.appId);
        const target = selectedRef.current && activeApps.some((app) => app.id === selectedRef.current) ? selectedRef.current
          : activeApps[0]?.id ?? null;
        if (focusedTabRemoved) {
          focusAfter.current = target ? "selected" : "all";
        }
        if (target !== selectedRef.current) {
          setApps(activeApps);
          if (selectedRef.current) forgetHongguoHome(storageKey, selectedRef.current);
          setSelectedId(target);
          setDocument(null);
          setAppState(null);
          setError("");
          setUpdateCheckError("");
          return;
        }
        if (!target) {
          setApps(activeApps);
          setDocument(null);
          setAppState(null);
          setStale(false);
          setError("");
          setUpdateCheckError("");
          return;
        }
        if (staleAppIds.has(target)) {
          setApps(activeApps);
          return;
        }
        const currentDocument = documentRef.current;
        const listed = activeApps.find((app) => app.id === target)!;
        const lostHongguoGrant = currentDocument?.app.nativeIdentity === "hongguo" && (listed.nativeIdentity !== "hongguo" || listed.nativeKind !== "hongguo");
        if (lostHongguoGrant) {
          forgetHongguoHome(storageKey, target);
          setApps(activeApps);
        }
        const grantChanged = (currentDocument?.app.dashboard?.kind ?? null) !== (listed.dashboard?.kind ?? null)
          || (currentDocument?.app.dashboard?.renderer ?? null) !== (listed.dashboard?.renderer ?? null)
          || (currentDocument?.app.dashboardIdentity ?? null) !== (listed.dashboardIdentity ?? null)
          || (currentDocument?.app.nativeKind ?? null) !== (listed.nativeKind ?? null)
          || (currentDocument?.app.nativeIdentity ?? null) !== (listed.nativeIdentity ?? null)
          || (currentDocument?.app.responsibleBotId ?? null) !== (listed.responsibleBotId ?? null)
          || JSON.stringify(currentDocument?.app.capabilities ?? []) !== JSON.stringify(listed.capabilities ?? []);
        const clientCache = panelDocCacheRef.current!;
        const cachedDoc = grantChanged ? null : clientCache.getDocument(target, listed.revision, listed.templateVersion);
        const needDocFetch = !cachedDoc && (!currentDocument || currentDocument.app.id !== target
          || currentDocument.app.revision !== listed.revision || currentDocument.app.templateVersion !== listed.templateVersion || grantChanged);
        const statePromise = api<MiniAppState>(`/api/mini-apps/${encodeURIComponent(target)}/state`, { background: true, signal: controller.signal, timeoutMs: 10_000 });
        const docPromise = needDocFetch
          ? api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(target)}`, { background: true, signal: controller.signal, timeoutMs: 10_000 })
          : null;
        let [nextState, fetchedDoc] = await Promise.all([statePromise, docPromise ?? Promise.resolve<MiniAppDocument | null>(null)]);
        if (!active || target !== selectedRef.current || startMutationEpoch !== mutationEpochRef.current) return;
        if (isStaleStateRead(target, nextState)) {
          setApps(activeApps);
          return;
        }
        const docMissingOrMismatched = !currentDocument || currentDocument.app.id !== target
          || currentDocument.app.revision !== nextState.revision
          || currentDocument.app.templateVersion !== nextState.templateVersion
          || grantChanged;
        if (changedState(stateRef.current, nextState) || docMissingOrMismatched) {
          if (docMissingOrMismatched) {
            let nextDocument = fetchedDoc && fetchedDoc.app.revision === nextState.revision && fetchedDoc.app.templateVersion === nextState.templateVersion
              ? fetchedDoc
              : cachedDoc && cachedDoc.app.revision === nextState.revision && cachedDoc.app.templateVersion === nextState.templateVersion
                ? cachedDoc
                : null;
            if (!nextDocument) {
              nextDocument = await api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(target)}`, { background: true, signal: controller.signal, timeoutMs: 10_000 });
            }
            if (!active || target !== selectedRef.current || startMutationEpoch !== mutationEpochRef.current) return;
            if (nextDocument.app.revision !== nextState.revision || nextDocument.app.templateVersion !== nextState.templateVersion) {
              const [retriedState, retriedDoc] = await Promise.all([
                api<MiniAppState>(`/api/mini-apps/${encodeURIComponent(target)}/state`, { background: true, signal: controller.signal, timeoutMs: 10_000 }),
                api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(target)}`, { background: true, signal: controller.signal, timeoutMs: 10_000 }),
              ]);
              if (!active || target !== selectedRef.current || startMutationEpoch !== mutationEpochRef.current) return;
              if (isStaleStateRead(target, retriedState)) {
                setApps(activeApps);
                return;
              }
              if (retriedDoc.app.revision !== retriedState.revision || retriedDoc.app.templateVersion !== retriedState.templateVersion) {
                throw new Error(t("computer.miniApps.changedDuringRead"));
              }
              nextState = retriedState;
              nextDocument = retriedDoc;
            }
            clientCache.setDocument(nextDocument);
            const docReconcile = reconcileFetchedDocument(target, nextDocument.app);
            if (docReconcile === "stale") {
              setApps(activeApps);
              return;
            }
            const promotedDuringDocRead = docReconcile === "promoted";
            if (lostHongguoGrant || currentDocument?.app.nativeIdentity === "hongguo"
              && (nextDocument.app.nativeIdentity !== "hongguo" || nextDocument.app.nativeKind !== "hongguo")) forgetHongguoHome(storageKey, target);
            if (promotedApps.has(target) || promotedDuringDocRead) {
              setFrameEpochByApp((prev) => ({ ...prev, [target]: (prev[target] ?? 0) + 1 }));
            }
            documentRef.current = nextDocument;
            setDocument(nextDocument);
          }
          stateRef.current = nextState;
          setAppState(nextState);
        }
        setApps(activeApps);
        setStale(false);
        setError("");
        const prevCheck = updateCheckedAtRef.current[target];
        const checkDue = shouldCheckMiniAppUpdate(prevCheck?.revision === listed.revision ? prevCheck.at : undefined, Date.now(), isManualCheck);
        if (owner === true && nativeGuard && localOwnerPage && listed.status === "active" && checkDue) {
          const checkSeq = ++updateCheckSeqRef.current;
          try {
            const rawUpdate = await api<unknown>(`/api/mini-apps/${encodeURIComponent(target)}/update`, {
              background: true, signal: controller.signal, timeoutMs: RELEASE_REQUEST_TIMEOUT_MS,
            });
            if (!active || controller.signal.aborted || target !== selectedRef.current || checkSeq !== updateCheckSeqRef.current) return;
            const parsed = parseMiniAppUpdateInfo(rawUpdate);
            if (!parsed) throw new Error(t("computer.miniApps.update.checkFailed"));
            updateCheckedAtRef.current[target] = { at: Date.now(), revision: listed.revision };
            setUpdateByApp((prev) => ({ ...prev, [target]: parsed }));
            if (parsed.status !== "available") {
              setToast((prev) => prev?.appId === target ? null : prev);
              setUpdateError("");
            }
            if (parsed.status === "unavailable") {
              setUpdateCheckError(isManualCheck ? t("computer.miniApps.update.unavailable") : "");
            } else {
              setUpdateCheckError("");
            }
          } catch (updateCause) {
            if (!active || controller.signal.aborted || target !== selectedRef.current) return;
            if (isManualCheck) {
              setUpdateCheckError(updateCause instanceof Error && updateCause.message
                ? updateCause.message
                : t("computer.miniApps.update.checkFailed"));
            }
          }
        }
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          panelDocCacheRef.current?.clear();
          clearMiniAppClientCache(storageKey);
          pauseRecovery();
          forgetHongguoHome(storageKey, readingInventory ? undefined : selectedRef.current ?? undefined);
          documentRef.current = null;
          stateRef.current = null;
          setDocument(null);
          setAppState(null);
          setToast(null);
          setError(t("computer.miniApps.accessEnded"));
        } else {
          if (inventoryRef.current === null) initialLoadRetry = true;
          setStale(Boolean(documentRef.current));
          setError(cause instanceof Error ? cause.message : t("computer.miniApps.loadFailed"));
        }
      } finally {
        if (!controller.signal.aborted) manualRefreshRef.current = false;
        if (active) {
          setChecking(false);
          setLoading(false);
          timer = setTimeout(sync, initialLoadRetry ? INITIAL_LOAD_RETRY_MS : REFRESH_MS);
        }
      }
    };
    void sync();
    return () => { active = false; controller.abort(); clearTimeout(timer); };
  }, [selectedId, refreshKey, visible, owner, nativeGuard, localOwnerPage, defaultsReady, storageKey]);

  useMiniAppLiveSync({
    enabled: Boolean(visible && owner === true && nativeGuard && (!localOwnerPage || defaultsReady)),
    onAppChanged: (event) => { delete updateCheckedAtRef.current[event.appId]; setRefreshKey((current) => current + 1); },
    onDataChanged: (event) => {
      const next = applyMiniAppDataChanged(stateRef.current, event.datasetId, event.revision);
      if (!next) return;
      stateRef.current = next;
      setAppState(next);
    },
    onMissed: () => { setRefreshKey((current) => current + 1); },
  });

  const choose = (id: string, { pushHistory = true }: { pushHistory?: boolean } = {}) => {
    rememberApp(storageKey, id);
    const prevId = selectedRef.current;
    if (id === prevId) return;
    if (pushHistory && prevId) {
      setHistoryStack((current) => {
        if (current[current.length - 1] === prevId) return current;
        const next = [...current, prevId];
        return next.length > 30 ? next.slice(next.length - 30) : next;
      });
    }
    setInAppGoBack(null);
    delete updateCheckedAtRef.current[id];
    setSelectedId(id); setDocument(null); setAppState(null); setError(""); setStale(false);
    setUpdateError(""); setUpdateCheckError(""); setToast(null);
  };
  useBotPinnedMiniAppSelection({ botId: bot?.id, apps, requestedApp, onSelect: (id) => choose(id) });

  const previousApp = useMemo(() => {
    if (!apps?.length || !historyStack.length) return null;
    for (let i = historyStack.length - 1; i >= 0; i--) {
      const candidateId = historyStack[i]!;
      if (candidateId === selectedId) continue;
      const found = apps.find((app) => app.id === candidateId && app.status === "active");
      if (found) return found;
    }
    return null;
  }, [apps, historyStack, selectedId]);

  const canGoBack = Boolean(inAppGoBack || previousApp);
  const backLabel = inAppGoBack
    ? (selected ? t("computer.miniApps.backInApp", { name: miniAppDisplayName(selected) }) : t("computer.miniApps.back"))
    : previousApp
      ? t("computer.miniApps.backToApp", { name: miniAppDisplayName(previousApp) })
      : t("computer.miniApps.back");

  const handleBack = useCallback(() => {
    if (inAppGoBack) {
      inAppGoBack();
      return;
    }
    if (!previousApp) return;
    setHistoryStack((current) => {
      const idx = current.lastIndexOf(previousApp.id);
      return idx >= 0 ? current.slice(0, idx) : [];
    });
    focusAfter.current = "selected";
    choose(previousApp.id, { pushHistory: false });
  }, [inAppGoBack, previousApp]);

  const handleInAppBackChange = useCallback((goBack: (() => void) | null) => {
    setInAppGoBack(() => goBack);
  }, []);

  const addDefault = async (kind: DefaultMiniAppKind) => {
    if (owner !== true || !nativeGuard || busyKind) return;
    setBusyKind(kind);
    setError("");
    try {
      const result = await api<MiniAppDefaultsResult>("/api/mini-apps/defaults", {
        method: "POST", body: JSON.stringify({ bookkeepingHtml, agentTeamHtml, restore: kind }), timeoutMs: 30_000,
      });
      mutationEpochRef.current += 1;
      setDefaultIssues(result.issues);
      setInventory(result.apps);
      setApps(result.apps.filter((app) => app.status === "active"));
      const issue = result.issues.find((entry) => entry.kind === kind);
      const target = result.apps.find((app) => iconKindForApp(app) === kind && app.status === "active");
      if (issue) setError(issue.error);
      else if (target && (kind === "hongguo" ? target.nativeKind === "hongguo"
        : kind !== "agent-team" && kind !== "usage" || target.dashboard?.kind === kind)) {
        setLibraryOpen(false);
        focusAfter.current = "selected";
        choose(target.id);
      } else setError(t("computer.miniApps.loadFailed"));
      setRefreshKey((current) => current + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("computer.miniApps.loadFailed"));
    } finally { setBusyKind(null); }
  };

  const removeDefault = async (app: MiniAppSummary) => {
    const kind = iconKindForApp(app);
    if (!kind || owner !== true || !nativeGuard || busyKind || updatingAppId !== null || app.status !== "active") return;
    setBusyKind(kind);
    setError("");
    try {
      const body: MiniAppArchive = { requestKey: randomUuid(), expectedRevision: app.revision };
      const result = await api<MiniAppMutationResult>(`/api/mini-apps/${encodeURIComponent(app.id)}/archive`, {
        method: "POST", body: JSON.stringify(body), timeoutMs: 20_000,
      });
      if (result.app.id !== app.id || result.app.status !== "archived") throw new Error(t("computer.miniApps.changedDuringRead"));
      mutationEpochRef.current += 1;
      if (kind === "hongguo") forgetHongguoHome(storageKey, app.id);
      finishPendingRecovery(app.id);
      setRollbackNotice((prev) => prev?.appId === app.id ? null : prev);
      setToast((prev) => prev?.appId === app.id ? null : prev);
      const nextApps = apps?.filter((entry) => entry.id !== app.id) ?? null;
      const focusedTabInBar = Boolean(window.document.activeElement && tabListRef.current?.contains(window.document.activeElement));
      setInventory((current) => current?.map((entry) => entry.id === app.id ? result.app : entry) ?? null);
      setApps((current) => current?.filter((entry) => entry.id !== app.id) ?? null);
      if (selectedRef.current === app.id) {
        const nextSelectedId = nextApps?.[0]?.id ?? null;
        if (focusedTabInBar) focusAfter.current = nextSelectedId ? "selected" : "all";
        setSelectedId(nextSelectedId);
        setDocument(null);
        setAppState(null);
      } else if (focusedTabInBar) {
        const activeEl = window.document.activeElement;
        const focusedTab = activeEl instanceof HTMLElement ? activeEl.closest<HTMLElement>('[role="tab"]') : null;
        if (focusedTab?.dataset.appId === app.id) {
          focusAfter.current = nextApps?.length ? "selected" : "all";
        }
      }
      setRefreshKey((current) => current + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("computer.miniApps.loadFailed"));
    } finally { setBusyKind(null); }
  };

  const dismissToast = () => {
    const dismissed = toast;
    if (dismissed) rememberDismissedUpdateVersion(storageKey, dismissed.appId, dismissed.appVersion);
    setToast(null); setUpdateError("");
    const tab = [...panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []].find((entry) => entry.dataset.appId === selectedRef.current);
    (tab ?? panelRef.current?.querySelector<HTMLButtonElement>("[data-mini-app-collapsed-current], [data-mini-app-all]"))?.focus();
  };
  const installed = (id: string) => {
    focusAfter.current = "selected"; choose(id); setLibraryOpen(false); setRefreshKey((current) => current + 1);
  };
  const revoked = () => {
    panelDocCacheRef.current?.clear(); clearMiniAppClientCache(storageKey);
    documentRef.current = null; stateRef.current = null; setDocument(null); setAppState(null);
    setError(t("computer.miniApps.accessEnded"));
  };
  const changed = () => { documentRef.current = null; stateRef.current = null; setDocument(null); setAppState(null); setRefreshKey((c) => c + 1); };

  const toggleBar = () => { setBarCollapsed((current) => { const next = !current; rememberBarCollapsed(storageKey, next); return next; }); };

  const reorderApps = (orderedIds: string[]) => {
    if (!apps || owner !== true) return;
    withMiniAppMove(() => {
      setApps((c) => (c ? applyMiniAppOrder(c, orderedIds) : c));
      setInventory((c) => (inventoryRef.current = c ? applyMiniAppOrder(c, orderedIds) : c));
    });
    void api<Inventory>("/api/mini-apps/order", { method: "PUT", body: JSON.stringify({ appIds: orderedIds }), timeoutMs: 10_000 })
      .then((res) => { if (!mountedRef.current || !Array.isArray(res?.apps)) return; inventoryRef.current = res.apps; setInventory(res.apps); setApps(res.apps.filter((e) => e.status === "active")); })
      .catch(() => { if (mountedRef.current) setRefreshKey((c) => c + 1); });
  };

  const libraryPopover = (
    <MiniAppLibraryPopover open={libraryOpen} inventory={inventory ?? []} issues={defaultIssues} busyKind={busyKind}
      focusKind={libraryFocus} owner={owner} nativeGuard={nativeGuard && localOwnerPage}
      selectedId={selectedId} selectedUpdate={selectedUpdate} updatingAppId={updatingAppId} updateError={updateError}
      restoreFocusOnError={updateSource === "library"}
      onToggle={() => { setLibraryFocus(null); setLibraryOpen((current) => !current); }} onClose={() => setLibraryOpen(false)}
      onOpen={installed} onAdd={(kind) => void addDefault(kind)} onRemove={(app) => void removeDefault(app)}
      onUpdate={(app, candidate) => void performUpdate(app, candidate, "library")}
      onReorder={owner === true ? reorderApps : undefined}
      onReleaseSourceSaved={() => { setUpdateByApp({}); setRefreshKey((c) => c + 1); }}
      onReleasePublished={(updatedApp) => { updateInventoryEntry(updatedApp); setUpdateByApp({}); setRefreshKey((c) => c + 1); }} />
  );

  useEffect(() => window.ogb?.onMiniAppReload?.(() => {
    if (!panelRef.current || panelRef.current.closest("[hidden]")) return;
    const activeId = selectedRef.current; manualRefreshRef.current = true; setRollbackNotice(null);
    if (activeId) { panelDocCacheRef.current?.invalidateApp(activeId); miniAppClientCache(storageKeyRef.current).invalidateApp(activeId); forgetHongguoHome(storageKeyRef.current, activeId); setFrameEpochByApp((prev) => ({ ...prev, [activeId]: (prev[activeId] ?? 0) + 1 })); }
    setRefreshKey((current) => current + 1);
  }), []);

  useEffect(() => {
    const doc = window.document;
    const syncFullscreen = () => setFullscreen(Boolean(panelRef.current) && doc.fullscreenElement === panelRef.current);
    doc.addEventListener("fullscreenchange", syncFullscreen);
    return () => doc.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  useEffect(() => window.ogb?.onMiniAppPipState?.((next) => {
    setPipOpen(Boolean(next?.open));
  }), []);

  useEffect(() => {
    dailyXUrlRef.current = undefined;
  }, [selectedId]);

  const handleSiteUrlChange = useCallback((url: string) => {
    dailyXUrlRef.current = url;
  }, []);

  useEffect(() => {
    const fs = window.document.fullscreenElement;
    if (visible || (fs && panelRef.current?.contains(fs))) return;
    setMaximized(false);
    if (window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
  }, [visible]);

  useEffect(() => {
    setMaximized(false);
    if (window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
  }, [bot?.id]);

  useEffect(() => () => {
    if (window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!maximized) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (fullscreen && window.document.fullscreenElement === panelRef.current) {
        void window.document.exitFullscreen?.().catch(() => {});
      }
      setMaximized(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [maximized, fullscreen]);

  const toggleMaximize = () => {
    if (fullscreen && window.document.fullscreenElement === panelRef.current) {
      void window.document.exitFullscreen?.().catch(() => {});
    }
    setMaximized((value) => !value);
  };

  const toggleFullscreen = () => {
    const doc = window.document;
    const leaving = Boolean(panelRef.current) && doc.fullscreenElement === panelRef.current;
    if (leaving) {
      if (maximized) setMaximized(false);
      void doc.exitFullscreen?.().catch(() => setError(t("browser.panel.exitFullscreenFailed")));
      return;
    }
    if (maximized) setMaximized(false);
    const req = panelRef.current?.requestFullscreen?.();
    if (!req) {
      setError(t("browser.panel.fullscreenUnavailable"));
      return;
    }
    void req.catch(() => setError(t("browser.panel.fullscreenUnavailable")));
  };

  const restorePreviousRef = useRef(restorePreviousRelease);
  restorePreviousRef.current = restorePreviousRelease;
  const onExtensionRestorePrevious = useCallback(() => {
    void restorePreviousRef.current();
  }, []);
  const onExtensionRefresh = useCallback(() => {
    manualRefreshRef.current = true;
    setRollbackNotice(null);
    setRefreshKey((current) => current + 1);
  }, []);
  const canRestoreRelease = Boolean(previousReleaseTemplate);
  const extensionHost = useMemo(() => ({
    app: selected,
    document,
    appState,
    bot,
    storageKey,
    canRestore: canRestoreRelease,
    onRestorePrevious: onExtensionRestorePrevious,
    onRefresh: onExtensionRefresh,
  }), [selected, document, appState, bot, storageKey, canRestoreRelease, onExtensionRestorePrevious, onExtensionRefresh]);

  return (
    <div
      ref={panelRef}
      data-mini-app-maximized={maximized ? "true" : undefined}
      data-mini-app-fullscreen={fullscreen ? "true" : undefined}
      className={maximized
        ? "fixed inset-0 z-50 flex min-h-0 min-w-0 flex-col bg-panel text-ink"
        : "flex min-h-0 min-w-0 flex-1 flex-col"}
    >
      <MiniAppExtensionsProvider host={extensionHost}>
        <div
          data-mini-app-surface="true"
          onKeyDown={(event) => {
            if (!canGoBack || event.defaultPrevented) return;
            if ((event.altKey && event.key === "ArrowLeft") || (event.metaKey && event.key === "[")) {
              event.preventDefault();
              event.stopPropagation();
              handleBack();
            }
          }}
          className="@container/mini-apps flex min-h-0 min-w-0 flex-1 flex-col"
          data-testid="mini-apps-panel"
        >
        <MiniAppsHeader apps={apps} selected={selected} selectedId={selectedId} selectedUpdate={selectedUpdate} barCollapsed={barCollapsed}
          archivedKind={archivedKind} actionsBusy={busyKind !== null || updatingAppId !== null} checking={checking} canRestore={Boolean(previousReleaseTemplate)}
          canReorder={owner === true} pinBotName={bot?.name} pinnedToBot={Boolean(bot && selected && pinnedAppId === selected.id)}
          maximized={maximized} fullscreen={fullscreen} pipOpen={pipOpen} canGoBack={canGoBack} backLabel={backLabel} onBack={handleBack}
          onTogglePip={owner === true && nativeGuard && localOwnerPage && !stale && selected?.shippedTemplateKind === "x_ai_digest" && typeof window.ogb?.openMiniAppPip === "function"
            ? () => {
                if (pipOpen) void window.ogb?.closeMiniAppPip?.();
                else void window.ogb?.openMiniAppPip?.({ kind: "daily-x", url: dailyXUrlRef.current });
              }
            : undefined}
          portalContainer={fullscreen ? portalRef.current : null}
          onTogglePinBot={bot && selected ? () => { togglePinnedMiniApp(bot.id, selected.id); } : undefined}
          libraryPopover={libraryPopover} tabListRef={tabListRef} choose={choose} toggleBar={toggleBar} onReorder={reorderApps}
          onAddArchived={() => { setLibraryFocus(archivedKind); setLibraryOpen(true); }} onRestorePrevious={() => void restorePreviousRelease()}
          onRefresh={() => { manualRefreshRef.current = true; setRollbackNotice(null); setRefreshKey((current) => current + 1); }}
          onMaximize={toggleMaximize} onFullscreen={toggleFullscreen} />
        <>
          {defaultsError && <p role="alert" className="mx-4 mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{defaultsError}</p>}
          {stale && <p role="status" className="mx-4 mt-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">{t("computer.miniApps.stale")}</p>}
          {error && <p role="alert" className="mx-4 mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</p>}
          {updateCheckError && <p role="alert" data-mini-app-update-check-error className="mx-4 mt-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger">{updateCheckError}</p>}
          {rollbackNotice && selected?.id === rollbackNotice.appId && <p role="alert" data-mini-app-update-rolled-back className="mx-4 mt-3 rounded-lg bg-warning/10 px-3 py-2 text-[12px] text-warning">{rollbackNotice.message}</p>}
          {toast && selected && toast.appId === selected.id && selectedUpdate?.status === "available" && selectedUpdate.available && (
            <MiniAppUpdateToast appName={miniAppDisplayName(selected)} version={toast.appVersion} updating={updatingAppId === selected.id}
              error={updateError} restoreFocusOnError={updateSource === "toast"}
              onUpdate={() => void performUpdate(selected, selectedUpdate.available!, "toast")} onDismiss={dismissToast} />
          )}
          {loading && apps === null && <p role="status" className="flex items-center gap-2 px-4 py-8 text-[13px] text-ink-secondary"><Loader2 size={15} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />{t("computer.miniApps.loading")}</p>}
          {!loading && apps !== null && apps.length === 0 && !selected && !error && <MiniAppsEmptyState onOpenLibrary={() => { setLibraryFocus(null); setLibraryOpen(true); }} />}
          {selected && (
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden">
              <MiniAppContent selected={selected} document={document} appState={appState} owner={owner} nativeGuard={nativeGuard}
                currentHead={currentHead} stale={stale} storageKey={storageKey} frameEpoch={document ? frameEpochByApp[document.app.id] ?? 0 : 0}
                refreshKey={refreshKey} error={error} addDefault={addDefault} revoked={revoked} changed={changed} handleRuntimeReady={handleRuntimeReady} onSiteUrlChange={handleSiteUrlChange} onInAppBackChange={handleInAppBackChange} />
              <MiniAppFrameDrawerSlot />
            </div>
          )}
        </>
        </div>
        <div ref={portalRef} data-mini-app-portal-root="true" className="contents" />
      </MiniAppExtensionsProvider>
    </div>
  );
}
