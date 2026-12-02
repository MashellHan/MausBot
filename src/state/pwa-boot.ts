import { useEffect, useRef } from "react";
import type { Action, AppState, Bot, ConfigStatus, Group } from "./store";
import { getPwaAuth, isRemotePwaMode } from "@/lib/pwa-config";
import { pwaPerf } from "@/lib/pwa-perf";
import {
  consumeBootPwaCache,
  getActivePwaPrefs,
  patchPwaPrefs,
  readQueryBotFromLocation,
  resolvePwaLaunchSelection,
  writePwaSnapshot,
} from "@/lib/pwa-cache";
import { createPwaSnapshotScheduler, type SnapshotScheduler } from "@/lib/pwa-snapshot-scheduler";
import {
  defaultOutboxManager,
  overlayPwaOutboxOnState,
  setBootPwaOutboxRecords,
  type OutboxRecord,
} from "./pwa-outbox";

export type HydrateFromCacheAction = {
  type: "hydrateFromCache";
  bots: Bot[];
  groups: Group[];
  sections?: string[];
  config?: ConfigStatus | null;
  selectedId?: string;
  threadId?: string;
};

export function reduceHydrateFromCache(state: AppState, action: HydrateFromCacheAction): AppState {
  const known = (id: string) => action.bots.some((b) => b.id === id) || action.groups.some((g) => g.id === id);
  const selectedId =
    action.selectedId && known(action.selectedId)
      ? action.selectedId
      : (action.bots.find((b) => !b.hidden)?.id ?? action.bots[0]?.id ?? action.groups[0]?.id ?? "");
  const bots = action.bots.map((bot) => {
    if (
      bot.id === selectedId &&
      action.threadId &&
      action.threadId !== bot.threadId &&
      bot.tasks?.some((t) => t.threadId === action.threadId)
    ) {
      return { ...bot, threadId: action.threadId };
    }
    return bot;
  });
  return overlayPwaOutboxOnState({
    ...state,
    bots,
    groups: action.groups,
    sections: action.sections ?? [],
    ...(action.config !== undefined ? { config: action.config } : {}),
    selectedId,
    hydrated: true as const,
    cachedHydrated: true,
    connected: false,
  });
}

export function initialStoreStateFromPwaCache(base: AppState): AppState {
  const cache = consumeBootPwaCache();
  if (!cache) return base;
  if (Array.isArray(cache.outbox) && cache.outbox.length > 0) {
    setBootPwaOutboxRecords(cache.ownerKey, cache.outbox as OutboxRecord[]);
  }
  const selection = resolvePwaLaunchSelection({
    queryBotId: cache.queryBotId,
    prefs: cache.prefs,
    defaultBotId: cache.defaultBotId,
    bots: cache.snapshot.bots,
    groups: cache.snapshot.groups,
  });
  return reduceHydrateFromCache(base, {
    type: "hydrateFromCache",
    bots: cache.snapshot.bots,
    groups: cache.snapshot.groups,
    sections: cache.snapshot.sections,
    config: cache.snapshot.config,
    selectedId: selection.selectedId,
    threadId: selection.threadId,
  });
}

export function resolveLiveResumeId(
  bots: readonly Bot[],
  groups: readonly Group[],
  fallbackId?: string,
): string | undefined {
  if (isRemotePwaMode()) {
    const auth = getPwaAuth();
    const picked = resolvePwaLaunchSelection({
      queryBotId: readQueryBotFromLocation(),
      prefs: getActivePwaPrefs(),
      defaultBotId: auth?.defaultBotId,
      bots,
      groups,
    });
    if (picked.selectedId) return picked.selectedId;
  }
  return fallbackId;
}

export function usePwaCacheSync(
  state: AppState,
  dispatch?: (action: Action) => void,
  getState?: () => AppState | null,
): void {
  const auth = getPwaAuth();
  const ownerKey = auth?.ownerKey ?? "";
  const latestRef = useRef(state);
  latestRef.current = state;

  useEffect(() => {
    defaultOutboxManager.setDeps({ dispatch, getState: getState ?? (() => latestRef.current) });
    if (!ownerKey || !isRemotePwaMode()) return;
    void defaultOutboxManager.reloadFromDb(ownerKey).then(async () => {
      dispatch?.({ type: "pwaOutboxOverlay" });
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        await defaultOutboxManager.recoverStaleOffline();
      }
    });
    const onReconnectTrigger = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void defaultOutboxManager.handleReconnect();
    };
    window.addEventListener("online", onReconnectTrigger);
    document.addEventListener("visibilitychange", onReconnectTrigger);
    return () => {
      window.removeEventListener("online", onReconnectTrigger);
      document.removeEventListener("visibilitychange", onReconnectTrigger);
    };
  }, [ownerKey, dispatch, getState]);

  useEffect(() => {
    if (!ownerKey || !isRemotePwaMode()) return;
    if (state.hydrated && state.cachedHydrated) {
      pwaPerf.mark("first_cached_paint");
    }
    if (state.hydrated && !state.cachedHydrated && state.connected) {
      pwaPerf.mark("first_live_sse_connected");
    }
  }, [ownerKey, state.hydrated, state.cachedHydrated, state.connected]);

  useEffect(() => {
    if (!ownerKey || !isRemotePwaMode() || !state.hydrated || state.cachedHydrated || !state.connected) return;
    void defaultOutboxManager.handleReconnect();
  }, [ownerKey, state.hydrated, state.cachedHydrated, state.connected]);

  const selectedOwner =
    state.bots.find((b) => b.id === state.selectedId) ??
    state.groups.find((g) => g.id === state.selectedId);
  const selectedId = state.selectedId;
  const selectedThreadId = selectedOwner?.threadId;

  useEffect(() => {
    if (!ownerKey || !state.hydrated || !selectedId) return;
    void patchPwaPrefs(ownerKey, {
      lastBotId: selectedId,
      ...(selectedThreadId ? { lastThreadId: selectedThreadId } : {}),
    }).catch(() => {});
  }, [ownerKey, state.hydrated, selectedId, selectedThreadId]);

  const schedulerRef = useRef<SnapshotScheduler | null>(null);
  useEffect(() => {
    if (!ownerKey) return;
    const scheduler = createPwaSnapshotScheduler({
      persist: () => {
        const current = latestRef.current;
        if (!current.hydrated || current.cachedHydrated) return;
        const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        void writePwaSnapshot({
          ownerKey,
          bots: current.bots,
          groups: current.groups,
          sections: current.sections ?? [],
          config: current.config,
        })
          .then(() => {
            const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt;
            pwaPerf.recordSnapshotWrite(elapsed);
          })
          .catch(() => {});
      },
    });
    schedulerRef.current = scheduler;
    const flushOnHide = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        scheduler.flushNow();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", flushOnHide);
    }
    return () => {
      scheduler.flushNow();
      scheduler.dispose();
      schedulerRef.current = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", flushOnHide);
      }
    };
  }, [ownerKey]);

  useEffect(() => {
    if (!ownerKey || !state.hydrated || state.cachedHydrated) return;
    schedulerRef.current?.notify({
      selectedId: state.selectedId,
      bots: state.bots,
      groups: state.groups,
      sections: state.sections,
      config: state.config,
    });
  }, [ownerKey, state.hydrated, state.cachedHydrated, state.selectedId, state.bots, state.groups, state.sections, state.config]);
}
