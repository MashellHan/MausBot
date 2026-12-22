import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WireBot, WireGroup } from "../shared/wire.ts";
import { json, readBody } from "./harness/http.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRegistry } from "./sessions.ts";
import type { BotRecord, GroupRecord } from "./store.ts";

const testDataDir = mkdtempSync(join(tmpdir(), "omb-t107-server-"));
process.env.OMB_DATA_DIR = testDataDir;

const { ATTACHMENTS_DIR, IMAGE_MAX_BYTES } = await import("./attachments.ts");
const { SEES_EVERYTHING, VisibleSet } = await import("./bot-visibility.ts");
const mdb = await import("./message-db.ts");
const procs = await import("./procs.ts");
const { RoutineManager } = await import("./routines.ts");
const { dispatchRoutes } = await import("./routes/table.ts");
const { createThreadRoutes } = await import("./routes/threads.ts");
const { Store } = await import("./store.ts");
const { removeTempDir } = await import("./testing/cleanup.ts");
const { useCodexTurns } = await import("./testing/codex-driver-turns.ts");
const { createThemeRoutes } = await import("./themes/routes.ts");
const { createThemeStore } = await import("./themes/store.ts");

const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const servers: Server[] = [];
const tempDirs: string[] = [];
const managers: Array<InstanceType<typeof RoutineManager>> = [];

function threadDeps(store: InstanceType<typeof Store>): Parameters<typeof createThreadRoutes>[0] {
  const visible = new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);
  const sessions = { resolve: () => null, resolveTicket: () => null, isRevoked: () => false } as unknown as SessionRegistry;
  return {
    store, sessions, groupThreadIsWorking: () => false, userName: () => "Alex",
    coordinator: { job: () => ({ scopes: [], rows: [] }), node: () => undefined, stopHandoff: () => undefined },
    groupUsageReader: { refresh: () => {} }, hostedWorkspace: false, sessionCookie: "omb_session",
    loopback: { trust: "owner", localBrowsers: true }, lendingEnabled: () => false,
    workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined, defaultPage: 50, pageSize: () => 50,
    messagePage: () => ({ messages: [], hasMore: false, activeLeafId: null }),
    messageWindow: () => null,
    publicBotQueuedMessages: () => ({}),
    publicGroupState: (group: GroupRecord) => ({ ...group, working: false, tasks: group.tasks ?? [] } as WireGroup),
    wireBot: (bot: BotRecord) => ({ ...bot, tasks: [] } as unknown as WireBot),
    botComputerControlSnapshot: () => ({ held: false, helpReason: null, heldSinceMs: null }),
    messageFileRootsForThread: () => [], viewerFor: () => SEES_EVERYTHING, visibleTo: () => visible,
    uploads: { note: () => {}, owns: () => false }, attachmentInUse: () => false,
  };
}

beforeEach(() => { mdb.closeMessageDb(); rmSync(testDataDir, { recursive: true, force: true }); mkdirSync(testDataDir, { recursive: true }); });
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.close();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
  await Promise.all(tempDirs.splice(0).map(removeTempDir));
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => { mdb.closeMessageDb(); rmSync(testDataDir, { recursive: true, force: true }); });

describe("T107 HTTP attachment streaming and theme asset ETag boundaries", () => {
  it("drains chunked oversized POST /api/attachments without Content-Length and rejects pre-aborted requests with 499", async () => {
    const route = createThreadRoutes(threadDeps(new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }))));
    const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      try {
        await dispatchRoutes([route], { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
        if (!res.headersSent && !res.destroyed) json(res, status, { error: error instanceof Error ? error.message : String(error) });
      }
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as AddressInfo;

    const responses = await new Promise<string>((resolve, reject) => {
      const chunk1 = Buffer.alloc(IMAGE_MAX_BYTES + 64, 0x61);
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.write(`POST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: image/png\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n${chunk1.byteLength.toString(16)}\r\n`);
        socket.write(chunk1);
        socket.write(`\r\n4\r\ntail\r\n0\r\n\r\nPOST /api/attachments HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest`);
      });
      let received = "";
      socket.setTimeout(3_000, () => { socket.destroy(); reject(new Error("keep-alive socket stalled after chunked 413")); });
      socket.on("data", (part) => { received += part.toString("utf8"); });
      socket.on("end", () => resolve(received));
      socket.on("error", reject);
    });
    expect(responses).toContain("HTTP/1.1 413 ");
    expect(responses).toContain("HTTP/1.1 400 ");

    const preAborted = Object.assign(new PassThrough(), { aborted: true, complete: false, headers: { "content-type": "image/png" } }) as unknown as IncomingMessage;
    await expect(route({
      req: preAborted, res: {} as ServerResponse, url: new URL("http://127.0.0.1/api/attachments"),
      path: "/api/attachments", method: "POST", auth, json, readBody,
    })).rejects.toMatchObject({ status: 499, message: "request aborted" });
    expect(existsSync(ATTACHMENTS_DIR) ? readdirSync(ATTACHMENTS_DIR) : []).toEqual([]);
  });

  it("answers HEAD 200 with Content-Length + ETag and empty body, and GET/HEAD 304 for multi-value weak If-None-Match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-t107-theme-"));
    tempDirs.push(dir);
    const store = createThemeStore({ dataDir: dir });
    store.save("p_ann", "neon", { name: "Neon" });
    store.addAsset("p_ann", "neon", "stars.png", PNG_HEADER);
    const routes = createThemeRoutes({ store, changed: () => {}, person: () => "p_ann" });
    const auth: RequestAuth = { kind: "loopback", scopes: ["client"] };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      await routes({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const headOk = await fetch(`${base}/api/theme-assets/neon/stars.png`, { method: "HEAD", headers: { "if-none-match": '"stale"' } });
    expect(headOk.status).toBe(200);
    const etag = headOk.headers.get("etag")!;
    expect(etag).toMatch(/^"[^"]+"$/);
    expect(headOk.headers.get("content-length")).toBe(String(PNG_HEADER.byteLength));
    expect(Buffer.from(await headOk.arrayBuffer()).byteLength).toBe(0);

    for (const method of ["GET", "HEAD"] as const) {
      const notMod = await fetch(`${base}/api/theme-assets/neon/stars.png`, { method, headers: { "if-none-match": `"other", W/${etag}` } });
      expect(notMod.status).toBe(304);
      expect(notMod.headers.get("etag")).toBe(etag);
      expect(Buffer.from(await notMod.arrayBuffer()).byteLength).toBe(0);
    }
  });
});

describe("T107 Codex pre-attach relaunch recovery and RoutineManager immediate gate sweep", () => {
  const fx = useCodexTurns();

  it("emits spawn_error with invalidatedSessionId once when connection-input-refused relaunch throws synchronously in spawnCli", async () => {
    vi.stubEnv("FAKE_CODEX_CONNECTION_REFUSAL", "resumed-only");
    await fx.create({ mode: "connection-input-refused" });
    const realSpawn = procs.spawnCli;
    let appServerSpawns = 0;
    const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      if (args[1].includes("app-server") && ++appServerSpawns === 2) throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
      return realSpawn(...args);
    });
    try {
      const first = await fx.instance.adapter.sendTurn({
        threadId: "t-relaunch-spawn-err", text: "continue", resumeCursor: "stale-cursor", recoveryText: "Prior chat\nUser: continue",
      });
      const failed = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
      expect(failed).toMatchObject({ ok: false, stopReason: "spawn_error", invalidatedSessionId: "stale-cursor" });
      expect(fx.recorder.events.filter((event) => event.type === "turn.started" && event.turnId === first.turnId)).toHaveLength(1);
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" && event.turnId === first.turnId)).toBe(true);
      expect(fx.recorder.events.filter((event) => event.type === "turn.completed" && event.turnId === first.turnId)).toHaveLength(1);

      const second = await fx.instance.adapter.sendTurn({ threadId: "t-relaunch-spawn-err", text: "fresh retry" });
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === second.turnId)).resolves.toMatchObject({ ok: true });
    } finally { spawnSpy.mockRestore(); }
  });

  it("aborts affected prepareRun signals immediately without waiting for tick across cancelRun, removeForBot, disableForGroup, and holdFor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-t107-routines-"));
    tempDirs.push(dir);
    let at = new Date(2026, 10, 14, 8, 0, 0).getTime();
    let tasks = 0;
    const signals = new Map<string, AbortSignal>();
    const manager = new RoutineManager({
      file: join(dir, "routines.json"), now: () => at, botState: () => "ready", goalState: () => "ready",
      createTask: (botId) => ({ threadId: `${botId}-thread-${++tasks}` }),
      createGoalTask: (groupId) => ({ threadId: `${groupId}-thread-${++tasks}` }),
      startTurn: async () => {}, startGoal: async () => {},
      prepareRun: (run, signal) => { signals.set(run.id, signal); return new Promise<string | null>(() => {}); },
      preparing: "Preparing computer",
    });
    managers.push(manager);

    const schedule = { type: "interval" as const, everyMinutes: 60, anchorAt: at };
    const rCancel = manager.create({ name: "cancel-target", prompt: "go", botId: "bot-cancel", schedule });
    const rRemove = manager.create({ name: "remove-target", prompt: "go", botId: "bot-remove", schedule });
    const rGroup = manager.create({ name: "group-target", prompt: "go", target: "room-goal", groupId: "room-gone", botId: "bot-coord", schedule });
    const rKeep = manager.create({ name: "sibling-keep", prompt: "go", botId: "bot-keep", schedule });

    at = Math.max(...manager.listRoutines().map((entry) => entry.nextRunAt ?? at));
    await manager.tick();
    const byRoutine = new Map(manager.listRuns().map((run) => [run.routineId, run]));
    const [runCancel, runRemove, runGroup, runKeep] = [byRoutine.get(rCancel.id)!, byRoutine.get(rRemove.id)!, byRoutine.get(rGroup.id)!, byRoutine.get(rKeep.id)!];
    expect([runCancel, runRemove, runGroup, runKeep].every((run) => signals.get(run.id)?.aborted === false)).toBe(true);

    await manager.cancelRun(runCancel.id);
    expect(signals.get(runCancel.id)!.aborted).toBe(true);
    expect(signals.get(runKeep.id)!.aborted).toBe(false);

    manager.removeForBot("bot-remove");
    expect(signals.get(runRemove.id)!.aborted).toBe(true);
    expect(signals.get(runKeep.id)!.aborted).toBe(false);

    manager.disableForGroup("room-gone");
    expect(signals.get(runGroup.id)!.aborted).toBe(true);
    expect(signals.get(runKeep.id)!.aborted).toBe(false);

    manager.holdFor(["no_engine"]);
    expect(signals.get(runKeep.id)!.aborted).toBe(true);
  });
});
