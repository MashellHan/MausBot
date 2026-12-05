import { describe, expect, it, vi } from "vitest";
import { isProjectEmoji, type BotRecord, type GroupRecord, type Message, type TaskRecord } from "./store.ts";
import {
  bootstrapStore,
  fillStoreTaskAskedAts,
  firstStoreUserLine,
  repairStoreDuplicatePairConversations,
  repairStoreThreadUpdatedAts,
  type StoreStartupDeps,
  type StoreStartupHost,
} from "./store-startup.ts";

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    threadId: "thread-1",
    title: "Main",
    createdAt: 1000,
    updatedAt: 1000,
    resumeCursors: {},
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Pepper",
    title: "Assistant",
    description: "",
    soul: "",
    notifications: true,
    color: "blue",
    unread: false,
    modelSelection: { instanceId: "inst-1", model: "model-1" },
    resumeCursors: {},
    createdAt: 1000,
    ...overrides,
  };
}

function makeGroup(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "group-1",
    threadId: "gthread-1",
    name: "Design",
    memberIds: ["bot-1"],
    defaultResponder: { kind: "mentions" },
    bulletin: "",
    unread: false,
    createdAt: 2000,
    busyBotId: null,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    role: "user",
    kind: "text",
    text: "Hello world",
    at: 1500,
    ...overrides,
  };
}

function makeHost(opts: {
  initialBots?: BotRecord[];
  initialGroups?: GroupRecord[];
  loadBots?: () => BotRecord[];
  loadGroups?: () => GroupRecord[];
  messages?: Record<string, Message[]>;
} = {}) {
  let bots: BotRecord[] = opts.initialBots ?? [];
  let groups: GroupRecord[] = opts.initialGroups ?? [];
  const rememberSections = vi.fn();
  const saveBots = vi.fn();
  const saveGroups = vi.fn();
  const messages = opts.messages ?? {};

  const host: StoreStartupHost = {
    registry: {
      loadBots: opts.loadBots ?? (() => bots),
      loadGroups: opts.loadGroups ?? (() => groups),
    },
    getBots: () => bots,
    setBots: (next) => { bots = next; },
    getGroups: () => groups,
    setGroups: (next) => { groups = next; },
    bot: (id) => bots.find((b) => b.id === id) ?? null,
    messagesFor: (threadId) => messages[threadId] ?? [],
    messagesFile: (threadId) => `/data/messages-${threadId}.json`,
    isProjectEmoji,
    rememberSections,
    saveBots,
    saveGroups,
  };

  return { host, getBots: () => bots, getGroups: () => groups, rememberSections, saveBots, saveGroups };
}

describe("store-startup helpers", () => {
  it("extracts the first non-empty user text line as a thread title", () => {
    const { host } = makeHost({
      messages: {
        t1: [
          makeMessage({ id: "m1", role: "bot", text: "Welcome" }),
          makeMessage({ id: "m2", role: "user", text: "   " }),
          makeMessage({ id: "m3", role: "user", kind: "activity", text: "ignored" }),
          makeMessage({ id: "m4", role: "user", kind: "text", text: "Plan the launch\nwith details" }),
        ],
        t2: [makeMessage({ id: "m5", role: "bot", text: "Only bot" })],
      },
    });

    expect(firstStoreUserLine(host, "t1")).toBe("Plan the launch");
    expect(firstStoreUserLine(host, "t2")).toBeNull();
    expect(firstStoreUserLine(host, "missing")).toBeNull();
  });

  it("repairs updatedAt and lastThreadOrderAt monotonically without moving stamps backward", () => {
    const botTaskAdvance = makeTask({ threadId: "t-adv", createdAt: 1000, updatedAt: 1200, lastThreadOrderAt: 1100 });
    const botTaskSkew = makeTask({ threadId: "t-skew", createdAt: 1000, updatedAt: 5000, lastThreadOrderAt: 4000 });
    const botTaskMissing = makeTask({ threadId: "t-miss", createdAt: 900, updatedAt: undefined as unknown as number });
    const groupTask = { threadId: "gt-1", title: "Room", createdAt: 2000, updatedAt: 2000 };
    const { host, saveBots, saveGroups } = makeHost({
      initialBots: [makeBot({ tasks: [botTaskAdvance, botTaskSkew, botTaskMissing] })],
      initialGroups: [makeGroup({ tasks: [groupTask] })],
    });

    const latestMessageAts = vi.fn((_ids: readonly string[], forOrder?: boolean) =>
      forOrder
        ? new Map<string, number>([["t-adv", 2500], ["t-skew", 1500], ["gt-1", 3000]])
        : new Map<string, number>([["t-adv", 2600], ["t-skew", 1600]]),
    );

    repairStoreThreadUpdatedAts(host, { latestMessageAts });

    expect(botTaskAdvance.updatedAt).toBe(2600);
    expect(botTaskAdvance.lastThreadOrderAt).toBe(2500);
    expect(botTaskSkew.updatedAt).toBe(5000);
    expect(botTaskSkew.lastThreadOrderAt).toBe(4000);
    expect(botTaskMissing.updatedAt).toBe(900);
    expect(groupTask.updatedAt).toBe(2000);
    expect((groupTask as { lastThreadOrderAt?: number }).lastThreadOrderAt).toBe(3000);
    expect(saveBots).toHaveBeenCalledTimes(1);
    expect(saveGroups).toHaveBeenCalledTimes(1);
  });

  it("skips saving when thread timestamps are already up to date", () => {
    const task = makeTask({ threadId: "t-clean", createdAt: 1000, updatedAt: 3000, lastThreadOrderAt: 3000 });
    const { host, saveBots, saveGroups } = makeHost({
      initialBots: [makeBot({ tasks: [task] })],
      initialGroups: [makeGroup({ tasks: [{ threadId: "gt-clean", title: "Room", createdAt: 2000, updatedAt: 2500 }] })],
    });

    repairStoreThreadUpdatedAts(host, {
      latestMessageAts: () => new Map(),
    });

    expect(saveBots).not.toHaveBeenCalled();
    expect(saveGroups).not.toHaveBeenCalled();
  });

  it("fills missing askedAt on non-routine tasks only and writes the marker", () => {
    const needsFill = makeTask({ threadId: "t-fill" });
    const alreadySet = makeTask({ threadId: "t-set", askedAt: 1111 });
    const routineTask = makeTask({ threadId: "t-routine", routineRunId: "run-1" });
    const { host, saveBots } = makeHost({
      initialBots: [makeBot({ tasks: [needsFill, alreadySet, routineTask] })],
    });
    const latestPersonLineAts = vi.fn((_ids: readonly string[]) => new Map<string, number>([["t-fill", 4200]]));
    const writeAtomic = vi.fn();

    fillStoreTaskAskedAts(host, {
      askedAtFilledFile: "/data/asked-at-filled",
      latestPersonLineAts,
      writeFileAtomic: writeAtomic,
    });

    expect(latestPersonLineAts).toHaveBeenCalledWith(["t-fill"]);
    expect(needsFill.askedAt).toBe(4200);
    expect(alreadySet.askedAt).toBe(1111);
    expect(routineTask.askedAt).toBeUndefined();
    expect(saveBots).toHaveBeenCalledTimes(1);
    expect(writeAtomic).toHaveBeenCalledWith(
      "/data/asked-at-filled",
      "Threads from before askedAt have it from the lines people wrote there.\n",
      { mode: 0o600 },
    );
  });

  it("repairs duplicate live pair conversations per sender identity by closing extras without deleting them", () => {
    const liveSender = makeBot({ id: "sender-1", name: "Mochi" });
    const firstPair = makeTask({
      threadId: "pair-1",
      openedBy: { botId: "sender-1", name: "Mochi", kind: "pair", at: 100 },
    });
    const dupByNameFallback = makeTask({
      threadId: "pair-2",
      openedBy: { botId: "stale-sender-id", name: "Mochi", kind: "pair", at: 200 },
    });
    const alreadyClosed = makeTask({
      threadId: "pair-3",
      openedBy: { botId: "sender-1", name: "Mochi", kind: "pair", at: 300 },
      closedBy: { botId: "sender-1", name: "Mochi", at: 500 },
    });
    const recipient = makeBot({
      id: "recipient-1",
      name: "Pepper",
      tasks: [firstPair, dupByNameFallback, alreadyClosed],
    });
    const { host, saveBots } = makeHost({ initialBots: [liveSender, recipient] });

    repairStoreDuplicatePairConversations(host, { now: () => 9999 });

    expect(recipient.tasks).toHaveLength(3);
    expect(firstPair.openedBy).toEqual({ botId: "sender-1", name: "Mochi", kind: "pair", at: 100 });
    expect(firstPair.closedBy).toBeUndefined();
    expect(dupByNameFallback.openedBy).toEqual({ botId: "stale-sender-id", name: "Mochi", at: 200 });
    expect(dupByNameFallback.closedBy).toEqual({ botId: "sender-1", name: "Mochi", at: 9999 });
    expect(alreadyClosed.closedBy).toEqual({ botId: "sender-1", name: "Mochi", at: 500 });
    expect(saveBots).toHaveBeenCalledTimes(1);
  });

  it("bootstraps safely when bots.json is unreadable: preserves room members and skips one-time markers", () => {
    const group = makeGroup({
      id: "group-1",
      memberIds: ["bot-1", "bot-2"],
      tasks: [{ threadId: "gthread-1", title: "Room", createdAt: 2000, updatedAt: 2000 }],
    });
    const { host, getBots, getGroups, rememberSections, saveBots, saveGroups } = makeHost({
      loadBots: () => { throw new Error("corrupt bots.json"); },
      loadGroups: () => [group],
    });
    const makeDir = vi.fn();
    const writeAtomic = vi.fn();
    const repairLegacyWork = vi.fn(() => null);
    const recoverGrants = vi.fn(() => false);
    const readThread = vi.fn(() => ({ messages: [], activeLeafId: null }));

    const deps: StoreStartupDeps = {
      dataDir: "/data",
      botsFile: "/data/bots.json",
      threadModelCopiesClearedFile: "/data/thread-model-copies-cleared",
      askedAtFilledFile: "/data/asked-at-filled",
      existsSync: (path) => path === "/data/bots.json",
      mkdirSync: makeDir,
      writeFileAtomic: writeAtomic,
      loadBrowserProfileIdAliases: () => new Map(),
      repairLegacyWorkThreads: repairLegacyWork,
      recoverThreadGrantsOnce: recoverGrants,
      readThread,
      latestMessageAts: () => new Map(),
      latestPersonLineAts: () => new Map(),
    };

    bootstrapStore(host, deps);

    expect(makeDir).toHaveBeenCalledWith("/data", { recursive: true });
    expect(getBots()).toEqual([]);
    expect(getGroups()[0]!.memberIds).toEqual(["bot-1", "bot-2"]);
    expect(rememberSections).toHaveBeenCalledWith([undefined]);
    expect(repairLegacyWork).toHaveBeenCalledWith("/data", [], false);
    expect(writeAtomic).not.toHaveBeenCalled();
    expect(saveBots).not.toHaveBeenCalled();
    expect(saveGroups).not.toHaveBeenCalled();
    expect(readThread).not.toHaveBeenCalled();
  });

  it("bootstraps normal state: migrates legacy transcripts, clears copied models, and writes both markers", () => {
    const legacyDone = vi.fn();
    const bot = makeBot({
      id: "bot-1",
      threadId: "t-1",
      section: "Ops",
      tasks: [makeTask({ threadId: "t-1", modelSelection: { instanceId: "inst-1", model: "model-1" } })],
    });
    const { host, rememberSections, saveBots } = makeHost({
      loadBots: () => [bot],
      loadGroups: () => [],
    });
    const writeAtomic = vi.fn();
    const readThread = vi.fn(() => ({ messages: [], activeLeafId: null }));

    bootstrapStore(host, {
      dataDir: "/data",
      botsFile: "/data/bots.json",
      threadModelCopiesClearedFile: "/data/thread-model-copies-cleared",
      askedAtFilledFile: "/data/asked-at-filled",
      existsSync: (path) => path === "/data/bots.json" || path === "/data/messages-t-1.json",
      mkdirSync: vi.fn(),
      writeFileAtomic: writeAtomic,
      loadBrowserProfileIdAliases: () => new Map(),
      repairLegacyWorkThreads: () => ({ changed: false, done: legacyDone }),
      recoverThreadGrantsOnce: () => false,
      readThread,
      latestMessageAts: () => new Map<string, number>([["t-1", 5500]]),
      latestPersonLineAts: () => new Map<string, number>([["t-1", 5400]]),
    });

    expect(rememberSections).toHaveBeenCalledWith(["Ops"]);
    expect(bot.tasks![0]!.modelSelection).toBeUndefined();
    expect(bot.tasks![0]!.updatedAt).toBe(5500);
    expect(bot.tasks![0]!.askedAt).toBe(5400);
    expect(legacyDone).toHaveBeenCalledTimes(1);
    expect(readThread).toHaveBeenCalledWith("t-1", "/data/messages-t-1.json");
    expect(writeAtomic).toHaveBeenCalledTimes(2);
    expect(saveBots).toHaveBeenCalled();
  });
});
