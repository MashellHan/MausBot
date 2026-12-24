import { mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelSelection, WireGroup } from "../../shared/wire.ts";
import {
  cancelChannelMessage,
  channelQueueHeld,
  channelQueueItem,
  queueChannelMessage,
  queuedChannelSends,
  restoreChannelMessages,
} from "../channel-queue.ts";
import * as channelQueue from "../channel-queue.ts";
import { DATA_DIR } from "../config.ts";
import type { ProviderInstance, SteerOutcome } from "../contracts.ts";
import { createRunOwners } from "../host/run-owner.ts";
import { closeMessageDb, insertNotificationLog, recentNotificationLog } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SendSequencer } from "../send-idempotency.ts";
import type { SessionRecord } from "../sessions.ts";
import { Store, type GroupRecord } from "../store.ts";
import { createChannelRoutes, type ChannelRouteDeps } from "./channels.ts";
import { notificationListedFor } from "./notifications.ts";
import { PASS } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const PRIYA = "p_priyapriyapriyapriyapr";
const TOM = "p_tomtomtomtomtomtomtomt";

const loopbackAdmin: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function sessionAuth(opts: { id?: string; scopes?: Array<"admin" | "client">; email?: string } = {}): RequestAuth {
  const scopes = opts.scopes ?? ["client"];
  const session: SessionRecord = {
    id: opts.id ?? "sess-1",
    tokenHash: "0".repeat(64),
    label: "Test session",
    scopes,
    email: opts.email,
    createdAt: 1,
    lastSeenAt: 1,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  return { kind: "session", session, via: "bearer", scopes };
}

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
  restoreChannelMessages();
});

afterEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

interface InvokeOptions {
  method: string;
  path: string;
  body?: unknown;
  auth?: RequestAuth;
  headers?: Record<string, string>;
}

interface InvokeResult {
  passed: boolean;
  status: number;
  body: Record<string, any>;
}

function createFixture(overrides: Partial<ChannelRouteDeps> = {}) {
  const store = new Store(() => sonnet);
  const botA = store.createBot({ name: "Scout" }, { seedMessages: false });
  const botB = store.createBot({ name: "Builder" }, { seedMessages: false });
  const group = store.createGroup("Engineering", [botA.id, botB.id]);
  const dm = store.createGroup("Scout & Builder", [botA.id, botB.id], true);

  const broadcasts: Array<Record<string, unknown>> = [];
  const threadStarters = new Map<string, string>();
  const lastReply = new Map<string, string>();
  const groupSpeakers = new Map<string, { botId: string }>();
  const groupTurnOperations = new Map<string, Set<{ threadId: string; cancelled: boolean }>>();

  const spies = {
    disableForGroup: vi.fn(),
    clearTurnDigestState: vi.fn(),
    closeOpenApprovals: vi.fn(),
    revokeInternalCapabilitiesForThread: vi.fn(),
    stagedSkillCleanupsForThread: vi.fn(() => [] as Array<{ botId: string; stagedId: string }>),
    rejectDeletedThreadSkillStages: vi.fn(),
    dropThread: vi.fn(),
    applyRoomHoldsFromMessage: vi.fn(),
    cancelGroupTurnOperations: vi.fn(),
    drainQueuedChannelSends: vi.fn(),
    roomMemberContextRequest: vi.fn(() => true),
    threadRead: vi.fn(),
    startGroupTurn: vi.fn((groupId, text, replyTo, sendId, channelMode, _queueId, options) => {
      const targetThreadId = options.threadId ?? store.group(groupId)!.threadId;
      return store.appendMessage(targetThreadId, {
        role: "user",
        kind: "text",
        text,
        replyToId: replyTo?.id,
        sendId,
        channelMode,
        via: options.via,
        sender: options.sender,
      });
    }),
  };

  const toWireGroup = (record: GroupRecord): WireGroup => ({
    id: record.id,
    name: record.name,
    threadId: record.threadId,
    memberIds: [...record.memberIds],
    dm: record.dm,
    unread: record.unread,
    bulletin: record.bulletin,
    tasks: record.tasks,
  } as unknown as WireGroup);

  const deps: ChannelRouteDeps = {
    store,
    cfg: {},
    userName: () => "User",
    desktopManaged: true,
    routines: () => ({ disableForGroup: spies.disableForGroup }),
    broadcast: (payload) => { broadcasts.push(payload); },
    notificationListed: notificationListedFor(),
    actorKey: (auth) => auth.session.email ?? auth.session.id,
    threadStarters: { set: (threadId, actor) => { if (actor) threadStarters.set(threadId, actor); } },
    phoneSecretSubmissions: { hasGroup: () => false, hasThread: () => false },
    sendSequencer: new SendSequencer(),
    roomMemberContexts: { request: spies.roomMemberContextRequest },
    skillReview: { dropThread: spies.dropThread },
    groupSpeakers,
    groupTurnOperations,
    lastReply,
    cloudThreadRefusal: () => null,
    messageSender: () => undefined,
    usageTriggerFor: () => ({ kind: "user" }),
    publicGroupState: toWireGroup,
    groupWithThread: toWireGroup,
    updateChannel: (groupId, value) => {
      const patch = value as Record<string, unknown>;
      const updated = store.patchGroup(groupId, patch as never);
      if (!updated) throw Object.assign(new Error("no such room"), { status: 404 });
      return updated;
    },
    groupIsWorking: () => false,
    groupThreadIsWorking: () => false,
    readCursor: (threadId) => {
      const messages = store.messagesFor(threadId);
      const last = messages[messages.length - 1];
      return last ? { lastReadMessageId: last.id } : {};
    },
    threadRead: spies.threadRead,
    pageSize: (raw) => (raw === null ? undefined : /^\d+$/.test(raw) ? Number(raw) : null),
    messagePage: (threadId, limit) => {
      const all = store.messagesFor(threadId);
      const messages = limit === undefined ? all : all.slice(-limit);
      return { messages, hasMore: limit !== undefined && all.length > limit, activeLeafId: null };
    },
    resolveReplyTarget: (threadId, value) => {
      if (value === undefined || value === null || value === "") return undefined;
      return store.messagesFor(threadId).find((message) => message.id === value);
    },
    runningTurnInstance: () => null,
    engineSteersImages: () => false,
    startGroupTurn: spies.startGroupTurn,
    applyRoomHoldsFromMessage: spies.applyRoomHoldsFromMessage,
    cancelGroupTurnOperations: spies.cancelGroupTurnOperations,
    speakerOnHandedWork: () => false,
    drainQueuedChannelSends: spies.drainQueuedChannelSends,
    clearTurnDigestState: spies.clearTurnDigestState,
    closeOpenApprovals: spies.closeOpenApprovals,
    revokeInternalCapabilitiesForThread: spies.revokeInternalCapabilitiesForThread,
    stagedSkillCleanupsForThread: spies.stagedSkillCleanupsForThread,
    rejectDeletedThreadSkillStages: spies.rejectDeletedThreadSkillStages,
    ...overrides,
  };

  const handler = createChannelRoutes(deps);

  const invoke = async ({
    method,
    path,
    body = null,
    auth = loopbackAdmin,
    headers = {},
  }: InvokeOptions): Promise<InvokeResult> => {
    let reply: { status: number; body: Record<string, any> } | null = null;
    const url = new URL(path, "http://127.0.0.1");
    const req = { headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    const res = { headersSent: false, writableEnded: false } as ServerResponse;
    const out = await handler({
      req,
      res,
      url,
      path: url.pathname,
      method,
      auth,
      json: (_res, status, payload) => {
        reply = { status, body: (payload ?? {}) as Record<string, any> };
      },
      readBody: async () => body,
    });
    if (out === PASS) return { passed: true, status: 0, body: {} };
    if (!reply) throw new Error(`route ${method} ${path} returned without PASS or json()`);
    return { passed: false, ...(reply as { status: number; body: Record<string, any> }) };
  };

  return { store, botA, botB, group, dm, broadcasts, threadStarters, lastReply, groupSpeakers, groupTurnOperations, spies, invoke };
}

describe("createChannelRoutes dispatch", () => {
  it("returns PASS for unmatched paths and methods", async () => {
    const { invoke, group } = createFixture();
    expect((await invoke({ method: "GET", path: `/api/groups/${group.id}` })).passed).toBe(true);
    expect((await invoke({ method: "GET", path: "/api/other" })).passed).toBe(true);
    expect((await invoke({ method: "PUT", path: `/api/groups/${group.id}/read` })).passed).toBe(true);
  });
});

describe("channel tasks lifecycle", () => {
  it("creates, switches with pagination/zero-messages, patches, and deletes channel tasks", async () => {
    const { store, group, dm, threadStarters, lastReply, spies, invoke } = createFixture();
    const aliceSession = sessionAuth({ id: "sess-alice", email: "alice@example.test", scopes: ["admin", "client"] });

    expect(await invoke({ method: "POST", path: "/api/groups/missing/tasks", body: { title: "X" } }))
      .toMatchObject({ status: 404, body: { error: "no such channel" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${dm.id}/tasks`, body: { title: "X" } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks`, body: ["bad"] }))
      .toMatchObject({ status: 400, body: { error: "body must be a JSON object" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks`, body: { title: 123 } }))
      .toMatchObject({ status: 400, body: { error: "title must be text" } });

    const created = await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks`, body: { title: "Release prep" }, auth: aliceSession });
    expect(created.status).toBe(201);
    const secondThreadId = created.body.task.threadId as string;
    expect(threadStarters.get(secondThreadId)).toBe("alice@example.test");

    store.appendMessage(secondThreadId, { role: "user", kind: "text", text: "msg-1" });
    store.appendMessage(secondThreadId, { role: "bot", kind: "text", text: "msg-2" });
    store.appendMessage(secondThreadId, { role: "user", kind: "text", text: "msg-3" });

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${secondThreadId}?messages=-5` }))
      .toMatchObject({ status: 400, body: { error: "messages must be a non-negative whole number" } });

    const switchedZero = await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${secondThreadId}?messages=0` });
    expect(switchedZero.status).toBe(200);
    expect("messages" in switchedZero.body.group).toBe(false);
    expect(spies.threadRead).toHaveBeenCalledWith(loopbackAdmin, secondThreadId);

    const switchedTail = await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${secondThreadId}?messages=2` });
    expect(switchedTail.status).toBe(200);
    expect(switchedTail.body.group.messages.map((msg: { text: string }) => msg.text)).toEqual(["msg-2", "msg-3"]);
    expect(switchedTail.body.group.hasMore).toBe(true);

    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { unknownField: true } }))
      .toMatchObject({ status: 400, body: { error: "unsupported channel thread setting" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: {} }))
      .toMatchObject({ status: 400, body: { error: "unsupported channel thread setting" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { pinned: "yes" } }))
      .toMatchObject({ status: 400, body: { error: "pinned must be a boolean" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { title: 42 } }))
      .toMatchObject({ status: 400, body: { error: "title must be a string" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { archivedAt: -1 } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { turnTimeoutMinutes: 0 } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { owner: "alice" } }))
      .toMatchObject({ status: 400, body: { error: "owner must be an object or null" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${secondThreadId}`, body: { owner: { id: "   " } } }))
      .toMatchObject({ status: 400, body: { error: "owner.id must be a non-empty string" } });

    const patched = await invoke({
      method: "PATCH",
      path: `/api/groups/${group.id}/tasks/${secondThreadId}`,
      body: { title: "Launch checklist", pinned: true, turnTimeoutMinutes: 15, archivedAt: 1000, owner: { id: "u-1", name: "Alice" } },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.task).toMatchObject({ title: "Launch checklist", pinned: true, turnTimeoutMinutes: 15, archivedAt: 1000 });

    lastReply.set(secondThreadId, "r-1");
    spies.stagedSkillCleanupsForThread.mockReturnValueOnce([{ botId: "b-1", stagedId: "s-1" }]);
    const deleted = await invoke({ method: "DELETE", path: `/api/groups/${group.id}/tasks/${secondThreadId}` });
    expect(deleted.status).toBe(200);
    expect(lastReply.has(secondThreadId)).toBe(false);
    expect(spies.clearTurnDigestState).toHaveBeenCalledWith(secondThreadId);
    expect(spies.dropThread).toHaveBeenCalledWith(secondThreadId);
    expect(spies.revokeInternalCapabilitiesForThread).toHaveBeenCalledWith(secondThreadId);
    expect(spies.rejectDeletedThreadSkillStages).toHaveBeenCalledWith([{ botId: "b-1", stagedId: "s-1" }]);

    const lastRemaining = await invoke({ method: "DELETE", path: `/api/groups/${group.id}/tasks/${group.threadId}` });
    expect(lastRemaining).toMatchObject({ status: 400, body: { error: "a channel keeps at least one task" } });
  });

  it("enforces cloudThreadRefusal, busy checks, and phoneSecretSubmissions locks on fork/patch/delete/bulk-delete", async () => {
    const busyThreads = new Set<string>();
    const refusedThreads = new Set<string>();
    let secretGroupLocked = false;
    const { store, group, invoke } = createFixture({
      groupThreadIsWorking: (_groupId, threadId) => busyThreads.has(threadId),
      cloudThreadRefusal: (_auth, threadId) => (refusedThreads.has(threadId) ? "not your thread" : null),
      phoneSecretSubmissions: {
        hasGroup: () => secretGroupLocked,
        hasThread: (threadId) => threadId === "secret-thread",
      },
    });

    const mainThreadId = group.threadId;
    const msg = store.appendMessage(mainThreadId, { role: "bot", kind: "text", text: "checkpoint" });
    const t2 = store.createGroupTask(group.id, "Task 2")!;
    const t3 = store.createGroupTask(group.id, "Task 3")!;

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${mainThreadId}/forks`, body: { messageId: 123 } }))
      .toMatchObject({ status: 400, body: { error: "messageId must be a string" } });

    refusedThreads.add(mainThreadId);
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${mainThreadId}/forks`, body: { messageId: msg.id } }))
      .toMatchObject({ status: 403, body: { error: "not your thread" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${mainThreadId}`, body: { title: "Hijacked" } }))
      .toMatchObject({ status: 403, body: { error: "not your thread" } });
    const echoTitle = store.groupTaskByThread(group.id, mainThreadId)!.title;
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}/tasks/${mainThreadId}`, body: { pinned: true, title: echoTitle } }))
      .toMatchObject({ status: 200 });
    refusedThreads.delete(mainThreadId);

    busyThreads.add(mainThreadId);
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${mainThreadId}/forks`, body: { messageId: msg.id } }))
      .toMatchObject({ status: 409 });
    busyThreads.delete(mainThreadId);

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${mainThreadId}/forks`, body: { messageId: "no-such-msg" } }))
      .toMatchObject({ status: 404, body: { error: "no such completed message in this conversation" } });

    const forked = await invoke({
      method: "POST",
      path: `/api/groups/${group.id}/tasks/${mainThreadId}/forks`,
      body: { messageId: msg.id },
      auth: sessionAuth({ id: "sess-fork" }),
    });
    expect(forked.status).toBe(201);
    expect(forked.body.task.threadId).toBeTruthy();

    secretGroupLocked = true;
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks`, body: { title: "Blocked" } }))
      .toMatchObject({ status: 409 });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/${t2.threadId}` }))
      .toMatchObject({ status: 409 });
    secretGroupLocked = false;

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/delete`, body: { threadIds: [] } }))
      .toMatchObject({ status: 400 });

    busyThreads.add(t2.threadId);
    const bulk = await invoke({
      method: "POST",
      path: `/api/groups/${group.id}/tasks/delete`,
      body: { threadIds: [t2.threadId, t3.threadId, "missing-thread"] },
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.deleted).toEqual([t3.threadId]);
    expect(bulk.body.refused).toEqual([
      { threadId: t2.threadId, reason: "busy" },
      { threadId: "missing-thread", reason: "not-found" },
    ]);
    busyThreads.delete(t2.threadId);

    const allThreads = store.groupTasks(group.id).map((task) => task.threadId);
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/tasks/delete`, body: { threadIds: allThreads } }))
      .toMatchObject({ status: 400, body: { error: "a channel keeps at least one task" } });
  });
});

describe("room patch, read, delete, and compact routes", () => {
  it("enforces admin scope and cloudThreadRefusal on PATCH /api/groups/:id and supports personMarkRoom", async () => {
    const personMarkRoom = vi.fn((_auth, room: GroupRecord, unread: boolean) => ({
      id: room.id,
      name: room.name,
      threadId: room.threadId,
      memberIds: room.memberIds,
      unread,
    } as unknown as WireGroup));

    const { group, invoke } = createFixture({
      cloudThreadRefusal: (_auth, threadId) => (threadId === group.threadId ? "room owned by another" : null),
      personMarkRoom,
    });

    const clientSession = sessionAuth({ scopes: ["client"] });
    const adminSession = sessionAuth({ scopes: ["admin", "client"] });

    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}`, body: { memberIds: [] }, auth: clientSession }))
      .toMatchObject({ status: 403 });

    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}`, body: { name: "Renamed" }, auth: adminSession }))
      .toMatchObject({ status: 403, body: { error: "room owned by another" } });
    expect(await invoke({ method: "PATCH", path: `/api/groups/${group.id}`, body: { bulletin: "New pin" }, auth: adminSession }))
      .toMatchObject({ status: 403, body: { error: "room owned by another" } });

    const unreadRes = await invoke({ method: "PATCH", path: `/api/groups/${group.id}`, body: { unread: true }, auth: clientSession });
    expect(unreadRes.status).toBe(200);
    expect(unreadRes.body.group.unread).toBe(true);
    expect(personMarkRoom).toHaveBeenCalledWith(clientSession, expect.objectContaining({ id: group.id }), true);
  });

  it("marks channel and DM threads read, broadcasts group update, and marks notifications read", async () => {
    const { store, group, dm, broadcasts, spies, invoke } = createFixture();
    store.markGroupThreadUnread(group.id, group.threadId, true);
    insertNotificationLog({
      id: "notif-room-1",
      at: 100,
      kind: "done",
      botId: "b1",
      botName: "Scout",
      threadId: group.threadId,
      title: "Done",
      body: "",
      read: false,
    });

    expect(await invoke({ method: "POST", path: "/api/groups/missing/read", body: {} }))
      .toMatchObject({ status: 404, body: { error: "no such room" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/read`, body: { threadId: "unknown-thread" } }))
      .toMatchObject({ status: 404, body: { error: "no such channel task" } });

    const res = await invoke({ method: "POST", path: `/api/groups/${group.id}/read`, body: {} });
    expect(res.status).toBe(200);
    expect(spies.threadRead).toHaveBeenCalledWith(loopbackAdmin, group.threadId);
    expect(recentNotificationLog().find((entry) => entry.id === "notif-room-1")?.read).toBe(true);
    expect(broadcasts.some((frame) => frame.kind === "group")).toBe(true);

    expect(await invoke({ method: "POST", path: `/api/groups/${dm.id}/read`, body: { threadId: "other-thread" } }))
      .toMatchObject({ status: 404 });
    expect(await invoke({ method: "POST", path: `/api/groups/${dm.id}/read`, body: {} }))
      .toMatchObject({ status: 200 });
  });

  it("validates DELETE /api/groups/:id guards and cleans up deleted room threads", async () => {
    let working = true;
    const { store, group, lastReply, spies, invoke } = createFixture({
      groupIsWorking: () => working,
    });
    const extra = store.createGroupTask(group.id, "Extra")!;
    lastReply.set(group.threadId, "r-main");
    lastReply.set(extra.threadId, "r-extra");

    expect(await invoke({ method: "DELETE", path: "/api/groups/missing" }))
      .toMatchObject({ status: 404, body: { error: "no such room" } });
    expect(await invoke({ method: "DELETE", path: `/api/groups/${group.id}` }))
      .toMatchObject({ status: 409, body: { error: "this channel is working — stop that turn first" } });

    working = false;
    const res = await invoke({ method: "DELETE", path: `/api/groups/${group.id}` });
    expect(res).toMatchObject({ status: 200, body: { ok: true } });
    expect(store.group(group.id)).toBeUndefined();
    expect(spies.disableForGroup).toHaveBeenCalledWith(group.id);
    expect(spies.clearTurnDigestState).toHaveBeenCalledWith(group.threadId);
    expect(spies.clearTurnDigestState).toHaveBeenCalledWith(extra.threadId);
    expect(lastReply.size).toBe(0);
  });

  it("handles POST /api/groups/:id/members/:botId/compact checks and broadcast", async () => {
    let refused: string | null = null;
    const { group, botA, broadcasts, spies, invoke } = createFixture({
      cloudThreadRefusal: () => refused,
    });

    expect(await invoke({ method: "POST", path: `/api/groups/missing/members/${botA.id}/compact` }))
      .toMatchObject({ status: 404, body: { error: "no such room" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/members/not-a-member/compact` }))
      .toMatchObject({ status: 404, body: { error: "that bot is not in this room" } });

    refused = "forbidden thread";
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/members/${botA.id}/compact` }))
      .toMatchObject({ status: 403, body: { error: "forbidden thread" } });
    refused = null;

    spies.roomMemberContextRequest.mockReturnValueOnce(false);
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/members/${botA.id}/compact` }))
      .toMatchObject({ status: 409 });

    const ok = await invoke({ method: "POST", path: `/api/groups/${group.id}/members/${botA.id}/compact` });
    expect(ok).toMatchObject({ status: 202, body: { ok: true, threadId: group.threadId } });
    expect(broadcasts.some((frame) => frame.kind === "group")).toBe(true);
  });
});

describe("room messaging, queueing, steering, and interrupt routes", () => {
  it("validates POST /api/groups/:id/messages inputs, starts turns, queues while working, and enforces sendId idempotency", async () => {
    let working = false;
    const { group, dm, spies, invoke } = createFixture({
      groupThreadIsWorking: () => working,
    });

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: "not-object" }))
      .toMatchObject({ status: 400, body: { error: "body must be a JSON object" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "   " } }))
      .toMatchObject({ status: 400, body: { error: "text required" } });
    expect(await invoke({ method: "POST", path: "/api/groups/missing/messages", body: { text: "hi" } }))
      .toMatchObject({ status: 404, body: { error: "no such group" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "hi", mode: "invalid" } }))
      .toMatchObject({ status: 400, body: { error: "mode must be chat or goal" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${dm.id}/messages`, body: { text: "hi", mode: "goal" } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "hi", threadId: "bad id!" } }))
      .toMatchObject({ status: 400, body: { error: "threadId must be a task id" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "hi", threadId: "other-task" } }))
      .toMatchObject({ status: 409 });

    const sendId = "send-1111222233334444";
    const first = await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "hello room", sendId } });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ ok: true, threadId: group.threadId, message: { text: "hello room", sendId } });
    expect(spies.applyRoomHoldsFromMessage).toHaveBeenCalledWith(group.id, "hello room", undefined);

    const replay = await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "hello room", sendId } });
    expect(replay.status).toBe(202);
    expect(replay.body.message.id).toBe(first.body.message.id);
    expect(spies.startGroupTurn).toHaveBeenCalledTimes(1);

    await expect(
      invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "different text", sendId } }),
    ).rejects.toMatchObject({ status: 409 });

    working = true;
    const queuedSendId = "send-5555666677778888";
    const queued = await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "follow up", sendId: queuedSendId } });
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ ok: true, queued: true, threadId: group.threadId });
    const queueId = queued.body.queueId as string;

    const queuedReplay = await invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "follow up", sendId: queuedSendId } });
    expect(queuedReplay.body).toMatchObject({ ok: true, queued: true, queueId });

    const cancelled = await invoke({ method: "DELETE", path: `/api/groups/${group.id}/queue/${queueId}` });
    expect(cancelled).toMatchObject({ status: 200, body: { ok: true } });
    expect(await invoke({ method: "DELETE", path: `/api/groups/${group.id}/queue/${queueId}` }))
      .toMatchObject({ status: 404, body: { error: "no such queued message" } });

    await expect(
      invoke({ method: "POST", path: `/api/groups/${group.id}/messages`, body: { text: "follow up", sendId: queuedSendId } }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("enforces run-owner removal refusal on DELETE /api/groups/:id/queue/:queueId", async () => {
    const runOwners = createRunOwners({
      shared: () => true,
      directRequest: () => undefined,
      roomRequestMessageId: () => undefined,
      isRoom: () => true,
      messages: () => [],
      personName: (person) => (person === PRIYA ? "Priya" : "Tom"),
      language: () => "en",
    });
    const { group, invoke } = createFixture({
      runOwners,
      runActor: () => ({ person: TOM, admin: false }),
    });

    const { id: queueId } = queueChannelMessage(group.id, group.threadId, "Priya's follow-up", {
      sender: { id: PRIYA, name: "Priya" },
    });

    const refused = await invoke({ method: "DELETE", path: `/api/groups/${group.id}/queue/${queueId}` });
    expect(refused).toMatchObject({ status: 403, body: { code: "queued_not_yours" } });
    expect(channelQueueItem(group.id, queueId)).not.toBeNull();
    cancelChannelMessage(group.id, queueId);
  });

  it("steers a queued head into a running turn and restores the queue if steer is refused", async () => {
    let steerOutcome: SteerOutcome = "steered";
    const steerFn = vi.fn(async () => steerOutcome);
    const fakeInstance = {
      adapter: {
        capabilities: { queueing: true },
        steer: steerFn,
        interruptTurn: vi.fn(async () => {}),
      },
    } as unknown as ProviderInstance;

    const { store, botA, group, groupSpeakers, spies, invoke } = createFixture({
      runningTurnInstance: () => fakeInstance,
      groupThreadIsWorking: () => false,
    });
    groupSpeakers.set(group.threadId, { botId: botA.id });

    const { id: q1 } = queueChannelMessage(group.id, group.threadId, "focus on tests");
    const { id: q2 } = queueChannelMessage(group.id, group.threadId, "check lint too");

    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/queue/missing-q/steer`, body: {} }))
      .toMatchObject({ status: 404, body: { error: "no such queued message" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/queue/${q2}/steer`, body: {} }))
      .toMatchObject({ status: 200, body: { ok: true, queued: true, threadId: group.threadId, blockedBy: "ahead" } });

    steerOutcome = "refused";
    const refused = await invoke({ method: "POST", path: `/api/groups/${group.id}/queue/${q1}/steer`, body: {} });
    expect(refused).toMatchObject({ status: 200, body: { ok: true, queued: true, threadId: group.threadId } });
    expect(queuedChannelSends(group.threadId)).toBe(2);
    expect(spies.drainQueuedChannelSends).toHaveBeenCalledTimes(1);

    steerOutcome = "steered";
    const steered = await invoke({ method: "POST", path: `/api/groups/${group.id}/queue/${q1}/steer`, body: {} });
    expect(steered.status).toBe(200);
    expect(steered.body).toMatchObject({ ok: true, steered: true, threadId: group.threadId });
    expect(steerFn).toHaveBeenCalledTimes(2);
    expect(queuedChannelSends(group.threadId)).toBe(0);
    expect(store.messagesFor(group.threadId).some((msg) => msg.steered === true && msg.text === "focus on tests")).toBe(true);
  });

  it("restores the held queue when an unexpected error happens before steering starts", async () => {
    const steerFn = vi.fn(async (): Promise<SteerOutcome> => "steered");
    const fakeInstance = {
      adapter: {
        capabilities: { queueing: true },
        steer: steerFn,
        interruptTurn: vi.fn(async () => {}),
      },
    } as unknown as ProviderInstance;

    const { botA, group, groupSpeakers, invoke } = createFixture({
      runningTurnInstance: () => fakeInstance,
      userName: () => { throw new Error("user lookup failed"); },
    });
    groupSpeakers.set(group.threadId, { botId: botA.id });

    const { id: q1 } = queueChannelMessage(group.id, group.threadId, "do not drop me");
    const { id: q2 } = queueChannelMessage(group.id, group.threadId, "keep me too");

    await expect(
      invoke({ method: "POST", path: `/api/groups/${group.id}/queue/${q1}/steer`, body: {} }),
    ).rejects.toThrow("user lookup failed");
    expect(steerFn).not.toHaveBeenCalled();
    expect(channelQueueHeld(group.id, group.threadId)).toBe(false);
    expect(queuedChannelSends(group.threadId)).toBe(2);
    expect(channelQueueItem(group.id, q1)?.item.text).toBe("do not drop me");
    expect(channelQueueItem(group.id, q2)?.item.text).toBe("keep me too");
    cancelChannelMessage(group.id, q1);
    cancelChannelMessage(group.id, q2);
  });

  it("still drains and returns 200 if settling the held head throws after steered transcript append", async () => {
    const steerFn = vi.fn(async (): Promise<SteerOutcome> => "steered");
    const fakeInstance = {
      adapter: {
        capabilities: { queueing: true },
        steer: steerFn,
        interruptTurn: vi.fn(async () => {}),
      },
    } as unknown as ProviderInstance;

    const { store, botA, group, groupSpeakers, spies, invoke } = createFixture({
      runningTurnInstance: () => fakeInstance,
      groupThreadIsWorking: () => false,
    });
    groupSpeakers.set(group.threadId, { botId: botA.id });

    const { id: q1 } = queueChannelMessage(group.id, group.threadId, "steered line");
    const settleSpy = vi.spyOn(channelQueue, "settleHeldChannelQueueHead").mockImplementationOnce(() => {
      throw new Error("tail restore conflict");
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await invoke({ method: "POST", path: `/api/groups/${group.id}/queue/${q1}/steer`, body: {} });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ ok: true, steered: true, threadId: group.threadId, queueIds: [q1] });
      expect(spies.drainQueuedChannelSends).toHaveBeenCalledWith(group.threadId);
      expect(store.messagesFor(group.threadId).some((msg) => msg.queueId === q1 && msg.steered === true)).toBe(true);
      expect(channelQueueHeld(group.id, group.threadId)).toBe(false);
    } finally {
      settleSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("handles POST /api/groups/:id/interrupt validation, stopId idempotency, run-owner refusal, and cancellation", async () => {
    const interruptTurn = vi.fn(async () => {});
    const fakeInstance = { adapter: { interruptTurn } } as unknown as ProviderInstance;
    let stopRefusal: string | null = null;
    const runOwners = {
      stopRefusal: () => stopRefusal,
      removeRefusal: () => null,
      joinRefusal: () => null,
    };

    const { botA, group, groupSpeakers, groupTurnOperations, spies, invoke } = createFixture({
      runOwners: runOwners as unknown as ChannelRouteDeps["runOwners"],
      runActor: () => ({ person: TOM, admin: false }),
      runningTurnInstance: () => fakeInstance,
    });
    groupSpeakers.set(group.threadId, { botId: botA.id });
    groupTurnOperations.set(group.id, new Set([{ threadId: group.threadId, cancelled: false }]));

    expect(await invoke({ method: "POST", path: "/api/groups/missing/interrupt", body: {} }))
      .toMatchObject({ status: 404, body: { error: "no such room" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: ["bad"] }))
      .toMatchObject({ status: 400, body: { error: "body must be a JSON object" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: { threadId: "bad id" } }))
      .toMatchObject({ status: 400, body: { error: "threadId must be a task id" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: { stopId: "x" } }))
      .toMatchObject({ status: 400, body: { error: "stopId must be a client-generated id" } });
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: { threadId: "other-task" } }))
      .toMatchObject({ status: 409 });

    stopRefusal = "Only Priya or an admin can stop this.";
    expect(await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: {} }))
      .toMatchObject({ status: 403, body: { error: stopRefusal, code: "stop_not_yours" } });
    expect(spies.cancelGroupTurnOperations).not.toHaveBeenCalled();

    stopRefusal = null;
    const stopId = "stop-1234567890abcdef";
    const first = await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: { stopId } });
    expect(first).toMatchObject({ status: 200, body: { ok: true } });
    expect(spies.cancelGroupTurnOperations).toHaveBeenCalledWith(group.id, group.threadId);
    expect(spies.revokeInternalCapabilitiesForThread).toHaveBeenCalledWith(group.threadId);
    expect(interruptTurn).toHaveBeenCalledWith(group.threadId);
    expect(spies.closeOpenApprovals).toHaveBeenCalledWith(group.threadId);

    const replay = await invoke({ method: "POST", path: `/api/groups/${group.id}/interrupt`, body: { stopId } });
    expect(replay).toMatchObject({ status: 200, body: { ok: true } });
    expect(interruptTurn).toHaveBeenCalledTimes(1);
  });

  it("rejects concurrent duplicate settling room widget presses with 409 and honors threadShown", async () => {
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let callCount = 0;
    const sendSequencer: ChannelRouteDeps["sendSequencer"] = {
      run: async <T,>(_key: string | undefined, _fp: string, work: () => Promise<T>): Promise<T> => {
        callCount += 1;
        if (callCount === 1) {
          releaseFirst();
          await gate;
        }
        return work();
      },
    };
    let allowThread = true;
    const { botA, group, store, spies, invoke } = createFixture({
      sendSequencer,
      threadShown: () => allowThread,
    });
    const card = store.appendMessage(group.threadId, {
      role: "bot",
      kind: "widget",
      text: "Approve launch?",
      from: { botId: botA.id, name: botA.name, color: botA.color },
      widget: {
        v: 1,
        root: {
          type: "Card",
          confirm: { label: "Approve", action: { type: "launch.approve" } },
          children: [{ type: "Text", value: "Approve launch?" }],
        },
      },
    } as never);
    const desktopAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true };

    allowThread = false;
    const hidden = await invoke({
      method: "POST",
      path: `/api/groups/${group.id}/messages`,
      auth: desktopAuth,
      body: { threadId: group.threadId, widgetAction: { messageId: card.id, ref: "confirm" }, sendId: "send-hidden-123456" },
    });
    expect(hidden.status).toBe(404);
    expect(spies.startGroupTurn).not.toHaveBeenCalled();

    allowThread = true;
    const firstPromise = invoke({
      method: "POST",
      path: `/api/groups/${group.id}/messages`,
      auth: desktopAuth,
      body: { threadId: group.threadId, widgetAction: { messageId: card.id, ref: "confirm" }, sendId: "send-first-1234567" },
    });
    await firstEntered;

    const second = await invoke({
      method: "POST",
      path: `/api/groups/${group.id}/messages`,
      auth: desktopAuth,
      body: { threadId: group.threadId, widgetAction: { messageId: card.id, ref: "confirm" }, sendId: "send-second-123456" },
    });
    expect(second.status).toBe(409);

    releaseRun();
    const first = await firstPromise;
    expect(first.status).toBe(202);
    expect(spies.startGroupTurn).toHaveBeenCalledTimes(1);
  });
});
