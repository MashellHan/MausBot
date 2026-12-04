import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { createBotCardsRequestsRoutes, type BotCardsRequestsRouteDeps, type DirectRequestOwner, type GuardedRequestSnapshot } from "./bot-cards-requests.ts";
import { PASS } from "./pass.ts";

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const SESSION_AUTH: RequestAuth = {
  kind: "session",
  via: "bearer",
  scopes: ["client"],
  session: {
    id: "sess-1",
    tokenHash: "a".repeat(64),
    label: "Phone",
    scopes: ["client"],
    createdAt: 1,
    lastSeenAt: 1,
    expiresAt: Date.now() + 60_000,
  },
};

function makeCardMessage(overrides: Partial<WireMessage> = {}): WireMessage {
  return {
    id: "msg-1",
    role: "bot",
    kind: "card",
    text: "",
    at: 1000,
    card: {
      kind: "question",
      question: "Proceed?",
    },
    ...overrides,
  } as WireMessage;
}

async function callRoute(
  deps: BotCardsRequestsRouteDeps,
  opts: { method: string; path: string; query?: string; body?: unknown; auth?: RequestAuth },
) {
  const handler = createBotCardsRequestsRoutes(deps);
  const headers = new Map<string, string>();
  let status: number | undefined;
  let body: unknown;
  const res = {
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
  } as unknown as ServerResponse;
  const url = new URL(`http://127.0.0.1${opts.path}${opts.query ? `?${opts.query}` : ""}`);
  const result = await handler({
    req: {} as IncomingMessage,
    res,
    url,
    path: opts.path,
    method: opts.method,
    auth: opts.auth ?? LOOPBACK_AUTH,
    json: (_r, code, payload) => {
      status = code;
      body = payload;
    },
    readBody: async () => opts.body as never,
  });
  return { result, status, body, headers };
}

function makeDeps(overrides: Partial<BotCardsRequestsRouteDeps> = {}) {
  const onStopRequest = vi.fn(async () => {});
  const patchMessage = vi.fn((_threadId: string, _messageId: string, patch: { card: NonNullable<WireMessage["card"]> }) => ({
    ...makeCardMessage(),
    card: patch.card,
  }));
  const deps: BotCardsRequestsRouteDeps = {
    cloudHome: false,
    requestedTaskBot: (_botId, threadId) => ({ threadId: typeof threadId === "string" ? threadId : "thread-1" }),
    messagesFor: () => [makeCardMessage()],
    patchMessage,
    cloudCardRefusal: () => null,
    cardAnswererFor: () => ({ name: "Owner" }),
    guardedRequestSnapshot: () => ({
      messageId: "msg-1",
      activeLeafId: "leaf-1",
      phase: "working",
      activeTurnId: "turn-1",
      executionId: "exec-1",
      messages: [],
    }),
    directRequestOwner: () => ({ messageId: "msg-1" }),
    stopRefusal: () => null,
    onStopRequest,
    ...overrides,
  };
  return { deps, onStopRequest, patchMessage };
}

describe("createBotCardsRequestsRoutes", () => {
  it("returns PASS for unmatched paths or methods", async () => {
    const { deps } = makeDeps();
    expect((await callRoute(deps, { method: "GET", path: "/api/bots/bot-1/cards/msg-1" })).result).toBe(PASS);
    expect((await callRoute(deps, { method: "POST", path: "/api/bots/bot-1/requests/1234567890123456" })).result).toBe(PASS);
    expect((await callRoute(deps, { method: "GET", path: "/api/bots/bot-1/requests/1234567890123456/interrupt" })).result).toBe(PASS);
  });

  describe("PATCH /api/bots/:id/cards/:msgId", () => {
    it("validates payload, card existence, requestId lock, cloud refusal, and field types", async () => {
      const { deps } = makeDeps({
        cloudHome: true,
        cloudCardRefusal: () => "guest cannot answer",
      });

      const notObj = await callRoute(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-1", body: ["x"] });
      expect(notObj.status).toBe(400);

      const missing = await callRoute(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/other", body: { answered: "yes" } });
      expect(missing.status).toBe(404);

      const cloudRefused = await callRoute(deps, {
        method: "PATCH",
        path: "/api/bots/bot-1/cards/msg-1",
        body: { answered: "yes" },
        auth: SESSION_AUTH,
      });
      expect(cloudRefused.status).toBe(403);
      expect(cloudRefused.body).toEqual({ error: "guest cannot answer" });

      const extraField = await callRoute(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-1", body: { extra: 1 } });
      expect(extraField.status).toBe(400);

      const badAnswered = await callRoute(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-1", body: { answered: 123 } });
      expect(badAnswered.status).toBe(400);

      const badDismissed = await callRoute(deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-1", body: { dismissed: "no" } });
      expect(badDismissed.status).toBe(400);

      const reqLocked = makeDeps({
        messagesFor: () => [makeCardMessage({ card: { kind: "question", question: "Approve?", requestId: "req-1" } as WireMessage["card"] })],
      });
      const locked = await callRoute(reqLocked.deps, { method: "PATCH", path: "/api/bots/bot-1/cards/msg-1", body: { answered: "yes" } });
      expect(locked.status).toBe(409);
    });

    it("patches answered/dismissed fields and records answeredBy", async () => {
      const { deps, patchMessage } = makeDeps();
      const ok = await callRoute(deps, {
        method: "PATCH",
        path: "/api/bots/bot-1/cards/msg-1",
        body: { threadId: "t-2", answered: "Yes", dismissed: false },
      });
      expect(ok.status).toBe(200);
      expect(patchMessage).toHaveBeenCalledWith("t-2", "msg-1", {
        card: expect.objectContaining({
          answered: "Yes",
          dismissed: false,
          answeredBy: { name: "Owner" },
        }),
      });
    });
  });

  describe("GET / POST /api/bots/:id/requests/:sendId(/interrupt)", () => {
    const sendId = "send_1234567890abcdef";
    const interruptBody = {
      threadId: "thread-1",
      messageId: "msg-1",
      expectedActiveLeafId: "leaf-1",
      expectedTurnId: "turn-1",
      expectedExecutionId: "exec-1",
    };

    it("returns guarded request snapshot with no-store cache-control on GET", async () => {
      const { deps } = makeDeps();
      const bad = await callRoute(deps, { method: "GET", path: `/api/bots/bot-1/requests/${sendId}` });
      expect(bad.status).toBe(400);

      const ok = await callRoute(deps, {
        method: "GET",
        path: `/api/bots/bot-1/requests/${sendId}`,
        query: "threadId=thread-1",
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("private, no-store");
      expect(ok.body).toMatchObject({ messageId: "msg-1", phase: "working" });
    });

    it("enforces untracked, settled, and ownership refusals on POST interrupt", async () => {
      const untracked = makeDeps({
        guardedRequestSnapshot: (): GuardedRequestSnapshot => ({
          messageId: "msg-1",
          activeLeafId: "leaf-1",
          phase: "untracked",
          activeTurnId: "turn-1",
          executionId: "exec-1",
          messages: [],
        }),
      });
      const r1 = await callRoute(untracked.deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${sendId}/interrupt`,
        body: interruptBody,
      });
      expect(r1.status).toBe(409);
      expect(r1.body).toMatchObject({ code: "guarded_request_untracked" });

      const settled = makeDeps({
        guardedRequestSnapshot: (): GuardedRequestSnapshot => ({
          messageId: "msg-1",
          activeLeafId: "leaf-1",
          phase: "settled",
          activeTurnId: "turn-1",
          executionId: "exec-1",
          messages: [],
        }),
      });
      await expect(
        callRoute(settled.deps, {
          method: "POST",
          path: `/api/bots/bot-1/requests/${sendId}/interrupt`,
          body: interruptBody,
        }),
      ).rejects.toMatchObject({ status: 409, code: "guarded_request_changed" });

      const notYours = makeDeps({ stopRefusal: () => "Another person started this turn" });
      const r3 = await callRoute(notYours.deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${sendId}/interrupt`,
        body: interruptBody,
      });
      expect(r3.status).toBe(403);
      expect(r3.body).toEqual({ error: "Another person started this turn", code: "stop_not_yours" });
    });

    it("marks owner stopped synchronously before awaiting onStopRequest", async () => {
      const owner: DirectRequestOwner = { messageId: "msg-1" };
      let stoppedWhenCalled: boolean | undefined;
      const stopSpy = vi.fn(async () => {
        stoppedWhenCalled = owner.stopped;
      });
      const { deps } = makeDeps({
        directRequestOwner: () => owner,
        onStopRequest: stopSpy,
      });
      const ok = await callRoute(deps, {
        method: "POST",
        path: `/api/bots/bot-1/requests/${sendId}/interrupt`,
        body: interruptBody,
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ ok: true, outcome: "stopped" });
      expect(stoppedWhenCalled).toBe(true);
      expect(stopSpy).toHaveBeenCalledWith("bot-1", "thread-1", LOOPBACK_AUTH);
    });
  });
});
