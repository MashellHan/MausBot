import { mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelSelection, WireBot, WireTask } from "../../shared/wire.ts";
import { DATA_DIR } from "../config.ts";
import { closeMessageDb } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { Store, type BotRecord, type TaskRecord } from "../store.ts";
import { notificationListedFor } from "./notifications.ts";
import { PASS } from "./table.ts";
import { createTaskRoutes, type TaskRouteDeps } from "./tasks.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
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

function createFixture(overrides: Partial<TaskRouteDeps> = {}) {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Pepper" }, { seedMessages: false });
  const broadcasts: Array<Record<string, unknown>> = [];
  const threadStarters = new Map<string, string>();
  const directTurnGenerationByThread = new Map<string, string>();
  const titleRegenerations = new Set<string>();

  const spies = {
    cancelDirect: vi.fn(),
    forgetHandoff: vi.fn(),
    dropSkillThread: vi.fn(),
    settleDirectFollowup: vi.fn(),
    clearTurnDigestState: vi.fn(),
    revokeInternalCapabilitiesForThread: vi.fn(),
    stagedSkillCleanupsForThread: vi.fn(() => [] as Array<{ botId: string; stagedId: string }>),
    rejectDeletedThreadSkillStages: vi.fn(),
    threadRead: vi.fn(),
    modelSwitched: vi.fn(),
    autoTitleDrop: vi.fn(),
    generateThreadTitle: vi.fn(async (): Promise<string | null> => "Generated title"),
    isActiveRoutineThread: vi.fn(() => false),
    sideGet: vi.fn(() => null),
    sideDrop: vi.fn(),
  };

  const toWireBot = (record: BotRecord): WireBot => ({
    id: record.id,
    name: record.name,
    threadId: record.threadId,
    modelSelection: record.modelSelection,
    tasks: store.tasks(record.id).map((task) => toWireTask(task, record.modelSelection)),
  } as unknown as WireBot);

  const toWireTask = (task: TaskRecord, botModel: ModelSelection): WireTask => ({
    threadId: task.threadId,
    title: task.title,
    projectId: task.projectId,
    archivedAt: task.archivedAt,
    pinned: task.pinned,
    unread: task.unread,
    busy: task.busy,
    activity: task.activity,
    routineRunId: task.routineRunId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    snoozedUntil: task.snoozedUntil,
    link: task.link,
    surface: task.surface,
    modelSelection: task.modelSelection ?? botModel,
    approvalMode: task.approvalMode,
  } as unknown as WireTask);

  const deps: TaskRouteDeps = {
    store,
    mayEditFolders: () => true,
    sideConversations: { get: spies.sideGet, drop: spies.sideDrop },
    cloudHome: false,
    desktopManaged: true,
    hostedWorkspace: false,
    hostedFullAccessRefusal: "Hosted workspace refuses Full access",
    hostedModels: null,
    routines: () => ({ isActiveThread: spies.isActiveRoutineThread }),
    coordinator: { cancelDirect: spies.cancelDirect },
    handoffs: { forget: spies.forgetHandoff },
    skillReview: { dropThread: spies.dropSkillThread },
    threadStarters: { set: (threadId, actor) => { if (actor) threadStarters.set(threadId, actor); } },
    phoneSecretSubmissions: { hasBot: () => false, hasThread: () => false },
    titleRegenerations,
    automaticTitles: { generating: () => false, drop: spies.autoTitleDrop },
    directTurnGenerationByThread,
    actorKey: (auth) => auth.session.email ?? auth.session.id,
    cloudOwnerSession: () => true,
    cloudThreadRefusal: () => null,
    sharedWorkspaceFullAccessEnabled: () => false,
    supportsApprovalMode: () => true,
    threadBusy: () => false,
    broadcast: (payload) => { broadcasts.push(payload); },
    notificationListed: notificationListedFor(),
    publicBot: toWireBot,
    wireBot: toWireBot,
    wireTask: toWireTask,
    pageSize: (raw) => (raw === null ? undefined : /^\d+$/.test(raw) ? Number(raw) : null),
    messagePage: (threadId, limit) => {
      const all = store.messagesFor(threadId);
      const messages = limit === undefined ? all : all.slice(-limit);
      return { messages, hasMore: limit !== undefined && all.length > limit, activeLeafId: null };
    },
    checkedModelSelection: (raw) => {
      if (raw && typeof raw === "object" && "instanceId" in raw && "model" in raw) {
        return { ok: true, selection: raw as ModelSelection };
      }
      return { ok: false, status: 400, error: "invalid modelSelection" };
    },
    checkedTaskModelSwitch: () => ({ ok: true }),
    threadTitleGate: () => ({
      ok: true,
      instance: { generateText: vi.fn(async () => "Generated title") },
    } as unknown as ReturnType<TaskRouteDeps["threadTitleGate"]>),
    generateThreadTitle: spies.generateThreadTitle,
    settleDirectFollowup: spies.settleDirectFollowup,
    clearTurnDigestState: spies.clearTurnDigestState,
    revokeInternalCapabilitiesForThread: spies.revokeInternalCapabilitiesForThread,
    stagedSkillCleanupsForThread: spies.stagedSkillCleanupsForThread,
    rejectDeletedThreadSkillStages: spies.rejectDeletedThreadSkillStages,
    threadRead: spies.threadRead,
    newThreadStart: () => ({}),
    modelSwitched: spies.modelSwitched,
    ...overrides,
  };

  const handler = createTaskRoutes(deps);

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

  return { store, bot, broadcasts, threadStarters, directTurnGenerationByThread, titleRegenerations, spies, handler, invoke };
}

describe("createTaskRoutes dispatch and folder routes", () => {
  it("returns PASS for unmatched paths and methods", async () => {
    const { bot, invoke } = createFixture();
    expect((await invoke({ method: "GET", path: `/api/bots/${bot.id}/tasks` })).passed).toBe(true);
    expect((await invoke({ method: "PUT", path: `/api/bots/${bot.id}/tasks/${bot.threadId}` })).passed).toBe(true);
    expect((await invoke({ method: "GET", path: "/api/unrelated" })).passed).toBe(true);
  });

  it("validates and manages bot project folders (create, patch, reorder, delete)", async () => {
    const { bot, invoke } = createFixture();

    expect(await invoke({ method: "POST", path: "/api/bots/missing/projects", body: { name: "Work" } }))
      .toMatchObject({ status: 404, body: { error: "no such bot" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: ["bad"] }))
      .toMatchObject({ status: 400, body: { error: "body must be a JSON object" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: { name: "Work", extra: 1 } }))
      .toMatchObject({ status: 400, body: { error: "unsupported folder setting" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: { name: "   " } }))
      .toMatchObject({ status: 400, body: { error: "folder name must be between 1 and 80 characters" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: { name: "Work", emoji: "not-emoji" } }))
      .toMatchObject({ status: 400, body: { error: "folder emoji must be one emoji, or null to reset it" } });

    const p1 = await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: { name: "Launch", emoji: "🚀" } });
    expect(p1.status).toBe(201);
    const p2 = await invoke({ method: "POST", path: `/api/bots/${bot.id}/projects`, body: { name: "Backlog" } });
    expect(p2.status).toBe(201);

    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/projects/order`, body: { projectIds: [p1.body.project.id] } }))
      .toMatchObject({ status: 400, body: { error: "projectIds must include each of this bot's folders exactly once" } });
    const reordered = await invoke({
      method: "PATCH",
      path: `/api/bots/${bot.id}/projects/order`,
      body: { projectIds: [p2.body.project.id, p1.body.project.id] },
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.projects.map((p: { id: string }) => p.id)).toEqual([p2.body.project.id, p1.body.project.id]);

    const renamed = await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/projects/${p1.body.project.id}`, body: { name: "Shipped", emoji: null } });
    expect(renamed.status).toBe(200);
    expect(renamed.body.project.name).toBe("Shipped");

    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/projects/missing` }))
      .toMatchObject({ status: 404, body: { error: "no such folder" } });
    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/projects/${p2.body.project.id}` }))
      .toMatchObject({ status: 200 });
  });
});

describe("task creation, switching, patching, archiving, and title regeneration", () => {
  it("validates POST /api/bots/:id/tasks inputs and records session starter", async () => {
    let secretBotLocked = false;
    const { bot, threadStarters, invoke } = createFixture({
      phoneSecretSubmissions: { hasBot: () => secretBotLocked, hasThread: () => false },
    });
    const client = sessionAuth({ id: "sess-alice", email: "alice@example.test", scopes: ["client"] });

    expect(await invoke({ method: "POST", path: "/api/bots/missing/tasks", body: {} }))
      .toMatchObject({ status: 404, body: { error: "no such bot" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: ["bad"] }))
      .toMatchObject({ status: 400, body: { error: "body must be a JSON object" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { select: "yes" } }))
      .toMatchObject({ status: 400, body: { error: "select must be a boolean" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { cwd: "/tmp" }, auth: client }))
      .toMatchObject({ status: 403, body: { error: "Choosing a working folder requires the admin scope" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { approvalMode: "auto" } }))
      .toMatchObject({ status: 400, body: { error: "new task approvalMode must be ask or full" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { approvalMode: "full" } }))
      .toMatchObject({ status: 403, body: { error: "New Full tasks require the operator's dedicated shared-workspace policy" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { projectId: "nope" } }))
      .toMatchObject({ status: 400, body: { error: "projectId must belong to this bot" } });

    secretBotLocked = true;
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks`, body: { title: "Blocked" } }))
      .toMatchObject({ status: 409 });
    secretBotLocked = false;

    const created = await invoke({
      method: "POST",
      path: `/api/bots/${bot.id}/tasks`,
      body: { title: "Release audit", select: true },
      auth: client,
    });
    expect(created.status).toBe(201);
    expect(created.body.task.title).toBe("Release audit");
    expect(threadStarters.get(created.body.task.threadId)).toBe("alice@example.test");
  });

  it("switches tasks with pagination and validates PATCH rename/archive/pin/snooze/link/surface/approval", async () => {
    let busy = false;
    const { store, bot, spies, invoke } = createFixture({
      threadBusy: () => busy,
    });
    const task = store.createTask(bot.id, "Initial")!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "m1" });
    store.appendMessage(task.threadId, { role: "bot", kind: "text", text: "m2" });

    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${task.threadId}?messages=-1` }))
      .toMatchObject({ status: 400, body: { error: "messages must be a non-negative whole number" } });
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/missing` }))
      .toMatchObject({ status: 404, body: { error: "no such task" } });

    const switchedZero = await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${task.threadId}?messages=0` });
    expect(switchedZero.status).toBe(200);
    expect("messages" in switchedZero.body.bot).toBe(false);
    expect(spies.threadRead).toHaveBeenCalledWith(loopbackAdmin, task.threadId);

    const switchedTail = await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${task.threadId}?messages=1` });
    expect(switchedTail.status).toBe(200);
    expect(switchedTail.body.bot.messages.map((m: { text: string }) => m.text)).toEqual(["m2"]);
    expect(switchedTail.body.bot.hasMore).toBe(true);

    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/missing`, body: { title: "X" } }))
      .toMatchObject({ status: 404, body: { error: "no such task" } });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { unknown: 1 } }))
      .toMatchObject({ status: 400, body: { error: "unsupported thread setting" } });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { title: 42 } }))
      .toMatchObject({ status: 400, body: { error: "title must be a string" } });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { archivedAt: -1 } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { pinned: "true" } }))
      .toMatchObject({ status: 400, body: { error: "pinned must be a boolean" } });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { snoozedUntil: -5 } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { link: "javascript:alert(1)" } }))
      .toMatchObject({ status: 400 });
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { approvalMode: "custom" } }))
      .toMatchObject({ status: 403, body: { error: "Custom access requires trusted desktop confirmation" } });

    busy = true;
    expect(await invoke({ method: "PATCH", path: `/api/bots/${bot.id}/tasks/${task.threadId}`, body: { surface: "cloud" } }))
      .toMatchObject({ status: 409, body: { error: "Stop this thread before changing its computer destination." } });
    busy = false;

    const patched = await invoke({
      method: "PATCH",
      path: `/api/bots/${bot.id}/tasks/${task.threadId}`,
      body: {
        title: "Renamed task",
        archivedAt: 123456,
        pinned: true,
        snoozedUntil: 999999,
        link: "https://example.test/pr/1",
        surface: "cloud",
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.task).toMatchObject({
      title: "Renamed task",
      archivedAt: 123456,
      pinned: true,
      snoozedUntil: 999999,
      link: "https://example.test/pr/1",
      surface: "cloud",
    });

    const unarchived = await invoke({
      method: "PATCH",
      path: `/api/bots/${bot.id}/tasks/${task.threadId}`,
      body: { archivedAt: null, pinned: false, snoozedUntil: null, link: null, surface: null },
    });
    expect(unarchived.status).toBe(200);
    expect(unarchived.body.task.archivedAt).toBeUndefined();
    expect(unarchived.body.task.pinned).toBeUndefined();
  });

  it("regenerates a thread title and guards empty/busy/502 states", async () => {
    const { store, bot, titleRegenerations, spies, invoke } = createFixture();
    const emptyTask = store.createTask(bot.id, "Empty")!;
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${emptyTask.threadId}/title` }))
      .toMatchObject({ status: 409, body: { error: "this thread has no messages to take a title from yet" } });

    store.appendMessage(emptyTask.threadId, { role: "user", kind: "text", text: "Summarize the deployment status" });
    titleRegenerations.add(emptyTask.threadId);
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${emptyTask.threadId}/title` }))
      .toMatchObject({ status: 409, body: { error: "a new title is already being generated for this thread" } });
    titleRegenerations.delete(emptyTask.threadId);

    spies.generateThreadTitle.mockResolvedValueOnce(null);
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${emptyTask.threadId}/title` }))
      .toMatchObject({ status: 502 });

    spies.generateThreadTitle.mockResolvedValueOnce("Deployment status summary");
    const retitled = await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${emptyTask.threadId}/title` });
    expect(retitled.status).toBe(200);
    expect(retitled.body.task.title).toBe("Deployment status summary");
    expect(titleRegenerations.has(emptyTask.threadId)).toBe(false);
  });
});

describe("task deletion, bulk delete, and exported deleteTasks helper", () => {
  it("enforces delete refusals, bulk-delete partial results, and runs full cleanup via deleteTasks", async () => {
    const busyThreads = new Set<string>();
    const refusedThreads = new Set<string>();
    const secretThreads = new Set<string>();
    const { store, bot, directTurnGenerationByThread, spies, handler, invoke } = createFixture({
      threadBusy: (_botId, threadId) => busyThreads.has(threadId),
      cloudThreadRefusal: (_auth, threadId) => (refusedThreads.has(threadId) ? "not your thread" : null),
      phoneSecretSubmissions: { hasBot: () => false, hasThread: (threadId) => secretThreads.has(threadId) },
    });

    const t1 = store.createTask(bot.id, "Task 1")!;
    const t2 = store.createTask(bot.id, "Task 2")!;
    const t3 = store.createTask(bot.id, "Task 3")!;

    expect(await invoke({ method: "DELETE", path: "/api/bots/missing/tasks/t-1" }))
      .toMatchObject({ status: 404, body: { error: "no such task" } });
    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/tasks/missing` }))
      .toMatchObject({ status: 404, body: { error: "no such task" } });

    refusedThreads.add(t1.threadId);
    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/tasks/${t1.threadId}` }))
      .toMatchObject({ status: 403, body: { error: "not your thread" } });
    refusedThreads.delete(t1.threadId);

    secretThreads.add(t1.threadId);
    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/tasks/${t1.threadId}` }))
      .toMatchObject({ status: 409, body: { error: "this task is securely saving a credential — try again when it finishes" } });
    secretThreads.delete(t1.threadId);

    busyThreads.add(t1.threadId);
    expect(await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/tasks/${t1.threadId}` }))
      .toMatchObject({ status: 409, body: { error: "this task is running — stop it first" } });

    // Bulk delete refuses busy + missing threads while deleting allowed ones.
    expect(await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/delete`, body: { threadIds: [] } }))
      .toMatchObject({ status: 400 });
    const bulk = await invoke({
      method: "POST",
      path: `/api/bots/${bot.id}/tasks/delete`,
      body: { threadIds: [t1.threadId, t2.threadId, "missing-thread"] },
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.deleted).toEqual([t2.threadId]);
    expect(bulk.body.refused).toEqual([
      { threadId: t1.threadId, reason: "busy" },
      { threadId: "missing-thread", reason: "not-found" },
    ]);
    busyThreads.delete(t1.threadId);

    // Direct deleteTasks helper runs all side-effect cleanups for deleted threads.
    directTurnGenerationByThread.set(t3.threadId, "gen-3");
    spies.stagedSkillCleanupsForThread.mockReturnValueOnce([{ botId: bot.id, stagedId: "stage-3" }]);
    const helperRes = handler.deleteTasks(bot.id, [t3.threadId]);
    expect(helperRes?.deleted).toEqual([t3.threadId]);
    expect(spies.cancelDirect).toHaveBeenCalledWith(t3.threadId, "The source conversation was deleted");
    expect(spies.clearTurnDigestState).toHaveBeenCalledWith(t3.threadId);
    expect(spies.dropSkillThread).toHaveBeenCalledWith(t3.threadId);
    expect(spies.revokeInternalCapabilitiesForThread).toHaveBeenCalledWith(t3.threadId);
    expect(spies.forgetHandoff).toHaveBeenCalledWith(t3.threadId);
    expect(spies.settleDirectFollowup).toHaveBeenCalledWith("gen-3");
    expect(spies.rejectDeletedThreadSkillStages).toHaveBeenCalledWith([{ botId: bot.id, stagedId: "stage-3" }]);

    const deletedSingle = await invoke({ method: "DELETE", path: `/api/bots/${bot.id}/tasks/${t1.threadId}` });
    expect(deletedSingle.status).toBe(200);
    expect(store.taskByThread(bot.id, t1.threadId)).toBeUndefined();
  });

  it("compacts POST /api/bots/:id/tasks/:threadId?compact=1 under 1,500+ historical routine tasks", async () => {
    const bulkRoutines = Array.from({ length: 1_510 }, (_, i) => ({
      threadId: `routine-bulk-${i}`,
      title: `Routine ${i}`,
      createdAt: 1_000 + i,
      updatedAt: 1_000 + i,
      routineRunId: `run-${i}`,
      modelSelection: sonnet,
    } as unknown as WireTask));
    const storeRef: { current?: Store } = {};
    const { store, bot, invoke } = createFixture({
      wireBot: (record: BotRecord) => ({
        id: record.id,
        name: record.name,
        threadId: record.threadId,
        modelSelection: record.modelSelection,
        tasks: [
          ...(storeRef.current?.tasks(record.id) ?? []).map((task) => ({
            threadId: task.threadId,
            title: task.title,
            pinned: task.pinned,
            unread: task.unread,
            busy: task.busy,
            activity: task.activity,
            routineRunId: task.routineRunId,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            modelSelection: task.modelSelection ?? record.modelSelection,
          } as unknown as WireTask)),
          ...bulkRoutines,
        ],
      } as unknown as WireBot),
    });
    storeRef.current = store;
    const target = store.createTask(bot.id, "Target task", false)!;
    const pinned = store.createTask(bot.id, "Pinned task", false)!;
    store.patchTask(bot.id, pinned.threadId, { pinned: true });

    const full = await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${target.threadId}?messages=0` });
    expect(full.status).toBe(200);
    expect(full.body.bot.tasks.length).toBeGreaterThan(1_500);

    const compact = await invoke({ method: "POST", path: `/api/bots/${bot.id}/tasks/${target.threadId}?messages=0&compact=1` });
    expect(compact.status).toBe(200);
    expect(compact.body.bot.tasks.length).toBeLessThanOrEqual(24);
    const ids = new Set((compact.body.bot.tasks as Array<{ threadId: string }>).map((t) => t.threadId));
    expect(ids.has(target.threadId)).toBe(true);
    expect(ids.has(pinned.threadId)).toBe(true);
  });
});
