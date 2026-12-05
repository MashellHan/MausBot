import { readMessageText, recallMessages, recentMessages, type RecallHit, type RecallRange } from "../message-db.ts";
import { claimRecallCrossings, recallCrossingLabel } from "../recall-disclosure.ts";
import { parseSince, parseUntil } from "../recent-work.ts";
import type { BotRecord, GroupRecord, MausColor, TaskRecord } from "../store.ts";
import { searchMemoryFiles } from "../workspace.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SESSION_READ_MAX_CHARS = 8_000;

export type RecallMessageText = ReturnType<typeof readMessageText>;

export interface InternalRecallThreads {
  roomByThread: Map<string, GroupRecord>;
  ownThreads: string[];
}

export interface InternalRecallRoutesDeps {
  fromThreadId: () => string;
  bot: (botId: string) => BotRecord | null | undefined;
  ownsThread: (botId: string, threadId: string) => boolean;
  groupByThread: (threadId: string) => GroupRecord | null | undefined;
  taskByThread: (botId: string, threadId: string) => TaskRecord | null | undefined;
  recallThreads: (bot: BotRecord) => InternalRecallThreads;
  memoryIds: (botId: string, threadId: string) => readonly string[];
  searchTeamMemory: (section: string | undefined, query: string, limit: number, range?: RecallRange) => unknown[];
  threadLanguage: (threadId: string) => string | undefined;
  appendActivity: (
    roomThreadId: string,
    message: {
      role: "bot";
      kind: "activity";
      from: { botId: string; name: string; color: MausColor };
      tool: { name: string; ok: true };
    },
  ) => void;
  now?: () => number;
  searchMemory?: (id: string, query: string, limit: number) => unknown[];
  recallMessages?: (query: string, threadIds: readonly string[], limit: number, range?: RecallRange) => RecallHit[];
  recentMessages?: (threadIds: readonly string[], range: RecallRange, limit: number) => RecallHit[];
  readMessageText?: (threadId: string, messageId: string) => RecallMessageText;
  claimCrossings?: typeof claimRecallCrossings;
  crossingLabel?: typeof recallCrossingLabel;
}

export function createInternalRecallRoutes(deps: InternalRecallRoutesDeps): RouteHandler {
  const now = deps.now ?? Date.now;
  const searchMemory = deps.searchMemory ?? searchMemoryFiles;
  const recall = deps.recallMessages ?? recallMessages;
  const recent = deps.recentMessages ?? recentMessages;
  const readText = deps.readMessageText ?? readMessageText;
  const claimCrossings = deps.claimCrossings ?? claimRecallCrossings;
  const crossingLabel = deps.crossingLabel ?? recallCrossingLabel;

  const discloseRecall = (bot: BotRecord, roomThreadId: string, sourceThreadIds: readonly string[]): void => {
    const crossing = claimCrossings(roomThreadId, sourceThreadIds);
    if (!crossing.count) return;
    deps.appendActivity(roomThreadId, {
      role: "bot",
      kind: "activity",
      from: { botId: bot.id, name: bot.name, color: bot.color },
      tool: { name: crossingLabel(bot.name, crossing.count, deps.threadLanguage(roomThreadId)), ok: true },
    });
  };

  return async ({ res, url, path, method, json }) => {
    // session_search searches the calling bot's own threads only: search across bots would be an isolation change.
    if (method === "GET" && path === "/api/internal/session-search") {
      const fromBotId = String(url.searchParams.get("fromBotId") ?? "");
      const from = deps.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = deps.fromThreadId();
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const q = String(url.searchParams.get("q") ?? "").trim();
      const timestamp = now();
      const sinceRaw = url.searchParams.get("since");
      const untilRaw = url.searchParams.get("until");
      const since = sinceRaw ? parseSince(sinceRaw, timestamp) : null;
      const until = untilRaw ? parseUntil(untilRaw, timestamp) : null;
      if (sinceRaw && since === null) return json(res, 400, { error: "since must be a date, or a span like 24h, 3d, today, yesterday" });
      if (untilRaw && until === null) return json(res, 400, { error: "until must be a date, or a span like 24h, 3d, today, yesterday" });
      if (!q && since === null) return json(res, 400, { error: "q or since is required" });
      const range = since !== null || until !== null
        ? { ...(since !== null ? { since } : {}), ...(until !== null ? { until } : {}) }
        : undefined;
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 25) : 12;
      const scope = url.searchParams.get("scope") ?? "all";
      if (scope !== "all" && scope !== "conversations" && scope !== "memory" && scope !== "team") {
        return json(res, 400, { error: "scope must be all, conversations, memory, or team" });
      }
      const memoryHits = scope === "conversations" || scope === "team" || !q || from.memoryEnabled === false
        ? []
        : deps.memoryIds(from.id, fromThreadId).flatMap((id) => searchMemory(id, q, limit)).slice(0, limit);
      if (scope === "memory" || scope === "team") {
        return json(res, 200, {
          hits: [],
          memoryHits,
          teamHits: scope === "team" ? deps.searchTeamMemory(from.section, q, limit, range) : [],
        });
      }
      const { roomByThread, ownThreads } = deps.recallThreads(from);
      const inRoom = Boolean(deps.groupByThread(fromThreadId));
      const found = q ? recall(q, ownThreads, limit, range) : recent(ownThreads, range ?? {}, limit);
      const hits = found.map((hit) => {
        const room = roomByThread.get(hit.threadId);
        return {
          ...hit,
          task: room
            ? (room.tasks ?? []).find((task) => task.threadId === hit.threadId)?.title
            : deps.taskByThread(from.id, hit.threadId)?.title,
          ...(room ? { room: room.name } : {}),
          current: hit.threadId === fromThreadId,
          crossed: inRoom && !room && hit.threadId !== fromThreadId,
        };
      });
      if (inRoom) {
        discloseRecall(from, fromThreadId, hits.filter((hit) => hit.crossed).map((hit) => hit.threadId));
      }
      return json(res, 200, {
        hits,
        memoryHits,
        teamHits: scope === "conversations" ? [] : deps.searchTeamMemory(from.section, q, limit, range),
      });
    }

    // Reading one message: an id from another bot's thread reads as missing, not forbidden, so the id space leaks nothing.
    if (method === "GET" && path === "/api/internal/session-read") {
      const fromBotId = String(url.searchParams.get("fromBotId") ?? "");
      const from = deps.bot(fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const fromThreadId = deps.fromThreadId();
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      const threadId = String(url.searchParams.get("threadId") ?? "").trim();
      const messageId = String(url.searchParams.get("messageId") ?? "").trim();
      if (!threadId || !messageId) return json(res, 400, { error: "threadId and messageId are required" });
      const threads = deps.recallThreads(from);
      const own = threads.ownThreads.includes(threadId);
      const message = own ? readText(threadId, messageId) : null;
      if (!message) return json(res, 404, { error: "no such message in your conversations" });
      const readInRoom = Boolean(deps.groupByThread(fromThreadId));
      const readCrossed = readInRoom && threadId !== fromThreadId && !threads.roomByThread.has(threadId);
      if (readCrossed) discloseRecall(from, fromThreadId, [threadId]);
      return json(res, 200, {
        ...message,
        crossed: readCrossed,
        text: message.text.length > SESSION_READ_MAX_CHARS ? `${message.text.slice(0, SESSION_READ_MAX_CHARS)}…` : message.text,
        task: deps.taskByThread(from.id, threadId)?.title,
      });
    }

    return PASS;
  };
}
