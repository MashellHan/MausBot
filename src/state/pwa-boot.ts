import { useEffect, useRef } from "react";
import type { Action, AppState, Bot, ConfigStatus, Group } from "./store";
import { getPwaAuth, isRemotePwaMode } from "@/lib/pwa-config";
import { pwaPerf } from "@/lib/pwa-perf";
import { isPwaCrashLoopSafeMode } from "@/lib/pwa-reload-guard";
import {
  consumeBootPwaCache,
  forgetDeletedPwaBot,
  getActivePwaPrefs,
  hasPwaDeepLinkInLocation,
  patchPwaPrefs,
  readQueryBotFromLocation,
  resolvePwaLaunchPlaceFromPrefs,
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
  activeView?: AppState["activeView"];
  requestedMiniAppId?: string | null;
  notificationsOpen?: boolean;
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
  const groups = action.groups.map((group) => {
    if (
      group.id === selectedId &&
      action.threadId &&
      action.threadId !== group.threadId &&
      group.tasks?.some((t) => t.threadId === action.threadId)
    ) {
      return { ...group, threadId: action.threadId };
    }
    return group;
  });
  return overlayPwaOutboxOnState({
    ...state,
    bots,
    groups,
    sections: action.sections ?? [],
    ...(action.config !== undefined ? { config: action.config } : {}),
    selectedId,
    ...(action.activeView !== undefined ? { activeView: action.activeView } : {}),
    ...(action.requestedMiniAppId !== undefined ? { requestedMiniAppId: action.requestedMiniAppId } : {}),
    ...(action.notificationsOpen !== undefined ? { notificationsOpen: action.notificationsOpen } : {}),
    hydrated: true as const,
    cachedHydrated: true,
    connected: false,
  });
}

function initialPwaPhoneLayout(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(max-width: 767.98px)").matches;
}

export function initialStoreStateFromPwaCache(base: AppState): AppState {
  if (isPwaCrashLoopSafeMode()) {
    consumeBootPwaCache();
    return { ...base, activeView: "chat", requestedMiniAppId: null, notificationsOpen: false };
  }
  const cache = consumeBootPwaCache();
  if (!cache) {
    if (!isRemotePwaMode()) return base;
    const auth = getPwaAuth();
    const prefs = getActivePwaPrefs();
    if (!auth || !prefs?.lastPlace) return base;
    const place = resolvePwaLaunchPlaceFromPrefs({
      queryBotId: readQueryBotFromLocation(),
      hasDeepLink: hasPwaDeepLinkInLocation(),
      prefs,
      defaultBotId: auth.defaultBotId,
      phoneLayout: initialPwaPhoneLayout(),
    });
    if (place.kind === "mini-apps") {
      return { ...base, activeView: "mini-apps", requestedMiniAppId: place.appId, notificationsOpen: false };
    }
    if (place.kind === "notifications") {
      return { ...base, activeView: "chat", requestedMiniAppId: null, notificationsOpen: true };
    }
    return base;
  }
  if (Array.isArray(cache.outbox) && cache.outbox.length > 0) {
    setBootPwaOutboxRecords(cache.ownerKey, cache.outbox as OutboxRecord[]);
  }
  const place = resolvePwaLaunchPlaceFromPrefs({
    queryBotId: cache.queryBotId,
    hasDeepLink: cache.hasDeepLink ?? hasPwaDeepLinkInLocation(),
    prefs: cache.prefs,
    defaultBotId: cache.defaultBotId,
    bots: cache.snapshot.bots,
    groups: cache.snapshot.groups,
    phoneLayout: initialPwaPhoneLayout(),
  });
  const viewFields: Partial<Pick<HydrateFromCacheAction, "activeView" | "requestedMiniAppId" | "notificationsOpen">> =
    place.kind === "mini-apps"
      ? { activeView: "mini-apps", requestedMiniAppId: place.appId, notificationsOpen: false }
      : place.kind === "notifications"
        ? { activeView: "chat", requestedMiniAppId: null, notificationsOpen: true }
        : { activeView: "chat", requestedMiniAppId: null, notificationsOpen: false };
  return reduceHydrateFromCache(base, {
    type: "hydrateFromCache",
    bots: cache.snapshot.bots,
    groups: cache.snapshot.groups,
    sections: cache.snapshot.sections,
    config: cache.snapshot.config,
    selectedId: place.selectedId,
    threadId: place.threadId,
    ...viewFields,
  });
}

export function resolveLiveResumeId(
  bots: readonly Bot[],
  groups: readonly Group[],
  fallbackId?: string,
): string | undefined {
  if (isRemotePwaMode()) {
    if (isPwaCrashLoopSafeMode()) {
      return bots.find((bot) => !bot.hidden)?.id ?? bots[0]?.id ?? groups[0]?.id ?? fallbackId;
    }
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

export function resolveLiveResumeThreadId(
  bots: readonly Bot[],
  groups: readonly Group[],
  selectedId: string | undefined,
  options?: { activeView?: AppState["activeView"]; notificationsOpen?: boolean },
): string | undefined {
  if (!isRemotePwaMode() || !selectedId || isPwaCrashLoopSafeMode()) return undefined;
  if (options?.activeView && options.activeView !== "chat") return undefined;
  if (options?.notificationsOpen) return undefined;
  const auth = getPwaAuth();
  const prefs = getActivePwaPrefs();
  if (prefs?.lastPlace && prefs.lastPlace.kind !== "chat" && !hasPwaDeepLinkInLocation()) {
    return undefined;
  }
  const picked = resolvePwaLaunchSelection({
    queryBotId: readQueryBotFromLocation(),
    prefs,
    defaultBotId: auth?.defaultBotId,
    bots,
    groups,
  });
  return picked.selectedId === selectedId ? picked.threadId : undefined;
}

export function applyPwaResumeThreadOnHydrate(
  bots: Bot[],
  groups: Group[],
  selectedId: string,
  resumeThreadId: string | undefined,
  activeView?: AppState["activeView"],
): { bots: Bot[]; groups: Group[] } {
  if (!resumeThreadId || !selectedId || (activeView && activeView !== "chat")) return { bots, groups };
  const nextBots = bots.map((bot) =>
    bot.id === selectedId &&
    bot.threadId !== resumeThreadId &&
    bot.tasks?.some((task) => task.threadId === resumeThreadId)
      ? { ...bot, threadId: resumeThreadId, awaitingThreadSnapshot: true }
      : bot,
  );
  const nextGroups = groups.map((group) =>
    group.id === selectedId &&
    group.threadId !== resumeThreadId &&
    group.tasks?.some((task) => task.threadId === resumeThreadId)
      ? { ...group, threadId: resumeThreadId, messages: [] }
      : group,
  );
  return { bots: nextBots, groups: nextGroups };
}

export function dispatchPwaResumeThread(
  state: Pick<AppState, "activeView" | "notificationsOpen" | "bots" | "groups" | "selectedId">,
  dispatch: (action: Action) => void,
): void {
  if (state.activeView !== "chat" || state.notificationsOpen) return;
  const wantedThread = resolveLiveResumeThreadId(state.bots, state.groups, state.selectedId, {
    activeView: state.activeView,
    notificationsOpen: state.notificationsOpen,
  });
  if (!wantedThread) return;
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (bot && bot.threadId === wantedThread && bot.awaitingThreadSnapshot) {
    dispatch({ type: "switchTask", botId: bot.id, threadId: wantedThread });
    return;
  }
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  if (group && group.threadId === wantedThread && group.tasks?.some((t) => t.threadId === wantedThread) && group.messages.length === 0) {
    dispatch({ type: "switchGroupTask", groupId: group.id, threadId: wantedThread });
  }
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

  const prevBotIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    prevBotIdsRef.current = null;
  }, [ownerKey]);

  useEffect(() => {
    if (!ownerKey || !state.hydrated || state.cachedHydrated) return;
    const currentBotIds = new Set(state.bots.map((bot) => bot.id));
    const prev = prevBotIdsRef.current;
    prevBotIdsRef.current = currentBotIds;
    if (prev) {
      for (const removedId of prev) {
        if (!currentBotIds.has(removedId)) {
          void forgetDeletedPwaBot(ownerKey, removedId).catch(() => {});
        }
      }
    }
    schedulerRef.current?.notify({
      selectedId: state.selectedId,
      bots: state.bots,
      groups: state.groups,
      sections: state.sections,
      config: state.config,
    });
  }, [ownerKey, state.hydrated, state.cachedHydrated, state.selectedId, state.bots, state.groups, state.sections, state.config]);
}
