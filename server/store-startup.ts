import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import { recoverThreadGrantsOnce } from "./always-allow.ts";
import { DATA_DIR, loadBrowserProfileIdAliases } from "./config.ts";
import { repairLegacyWorkThreads } from "./legacy-work-threads.ts";
import * as mdb from "./message-db.ts";
import { BOTS_FILE, type RegistryStore } from "./registry-store.ts";
import { normalizeLoadedBotTasks, normalizeLoadedBots, normalizeLoadedGroups } from "./store-bootstrap.ts";
import { titleFromMessage } from "./thread-title.ts";
import type {
  BotRecord,
  GroupRecord,
  Message,
  TaskClosedBy,
  TaskOpenedBy,
} from "./store.ts";

const THREAD_MODEL_COPIES_CLEARED = join(DATA_DIR, "thread-model-copies-cleared");
const ASKED_AT_FILLED = join(DATA_DIR, "asked-at-filled");

export interface StoreStartupDeps {
  readonly dataDir?: string;
  readonly botsFile?: string;
  readonly threadModelCopiesClearedFile?: string;
  readonly askedAtFilledFile?: string;
  readonly existsSync?: (path: string) => boolean;
  readonly mkdirSync?: (path: string, options: { recursive: boolean }) => void;
  readonly writeFileAtomic?: (path: string, content: string, options: { mode: number }) => void;
  readonly loadBrowserProfileIdAliases?: () => ReadonlyMap<string, string>;
  readonly repairLegacyWorkThreads?: typeof repairLegacyWorkThreads;
  readonly recoverThreadGrantsOnce?: typeof recoverThreadGrantsOnce;
  readonly readThread?: typeof mdb.readThread;
  readonly latestMessageAts?: typeof mdb.latestMessageAts;
  readonly latestPersonLineAts?: typeof mdb.latestPersonLineAts;
  readonly now?: () => number;
}

export interface StoreStartupHost {
  readonly registry: Pick<RegistryStore, "loadBots" | "loadGroups">;
  readonly getBots: () => BotRecord[];
  readonly setBots: (bots: BotRecord[]) => void;
  readonly getGroups: () => GroupRecord[];
  readonly setGroups: (groups: GroupRecord[]) => void;
  readonly bot: (id: string) => BotRecord | null;
  readonly messagesFor: (threadId: string) => Message[];
  readonly messagesFile: (threadId: string) => string;
  readonly isProjectEmoji: (value: unknown) => value is string;
  readonly rememberSections: (names: (string | undefined)[]) => void;
  readonly saveBots: (bots?: BotRecord[], registerSections?: boolean) => void;
  readonly saveGroups: (groups?: GroupRecord[], registerSections?: boolean) => void;
}

export function firstStoreUserLine(host: Pick<StoreStartupHost, "messagesFor">, threadId: string): string | null {
  const first = host.messagesFor(threadId).find((m) => m.role === "user" && m.kind === "text" && m.text?.trim());
  return first?.text ? titleFromMessage(first.text) : null;
}

export function bootstrapStore(host: StoreStartupHost, deps: StoreStartupDeps = {}): void {
  const dataDir = deps.dataDir ?? DATA_DIR;
  const botsFile = deps.botsFile ?? BOTS_FILE;
  const threadModelCopiesClearedFile = deps.threadModelCopiesClearedFile ?? THREAD_MODEL_COPIES_CLEARED;
  const askedAtFilledFile = deps.askedAtFilledFile ?? ASKED_AT_FILLED;
  const fileExists = deps.existsSync ?? existsSync;
  const makeDir = deps.mkdirSync ?? mkdirSync;
  const writeAtomic = deps.writeFileAtomic ?? writeFileAtomic;
  const readBrowserAliases = deps.loadBrowserProfileIdAliases ?? loadBrowserProfileIdAliases;
  const repairLegacyWork = deps.repairLegacyWorkThreads ?? repairLegacyWorkThreads;
  const recoverGrants = deps.recoverThreadGrantsOnce ?? recoverThreadGrantsOnce;
  const readLegacyThread = deps.readThread ?? mdb.readThread;

  makeDir(dataDir, { recursive: true });
  // An unreadable bots.json must never read as "every member was deleted".
  let botsLoaded = false;
  try {
    const loadedBots = host.registry.loadBots();
    host.setBots(loadedBots);
    botsLoaded = Array.isArray(loadedBots);
  } catch {
    host.setBots([]);
  }
  try {
    host.setGroups(host.registry.loadGroups());
  } catch {
    host.setGroups([]);
  }
  const bots = host.getBots();
  const groups = host.getGroups();
  host.rememberSections([...bots, ...groups].map((record) => record.section));
  // Before the grant recovery below sets a thread to Ask: that Ask is not the legacy default's.
  const legacyWork = repairLegacyWork(dataDir, bots, botsLoaded || !fileExists(botsFile));
  let botsMigrated = Boolean(legacyWork?.changed);
  const browserProfileAliases = readBrowserAliases();
  if (normalizeLoadedBots(bots, { browserProfileAliases })) botsMigrated = true;
  if (recoverGrants(dataDir, bots)) botsMigrated = true;
  const botIds = new Set(bots.map((b) => b.id));
  const groupsMigrated = normalizeLoadedGroups(groups, {
    botsLoaded,
    botIds,
    firstUserLine: (threadId) => firstStoreUserLine(host, threadId),
  });
  if (groupsMigrated) host.saveGroups();
  const clearModelCopies = !fileExists(threadModelCopiesClearedFile) && (botsLoaded || !fileExists(botsFile));
  const fillAskedAts = !fileExists(askedAtFilledFile) && (botsLoaded || !fileExists(botsFile));
  if (normalizeLoadedBotTasks(bots, {
    clearModelCopies,
    isProjectEmoji: host.isProjectEmoji,
    firstUserLine: (threadId) => firstStoreUserLine(host, threadId),
  })) botsMigrated = true;
  if (botsMigrated) host.saveBots();
  legacyWork?.done();
  if (clearModelCopies) {
    writeAtomic(threadModelCopiesClearedFile, "Threads follow their bot's model; the copies older builds made are cleared.\n", { mode: 0o600 });
  }
  const knownThreads = new Set([
    ...bots.flatMap((b) => [b.threadId, ...(b.tasks ?? []).map((task) => task.threadId)]),
    ...groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]),
  ]);
  for (const threadId of knownThreads) {
    const legacyFile = host.messagesFile(threadId);
    if (fileExists(legacyFile)) readLegacyThread(threadId, legacyFile);
  }
  // After the transcript migration, so each stamp sees its thread's newest message.
  repairStoreThreadUpdatedAts(host, deps);
  if (fillAskedAts) fillStoreTaskAskedAts(host, deps);
  // After the roster loads, so identity resolution sees which opener ids are live.
  repairStoreDuplicatePairConversations(host, deps);
}

/** Never moves a stamp backwards: a clock skew must not reshuffle the list on every boot. */
export function repairStoreThreadUpdatedAts(
  host: Pick<StoreStartupHost, "getBots" | "getGroups" | "saveBots" | "saveGroups">,
  deps: Pick<StoreStartupDeps, "latestMessageAts"> = {},
): void {
  const latestMessageAts = deps.latestMessageAts ?? mdb.latestMessageAts;
  const botTasks = host.getBots().flatMap((bot) => bot.tasks ?? []);
  const groupTasks = host.getGroups().flatMap((group) => group.tasks ?? []);
  const latest = latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId));
  const latestOrder = latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId), true);
  let botsDirty = false;
  let groupsDirty = false;
  const repair = (task: { threadId: string; createdAt: number; updatedAt?: number; lastThreadOrderAt?: number }) => {
    const fromMessages = latest.get(task.threadId);
    const next = fromMessages !== undefined && (task.updatedAt === undefined || fromMessages > task.updatedAt)
      ? fromMessages
      : task.updatedAt ?? task.createdAt;
    const fromOrder = latestOrder.get(task.threadId);
    const orderAt = fromOrder === undefined ? task.lastThreadOrderAt : Math.max(task.lastThreadOrderAt ?? task.createdAt, fromOrder);
    const changed = task.updatedAt !== next || task.lastThreadOrderAt !== orderAt;
    task.updatedAt = next;
    task.lastThreadOrderAt = orderAt;
    return changed;
  };
  for (const task of botTasks) if (repair(task)) botsDirty = true;
  for (const task of groupTasks) if (repair(task)) groupsDirty = true;
  if (botsDirty) host.saveBots();
  if (groupsDirty) host.saveGroups();
}

export function fillStoreTaskAskedAts(
  host: Pick<StoreStartupHost, "getBots" | "saveBots">,
  deps: Pick<StoreStartupDeps, "askedAtFilledFile" | "latestPersonLineAts" | "writeFileAtomic"> = {},
): void {
  const latestPersonLineAts = deps.latestPersonLineAts ?? mdb.latestPersonLineAts;
  const writeAtomic = deps.writeFileAtomic ?? writeFileAtomic;
  const askedAtFilledFile = deps.askedAtFilledFile ?? ASKED_AT_FILLED;
  const tasks = host.getBots().flatMap((bot) => bot.tasks ?? []).filter((task) => task.askedAt === undefined && !task.routineRunId);
  const asked = latestPersonLineAts(tasks.map((task) => task.threadId));
  for (const task of tasks) {
    const at = asked.get(task.threadId);
    if (at !== undefined) task.askedAt = at;
  }
  if (asked.size) host.saveBots();
  writeAtomic(askedAtFilledFile, "Threads from before askedAt have it from the lines people wrote there.\n", { mode: 0o600 });
}

function openerIdentity(host: Pick<StoreStartupHost, "getBots" | "bot">, openedBy: TaskOpenedBy): string {
  if (host.bot(openedBy.botId)) return openedBy.botId;
  const named = host.getBots().filter((bot) => bot.name === openedBy.name);
  return named.length === 1 ? named[0].id : openedBy.botId;
}

/** At most one live pair row per (recipient, sender identity); extra rows become closed plain threads, never deleted. */
export function repairStoreDuplicatePairConversations(
  host: Pick<StoreStartupHost, "getBots" | "bot" | "saveBots">,
  deps: Pick<StoreStartupDeps, "now"> = {},
): void {
  const now = deps.now ?? Date.now;
  let botsDirty = false;
  type SweepTask = { openedBy?: TaskOpenedBy; closedBy?: TaskClosedBy };
  const sweep = (tasks: SweepTask[] | undefined, repaired: () => void) => {
    const pairs = new Map<string, SweepTask[]>();
    for (const task of tasks ?? []) {
      const by = task.openedBy;
      if (by?.kind !== "pair" || task.closedBy) continue;
      const identity = openerIdentity(host, by);
      pairs.set(identity, [...(pairs.get(identity) ?? []), task]);
    }
    for (const rows of pairs.values()) {
      for (const duplicate of rows.slice(1)) {
        const by = duplicate.openedBy!;
        const identity = openerIdentity(host, by);
        const { kind: _kind, ...opened } = by;
        duplicate.openedBy = opened;
        duplicate.closedBy = {
          botId: identity,
          name: host.bot(identity)?.name ?? by.name,
          at: now(),
        };
        repaired();
      }
    }
  };
  for (const bot of host.getBots()) sweep(bot.tasks, () => { botsDirty = true; });
  if (botsDirty) host.saveBots();
}
