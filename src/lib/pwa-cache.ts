import { useEffect, useSyncExternalStore } from "react";
import type { Bot, ConfigStatus, Group } from "@/state/store";
import type { PwaAuthRecord } from "./pwa-transport";
import {
  OMB_PWA_OUTBOX_STORE,
  OMB_PWA_PREFS_STORE,
  OMB_PWA_SNAPSHOT_STORE,
  beginPwaIdbActivity,
  getPwaAuth,
  openPwaDb,
} from "./pwa-config";
import {
  clearAllPwaLastPlacesSync,
  deletePwaLastPlaceSync,
  hasPwaDeepLinkInLocation,
  normalizePwaLastPlace,
  pwaLastPlaceStorageKey,
  readPwaLastPlaceSync,
  resolvePwaLaunchPlace,
  samePwaLastPlace,
  writePwaLastPlaceSync,
  type PwaLastPlace,
  type ResolvedPwaLaunchPlace,
} from "./pwa-last-place";

export {
  PWA_LAST_PLACE_STORAGE_PREFIX,
  clearAllPwaLastPlacesSync,
  deletePwaLastPlaceSync,
  hasPwaDeepLinkInLocation,
  normalizePwaLastPlace,
  pwaLastPlaceStorageKey,
  readPwaLastPlaceSync,
  resolvePwaLaunchPlace,
  samePwaLastPlace,
  writePwaLastPlaceSync,
  type PwaLastPlace,
  type ResolvedPwaLaunchPlace,
  type StoredPwaLastPlace,
} from "./pwa-last-place";

export const PWA_SNAPSHOT_MESSAGE_LIMIT = 30;
export const PWA_SNAPSHOT_TASK_LIMIT = 24;
export const PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT = 8_000;

function trimMessageForSnapshot<T extends Bot["messages"][number]>(message: T): T {
  const textTooLong = typeof message.text === "string" && message.text.length > PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT;
  const hasInlinePng = typeof (message as { png?: unknown }).png === "string" && ((message as { png?: string }).png?.length ?? 0) > 0;
  const toolOutputTooLong =
    typeof message.tool?.output === "string" && message.tool.output.length > 2_000;
  if (!textTooLong && !hasInlinePng && !toolOutputTooLong) return message;
  const next = { ...message } as T & { png?: string };
  if (textTooLong && typeof next.text === "string") {
    next.text = next.text.slice(0, PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT);
  }
  if (hasInlinePng) {
    delete next.png;
  }
  if (toolOutputTooLong && next.tool) {
    next.tool = { ...next.tool, output: next.tool.output!.slice(0, 2_000) };
  }
  return next;
}

function capTasksForSnapshot<T extends {
  threadId: string;
  routineRunId?: string;
  pinned?: boolean;
  busy?: boolean;
  unread?: boolean;
  working?: boolean;
  busyBotId?: string | null;
  activity?: string;
  updatedAt?: number;
  createdAt?: number;
}>(
  tasks: readonly T[] | undefined,
  currentThreadId: string | undefined,
  mainThreadId?: string,
  limit = PWA_SNAPSHOT_TASK_LIMIT,
): T[] | undefined {
  if (!tasks) return undefined;
  const filtered = tasks.filter(
    (task) =>
      !task.routineRunId ||
      task.threadId === currentThreadId ||
      task.busy === true ||
      task.working === true ||
      Boolean(task.busyBotId) ||
      task.pinned === true ||
      task.unread === true ||
      task.activity === "working" ||
      task.activity === "waiting-on-you" ||
      task.activity === "running",
  );
  if (filtered.length <= limit) return filtered;
  const priority = filtered.filter(
    (task) =>
      task.threadId === currentThreadId ||
      (mainThreadId !== undefined && task.threadId === mainThreadId) ||
      task.pinned === true ||
      task.busy === true ||
      task.working === true ||
      Boolean(task.busyBotId) ||
      task.unread === true ||
      task.activity === "working" ||
      task.activity === "waiting-on-you" ||
      task.activity === "running",
  );
  const keptIds = new Set(priority.map((task) => task.threadId));
  const recent = filtered
    .filter((task) => !keptIds.has(task.threadId))
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
    .slice(0, Math.max(0, limit - priority.length));
  return [...priority, ...recent];
}

export interface PwaPrefsRecord {
  ownerKey: string;
  pinnedBotId?: string;
  openPinnedOnLaunch: boolean;
  lastBotId?: string;
  lastThreadId?: string;
  lastPlace?: PwaLastPlace;
  updatedAt: number;
}

export interface PwaSnapshotRecord {
  ownerKey: string;
  savedAt: number;
  bots: Bot[];
  groups: Group[];
  sections: string[];
  config: ConfigStatus | null;
}

export interface PwaBootCache {
  ownerKey: string;
  snapshot: PwaSnapshotRecord;
  prefs: PwaPrefsRecord | null;
  outbox?: unknown[];
  queryBotId: string | null;
  hasDeepLink?: boolean;
  defaultBotId?: string;
}

let bootCache: PwaBootCache | null = null;
let activePrefs: PwaPrefsRecord | null = null;
let loadedPrefsOwnerKey: string | null = null;
const dirtyIdbLastPlaceOwners = new Set<string>();
let activePrefsSnapshotCache: {
  ownerKey: string;
  active: PwaPrefsRecord | null;
  rawMirror: string | null;
  result: PwaPrefsRecord | null;
} | null = null;
const prefsListeners = new Set<() => void>();

function readRawMirror(ownerKey: string): string | null {
  try {
    const ls = globalThis.localStorage;
    return ls && typeof ls.getItem === "function" ? ls.getItem(pwaLastPlaceStorageKey(ownerKey)) : null;
  } catch {
    return null;
  }
}

function notifyPrefsListeners(): void {
  activePrefsSnapshotCache = null;
  for (const listener of prefsListeners) listener();
}

export function getActivePwaPrefs(): PwaPrefsRecord | null {
  const auth = getPwaAuth();
  if (!auth) return activePrefs;
  const ownerKey = auth.ownerKey;
  const cached = activePrefs?.ownerKey === ownerKey ? activePrefs : null;
  const rawMirror = readRawMirror(ownerKey);
  if (
    activePrefsSnapshotCache &&
    activePrefsSnapshotCache.ownerKey === ownerKey &&
    activePrefsSnapshotCache.active === cached &&
    activePrefsSnapshotCache.rawMirror === rawMirror
  ) {
    return activePrefsSnapshotCache.result;
  }
  const mirrored = rawMirror ? readPwaLastPlaceSync(ownerKey) : null;
  const result = mergePrefsWithSyncPlace(ownerKey, cached, mirrored);
  activePrefsSnapshotCache = { ownerKey, active: cached, rawMirror, result };
  return result;
}

function mergePrefsWithSyncPlace(
  ownerKey: string,
  prefs: PwaPrefsRecord | null,
  mirrored: ReturnType<typeof readPwaLastPlaceSync>,
): PwaPrefsRecord | null {
  if (!mirrored) {
    if (!prefs) return null;
    const normalized = normalizePwaLastPlace(prefs.lastPlace);
    if (normalized) return { ...prefs, lastPlace: normalized };
    if (prefs.lastPlace !== undefined) {
      const rest = { ...prefs };
      delete rest.lastPlace;
      return rest;
    }
    return prefs;
  }
  const prefsPlace = normalizePwaLastPlace(prefs?.lastPlace);
  if (!prefs) {
    return {
      ownerKey,
      openPinnedOnLaunch: false,
      ...(mirrored.place.kind === "chat"
        ? {
            lastBotId: mirrored.place.selectedId,
            ...(mirrored.place.threadId ? { lastThreadId: mirrored.place.threadId } : {}),
          }
        : {}),
      lastPlace: mirrored.place,
      updatedAt: mirrored.updatedAt,
    };
  }
  if (!prefsPlace || mirrored.updatedAt >= prefs.updatedAt) {
    return {
      ...prefs,
      ...(mirrored.place.kind === "chat"
        ? {
            lastBotId: mirrored.place.selectedId,
            ...(mirrored.place.threadId ? { lastThreadId: mirrored.place.threadId } : {}),
          }
        : {}),
      lastPlace: mirrored.place,
      updatedAt: Math.max(prefs.updatedAt, mirrored.updatedAt),
    };
  }
  return { ...prefs, lastPlace: prefsPlace };
}

export function setActivePwaPrefs(prefs: PwaPrefsRecord | null): void {
  activePrefs = prefs;
  loadedPrefsOwnerKey = prefs?.ownerKey ?? null;
  notifyPrefsListeners();
}

export function trimBotForSnapshot(bot: Bot, limit = PWA_SNAPSHOT_MESSAGE_LIMIT): Bot {
  const nonOptimistic = bot.messages.filter((message) => !message.id.startsWith("optimistic-"));
  const sliced = nonOptimistic.length > limit;
  const messages = (sliced ? nonOptimistic.slice(-limit) : nonOptimistic).map(trimMessageForSnapshot);
  const cappedTasks = capTasksForSnapshot(bot.tasks, bot.threadId, bot.mainThreadId);
  const tasks = cappedTasks?.map((task) => ({
    ...task,
    busy: false,
    turnStartedAt: undefined,
    waitingForTeammates: false,
  }));
  return {
    ...bot,
    messages,
    hasMore: Boolean(bot.hasMore || sliced),
    busy: false,
    turnStartedAt: null,
    waitingForTeammates: false,
    awaitingThreadSnapshot: undefined,
    switchingTo: undefined,
    ...(tasks ? { tasks } : {}),
  };
}

export function trimGroupForSnapshot(group: Group, limit = PWA_SNAPSHOT_MESSAGE_LIMIT): Group {
  const nonOptimistic = group.messages.filter((message) => !message.id.startsWith("optimistic-"));
  const sliced = nonOptimistic.length > limit;
  const messages = (sliced ? nonOptimistic.slice(-limit) : nonOptimistic).map(trimMessageForSnapshot);
  const cappedTasks = capTasksForSnapshot(group.tasks, group.threadId);
  const tasks = cappedTasks?.map((task) => ({
    ...task,
    busyBotId: null,
    working: false,
  }));
  return {
    ...group,
    messages,
    hasMore: Boolean(group.hasMore || sliced),
    busyBotId: null,
    turnStartedAt: null,
    working: false,
    ...(tasks ? { tasks } : {}),
  };
}

function isValidPrefsRecord(value: unknown, ownerKey: string): value is PwaPrefsRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Partial<PwaPrefsRecord>;
  return (
    r.ownerKey === ownerKey &&
    typeof r.openPinnedOnLaunch === "boolean" &&
    typeof r.updatedAt === "number"
  );
}

function isValidSnapshotRecord(value: unknown, ownerKey: string): value is PwaSnapshotRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Partial<PwaSnapshotRecord>;
  return (
    r.ownerKey === ownerKey &&
    typeof r.savedAt === "number" &&
    Array.isArray(r.bots) &&
    Array.isArray(r.groups) &&
    Array.isArray(r.sections)
  );
}

export async function readPwaPrefs(ownerKey: string, idbFactory?: IDBFactory): Promise<PwaPrefsRecord | null> {
  if (!ownerKey) return null;
  const mirrored = idbFactory === undefined ? readPwaLastPlaceSync(ownerKey) : null;
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return mergePrefsWithSyncPlace(ownerKey, null, mirrored);
  try {
    const stored = await new Promise<PwaPrefsRecord | null>((resolve) => {
      const tx = db.transaction(OMB_PWA_PREFS_STORE, "readonly");
      const req = tx.objectStore(OMB_PWA_PREFS_STORE).get(ownerKey);
      req.onsuccess = () => resolve(isValidPrefsRecord(req.result, ownerKey) ? req.result : null);
      req.onerror = () => resolve(null);
    });
    return mergePrefsWithSyncPlace(ownerKey, stored, mirrored);
  } catch {
    return mergePrefsWithSyncPlace(ownerKey, null, mirrored);
  } finally {
    db.close();
  }
}

export async function writePwaPrefs(prefs: PwaPrefsRecord, idbFactory?: IDBFactory): Promise<void> {
  const normalizedPlace = normalizePwaLastPlace(prefs.lastPlace);
  const record: PwaPrefsRecord = {
    ...prefs,
    ...(normalizedPlace ? { lastPlace: normalizedPlace } : {}),
  };
  if (!normalizedPlace) delete record.lastPlace;
  if (idbFactory === undefined && normalizedPlace) {
    writePwaLastPlaceSync(record.ownerKey, normalizedPlace, record.updatedAt);
  }
  if (getPwaAuth()?.ownerKey === record.ownerKey || activePrefs?.ownerKey === record.ownerKey) {
    setActivePwaPrefs(record);
  }
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return;
  const release = beginPwaIdbActivity();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OMB_PWA_PREFS_STORE, "readwrite");
      tx.objectStore(OMB_PWA_PREFS_STORE).put(record, record.ownerKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to persist PWA prefs"));
      tx.onabort = () => reject(tx.error ?? new Error("Failed to persist PWA prefs"));
    });
    dirtyIdbLastPlaceOwners.delete(record.ownerKey);
  } finally {
    release();
    db.close();
  }
}

export async function patchPwaPrefs(
  ownerKey: string,
  patch: Partial<Omit<PwaPrefsRecord, "ownerKey">>,
  idbFactory?: IDBFactory,
  now: () => number = Date.now,
): Promise<PwaPrefsRecord> {
  const stampedAt = patch.updatedAt ?? now();
  const patchedPlace = patch.lastPlace !== undefined ? normalizePwaLastPlace(patch.lastPlace) : undefined;
  if (idbFactory === undefined && patchedPlace) {
    writePwaLastPlaceSync(ownerKey, patchedPlace, stampedAt);
  }
  const existing =
    (activePrefs?.ownerKey === ownerKey ? activePrefs : null) ??
    (await readPwaPrefs(ownerKey, idbFactory));
  const mirrored = idbFactory === undefined ? readPwaLastPlaceSync(ownerKey) : null;
  const mergedExisting = mergePrefsWithSyncPlace(ownerKey, existing, mirrored);
  const next: PwaPrefsRecord = {
    ownerKey,
    openPinnedOnLaunch: mergedExisting?.openPinnedOnLaunch ?? false,
    ...(mergedExisting?.pinnedBotId ? { pinnedBotId: mergedExisting.pinnedBotId } : {}),
    ...(mergedExisting?.lastBotId ? { lastBotId: mergedExisting.lastBotId } : {}),
    ...(mergedExisting?.lastThreadId ? { lastThreadId: mergedExisting.lastThreadId } : {}),
    ...(mergedExisting?.lastPlace ? { lastPlace: mergedExisting.lastPlace } : {}),
    ...patch,
    updatedAt: stampedAt,
  };
  if (!next.pinnedBotId) delete next.pinnedBotId;
  if (!next.lastBotId) delete next.lastBotId;
  if (!next.lastThreadId) delete next.lastThreadId;
  const finalPlace = normalizePwaLastPlace(next.lastPlace);
  if (finalPlace) next.lastPlace = finalPlace;
  else delete next.lastPlace;
  await writePwaPrefs(next, idbFactory);
  return next;
}

export function rememberPwaLastPlace(
  ownerKey: string,
  place: PwaLastPlace,
  options: { idbFactory?: IDBFactory; now?: () => number; syncOnly?: boolean } = {},
): PwaLastPlace | null {
  if (!ownerKey) return null;
  const normalized = normalizePwaLastPlace(place);
  if (!normalized) return null;
  const updatedAt = (options.now ?? Date.now)();
  if (options.idbFactory === undefined) {
    writePwaLastPlaceSync(ownerKey, normalized, updatedAt);
  }
  const existing = activePrefs?.ownerKey === ownerKey ? activePrefs : null;
  const chatPatch = normalized.kind === "chat"
    ? {
        lastBotId: normalized.selectedId,
        lastThreadId: normalized.threadId,
      }
    : {};
  const nextActive: PwaPrefsRecord = {
    ownerKey,
    openPinnedOnLaunch: existing?.openPinnedOnLaunch ?? false,
    ...(existing?.pinnedBotId ? { pinnedBotId: existing.pinnedBotId } : {}),
    ...(existing?.lastBotId ? { lastBotId: existing.lastBotId } : {}),
    ...(existing?.lastThreadId ? { lastThreadId: existing.lastThreadId } : {}),
    ...chatPatch,
    lastPlace: normalized,
    updatedAt,
  };
  if (!nextActive.lastBotId) delete nextActive.lastBotId;
  if (!nextActive.lastThreadId) delete nextActive.lastThreadId;
  if (getPwaAuth()?.ownerKey === ownerKey || activePrefs?.ownerKey === ownerKey) {
    setActivePwaPrefs(nextActive);
  }
  if (options.syncOnly) {
    dirtyIdbLastPlaceOwners.add(ownerKey);
  } else {
    const needsIdbReconcile = dirtyIdbLastPlaceOwners.has(ownerKey);
    const unchanged =
      !needsIdbReconcile &&
      existing !== null &&
      samePwaLastPlace(existing.lastPlace, normalized) &&
      (normalized.kind !== "chat" ||
        (existing.lastBotId === normalized.selectedId && (existing.lastThreadId ?? undefined) === normalized.threadId));
    if (!unchanged) {
      void patchPwaPrefs(
        ownerKey,
        {
          ...chatPatch,
          lastPlace: normalized,
          updatedAt,
        },
        options.idbFactory,
        () => updatedAt,
      ).catch(() => {});
    }
  }
  return normalized;
}

export async function forgetDeletedPwaBot(
  ownerKey: string,
  botId: string,
  idbFactory?: IDBFactory,
  now: () => number = Date.now,
): Promise<PwaPrefsRecord | null> {
  if (!ownerKey || !botId) return null;
  const existing =
    (activePrefs?.ownerKey === ownerKey ? activePrefs : null) ??
    (await readPwaPrefs(ownerKey, idbFactory));
  const mirrored = idbFactory === undefined ? readPwaLastPlaceSync(ownerKey) : null;
  const merged = mergePrefsWithSyncPlace(ownerKey, existing, mirrored);
  if (!merged) return null;
  const clearPinned = merged.pinnedBotId === botId;
  const clearLastBot = merged.lastBotId === botId;
  const clearLastPlace = merged.lastPlace?.kind === "chat" && merged.lastPlace.selectedId === botId;
  if (!clearPinned && !clearLastBot && !clearLastPlace) return merged;
  const stampedAt = now();
  if (idbFactory === undefined && clearLastPlace) {
    writePwaLastPlaceSync(ownerKey, { kind: "home" }, stampedAt);
  }
  return patchPwaPrefs(
    ownerKey,
    {
      ...(clearPinned ? { pinnedBotId: undefined } : {}),
      ...(clearLastBot ? { lastBotId: undefined, lastThreadId: undefined } : {}),
      ...(clearLastPlace ? { lastPlace: { kind: "home" } } : {}),
      updatedAt: stampedAt,
    },
    idbFactory,
    () => stampedAt,
  );
}

export async function togglePinnedPwaBot(
  botId: string,
  ownerKey = getPwaAuth()?.ownerKey,
  idbFactory?: IDBFactory,
): Promise<PwaPrefsRecord | null> {
  if (!ownerKey || !botId) return null;
  const existing =
    (activePrefs?.ownerKey === ownerKey ? activePrefs : null) ??
    (await readPwaPrefs(ownerKey, idbFactory));
  const pinning = existing?.pinnedBotId !== botId;
  return patchPwaPrefs(
    ownerKey,
    pinning
      ? { pinnedBotId: botId, openPinnedOnLaunch: true }
      : { pinnedBotId: undefined },
    idbFactory,
  );
}

export function usePwaPrefs(): PwaPrefsRecord | null {
  const auth = getPwaAuth();
  const prefs = useSyncExternalStore(
    (listener) => {
      prefsListeners.add(listener);
      return () => prefsListeners.delete(listener);
    },
    getActivePwaPrefs,
    getActivePwaPrefs,
  );
  useEffect(() => {
    const ownerKey = auth?.ownerKey;
    if (!ownerKey || loadedPrefsOwnerKey === ownerKey) return;
    loadedPrefsOwnerKey = ownerKey;
    void readPwaPrefs(ownerKey).then((loaded) => {
      if (getPwaAuth()?.ownerKey !== ownerKey) return;
      if (loaded) setActivePwaPrefs(loaded);
    });
  }, [auth?.ownerKey]);
  return prefs;
}

export async function readPwaSnapshot(ownerKey: string, idbFactory?: IDBFactory): Promise<PwaSnapshotRecord | null> {
  if (!ownerKey) return null;
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return null;
  try {
    return await new Promise<PwaSnapshotRecord | null>((resolve) => {
      const tx = db.transaction(OMB_PWA_SNAPSHOT_STORE, "readonly");
      const req = tx.objectStore(OMB_PWA_SNAPSHOT_STORE).get(ownerKey);
      req.onsuccess = () => {
        if (!isValidSnapshotRecord(req.result, ownerKey)) {
          resolve(null);
          return;
        }
        resolve({
          ...req.result,
          bots: req.result.bots.map((bot) => trimBotForSnapshot(bot)),
          groups: req.result.groups.map((group) => trimGroupForSnapshot(group)),
        });
      };
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function writePwaSnapshot(
  input: Omit<PwaSnapshotRecord, "savedAt"> & { savedAt?: number },
  idbFactory?: IDBFactory,
  limit = PWA_SNAPSHOT_MESSAGE_LIMIT,
): Promise<PwaSnapshotRecord> {
  const record: PwaSnapshotRecord = {
    ownerKey: input.ownerKey,
    savedAt: input.savedAt ?? Date.now(),
    bots: input.bots.map((bot) => trimBotForSnapshot(bot, limit)),
    groups: input.groups.map((group) => trimGroupForSnapshot(group, limit)),
    sections: [...input.sections],
    config: input.config ?? null,
  };
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return record;
  const release = beginPwaIdbActivity();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OMB_PWA_SNAPSHOT_STORE, "readwrite");
      tx.objectStore(OMB_PWA_SNAPSHOT_STORE).put(record, record.ownerKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to persist PWA snapshot"));
      tx.onabort = () => reject(tx.error ?? new Error("Failed to persist PWA snapshot"));
    });
  } finally {
    release();
    db.close();
  }
  return record;
}

export async function deletePwaOwnerCache(ownerKey: string, idbFactory?: IDBFactory): Promise<void> {
  if (!ownerKey) return;
  dirtyIdbLastPlaceOwners.delete(ownerKey);
  if (idbFactory === undefined) {
    deletePwaLastPlaceSync(ownerKey);
  }
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction([OMB_PWA_PREFS_STORE, OMB_PWA_SNAPSHOT_STORE], "readwrite");
      tx.objectStore(OMB_PWA_PREFS_STORE).delete(ownerKey);
      tx.objectStore(OMB_PWA_SNAPSHOT_STORE).delete(ownerKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

/**
 * Clears poisoned PWA snapshot and `lastPlace` state in `omb-pwa-v1` / `localStorage` during
 * crash-loop recovery while leaving `omb-pwa-auth-v1` pairing credentials and DPoP keys untouched.
 */
export async function clearPwaSnapshotCachePreservingAuth(
  ownerKey?: string,
  idbFactory?: IDBFactory,
): Promise<void> {
  bootCache = null;
  activePrefs = null;
  loadedPrefsOwnerKey = null;
  dirtyIdbLastPlaceOwners.clear();
  if (idbFactory === undefined) {
    if (ownerKey) deletePwaLastPlaceSync(ownerKey);
    else clearAllPwaLastPlacesSync();
  }
  notifyPrefsListeners();
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return;
  const release = beginPwaIdbActivity();
  try {
    const hasSnapshot = db.objectStoreNames?.contains?.(OMB_PWA_SNAPSHOT_STORE) !== false;
    const hasPrefs = db.objectStoreNames?.contains?.(OMB_PWA_PREFS_STORE) !== false;
    const storeNames = [
      ...(hasSnapshot ? [OMB_PWA_SNAPSHOT_STORE] : []),
      ...(hasPrefs ? [OMB_PWA_PREFS_STORE] : []),
    ];
    if (!storeNames.length) return;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(storeNames, "readwrite");
      for (const name of storeNames) {
        const store = tx.objectStore(name);
        if (ownerKey) store.delete(ownerKey);
        else store.clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort cache cleanup; never block safe-mode boot.
  } finally {
    release();
    db.close();
  }
}

export function readQueryBotFromLocation(search?: string): string | null {
  const rawSearch = search ?? (typeof location !== "undefined" ? location.search : "");
  if (!rawSearch) return null;
  const bot = new URLSearchParams(rawSearch).get("bot")?.trim() ?? "";
  return bot || null;
}

export function resolvePwaLaunchSelection(input: {
  queryBotId?: string | null;
  prefs?: PwaPrefsRecord | null;
  defaultBotId?: string | null;
  bots: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups?: readonly Pick<Group, "id" | "threadId" | "tasks">[];
}): { selectedId: string; threadId?: string; source: "query" | "last" | "default" | "first" } {
  const resolved = resolvePwaLaunchPlace({
    queryBotId: input.queryBotId,
    lastPlace: input.prefs?.lastPlace,
    lastBotId: input.prefs?.lastBotId,
    lastThreadId: input.prefs?.lastThreadId,
    defaultBotId: input.defaultBotId,
    bots: input.bots,
    groups: input.groups,
    phoneLayout: false,
  });
  const source: "query" | "last" | "default" | "first" =
    resolved.source === "query"
      ? "query"
      : resolved.source === "last-place" || resolved.source === "last"
        ? "last"
        : resolved.source === "default"
          ? "default"
          : "first";
  return {
    selectedId: resolved.selectedId,
    ...(resolved.threadId ? { threadId: resolved.threadId } : {}),
    source,
  };
}

export function resolvePwaLaunchPlaceFromPrefs(input: {
  queryBotId?: string | null;
  hasDeepLink?: boolean;
  prefs?: PwaPrefsRecord | null;
  defaultBotId?: string | null;
  bots?: readonly Pick<Bot, "id" | "hidden" | "threadId" | "tasks">[];
  groups?: readonly Pick<Group, "id" | "threadId" | "tasks">[];
  phoneLayout?: boolean;
}): ResolvedPwaLaunchPlace {
  return resolvePwaLaunchPlace({
    queryBotId: input.queryBotId,
    hasDeepLink: input.hasDeepLink,
    lastPlace: input.prefs?.lastPlace,
    lastBotId: input.prefs?.lastBotId,
    lastThreadId: input.prefs?.lastThreadId,
    defaultBotId: input.defaultBotId,
    bots: input.bots,
    groups: input.groups,
    phoneLayout: input.phoneLayout,
  });
}

export async function preloadPwaBootCache(
  auth: Pick<PwaAuthRecord, "ownerKey" | "defaultBotId">,
  options: { idb?: IDBFactory; search?: string } = {},
): Promise<PwaBootCache | null> {
  // Read snapshot, prefs, and outbox in a single IndexedDB connection & readonly transaction to reduce iOS WebKit open/lock churn.
  const db = await openPwaDb(options.idb).catch(() => null);
  let snapshot: PwaSnapshotRecord | null = null;
  let prefs: PwaPrefsRecord | null = null;
  let outbox: unknown[] = [];
  if (db) {
    const release = beginPwaIdbActivity();
    try {
      const hasSnapshot = db.objectStoreNames?.contains?.(OMB_PWA_SNAPSHOT_STORE) !== false;
      const hasPrefs = db.objectStoreNames?.contains?.(OMB_PWA_PREFS_STORE) !== false;
      const hasOutbox = db.objectStoreNames?.contains?.(OMB_PWA_OUTBOX_STORE) === true;
      const storeNames = [
        ...(hasSnapshot ? [OMB_PWA_SNAPSHOT_STORE] : []),
        ...(hasPrefs ? [OMB_PWA_PREFS_STORE] : []),
        ...(hasOutbox ? [OMB_PWA_OUTBOX_STORE] : []),
      ];
      if (storeNames.length > 0) {
        [snapshot, prefs, outbox] = await new Promise<[PwaSnapshotRecord | null, PwaPrefsRecord | null, unknown[]]>((resolve) => {
          let snapVal: PwaSnapshotRecord | null = null;
          let prefsVal: PwaPrefsRecord | null = null;
          let outboxVal: unknown[] = [];
          let pending = 0;
          let finished = false;
          const finish = (val: [PwaSnapshotRecord | null, PwaPrefsRecord | null, unknown[]]) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            resolve(val);
          };
          const timer = setTimeout(() => finish([snapVal, prefsVal, outboxVal]), 5000);
          const maybeDone = () => {
            if (!finished && pending <= 0) {
              finish([snapVal, prefsVal, outboxVal]);
            }
          };
          try {
            const tx = db.transaction(storeNames, "readonly");
            tx.onerror = () => finish([snapVal, prefsVal, outboxVal]);
            tx.onabort = () => finish([snapVal, prefsVal, outboxVal]);
            if (hasSnapshot) {
              pending += 1;
              const req = tx.objectStore(OMB_PWA_SNAPSHOT_STORE).get(auth.ownerKey);
              req.onsuccess = () => {
                if (isValidSnapshotRecord(req.result, auth.ownerKey)) {
                  snapVal = {
                    ...req.result,
                    bots: req.result.bots.map((bot) => trimBotForSnapshot(bot)),
                    groups: req.result.groups.map((group) => trimGroupForSnapshot(group)),
                  };
                }
                pending -= 1;
                maybeDone();
              };
              req.onerror = () => { pending -= 1; maybeDone(); };
            }
            if (hasPrefs) {
              pending += 1;
              const req = tx.objectStore(OMB_PWA_PREFS_STORE).get(auth.ownerKey);
              req.onsuccess = () => {
                prefsVal = isValidPrefsRecord(req.result, auth.ownerKey) ? req.result : null;
                pending -= 1;
                maybeDone();
              };
              req.onerror = () => { pending -= 1; maybeDone(); };
            }
            if (hasOutbox) {
              const store = tx.objectStore(OMB_PWA_OUTBOX_STORE);
              if (typeof store.getAll === "function") {
                pending += 1;
                const req = store.getAll();
                req.onsuccess = () => {
                  outboxVal = Array.isArray(req.result) ? req.result : [];
                  pending -= 1;
                  maybeDone();
                };
                req.onerror = () => { pending -= 1; maybeDone(); };
              }
            }
            maybeDone();
          } catch {
            finish([null, null, []]);
          }
        });
      }
    } finally {
      release();
      db.close();
    }
  }
  const mirrored = options.idb === undefined ? readPwaLastPlaceSync(auth.ownerKey) : null;
  const mergedPrefs = mergePrefsWithSyncPlace(auth.ownerKey, prefs, mirrored);
  if (
    mirrored &&
    mergedPrefs &&
    (!prefs || !samePwaLastPlace(normalizePwaLastPlace(prefs.lastPlace), mergedPrefs.lastPlace))
  ) {
    dirtyIdbLastPlaceOwners.add(auth.ownerKey);
    void writePwaPrefs(mergedPrefs, options.idb).catch(() => {});
  }
  if (mergedPrefs) setActivePwaPrefs(mergedPrefs);
  if (!snapshot) return null;
  const cache: PwaBootCache = {
    ownerKey: auth.ownerKey,
    snapshot,
    prefs: mergedPrefs,
    outbox,
    queryBotId: readQueryBotFromLocation(options.search),
    hasDeepLink: hasPwaDeepLinkInLocation(options.search),
    defaultBotId: auth.defaultBotId,
  };
  bootCache = cache;
  return cache;
}

export function setBootPwaCache(cache: PwaBootCache | null): void {
  bootCache = cache;
  if (cache?.prefs) setActivePwaPrefs(cache.prefs);
}

export function peekBootPwaCache(): PwaBootCache | null {
  return bootCache;
}

export function consumeBootPwaCache(): PwaBootCache | null {
  const current = bootCache;
  bootCache = null;
  return current;
}

export function resetPwaCacheForTests(): void {
  bootCache = null;
  activePrefs = null;
  loadedPrefsOwnerKey = null;
  dirtyIdbLastPlaceOwners.clear();
  clearAllPwaLastPlacesSync();
  notifyPrefsListeners();
}

export function clearPwaMemoryCaches(): void {
  bootCache = null;
  activePrefs = null;
  loadedPrefsOwnerKey = null;
  dirtyIdbLastPlaceOwners.clear();
  notifyPrefsListeners();
}
