import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "./atomic.ts"; import { BOTS_FILE, JsonRegistry, type RegistryDurability, type RegistryStore } from "./registry-store.ts"; import { discardNativeLog } from "./drivers/native.ts";
import { commitRegistryChange } from "./registry-save.ts";
import { reorderInPlace } from "../shared/bot-order.ts";
import { ensureSections, readSections } from "./section-context.ts";
import type { TeamComputers } from "./team-computers.ts";
import { ACTIVITY_BUSY, RoomActivities } from "./room-activities.ts";
import { DATA_DIR, EVENTS_DIR, NATIVE_DIR, loadBrowserProfileIdAliases } from "./config.ts";
import * as mdb from "./message-db.ts";
import type { Command } from "./commands.ts";
import { taskIn } from "./thread-lookup.ts";
import type { Destination } from "./surface.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { approvalModeFor, modelSwitchNeedsAsk, threadApproval, type ApprovalMode } from "../shared/approval-mode.ts";
import type { ComputerEngineMove } from "./computer-engine-removal.ts";
import { planRetireInstances, renameBotInstances, type RetireInstancesOptions } from "./store-instances.ts";
import type { TeamSetupRequest, TeamSetupResult } from "../shared/team-setup.ts";
import type { GroupGoalRunCardData } from "../shared/group-goal-run.ts";
import { resolveMentions } from "../shared/room-mentions.ts";
import type { HandedState } from "./delta-context.ts";
import type { AgentPart, PartPair, RoomPart } from "./package-parts.ts";
import type {
  BotActivity, GroupTask as GroupTaskRecord,
  TaskClosedBy, TaskOpenedBy, TaskUsage, WireBot, WireGroup,
  WireMessage, WireTask, BotProject as BotProjectRecord,
} from "../shared/wire.ts";
import { recoverThreadGrantsOnce, type GrantRewrite } from "./always-allow.ts";
import { createDefaultBot, type DefaultBotIntro } from "./default-bot.ts";
import { sharedUnlessRestricted, type NewBotSharingRule } from "./new-bot-sharing.ts";
import { ThreadCache, type ThreadState } from "./thread-cache.ts";
import { messagesBefore, newestMessageId } from "./thread-history.ts";
import { titleFromMessage } from "./thread-title.ts";
import type { NewThreadLevel } from "./task-record.ts";
import { repairLegacyWorkThreads } from "./legacy-work-threads.ts";
import { createThreadBotIndex } from "./thread-bot-index.ts";
import { activeGroupTask, groupTaskByThread, groupTasks } from "./group-task-state.ts";
import { normalizeLoadedBotTasks, normalizeLoadedBots, normalizeLoadedGroups } from "./store-bootstrap.ts";
import {
  createStoreGroup,
  createStoreGroupTask,
  deleteStoreGroup,
  deleteStoreGroupTasks,
  forkStoreGroupTask,
  markStoreGroupThreadUnread,
  patchStoreGroup,
  patchStoreGroupTask,
  reconcileStoreInterruptedGroupGoals,
  retitleStoreGroupTask,
  switchStoreGroupTask,
  titleStoreGroupTaskFromFirstMessage,
  type GroupCreateSetup,
  type GroupPatch,
  type GroupStoreHost,
} from "./store-groups.ts";
import {
  applyStoreModelDefault,
  applyStoreTeamSetup,
  clearStoreVoiceSelections,
  createStoreBot,
  deleteStoreBot,
  isStoreBotBusyForRoomThread,
  patchStoreBot,
  patchStoreBotProfile,
  refreshStoreBotActivity,
  setStoreAgentInstructions,
  setStoreBotActivity,
  setStoreTaskActivity,
  withDefaultModel,
  type BotCreateOptions,
  type BotCreateProfile,
  type BotProfileUpdate,
  type BotStoreHost,
} from "./store-bots.ts";
import {
  appendStoreMessage,
  branchStoreMessage,
  dismissStoreOnboardingCard,
  importStoreTranscript,
  insertStoreMessageAfter,
  loadStoreThread,
  markStoreTerminalAssistantMessage,
  patchStoreMessage,
  setStoreActiveLeaf,
  setStoreReaction,
  storeActivePath,
  storeMessagesTail,
  type MessageStoreHost,
} from "./store-messages.ts";
import {
  addStoreTaskUsage,
  clearStoreAutoSurfacePins,
  createStoreTask,
  deleteStoreTasks,
  followStoreBotModel,
  forkStoreTask,
  markStoreTaskDispatched,
  patchStoreTask,
  pinStoreGroupCwd,
  pinStoreTaskCwd,
  refreshStoreTaskPermissions,
  retitleStoreTask,
  rewriteStoreGrants,
  setStoreAllThreadApprovalMode,
  setStoreHandedMessages,
  setStoreResumeCursor,
  setStoreTaskAskedAt,
  setStoreTaskClosedBy,
  setStoreTaskOpenedBy,
  suggestStoreTaskLink,
  switchStoreTask,
  switchStoreTaskModel,
  TASK_PATCH_FIELDS,
  titleStoreTaskFromFirstMessage,
  unpinStoreTaskCwd,
  type TaskStoreHost,
} from "./store-tasks.ts";
import {
  changeEmptyStoreSection,
  deleteStoreSection,
  renameStoreSection,
  sectionKey,
  setStoreBotsSection,
  setStoreChiefOfStaff,
  updateStoreTeamMembers,
  type SectionStoreHost,
} from "./store-sections.ts";
export { sectionKey };
export { titleFromMessage, UNTITLED_TASK } from "./thread-title.ts";
export { threadTitleFrom, UNTITLED_THREAD } from "./task-record.ts";
export { titleFromLlm } from "./thread-title.ts";
export { normalizeGroupDefaultResponder, roomResponders, pruneRoomHolds } from "./room-response.ts";
export type {
  BotActivity, GroupDefaultResponder, OptionCardData,
  SecretRequestCardData, Surface, TaskClosedBy, TaskOpenedBy, TaskUsage,
} from "../shared/wire.ts";
export type { GroupTask as GroupTaskRecord, BotProject as BotProjectRecord } from "../shared/wire.ts";
export type { InstalledPlaybook, InstalledPackageMetadata, MausColor, MausExpression } from "../shared/wire.ts";

export type Message = WireMessage & { /** The turn an attach_file line was sent in; never makes it that turn's reply. */ sentInTurn?: string };

export interface GroupPackageStamp {
  installId: string;
  key: string;
  memberKeys: string[];
  parts: Record<RoomPart, PartPair>;
}

export type GroupRecord = Omit<WireGroup, "working" | "usage"> & { installedPackage?: GroupPackageStamp };
export type GroupWirePrivateKeys = "installedPackage";
export type GroupWireProjection = Omit<GroupRecord, GroupWirePrivateKeys> & Pick<WireGroup, "usage"> & { working: boolean };
export type GroupWireProjectionIsExact = AssertExact<WireGroup, GroupWireProjection> & AssertSameKeys<WireGroup, GroupWireProjection>;
export const groupWireProjectionIsExact: GroupWireProjectionIsExact = true;

// Unicode counts a lone digit, skin tone or regional indicator as an emoji component, not an emoji.
const projectEmojiPattern = new RegExp("^(?!\\p{Emoji_Component}$)(?:\\p{RGI_Emoji}|[\\p{Emoji}--\\p{Emoji_Component}])$", "v");
export function isProjectEmoji(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && projectEmojiPattern.exec(value)?.[0] === value;
}

export interface TaskRecord extends Omit<WireTask, TaskWireDerivedKeys> {
  resumeCursors: Record<string, unknown>;
  lastInstanceId?: string;
  handedMessages?: Record<string, HandedState>;
  appliedCompactionId?: string;
  contextFloor?: number;
  lastContextModel?: string;
  /** Absent (legacy) may be a person's choice: only an "auto" pin yields to a Works on change. */
  surfaceSource?: "user" | "auto";
  /** Epoch ms a person last wrote here: never a teammate, routine, webhook, the bot itself or a Slack relay. */
  askedAt?: number;
}

export type TaskWirePrivateKeys = "resumeCursors" | "lastInstanceId" | "handedMessages" | "appliedCompactionId" | "contextFloor" | "lastContextModel" | "surfaceSource" | "askedAt";
export type TaskWireDerivedKeys = "surfaceAuto" | "followsBotModel";
export type TaskWireProjection = Pick<TaskRecord, Exclude<keyof TaskRecord, TaskWirePrivateKeys>> & Pick<WireTask, TaskWireDerivedKeys>;
type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type AssertSameKeys<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : never) : never;
/** TS lets an optional extra field through (a type without it still extends {field?: T}), so keys are checked too. */
export type TaskWireProjectionIsExact = AssertExact<WireTask, TaskWireProjection> & AssertSameKeys<WireTask, TaskWireProjection>;
export const taskWireProjectionIsExact: TaskWireProjectionIsExact = true;

export function toWireTask(task: TaskRecord, botModel: ModelSelection): WireTask {
  const { resumeCursors: _resumeCursors, lastInstanceId: _lastInstanceId, handedMessages: _handedMessages,
    appliedCompactionId: _appliedCompactionId, contextFloor: _contextFloor, lastContextModel: _lastContextModel,
    surfaceSource, askedAt: _askedAt, ...stored } = task;
  const wire: WireTask = { ...stored, modelSelection: structuredClone(task.modelSelection ?? botModel), followsBotModel: task.modelSelection === undefined };
  return surfaceSource === "auto" && wire.surface !== undefined ? { ...wire, surfaceAuto: true } : wire;
}

export type TaskPatch = Partial<Pick<TaskRecord, typeof TASK_PATCH_FIELDS[number]>>;

export type GroupTaskPatch = Partial<Pick<GroupTaskRecord, "title" | "titleMode" | "pinned">> & { turnTimeoutMinutes?: number | null; archivedAt?: number | null; activity?: "waiting-on-you" | null; owner?: NonNullable<GroupTaskRecord["owner"]> | null };


export { ACTIVITY_BUSY };

export type StoreChange =
  | { type: "sections" }
  | { type: "message"; threadId: string; message: Message }
  | { type: "message.patch"; threadId: string; message: Message }
  | { type: "thread"; threadId: string; activeLeafId: string }
  | { type: "thread.deleted"; threadId: string }
  | { type: "bot"; botId: string; /** Only this thread of the bot changed, besides the bot's own fields. */ threadId?: string }
  | { type: "bot.deleted"; botId: string }
  /** The fleet or the rooms were reordered as a whole; the broadcast carries every id in its new place. */
  | { type: "bots.order" } | { type: "groups.order" }
  | { type: "group"; groupId: string }
  | { type: "group.deleted"; groupId: string };

export interface BotRecord extends Omit<WireBot, "avatarUrl" | "tasks"> {
  tasks?: TaskRecord[];
  avatarUrl?: string;
  resumeCursors: Record<string, unknown>; /** Set on a stand-in: the place this bot lives in, and its id there. */ home?: { place: string; placeName: string; botId: string; /** What that place is, as the sidebar's rows say it. */ kind?: "computer" | "cloud"; /** It cannot be reached now: the link is off or its place is unlinked ("off"), or its place no longer has it ("missing"). */ gone?: "off" | "missing" }; mainThreadChoice?: string; // mainThreadChoice ("Set as main thread") is host-only; clients get mainThreadId.
  /** Elevation journal: Full/Custom runs as Ask until Electron confirms the prepared reply; a marker surviving a restart is revoked on load. */
  approvalGrant?: {
    requestId: string;
    mode: "full" | "custom";
    phase: "prepared" | "confirmed" | "activated" | "committed";
    threadId?: string;
    threadOnly?: true;
    refreshPermissions?: true;
    allThreads?: true;
  };
  lastProfileRequestId?: string;
  lastTeamSetupReceipt?: { requestId: string; result: TeamSetupResult };
  packageBase?: Partial<Record<AgentPart, PartPair>>;
  assignedSkills?: string[];
  agentInstructions?: string;
}

export type BotWirePrivateKeys = "resumeCursors" | "home" | "mainThreadChoice" | "tasks" | "avatarUrl" | "approvalGrant" | "lastProfileRequestId" | "lastTeamSetupReceipt" | "packageBase" | "assignedSkills" | "agentInstructions";
export type BotWireProjection = Pick<BotRecord, Exclude<keyof BotRecord, BotWirePrivateKeys>>;
export type BotWireProjectionIsExact = AssertExact<Omit<WireBot, "avatarUrl" | "tasks">, BotWireProjection> & AssertSameKeys<Omit<WireBot, "avatarUrl" | "tasks">, BotWireProjection>;
export const botWireProjectionIsExact: BotWireProjectionIsExact = true;

const THREAD_MODEL_COPIES_CLEARED = join(DATA_DIR, "thread-model-copies-cleared");
const ASKED_AT_FILLED = join(DATA_DIR, "asked-at-filled");

const messagesFile = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);

export function mentionedBots<T extends { id?: string; name: string; hidden?: boolean }>(text: string, peers: T[], picked: readonly string[] = []): T[] {
  return resolveMentions(text, peers, picked).bots;
}

export class Store {
  bots: BotRecord[] = []; /** Bots that live in another of the person's places (server/bot-link/), by their address here: found by id, never listed, counted, saved, moved or backed up. */ standIns = new Map<string, BotRecord>();
  groups: GroupRecord[] = []; /** Told before a delete of these conversations is tried; "thread.deleted" follows only for those that went. Must not throw. */ threadsGoing: (threadIds: readonly string[]) => void = () => {};
  private threads = new ThreadCache(() => this.busyThreadIds());
  private defaultSelection: () => ModelSelection;
  private completeNewBotSelection: (selection: ModelSelection) => ModelSelection;
  private driverKindOf: (instanceId: string) => string | undefined;
  private initialLanguage: string | (() => string);
  private personName: () => string | undefined;
  /** How a new bot is shared; a Team Cloud sets its own rule. */
  newBotSharing: NewBotSharingRule = sharedUnlessRestricted;
  private listeners = new Set<(change: StoreChange) => void>();
  readonly taskTitleChanges = new WeakMap<TaskRecord, symbol>();
  private registeringInitialSections = true;
  /** Where bots, rooms and their threads are saved (server/registry-store.ts). */
  private readonly registry: RegistryStore = new JsonRegistry();
  /** A room turn's activity, per room thread: clearing one must not clear another thread's or a task's. */
  readonly roomActivities = new RoomActivities();

  constructor(
    defaultSelection: () => ModelSelection,
    completeNewBotSelection: (selection: ModelSelection) => ModelSelection = (selection) => selection,
    /** Unknown counts as another driver, so Full and Custom fall back to Ask. */
    driverKindOf: (instanceId: string) => string | undefined = () => undefined,
    initialLanguage: string | (() => string) = Intl.DateTimeFormat().resolvedOptions().locale,
    /** The person a new bot's greeting names, read as each bot is created; undefined where no one person owns the
     * server. */
    personName: () => string | undefined = () => undefined,
  ) {
    this.defaultSelection = defaultSelection;
    this.completeNewBotSelection = completeNewBotSelection;
    this.driverKindOf = driverKindOf;
    this.initialLanguage = initialLanguage;
    this.personName = personName;
    mkdirSync(DATA_DIR, { recursive: true });
    // An unreadable bots.json must never read as "every member was deleted".
    let botsLoaded = false;
    try {
      this.bots = this.registry.loadBots(); botsLoaded = Array.isArray(this.bots);
    } catch {
      this.bots = [];
    }
    try {
      this.groups = this.registry.loadGroups();
    } catch {
      this.groups = [];
    }
    this.rememberSections([...this.bots, ...this.groups].map((record) => record.section));
    // Before the grant recovery below sets a thread to Ask: that Ask is not the legacy default's.
    const legacyWork = repairLegacyWorkThreads(DATA_DIR, this.bots, botsLoaded || !existsSync(BOTS_FILE)); let botsMigrated = Boolean(legacyWork?.changed);
    const browserProfileAliases = loadBrowserProfileIdAliases();
    if (normalizeLoadedBots(this.bots, { browserProfileAliases })) botsMigrated = true;
    if (recoverThreadGrantsOnce(DATA_DIR, this.bots)) botsMigrated = true;
    const botIds = new Set(this.bots.map((b) => b.id));
    const groupsMigrated = normalizeLoadedGroups(this.groups, {
      botsLoaded,
      botIds,
      firstUserLine: (threadId) => this.firstUserLine(threadId),
    });
    if (groupsMigrated) this.saveGroups();
    const clearModelCopies = !existsSync(THREAD_MODEL_COPIES_CLEARED) && (botsLoaded || !existsSync(BOTS_FILE));
    const fillAskedAts = !existsSync(ASKED_AT_FILLED) && (botsLoaded || !existsSync(BOTS_FILE));
    if (normalizeLoadedBotTasks(this.bots, {
      clearModelCopies,
      isProjectEmoji,
      firstUserLine: (threadId) => this.firstUserLine(threadId),
    })) botsMigrated = true;
    if (botsMigrated) this.saveBots();
    legacyWork?.done();
    if (clearModelCopies) writeFileAtomic(THREAD_MODEL_COPIES_CLEARED, "Threads follow their bot's model; the copies older builds made are cleared.\n", { mode: 0o600 });
    const knownThreads = new Set([
      ...this.bots.flatMap((b) => [b.threadId, ...(b.tasks ?? []).map((task) => task.threadId)]),
      ...this.groups.flatMap((group) => [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]),
    ]);
    for (const threadId of knownThreads) {
      const legacyFile = messagesFile(threadId);
      if (existsSync(legacyFile)) mdb.readThread(threadId, legacyFile);
    }
    // After the transcript migration, so each stamp sees its thread's newest message.
    this.repairThreadUpdatedAts();
    if (fillAskedAts) this.fillTaskAskedAts();
    // After the roster loads, so identity resolution sees which opener ids are live.
    this.repairDuplicatePairConversations();
    this.registeringInitialSections = false;
  }

  /** In memory only: message writes must not rewrite bots.json. */
  private noteThreadActivity(threadId: string, at: number, forOrder = false, orderAt = at): void {
    if (!Number.isFinite(at)) return;
    for (const [kind, owner] of [...this.bots.map((bot) => ["bot", bot] as const), ...this.groups.map((group) => ["group", group] as const)]) {
      const task = owner.tasks?.find((candidate) => candidate.threadId === threadId); if (!task) continue; this.registry.changedInPlace({ kind, id: owner.id });
      task.updatedAt = Math.max(task.updatedAt ?? 0, at);
      if (forOrder) task.lastThreadOrderAt = Math.max(task.lastThreadOrderAt ?? 0, orderAt);
    }
  }

  /** Never moves a stamp backwards: a clock skew must not reshuffle the list on every boot. */
  private repairThreadUpdatedAts(): void {
    const botTasks = this.bots.flatMap((bot) => bot.tasks ?? []);
    const groupTasks = this.groups.flatMap((group) => group.tasks ?? []);
    const latest = mdb.latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId));
    const latestOrder = mdb.latestMessageAts([...botTasks, ...groupTasks].map((task) => task.threadId), true);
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
    if (botsDirty) this.saveBots();
    if (groupsDirty) this.saveGroups();
  }

  private fillTaskAskedAts(): void {
    const tasks = this.bots.flatMap((bot) => bot.tasks ?? []).filter((task) => task.askedAt === undefined && !task.routineRunId);
    const asked = mdb.latestPersonLineAts(tasks.map((task) => task.threadId));
    for (const task of tasks) {
      const at = asked.get(task.threadId);
      if (at !== undefined) task.askedAt = at;
    }
    if (asked.size) this.saveBots();
    writeFileAtomic(ASKED_AT_FILLED, "Threads from before askedAt have it from the lines people wrote there.\n", { mode: 0o600 });
  }

  private openerIdentity(openedBy: TaskOpenedBy): string {
    if (this.bot(openedBy.botId)) return openedBy.botId;
    const named = this.bots.filter((bot) => bot.name === openedBy.name);
    return named.length === 1 ? named[0].id : openedBy.botId;
  }

  /** At most one live pair row per (recipient, sender identity); extra rows become closed plain threads, never deleted. */
  private repairDuplicatePairConversations(): void {
    let botsDirty = false;
    type SweepTask = { openedBy?: TaskOpenedBy; closedBy?: TaskClosedBy };
    const sweep = (tasks: SweepTask[] | undefined, repaired: () => void) => {
      const pairs = new Map<string, SweepTask[]>();
      for (const task of tasks ?? []) {
        const by = task.openedBy;
        if (by?.kind !== "pair" || task.closedBy) continue;
        const identity = this.openerIdentity(by);
        pairs.set(identity, [...(pairs.get(identity) ?? []), task]);
      }
      for (const rows of pairs.values()) {
        for (const duplicate of rows.slice(1)) {
          const by = duplicate.openedBy!;
          const identity = this.openerIdentity(by);
          const { kind: _kind, ...opened } = by;
          duplicate.openedBy = opened;
          duplicate.closedBy = {
            botId: identity,
            name: this.bot(identity)?.name ?? by.name,
            at: Date.now(),
          };
          repaired();
        }
      }
    };
    for (const bot of this.bots) sweep(bot.tasks, () => { botsDirty = true; });
    if (botsDirty) this.saveBots();
  }

  private commitBotChange(bot: BotRecord, action: string, change: () => void, onRollback?: () => void, bookkeeping: boolean | "later" = false, touchedTask?: TaskRecord) {
    commitRegistryChange(bot, "bots.json", action, () => this.saveBotThread(bot.id, touchedTask?.threadId, bookkeeping === "later" ? "later" : bookkeeping ? "pass" : "now"), change, onRollback, touchedTask);
  }

  private commitGroupChange(group: GroupRecord, action: string, change: () => void) {
    commitRegistryChange(group, "groups.json", action, () => this.registry.upsertThread({ kind: "group", id: group.id }, undefined, "now", () => this.saveGroups()), change);
  }

  private saveBotThread(botId: string, threadId: string | undefined, durability: RegistryDurability) { this.registry.upsertThread({ kind: "bot", id: botId }, threadId, durability, () => this.saveBots()); }
  private saveBots(bots: BotRecord[] = this.bots, registerSections = true) {
    if (registerSections) this.rememberSections([...this.bots, ...bots].map((bot) => bot.section));
    this.registry.writeBots(bots, bots === this.bots);
  }

  private saveGroups(groups: GroupRecord[] = this.groups, registerSections = true) {
    if (registerSections) this.rememberSections(groups.map((group) => group.section));
    this.registry.writeGroups(groups);
  }

  get sections(): string[] { return readSections(); }

  private rememberSections(names: (string | undefined)[]) {
    try {
      if (ensureSections(names).length) this.emit({ type: "sections" });
    } catch (error) {
      if (!this.registeringInitialSections) throw error;
      console.warn(`[teams] Startup could not register team names; saved teams and shared instructions were left unchanged: ${(error as Error).message}`);
    }
  }

  private sectionHost(): SectionStoreHost {
    return {
      bots: this.bots,
      groups: this.groups,
      sections: () => this.sections,
      own: (id) => this.own(id),
      saveBots: (bots, registerSections) => this.saveBots(bots, registerSections),
      saveGroups: (groups, registerSections) => this.saveGroups(groups, registerSections),
      rememberSections: (names) => this.rememberSections(names),
      emit: (change) => this.emit(change),
    };
  }

  renameSection(name: string, nextName: string, computers?: TeamComputers): string | undefined {
    return renameStoreSection(this.sectionHost(), name, nextName, computers);
  }

  changeEmptySection(name: string, nextName: string | null): string | undefined {
    return changeEmptyStoreSection(this.sectionHost(), name, nextName);
  }

  deleteSection(name: string): string | undefined {
    return deleteStoreSection(this.sectionHost(), name);
  }

  onChange(listener: (change: StoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: StoreChange) {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(change);
      } catch (error) {
        console.error("store: change listener threw", error);
      }
    }
  }

  group(id: string): GroupRecord | undefined {
    return this.groups.find((g) => g.id === id);
  }

  groupByThread(threadId: string): GroupRecord | undefined {
    return this.groups.find(
      (group) => group.threadId === threadId || group.tasks?.some((task) => task.threadId === threadId),
    );
  }

  private groupHost(): GroupStoreHost {
    return {
      bots: this.bots,
      getGroups: () => this.groups,
      setGroups: (groups) => { this.groups = groups; },
      registry: this.registry,
      saveGroups: (groups, registerSections) => this.saveGroups(groups, registerSections),
      commitGroupChange: (group, action, change) => this.commitGroupChange(group, action, change),
      rememberSections: (names) => this.rememberSections(names),
      threadsGoing: (threadIds) => this.threadsGoing(threadIds),
      deleteThreadRecord: (threadId, dbAlreadyDeleted) => this.deleteThreadRecord(threadId, dbAlreadyDeleted),
      activePath: (threadId) => this.activePath(threadId),
      patchMessage: (threadId, messageId, patch) => this.patchMessage(threadId, messageId, patch),
      emit: (change) => this.emit(change),
    };
  }

  createGroup(
    name: string,
    memberIds: string[],
    dm = false,
    section?: string,
    setup?: GroupCreateSetup,
  ): GroupRecord {
    return createStoreGroup(this.groupHost(), name, memberIds, dm, section, setup);
  }

  dmGroup(a: string, b: string): GroupRecord | undefined {
    return this.groups.find(
      (g) => g.dm && g.memberIds.length === 2 && g.memberIds.includes(a) && g.memberIds.includes(b),
    );
  }

  patchGroup(id: string, patch: GroupPatch): GroupRecord | null {
    return patchStoreGroup(this.groupHost(), id, patch);
  }

  private deleteThreadRecord(threadId: string, dbAlreadyDeleted = false) {
    this.threads.delete(threadId); discardNativeLog(threadId);
    if (!dbAlreadyDeleted) mdb.deleteThread(threadId);
    for (const file of [
      messagesFile(threadId),
      `${messagesFile(threadId)}.imported`,
      join(EVENTS_DIR, `${threadId}.ndjson`),
      join(NATIVE_DIR, `${threadId}.ndjson`),
    ]) {
      try {
        unlinkSync(file);
      } catch {}
    }
    this.emit({ type: "thread.deleted", threadId });
  }

  deleteGroup(id: string): boolean {
    return deleteStoreGroup(this.groupHost(), id);
  }

  reconcileInterruptedGroupGoals(
    resolve?: (
      runId: string,
      threadId: string,
    ) => {
      status: Exclude<GroupGoalRunCardData["status"], "working">;
      detail: string;
      finishedAt: number;
    } | null,
    fallbackDetail = "OpenMausBot restarted before this goal finished.",
    fallbackFinishedAt = Date.now(),
  ): number {
    return reconcileStoreInterruptedGroupGoals(this.groupHost(), resolve, fallbackDetail, fallbackFinishedAt);
  }

  groupTasks(groupId: string): GroupTaskRecord[] { return groupTasks(this.group(groupId)); }

  activeGroupTask(groupId: string): GroupTaskRecord | undefined { return activeGroupTask(this.group(groupId)); }

  groupTaskByThread(groupId: string, threadId: string): GroupTaskRecord | undefined {
    return groupTaskByThread(this.group(groupId), threadId);
  }

  markGroupThreadUnread(groupId: string, threadId: string, unread: boolean, lastReadMessageId?: string): GroupRecord | null {
    return markStoreGroupThreadUnread(this.groupHost(), groupId, threadId, unread, lastReadMessageId);
  }

  createGroupTask(groupId: string, title?: string, activate = true, creationKey?: string): GroupTaskRecord | null {
    return createStoreGroupTask(this.groupHost(), groupId, title, activate, creationKey);
  }

  forkGroupTask(groupId: string, sourceThreadId: string, messageId: string): GroupTaskRecord | null {
    return forkStoreGroupTask(this.groupHost(), groupId, sourceThreadId, messageId);
  }

  switchGroupTask(groupId: string, threadId: string): GroupRecord | null {
    return switchStoreGroupTask(this.groupHost(), groupId, threadId);
  }

  patchGroupTask(groupId: string, threadId: string, patch: GroupTaskPatch): GroupTaskRecord | null {
    return patchStoreGroupTask(this.groupHost(), groupId, threadId, patch);
  }

  titleGroupTaskFromFirstMessage(groupId: string, text: string, threadId?: string): GroupTaskRecord | null {
    return titleStoreGroupTaskFromFirstMessage(this.groupHost(), groupId, text, threadId);
  }

  retitleGroupTask(groupId: string, threadId: string, machineTitle: string, title: string): GroupTaskRecord | null {
    return retitleStoreGroupTask(this.groupHost(), groupId, threadId, machineTitle, title);
  }

  deleteGroupTask(groupId: string, threadId: string): GroupRecord | null {
    const result = this.deleteGroupTasks(groupId, [threadId]);
    return result?.deleted.length ? result.group : null;
  }

  /** Null when nothing may go: no such channel, a bot-to-bot channel, or a request that would leave it with no task. */
  deleteGroupTasks(groupId: string, threadIds: string[]): { group: GroupRecord; deleted: string[]; missing: string[] } | null {
    return deleteStoreGroupTasks(this.groupHost(), groupId, threadIds);
  }

  private messageHost(): MessageStoreHost {
    return {
      threads: this.threads,
      messagesFile,
      noteThreadActivity: (threadId, at, forOrder, orderAt) => this.noteThreadActivity(threadId, at, forOrder, orderAt),
      emit: (change) => this.emit(change),
    };
  }

  setReaction(threadId: string, messageId: string, by: string, reaction: Omit<NonNullable<Message["reactions"]>[number], "by"> | null): Message | null {
    return setStoreReaction(this.messageHost(), threadId, messageId, by, reaction);
  }

  private thread(threadId: string): ThreadState {
    return loadStoreThread(this.messageHost(), threadId);
  }

  private busyThreadIds(): Set<string> {
    const busy = new Set<string>();
    for (const bot of this.bots) {
      if (bot.busy) busy.add(bot.threadId);
      for (const task of bot.tasks ?? []) if (task.busy) busy.add(task.threadId);
    }
    for (const group of this.groups) {
      if (group.busyBotId) for (const threadId of [group.threadId, ...(group.tasks ?? []).map((task) => task.threadId)]) busy.add(threadId);
    }
    return busy;
  }

  messagesFor(threadId: string): Message[] { return this.thread(threadId).messages; }
  newestMessageId(threadId: string): string | undefined { return newestMessageId(threadId, this.threads.get(threadId)); }

  messagesTail(threadId: string, limit: number): { messages: Message[]; hasMore: boolean; activeLeafId: string | null } {
    return storeMessagesTail(this.messageHost(), threadId, limit);
  }

  messagesBefore(threadId: string, before: string, limit: number): { messages: Message[]; hasMore: boolean; activeLeafId: string | null } | null {
    return messagesBefore(threadId, before, limit, this.threads.get(threadId), () => this.thread(threadId));
  }

  importTranscript(threadId: string, messages: Message[], activeLeafId: string | null, relinked?: ReadonlyArray<{ id: string; parentId: string | null }>): void {
    importStoreTranscript(this.messageHost(), threadId, messages, activeLeafId, relinked);
  }

  activeLeaf(threadId: string): string | null {
    return this.thread(threadId).activeLeafId;
  }

  activePath(threadId: string): Message[] {
    return storeActivePath(this.messageHost(), threadId);
  }

  markTerminalAssistantMessage(threadId: string, turnId: string): Message | null {
    return markStoreTerminalAssistantMessage(this.messageHost(), threadId, turnId);
  }

  appendMessage(threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }, command?: Command): Message {
    return appendStoreMessage(this.messageHost(), threadId, message, command);
  }

  insertMessageAfter(threadId: string, anchorId: string | undefined, message: Omit<Message, "id" | "at">): Message {
    return insertStoreMessageAfter(this.messageHost(), threadId, anchorId, message);
  }

  dismissOnboardingCard(threadId: string): Message | null {
    return dismissStoreOnboardingCard(this.messageHost(), threadId);
  }

  branchMessage(threadId: string, sourceId: string, text: string, sendId?: string, sender?: Message["sender"], dataContext?: Message["dataContext"], from?: Pick<Message, "via" | "apiAsOwner" | "attachments">): Message | null {
    return branchStoreMessage(this.messageHost(), threadId, sourceId, text, sendId, sender, dataContext, from);
  }

  setActiveLeaf(threadId: string, messageId: string): string | null {
    return setStoreActiveLeaf(this.messageHost(), threadId, messageId);
  }

  patchMessage(threadId: string, messageId: string, patch: Partial<Message>, command?: Command): Message | null {
    return patchStoreMessage(this.messageHost(), threadId, messageId, patch, command);
  }

  bot(id: string) {
    return this.bots.find((b) => b.id === id) ?? this.standIns.get(id) ?? null; } /** One of this place's own bots. Every method that changes a bot looks here and never among the stand-ins: a record with `home` is read-only on this place. */ private own(id: string) { return this.bots.find((b) => b.id === id) ?? null;
  }

  private readonly threadBots = createThreadBotIndex<BotRecord>();
  botByThread(threadId: string): BotRecord | null { return this.threadBots.find(this.bots, threadId); }

  private newBotSelection(requested?: ModelSelection): ModelSelection {
    return this.completeNewBotSelection(requested ?? this.defaultSelection());
  }

  private botHost(): BotStoreHost {
    return {
      getBots: () => this.bots,
      setBots: (bots) => { this.bots = bots; },
      getGroups: () => this.groups,
      own: (id) => this.own(id),
      bot: (id) => this.bot(id),
      activeTask: (botId) => this.activeTask(botId),
      taskByThread: (botId, threadId) => this.taskByThread(botId, threadId),
      projectBotForTask: (botId, threadId) => this.projectBotForTask(botId, threadId),
      switchNeedsAsk: (botId, threadId, from, to) => this.switchNeedsAsk(botId, threadId, from, to),
      newBotSelection: (requested) => this.newBotSelection(requested),
      newBotSharing: this.newBotSharing,
      initialLanguage: this.initialLanguage,
      personName: this.personName,
      rememberSections: (names) => this.rememberSections(names),
      saveBots: (bots, registerSections) => this.saveBots(bots, registerSections),
      saveGroups: (groups, registerSections) => this.saveGroups(groups, registerSections),
      saveBotThread: (botId, threadId, durability) => this.saveBotThread(botId, threadId, durability),
      registry: this.registry,
      roomActivities: this.roomActivities,
      threadsGoing: (threadIds) => this.threadsGoing(threadIds),
      deleteThreadRecord: (threadId, dbAlreadyDeleted) => this.deleteThreadRecord(threadId, dbAlreadyDeleted),
      appendMessage: (threadId, message) => this.appendMessage(threadId, message),
      emit: (change) => this.emit(change),
    };
  }

  createBot(profile: BotCreateProfile = {}, opts: BotCreateOptions = {}): BotRecord {
    return createStoreBot(this.botHost(), profile, opts);
  }

  applyTeamSetup(request: TeamSetupRequest): TeamSetupResult {
    return applyStoreTeamSetup(this.botHost(), request);
  }

  private switchNeedsAsk(botId: string, threadId: string, from: ModelSelection, to: ModelSelection): boolean {
    if (from.instanceId === to.instanceId) return false;
    const thread = this.projectBotForTask(botId, threadId);
    return Boolean(thread) && modelSwitchNeedsAsk(approvalModeFor(thread!), this.driverKindOf(from.instanceId), this.driverKindOf(to.instanceId));
  }

  applyModelDefault(id: string, modelSelection: ModelSelection): BotRecord | null {
    return applyStoreModelDefault(this.botHost(), id, modelSelection);
  }

  deleteBot(id: string, setupRequest?: TeamSetupRequest): boolean {
    return deleteStoreBot(this.botHost(), id, setupRequest);
  }

  patchBot(id: string, patch: Partial<BotRecord>): BotRecord | null {
    return patchStoreBot(this.botHost(), id, patch);
  }

  clearVoiceSelections(): BotRecord[] {
    return clearStoreVoiceSelections(this.botHost());
  }

  patchBotProfile(id: string, patch: BotProfileUpdate): BotRecord | null {
    return patchStoreBotProfile(this.botHost(), id, patch);
  }

  setSoul(id: string, soul: string): BotRecord | null {
    return this.patchBotProfile(id, { soul });
  }

  setAgentInstructions(id: string, text: string): BotRecord | null {
    return setStoreAgentInstructions(this.botHost(), id, text);
  }

  setBotsSection(
    botIds: string[],
    section: string,
  ): { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" } {
    return setStoreBotsSection(this.sectionHost(), botIds, section);
  }

  updateTeamMembers(section: string, addIds: string[], removeIds: string[]):
    { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" | "membership-changed" } {
    return updateStoreTeamMembers(this.sectionHost(), section, addIds, removeIds);
  }

  setActivity(botId: string, activity: BotActivity, threadId = ""): BotRecord | null {
    return setStoreBotActivity(this.botHost(), botId, activity, threadId);
  }

  setTaskActivity(botId: string, threadId: string, activity: BotActivity, noTurnRunning = false): BotRecord | null {
    return setStoreTaskActivity(this.botHost(), botId, threadId, activity, noTurnRunning);
  }

  private refreshBotActivity(bot: BotRecord) {
    refreshStoreBotActivity(this.botHost(), bot);
  }

  /** Busy anywhere except a room turn in another room thread: those run beside this one. */
  busyForRoomThread(botId: string, threadId: string): boolean {
    return isStoreBotBusyForRoomThread(this.botHost(), botId, threadId);
  }

  /** Makes `id` its scope's one Chief (its owner's on a Team Cloud, else its department's), or with no `id` leaves
   * `section` without one. */
  setChiefOfStaff(id: string | null, section?: string | null): BotRecord[] | null {
    return setStoreChiefOfStaff(this.sectionHost(), id, section);
  }

  renameInstances(ids: ReadonlyMap<string, string>): number {
    const changed = renameBotInstances(this.bots, ids);
    if (changed.length) this.saveBots();
    for (const bot of changed) this.emit({ type: "bot", botId: bot.id });
    return changed.length;
  }

  retireInstances(ids: ReadonlySet<string>, replacement: ModelSelection, options: RetireInstancesOptions): ComputerEngineMove[] {
    const { changes, moves } = planRetireInstances(this.bots, ids, replacement, options, (botId, threadId) => this.projectBotForTask(botId, threadId));
    if (!changes.length) return moves;
    const next = new Map(changes.map(({ bot, patch, tasks }) => [bot, {
      ...bot, ...patch, tasks: bot.tasks?.map((task, index) => ({ ...task, ...tasks[index] })),
    }]));
    this.saveBots(this.bots.map(bot => next.get(bot) ?? bot));
    for (const { bot, patch, tasks } of changes) {
      bot.tasks?.forEach((task, index) => Object.assign(task, tasks[index]));
      Object.assign(bot, patch);
      this.emit({ type: "bot", botId: bot.id });
    }
    return moves;
  }

  private taskHost(): TaskStoreHost {
    return {
      getBots: () => this.bots,
      own: (id) => this.own(id),
      botByThread: (threadId) => this.botByThread(threadId),
      group: (id) => this.group(id),
      activeTask: (botId) => this.activeTask(botId),
      taskByThread: (botId, threadId) => this.taskByThread(botId, threadId),
      activeGroupTask: (groupId) => this.activeGroupTask(groupId),
      groupTaskByThread: (groupId, threadId) => this.groupTaskByThread(groupId, threadId),
      project: (botId, projectId) => this.project(botId, projectId),
      projectBotForTask: (botId, threadId) => this.projectBotForTask(botId, threadId),
      switchNeedsAsk: (botId, threadId, from, to) => this.switchNeedsAsk(botId, threadId, from, to),
      withDefaultModel: (bot, next) => withDefaultModel(this.botHost(), bot, next),
      driverKindOf: (instanceId) => this.driverKindOf(instanceId),
      taskTitleChanges: this.taskTitleChanges,
      commitBotChange: (bot, action, change, onRollback, bookkeeping, touchedTask) =>
        this.commitBotChange(bot, action, change, onRollback, bookkeeping, touchedTask),
      commitGroupChange: (group, action, change) => this.commitGroupChange(group, action, change),
      saveBots: (bots, registerSections) => this.saveBots(bots, registerSections),
      saveBotThread: (botId, threadId, durability) => this.saveBotThread(botId, threadId, durability),
      activePath: (threadId) => this.activePath(threadId),
      threadsGoing: (threadIds) => this.threadsGoing(threadIds),
      deleteThreadRecord: (threadId, dbAlreadyDeleted) => this.deleteThreadRecord(threadId, dbAlreadyDeleted),
      refreshBotActivity: (bot) => this.refreshBotActivity(bot),
      emit: (change) => this.emit(change),
    };
  }

  setResumeCursor(botId: string, instanceId: string, cursor: unknown, threadId?: string) {
    setStoreResumeCursor(this.taskHost(), botId, instanceId, cursor, threadId);
  }

  markTaskDispatched(botId: string, threadId: string, instanceId: string) {
    markStoreTaskDispatched(this.taskHost(), botId, threadId, instanceId);
  }

  setHandedMessages(botId: string, threadId: string, instanceId: string, state: HandedState) {
    setStoreHandedMessages(this.taskHost(), botId, threadId, instanceId, state);
  }

  addTaskUsage(
    botId: string,
    threadId: string,
    turn: { input?: number; output?: number; cachedInput?: number; costUsd: number | null; context?: { tokens?: number; window?: number } },
  ): TaskUsage | null {
    return addStoreTaskUsage(this.taskHost(), botId, threadId, turn);
  }

  unpinTaskCwd(threadId: string): boolean {
    return unpinStoreTaskCwd(this.taskHost(), threadId);
  }

  pinTaskCwd(botId: string, threadId: string, fallbackCwd?: string, opts: { none?: boolean; privateOnly?: boolean } = {}): string | null {
    return pinStoreTaskCwd(this.taskHost(), botId, threadId, fallbackCwd, opts);
  }

  /** Pinned, not read live: engines key their sessions and files to the folder a thread starts in. */
  pinGroupCwd(groupId: string, threadId?: string): string | null {
    return pinStoreGroupCwd(this.taskHost(), groupId, threadId);
  }

  project(botId: string, projectId: string): BotProjectRecord | undefined {
    return this.own(botId)?.projects?.find((project) => project.id === projectId);
  }

  createProject(botId: string, name: string, emoji?: string | null): BotProjectRecord | null {
    const bot = this.own(botId);
    if (!bot || !name.trim() || (emoji != null && !isProjectEmoji(emoji))) return null;
    const project: BotProjectRecord = {
      id: newId(), name: name.trim().slice(0, 80),
      ...(emoji == null ? {} : { emoji }),
    };
    bot.projects = [...(bot.projects ?? []), project];
    this.saveBots();
    this.emit({ type: "bot", botId });
    return project;
  }

  patchProject(botId: string, projectId: string, patch: { name?: string; emoji?: string | null }): BotProjectRecord | null {
    const project = this.project(botId, projectId);
    if (!project || (patch.name !== undefined && !patch.name.trim()) || (patch.emoji != null && !isProjectEmoji(patch.emoji))) return null;
    if (patch.name !== undefined) project.name = patch.name.trim().slice(0, 80);
    if (patch.emoji === null) delete project.emoji;
    else if (patch.emoji !== undefined) project.emoji = patch.emoji;
    this.saveBots();
    this.emit({ type: "bot", botId });
    return project;
  }

  reorderProjects(botId: string, projectIds: string[]): BotProjectRecord[] | null {
    const bot = this.own(botId);
    const projects = bot?.projects ?? [];
    if (!bot || projectIds.length !== projects.length || new Set(projectIds).size !== projects.length) return null;
    const byId = new Map(projects.map((project) => [project.id, project]));
    if (projectIds.some((id) => !byId.has(id))) return null;
    bot.projects = projectIds.map((id) => byId.get(id)!);
    this.saveBots();
    this.emit({ type: "bot", botId });
    return bot.projects;
  }

  /** A stable partial reorder of the fleet, or with reorderGroups of the rooms (shared/bot-order.ts): the listed bots take, in the order given, the positions
   * they already share; every other bot stays put. Empty, repeated or unknown ids change nothing and give null. */
  reorderBots(botIds: string[]): BotRecord[] | null {
    if (!reorderInPlace(this.bots, botIds)) return null;
    this.saveBots();
    this.emit({ type: "bots.order" });
    return this.bots;
  }

  reorderGroups(groupIds: string[]): GroupRecord[] | null {
    const next = [...this.groups]; if (!reorderInPlace(next, groupIds)) return null; // saved before the live list changes
    this.saveGroups(next, false); this.groups.splice(0, this.groups.length, ...next); this.emit({ type: "groups.order" }); return this.groups;
  }

  deleteProject(botId: string, projectId: string): BotRecord | null {
    const bot = this.own(botId);
    if (!bot || !this.project(botId, projectId)) return null;
    bot.projects = bot.projects!.filter((project) => project.id !== projectId);
    for (const task of bot.tasks ?? []) {
      if (task.projectId === projectId) delete task.projectId;
    }
    this.saveBots();
    this.emit({ type: "bot", botId });
    return bot;
  }

  private firstUserLine(threadId: string): string | null {
    const first = this.messagesFor(threadId).find((m) => m.role === "user" && m.kind === "text" && m.text?.trim());
    return first?.text ? titleFromMessage(first.text) : null;
  }

  tasks(botId: string): TaskRecord[] {
    return this.own(botId)?.tasks ?? [];
  }

  activeTask(botId: string): TaskRecord | undefined {
    const bot = this.own(botId);
    return bot?.tasks?.find((t) => t.threadId === bot.threadId);
  }

  taskByThread(botId: string, threadId: string): TaskRecord | undefined {
    return taskIn(this.own(botId)?.tasks, threadId);
  }

  workThread(botId: string, fromBotId: string, fromThreadId: string, roomLane = false, also: (task: TaskRecord) => boolean = () => true): TaskRecord | undefined {
    return this.tasks(botId).find((t) => t.openedBy?.kind === "work" && t.openedBy.botId === fromBotId &&
      t.openedBy.threadId === fromThreadId && Boolean(t.openedBy.roomLane) === roomLane && t.archivedAt === undefined && also(t));
  }

  projectBotForTask(botId: string, threadId: string): BotRecord | null {
    const bot = this.own(botId);
    const task = this.taskByThread(botId, threadId);
    if (!bot || !task) return null;
    return {
      ...bot,
      threadId: task.threadId,
      approvalGrant: bot.approvalGrant?.threadOnly && bot.approvalGrant.threadId !== threadId ? undefined : bot.approvalGrant,
      modelSelection: structuredClone(task.modelSelection ?? bot.modelSelection),
      resumeCursors: structuredClone(task.resumeCursors),
      ...threadApproval(task, bot),
      unread: Boolean(task.unread),
      rewound: task.rewound,
      pinnedMessageId: task.pinnedMessageId,
      activity: task.activity ?? "idle",
      busy: Boolean(task.busy),
    };
  }

  patchTask(botId: string, threadId: string, patch: TaskPatch, options: { turnEnd?: true } = {}): TaskRecord | null {
    return patchStoreTask(this.taskHost(), botId, threadId, patch, options);
  }

  suggestTaskLink(botId: string, threadId: string, text: string): TaskRecord | null {
    return suggestStoreTaskLink(this.taskHost(), botId, threadId, text);
  }

  clearAutoSurfacePins(botId: string, destination: Destination): number {
    return clearStoreAutoSurfacePins(this.taskHost(), botId, destination);
  }

  /** One write: never publish a new provider before its approval downgrade. `picked`: an owner's pick, which new threads start on. */
  switchTaskModel(botId: string, threadId: string, selection: ModelSelection,
    updateBotDefault: boolean, resetApprovalToAsk: boolean, taskPatch: TaskPatch = {}, picked = false): TaskRecord | null {
    return switchStoreTaskModel(this.taskHost(), botId, threadId, selection, updateBotDefault, resetApprovalToAsk, taskPatch, picked);
  }

  followBotModel(botId: string, threadIds: readonly string[],
    reset: (from: ModelSelection, to: ModelSelection) => Partial<TaskRecord> = () => ({})): string[] {
    return followStoreBotModel(this.taskHost(), botId, threadIds, reset);
  }

  setAllThreadApprovalMode(botId: string, mode: Exclude<ApprovalMode, "custom">): BotRecord | null {
    return setStoreAllThreadApprovalMode(this.taskHost(), botId, mode);
  }

  /** Rewrites the bot's own "Always allow" list and each of its threads' in one save (always-allow.ts). */
  rewriteGrants(botId: string, rewrite: GrantRewrite, removal = false): boolean {
    return rewriteStoreGrants(this.taskHost(), botId, rewrite, removal);
  }

  /** An uncommitted grant is ignored, so a refresh cannot copy the temporary Ask mask. */
  refreshTaskPermissions(botId: string, threadId: string): TaskRecord | null {
    return refreshStoreTaskPermissions(this.taskHost(), botId, threadId);
  }

  createTask(botId: string, title?: string, activate = true, projectId?: string, openedBy?: TaskOpenedBy, approvalMode?: NewThreadLevel,
    modelSelection?: ModelSelection, cwd?: string, beforeShown?: (task: TaskRecord) => void, creationKey?: string): TaskRecord | null {
    return createStoreTask(this.taskHost(), botId, title, activate, projectId, openedBy, approvalMode, modelSelection, cwd, beforeShown, creationKey);
  }

  forkTask(botId: string, sourceThreadId: string, messageId: string, beforeShown?: (task: TaskRecord) => void): TaskRecord | null {
    return forkStoreTask(this.taskHost(), botId, sourceThreadId, messageId, beforeShown);
  }

  setTaskOpenedBy(botId: string, threadId: string, openedBy: TaskOpenedBy): TaskRecord | null {
    return setStoreTaskOpenedBy(this.taskHost(), botId, threadId, openedBy);
  }

  setTaskAskedAt(botId: string, threadId: string, at: number): TaskRecord | null {
    return setStoreTaskAskedAt(this.taskHost(), botId, threadId, at);
  }

  setTaskClosedBy(botId: string, threadId: string, closedBy: TaskClosedBy | null): TaskRecord | null {
    return setStoreTaskClosedBy(this.taskHost(), botId, threadId, closedBy);
  }

  switchTask(botId: string, threadId: string): BotRecord | null {
    return switchStoreTask(this.taskHost(), botId, threadId);
  }

  renameTask(botId: string, threadId: string, title: string): TaskRecord | null {
    return this.patchTask(botId, threadId, { title });
  }

  titleTaskFromFirstMessage(botId: string, text: string, threadId?: string): TaskRecord | null {
    return titleStoreTaskFromFirstMessage(this.taskHost(), botId, text, threadId);
  }

  retitleTask(botId: string, threadId: string, machineTitle: string, title: string, explicit = false): TaskRecord | null {
    return retitleStoreTask(this.taskHost(), botId, threadId, machineTitle, title, explicit);
  }

  deleteTask(botId: string, threadId: string): BotRecord | null {
    const result = this.deleteTasks(botId, [threadId]);
    return result?.deleted.length ? result.bot : null;
  }

  /** Transcript rows and bots.json commit together, so either failing leaves every task, log file and subscriber untouched. */
  deleteTasks(botId: string, threadIds: string[]): { bot: BotRecord; deleted: string[]; missing: string[] } | null {
    return deleteStoreTasks(this.taskHost(), botId, threadIds);
  }

  needsSeed() { return this.bots.length === 0; }

  /** A new place's first bot is its MausBot and its Chief; a Team Cloud's (`defaultBot: false`) is the team's Chief only. */
  seedIfEmpty({ defaultBot = true, intro }: { defaultBot?: boolean; intro?: DefaultBotIntro } = {}) {
    if (!this.needsSeed()) return;
    if (defaultBot) createDefaultBot(this, { chief: (id) => this.setChiefOfStaff(id), ...(intro ? { intro } : {}) }); else this.setChiefOfStaff(this.createBot({ visibility: "everyone" }).id);
  }
}
