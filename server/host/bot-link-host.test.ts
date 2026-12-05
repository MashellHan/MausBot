import { mkdtempSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { peerKey, linkedId, PAIR_PATH, STATE_PATH } from "../bot-link/protocol.ts";
import type { CoordinateBotsCall, Coordinator, HandoffView } from "../coordinator.ts";
import {
  cancelPeerApprovalsForThread,
  resolvePeerComms,
  type ApprovalBus,
} from "../peer-approval.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createBotLinkHost, type BotLinkHostDeps } from "./bot-link-host.ts";

type StoreChange = Parameters<Parameters<Store["onChange"]>[0]>[0];

const CLOUD_ID = "cloud-env-1";
const CLOUD_KEY = peerKey(CLOUD_ID);
const COMPUTER_ID = "computer-env-1";
const COMPUTER_KEY = peerKey(COMPUTER_ID);

const makeBot = (id: string, name: string, overrides: Partial<BotRecord> = {}): BotRecord =>
  ({
    id,
    name,
    color: "emerald",
    threadId: `thread-${id}`,
    tasks: [],
    resumeCursors: {},
    modelSelection: { instanceId: "inst-1", model: "claude-sonnet-4" },
    ...overrides,
  }) as unknown as BotRecord;

const makeGroup = (
  id: string,
  name: string,
  memberIds: string[],
  overrides: Partial<GroupRecord> = {},
): GroupRecord =>
  ({
    id,
    name,
    threadId: `group-thread-${id}`,
    memberIds,
    dm: false,
    tasks: [],
    ...overrides,
  }) as unknown as GroupRecord;

const makeCall = (
  botIds: string[],
  message: string,
  overrides: Partial<CoordinateBotsCall> = {},
): CoordinateBotsCall => ({
  botIds,
  message,
  rework: false,
  thread: "standing",
  reply: "resume",
  consult: false,
  ...overrides,
});

const makeHandoffView = (overrides: Partial<HandoffView> = {}): HandoffView =>
  ({
    id: "node-1",
    rootId: "root-1",
    parentId: "parent-1",
    botId: "bot-a",
    threadId: "thread-a",
    mode: "work",
    reply: "resume",
    status: "completed",
    text: "do the work",
    result: "finished cleanly",
    ...overrides,
  }) as unknown as HandoffView;

interface HarnessOptions {
  bots?: BotRecord[];
  groups?: GroupRecord[];
  roomHandoffProblem?: BotLinkHostDeps["roomHandoffProblem"];
  peerReviewRequired?: BotLinkHostDeps["peerReviewRequired"];
  autoApply?: (botId: string, threadId: string) => boolean;
  storeFile?: BotLinkHostDeps["storeFile"];
  language?: BotLinkHostDeps["language"];
  personName?: BotLinkHostDeps["personName"];
  refusal?: BotLinkHostDeps["refusal"];
  local?: BotLinkHostDeps["local"];
  owner?: BotLinkHostDeps["owner"];
  sentWith?: BotLinkHostDeps["files"]["sentWith"];
  returnedWith?: BotLinkHostDeps["files"]["returnedWith"];
}

function createHarness(options: HarnessOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "bot-link-host-test-"));
  const bots = [...(options.bots ?? [makeBot("bot-a", "Alpha"), makeBot("bot-b", "Beta")])];
  const groups = [...(options.groups ?? [])];
  const standIns = new Map<string, BotRecord>();
  const tasks = new Map<string, { botId: string; threadId: string; title: string; unread?: boolean }>();
  const groupTasks = new Set<string>();
  const messages = new Map<string, Message[]>();
  const changeListeners = new Set<(change: StoreChange) => void>();
  let messageSeq = 0;
  let taskSeq = 0;

  for (const bot of bots) {
    tasks.set(`${bot.id}:${bot.threadId}`, { botId: bot.id, threadId: bot.threadId, title: bot.name });
  }
  for (const group of groups) {
    groupTasks.add(`${group.id}:${group.threadId}`);
  }

  const appendMessage = vi.fn((threadId: string, message: Omit<Message, "id" | "at">) => {
    const created = { id: `msg-${++messageSeq}`, at: Date.now(), ...message } as Message;
    messages.set(threadId, [...(messages.get(threadId) ?? []), created]);
    return created;
  });

  const patchMessage = vi.fn((threadId: string, messageId: string, patch: Partial<Message>) => {
    const list = messages.get(threadId) ?? [];
    const index = list.findIndex((entry) => entry.id === messageId);
    if (index < 0) return null;
    const updated = { ...list[index]!, ...patch } as Message;
    list[index] = updated;
    return updated;
  });

  const patchTask = vi.fn((botId: string, threadId: string, patch: { unread?: boolean }) => {
    const existing = tasks.get(`${botId}:${threadId}`);
    if (!existing) return null;
    Object.assign(existing, patch);
    return existing;
  });

  const markGroupThreadUnread = vi.fn(() => null);
  const createTask = vi.fn((botId: string, title: string) => {
    const threadId = `${botId}-work-${++taskSeq}`;
    const task = { botId, threadId, title };
    tasks.set(`${botId}:${threadId}`, task);
    return task;
  });

  const patchGroup = vi.fn((groupId: string, patch: Partial<GroupRecord>) => {
    const found = groups.find((entry) => entry.id === groupId);
    if (!found) return null;
    Object.assign(found, patch);
    return found;
  });

  const store = {
    get bots() {
      return bots;
    },
    bot: (id: string) => bots.find((entry) => entry.id === id) ?? standIns.get(id) ?? null,
    standIns,
    createTask,
    taskByThread: (botId: string, threadId: string) => tasks.get(`${botId}:${threadId}`),
    appendMessage,
    patchMessage,
    patchTask,
    onChange: (listener: (change: StoreChange) => void) => {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    get groups() {
      return groups;
    },
    group: (id: string) => groups.find((entry) => entry.id === id) ?? null,
    groupTaskByThread: (groupId: string, threadId: string) =>
      groupTasks.has(`${groupId}:${threadId}`) ? { threadId } : undefined,
    markGroupThreadUnread,
    activePath: (threadId: string) => messages.get(threadId) ?? [],
    messagesFor: (threadId: string) => messages.get(threadId) ?? [],
    patchGroup,
    projectBotForTask: () => undefined,
    groupByThread: (threadId: string) => groups.find((entry) => entry.threadId === threadId),
    setTaskActivity: () => {},
    setActivity: () => {},
    roomActivities: { of: () => ({ busy: false }) },
  };

  let enqueuedSeq = 0;
  const coordinator = {
    beginTurn: vi.fn(),
    endTurn: vi.fn(),
    enqueue: vi.fn((_source, _generation, _parentId, target, text, opts) => ({
      node: makeHandoffView({
        id: `coord-node-${++enqueuedSeq}`,
        botId: target.botId,
        threadId: target.threadId,
        text,
        mode: opts.mode,
        reply: opts.reply,
        status: "queued",
      }),
      duplicate: false,
    })),
    tick: vi.fn(),
    cancel: vi.fn(),
    get: vi.fn(),
    list: vi.fn(() => []),
  } as unknown as Coordinator;

  const approvalBus: ApprovalBus = {
    store: store as unknown as Store,
    broadcast: vi.fn(),
    ...(options.autoApply ? { autoApply: options.autoApply } : {}),
  };

  const issuedSessions: Array<{ label: string; scopes: Array<"admin" | "client">; email?: string; userId?: string }> = [];
  const revokedSessions: string[] = [];
  let sessionSeq = 0;

  const roomChanged = vi.fn();
  const kick = vi.fn();
  const titleHanded = vi.fn();
  const log = vi.fn();
  const carried = vi.fn(() => []);
  const crossed = vi.fn();
  const sentWith = vi.fn(options.sentWith ?? (() => ({})));
  const returnedWith = vi.fn(options.returnedWith ?? (() => ({})));
  const storeFile = vi.fn(
    options.storeFile ??
      (async (_path: string, name: string) => ({
        attachment: { kind: "file", path: `/stored/${name}`, mime: "text/plain", name },
        bytes: 42,
      })),
  );

  const host = createBotLinkHost({
    dataDir,
    environmentId: COMPUTER_ID,
    store: store as unknown as BotLinkHostDeps["store"],
    roomLine: (_threadId, key, params) => `${key}:${JSON.stringify(params)}`,
    roomWindow: () => ({ lines: [], order: [], readable: [] }),
    roomChanged,
    coordinator: () => coordinator,
    kick,
    level: () => "full",
    titleHanded,
    refusal: options.refusal ?? (() => null),
    language: options.language ?? (() => "en"),
    personName: options.personName ?? (() => "Sam"),
    roomHandoffProblem: options.roomHandoffProblem ?? (() => undefined),
    peerReviewRequired: options.peerReviewRequired ?? (() => false),
    approvalBus: () => approvalBus,
    sessions: {
      issue: (input) => {
        issuedSessions.push(input);
        const id = `sess-${++sessionSeq}`;
        return { token: `tok-${id}-1234567890abcdef`, session: { id } };
      },
      revoke: (id) => {
        revokedSessions.push(id);
        return true;
      },
    },
    local: options.local ?? (() => true),
    owner: options.owner ?? (() => true),
    power: () => null,
    files: { carried, crossed, sentWith, returnedWith },
    storeFile,
    log,
  });

  const emitChange = (change: StoreChange) => {
    for (const listener of Array.from(changeListeners)) listener(change);
  };

  return {
    dataDir,
    bots,
    groups,
    tasks,
    groupTasks,
    messages,
    store,
    coordinator,
    approvalBus,
    host,
    roomChanged,
    kick,
    titleHanded,
    log,
    issuedSessions,
    revokedSessions,
    appendMessage,
    patchTask,
    markGroupThreadUnread,
    createTask,
    sentWith,
    returnedWith,
    files: { carried, crossed, sentWith, returnedWith },
    storeFile,
    emitChange,
  };
}

async function invokeRoute(
  routes: ReturnType<typeof createBotLinkHost>["routes"],
  input: {
    method: string;
    path: string;
    body?: unknown;
    auth?: RequestAuth;
  },
) {
  let status = 0;
  let payload: unknown;
  const headers = new Map<string, string>();
  const req = {
    headers: {},
    resume: vi.fn(),
  } as unknown as IncomingMessage;
  const res = {
    writableEnded: false,
    destroyed: false,
    setHeader: vi.fn((key: string, value: string) => {
      headers.set(key.toLowerCase(), value);
    }),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as ServerResponse;

  const result = await routes({
    req,
    res,
    url: new URL(`http://127.0.0.1${input.path}`),
    path: input.path,
    method: input.method,
    auth:
      input.auth ??
      ({
        kind: "session",
        scopes: new Set(["admin", "client"]),
        session: { id: "owner-sess", email: "owner@example.com" },
      } as unknown as RequestAuth),
    json: (_res, code, data) => {
      status = code;
      payload = data;
    },
    readBody: async () => input.body,
  });

  return { result, status, payload, headers };
}

const cleanupDirs: string[] = [];
const activeHosts: Array<ReturnType<typeof createBotLinkHost>> = [];

function track<T extends ReturnType<typeof createHarness>>(harness: T): T {
  cleanupDirs.push(harness.dataDir);
  activeHosts.push(harness.host);
  return harness;
}

afterEach(() => {
  while (activeHosts.length > 0) activeHosts.pop()?.close();
  while (cleanupDirs.length > 0) removeTempDir(cleanupDirs.pop()!);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createBotLinkHost", () => {
  describe("sourceProblem, requireLocalSender, and localBatchProblem", () => {
    it("rejects coordination from a DM group or a room the sender does not belong to", () => {
      const dm = makeGroup("dm-1", "DM", ["bot-a"], { dm: true });
      const room = makeGroup("room-1", "Ops", ["bot-b"]);
      const memberRoom = makeGroup("room-2", "Build", ["bot-a", "bot-b"]);
      const { host } = track(
        createHarness({
          groups: [dm, room, memberRoom],
          roomHandoffProblem: (addr) => (addr.threadId === "blocked-thread" ? "room archived" : undefined),
        }),
      );

      expect(host.sourceProblem({ groupId: dm.id, botId: "bot-a", threadId: dm.threadId })).toBe(
        "Coordination needs a room you are a member of, or your own conversation.",
      );
      expect(host.sourceProblem({ groupId: room.id, botId: "bot-a", threadId: room.threadId })).toBe(
        "Coordination needs a room you are a member of, or your own conversation.",
      );
      expect(host.sourceProblem({ groupId: memberRoom.id, botId: "bot-a", threadId: memberRoom.threadId })).toBeUndefined();
      expect(host.sourceProblem({ groupId: memberRoom.id, botId: "bot-a", threadId: "blocked-thread" })).toBe(
        "room archived",
      );
    });

    it("enforces missing/hidden sender, source problem, and peer review requirement in requireLocalSender", () => {
      const hiddenBot = makeBot("bot-hidden", "Ghost", { hidden: true });
      const room = makeGroup("room-1", "Ops", ["bot-b"]);
      const { host } = track(
        createHarness({
          bots: [makeBot("bot-a", "Alpha"), makeBot("bot-b", "Beta"), hiddenBot],
          groups: [room],
          peerReviewRequired: (bot) => bot.id === "bot-a",
        }),
      );

      expect(() =>
        host.requireLocalSender({ botId: "missing", threadId: "thread-missing" }, false),
      ).toThrow("Source membership or task was removed");

      expect(() =>
        host.requireLocalSender({ botId: "bot-hidden", threadId: hiddenBot.threadId }, false),
      ).toThrow("Source membership or task was removed");

      expect(() =>
        host.requireLocalSender({ botId: "bot-a", groupId: room.id, threadId: room.threadId }, false),
      ).toThrow("Coordination needs a room you are a member of, or your own conversation.");

      expect(() =>
        host.requireLocalSender({ botId: "bot-a", threadId: "thread-bot-a" }, true),
      ).toThrow("Sender now requires peer approval; submit a new approved request");

      expect(host.requireLocalSender({ botId: "bot-a", threadId: "thread-bot-a" }, false).id).toBe("bot-a");
      expect(host.requireLocalSender({ botId: "bot-b", threadId: "thread-bot-b" }, true).id).toBe("bot-b");
    });

    it("returns the first problem string or caught error message in localBatchProblem", () => {
      const { host } = track(createHarness());

      expect(host.localBatchProblem(["a", "b"], () => undefined)).toBeUndefined();
      expect(host.localBatchProblem(["a", "b", "c"], (target) => (target === "b" ? "b refused" : undefined))).toBe(
        "b refused",
      );
      expect(
        host.localBatchProblem(["a", "b"], (target) => {
          if (target === "b") throw new Error("boom");
          return undefined;
        }),
      ).toBe("boom");
      expect(
        host.localBatchProblem(["a"], () => {
          throw "non-error-failure";
        }),
      ).toBe("non-error-failure");
    });
  });

  describe("reviewLocalBatch", () => {
    it("allows all targets when auto-applied and runs requireActive after approvals resolve", async () => {
      const { host, bots } = track(createHarness({ autoApply: () => true }));
      const requireActive = vi.fn();

      const outcome = await host.reviewLocalBatch(
        bots[0]!,
        "thread-bot-a",
        [{ botId: "bot-b" }],
        makeCall(["bot-b"], "help with tests", { consult: true }),
        requireActive,
      );

      expect(outcome).toBeUndefined();
      expect(requireActive).toHaveBeenCalledTimes(1);
    });

    it("returns a user-denied summary when every blocked target is denied", async () => {
      const { host, bots, messages, approvalBus } = track(createHarness());
      const requireActive = vi.fn();

      const pending = host.reviewLocalBatch(
        bots[0]!,
        "thread-bot-a",
        [{ botId: "bot-b" }],
        makeCall(["bot-b"], "delegate task"),
        requireActive,
      );

      const cards = messages.get("thread-bot-a") ?? [];
      expect(cards).toHaveLength(1);
      expect(cards[0]?.card?.tool).toBe("delegate_bot");
      const requestId = cards[0]!.card!.requestId!;
      expect(resolvePeerComms(approvalBus, requestId, "deny")).toBe(true);

      const result = await pending;
      expect(requireActive).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        error: "Denied by user; no work sent.",
        approvals: [
          {
            botId: "bot-b",
            error: "denied by user",
            approvalOutcome: "deny",
            approvalSource: "user",
          },
        ],
      });
    });

    it("returns a combined failure message when an approval is cancelled before a decision", async () => {
      const { host, bots, messages } = track(createHarness());
      const requireActive = vi.fn();

      const pending = host.reviewLocalBatch(
        bots[0]!,
        "thread-bot-a",
        [{ botId: "bot-b" }],
        makeCall(["bot-b"], "ask question", { consult: true }),
        requireActive,
      );

      const cards = messages.get("thread-bot-a") ?? [];
      expect(cards).toHaveLength(1);
      expect(cards[0]?.card?.tool).toBe("ask_bot");
      cancelPeerApprovalsForThread("thread-bot-a");

      const result = await pending;
      expect(result).toEqual({
        error: "the approval was cancelled before a decision; no work sent.",
        approvals: [
          {
            botId: "bot-b",
            error: "the approval was cancelled before a decision",
            approvalOutcome: "cancelled",
            approvalSource: "system",
          },
        ],
      });
    });
  });

  describe("explain", () => {
    it("delegates to placesElsewhere when the link is off or target lives in a team, and returns link hint when on", () => {
      const { host } = track(createHarness());
      const places = {
        explain: vi.fn((name: string) => ({ where: `${name} is elsewhere` })),
        kindOf: vi.fn((name: string) => (name === "TeamBot" ? ("team" as const) : ("cloud" as const))),
      };

      expect(host.explain("CloudBot", places)).toEqual({ where: "CloudBot is elsewhere" });
      expect(places.explain).toHaveBeenCalledWith("CloudBot");

      host.link.turnOn({
        self: { id: COMPUTER_ID, name: "Workstation" },
        origin: "https://cloud.example.com",
        token: "tok-1234567890abcdef",
        peer: { id: CLOUD_ID, name: "My Cloud" },
      });
      host.link.receive(CLOUD_KEY, [
        { t: "hello", place: { id: CLOUD_ID, name: "My Cloud" }, bots: [{ id: "remote-1", name: "CloudBot" }] },
      ]);

      expect(host.explain("TeamBot", places)).toEqual({ where: "TeamBot is elsewhere" });
      const hinted = host.explain("MissingBot", places);
      expect(hinted).toEqual({
        hint: expect.stringContaining(`CloudBot on My Cloud (id ${linkedId(CLOUD_KEY, "remote-1")})`),
      });
    });
  });

  describe("stand-in syncing, start(), watchers, and close()", () => {
    it("keeps absent far room members in standIns and notifies roomChanged when link is off", () => {
      const farId = linkedId(CLOUD_KEY, "far-bot");
      const room = makeGroup("room-1", "Shared", ["bot-a", farId]);
      const { host, store, roomChanged, emitChange } = track(createHarness({ groups: [room] }));

      host.start();

      const absentRecord = store.standIns.get(farId);
      expect(absentRecord).toBeDefined();
      expect(absentRecord?.home).toMatchObject({ place: CLOUD_KEY, botId: "far-bot", gone: "off" });
      expect(roomChanged).toHaveBeenCalledWith("room-1");

      roomChanged.mockClear();
      room.memberIds = ["bot-a"];
      emitChange({ type: "group" } as StoreChange);

      expect(store.standIns.size).toBe(0);
      expect(roomChanged).toHaveBeenCalledWith("room-1");
    });

    it("populates standIns for live linked bots and forwards bot changes while link is on", () => {
      vi.useFakeTimers();
      const { host, store, emitChange } = track(createHarness());

      host.link.turnOn({
        self: { id: COMPUTER_ID, name: "Workstation" },
        origin: "https://cloud.example.com",
        token: "tok-1234567890abcdef",
        peer: { id: CLOUD_ID, name: "My Cloud" },
      });
      host.link.receive(CLOUD_KEY, [
        {
          t: "hello",
          place: { id: CLOUD_ID, name: "My Cloud" },
          bots: [
            {
              id: "cloud-1",
              name: "Researcher",
              title: "Analyst",
              description: "Finds answers",
              model: "claude-opus-4",
              color: "amber",
              mascotBody: "owl",
              mascotFaceColor: "#fff",
            },
          ],
        },
      ]);

      const remoteId = linkedId(CLOUD_KEY, "cloud-1");
      const standIn = store.standIns.get(remoteId);
      expect(standIn).toMatchObject({
        id: remoteId,
        name: "Researcher",
        color: "amber",
        title: "Analyst",
        description: "Finds answers",
        mascotBody: "owl",
        mascotFaceColor: "#fff",
        modelSelection: { instanceId: "", model: "claude-opus-4" },
        home: { place: CLOUD_KEY, placeName: "My Cloud", botId: "cloud-1", kind: "cloud" },
      });

      const botsChangedSpy = vi.spyOn(host.link, "botsChanged");
      host.link.pair({
        self: { id: COMPUTER_ID, name: "Cloud Host" },
        sessionId: "sess-acceptor",
        computer: { id: "laptop-1", name: "Laptop" },
      });
      host.start();

      emitChange({ type: "bot" } as StoreChange);
      emitChange({ type: "bot.deleted" } as StoreChange);
      emitChange({ type: "bots.order" } as StoreChange);
      emitChange({ type: "group.deleted", groupId: "g-1" } as StoreChange);
      expect(botsChangedSpy).toHaveBeenCalledTimes(3);

      const tidySpy = vi.spyOn(host.link, "tidy");
      vi.advanceTimersByTime(60 * 60_000);
      expect(tidySpy).toHaveBeenCalledTimes(1);

      host.close();
      botsChangedSpy.mockClear();
      tidySpy.mockClear();
      emitChange({ type: "bot" } as StoreChange);
      vi.advanceTimersByTime(60 * 60_000);
      expect(botsChangedSpy).not.toHaveBeenCalled();
      expect(tidySpy).not.toHaveBeenCalled();
    });
  });

  describe("coordinate() and linked approval / sent / result wiring", () => {
    it("enqueues remote hand-offs, writes redacted sentRow, and posts resultRow + unread marks", async () => {
      const room = makeGroup("room-1", "Ops", ["bot-a"]);
      const {
        host,
        bots,
        messages,
        patchTask,
        markGroupThreadUnread,
        sentWith,
        returnedWith,
      } = track(
        createHarness({
          groups: [room],
          sentWith: () => ({ attachments: [{ kind: "file", path: "/a.txt", mime: "text/plain", name: "a.txt" }] }),
          returnedWith: () => ({ attachments: [{ kind: "file", path: "/b.txt", mime: "text/plain", name: "b.txt" }] }),
        }),
      );

      host.link.turnOn({
        self: { id: COMPUTER_ID, name: "Workstation" },
        origin: "https://cloud.example.com",
        token: "tok-1234567890abcdef",
        peer: { id: CLOUD_ID, name: "My Cloud" },
      });
      host.link.receive(CLOUD_KEY, [
        { t: "hello", place: { id: CLOUD_ID, name: "My Cloud" }, bots: [{ id: "cloud-1", name: "CloudBot" }] },
      ]);

      const remoteId = linkedId(CLOUD_KEY, "cloud-1");
      const handed: string[] = [];
      const localFallback = vi.fn(async () => ({ status: 200, body: { ok: true } }));

      const response = await host.coordinate(
        makeCall([remoteId], "check metrics", {
          reason: "daily review",
          doneWhen: "token sk-ant-api03-1234567890abcdefghijklmnop verified",
        }),
        {
          sender: bots[0]!,
          address: { groupId: room.id, botId: "bot-a", threadId: room.threadId },
          generation: "gen-1",
          external: false,
          handed: (nodeId) => handed.push(nodeId),
        },
        () => {},
        localFallback,
      );

      expect(response.status).toBe(200);
      expect(handed).toHaveLength(1);
      expect(localFallback).not.toHaveBeenCalled();
      expect(sentWith).toHaveBeenCalledWith(handed[0]);

      const roomMsgs = messages.get(room.threadId) ?? [];
      expect(roomMsgs).toHaveLength(1);
      expect(roomMsgs[0]?.sentDirectly).toEqual({ name: "CloudBot (My Cloud)" });
      expect(roomMsgs[0]?.doneWhen).not.toContain("sk-ant-api03-1234567890abcdefghijklmnop");
      expect(roomMsgs[0]?.attachments).toHaveLength(1);

      const wrappedHost = host.link.host({
        validate: () => undefined,
        busy: () => false,
        run: async () => ({ ok: true, text: "" }),
        report: () => {},
        changed: () => {},
        park: () => {},
        names: () => ({ requester: "Alpha", assignee: "Beta" }),
        levelOf: () => ({ level: "full" }),
        chiefOf: () => false,
      });

      const roomParent = makeHandoffView({
        id: "parent-room",
        parentId: undefined,
        groupId: room.id,
        botId: "bot-a",
        threadId: room.threadId,
      });
      const completedChild = makeHandoffView({
        id: "child-room",
        parentId: roomParent.id,
        botId: remoteId,
        threadId: `${remoteId}:${room.threadId}`,
        status: "completed",
        result: "Done with secret sk-ant-api03-1234567890abcdefghijklmnop",
      });
      wrappedHost.report(completedChild, roomParent);

      expect(returnedWith).toHaveBeenCalledWith(completedChild, roomParent);
      expect(markGroupThreadUnread).toHaveBeenCalledWith(room.id, room.threadId, true);
      const latestRoomMsg = (messages.get(room.threadId) ?? []).at(-1);
      expect(latestRoomMsg?.tool?.ok).toBe(true);
      expect(latestRoomMsg?.tool?.output).not.toContain("sk-ant-api03-1234567890abcdefghijklmnop");

      const directParent = makeHandoffView({
        id: "parent-direct",
        parentId: undefined,
        groupId: undefined,
        botId: "bot-a",
        threadId: "thread-bot-a",
        reply: "resume",
      });
      const directChild = makeHandoffView({
        id: "child-direct",
        parentId: directParent.id,
        botId: remoteId,
        threadId: `${remoteId}:thread-bot-a`,
        status: "completed",
        result: "All green",
      });
      wrappedHost.report(directChild, directParent);
      expect(patchTask).toHaveBeenCalledWith("bot-a", "thread-bot-a", { unread: true });

      const missingParent = makeHandoffView({
        id: "parent-missing",
        parentId: undefined,
        groupId: undefined,
        botId: "bot-a",
        threadId: "non-existent-thread",
      });
      const beforeMissing = (messages.get("non-existent-thread") ?? []).length;
      wrappedHost.report(directChild, missingParent);
      expect((messages.get("non-existent-thread") ?? []).length).toBe(beforeMissing);
    });

    it("enforces peerAllowed and peerReviewRequired in approveLinked during coordinate()", async () => {
      const restrictedBot = makeBot("bot-restricted", "Restricted", { peers: [] });
      const reviewedBot = makeBot("bot-reviewed", "Reviewed");
      const { host, messages, approvalBus } = track(
        createHarness({
          bots: [restrictedBot, reviewedBot],
          peerReviewRequired: (bot) => bot.id === "bot-reviewed",
        }),
      );

      host.link.turnOn({
        self: { id: COMPUTER_ID, name: "Workstation" },
        origin: "https://cloud.example.com",
        token: "tok-1234567890abcdef",
        peer: { id: CLOUD_ID, name: "My Cloud" },
      });
      host.link.receive(CLOUD_KEY, [
        { t: "hello", place: { id: CLOUD_ID, name: "My Cloud" }, bots: [{ id: "cloud-1", name: "CloudBot" }] },
      ]);

      const remoteId = linkedId(CLOUD_KEY, "cloud-1");
      const localFallback = vi.fn(async () => ({ status: 200, body: {} }));

      const disallowed = await host.coordinate(
        makeCall([remoteId], "hello"),
        {
          sender: restrictedBot,
          address: { botId: restrictedBot.id, threadId: restrictedBot.threadId },
          generation: "gen-1",
          external: false,
          handed: () => {},
        },
        () => {},
        localFallback,
      );
      expect(disallowed.status).toBe(403);
      expect(disallowed.body.error).toContain("not an allowed peer");

      const deniedPending = host.coordinate(
        makeCall([remoteId], "need approval"),
        {
          sender: reviewedBot,
          address: { botId: reviewedBot.id, threadId: reviewedBot.threadId },
          generation: "gen-2",
          external: false,
          handed: () => {},
        },
        () => {},
        localFallback,
      );
      const card = (messages.get(reviewedBot.threadId) ?? [])[0];
      expect(card?.card?.requestId).toBeDefined();
      resolvePeerComms(approvalBus, card!.card!.requestId!, "deny");

      const denied = await deniedPending;
      expect(denied.status).toBe(403);
      expect(denied.body.error).toContain("denied by user");
    });

    it("rejects coordinate() when sourceProblem fails for a room the sender does not belong to", async () => {
      const room = makeGroup("room-1", "Ops", ["bot-b"]);
      const { host, bots } = track(createHarness({ groups: [room] }));

      host.link.turnOn({
        self: { id: COMPUTER_ID, name: "Workstation" },
        origin: "https://cloud.example.com",
        token: "tok-1234567890abcdef",
        peer: { id: CLOUD_ID, name: "My Cloud" },
      });
      host.link.receive(CLOUD_KEY, [
        { t: "hello", place: { id: CLOUD_ID, name: "My Cloud" }, bots: [{ id: "cloud-1", name: "CloudBot" }] },
      ]);

      const remoteId = linkedId(CLOUD_KEY, "cloud-1");
      const result = await host.coordinate(
        makeCall([remoteId], "run this"),
        {
          sender: bots[0]!,
          address: { groupId: room.id, botId: "bot-a", threadId: room.threadId },
          generation: "gen-1",
          external: false,
          handed: () => {},
        },
        () => {},
        vi.fn(async () => ({ status: 200, body: {} })),
      );

      expect(result.status).toBe(409);
      expect(result.body.error).toBe(
        "Coordination needs a room you are a member of, or your own conversation.",
      );
    });
  });

  describe("routes, session issuance/revocation, and incoming work thread/file wiring", () => {
    it("issues link-scoped sessions on /api/bot-link/pair and revokes replaced sessions", async () => {
      const { host, issuedSessions, revokedSessions } = track(createHarness());

      const first = await invokeRoute(host.routes, {
        method: "POST",
        path: PAIR_PATH,
        body: { computer: { id: "comp-1", name: "MacBook" }, name: "My Cloud" },
      });
      expect(first.status).toBe(200);
      expect(issuedSessions).toHaveLength(1);
      expect(issuedSessions[0]).toMatchObject({
        label: "Bot link · MacBook",
        scopes: ["admin", "client"],
        userId: "bot-link:comp-1",
        email: "owner@example.com",
      });

      const second = await invokeRoute(host.routes, {
        method: "POST",
        path: PAIR_PATH,
        body: { computer: { id: "comp-1", name: "MacBook" }, name: "My Cloud" },
      });
      expect(second.status).toBe(200);
      expect(revokedSessions).toEqual(["sess-1"]);
    });

    it("denies /api/bot-link state route when local() returns false", async () => {
      const { host } = track(createHarness({ local: () => false }));

      const response = await invokeRoute(host.routes, {
        method: "GET",
        path: STATE_PATH,
      });
      expect(response.status).toBe(403);
    });

    it("opens a titled work thread when receiving an incoming handoff over the link", () => {
      const { host, createTask, titleHanded, coordinator } = track(createHarness());

      host.link.pair({
        self: { id: CLOUD_ID, name: "My Cloud" },
        sessionId: "sess-1",
        computer: { id: COMPUTER_ID, name: "Workstation" },
      });
      host.link.receive(COMPUTER_KEY, [
        {
          t: "handoff",
          id: "handoff-1",
          to: "bot-a",
          from: { botId: "comp-bot", name: "DeskBot", threadId: "desk-thread-1" },
          thread: "remote-work-1",
          text: "Summarize the deployment logs",
          mode: "work",
          origin: { kind: "person" },
        },
      ]);

      expect(createTask).toHaveBeenCalledTimes(1);
      expect(titleHanded).toHaveBeenCalledWith(
        "bot-a",
        "bot-a-work-1",
        "Summarize the deployment logs",
        "@DeskBot · ",
      );
      expect(coordinator.enqueue).toHaveBeenCalledTimes(1);
    });

    it("stores incoming handoff files through storeFile, filtering to image/file kinds", async () => {
      const storeFile = vi.fn(async (_path: string, name: string) => ({
        attachment: {
          kind: name.endsWith(".png") ? "image" : name.endsWith(".txt") ? "file" : "unsupported",
          path: `/stored/${name}`,
          mime: name.endsWith(".png") ? "image/png" : "text/plain",
          name,
        },
        bytes: 42,
      }));
      const { host, files, coordinator } = track(createHarness({ storeFile }));

      host.link.pair({
        self: { id: CLOUD_ID, name: "My Cloud" },
        sessionId: "sess-1",
        computer: { id: COMPUTER_ID, name: "Workstation" },
      });

      const destA = host.link.incoming(COMPUTER_KEY, "handoff-files", "sent", 0, "chart.png");
      const destB = host.link.incoming(COMPUTER_KEY, "handoff-files", "sent", 1, "notes.txt");
      const destC = host.link.incoming(COMPUTER_KEY, "handoff-files", "sent", 2, "skip.bin");
      expect(destA && destB && destC).toBeTruthy();
      writeFileSync(destA!, "a".repeat(42));
      writeFileSync(destB!, "b".repeat(42));
      writeFileSync(destC!, "c".repeat(42));

      host.link.receive(COMPUTER_KEY, [
        {
          t: "handoff",
          id: "handoff-files",
          to: "bot-a",
          from: { botId: "comp-bot", name: "DeskBot", threadId: "desk-thread-1" },
          thread: "remote-files-1",
          text: "Inspect these attachments",
          mode: "work",
          origin: { kind: "person" },
          files: [
            { name: "chart.png", mime: "image/png", kind: "image", bytes: 42 },
            { name: "notes.txt", mime: "text/plain", kind: "file", bytes: 42 },
            { name: "skip.bin", mime: "application/octet-stream", kind: "file", bytes: 42 },
          ],
        },
      ]);

      await vi.waitFor(() => {
        expect(files.crossed).toHaveBeenCalledTimes(1);
      });
      expect(storeFile).toHaveBeenCalledTimes(3);
      expect(files.crossed).toHaveBeenCalledWith(
        expect.any(String),
        "sent",
        { botId: linkedId(COMPUTER_KEY, "comp-bot"), name: "DeskBot" },
        [
          { kind: "image", path: "/stored/chart.png", name: "chart.png", mime: "image/png", bytes: 42 },
          { kind: "file", path: "/stored/notes.txt", name: "notes.txt", mime: "text/plain", bytes: 42 },
        ],
      );
      expect(coordinator.enqueue).toHaveBeenCalledTimes(1);
    });
  });
});
