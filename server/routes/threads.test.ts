import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WireBot, WireGroup } from "../../shared/wire.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { BotRecord, GroupRecord, Message } from "../store.ts";

// config.ts resolves DATA_DIR at import time; isolate into a fresh temp directory before loading route/store modules.
const testDataDir = mkdtempSync(join(tmpdir(), "omb-routes-threads-"));
process.env.OMB_DATA_DIR = testDataDir;

const { ATTACHMENTS_DIR, saveAudio } = await import("../attachments.ts");
const { SEES_EVERYTHING, VisibleSet } = await import("../bot-visibility.ts");
const { messagePages, pageSize } = await import("../host/message-pages.ts");
const mdb = await import("../message-db.ts");
const { Store } = await import("../store.ts");
const { dispatchRoutes } = await import("./table.ts");
const { createThreadRoutes } = await import("./threads.ts");

type ThreadRouteDeps = Parameters<typeof createThreadRoutes>[0];

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const servers: Server[] = [];

beforeEach(() => {
  mdb.closeMessageDb();
  rmSync(testDataDir, { recursive: true, force: true });
  mkdirSync(testDataDir, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

afterAll(() => {
  mdb.closeMessageDb();
  rmSync(testDataDir, { recursive: true, force: true });
});

interface ServeOptions {
  store: InstanceType<typeof Store>;
  visible?: InstanceType<typeof VisibleSet>;
  hostedWorkspace?: boolean;
  workspaceAccess?: ThreadRouteDeps["workspaceAccess"];
  ownsUpload?: (auth: RequestAuth, name: string) => boolean;
  attachmentInUse?: (name: string) => boolean;
  keptAttachments?: ThreadRouteDeps["keptAttachments"];
  botComputerControlSnapshot?: ThreadRouteDeps["botComputerControlSnapshot"];
  wireBot?: ThreadRouteDeps["wireBot"];
  auth?: RequestAuth;
}

async function serve(options: ServeOptions) {
  const { store } = options;
  const notedUploads: string[] = [];
  const visible = options.visible ?? new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);
  const owned = new Set<string>();
  const pages = messagePages(store, mdb.readMessage);
  const sessions = {
    resolve: () => null,
    resolveTicket: () => null,
    isRevoked: () => false,
  } as unknown as SessionRegistry;

  const deps: ThreadRouteDeps = {
    store,
    coordinator: {
      job: () => ({ scopes: [], rows: [] }),
      node: () => undefined,
      stopHandoff: () => undefined,
    },
    groupThreadIsWorking: () => false,
    userName: () => "Alex",
    sessions,
    groupUsageReader: { refresh: () => {} },
    hostedWorkspace: options.hostedWorkspace ?? false,
    sessionCookie: "omb_session",
    loopback: { trust: "owner", localBrowsers: true },
    lendingEnabled: () => false,
    workspaceAccess: options.workspaceAccess ?? (() => null),
    desktopMutationToken: () => undefined,
    companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined,
    defaultPage: 50,
    pageSize,
    messagePage: pages.messagePage,
    messagePageBefore: pages.messagePageBefore,
    messageWindow: pages.messageWindow,
    publicBotQueuedMessages: () => ({}),
    publicGroupState: (group: GroupRecord) => ({
      ...group,
      working: false,
      tasks: group.tasks ?? [],
    } as WireGroup),
    wireBot: options.wireBot ?? ((bot: BotRecord) => ({
      ...bot,
      tasks: store.tasks(bot.id).map((task) => ({
        threadId: task.threadId,
        title: task.title,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        pinned: task.pinned,
        unread: task.unread,
        busy: task.busy,
        activity: task.activity,
        routineRunId: task.routineRunId,
        modelSelection: task.modelSelection ?? bot.modelSelection,
        followsBotModel: task.modelSelection === undefined,
      })),
    } as unknown as WireBot)),
    botComputerControlSnapshot: options.botComputerControlSnapshot ?? (() => ({ held: false, helpReason: null, heldSinceMs: null })),
    messageFileRootsForThread: () => [],
    viewerFor: () => SEES_EVERYTHING,
    visibleTo: () => visible,
    uploads: {
      note: (_auth, name) => {
        notedUploads.push(name);
        owned.add(name);
      },
      owns: options.ownsUpload ?? ((_auth, name) => owned.has(name)),
    },
    attachmentInUse: options.attachmentInUse ?? (() => false),
    ...(options.keptAttachments ? { keptAttachments: options.keptAttachments } : {}),
  };

  const routes = [createThreadRoutes(deps)];
  const defaultAuth: RequestAuth = options.auth ?? { kind: "loopback", scopes: ["admin", "client"] };
  const errors: Array<{ status: number; message: string }> = [];
  const handled: number[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const matched = await dispatchRoutes(routes, {
        req,
        res,
        url,
        path: url.pathname,
        method: req.method ?? "GET",
        auth: defaultAuth,
        json,
        readBody,
      });
      if (!matched && !res.writableEnded) json(res, 404, { pass: true });
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ status, message });
      if (!res.headersSent && !res.destroyed) json(res, status, { error: message });
    } finally {
      handled.push(Date.now());
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return { base, port, notedUploads, errors, handled };
}

describe("createThreadRoutes", () => {
  it("returns PASS for unrelated routes and enforces compact task pruning + computerControl hiding on GET /api/bots", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    // Create 30 tasks: a pinned one, a routine run, and 28 ordinary tasks so compact=1 caps at 24.
    const pinned = store.createTask(bot.id, "Pinned task", false)!;
    store.patchTask(bot.id, pinned.threadId, { pinned: true });
    const routine = store.createTask(bot.id, "Routine task", false)!;
    store.patchTask(bot.id, routine.threadId, { routineRunId: "run-1" });
    for (let i = 0; i < 28; i += 1) {
      store.createTask(bot.id, `Task ${i}`, false);
    }

    const visible = new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);
    vi.spyOn(visible, "hides").mockImplementation((threadId) => threadId === "secret-thread");

    const { base } = await serve({
      store,
      visible,
      botComputerControlSnapshot: () => ({
        held: true,
        helpReason: "Needs sign-in on bank.example",
        heldSinceMs: 1_000,
        help: {
          threadId: "secret-thread",
          site: "bank.example",
          reason: "sign-in",
        } as unknown as NonNullable<ReturnType<ThreadRouteDeps["botComputerControlSnapshot"]>["help"]>,
      }),
    });

    const passRes = await fetch(`${base}/api/unrelated`);
    expect(passRes.status).toBe(404);
    expect(await passRes.json()).toEqual({ pass: true });

    const badLimit = await fetch(`${base}/api/bots?messages=-1`);
    expect(badLimit.status).toBe(400);
    const badTail = await fetch(`${base}/api/bots?tail=abc`);
    expect(badTail.status).toBe(400);

    const compactRes = await fetch(`${base}/api/bots?compact=1&messages=5`);
    expect(compactRes.status).toBe(200);
    const body = await compactRes.json() as {
      bots: Array<{ id: string; tasks: Array<{ threadId: string; routineRunId?: string }> }>;
      computerControl: Record<string, { held: boolean; helpReason: string | null; help?: unknown }>;
    };
    const listed = body.bots.find((candidate) => candidate.id === bot.id)!;
    expect(listed.tasks.length).toBeLessThanOrEqual(24);
    expect(listed.tasks.some((task) => task.threadId === pinned.threadId)).toBe(true);
    expect(listed.tasks.some((task) => task.threadId === routine.threadId)).toBe(false);
    // Help details from a hidden thread are stripped while held remains visible.
    expect(body.computerControl[bot.id]).toEqual({ held: true, helpReason: null });
  });

  it("compacts GET /api/bots/:id?compact=1 with 1,500+ historical routine tasks while keeping active, unread, pinned, current, and main tasks", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Secretary" }, { seedMessages: false });
    const mainThreadId = bot.threadId;
    const pinned = store.createTask(bot.id, "Pinned thread", false)!;
    store.patchTask(bot.id, pinned.threadId, { pinned: true });
    const unread = store.createTask(bot.id, "Unread thread", false)!;
    store.patchTask(bot.id, unread.threadId, { unread: true });
    const active = store.createTask(bot.id, "Active routine", false)!;
    store.patchTask(bot.id, active.threadId, { routineRunId: "run-active" });
    store.setTaskActivity(bot.id, active.threadId, "working");
    const extraRoutines = Array.from({ length: 1_520 }, (_, i) => ({
      threadId: `routine-bulk-${i}`,
      title: `Routine ${i}`,
      createdAt: 1_000 + i,
      updatedAt: 1_000 + i,
      routineRunId: `run-${i}`,
      modelSelection: bot.modelSelection,
      followsBotModel: true,
    }));

    const baseServe = await serve({
      store,
      wireBot: (record: BotRecord) => ({
        ...record,
        tasks: [
          ...store.tasks(record.id).map((task) => ({
            threadId: task.threadId,
            title: task.title,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            pinned: task.pinned,
            unread: task.unread,
            busy: task.busy,
            activity: task.activity,
            routineRunId: task.routineRunId,
            modelSelection: task.modelSelection ?? record.modelSelection,
            followsBotModel: task.modelSelection === undefined,
          })),
          ...extraRoutines,
        ],
      } as unknown as WireBot),
    });
    const { base } = baseServe;
    const fullRes = await fetch(`${base}/api/bots/${bot.id}?messages=0`);
    expect(fullRes.status).toBe(200);
    const fullBody = await fullRes.json() as { bot: { tasks: Array<{ threadId: string }> } };
    expect(fullBody.bot.tasks.length).toBeGreaterThan(1_500);

    const compactRes = await fetch(`${base}/api/bots/${bot.id}?messages=0&compact=1`);
    expect(compactRes.status).toBe(200);
    const compactBody = await compactRes.json() as { bot: { tasks: Array<{ threadId: string }> } };
    expect(compactBody.bot.tasks.length).toBeLessThanOrEqual(24);
    const kept = new Set(compactBody.bot.tasks.map((task) => task.threadId));
    expect(kept.has(mainThreadId)).toBe(true);
    expect(kept.has(pinned.threadId)).toBe(true);
    expect(kept.has(unread.threadId)).toBe(true);
    expect(kept.has(active.threadId)).toBe(true);

    const compactListRes = await fetch(`${base}/api/bots?messages=0&compact=1`);
    expect(compactListRes.status).toBe(200);
    const compactList = await compactListRes.json() as { bots: Array<{ id: string; tasks: Array<{ threadId: string }> }> };
    const listed = compactList.bots.find((candidate) => candidate.id === bot.id)!;
    expect(listed.tasks.length).toBeLessThanOrEqual(24);
  });

  it("paginates goal runs via GET /api/threads/:threadId/goals and validates limit/before/visibility", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Planner" }, { seedMessages: false });
    const g1 = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "goal.run",
      text: "Goal 1",
      goalRun: { runId: "r1", goal: "Goal 1", status: "done", startedAt: 1000, updatedAt: 1000, steps: [] } as unknown as Message["goalRun"],
    });
    const g2 = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "goal.run",
      text: "Goal 2",
      goalRun: { runId: "r2", goal: "Goal 2", status: "done", startedAt: 2000, updatedAt: 2000, steps: [] } as unknown as Message["goalRun"],
    });

    const { base } = await serve({ store });

    expect((await fetch(`${base}/api/threads/no-such-thread/goals`)).status).toBe(404);
    expect((await fetch(`${base}/api/threads/${bot.threadId}/goals?limit=0`)).status).toBe(400);
    expect((await fetch(`${base}/api/threads/${bot.threadId}/goals?before=missing`)).status).toBe(404);

    const page1 = await fetch(`${base}/api/threads/${bot.threadId}/goals?limit=1`);
    expect(page1.status).toBe(200);
    expect(page1.headers.get("cache-control")).toBe("private, no-store");
    const body1 = await page1.json() as { messages: Message[]; nextBefore: string | null };
    expect(body1.messages.map((m) => m.id)).toEqual([g2.id]);
    expect(body1.nextBefore).toBe(g2.id);

    const page2 = await fetch(`${base}/api/threads/${bot.threadId}/goals?limit=1&before=${g2.id}`);
    expect(page2.status).toBe(200);
    const body2 = await page2.json() as { messages: Message[]; nextBefore: string | null };
    expect(body2.messages.map((m) => m.id)).toEqual([g1.id]);
    expect(body2.nextBefore).toBeNull();
  });

  it("serves inline-safe message images and forces attachment disposition for non-inline MIME types", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Artist" }, { seedMessages: false });
    const pngMsg = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "screen",
      png: PNG_1X1.toString("base64"),
      mime: "image/png",
    });
    const svgMsg = store.appendMessage(bot.threadId, {
      role: "bot",
      kind: "screen",
      png: Buffer.from("<svg/>").toString("base64"),
      mime: "image/svg+xml",
    });
    const textMsg = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "no image" });

    const { base } = await serve({ store });

    const okImg = await fetch(`${base}/api/threads/${bot.threadId}/messages/${pngMsg.id}/image`);
    expect(okImg.status).toBe(200);
    expect(okImg.headers.get("content-type")).toBe("image/png");
    expect(okImg.headers.get("content-disposition")).toBeNull();
    expect(okImg.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okImg.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await okImg.arrayBuffer())).toEqual(PNG_1X1);

    const svgImg = await fetch(`${base}/api/threads/${bot.threadId}/messages/${svgMsg.id}/image`);
    expect(svgImg.status).toBe(200);
    expect(svgImg.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgImg.headers.get("content-disposition")).toBe("attachment");

    expect((await fetch(`${base}/api/threads/${bot.threadId}/messages/${textMsg.id}/image`)).status).toBe(404);
    expect((await fetch(`${base}/api/threads/unknown/messages/${pngMsg.id}/image`)).status).toBe(404);
  });

  it("uploads images via POST /api/attachments, streams/deletes attachments, enforces ownership & audio byte ranges, and handles POST /api/files", async () => {
    const store = new Store(() => sonnet);
    let inUse = false;
    const { base, notedUploads } = await serve({
      store,
      attachmentInUse: () => inUse,
      keptAttachments: () => new Set<string>(),
    });

    // Rejects non-image content-type on /api/attachments.
    const badMime = await fetch(`${base}/api/attachments`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not an image",
    });
    expect(badMime.status).toBe(400);

    // Valid image upload with deterministic uploadId.
    const uploadId = "11111111-1111-4111-8111-111111111111";
    const uploaded = await fetch(`${base}/api/attachments?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "content-type": "image/png" },
      body: PNG_1X1,
    });
    expect(uploaded.status).toBe(201);
    const saved = await uploaded.json() as { path: string; mime: string };
    const imgName = basename(saved.path);
    expect(notedUploads).toContain(imgName);

    // GET streams back the stored image with private, no-store headers.
    const fetchedImg = await fetch(`${base}/api/attachments/${imgName}`);
    expect(fetchedImg.status).toBe(200);
    expect(fetchedImg.headers.get("content-type")).toBe("image/png");
    expect(fetchedImg.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await fetchedImg.arrayBuffer())).toEqual(PNG_1X1);

    // DELETE returns 409 while attachment is in use, 404 for unowned/invalid name, and 200 when freed.
    inUse = true;
    expect((await fetch(`${base}/api/attachments/${imgName}`, { method: "DELETE" })).status).toBe(409);
    expect((await fetch(`${base}/api/attachments/not-owned.png`, { method: "DELETE" })).status).toBe(404);
    inUse = false;
    const deleted = await fetch(`${base}/api/attachments/${imgName}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    expect((await fetch(`${base}/api/attachments/${imgName}`)).status).toBe(404);

    // Audio attachments support 206 Range and 416 unsatisfiable Range responses.
    const audioBytes = Buffer.from("0123456789abcdef");
    const savedAudio = saveAudio(audioBytes, "audio/mpeg");
    const audioName = basename(savedAudio.path);
    const partial = await fetch(`${base}/api/attachments/${audioName}`, {
      headers: { range: "bytes=2-5" },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 2-5/${audioBytes.byteLength}`);
    expect(await partial.text()).toBe("2345");

    const unsatisfiable = await fetch(`${base}/api/attachments/${audioName}`, {
      headers: { range: "bytes=999-1000" },
    });
    expect(unsatisfiable.status).toBe(416);

    // POST /api/files validates required name and stores uploaded file.
    const missingName = await fetch(`${base}/api/files`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(missingName.status).toBe(400);

    const fileRes = await fetch(`${base}/api/files?name=notes.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello file",
    });
    expect(fileRes.status).toBe(201);
    const savedFile = await fileRes.json() as { path: string; name: string };
    expect(savedFile.name).toBe("notes.txt");
    expect(existsSync(savedFile.path)).toBe(true);

    // GET /api/attachment-storage reports usage and POST clears aged unkept files.
    const extraFile = join(ATTACHMENTS_DIR, "scratch.bin");
    writeFileSync(extraFile, "temp");
    const past = new Date(Date.now() - 60 * 60_000);
    utimesSync(extraFile, past, past);
    const usage = await fetch(`${base}/api/attachment-storage`);
    expect(usage.status).toBe(200);
    const cleared = await fetch(`${base}/api/attachment-storage`, { method: "POST" });
    expect(cleared.status).toBe(200);
    expect(existsSync(extraFile)).toBe(false);
  });

  it("searches messages across bots and groups via GET /api/search with thread scoping and active-path metadata", async () => {
    const store = new Store(() => sonnet);
    const scout = store.createBot({ name: "Scout" }, { seedMessages: false });
    const other = store.createBot({ name: "Other" }, { seedMessages: false });
    const m1 = store.appendMessage(scout.threadId, { role: "user", kind: "text", text: "Deploy the quantum widget now" });
    store.appendMessage(other.threadId, { role: "user", kind: "text", text: "Quantum widget in another chat" });
    // Branch m1 so a second branch exists and verify onActivePath reflects the active leaf.
    const branched = store.branchMessage(scout.threadId, m1.id, "Edited quantum widget message");
    expect(branched).not.toBeNull();

    const { base } = await serve({ store });

    expect((await fetch(`${base}/api/search?q=quantum&threadId=missing-thread`)).status).toBe(404);

    const scoped = await fetch(`${base}/api/search?q=quantum&threadId=${scout.threadId}`);
    expect(scoped.status).toBe(200);
    const scopedBody = await scoped.json() as {
      hits: Array<{ threadId: string; messageId: string; botId?: string; name: string; onActivePath: boolean }>;
    };
    expect(scopedBody.hits.length).toBeGreaterThanOrEqual(1);
    expect(scopedBody.hits.every((hit) => hit.threadId === scout.threadId && hit.botId === scout.id && hit.name === "Scout")).toBe(true);
    expect(scopedBody.hits.some((hit) => hit.messageId === branched!.id && hit.onActivePath === true)).toBe(true);
    expect(scopedBody.hits.some((hit) => hit.messageId === m1.id && hit.onActivePath === false)).toBe(true);
  });

  it("drains the request body on invalid MIME so keep-alive connections do not stall", async () => {
    const { port } = await serve({ store: new Store(() => sonnet) });
    const responses = await new Promise<string>((resolve, reject) => {
      const body = "a".repeat(32 * 1024);
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.write(
          `POST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`
          + `POST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest`,
        );
      });
      let received = "";
      socket.setTimeout(2_000, () => {
        socket.destroy();
        reject(new Error("keep-alive connection stalled after invalid MIME response"));
      });
      socket.on("data", (chunk) => { received += chunk.toString("utf8"); });
      socket.on("end", () => resolve(received));
      socket.on("error", reject);
    });
    expect(responses.match(/HTTP\/1\.1 400 /g)).toHaveLength(2);
    expect(responses).toContain("content-type must be an image type");
  });

  it("rejects and settles POST /api/attachments promptly when the client disconnects mid-upload", async () => {
    const { port, errors, handled } = await serve({ store: new Store(() => sonnet) });
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.write(
          "POST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: image/png\r\nContent-Length: 10240\r\n\r\n"
          + "x".repeat(64),
          () => {
            setTimeout(() => {
              socket.destroy();
              resolve();
            }, 30);
          },
        );
      });
      socket.on("error", reject);
    });

    await expect.poll(() => handled.length, { timeout: 1_500 }).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toMatch(/aborted/i);
  });

  it("supports HTTP 206 Range, Accept-Ranges, and 416 responses for video attachments on GET /api/attachments/:name", async () => {
    const store = new Store(() => sonnet);
    const { base } = await serve({ store });
    const name = "clip-range-test.mp4";
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const filePath = join(ATTACHMENTS_DIR, name);
    const payload = Buffer.from("0123456789abcdef");
    writeFileSync(filePath, payload);

    try {
      const fullRes = await fetch(`${base}/api/attachments/${name}`);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe("video/mp4");
      expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
      expect(Buffer.from(await fullRes.arrayBuffer())).toEqual(payload);

      const partialRes = await fetch(`${base}/api/attachments/${name}`, {
        headers: { range: "bytes=4-9" },
      });
      expect(partialRes.status).toBe(206);
      expect(partialRes.headers.get("content-type")).toBe("video/mp4");
      expect(partialRes.headers.get("accept-ranges")).toBe("bytes");
      expect(partialRes.headers.get("content-range")).toBe("bytes 4-9/16");
      expect(partialRes.headers.get("content-length")).toBe("6");
      expect(await partialRes.text()).toBe("456789");

      const oobRes = await fetch(`${base}/api/attachments/${name}`, {
        headers: { range: "bytes=64-128" },
      });
      expect(oobRes.status).toBe(416);
      expect(oobRes.headers.get("content-range")).toBe("bytes */16");
    } finally {
      rmSync(filePath, { force: true });
    }
  });
});
