import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RecallHit } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, GroupTaskRecord, TaskRecord } from "../store.ts";
import {
  createInternalRecallRoutes,
  SESSION_READ_MAX_CHARS,
  type InternalRecallRoutesDeps,
  type RecallMessageText,
} from "./internal-recall.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const bot = (id: string, extra: Partial<BotRecord> = {}): BotRecord => ({
  id,
  threadId: `${id}-thread`,
  name: id,
  title: "",
  description: "",
  soul: "",
  notifications: true,
  color: "blue",
  unread: false,
  createdAt: 1,
  resumeCursors: {},
  modelSelection: { instanceId: "claude", model: "sonnet" },
  ...extra,
});

const room = (id: string, threadId: string, name: string, tasks: GroupTaskRecord[] = []): GroupRecord => ({
  id,
  name,
  threadId,
  memberIds: ["scout"],
  defaultResponder: { kind: "member", botId: "scout" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  tasks,
});

const groupTask = (threadId: string, title: string): GroupTaskRecord => ({
  threadId,
  title,
  createdAt: 1,
});

const task = (threadId: string, title: string): TaskRecord => ({
  threadId,
  title,
  resumeCursors: {},
  createdAt: 1,
});

async function serve(overrides: Partial<InternalRecallRoutesDeps> = {}) {
  const scout = bot("scout", { name: "Scout", color: "teal", section: "Ops" });
  const opsRoom = room("room-1", "room-thread", "Ops Room", [
    groupTask("room-thread", "Incident triage"),
  ]);
  const appendActivity = vi.fn();
  const searchMemory = vi.fn(overrides.searchMemory ?? ((id: string, query: string, limit: number) => [{ id, query, limit }]));
  const searchTeamMemory = vi.fn(overrides.searchTeamMemory ?? (() => [{ source: "team", snippet: "runbook" }]));
  const recallMessages = vi.fn(overrides.recallMessages ?? ((): RecallHit[] => []));
  const recentMessages = vi.fn(overrides.recentMessages ?? ((): RecallHit[] => []));
  const readMessageText = vi.fn(overrides.readMessageText ?? ((): RecallMessageText => null));
  const claimCrossings = vi.fn(overrides.claimCrossings ?? ((_roomThreadId: string, sources: readonly string[]) => ({
    threadIds: [...sources],
    count: sources.length,
  })));
  const crossingLabel = vi.fn(overrides.crossingLabel ?? ((botName: string, count: number, lang?: string) => `${botName} recalled ${count} (${lang ?? "en"})`));

  const deps: InternalRecallRoutesDeps = {
    fromThreadId: () => "scout-thread",
    bot: (id) => (id === "scout" ? scout : undefined),
    ownsThread: (botId, threadId) => botId === "scout" && (threadId === "scout-thread" || threadId === "room-thread"),
    groupByThread: (threadId) => (threadId === "room-thread" ? opsRoom : undefined),
    taskByThread: (_botId, threadId) => (threadId === "private-thread" ? task(threadId, "Q4 notes") : undefined),
    recallThreads: () => ({
      roomByThread: new Map([["room-thread", opsRoom]]),
      ownThreads: ["scout-thread", "private-thread", "room-thread"],
    }),
    memoryIds: () => ["mem-1"],
    threadLanguage: () => "en",
    appendActivity,
    now: () => Date.UTC(2026, 11, 5, 12, 0, 0),
    ...overrides,
    searchTeamMemory,
    searchMemory,
    recallMessages,
    recentMessages,
    readMessageText,
    claimCrossings,
    crossingLabel,
  };

  const routes = [createInternalRecallRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
      json(res, 404, { pass: true });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return {
    get,
    appendActivity,
    searchMemory,
    searchTeamMemory,
    recallMessages,
    recentMessages,
    readMessageText,
    claimCrossings,
  };
}

describe("createInternalRecallRoutes", () => {
  it("returns PASS for unrelated routes and methods", async () => {
    const { get } = await serve();
    expect(await get("/api/internal/other")).toEqual({ status: 404, body: { pass: true } });
  });

  describe("GET /api/internal/session-search", () => {
    it("rejects unknown sender, unowned source thread, invalid dates, missing q/since, and invalid scope", async () => {
      const { get } = await serve({ ownsThread: () => false });
      expect(await get("/api/internal/session-search?fromBotId=missing&q=hi")).toEqual({
        status: 403,
        body: { error: "unknown sender" },
      });
      expect(await get("/api/internal/session-search?fromBotId=scout&q=hi")).toEqual({
        status: 403,
        body: { error: "source conversation does not belong to sender" },
      });

      const owned = await serve();
      expect(await owned.get("/api/internal/session-search?fromBotId=scout&since=bogus")).toEqual({
        status: 400,
        body: { error: "since must be a date, or a span like 24h, 3d, today, yesterday" },
      });
      expect(await owned.get("/api/internal/session-search?fromBotId=scout&q=hi&until=bogus")).toEqual({
        status: 400,
        body: { error: "until must be a date, or a span like 24h, 3d, today, yesterday" },
      });
      expect(await owned.get("/api/internal/session-search?fromBotId=scout")).toEqual({
        status: 400,
        body: { error: "q or since is required" },
      });
      expect(await owned.get("/api/internal/session-search?fromBotId=scout&q=hi&scope=invalid")).toEqual({
        status: 400,
        body: { error: "scope must be all, conversations, memory, or team" },
      });
    });

    it("handles memory and team scopes without scanning conversation threads", async () => {
      const searchMemory = vi.fn((id: string, query: string) => [{ id, query }, { id: `${id}-2`, query }]);
      const { get, searchTeamMemory, recallMessages } = await serve({
        memoryIds: () => ["mem-a", "mem-b"],
        searchMemory,
      });

      const memRes = await get("/api/internal/session-search?fromBotId=scout&q=budget&scope=memory&limit=3");
      expect(memRes.status).toBe(200);
      expect(memRes.body).toEqual({
        hits: [],
        memoryHits: [
          { id: "mem-a", query: "budget" },
          { id: "mem-a-2", query: "budget" },
          { id: "mem-b", query: "budget" },
        ],
        teamHits: [],
      });
      expect(searchMemory).toHaveBeenCalledTimes(2);
      expect(searchTeamMemory).not.toHaveBeenCalled();
      expect(recallMessages).not.toHaveBeenCalled();

      const teamRes = await get("/api/internal/session-search?fromBotId=scout&q=runbook&scope=team&limit=50");
      expect(teamRes.status).toBe(200);
      expect(teamRes.body).toEqual({
        hits: [],
        memoryHits: [],
        teamHits: [{ source: "team", snippet: "runbook" }],
      });
      expect(searchTeamMemory).toHaveBeenCalledWith("Ops", "runbook", 25, undefined);
    });

    it("discloses crossed private recall hits in room conversations and annotates room/task metadata", async () => {
      const recallMessages = vi.fn((): RecallHit[] => [
        { threadId: "room-thread", messageId: "m1", at: 100, role: "user", snippet: "incident" },
        { threadId: "private-thread", messageId: "m2", at: 200, role: "bot", snippet: "private note" },
      ]);
      const { get, appendActivity, searchTeamMemory } = await serve({
        fromThreadId: () => "room-thread",
        recallMessages,
      });

      const res = await get("/api/internal/session-search?fromBotId=scout&q=incident&scope=conversations");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        hits: [
          {
            threadId: "room-thread",
            messageId: "m1",
            at: 100,
            role: "user",
            snippet: "incident",
            task: "Incident triage",
            room: "Ops Room",
            current: true,
            crossed: false,
          },
          {
            threadId: "private-thread",
            messageId: "m2",
            at: 200,
            role: "bot",
            snippet: "private note",
            task: "Q4 notes",
            current: false,
            crossed: true,
          },
        ],
        memoryHits: [],
        teamHits: [],
      });
      expect(recallMessages).toHaveBeenCalledWith("incident", ["scout-thread", "private-thread", "room-thread"], 12, undefined);
      expect(searchTeamMemory).not.toHaveBeenCalled();
      expect(appendActivity).toHaveBeenCalledWith("room-thread", {
        role: "bot",
        kind: "activity",
        from: { botId: "scout", name: "Scout", color: "teal" },
        tool: { name: "Scout recalled 1 (en)", ok: true },
      });
    });

    it("queries recentMessages when only since is provided", async () => {
      const recentMessages = vi.fn((): RecallHit[] => [
        { threadId: "scout-thread", messageId: "m9", at: 900, role: "bot", snippet: "done" },
      ]);
      const { get, recallMessages } = await serve({
        recentMessages,
      });

      const res = await get("/api/internal/session-search?fromBotId=scout&since=24h");
      expect(res.status).toBe(200);
      expect(recallMessages).not.toHaveBeenCalled();
      expect(recentMessages).toHaveBeenCalledWith(
        ["scout-thread", "private-thread", "room-thread"],
        { since: Date.UTC(2026, 11, 4, 12, 0, 0) },
        12,
      );
      expect(res.body.hits).toEqual([
        {
          threadId: "scout-thread",
          messageId: "m9",
          at: 900,
          role: "bot",
          snippet: "done",
          task: undefined,
          current: true,
          crossed: false,
        },
      ]);
    });
  });

  describe("GET /api/internal/session-read", () => {
    it("returns 404 without leaking foreign threads and 400 when parameters are missing", async () => {
      const { get, readMessageText } = await serve();
      expect(await get("/api/internal/session-read?fromBotId=scout&threadId=scout-thread")).toEqual({
        status: 400,
        body: { error: "threadId and messageId are required" },
      });
      expect(await get("/api/internal/session-read?fromBotId=scout&threadId=other-bot-thread&messageId=m1")).toEqual({
        status: 404,
        body: { error: "no such message in your conversations" },
      });
      expect(readMessageText).not.toHaveBeenCalled();
    });

    it("truncates long message text and discloses crossed private reads in a room", async () => {
      const longText = "a".repeat(SESSION_READ_MAX_CHARS + 25);
      const { get, appendActivity } = await serve({
        fromThreadId: () => "room-thread",
        readMessageText: () => ({
          threadId: "private-thread",
          messageId: "m42",
          at: 500,
          role: "bot",
          text: longText,
        }),
      });

      const res = await get("/api/internal/session-read?fromBotId=scout&threadId=private-thread&messageId=m42");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        threadId: "private-thread",
        messageId: "m42",
        at: 500,
        role: "bot",
        text: `${"a".repeat(SESSION_READ_MAX_CHARS)}…`,
        crossed: true,
        task: "Q4 notes",
      });
      expect(appendActivity).toHaveBeenCalledWith("room-thread", {
        role: "bot",
        kind: "activity",
        from: { botId: "scout", name: "Scout", color: "teal" },
        tool: { name: "Scout recalled 1 (en)", ok: true },
      });
    });
  });
});
