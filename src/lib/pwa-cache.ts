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

export const PWA_SNAPSHOT_MESSAGE_LIMIT = 50;
export const PWA_SNAPSHOT_TASK_LIMIT = 40;

export interface PwaPrefsRecord {
  ownerKey: string;
  pinnedBotId?: string;
  openPinnedOnLaunch: boolean;
  lastBotId?: string;
  lastThreadId?: string;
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
  defaultBotId?: string;
}

let bootCache: PwaBootCache | null = null;
let activePrefs: PwaPrefsRecord | null = null;
let loadedPrefsOwnerKey: string | null = null;
const prefsListeners = new Set<() => void>();

function notifyPrefsListeners(): void {
  for (const listener of prefsListeners) listener();
}

export function getActivePwaPrefs(): PwaPrefsRecord | null {
  const auth = getPwaAuth();
  if (!auth) return activePrefs;
  return activePrefs?.ownerKey === auth.ownerKey ? activePrefs : null;
}

export function setActivePwaPrefs(prefs: PwaPrefsRecord | null): void {
  activePrefs = prefs;
  loadedPrefsOwnerKey = prefs?.ownerKey ?? null;
  notifyPrefsListeners();
}

export function trimBotForSnapshot(bot: Bot, limit = PWA_SNAPSHOT_MESSAGE_LIMIT): Bot {
  const nonOptimistic = bot.messages.filter((message) => !message.id.startsWith("optimistic-"));
  const sliced = nonOptimistic.length > limit;
  const messages = sliced ? nonOptimistic.slice(-limit) : nonOptimistic;
  const rawTasks = bot.tasks?.filter(
    (task) => !task.routineRunId || task.threadId === bot.threadId || task.busy === true || task.activity === "working",
  );
  const cappedTasks = rawTasks && rawTasks.length > PWA_SNAPSHOT_TASK_LIMIT
    ? (() => {
        const pinnedOrActive = rawTasks.filter(
          (task) => task.threadId === bot.threadId || task.threadId === bot.mainThreadId || task.pinned === true || task.busy === true,
        );
        const keptIds = new Set(pinnedOrActive.map((task) => task.threadId));
        const recent = rawTasks
          .filter((task) => !keptIds.has(task.threadId))
          .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
          .slice(0, Math.max(0, PWA_SNAPSHOT_TASK_LIMIT - pinnedOrActive.length));
        return [...pinnedOrActive, ...recent];
      })()
    : rawTasks;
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
  const messages = sliced ? nonOptimistic.slice(-limit) : nonOptimistic;
  const tasks = group.tasks?.map((task) => ({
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
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return null;
  try {
    return await new Promise<PwaPrefsRecord | null>((resolve) => {
      const tx = db.transaction(OMB_PWA_PREFS_STORE, "readonly");
      const req = tx.objectStore(OMB_PWA_PREFS_STORE).get(ownerKey);
      req.onsuccess = () => resolve(isValidPrefsRecord(req.result, ownerKey) ? req.result : null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function writePwaPrefs(prefs: PwaPrefsRecord, idbFactory?: IDBFactory): Promise<void> {
  const db = await openPwaDb(idbFactory).catch(() => null);
  if (!db) return;
  const release = beginPwaIdbActivity();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(OMB_PWA_PREFS_STORE, "readwrite");
      tx.objectStore(OMB_PWA_PREFS_STORE).put(prefs, prefs.ownerKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to persist PWA prefs"));
      tx.onabort = () => reject(tx.error ?? new Error("Failed to persist PWA prefs"));
    });
    if (getPwaAuth()?.ownerKey === prefs.ownerKey || activePrefs?.ownerKey === prefs.ownerKey) {
      setActivePwaPrefs(prefs);
    }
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
  const existing =
    (activePrefs?.ownerKey === ownerKey ? activePrefs : null) ??
    (await readPwaPrefs(ownerKey, idbFactory));
  const next: PwaPrefsRecord = {
    ownerKey,
    openPinnedOnLaunch: existing?.openPinnedOnLaunch ?? true,
    ...(existing?.pinnedBotId ? { pinnedBotId: existing.pinnedBotId } : {}),
    ...(existing?.lastBotId ? { lastBotId: existing.lastBotId } : {}),
    ...(existing?.lastThreadId ? { lastThreadId: existing.lastThreadId } : {}),
    ...patch,
    updatedAt: patch.updatedAt ?? now(),
  };
  if (!next.pinnedBotId) delete next.pinnedBotId;
  if (!next.lastBotId) delete next.lastBotId;
  if (!next.lastThreadId) delete next.lastThreadId;
  await writePwaPrefs(next, idbFactory);
  return next;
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
}): { selectedId: string; threadId?: string; source: "query" | "pinned" | "last" | "default" | "first" } {
  const groups = input.groups ?? [];
  const hasVisibleBot = (id: string | undefined | null): id is string =>
    Boolean(id && input.bots.some((b) => b.id === id && !b.hidden));
  const hasConversation = (id: string | undefined | null): id is string =>
    Boolean(id && (input.bots.some((b) => b.id === id && !b.hidden) || groups.some((g) => g.id === id)));

  if (hasConversation(input.queryBotId)) {
    return { selectedId: input.queryBotId, source: "query" };
  }
  if (input.prefs?.openPinnedOnLaunch && hasVisibleBot(input.prefs.pinnedBotId)) {
    const pinnedBot = input.bots.find((b) => b.id === input.prefs?.pinnedBotId);
    const matchesLastThread =
      input.prefs.lastBotId === input.prefs.pinnedBotId &&
      input.prefs.lastThreadId &&
      (pinnedBot?.threadId === input.prefs.lastThreadId ||
        pinnedBot?.tasks?.some((t) => t.threadId === input.prefs?.lastThreadId));
    return {
      selectedId: input.prefs.pinnedBotId,
      ...(matchesLastThread ? { threadId: input.prefs.lastThreadId } : {}),
      source: "pinned",
    };
  }
  if (hasConversation(input.prefs?.lastBotId)) {
    const lastId = input.prefs!.lastBotId!;
    const bot = input.bots.find((b) => b.id === lastId);
    const group = groups.find((g) => g.id === lastId);
    const wantedThread = input.prefs?.lastThreadId;
    const threadValid = Boolean(
      wantedThread &&
        ((bot && (bot.threadId === wantedThread || bot.tasks?.some((t) => t.threadId === wantedThread))) ||
          (group && (group.threadId === wantedThread || group.tasks?.some((t) => t.threadId === wantedThread)))),
    );
    return {
      selectedId: lastId,
      ...(threadValid && wantedThread ? { threadId: wantedThread } : {}),
      source: "last",
    };
  }
  if (hasVisibleBot(input.defaultBotId)) {
    return { selectedId: input.defaultBotId, source: "default" };
  }
  const first = input.bots.find((b) => !b.hidden)?.id ?? input.bots[0]?.id ?? groups[0]?.id ?? "";
  return { selectedId: first, source: "first" };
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
  if (prefs) setActivePwaPrefs(prefs);
  if (!snapshot) return null;
  const cache: PwaBootCache = {
    ownerKey: auth.ownerKey,
    snapshot,
    prefs,
    outbox,
    queryBotId: readQueryBotFromLocation(options.search),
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
  notifyPrefsListeners();
}

export function clearPwaMemoryCaches(): void {
  bootCache = null;
  activePrefs = null;
  loadedPrefsOwnerKey = null;
  notifyPrefsListeners();
}
