import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { Message } from "../store.ts";
import { USER_ERROR } from "../user-errors.ts";
import {
  createBotCardsRequestsRoutes,
  type BotCardsRequestsRouteDeps,
  type DirectRequestOwner,
  type GuardedRequestSnapshot,
} from "./bot-cards-requests.ts";
import { PASS } from "./table.ts";

const SEND_ID = "send_1234567890abcdef";
const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const GUEST_SESSION_AUTH: RequestAuth = {
  kind: "session",
  via: "cookie",
  scopes: ["client"],
  session: {
    id: "sess-1",
    tokenHash: "hash-1",
    label: "Guest",
    createdAt: 1,
    lastSeenAt: 1,
    expiresAt: 1_000_000,
    scopes: ["client"],
  },
};

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
}

async function invoke(
  deps: BotCardsRequestsRouteDeps,
  input: { method: string; path: string; body?: unknown; auth?: RequestAuth },
): Promise<InvokeResult> {
  const handler = createBotCardsRequestsRoutes(deps);
  const headers = new Map<string, string>();
  let status: number | undefined;
  let replyBody: unknown;
  const url = new URL(input.path, "http://127.0.0.1");
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  } as unknown as ServerResponse;

  const out = await handler({
    req: {} as IncomingMessage,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? LOOPBACK_AUTH,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
    },
    readBody: async () => input.body,
  });

  return { passed: out === PASS, status, body: replyBody, headers };
}

function makeDeps(overrides: Partial<BotCardsRequestsRouteDeps> = {}) {
  const messagesByThread = new Map<string, Message[]>();
  const patchMessage = vi.fn((threadId: string, messageId: string, patch: Partial<Message>): Message | null => {
    const list = messagesByThread.get(threadId) ?? [];
    const existing = list.find((msg) => msg.id === messageId);
    if (!existing) return null;
    const updated: Message = { ...existing, ...patch };
    messagesByThread.set(
      threadId,
      list.map((msg) => (msg.id === messageId ? updated : msg)),
    );
    return updated;
  });

  const directRequestOwners = new Map<string, DirectRequestOwner>();
  const defaultSnapshot: GuardedRequestSnapshot = {
    messageId: "msg-1",
    activeLeafId: "leaf-1",
    phase: "working",
    activeTurnId: "turn-1",
    executionId: "exec-1",
    messages: [],
  };

  const deps: BotCardsRequestsRouteDeps = {
    store: {
      messagesFor: (threadId) => messagesByThread.get(threadId) ?? [],
      patchMessage,
    },
    requestedTaskBot: vi.fn((_botId, rawThreadId) => ({
      threadId: typeof rawThreadId === "string" ? rawThreadId : "thread-default",
    })),
    cloudHome: false,
    cloudCardRefusal: vi.fn(() => null),
    cardAnswererFor: vi.fn(() => ({ kind: "loopback" as const })),
    guardedRequestSnapshot: vi.fn(() => defaultSnapshot),
    directRequestOwners,
    runOwners: { stopRefusal: vi.fn(() => null) },
    runActor: vi.fn(() => ({ admin: true })),
    handoffs: { stoppedByPerson: vi.fn() },
    personStops: { stop: vi.fn() },
    liveTurns: { running: vi.fn(() => "turn-1") },
    directTurnDispatchClaims: { has: vi.fn(() => false) },
    messageSender: vi.fn(() => undefined),
    idleThreads: { stopping: vi.fn(() => vi.fn()) },
    interruptDirectThread: vi.fn(async () => {}),
    ...overrides,
  };

  return { deps, messagesByThread, patchMessage, directRequestOwners, defaultSnapshot };
}

function cardMessage(id: string, card: NonNullable<Message["card"]>): Message {
  return {
    id,
    role: "bot",
    kind: "options",
    text: "",
    at: 1,
    card,
  };
}

describe("createBotCardsRequestsRoutes", () => {
  it("returns PASS for unrelated routes and methods", async () => {
    const { deps } = makeDeps();

    expect((await invoke(deps, { method: "GET", path: "/api/bots/bot-1/cards/msg-1" })).passed).toBe(true);
    expect((await invoke(deps, { method: "POST", path: `/api/bots/bot-1/requests/${SEND_ID}` })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt` })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/bots/bot-1/requests/short" })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/health" })).passed).toBe(true);
  });

  describe("PATCH /api/bots/:botId/cards/:messageId", () => {
    it("patches answered and dismissed on a non-request card and stamps answeredBy", async () => {
      const { deps, messagesByThread, patchMessage } = makeDeps();
      messagesByThread.set("thread-2", [
        cardMessage("msg-card", { title: "Pick one", subtitle: "", options: ["a"] }),
      ]);

      const result = await invoke(deps, {
        method: "PATCH",
        path: "/api/bots/bot-1/cards/msg-card",
        body: { threadId: "thread-2", answered: "a", dismissed: false },
      });

      expect(result.passed).toBe(false);
      expect(result.status).toBe(200);
      expect(deps.requestedTaskBot).toHaveBeenCalledWith("bot-1", "thread-2");
      expect(patchMessage).toHaveBeenCalledWith("thread-2", "msg-card", {
        card: {
          title: "Pick one",
          subtitle: "",
          options: ["a"],
          answered: "a",
          dismissed: false,
          answeredBy: { kind: "loopback" },
        },
      });
      expect(result.body).toEqual({
        message: {
          id: "msg-card",
          role: "bot",
          kind: "options",
          text: "",
          at: 1,
          card: {
            title: "Pick one",
            subtitle: "",
            options: ["a"],
            answered: "a",
            dismissed: false,
            answeredBy: { kind: "loopback" },
          },
        },
      });
    });

    it("omits answeredBy when only dismissed is updated", async () => {
      const { deps, messagesByThread, patchMessage } = makeDeps();
      messagesByThread.set("thread-default", [
        cardMessage("msg-card", { title: "Pick one", subtitle: "", options: [] }),
      ]);

      const result = await invoke(deps, {
        method: "PATCH",
        path: "/api/bots/bot-1/cards/msg-card",
        body: { dismissed: true },
      });

      expect(result.status).toBe(200);
      expect(deps.cardAnswererFor).not.toHaveBeenCalled();
      expect(patchMessage).toHaveBeenCalledWith("thread-default", "msg-card", {
        card: {
          title: "Pick one",
          subtitle: "",
          options: [],
          dismissed: true,
        },
      });
    });

    it("rejects non-object bodies, unknown fields, and invalid field types with 400", async () => {
      const { deps, messagesByThread } = makeDeps();
      messagesByThread.set("thread-default", [
        cardMessage("msg-card", { title: "Pick one", subtitle: "", options: [] }),
      ]);

      expect(await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-card", body: [] })).toMatchObject({
        status: 400,
        body: { error: "body must be a JSON object" },
      });
      expect(
        await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-card", body: { answered: "ok", extra: 1 } }),
      ).toMatchObject({
        status: 400,
        body: { error: "only answered and dismissed may be changed" },
      });
      expect(
        await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-card", body: { answered: 123 } }),
      ).toMatchObject({
        status: 400,
        body: { error: "answered must be a string" },
      });
      expect(
        await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-card", body: { dismissed: "yes" } }),
      ).toMatchObject({
        status: 400,
        body: { error: "dismissed must be true or false" },
      });
    });

    it("returns 404 when the card is missing and 409 for approval request cards", async () => {
      const { deps, messagesByThread } = makeDeps();
      messagesByThread.set("thread-default", [
        cardMessage("msg-approval", { title: "Approve?", subtitle: "", options: [], requestId: "req-1" }),
      ]);

      expect(
        await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/missing", body: { dismissed: true } }),
      ).toMatchObject({
        status: 404,
        body: { error: "no such card" },
      });
      expect(
        await invoke(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-approval", body: { answered: "allow" } }),
      ).toMatchObject({
        status: 409,
        body: { error: "request cards must be answered through the approval endpoint" },
      });
    });

    it("enforces cloudCardRefusal for session answers on Cloud home", async () => {
      const cloudText = USER_ERROR["serverError.card.cloudOwnerOnly"];
      const { deps, messagesByThread } = makeDeps({
        cloudHome: true,
        cloudCardRefusal: vi.fn(() => cloudText),
      });
      messagesByThread.set("thread-default", [
        cardMessage("msg-card", { title: "Pick one", subtitle: "", options: [] }),
      ]);

      const result = await invoke(deps, {
        method: "PATCH",
        path: "/api/bots/bot-1/cards/msg-card",
        body: { answered: "yes" },
        auth: GUEST_SESSION_AUTH,
      });

      expect(result.status).toBe(403);
      expect(result.body).toEqual({
        error: cloudText,
        errorKey: "serverError.card.cloudOwnerOnly",
      });
    });
  });

  describe("GET /api/bots/:botId/requests/:sendId", () => {
    it("returns the guarded request snapshot with private no-store cache headers", async () => {
      const { deps, defaultSnapshot } = makeDeps();

      const result = await invoke(deps, {
        method: "GET",
        path: `/api/bots/bot-1/requests/${SEND_ID}?threadId=thread-1`,
      });

      expect(result.passed).toBe(false);
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      expect(result.body).toEqual(defaultSnapshot);
      expect(deps.guardedRequestSnapshot).toHaveBeenCalledWith("bot-1", "thread-1", SEND_ID);
    });

    it("rejects missing or invalid threadId query with 400", async () => {
      const { deps } = makeDeps();

      expect(await invoke(deps, { method: "GET", path: `/api/bots/bot-1/requests/${SEND_ID}` })).toMatchObject({
        status: 400,
        body: { error: "A pinned thread and exact request snapshot are required" },
      });
      expect(
        await invoke(deps, { method: "GET", path: `/api/bots/bot-1/requests/${SEND_ID}?threadId=bad/id` }),
      ).toMatchObject({
        status: 400,
        body: { error: "A pinned thread and exact request snapshot are required" },
      });
    });
  });

  describe("POST /api/bots/:botId/requests/:sendId/interrupt", () => {
    const validBody = {
      threadId: "thread-1",
      messageId: "msg-1",
      expectedActiveLeafId: "leaf-1",
      expectedTurnId: "turn-1",
      expectedExecutionId: "exec-1",
    };

    it("revokes the owner lease, notifies stop hooks, interrupts the thread, and frees idle state", async () => {
      const order: string[] = [];
      const free = vi.fn(() => {
        order.push("free");
      });
      const sender = { name: "Alice", id: "p_1234567890123456789012" };
      const { deps, directRequestOwners } = makeDeps({
        messageSender: vi.fn(() => sender),
        directTurnDispatchClaims: { has: vi.fn(() => true) },
        idleThreads: {
          stopping: vi.fn(() => {
            order.push("stopping");
            return free;
          }),
        },
        interruptDirectThread: vi.fn(async () => {
          order.push("interrupt");
        }),
      });
      const owner: DirectRequestOwner = { messageId: "msg-1" };
      directRequestOwners.set("thread-1", owner);

      const result = await invoke(deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
        body: validBody,
        auth: GUEST_SESSION_AUTH,
      });

      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("private, no-store");
      expect(result.body).toEqual({ ok: true, outcome: "stopped" });
      expect(owner.stopped).toBe(true);
      expect(deps.handoffs.stoppedByPerson).toHaveBeenCalledWith("thread-1");
      expect(deps.personStops.stop).toHaveBeenCalledWith("thread-1", "turn-1", true, sender);
      expect(deps.idleThreads.stopping).toHaveBeenCalledWith("bot-1", "thread-1");
      expect(deps.interruptDirectThread).toHaveBeenCalledWith("bot-1", "thread-1");
      expect(order).toEqual(["stopping", "interrupt", "free"]);
    });

    it("rejects invalid interrupt payloads with 400", async () => {
      const { deps } = makeDeps();

      const result = await invoke(deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
        body: { ...validBody, extra: true },
      });

      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: "A pinned thread and exact request snapshot are required" });
    });

    it("throws a 409 request conflict when the target snapshot no longer matches", async () => {
      const { deps, directRequestOwners } = makeDeps();
      directRequestOwners.set("thread-1", { messageId: "msg-1" });

      await expect(
        invoke(deps, {
          method: "POST",
          path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
          body: { ...validBody, expectedTurnId: "other-turn" },
        }),
      ).rejects.toMatchObject({ status: 409, code: "guarded_request_changed" });
    });

    it("returns 409 guarded_request_untracked when untracked or owner does not match", async () => {
      const { deps, directRequestOwners, defaultSnapshot } = makeDeps();

      expect(
        await invoke(deps, {
          method: "POST",
          path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
          body: validBody,
        }),
      ).toMatchObject({
        status: 409,
        body: {
          error: "This continuation cannot be safely stopped from this interface",
          code: "guarded_request_untracked",
        },
      });

      directRequestOwners.set("thread-1", { messageId: "msg-1" });
      const untracked = makeDeps({
        guardedRequestSnapshot: vi.fn(() => ({ ...defaultSnapshot, phase: "untracked" })),
        directRequestOwners,
      });
      expect(
        await invoke(untracked.deps, {
          method: "POST",
          path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
          body: validBody,
        }),
      ).toMatchObject({
        status: 409,
        body: { code: "guarded_request_untracked" },
      });
    });

    it("throws a 409 conflict when the request has already settled", async () => {
      const { deps, directRequestOwners, defaultSnapshot } = makeDeps({
        guardedRequestSnapshot: vi.fn(() => ({ ...defaultSnapshot, phase: "settled" })),
      });
      directRequestOwners.set("thread-1", { messageId: "msg-1" });

      await expect(
        invoke(deps, {
          method: "POST",
          path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
          body: validBody,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "guarded_request_changed",
        message: "This request has already settled",
      });
    });

    it("returns 403 stop_not_yours when runOwners refuses the caller", async () => {
      const { deps, directRequestOwners } = makeDeps({
        runOwners: { stopRefusal: vi.fn(() => "Only Alice can stop this run.") },
      });
      const owner: DirectRequestOwner = { messageId: "msg-1" };
      directRequestOwners.set("thread-1", owner);

      const result = await invoke(deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${SEND_ID}/interrupt`,
        body: validBody,
        auth: GUEST_SESSION_AUTH,
      });

      expect(result.status).toBe(403);
      expect(result.body).toEqual({
        error: "Only Alice can stop this run.",
        code: "stop_not_yours",
      });
      expect(owner.stopped).toBeUndefined();
      expect(deps.interruptDirectThread).not.toHaveBeenCalled();
    });
  });
});
