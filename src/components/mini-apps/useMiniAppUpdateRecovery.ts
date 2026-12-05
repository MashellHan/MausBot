import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { api, ApiError } from "@/state/store";
import type {
  DefaultMiniAppKind, MiniAppDocument, MiniAppMutationResult, MiniAppRollback, MiniAppState, MiniAppSummary,
} from "../../../shared/mini-apps";
import {
  MINI_APP_RUNTIME_READY_TIMEOUT_MS, clearPendingUpdateRecovery, hasDismissedUpdateVersion,
  isPendingUpdateApplied, matchesAppliedUpdateIntent, readAppPackageId, readPendingUpdate,
  reconcilePendingUpdateWithSummary, rememberDismissedUpdateVersion, writePendingUpdate,
  type MiniAppUpdateCandidate, type MiniAppUpdateInfo, type MiniAppUpdateRequest,
  type PendingMiniAppUpdate, type PendingMiniAppUpdateIntent, type PendingMiniAppUpdateRecovery,
} from "./mini-app-update";

export const RELEASE_REQUEST_TIMEOUT_MS = 30_000;
export const ROLLBACK_RETRY_MS = 5_000;

export interface MiniAppUpdateToastState {
  appId: string;
  appVersion: string;
  sourceCommit: string;
}

export interface MiniAppRollbackNotice {
  appId: string;
  message: string;
}

export interface MiniAppUpdateRecoveryOptions {
  owner: boolean | null;
  nativeGuard: boolean;
  environmentResolved: boolean;
  storageKey: string | null;
  selected: MiniAppSummary | null;
  document: MiniAppDocument | null;
  inventory: MiniAppSummary[] | null;
  busyKind: DefaultMiniAppKind | null;
  previousReleaseTemplate: number | undefined;
  mountedRef: MutableRefObject<boolean>;
  ownerRef: MutableRefObject<boolean | null>;
  storageKeyRef: MutableRefObject<string | null>;
  environmentResolvedRef: MutableRefObject<boolean>;
  selectedRef: MutableRefObject<string | null>;
  documentRef: MutableRefObject<MiniAppDocument | null>;
  stateRef: MutableRefObject<MiniAppState | null>;
  focusAfterRef: MutableRefObject<string | null>;
  mutationEpochRef: MutableRefObject<number>;
  updateCheckSeqRef: MutableRefObject<number>;
  updateInventoryEntry: (nextApp: MiniAppSummary) => void;
  setDocument: Dispatch<SetStateAction<MiniAppDocument | null>>;
  setAppState: Dispatch<SetStateAction<MiniAppState | null>>;
  setStale: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string>>;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  setFrameEpochByApp: Dispatch<SetStateAction<Record<string, number>>>;
  setRefreshKey: Dispatch<SetStateAction<number>>;
}

export function useMiniAppUpdateRecovery({
  owner,
  nativeGuard,
  environmentResolved,
  storageKey,
  selected,
  document,
  inventory,
  busyKind,
  previousReleaseTemplate,
  mountedRef,
  ownerRef,
  storageKeyRef,
  environmentResolvedRef,
  selectedRef,
  documentRef,
  stateRef,
  focusAfterRef,
  mutationEpochRef,
  updateCheckSeqRef,
  updateInventoryEntry,
  setDocument,
  setAppState,
  setStale,
  setError,
  setLibraryOpen,
  setFrameEpochByApp,
  setRefreshKey,
}: MiniAppUpdateRecoveryOptions) {
  const [updateByApp, setUpdateByApp] = useState<Record<string, MiniAppUpdateInfo>>({});
  const [toast, setToast] = useState<MiniAppUpdateToastState | null>(null);
  const [updatingAppId, setUpdatingAppId] = useState<string | null>(null);
  const [updateSource, setUpdateSource] = useState<"toast" | "library" | null>(null);
  const [updateError, setUpdateError] = useState("");
  const [updateCheckError, setUpdateCheckError] = useState("");
  const [rollbackNotice, setRollbackNotice] = useState<MiniAppRollbackNotice | null>(null);

  const updatingAppIdRef = useRef(updatingAppId);
  const toastRef = useRef(toast);
  const pendingUpdatesRef = useRef<Record<string, PendingMiniAppUpdate>>({});
  const recoveryAuthBlockedRef = useRef(false);
  const recoveryTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const rollingBackAppsRef = useRef(new Set<string>());
  const runtimeReadySeenRef = useRef<Record<string, { revision: number; templateVersion: number }>>({});

  updatingAppIdRef.current = updatingAppId;
  toastRef.current = toast;

  const clearRecoveryTimer = (appId: string) => {
    const timer = recoveryTimersRef.current[appId];
    if (timer !== undefined) {
      clearTimeout(timer);
      delete recoveryTimersRef.current[appId];
    }
  };

  const finishPendingRecovery = (appId: string) => {
    clearRecoveryTimer(appId);
    delete pendingUpdatesRef.current[appId];
    clearPendingUpdateRecovery(storageKeyRef.current, appId);
  };

  const pauseRecovery = () => {
    if (!recoveryAuthBlockedRef.current) mutationEpochRef.current += 1;
    recoveryAuthBlockedRef.current = true;
    for (const appId of Object.keys(recoveryTimersRef.current)) clearRecoveryTimer(appId);
  };

  const resumeRecovery = () => {
    recoveryAuthBlockedRef.current = false;
  };

  const scheduleRecoveryTimer = (recovery: PendingMiniAppUpdateRecovery, delayMs: number) => {
    if (recoveryAuthBlockedRef.current) return;
    clearRecoveryTimer(recovery.appId);
    recoveryTimersRef.current[recovery.appId] = setTimeout(() => {
      delete recoveryTimersRef.current[recovery.appId];
      void rollbackRecovery(recovery);
    }, Math.max(0, delayMs));
  };

  const rollbackRecovery = async (recovery: PendingMiniAppUpdateRecovery, manual = false) => {
    if (!mountedRef.current || ownerRef.current !== true || !nativeGuard || (!manual && recoveryAuthBlockedRef.current)) return;
    if (rollingBackAppsRef.current.has(recovery.appId)) return;
    rollingBackAppsRef.current.add(recovery.appId);
    clearRecoveryTimer(recovery.appId);
    try {
      const body: MiniAppRollback = {
        requestKey: recovery.rollbackRequestKey,
        expectedRevision: recovery.candidateRevision,
        templateVersion: recovery.previousTemplateVersion,
      };
      const result = await api<MiniAppMutationResult>(`/api/mini-apps/${encodeURIComponent(recovery.appId)}/rollback`, {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: 20_000,
      });
      if (!mountedRef.current) return;
      if (result.app.id !== recovery.appId) throw new Error(t("computer.miniApps.changedDuringRead"));
      mutationEpochRef.current += 1;
      finishPendingRecovery(recovery.appId);
      updateCheckSeqRef.current += 1;
      updateInventoryEntry(result.app);
      setRollbackNotice({ appId: recovery.appId, message: t(manual ? "computer.miniApps.update.restored" : "computer.miniApps.update.rolledBack") });
      if (selectedRef.current === recovery.appId) {
        if (manual) focusAfterRef.current = "selected";
        try {
          const nextState = await api<MiniAppState>(`/api/mini-apps/${encodeURIComponent(recovery.appId)}/state`, { timeoutMs: 10_000 });
          if (!mountedRef.current) return;
          const nextDocument = await api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(recovery.appId)}`, { timeoutMs: 10_000 });
          if (!mountedRef.current) return;
          if (selectedRef.current === recovery.appId
            && nextDocument.app.id === recovery.appId
            && nextDocument.app.revision === nextState.revision
            && nextDocument.app.templateVersion === nextState.templateVersion) {
            updateInventoryEntry(nextDocument.app);
            setFrameEpochByApp((prev) => ({ ...prev, [recovery.appId]: (prev[recovery.appId] ?? 0) + 1 }));
            documentRef.current = nextDocument;
            setDocument(nextDocument);
            stateRef.current = nextState;
            setAppState(nextState);
            setStale(false);
            setError("");
          }
        } catch {
          // Next refresh cycle will synchronize the rolled-back state and document.
        }
      }
      if (mountedRef.current) setRefreshKey((current) => current + 1);
    } catch (cause) {
      if (!mountedRef.current) return;
      if (manual) setError(cause instanceof Error ? cause.message : t("computer.miniApps.loadFailed"));
      if (cause instanceof ApiError && cause.status === 401) pauseRecovery();
      else if (cause instanceof ApiError && (cause.status === 409 || cause.status === 400 || cause.status === 403 || cause.status === 404)) {
        if (!manual || pendingUpdatesRef.current[recovery.appId]?.rollbackRequestKey === recovery.rollbackRequestKey) finishPendingRecovery(recovery.appId);
        setRefreshKey((current) => current + 1);
      } else {
        const currentPending = pendingUpdatesRef.current[recovery.appId];
        if (isPendingUpdateApplied(currentPending) && currentPending.rollbackRequestKey === recovery.rollbackRequestKey) {
          scheduleRecoveryTimer(recovery, ROLLBACK_RETRY_MS);
        }
      }
    } finally {
      rollingBackAppsRef.current.delete(recovery.appId);
    }
  };

  const restorePreviousRelease = async () => {
    if (!selected || !previousReleaseTemplate || updatingAppId !== null || busyKind !== null) return;
    const pending = pendingUpdatesRef.current[selected.id];
    const requestKey = isPendingUpdateApplied(pending) && pending.candidateRevision === selected.revision
      && pending.previousTemplateVersion === previousReleaseTemplate ? pending.rollbackRequestKey : randomUuid();
    setUpdatingAppId(selected.id);
    setUpdateSource(null);
    setError("");
    setRollbackNotice(null);
    try {
      await rollbackRecovery({
        appId: selected.id,
        candidateRevision: selected.revision,
        candidateTemplateVersion: selected.templateVersion,
        previousTemplateVersion: previousReleaseTemplate,
        rollbackRequestKey: requestKey,
        deadlineAt: Date.now(),
      }, true);
    } finally {
      if (mountedRef.current) setUpdatingAppId(null);
    }
  };

  const applyPromotedUiState = (promotedApps: Map<string, string>) => {
    if (promotedApps.size === 0) return;
    setUpdateByApp((prev) => {
      const next = { ...prev };
      for (const [appId, appVersion] of promotedApps) {
        next[appId] = { installedVersion: appVersion, status: "current", available: null };
      }
      return next;
    });
    for (const [appId, appVersion] of promotedApps) {
      rememberDismissedUpdateVersion(storageKeyRef.current, appId, appVersion);
    }
    setToast((prev) => prev && promotedApps.has(prev.appId) ? null : prev);
    if (selectedRef.current && promotedApps.has(selectedRef.current)) {
      setUpdateError("");
    }
  };

  const reconcileInventory = (inventoryApps: MiniAppSummary[]): {
    staleAppIds: Set<string>;
    promotedApps: Map<string, string>;
  } => {
    const staleAppIds = new Set<string>();
    const promotedApps = new Map<string, string>();
    if (!environmentResolvedRef.current || ownerRef.current !== true || !nativeGuard) {
      return { staleAppIds, promotedApps };
    }
    const activeStorageKey = storageKeyRef.current;
    const now = Date.now();
    const seenIds = new Set<string>();

    for (const entry of inventoryApps) {
      seenIds.add(entry.id);
      const currentInMemory = pendingUpdatesRef.current[entry.id];
      const pending = currentInMemory ?? readPendingUpdate(activeStorageKey, entry.id);
      if (!pending) continue;

      const outcome = reconcilePendingUpdateWithSummary(
        pending,
        entry,
        now,
        updatingAppIdRef.current === entry.id,
      );

      if (outcome.action === "clear") {
        finishPendingRecovery(entry.id);
        continue;
      }

      if (outcome.action === "promote") {
        const applied = outcome.record;
        const seen = runtimeReadySeenRef.current[entry.id];
        if (seen && seen.revision === applied.candidateRevision && seen.templateVersion === applied.candidateTemplateVersion) {
          finishPendingRecovery(entry.id);
        } else {
          pendingUpdatesRef.current[entry.id] = applied;
          writePendingUpdate(activeStorageKey, applied);
          scheduleRecoveryTimer(applied, applied.deadlineAt - now);
        }
        if (pending.phase === "intent") {
          promotedApps.set(entry.id, pending.appVersion);
        }
        continue;
      }

      if (outcome.olderRead) {
        staleAppIds.add(entry.id);
        if (!currentInMemory && isPendingUpdateApplied(outcome.record)) {
          pendingUpdatesRef.current[entry.id] = outcome.record;
          const remaining = outcome.record.deadlineAt - now;
          if (remaining <= 0) {
            if (!rollingBackAppsRef.current.has(entry.id)) void rollbackRecovery(outcome.record);
          } else if (recoveryTimersRef.current[entry.id] === undefined && !rollingBackAppsRef.current.has(entry.id)) {
            scheduleRecoveryTimer(outcome.record, remaining);
          }
        }
        continue;
      }

      if (!isPendingUpdateApplied(outcome.record)) {
        pendingUpdatesRef.current[entry.id] = outcome.record;
        continue;
      }

      const applied = outcome.record;
      const seen = runtimeReadySeenRef.current[entry.id];
      if (seen && seen.revision === applied.candidateRevision && seen.templateVersion === applied.candidateTemplateVersion) {
        finishPendingRecovery(entry.id);
        continue;
      }
      if (!currentInMemory || currentInMemory.phase === "intent") {
        pendingUpdatesRef.current[entry.id] = applied;
      }
      const remaining = applied.deadlineAt - now;
      if (remaining <= 0) {
        if (!rollingBackAppsRef.current.has(entry.id)) {
          void rollbackRecovery(applied);
        }
      } else if (recoveryTimersRef.current[entry.id] === undefined && !rollingBackAppsRef.current.has(entry.id)) {
        scheduleRecoveryTimer(applied, remaining);
      }
    }

    for (const id of Object.keys(pendingUpdatesRef.current)) {
      if (seenIds.has(id)) continue;
      const pending = pendingUpdatesRef.current[id]!;
      const outcome = reconcilePendingUpdateWithSummary(pending, undefined, now, updatingAppIdRef.current === id);
      if (outcome.action === "clear") {
        finishPendingRecovery(id);
      }
    }

    return { staleAppIds, promotedApps };
  };

  const isStaleStateRead = (appId: string, nextState: MiniAppState): boolean => {
    const pendingForTarget = pendingUpdatesRef.current[appId];
    return isPendingUpdateApplied(pendingForTarget)
      && nextState.status === "active"
      && nextState.revision < pendingForTarget.candidateRevision;
  };

  const reconcileFetchedDocument = (appId: string, app: MiniAppSummary): "stale" | "promoted" | "ok" => {
    const latestPending = pendingUpdatesRef.current[appId];
    if (!latestPending) return "ok";
    const docOutcome = reconcilePendingUpdateWithSummary(latestPending, app, Date.now(), updatingAppIdRef.current === appId);
    if (docOutcome.action === "keep" && docOutcome.olderRead) return "stale";
    if (docOutcome.action === "clear") {
      finishPendingRecovery(appId);
      return "ok";
    }
    if (docOutcome.action === "promote") {
      const applied = docOutcome.record;
      const seen = runtimeReadySeenRef.current[appId];
      if (seen && seen.revision === applied.candidateRevision && seen.templateVersion === applied.candidateTemplateVersion) {
        finishPendingRecovery(appId);
      } else {
        pendingUpdatesRef.current[appId] = applied;
        writePendingUpdate(storageKeyRef.current, applied);
        scheduleRecoveryTimer(applied, applied.deadlineAt - Date.now());
      }
      if (latestPending.phase === "intent") {
        applyPromotedUiState(new Map([[appId, latestPending.appVersion]]));
        return "promoted";
      }
    }
    return "ok";
  };

  const handleRuntimeReady = (info: { appId: string; revision: number; templateVersion: number }) => {
    runtimeReadySeenRef.current[info.appId] = {
      revision: info.revision,
      templateVersion: info.templateVersion,
    };
    const pending = pendingUpdatesRef.current[info.appId];
    if (!isPendingUpdateApplied(pending)) return;
    if (info.revision === pending.candidateRevision && info.templateVersion === pending.candidateTemplateVersion) {
      finishPendingRecovery(info.appId);
    }
  };

  const performUpdate = async (targetApp: MiniAppSummary, candidate: MiniAppUpdateCandidate, source: "toast" | "library") => {
    if (owner !== true || !nativeGuard || updatingAppId !== null || busyKind !== null || targetApp.status !== "active") return;
    if (isPendingUpdateApplied(pendingUpdatesRef.current[targetApp.id])) return;
    const previousTemplateVersion = targetApp.templateVersion;
    const capturedStorageKey = storageKeyRef.current;
    const targetPackageId = readAppPackageId(targetApp);
    setUpdateSource(source);
    setUpdateError("");
    setUpdateCheckError("");
    setRollbackNotice((prev) => prev?.appId === targetApp.id ? null : prev);

    const existingPending = pendingUpdatesRef.current[targetApp.id]
      ?? (environmentResolvedRef.current ? readPendingUpdate(capturedStorageKey, targetApp.id) : null);
    const matchingIntent = existingPending?.phase === "intent"
      && existingPending.expectedRevision === targetApp.revision
      && existingPending.previousTemplateVersion === previousTemplateVersion
      && existingPending.appVersion === candidate.appVersion
      && existingPending.sourceCommit === candidate.sourceCommit
      && existingPending.packageId === targetPackageId
      ? existingPending
      : null;

    const intent: PendingMiniAppUpdateIntent = matchingIntent ?? {
      phase: "intent",
      appId: targetApp.id,
      expectedRevision: targetApp.revision,
      previousTemplateVersion,
      packageId: targetPackageId,
      appVersion: candidate.appVersion,
      sourceCommit: candidate.sourceCommit,
      requestKey: randomUuid(),
      rollbackRequestKey: randomUuid(),
      createdAt: Date.now(),
    };
    if (!capturedStorageKey || (existingPending && !matchingIntent) || !writePendingUpdate(capturedStorageKey, intent)) {
      setUpdateError(t("computer.miniApps.update.recoveryUnavailable"));
      return;
    }
    setUpdatingAppId(targetApp.id);
    updatingAppIdRef.current = targetApp.id;
    delete runtimeReadySeenRef.current[targetApp.id];
    pendingUpdatesRef.current[targetApp.id] = intent;

    const body: MiniAppUpdateRequest = {
      appVersion: candidate.appVersion,
      sourceCommit: candidate.sourceCommit,
      expectedRevision: targetApp.revision,
      requestKey: intent.requestKey,
    };
    try {
      const result = await api<MiniAppMutationResult>(`/api/mini-apps/${encodeURIComponent(targetApp.id)}/update`, {
        method: "POST",
        body: JSON.stringify(body),
        timeoutMs: RELEASE_REQUEST_TIMEOUT_MS,
      });
      if (!result?.app || !matchesAppliedUpdateIntent(result.app, intent)
        || !Number.isSafeInteger(result.app.templateVersion)) {
        throw new Error(t("computer.miniApps.changedDuringRead"));
      }
      const existingApplied = pendingUpdatesRef.current[targetApp.id];
      const alreadyReady = runtimeReadySeenRef.current[targetApp.id];
      const recovery: PendingMiniAppUpdateRecovery | null = result.app.status === "active"
        && result.app.templateVersion !== previousTemplateVersion
        && Boolean((result.app as { release?: unknown }).release)
        && !(alreadyReady && alreadyReady.revision === result.app.revision && alreadyReady.templateVersion === result.app.templateVersion)
        ? (isPendingUpdateApplied(existingApplied)
          && existingApplied.candidateRevision === result.app.revision
          && existingApplied.candidateTemplateVersion === result.app.templateVersion
          ? existingApplied
          : {
              phase: "applied",
              appId: targetApp.id,
              previousTemplateVersion,
              candidateRevision: result.app.revision,
              candidateTemplateVersion: result.app.templateVersion,
              rollbackRequestKey: intent.rollbackRequestKey,
              deadlineAt: Date.now() + MINI_APP_RUNTIME_READY_TIMEOUT_MS,
            })
        : null;
      if (recovery) writePendingUpdate(capturedStorageKey, recovery);
      else clearPendingUpdateRecovery(capturedStorageKey, targetApp.id);
      if (!mountedRef.current) return;
      mutationEpochRef.current += 1;
      updateCheckSeqRef.current += 1;
      if (recovery) {
        pendingUpdatesRef.current[recovery.appId] = recovery;
        scheduleRecoveryTimer(recovery, recovery.deadlineAt - Date.now());
      } else {
        finishPendingRecovery(targetApp.id);
      }
      setUpdateByApp((prev) => ({
        ...prev,
        [targetApp.id]: { installedVersion: candidate.appVersion, status: "current", available: null },
      }));
      rememberDismissedUpdateVersion(capturedStorageKey, targetApp.id, candidate.appVersion);
      setToast((prev) => prev?.appId === targetApp.id ? null : prev);
      setUpdateError("");
      updateInventoryEntry(result.app);
      if (source === "library") {
        setLibraryOpen(false);
        focusAfterRef.current = "selected";
      }
      if (selectedRef.current === targetApp.id) {
        try {
          const nextState = await api<MiniAppState>(`/api/mini-apps/${encodeURIComponent(targetApp.id)}/state`, { timeoutMs: 10_000 });
          if (!mountedRef.current || selectedRef.current !== targetApp.id) return;
          const nextDocument = await api<MiniAppDocument>(`/api/mini-apps/${encodeURIComponent(targetApp.id)}`, { timeoutMs: 10_000 });
          if (!mountedRef.current || selectedRef.current !== targetApp.id) return;
          if (nextDocument.app.id !== targetApp.id || nextDocument.app.revision !== nextState.revision
            || nextDocument.app.templateVersion !== nextState.templateVersion) {
            throw new Error(t("computer.miniApps.changedDuringRead"));
          }
          if (recovery && (nextDocument.app.revision !== recovery.candidateRevision
            || nextDocument.app.templateVersion !== recovery.candidateTemplateVersion)) {
            finishPendingRecovery(targetApp.id);
          }
          updateInventoryEntry(nextDocument.app);
          setFrameEpochByApp((prev) => ({ ...prev, [targetApp.id]: (prev[targetApp.id] ?? 0) + 1 }));
          documentRef.current = nextDocument;
          setDocument(nextDocument);
          stateRef.current = nextState;
          setAppState(nextState);
          setStale(false);
          setError("");
        } catch (reloadCause) {
          if (!mountedRef.current || selectedRef.current !== targetApp.id) return;
          setStale(Boolean(documentRef.current));
          setError(reloadCause instanceof Error ? reloadCause.message : t("computer.miniApps.loadFailed"));
          setRefreshKey((current) => current + 1);
        }
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      setUpdateError(cause instanceof Error && cause.message ? cause.message : t("computer.miniApps.update.failed"));
      if (cause instanceof ApiError && cause.status === 401) pauseRecovery();
      if (cause instanceof ApiError && (cause.status === 400 || cause.status === 403 || cause.status === 404
        || cause.status === 409 || cause.status === 413 || cause.status === 422)) {
        finishPendingRecovery(targetApp.id);
        if (cause.status === 409) {
          setRefreshKey((current) => current + 1);
        }
      }
    } finally {
      if (mountedRef.current) {
        updatingAppIdRef.current = null;
        setUpdatingAppId(null);
      }
    }
  };

  useEffect(() => () => {
    Object.values(recoveryTimersRef.current).forEach((timer) => clearTimeout(timer));
    recoveryTimersRef.current = {};
  }, []);

  useEffect(() => {
    if (!environmentResolved || owner !== true || !nativeGuard || !inventory) return;
    const { promotedApps } = reconcileInventory(inventory);
    applyPromotedUiState(promotedApps);
  }, [environmentResolved, storageKey, owner, nativeGuard, inventory]);

  useEffect(() => {
    if (!environmentResolved || owner !== true || !nativeGuard || !selected || selected.status !== "active"
      || document?.app.id !== selected.id) {
      setToast(null);
      return;
    }
    const info = updateByApp[selected.id];
    if (!info || info.status !== "available" || !info.available) {
      setToast((prev) => prev?.appId === selected.id ? null : prev);
      return;
    }
    const candidate = info.available;
    if (!hasDismissedUpdateVersion(storageKey, selected.id, candidate.appVersion)) {
      const prev = toastRef.current;
      if (!prev || prev.appId !== selected.id || prev.appVersion !== candidate.appVersion || prev.sourceCommit !== candidate.sourceCommit) {
        setUpdateError("");
        setToast({ appId: selected.id, appVersion: candidate.appVersion, sourceCommit: candidate.sourceCommit });
      }
      return;
    }
    setToast((prev) => prev && (prev.appId !== selected.id || prev.appVersion !== candidate.appVersion) ? null : prev);
  }, [environmentResolved, storageKey, owner, nativeGuard, selected?.id, selected?.status, document?.app.id, updateByApp]);

  return {
    updateByApp,
    setUpdateByApp,
    toast,
    setToast,
    updatingAppId,
    updateSource,
    updateError,
    setUpdateError,
    updateCheckError,
    setUpdateCheckError,
    rollbackNotice,
    setRollbackNotice,
    finishPendingRecovery,
    pauseRecovery,
    resumeRecovery,
    applyPromotedUiState,
    reconcileInventory,
    isStaleStateRead,
    reconcileFetchedDocument,
    handleRuntimeReady,
    restorePreviousRelease,
    performUpdate,
  };
}
