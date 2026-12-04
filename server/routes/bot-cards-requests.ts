import { z } from "zod";
import { assertRequestTarget, requestConflict } from "../guarded-requests.ts";
import type { RequestAuth } from "../request-auth.ts";
import { refusalText, type UserError } from "../user-errors.ts";
import type { CardAnswerer, WireMessage } from "../../shared/wire.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface GuardedRequestSnapshot {
  messageId: string;
  activeLeafId: string | null;
  phase: string;
  activeTurnId: string | null;
  executionId: string | null;
  messages: unknown[];
}

export interface DirectRequestOwner {
  messageId?: string;
  stopped?: boolean;
}

export interface BotCardsRequestsRouteDeps {
  cloudHome: boolean;
  requestedTaskBot: (botId: string, threadId: unknown) => { threadId: string };
  messagesFor: (threadId: string) => WireMessage[];
  patchMessage: (threadId: string, messageId: string, patch: { card: NonNullable<WireMessage["card"]> }) => WireMessage | null | undefined;
  cloudCardRefusal: (auth: Extract<RequestAuth, { kind: "session" }>) => string | UserError | null;
  cardAnswererFor: (auth: RequestAuth) => CardAnswerer | undefined;
  guardedRequestSnapshot: (botId: string, threadId: string, sendId: string) => GuardedRequestSnapshot;
  directRequestOwner: (threadId: string) => DirectRequestOwner | undefined;
  stopRefusal: (threadId: string, auth: RequestAuth) => string | null;
  onStopRequest: (botId: string, threadId: string, auth: RequestAuth) => Promise<void>;
}

const CARD_PATH = /^\/api\/bots\/([\w-]+)\/cards\/([\w-]+)$/;
const REQUEST_PATH = /^\/api\/bots\/([\w-]+)\/requests\/([A-Za-z0-9_-]{16,80})(\/interrupt)?$/;

const ID_SCHEMA = z.string().regex(/^[\w-]+$/);
const GET_REQUEST_SCHEMA = z.object({ threadId: ID_SCHEMA }).strict();
const INTERRUPT_REQUEST_SCHEMA = z.object({
  threadId: ID_SCHEMA,
  messageId: ID_SCHEMA,
  expectedActiveLeafId: ID_SCHEMA.nullable(),
  expectedTurnId: z.string().min(1).max(200).nullable(),
  expectedExecutionId: ID_SCHEMA.nullable(),
}).strict();

export function createBotCardsRequestsRoutes(deps: BotCardsRequestsRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const cardMatch = path.match(CARD_PATH);
    if (cardMatch && method === "PATCH") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const record = body as Record<string, unknown>;
      const bot = deps.requestedTaskBot(cardMatch[1], record.threadId);
      const existing = deps.messagesFor(bot.threadId).find((msg) => msg.id === cardMatch[2]);
      if (!existing?.card) return json(res, 404, { error: "no such card" });
      if (existing.card.requestId) {
        return json(res, 409, { error: "request cards must be answered through the approval endpoint" });
      }
      const cloudRefusal = deps.cloudHome && record.answered !== undefined && auth.kind === "session" ? deps.cloudCardRefusal(auth) : null;
      if (cloudRefusal) return json(res, 403, refusalText(cloudRefusal));
      if (Object.keys(record).some((key) => key !== "answered" && key !== "dismissed" && key !== "threadId")) {
        return json(res, 400, { error: "only answered and dismissed may be changed" });
      }
      if (record.answered !== undefined && typeof record.answered !== "string") {
        return json(res, 400, { error: "answered must be a string" });
      }
      if (record.dismissed !== undefined && typeof record.dismissed !== "boolean") {
        return json(res, 400, { error: "dismissed must be true or false" });
      }
      const patched = deps.patchMessage(bot.threadId, cardMatch[2], {
        card: {
          ...existing.card,
          ...(record.answered !== undefined ? { answered: record.answered } : {}),
          ...(record.dismissed !== undefined ? { dismissed: record.dismissed } : {}),
          ...(record.answered !== undefined ? { answeredBy: deps.cardAnswererFor(auth) } : {}),
        },
      });
      return json(res, 200, { message: patched });
    }

    const requestMatch = path.match(REQUEST_PATH);
    if (requestMatch && ((method === "GET" && !requestMatch[3]) || (method === "POST" && requestMatch[3]))) {
      const body = method === "GET" ? { threadId: url.searchParams.get("threadId") } : await readBody(req);
      const parsed = (method === "GET" ? GET_REQUEST_SCHEMA : INTERRUPT_REQUEST_SCHEMA).safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "A pinned thread and exact request snapshot are required" });
      const threadId = parsed.data.threadId;
      const snapshot = deps.guardedRequestSnapshot(requestMatch[1], threadId, requestMatch[2]);
      res.setHeader("cache-control", "private, no-store");
      if (method === "GET") return json(res, 200, snapshot);
      const interruptData = parsed.data as z.infer<typeof INTERRUPT_REQUEST_SCHEMA>;
      assertRequestTarget(snapshot, interruptData);
      const owner = deps.directRequestOwner(threadId);
      if (snapshot.phase === "untracked" || !owner || owner.messageId !== snapshot.messageId) {
        return json(res, 409, { error: "This continuation cannot be safely stopped from this interface", code: "guarded_request_untracked" });
      }
      if (snapshot.phase === "settled") throw requestConflict("This request has already settled");
      const notYours = deps.stopRefusal(threadId, auth);
      if (notYours) return json(res, 403, { error: notYours, code: "stop_not_yours" });
      // No await between comparing the exact lease and revoking it.
      owner.stopped = true;
      await deps.onStopRequest(requestMatch[1], threadId, auth);
      return json(res, 200, { ok: true, outcome: "stopped" });
    }

    return PASS;
  };
}
