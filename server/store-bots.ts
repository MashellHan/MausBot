import { rmSync } from "node:fs";
import { join } from "node:path";

import { approvalModeFor } from "../shared/approval-mode.ts";
import { botOwner, ownerEmail } from "../shared/bot-owner.ts";
import { grantScopedApps } from "../shared/connector-scopes.ts";
import { reshowWhenMoved } from "../shared/default-bot.ts";
import type { TeamSetupRequest, TeamSetupResult } from "../shared/team-setup.ts";
import { parseToolScope, toolScopeWidens } from "../shared/tool-scope.ts";
import { removeBotFolder, soulHash, writeAgentMirror, writeSoulMirror } from "./bot-folder.ts";
import { rotationColor } from "./bot-look.ts";
import type { BotProfilePatch } from "./bot-profile.ts";
import { DATA_DIR } from "./config.ts";
import { parseConnectorTools } from "./connector-tools.ts";
import { newId, type ModelSelection } from "./contracts.ts";
import { defaultBotRefusal } from "./default-bot.ts";
import { appsFromCreator } from "./inherited-apps.ts";
import { initialGreetingMessage } from "./initial-greeting.ts";
import { forgetBotMemoryJournal, journalFile } from "./memory-journal.ts";
import * as mdb from "./message-db.ts";
import { pickBotName } from "./names.ts";
import { newBotOwner, sharedAsMaker, type NewBotSharingRule } from "./new-bot-sharing.ts";
import type { RegistryDurability, RegistryStore } from "./registry-store.ts";
import { ACTIVITY_BUSY, type RoomActivities } from "./room-activities.ts";
import { normalizeGroupDefaultResponder } from "./room-response.ts";
import { taskCountsAsBotUnread } from "./store-bootstrap.ts";
import { sectionKey } from "./store-sections.ts";
import { UNTITLED_THREAD } from "./task-record.ts";
import { workspaceDir } from "./workspace.ts";
import type { BotActivity, BotRecord, GroupRecord, Message, StoreChange, TaskRecord } from "./store.ts";

const ASK_NOW = { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] as string[] };

export type BotCreateProfile = Partial<
  Pick<
    BotRecord,
    | "name"
    | "title"
    | "description"
    | "soul"
    | "color"
    | "mascotExpression"
    | "mascotBody"
    | "mascotFaceColor"
    | "modelSelection"
    | "section"
    | "cwd"
    | "visibility"
    | "toolScope"
    | "createdBy"
    | "reportsTo"
  >
>;

export type BotCreateOptions = {
  /** `settle` finishes the new bot's record (patchBot and the like) before its one save; a throw leaves no bot behind. */
  seedMessages?: boolean;
  id?: string;
  threadId?: string;
  beforeShown?: (bot: BotRecord) => void;
  settle?: (bot: BotRecord) => void;
};

export type BotProfileUpdate = BotProfilePatch & Partial<Pick<BotRecord, "cwd" | "browserProfile" | "lastProfileRequestId">>;

export interface BotStoreHost {
  readonly getBots: () => BotRecord[];
  readonly setBots: (bots: BotRecord[]) => void;
  readonly getGroups: () => GroupRecord[];
  readonly own: (id: string) => BotRecord | null;
  readonly bot: (id: string) => BotRecord | null;
  readonly activeTask: (botId: string) => TaskRecord | undefined;
  readonly taskByThread: (botId: string, threadId: string) => TaskRecord | undefined;
  readonly projectBotForTask: (botId: string, threadId: string) => BotRecord | null;
  readonly switchNeedsAsk: (botId: string, threadId: string, from: ModelSelection, to: ModelSelection) => boolean;
  readonly newBotSelection: (requested?: ModelSelection) => ModelSelection;
  readonly newBotSharing: NewBotSharingRule;
  readonly initialLanguage: string | (() => string);
  readonly personName: () => string | undefined;
  readonly rememberSections: (names: (string | undefined)[]) => void;
  readonly saveBots: (bots?: BotRecord[], registerSections?: boolean) => void;
  readonly saveGroups: (groups?: GroupRecord[], registerSections?: boolean) => void;
  readonly saveBotThread: (botId: string, threadId: string | undefined, durability: RegistryDurability) => void;
  readonly registry: Pick<RegistryStore, "deleteOwner">;
  readonly roomActivities: Pick<RoomActivities, "forget" | "set" | "activities" | "busyIn">;
  readonly threadsGoing: (threadIds: readonly string[]) => void;
  readonly deleteThreadRecord: (threadId: string, dbAlreadyDeleted?: boolean) => void;
  readonly appendMessage: (threadId: string, message: Omit<Message, "id" | "at"> & { at?: number }) => Message;
  readonly emit: (change: StoreChange) => void;
  readonly writeSoulMirror?: (botId: string, soul: string, overwrite?: boolean) => void;
  readonly writeAgentMirror?: (botId: string, text: string) => void;
  readonly cleanupDeletedBot?: (botId: string) => void;
}

const writeSoul = (host: BotStoreHost, botId: string, soul: string, overwrite?: boolean): void => {
  if (host.writeSoulMirror) host.writeSoulMirror(botId, soul, overwrite);
  else writeSoulMirror(botId, soul, overwrite);
};

const writeAgent = (host: BotStoreHost, botId: string, text: string): void => {
  if (host.writeAgentMirror) host.writeAgentMirror(botId, text);
  else writeAgentMirror(botId, text);
};

const cleanupBotFiles = (host: BotStoreHost, id: string): void => {
  if (host.cleanupDeletedBot) {
    host.cleanupDeletedBot(id);
    return;
  }
  try {
    rmSync(workspaceDir(id), { recursive: true, force: true });
  } catch {}
  try {
    rmSync(journalFile(id), { force: true });
  } catch {}
  mdb.deleteBotMemoryFiles(id);
  forgetBotMemoryJournal(id);
  try {
    rmSync(join(DATA_DIR, "skill-state", id), { recursive: true, force: true });
  } catch {}
  removeBotFolder(id);
};

export function createStoreBot(
  host: BotStoreHost,
  profile: BotCreateProfile = {},
  opts: BotCreateOptions = {},
): BotRecord {
  const toolScope = parseToolScope(profile.toolScope);
  if (!toolScope.ok) throw new Error(toolScope.error);
  host.rememberSections([profile.section]);
  const bots = host.getBots();
  const name = profile.name?.trim() || pickBotName(bots.map((b) => b.name));
  const section = sectionKey(profile.section);
  const bot: BotRecord = {
    id: opts.id ?? newId(),
    threadId: opts.threadId ?? newId(),
    name,
    title: profile.title ?? "",
    description: profile.description ?? "",
    soul: profile.soul ?? "",
    soulHash: soulHash(profile.soul ?? ""),
    notifications: true,
    color: profile.color ?? rotationColor(bots.length),
    mascotFaceColor: profile.mascotFaceColor ?? undefined,
    ...(profile.mascotExpression ? { mascotExpression: profile.mascotExpression } : {}),
    ...(profile.mascotBody ? { mascotBody: profile.mascotBody } : {}),
    ...host.newBotSharing(profile.visibility, newBotOwner(profile)),
    ...(toolScope.scope ? { toolScope: toolScope.scope } : {}),
    unread: false,
    modelSelection: host.newBotSelection(profile.modelSelection),
    resumeCursors: {},
    createdAt: Date.now(),
  };
  if (section) bot.section = section;
  if (profile.createdBy?.trim()) bot.createdBy = ownerEmail(profile.createdBy);
  if (profile.reportsTo?.trim()) bot.reportsTo = ownerEmail(profile.reportsTo);
  if (profile.cwd) bot.cwd = profile.cwd;
  bot.tasks = [{
    threadId: bot.threadId,
    title: UNTITLED_THREAD,
    createdAt: bot.createdAt,
    updatedAt: bot.createdAt,
    ...(opts.seedMessages !== false ? { lastThreadOrderAt: bot.createdAt } : {}),
    resumeCursors: {},
    unread: false,
    activity: "idle",
    busy: false,
  }];
  // Persist before publishing or greeting, so an interrupted creation cannot inherit tools.
  try {
    bots.unshift(bot);
    opts.settle?.(bot);
    host.saveBots();
  } catch (error) {
    const at = bots.findIndex((made) => made.id === bot.id);
    if (at >= 0) bots.splice(at, 1);
    if (opts.settle) {
      try {
        host.saveBots();
      } catch {
        console.warn(`store: bot ${bot.id} was not finished and may reappear on restart`);
      } finally {
        host.emit({ type: "bot.deleted", botId: bot.id });
      }
    }
    throw error;
  }
  try {
    writeSoul(host, bot.id, bot.soul ?? "", false);
  } catch (e) {
    console.warn(`[bot-folder] could not write SOUL.md mirror for ${bot.id}: ${(e as Error).message}`);
  }
  // Before its transcript: clients need the bot/thread mapping to place either message.
  opts.beforeShown?.(bot);
  host.emit({ type: "bot", botId: bot.id });
  if (opts.seedMessages !== false) {
    host.appendMessage(bot.threadId, {
      ...initialGreetingMessage(name, host.initialLanguage, !bot.soul?.trim() && !bot.description.trim(), host.personName()),
      at: bot.createdAt,
    });
  }
  return bot;
}

export function withDefaultModel(host: Pick<BotStoreHost, "projectBotForTask" | "switchNeedsAsk">, bot: BotRecord, next: ModelSelection): TaskRecord[] | undefined {
  return bot.tasks?.map((task) => ({
    ...task,
    approvalMode: approvalModeFor(host.projectBotForTask(bot.id, task.threadId)!),
    autoApprove: task.autoApprove ?? bot.autoApprove,
    alwaysAllow: structuredClone(task.alwaysAllow ?? bot.alwaysAllow ?? []),
    ...(task.modelSelection === undefined && host.switchNeedsAsk(bot.id, task.threadId, bot.modelSelection, next)
      ? structuredClone(ASK_NOW)
      : {}),
  }));
}

export function applyStoreTeamSetup(host: BotStoreHost, request: TeamSetupRequest): TeamSetupResult {
  const chief = host.own(request.botId);
  if (!chief) throw new Error("The requesting Chief no longer exists");
  if (chief.lastTeamSetupReceipt?.requestId === request.requestId) return chief.lastTeamSetupReceipt.result;
  const managedSections = [...new Set([...(chief.managedSections ?? []), ...request.newTeams])];
  if (
    managedSections.length > 100 ||
    managedSections.some((name) => name.trim() !== name || name.length > 60) ||
    request.newTeams.some((name) => !name) ||
    (request.newTeams.length && !chief.chiefOfStaff)
  ) {
    throw new Error("Invalid reviewed Chief team scope");
  }
  const nextBots = [...host.getBots()];
  const changed: BotRecord[] = [];
  for (const operation of request.operations) {
    const at = nextBots.findIndex((bot) => bot.id === operation.botId);
    let next: BotRecord;
    if (operation.action === "create") {
      if (at >= 0 || !operation.threadId || !operation.fields.name || !operation.fields.modelSelection) {
        throw new Error("Invalid new bot in team setup");
      }
      const createdAt = Date.now();
      const modelSelection = host.newBotSelection(operation.fields.modelSelection);
      next = {
        id: operation.botId,
        threadId: operation.threadId,
        name: operation.fields.name,
        title: "",
        description: "",
        soul: "",
        notifications: true,
        color: rotationColor(nextBots.length),
        unread: false,
        resumeCursors: {},
        createdAt,
        ...operation.fields,
        modelSelection,
        autoApprove: false,
        approvePeerComms: false,
        ...sharedAsMaker(chief),
        // A Chief's new specialist reports to the Chief's own person.
        ...(botOwner(chief) ? { createdBy: botOwner(chief)! } : {}),
        tasks: [{
          threadId: operation.threadId,
          title: UNTITLED_THREAD,
          createdAt,
          updatedAt: createdAt,
          resumeCursors: {},
          unread: false,
          activity: "idle",
          busy: false,
        }],
      };
      Object.assign(next, appsFromCreator(chief, next));
      if (!next.cwd) delete next.cwd;
      nextBots.unshift(next);
    } else {
      if (at < 0) throw new Error("A setup target no longer exists");
      const previous = nextBots[at]!;
      next = { ...previous, ...reshowWhenMoved(previous, operation.fields) };
      if (operation.fields.modelSelection) {
        next.tasks = withDefaultModel(host, previous, operation.fields.modelSelection);
        delete next.newThreadModel;
      }
      nextBots[at] = next;
    }
    if (operation.fields.chiefOfStaff === false) delete next.managedSections;
    if (!Array.isArray(next.mcpServers)) delete next.mcpServers; // Undo's "every enabled server"
    next.section = sectionKey(next.section) || undefined;
    if (operation.fields.soul !== undefined) {
      next.soulHash = soulHash(operation.fields.soul);
      next.soulDrift = false;
    }
    changed.push(next);
  }
  const result: TeamSetupResult = {
    state: "applied",
    newTeams: request.newTeams,
    bots: changed.map((bot, index) => ({
      id: bot.id,
      name: bot.name,
      section: bot.section,
      modelSelection: structuredClone(bot.modelSelection),
      chiefOfStaff: Boolean(bot.chiefOfStaff),
      action: request.operations[index]!.action === "create" ? "created" : "updated",
    })),
  };
  const chiefAt = nextBots.findIndex((bot) => bot.id === chief.id);
  const nextChief = { ...nextBots[chiefAt]!, lastTeamSetupReceipt: { requestId: request.requestId, result } };
  // Only new teams the human review named may extend this Chief's reach.
  if (request.newTeams.length && nextChief.chiefOfStaff) {
    nextChief.managedSections = managedSections;
  }
  nextBots[chiefAt] = nextChief;
  host.saveBots(nextBots);
  host.setBots(nextBots);
  for (const bot of changed) {
    try {
      writeSoul(host, bot.id, bot.soul ?? "");
    } catch (error) {
      console.warn(`[bot-folder] could not refresh reviewed setup mirror for ${bot.id}: ${(error as Error).message}`);
    }
    host.emit({ type: "bot", botId: bot.id });
  }
  host.emit({ type: "bot", botId: chief.id });
  return result;
}

export function applyStoreModelDefault(host: BotStoreHost, id: string, modelSelection: ModelSelection): BotRecord | null {
  const previous = host.own(id);
  if (!previous) return null;
  const next: BotRecord = {
    ...previous,
    modelSelection: structuredClone(modelSelection),
    newThreadModel: undefined,
    tasks: withDefaultModel(host, previous, modelSelection),
  };
  const updated = host.getBots().map((candidate) => (candidate.id === id ? next : candidate));
  host.saveBots(updated);
  host.setBots(updated);
  host.emit({ type: "bot", botId: id });
  return next;
}

export function deleteStoreBot(host: BotStoreHost, id: string, setupRequest?: TeamSetupRequest): boolean {
  const bot = host.own(id);
  if (!bot) return false;
  if (bot.defaultBot) throw Object.assign(new Error(defaultBotRefusal(bot.name)), { status: 409 });
  let nextBots = host.getBots().filter((b) => b.id !== id);
  host.threadsGoing([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)]);
  if (setupRequest) {
    const chief = host.own(setupRequest.botId);
    if (!chief || chief.id === id || setupRequest.deletion?.botId !== id) {
      throw new Error("The reviewed deletion no longer has a valid owner");
    }
    const lastTeamSetupReceipt: NonNullable<BotRecord["lastTeamSetupReceipt"]> = {
      requestId: setupRequest.requestId,
      result: { state: "applied", newTeams: [], bots: [{ id: bot.id, name: bot.name, action: "deleted" }] },
    };
    nextBots = nextBots.map((candidate) => (candidate.id === chief.id ? { ...candidate, lastTeamSetupReceipt } : candidate));
  }
  // Persist removal before deleting data: a failed save must leave the bot recoverable.
  host.registry.deleteOwner({ kind: "bot", id }, () => host.saveBots(nextBots));
  host.setBots(nextBots);
  host.roomActivities.forget(id);
  const rooms = host.getGroups().filter((g) => !g.dm && g.memberIds.includes(id));
  for (const g of rooms) {
    g.memberIds = g.memberIds.filter((member) => member !== id);
    if (g.busyBotId === id) {
      g.busyBotId = null;
      delete g.turnStartedAt;
    }
    g.defaultResponder = normalizeGroupDefaultResponder(g.defaultResponder, g.memberIds, false);
  }
  if (rooms.length) {
    try {
      host.saveGroups();
    } catch (error) {
      console.warn("store: room cleanup will retry on restart", error);
    }
  }
  for (const threadId of new Set([bot.threadId, ...(bot.tasks ?? []).map((t) => t.threadId)])) {
    host.deleteThreadRecord(threadId);
  }
  cleanupBotFiles(host, id);
  host.emit({ type: "bot.deleted", botId: id });
  for (const g of rooms) host.emit({ type: "group", groupId: g.id });
  return true;
}

export function patchStoreBot(host: BotStoreHost, id: string, patch: Partial<BotRecord>): BotRecord | null {
  const bot = host.own(id);
  if (!bot) return null;
  patch = reshowWhenMoved(bot, patch);
  if (patch.modelSelection) patch = { ...patch, newThreadModel: undefined };
  if (patch.connectorTools !== undefined) {
    const parsed = parseConnectorTools(patch.connectorTools);
    if (!parsed.ok) throw new Error(parsed.error);
    patch = { ...patch, connectorTools: parsed.grants };
  }
  if (Object.hasOwn(patch, "toolScope")) {
    const parsed = parseToolScope(patch.toolScope);
    if (!parsed.ok) throw new Error(parsed.error);
    patch = { ...patch, toolScope: parsed.scope };
  }
  const wideningToolScope = Object.hasOwn(patch, "toolScope") && toolScopeWidens(bot.toolScope, patch.toolScope);
  const nextToolScope = patch.toolScope;
  if (wideningToolScope) {
    patch = { ...patch };
    delete patch.toolScope;
  }
  const toAsk = patch.modelSelection
    ? (bot.tasks ?? []).filter(
        (task) => task.modelSelection === undefined && host.switchNeedsAsk(id, task.threadId, bot.modelSelection, patch.modelSelection!),
      )
    : [];
  // Revocations take effect in memory even when the disk write fails.
  Object.assign(bot, patch);
  if (patch.connectorScopes !== undefined) grantScopedApps(bot);
  for (const task of toAsk) Object.assign(task, structuredClone(ASK_NOW));
  const task = host.activeTask(id);
  if (task) {
    for (const key of ["resumeCursors", "rewound", "pinnedMessageId", "unread"] as const) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        Object.assign(task, { [key]: structuredClone(patch[key]) });
      }
    }
    bot.unread = bot.tasks!.some(taskCountsAsBotUnread);
  }
  if (wideningToolScope) {
    // New authority goes live only after its durable save succeeds.
    host.saveBots(host.getBots().map((candidate) => (candidate === bot ? { ...bot, toolScope: nextToolScope } : candidate)));
    bot.toolScope = nextToolScope;
  } else {
    host.saveBotThread(id, undefined, "now");
  }
  host.emit({ type: "bot", botId: id });
  return bot;
}

export function clearStoreVoiceSelections(host: BotStoreHost): BotRecord[] {
  const bots = host.getBots();
  const changed = bots.filter((bot) => bot.voice !== undefined && bot.voice !== "");
  if (!changed.length) return [];
  const next = bots.map((bot) => (bot.voice === undefined || bot.voice === "" ? bot : { ...bot, voice: undefined }));
  host.saveBots(next);
  for (const bot of changed) {
    delete bot.voice;
    host.emit({ type: "bot", botId: bot.id });
  }
  return changed;
}

export function patchStoreBotProfile(host: BotStoreHost, id: string, patch: BotProfileUpdate): BotRecord | null {
  const bot = host.own(id);
  if (!bot) return null;
  const next = { ...bot, ...reshowWhenMoved(bot, patch) };
  if (patch.soul !== undefined) {
    next.soulHash = soulHash(patch.soul);
    next.soulDrift = false;
  }
  host.saveBots(host.getBots().map((candidate) => (candidate.id === id ? next : candidate)));
  Object.assign(bot, next);
  if (patch.soul !== undefined) {
    try {
      writeSoul(host, id, patch.soul);
    } catch (e) {
      console.warn(`[bot-folder] could not write SOUL.md mirror for ${id}: ${(e as Error).message}`);
    }
  }
  host.emit({ type: "bot", botId: id });
  return bot;
}

export function setStoreAgentInstructions(host: BotStoreHost, id: string, text: string): BotRecord | null {
  const bot = host.own(id);
  if (!bot) return null;
  const next = { ...bot, agentInstructions: text || undefined };
  host.saveBots(host.getBots().map((candidate) => (candidate === bot ? next : candidate)));
  bot.agentInstructions = next.agentInstructions;
  try {
    writeAgent(host, id, text);
  } catch (error) {
    console.warn(`[bot-folder] could not write AGENTS.md mirror for ${id}: ${(error as Error).message}`);
  }
  return bot;
}

export function refreshStoreBotActivity(host: Pick<BotStoreHost, "roomActivities">, bot: BotRecord): void {
  const legacy = host.roomActivities.activities(bot.id);
  const activities = [...legacy, ...(bot.tasks ?? []).map((task) => task.activity)];
  bot.activity = (["waiting-on-you", "no-signal", "working", "dead"] as const)
    .find((activity) => activities.includes(activity)) ?? "idle";
  bot.busy = legacy.some((activity) => ACTIVITY_BUSY.has(activity)) || (bot.tasks ?? []).some((task) => task.busy);
}

export function setStoreBotActivity(host: BotStoreHost, botId: string, activity: BotActivity, threadId = ""): BotRecord | null {
  const bot = host.own(botId);
  if (!bot) return null;
  if (!host.roomActivities.set(botId, threadId, activity)) return bot;
  refreshStoreBotActivity(host, bot);
  host.emit({ type: "bot", botId });
  return bot;
}

export function setStoreTaskActivity(
  host: BotStoreHost,
  botId: string,
  threadId: string,
  activity: BotActivity,
  noTurnRunning = false,
): BotRecord | null {
  const bot = host.own(botId);
  const task = host.taskByThread(botId, threadId);
  if (!bot || !task) return null;
  const busy = ACTIVITY_BUSY.has(activity) && !noTurnRunning;
  if ((task.activity ?? "idle") === activity && Boolean(task.busy) === busy) return bot;
  const wasBusy = Boolean(task.busy);
  task.activity = activity;
  task.busy = busy;
  if (busy && !wasBusy) task.turnStartedAt = Date.now();
  else if (!busy) delete task.turnStartedAt;
  if (task.snoozedUntil === 0) {
    task.snoozedUntil = undefined;
    host.saveBots();
  }
  refreshStoreBotActivity(host, bot);
  host.emit({ type: "bot", botId, threadId });
  return bot;
}

/** Busy anywhere except a room turn in another room thread: those run beside this one. */
export function isStoreBotBusyForRoomThread(host: Pick<BotStoreHost, "own" | "bot" | "roomActivities">, botId: string, threadId: string): boolean {
  const bot = host.own(botId);
  return bot
    ? host.roomActivities.busyIn(botId, threadId) || (bot.tasks ?? []).some((task) => task.busy)
    : host.bot(botId)?.busy === true;
}
