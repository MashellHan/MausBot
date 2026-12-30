import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const highWaterMark = 16 * 1024;
const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;

const captured = vi.hoisted(() => ({
  handles: [] as import("node:fs/promises").FileHandle[],
  path: "",
  hold: null as Promise<void> | null,
  signal: null as (() => void) | null,
}));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (captured.path !== "" && String(args[0]) === captured.path) {
        captured.handles.push(handle);
        captured.signal?.();
        if (captured.hold) await captured.hold;
      }
      return handle;
    },
  };
});

let releaseHold = () => {};
let pending: Promise<unknown> = Promise.resolve();

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  captured.handles.length = 0;
  captured.path = "";
  captured.hold = null;
  captured.signal = null;
  releaseHold = () => {};
  pending = Promise.resolve();
});

afterEach(async () => {
  releaseHold();
  await pending.catch(() => undefined);
  for (const handle of captured.handles) {
    if (handle.fd !== -1) await handle.close().catch(() => undefined);
  }
});

function response(onHead?: () => void): ServerResponse {
  const res = Object.assign(new Writable({
    highWaterMark,
    write() { /* a client that stopped reading */ },
  }), {
    writeHead() {
      onHead?.();
      return res;
    },
    setHeader() { return res; },
  });
  return res as unknown as ServerResponse;
}

async function fixture() {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
  const root = join(DATA_DIR, "task-workspaces", bot.id, bot.threadId);
  mkdirSync(root, { recursive: true });
  const inventory = join(root, "repo-inventory.md");
  writeFileSync(inventory, Buffer.alloc(highWaterMark * 4, 0x61));
  // The route opens the path fs/promises' realpath gives, which on Windows expands short (8.3) names; realpathSync does not.
  captured.path = realpathSync.native(inventory);
  const message = store.appendMessage(bot.threadId, {
    role: "bot",
    kind: "text",
    text: `[inventory](<${pathToFileURL(captured.path).href}>)`,
  });
  const deps = {
    store,
    viewerFor: () => ({}),
    visibleTo: () => ({ bot: () => true, group: () => true, thread: () => true }),
    workspaceAccess: () => null,
    desktopMutationToken: () => undefined,
    companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined,
    messageFileRootsForThread: () => [root],
  } as unknown as ThreadRouteDeps;
  const handle = createThreadRoutes(deps);
  const path = `/api/threads/${bot.threadId}/messages/${message.id}/file`;
  const call = (res: ServerResponse) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ path: captured.path }))]) as IncomingMessage;
    req.headers = { "content-type": "application/json" };
    req.method = "POST";
    const result = handle({
      req, res, url: new URL(path, "http://127.0.0.1"), path, method: "POST", auth, json, readBody,
    });
    pending = result;
    return result;
  };
  return { call };
}

describe("POST /api/threads/:threadId/messages/:messageId/file", () => {
  it("closes the opened file when response setup throws", async () => {
    const { call } = await fixture();
    const sentinel = new Error("writeHead failed");
    await expect(call(response(() => { throw sentinel; }))).rejects.toBe(sentinel);
    expect(captured.handles).toHaveLength(1);
    expect(captured.handles[0]!.fd).toBe(-1);
  });

  it("closes the opened file when the client leaves while it is still being opened", async () => {
    const { call } = await fixture();
    let release!: () => void;
    const opened = new Promise<void>((resolve) => { captured.signal = resolve; });
    captured.hold = new Promise<void>((resolve) => { release = resolve; releaseHold = resolve; });
    const res = response();
    const result = call(res);
    await opened;
    expect(captured.handles).toHaveLength(1);
    expect(captured.handles[0]!.fd).toBeGreaterThan(-1);
    const closed = new Promise((resolve) => res.once("close", resolve));
    res.destroy();
    await closed;
    release();
    await result;
    expect(captured.handles[0]!.fd).toBe(-1);
  });

  it("lets a self-hosted owner open one linked outside-workspace file only on explicit confirmation, never non-owners, hosted workspaces, app data, folders, or unlinked paths", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Scout" }, { seedMessages: false });
    const root = join(DATA_DIR, "task-workspaces", bot.id, bot.threadId);
    const outsideDir = join(tmpdir(), `omb-route-outside-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "shared-plan.md");
    const appFile = join(DATA_DIR, "private-store.json");
    const unlinkedFile = join(outsideDir, "unlinked.md");
    writeFileSync(outsideFile, "outside ok\n");
    writeFileSync(appFile, "secret\n");
    writeFileSync(unlinkedFile, "nope\n");
    try {
      const message = store.appendMessage(bot.threadId, {
        role: "bot",
        kind: "text",
        text: `[plan](<${pathToFileURL(outsideFile).href}>) [dir](<${pathToFileURL(outsideDir).href}>) [app](<${pathToFileURL(appFile).href}>)`,
      });
      const callRoute = async (opts: {
        body?: Record<string, unknown>;
        method?: "POST" | "GET";
        query?: string;
        caller?: RequestAuth;
        hostedWorkspace?: boolean;
        ownerOutsideFileRefuse?: readonly string[];
      }) => {
        const chunks: Buffer[] = [];
        let statusCode = 0;
        const headers: Record<string, string> = {};
        const res = Object.assign(new Writable({
          write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
        }), {
          writeHead(code: number, hdrs?: Record<string, string>) {
            statusCode = code;
            if (hdrs) Object.assign(headers, hdrs);
            return res;
          },
          setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; return res; },
        }) as unknown as ServerResponse;
        const handle = createThreadRoutes({
          store,
          viewerFor: () => ({}),
          visibleTo: () => ({ bot: () => true, group: () => true, thread: () => true }),
          workspaceAccess: () => null,
          desktopMutationToken: () => undefined,
          companionMutationToken: () => undefined,
          cliOwnerToken: () => undefined,
          messageFileRootsForThread: () => [root],
          hostedWorkspace: opts.hostedWorkspace ?? false,
          ...(opts.ownerOutsideFileRefuse ? { ownerOutsideFileRefuse: opts.ownerOutsideFileRefuse } : {}),
        } as unknown as ThreadRouteDeps);
        const path = `/api/threads/${bot.threadId}/messages/${message.id}/file`;
        const url = new URL(`${path}${opts.query ?? ""}`, "http://127.0.0.1");
        const req = Readable.from(opts.method === "GET" ? [] : [Buffer.from(JSON.stringify(opts.body ?? {}))]) as IncomingMessage;
        req.headers = { "content-type": "application/json" };
        req.method = opts.method ?? "POST";
        try {
          await handle({ req, res, url, path, method: opts.method ?? "POST", auth: opts.caller ?? auth, json, readBody });
        } catch (err) {
          const status = (err as { status?: number } | null)?.status ?? 500;
          const code = (err as { code?: string } | null)?.code;
          return {
            statusCode: status,
            headers,
            body: JSON.stringify({ error: err instanceof Error ? err.message : String(err), ...(code ? { code } : {}) }),
          };
        }
        return { statusCode, headers, body: Buffer.concat(chunks).toString("utf8") };
      };

      // Self-hosted owner gets canOpenOutside hint on initial click, then opens on allowOutsideWorkspace.
      const first = await callRoute({ body: { path: outsideFile, listFolder: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(first.statusCode).toBe(403);
      expect(JSON.parse(first.body)).toMatchObject({ code: "outside_workspace", canOpenOutside: true });

      const opened = await callRoute({ body: { path: outsideFile, allowOutsideWorkspace: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(opened.statusCode).toBe(200);
      expect(opened.body).toBe("outside ok\n");

      // Folder links, listFolder + allowOutsideWorkspace, app data, and unlinked files remain refused without canOpenOutside.
      const folderHint = await callRoute({ body: { path: outsideDir, listFolder: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(folderHint.statusCode).toBe(403);
      expect(JSON.parse(folderHint.body).canOpenOutside).toBeUndefined();

      const folderBypass = await callRoute({ body: { path: outsideDir, listFolder: true, allowOutsideWorkspace: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(folderBypass.statusCode).toBe(403);

      const appDataRefusal = await callRoute({ body: { path: appFile, allowOutsideWorkspace: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(appDataRefusal.statusCode).toBe(403);

      const unlinkedRefusal = await callRoute({ body: { path: unlinkedFile, allowOutsideWorkspace: true }, ownerOutsideFileRefuse: [DATA_DIR] });
      expect(unlinkedRefusal.statusCode).toBe(403);

      // Non-admin callers, service loopback, hosted workspaces, and cloud deployments (no ownerOutsideFileRefuse) cannot open outside files.
      const nonOwner = { kind: "session", session: { id: "member-1", membershipAuthority: "local" }, scopes: [] } as unknown as RequestAuth;
      const serviceLoopback = { kind: "loopback", trust: "service", scopes: [] } as unknown as RequestAuth;
      for (const caller of [nonOwner, serviceLoopback]) {
        const res = await callRoute({ body: { path: outsideFile }, caller, ownerOutsideFileRefuse: [DATA_DIR] });
        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body).canOpenOutside).toBeUndefined();
        expect((await callRoute({ body: { path: outsideFile, allowOutsideWorkspace: true }, caller, ownerOutsideFileRefuse: [DATA_DIR] })).statusCode).toBe(403);
      }
      expect((await callRoute({ body: { path: outsideFile, allowOutsideWorkspace: true }, hostedWorkspace: true, ownerOutsideFileRefuse: [DATA_DIR] })).statusCode).toBe(403);
      expect((await callRoute({ body: { path: outsideFile, allowOutsideWorkspace: true } })).statusCode).toBe(403);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("allows same-bot child task-workspace files and activity handoff attachments by default while still blocking other bots and app data", async () => {
    const store = new Store(() => sonnet);
    const scout = store.createBot({ name: "Scout" }, { seedMessages: false });
    const other = store.createBot({ name: "Other" }, { seedMessages: false });
    const childTask = store.createTask(scout.id, "Subtask report")!;
    const otherTask = store.createTask(other.id, "Other secret")!;

    const parentRoot = join(DATA_DIR, "task-workspaces", scout.id, scout.threadId);
    const childRoot = join(DATA_DIR, "task-workspaces", scout.id, childTask.threadId);
    const otherRoot = join(DATA_DIR, "task-workspaces", other.id, otherTask.threadId);
    mkdirSync(parentRoot, { recursive: true });
    mkdirSync(childRoot, { recursive: true });
    mkdirSync(otherRoot, { recursive: true });

    const childReport = join(childRoot, "child-report.md");
    const otherSecret = join(otherRoot, "other-secret.md");
    const appSecret = join(DATA_DIR, "config.json");
    writeFileSync(childReport, "# Child Report\n");
    writeFileSync(otherSecret, "# Other Bot Secret\n");
    writeFileSync(appSecret, '{"secret":true}\n');

    const linkedMsg = store.appendMessage(scout.threadId, {
      role: "bot",
      kind: "text",
      text: `[child](<${pathToFileURL(childReport).href}>) [other](<${pathToFileURL(otherSecret).href}>) [cfg](<${pathToFileURL(appSecret).href}>)`,
    });
    const activityMsg = store.appendMessage(scout.threadId, {
      role: "bot",
      kind: "activity",
      tool: { name: "Subtask replied", ok: true, output: "Attached summary." },
      attachments: [{ kind: "file", path: childReport, mime: "text/markdown", name: "child-report.md" }],
    });

    const callFile = async (messageId: string, targetPath: string) => {
      const chunks: Buffer[] = [];
      let statusCode = 0;
      const res = Object.assign(new Writable({
        write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
      }), {
        writeHead(code: number) { statusCode = code; return res; },
        setHeader() { return res; },
      }) as unknown as ServerResponse;
      const handle = createThreadRoutes({
        store,
        viewerFor: () => ({}),
        visibleTo: () => ({ bot: () => true, group: () => true, thread: () => true }),
        workspaceAccess: () => null,
        desktopMutationToken: () => undefined,
        companionMutationToken: () => undefined,
        cliOwnerToken: () => undefined,
        messageFileRootsForThread: () => [parentRoot],
        ownerOutsideFileRefuse: [DATA_DIR],
      } as unknown as ThreadRouteDeps);
      const path = `/api/threads/${scout.threadId}/messages/${messageId}/file`;
      const req = Readable.from([Buffer.from(JSON.stringify({ path: targetPath }))]) as IncomingMessage;
      req.headers = { "content-type": "application/json" };
      req.method = "POST";
      try {
        await handle({ req, res, url: new URL(path, "http://127.0.0.1"), path, method: "POST", auth, json, readBody });
      } catch (err) {
        return {
          statusCode: (err as { status?: number } | null)?.status ?? 500,
          body: err instanceof Error ? err.message : String(err),
        };
      }
      return { statusCode, body: Buffer.concat(chunks).toString("utf8") };
    };

    // Same-bot child task workspace file is allowed by default without explicit outside-workspace override.
    const sameBotLinked = await callFile(linkedMsg.id, childReport);
    expect(sameBotLinked.statusCode).toBe(200);
    expect(sameBotLinked.body).toBe("# Child Report\n");

    // Activity handoff message with its own attachment in a same-bot child task workspace is also allowed.
    const sameBotActivity = await callFile(activityMsg.id, childReport);
    expect(sameBotActivity.statusCode).toBe(200);
    expect(sameBotActivity.body).toBe("# Child Report\n");

    // Another bot's task workspace and app-data files remain strictly refused.
    expect((await callFile(linkedMsg.id, otherSecret)).statusCode).toBe(403);
    expect((await callFile(linkedMsg.id, appSecret)).statusCode).toBe(403);

    // Same-bot routine execution workspaces remain isolated from ordinary chat messages (only automation reports carry executionThreadId).
    const routineTask = store.createTask(scout.id, "Weekly routine run")!;
    store.patchTask(scout.id, routineTask.threadId, { routineRunId: "run-weekly-1" });
    const routineRoot = join(DATA_DIR, "task-workspaces", scout.id, routineTask.threadId);
    mkdirSync(routineRoot, { recursive: true });
    const routineSummary = join(routineRoot, "summary.md");
    writeFileSync(routineSummary, "# Routine Summary\n");
    const ordinaryRoutineLink = store.appendMessage(scout.threadId, {
      role: "bot",
      kind: "text",
      text: `[summary](<${pathToFileURL(routineSummary).href}>)`,
    });
    expect((await callFile(ordinaryRoutineLink.id, routineSummary)).statusCode).toBe(403);
  });

  it("serves non-hidden shared knowledge-base files directly while blocking .kb, .obsidian, .env, symlinks, app data, and hosted workspaces", async () => {
    const store = new Store(() => sonnet);
    const erwa = store.createBot({ name: "Erwa" }, { seedMessages: false });
    const other = store.createBot({ name: "Other" }, { seedMessages: false });
    const parentRoot = join(DATA_DIR, "task-workspaces", erwa.id, erwa.threadId);
    const otherWorkspace = join(DATA_DIR, "workspaces", other.id);
    const kbRoot = join(DATA_DIR, "knowledge-base");
    const topicDir = join(kbRoot, "AI动态与研究");
    const kbMeta = join(kbRoot, ".kb");
    const obsidian = join(kbRoot, ".obsidian");
    mkdirSync(parentRoot, { recursive: true });
    mkdirSync(otherWorkspace, { recursive: true });
    mkdirSync(topicDir, { recursive: true });
    mkdirSync(kbMeta, { recursive: true });
    mkdirSync(obsidian, { recursive: true });

    const kbDoc = join(topicDir, "2027-ai-kol-predictions-comparison.md");
    const syncSql = join(kbMeta, "latest-sync.sql");
    const obsCfg = join(obsidian, "app.json");
    const kbEnv = join(kbRoot, ".env");
    const appCfg = join(DATA_DIR, "config.json");
    const botsFile = join(DATA_DIR, "bots.json");
    const otherMemory = join(otherWorkspace, "MEMORY.md");
    const escapeSymlink = join(topicDir, "escape.md");
    writeFileSync(kbDoc, "# AI KOL Predictions\n");
    writeFileSync(syncSql, "SELECT * FROM docs;\n");
    writeFileSync(obsCfg, "{}\n");
    writeFileSync(kbEnv, "API_KEY=secret\n");
    writeFileSync(appCfg, '{"secret":true}\n');
    writeFileSync(botsFile, "[]\n");
    writeFileSync(otherMemory, "# private\n");
    symlinkSync(appCfg, escapeSymlink);

    const encodedPlain = kbDoc.replace("AI动态与研究", encodeURIComponent("AI动态与研究"));
    const msg = store.appendMessage(erwa.threadId, {
      role: "bot",
      kind: "text",
      text: [
        `[doc-url](${pathToFileURL(kbDoc).href})`,
        `[doc-plain](${encodedPlain})`,
        `[sync](${pathToFileURL(syncSql).href})`,
        `[obs](${pathToFileURL(obsCfg).href})`,
        `[env](${pathToFileURL(kbEnv).href})`,
        `[cfg](${pathToFileURL(appCfg).href})`,
        `[bots](${pathToFileURL(botsFile).href})`,
        `[other](${pathToFileURL(otherMemory).href})`,
        `[escape](${pathToFileURL(escapeSymlink).href})`,
      ].join(" "),
    });

    const callKbRoute = async (targetPath: string, opts: { hostedWorkspace?: boolean; sharedRoots?: readonly string[] } = {}) => {
      const chunks: Buffer[] = [];
      let statusCode = 0;
      const res = Object.assign(new Writable({
        write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
      }), {
        writeHead(code: number) { statusCode = code; return res; },
        setHeader() { return res; },
      }) as unknown as ServerResponse;
      const handle = createThreadRoutes({
        store,
        viewerFor: () => ({}),
        visibleTo: () => ({ bot: () => true, group: () => true, thread: () => true }),
        workspaceAccess: () => null,
        desktopMutationToken: () => undefined,
        companionMutationToken: () => undefined,
        cliOwnerToken: () => undefined,
        messageFileRootsForThread: () => [parentRoot],
        hostedWorkspace: opts.hostedWorkspace ?? false,
        ownerOutsideFileRefuse: [DATA_DIR],
        sharedNonHiddenFileRoots: opts.sharedRoots ?? [kbRoot],
      } as unknown as ThreadRouteDeps);
      const path = `/api/threads/${erwa.threadId}/messages/${msg.id}/file`;
      const req = Readable.from([Buffer.from(JSON.stringify({ path: targetPath }))]) as IncomingMessage;
      req.headers = { "content-type": "application/json" };
      req.method = "POST";
      try {
        await handle({ req, res, url: new URL(path, "http://127.0.0.1"), path, method: "POST", auth, json, readBody });
      } catch (err) {
        return {
          statusCode: (err as { status?: number } | null)?.status ?? 500,
          code: (err as { code?: string } | null)?.code,
          body: err instanceof Error ? err.message : String(err),
        };
      }
      return { statusCode, code: undefined, body: Buffer.concat(chunks).toString("utf8") };
    };

    for (const target of [kbDoc, pathToFileURL(kbDoc).href, encodedPlain]) {
      const ok = await callKbRoute(target);
      expect(ok.statusCode, target).toBe(200);
      expect(ok.body, target).toBe("# AI KOL Predictions\n");
    }

    for (const blocked of [syncSql, obsCfg, kbEnv, appCfg, botsFile, otherMemory, escapeSymlink]) {
      const res = await callKbRoute(blocked);
      expect(res.statusCode, blocked).toBe(403);
      expect(res.code, blocked).toBe("outside_workspace");
    }

    // Hosted workspaces and deployments without sharedNonHiddenFileRoots never expose local knowledge-base files.
    expect((await callKbRoute(kbDoc, { hostedWorkspace: true })).statusCode).toBe(403);
    expect((await callKbRoute(kbDoc, { sharedRoots: [] })).statusCode).toBe(403);
  });
});
