import { z } from "zod";
import type { CardAnswerer, ResolvedSender, WireMessage } from "../../shared/wire.ts";
import { assertRequestTarget, requestConflict } from "../guarded-requests.ts";
import type { Actor } from "../host/run-owner.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Message, Store } from "../store.ts";
import { refusalText } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface GuardedRequestSnapshot {
  messageId: string;
  activeLeafId: string | null;
  phase: string;
  activeTurnId: string | null;
  executionId: string | null;
  messages: WireMessage[];
}

export interface DirectRequestOwner {
  messageId?: string;
  stopped?: boolean;
}

export interface BotCardsRequestsRouteDeps {
  store: Pick<Store, "messagesFor" | "patchMessage">;
  requestedTaskBot(botId: string, rawThreadId: unknown): { threadId: string };
  cloudHome: boolean;
  cloudCardRefusal(auth: RequestAuth & { kind: "session" }): string | null;
  cardAnswererFor(auth: RequestAuth): CardAnswerer;
  guardedRequestSnapshot(botId: string, threadId: string, sendId: string): GuardedRequestSnapshot;
  directRequestOwners: Pick<Map<string, DirectRequestOwner>, "get">;
  runOwners: { stopRefusal(threadId: string, by: Actor): string | null };
  runActor(auth: RequestAuth): Actor;
  handoffs: { stoppedByPerson(threadId: string): void };
  personStops: { stop(threadId: string, turnId: string | undefined, dispatching: boolean, by?: ResolvedSender): void };
  liveTurns: { running(threadId: string): string | undefined };
  directTurnDispatchClaims: { has(threadId: string): boolean };
  messageSender(auth: RequestAuth): ResolvedSender | undefined;
  idleThreads: { stopping(botId: string, threadId: string): () => void };
  interruptDirectThread(botId: string, threadId: string): Promise<void>;
}

const BOT_CARD_PATH = /^\/api\/bots\/([\w-]+)\/cards\/([\w-]+)$/;
const BOT_REQUEST_PATH = /^\/api\/bots\/([\w-]+)\/requests\/([A-Za-z0-9_-]{16,80})(\/interrupt)?$/;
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
    const cardMatch = path.match(BOT_CARD_PATH);
    if (cardMatch && method === "PATCH") {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const record = body as Record<string, unknown>;
      const bot = deps.requestedTaskBot(cardMatch[1]!, record.threadId);
      const existing = deps.store.messagesFor(bot.threadId).find((msg: Message) => msg.id === cardMatch[2]);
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
      const patched = deps.store.patchMessage(bot.threadId, cardMatch[2]!, {
        card: {
          ...existing.card,
          ...(record.answered !== undefined ? { answered: record.answered } : {}),
          ...(record.dismissed !== undefined ? { dismissed: record.dismissed } : {}),
          ...(record.answered !== undefined ? { answeredBy: deps.cardAnswererFor(auth) } : {}),
        },
      });
      return json(res, 200, { message: patched });
    }

    const requestMatch = path.match(BOT_REQUEST_PATH);
    if (requestMatch && ((method === "GET" && !requestMatch[3]) || (method === "POST" && requestMatch[3]))) {
      const body = method === "GET" ? { threadId: url.searchParams.get("threadId") } : await readBody(req);
      if (method === "GET") {
        const parsed = GET_REQUEST_SCHEMA.safeParse(body);
        if (!parsed.success) return json(res, 400, { error: "A pinned thread and exact request snapshot are required" });
        const snapshot = deps.guardedRequestSnapshot(requestMatch[1]!, parsed.data.threadId, requestMatch[2]!);
        res.setHeader("cache-control", "private, no-store");
        return json(res, 200, snapshot);
      }
      const parsed = INTERRUPT_REQUEST_SCHEMA.safeParse(body);
      if (!parsed.success) return json(res, 400, { error: "A pinned thread and exact request snapshot are required" });
      const threadId = parsed.data.threadId;
      const snapshot = deps.guardedRequestSnapshot(requestMatch[1]!, threadId, requestMatch[2]!);
      res.setHeader("cache-control", "private, no-store");
      assertRequestTarget(snapshot, parsed.data);
      const owner = deps.directRequestOwners.get(threadId);
      if (snapshot.phase === "untracked" || !owner || owner.messageId !== snapshot.messageId) {
        return json(res, 409, { error: "This continuation cannot be safely stopped from this interface", code: "guarded_request_untracked" });
      }
      if (snapshot.phase === "settled") throw requestConflict("This request has already settled");
      const notYours = deps.runOwners.stopRefusal(threadId, deps.runActor(auth));
      if (notYours) return json(res, 403, { error: notYours, code: "stop_not_yours" });
      // No await between comparing the exact lease and revoking it.
      owner.stopped = true;
      deps.handoffs.stoppedByPerson(threadId);
      deps.personStops.stop(threadId, deps.liveTurns.running(threadId), deps.directTurnDispatchClaims.has(threadId), deps.messageSender(auth));
      const free = deps.idleThreads.stopping(requestMatch[1]!, threadId);
      await deps.interruptDirectThread(requestMatch[1]!, threadId);
      free();
      return json(res, 200, { ok: true, outcome: "stopped" });
    }

    return PASS;
  };
}
