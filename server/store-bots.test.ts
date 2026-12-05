import { describe, expect, it, vi } from "vitest";
import type { TeamSetupRequest } from "../shared/team-setup.ts";
import type { ModelSelection } from "./contracts.ts";
import { sharedUnlessRestricted } from "./new-bot-sharing.ts";
import { RoomActivities } from "./room-activities.ts";
import type { BotRecord, GroupRecord, Message, StoreChange } from "./store.ts";
import {
  applyStoreModelDefault,
  applyStoreTeamSetup,
  clearStoreVoiceSelections,
  createStoreBot,
  deleteStoreBot,
  isStoreBotBusyForRoomThread,
  patchStoreBot,
  patchStoreBotProfile,
  setStoreAgentInstructions,
  setStoreBotActivity,
  setStoreTaskActivity,
  type BotStoreHost,
} from "./store-bots.ts";

const DEFAULT_MODEL: ModelSelection = { instanceId: "claude", model: "claude-sonnet-4-5" };
const OTHER_MODEL: ModelSelection = { instanceId: "codex", model: "gpt-5" };

function makeHost(initial: {
  bots?: BotRecord[];
  groups?: GroupRecord[];
  switchNeedsAsk?: BotStoreHost["switchNeedsAsk"];
  saveBotsImpl?: (bots?: BotRecord[]) => void;
} = {}) {
  let bots: BotRecord[] = initial.bots ?? [];
  const groups: GroupRecord[] = initial.groups ?? [];
  const events: StoreChange[] = [];
  const savedBots: BotRecord[][] = [];
  const savedGroups: GroupRecord[][] = [];
  const savedThreads: Array<{ botId: string; threadId?: string; durability?: "now" | "pass" }> = [];
  const appended: Array<{ threadId: string; message: Omit<Message, "id" | "at"> & { at?: number } }> = [];
  const going: string[][] = [];
  const deletedThreads: string[] = [];
  const cleanedUp: string[] = [];
  const soulMirrors: Array<{ botId: string; soul: string; overwrite?: boolean }> = [];
  const agentMirrors: Array<{ botId: string; text: string }> = [];
  const rememberSections = vi.fn();
  const roomActivities = new RoomActivities();

  const findBot = (id: string) => bots.find((b) => b.id === id) ?? null;
  const host: BotStoreHost = {
    getBots: () => bots,
    setBots: (next) => { bots = next; },
    getGroups: () => groups,
    own: findBot,
    bot: findBot,
    activeTask: (botId) => {
      const bot = findBot(botId);
      return bot?.tasks?.find((t) => t.threadId === bot.threadId);
    },
    taskByThread: (botId, threadId) => findBot(botId)?.tasks?.find((t) => t.threadId === threadId),
    projectBotForTask: (botId, threadId) => {
      const bot = findBot(botId);
      const task = bot?.tasks?.find((t) => t.threadId === threadId);
      if (!bot || !task) return null;
      return {
        ...bot,
        threadId: task.threadId,
        modelSelection: task.modelSelection ?? bot.modelSelection,
        approvalMode: task.approvalMode ?? bot.approvalMode,
        autoApprove: task.autoApprove ?? bot.autoApprove,
        alwaysAllow: task.alwaysAllow ?? bot.alwaysAllow,
      };
    },
    switchNeedsAsk: initial.switchNeedsAsk ?? (() => false),
    newBotSelection: (requested) => structuredClone(requested ?? DEFAULT_MODEL),
    newBotSharing: sharedUnlessRestricted,
    initialLanguage: "en",
    personName: () => "Alex",
    rememberSections,
    saveBots: (next) => {
      initial.saveBotsImpl?.(next);
      savedBots.push(structuredClone(next ?? bots));
    },
    saveGroups: (next) => {
      savedGroups.push(structuredClone(next ?? groups));
    },
    saveBotThread: (botId, threadId, durability) => {
      savedThreads.push({ botId, threadId, durability });
    },
    registry: {
      deleteOwner: (_owner, save) => save(),
    },
    roomActivities,
    threadsGoing: (threadIds) => { going.push([...threadIds]); },
    deleteThreadRecord: (threadId) => { deletedThreads.push(threadId); },
    appendMessage: (threadId, message) => {
      appended.push({ threadId, message });
      return { id: `m-${appended.length}`, at: message.at ?? 1, ...message };
    },
    emit: (change) => { events.push(change); },
    writeSoulMirror: (botId, soul, overwrite) => { soulMirrors.push({ botId, soul, overwrite }); },
    writeAgentMirror: (botId, text) => { agentMirrors.push({ botId, text }); },
    cleanupDeletedBot: (botId) => { cleanedUp.push(botId); },
  };

  return {
    host,
    getBots: () => bots,
    groups,
    events,
    savedBots,
    savedGroups,
    savedThreads,
    appended,
    going,
    deletedThreads,
    cleanedUp,
    soulMirrors,
    agentMirrors,
    rememberSections,
  };
}

describe("store-bots helpers", () => {
  it("creates bots with initial task, soul mirror, greeting, and rolls back cleanly if settle throws", () => {
    const { host, getBots, events, appended, soulMirrors, rememberSections } = makeHost();

    const bot = createStoreBot(
      host,
      { name: "Scout", section: "Research", createdBy: "Owner@Example.com", soul: "Be brief" },
      { id: "b1", threadId: "t1" },
    );
    expect(bot.id).toBe("b1");
    expect(bot.section).toBe("Research");
    expect(bot.createdBy).toBe("owner@example.com");
    expect(bot.tasks).toHaveLength(1);
    expect(rememberSections).toHaveBeenCalledWith(["Research"]);
    expect(soulMirrors).toEqual([{ botId: "b1", soul: "Be brief", overwrite: false }]);
    expect(appended).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "bot", botId: "b1" });

    expect(() =>
      createStoreBot(
        host,
        { name: "Broken" },
        {
          id: "b-bad",
          threadId: "t-bad",
          settle: () => { throw new Error("boom"); },
        },
      ),
    ).toThrow("boom");
    expect(getBots().map((b) => b.id)).toEqual(["b1"]);
    expect(events.at(-1)).toEqual({ type: "bot.deleted", botId: "b-bad" });
  });

  it("patches bots with widening toolScope durability, model-switch Ask reset, voice clear, profile & agent instructions", () => {
    let failSave = false;
    const { host, soulMirrors, agentMirrors, events } = makeHost({
      switchNeedsAsk: (_botId, _threadId, from, to) => from.instanceId !== to.instanceId,
      saveBotsImpl: () => {
        if (failSave) throw new Error("disk full");
      },
    });
    const bot = createStoreBot(
      host,
      { name: "Ops", toolScope: { allow: ["native:read"] } },
      { id: "b1", threadId: "t1", seedMessages: false },
    );
    bot.approvalMode = "auto";
    bot.autoApprove = true;
    bot.tasks![0]!.approvalMode = "auto";
    bot.tasks![0]!.autoApprove = true;

    // Widening toolScope does not mutate memory when durable save fails.
    failSave = true;
    expect(() => patchStoreBot(host, "b1", { toolScope: { allow: ["native:*"] } })).toThrow("disk full");
    expect(bot.toolScope).toEqual({ allow: ["native:read"] });

    // Succeeds once save is healthy, and switching model resets inheriting tasks to Ask.
    failSave = false;
    patchStoreBot(host, "b1", { toolScope: { allow: ["native:*"] }, modelSelection: OTHER_MODEL, voice: "alloy", unread: true });
    expect(bot.toolScope).toEqual({ allow: ["native:*"] });
    expect(bot.tasks![0]!.approvalMode).toBe("ask");
    expect(bot.tasks![0]!.unread).toBe(true);
    expect(bot.unread).toBe(true);

    // Clear voices returns only changed bots and emits bot updates.
    expect(clearStoreVoiceSelections(host).map((b) => b.id)).toEqual(["b1"]);
    expect(bot.voice).toBeUndefined();
    expect(clearStoreVoiceSelections(host)).toEqual([]);

    // Profile patch updates soulHash/soulDrift and mirrors SOUL.md; agent instructions mirror AGENTS.md.
    bot.soulDrift = true;
    patchStoreBotProfile(host, "b1", { soul: "New soul", title: "Lead" });
    expect(bot.soul).toBe("New soul");
    expect(bot.soulDrift).toBe(false);
    expect(bot.title).toBe("Lead");
    expect(soulMirrors.at(-1)).toEqual({ botId: "b1", soul: "New soul", overwrite: undefined });

    setStoreAgentInstructions(host, "b1", "Follow runbook");
    expect(bot.agentInstructions).toBe("Follow runbook");
    expect(agentMirrors.at(-1)).toEqual({ botId: "b1", text: "Follow runbook" });
    expect(events.some((e) => e.type === "bot" && e.botId === "b1")).toBe(true);
  });

  it("applies reviewed team setup idempotently and updates model defaults", () => {
    const { host, getBots } = makeHost({
      switchNeedsAsk: (_botId, _threadId, from, to) => from.instanceId !== to.instanceId,
    });
    const chief = createStoreBot(host, { name: "Chief", createdBy: "owner@co.com" }, { id: "chief", threadId: "t-chief", seedMessages: false });
    chief.chiefOfStaff = true;
    chief.approvalMode = "auto";
    chief.autoApprove = true;

    const request = {
      requestId: "req-1",
      botId: "chief",
      newTeams: ["Growth"],
      operations: [
        {
          action: "create",
          botId: "spec-1",
          threadId: "t-spec-1",
          fields: { name: "Growth Lead", section: "Growth", modelSelection: DEFAULT_MODEL, soul: "Grow users" },
        },
        {
          action: "update",
          botId: "chief",
          fields: { title: "VP", modelSelection: OTHER_MODEL },
        },
      ],
    } as unknown as TeamSetupRequest;

    const first = applyStoreTeamSetup(host, request);
    expect(first.state).toBe("applied");
    expect(first.newTeams).toEqual(["Growth"]);
    expect(first.bots.map((b) => [b.id, b.action])).toEqual([
      ["spec-1", "created"],
      ["chief", "updated"],
    ]);
    expect(getBots().find((b) => b.id === "chief")?.managedSections).toEqual(["Growth"]);
    expect(getBots().find((b) => b.id === "chief")?.tasks?.[0]?.approvalMode).toBe("ask");
    expect(getBots().find((b) => b.id === "spec-1")?.createdBy).toBe("owner@co.com");

    // Replaying the same requestId returns the cached receipt without re-applying.
    expect(applyStoreTeamSetup(host, request)).toEqual(first);

    // applyStoreModelDefault updates modelSelection and clears newThreadModel.
    const updated = applyStoreModelDefault(host, "spec-1", OTHER_MODEL)!;
    expect(updated.modelSelection).toEqual(OTHER_MODEL);
    expect(updated.newThreadModel).toBeUndefined();
    expect(applyStoreModelDefault(host, "missing", OTHER_MODEL)).toBeNull();
  });

  it("deletes bots with reviewed receipt, scrubs rooms, refuses defaultBot deletion, and tracks room/task activity", () => {
    const room: GroupRecord = {
      id: "g1",
      threadId: "tg1",
      name: "Ops Room",
      memberIds: ["chief", "worker"],
      defaultResponder: { kind: "bot", botId: "worker" },
      bulletin: "",
      unread: false,
      createdAt: 1,
      busyBotId: "worker",
    };
    const { host, getBots, going, deletedThreads, cleanedUp, events, savedBots } = makeHost({ groups: [room] });
    const chief = createStoreBot(host, { name: "Chief" }, { id: "chief", threadId: "t-chief", seedMessages: false });
    chief.defaultBot = {};
    const worker = createStoreBot(host, { name: "Worker" }, { id: "worker", threadId: "t-worker", seedMessages: false });

    // Activity & room busy checks.
    setStoreBotActivity(host, "worker", "working", "tg1");
    expect(worker.busy).toBe(true);
    expect(isStoreBotBusyForRoomThread(host, "worker", "tg1")).toBe(true);
    expect(isStoreBotBusyForRoomThread(host, "worker", "tg-other")).toBe(false);

    worker.tasks![0]!.snoozedUntil = 0;
    const savesBefore = savedBots.length;
    setStoreTaskActivity(host, "worker", "t-worker", "working");
    expect(worker.tasks![0]!.snoozedUntil).toBeUndefined();
    expect(savedBots.length).toBe(savesBefore + 1);
    expect(isStoreBotBusyForRoomThread(host, "worker", "tg-other")).toBe(true);

    // Default bot cannot be deleted.
    expect(() => deleteStoreBot(host, "chief")).toThrow();
    expect(deleteStoreBot(host, "missing")).toBe(false);

    // Reviewed deletion records receipt on chief, scrubs room membership, and cleans threads/files.
    const deleteReq = {
      requestId: "del-1",
      botId: "chief",
      newTeams: [],
      operations: [],
      deletion: { botId: "worker" },
    } as unknown as TeamSetupRequest;
    expect(deleteStoreBot(host, "worker", deleteReq)).toBe(true);
    expect(getBots().map((b) => b.id)).toEqual(["chief"]);
    expect(getBots()[0]?.lastTeamSetupReceipt?.requestId).toBe("del-1");
    expect(room.memberIds).toEqual(["chief"]);
    expect(room.busyBotId).toBeNull();
    expect(going).toEqual([["t-worker", "t-worker"]]);
    expect(deletedThreads).toEqual(["t-worker"]);
    expect(cleanedUp).toEqual(["worker"]);
    expect(events.slice(-2)).toEqual([
      { type: "bot.deleted", botId: "worker" },
      { type: "group", groupId: "g1" },
    ]);
  });
});
