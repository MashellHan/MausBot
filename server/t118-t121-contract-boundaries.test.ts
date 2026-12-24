import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ATTACHMENTS_DIR } from "./attachments.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { reorderChatFollowups } from "./followup-reorder.ts";
import { json, readBody } from "./harness/http.ts";
import type { HeadlessClient } from "./headless/client.ts";
import { exportJob } from "./headless/export.ts";
import { Output } from "./headless/output.ts";
import * as journal from "./message-db.ts";
import type { RequestAuth } from "./request-auth.ts";
import { handleBotQueueReorder } from "./routes/bot-queue-reorder.ts";
import { dispatchRoutes } from "./routes/table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./routes/threads.ts";
import { queuedSteerSnapshot, queueSteeredMessage, reorderSteeredMessages, restoreSteeredMessages } from "./steer-queue.ts";
import { Store } from "./store.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  journal.settleChatFollowups(journal.chatFollowups().map((row) => row.id), null);
  restoreSteeredMessages();
});

afterEach(async () => {
  vi.restoreAllMocks();
  journal.settleChatFollowups(journal.chatFollowups().map((row) => row.id), null);
  restoreSteeredMessages();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serveThreads(store: Store): Promise<string> {
  const deps = {
    store,
    userName: () => "QA",
    viewerFor: () => ({}),
    visibleTo: () => ({ bot: () => true, group: () => true, thread: () => true }),
    workspaceAccess: () => null,
    desktopMutationToken: () => undefined,
    companionMutationToken: () => undefined,
    cliOwnerToken: () => undefined,
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
      json(res, 404, { error: "not found" });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("queue reorder contract boundaries", () => {
  it("preserves cross-session slots without mutating caller arrays and rejects invalid permutations", () => {
    const a1 = queueSteeredMessage("bot-a", "thread-a", "a1", { first: true });
    const b1 = queueSteeredMessage("bot-b", "thread-b", "b1");
    const a2 = queueSteeredMessage("bot-a", "thread-a", "a2");
    const a3 = queueSteeredMessage("bot-a", "thread-a", "a3");
    const hidden = queueSteeredMessage("bot-a", "thread-a", "hidden", { rowId: "msg-1" });
    for (const ids of [[], [a2.id, a2.id], ["unknown-id"], [hidden.id, a2.id]]) {
      expect(reorderSteeredMessages("bot-a", "thread-a", ids)).toBe(false);
    }
    expect(reorderSteeredMessages("other-bot", "thread-a", [a3.id, a2.id])).toBe(false);
    expect(reorderSteeredMessages("bot-a", "other-thread", [a3.id, a2.id])).toBe(false);

    const callerOrder = Object.freeze([a3.id, a1.id]);
    expect(reorderSteeredMessages("bot-a", "thread-a", callerOrder)).toBe(true);
    expect(callerOrder).toEqual([a3.id, a1.id]);
    expect(queuedSteerSnapshot(() => true)["thread-a"]?.map((item) => item.text)).toEqual(["a3", "a1", "a2"]);
    expect(journal.chatFollowups().map((row) => row.id)).toEqual([hidden.id, b1.id, a3.id, a1.id, a2.id]);
    reorderChatFollowups("bot", "bot-a", "thread-a", []);
    reorderChatFollowups("bot", "bot-a", "thread-a", ["missing", a2.id, a2.id]);
    expect(journal.chatFollowups().map((row) => row.id)).toEqual([a2.id, b1.id, hidden.id, a3.id, a1.id]);
  });

  it("enforces HTTP reorder validation, ownership refusal, and success responses", () => {
    const q1 = queueSteeredMessage("bot-1", "thread-1", "one");
    const q2 = queueSteeredMessage("bot-1", "thread-1", "two");
    const call = (body: Record<string, unknown>, refusal: string | null = null) => {
      let reply: { status: number; data: unknown } | undefined;
      handleBotQueueReorder({
        res: {} as ServerResponse,
        json: (_res, status, data) => { reply = { status, data }; },
        botId: "bot-1",
        body,
        requirePinnedClientThread: () => {},
        requestedTaskBot: (id, t) => ({ id, threadId: t ?? "thread-1" }),
        removeRefusal: () => refusal,
      });
      return reply!;
    };
    expect(call({ queueIds: [] }).status).toBe(400);
    expect(call({ queueIds: [q1.id, q1.id] }).status).toBe(400);
    expect(call({ queueIds: [q1.id], threadId: "   " }).status).toBe(400);
    expect(call({ queueIds: [q2.id, q1.id] }, "not yours")).toEqual({ status: 403, data: { error: "not yours", code: "queued_not_yours" } });
    expect(call({ queueIds: ["missing"] })).toEqual({ status: 404, data: { error: "no such queued message" } });
    expect(call({ queueIds: [` ${q2.id} `, q1.id] })).toEqual({ status: 200, data: { ok: true, threadId: "thread-1" } });
  });
});

describe("bot attachment export and attachmentIndex download boundaries", () => {
  it("strips private paths in JSON export, serves valid attachmentIndex, and rejects invalid indices", async () => {
    const store = new Store(() => sonnet);
    const bot = store.createBot({ name: "Exporter" }, { seedMessages: false });
    mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    const [csvPath, pngPath, m4aPath] = ["qa-report.csv", "qa-chart.png", "qa-voice.m4a"].map((f) => join(ATTACHMENTS_DIR, f));
    writeFileSync(csvPath!, "k,v\na,1\n");
    writeFileSync(pngPath!, "PNG-BYTES");
    writeFileSync(m4aPath!, "AUDIO-BYTES");
    const botMsg = store.appendMessage(bot.threadId, {
      role: "bot", kind: "text", text: "Files ready",
      attachments: [
        { kind: "file", path: csvPath!, name: "report.csv", mime: "text/csv", source: "/private/workspace/report.csv" },
        { kind: "image", path: pngPath!, mime: "image/png", fromTool: true },
        { kind: "audio", path: m4aPath!, mime: "audio/mp4", durationMs: 500 },
      ],
    });
    const base = await serveThreads(store);
    const exportedRaw = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=json`)).text();
    expect(exportedRaw).not.toContain(ATTACHMENTS_DIR);
    expect(exportedRaw).not.toContain("/private/workspace");
    expect((JSON.parse(exportedRaw) as { messages: Array<{ attachments?: unknown }> }).messages[0]?.attachments).toEqual([
      { kind: "file", name: "report.csv", mime: "text/csv" },
      { kind: "image", name: "qa-chart.png", mime: "image/png", fromTool: true },
      { kind: "audio", name: "qa-voice.m4a", mime: "audio/mp4", durationMs: 500 },
    ]);
    const postIndex = (attachmentIndex: unknown) => fetch(`${base}/api/threads/${bot.threadId}/messages/${botMsg.id}/file`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ attachmentIndex }),
    });
    expect(await (await postIndex(0)).text()).toBe("k,v\na,1\n");
    expect(await (await postIndex(1)).text()).toBe("PNG-BYTES");
    for (const [badIdx, status] of [[2, 404], [99, 404], [-1, 400], [1.5, 400], ["0", 400]] as const) {
      const res = await postIndex(badIdx);
      expect(res.status).toBe(status);
      expect(await res.text()).not.toContain(ATTACHMENTS_DIR);
    }
    const outDir = join(DATA_DIR, "headless-out");
    const client: HeadlessClient = {
      baseUrl: base, explicit: true, tool: async () => ({}),
      json: async <T>(p: string) => (p.includes("/job") ? { state: "completed", reason: "ok", nodes: [] } : await (await fetch(`${base}${p}`)).json()) as T,
      raw: (p, init) => fetch(`${base}${p}`, init),
    };
    const manifest = await exportJob(client, { threadId: bot.threadId, out: outDir }, new Output({ out: () => {}, err: () => {}, readStdin: async () => "" }, { json: true, quiet: true }));
    expect(manifest.skipped).toEqual([]);
    expect(existsSync(join(outDir, `files/conversation-${bot.threadId.slice(0, 8)}/report.csv`))).toBe(true);
    expect(readFileSync(join(outDir, `files/conversation-${bot.threadId.slice(0, 8)}/qa-chart.png`), "utf8")).toBe("PNG-BYTES");
  });
});
