import type { IncomingMessage, ServerResponse } from "node:http";

import type { BotFrameForm } from "../host/bot-frames.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { EventWriter } from "./event-feed.ts";
import { PASS, type RouteHandler } from "./pass.ts";
import type { ServerFrame } from "../../shared/wire.ts";

export interface TeamMapEdge {
  sourceBotId: string;
  targetBotId: string;
  groupId?: string;
  state: "queued" | "running";
}

export interface TeamMapBot {
  id: string;
  hidden?: boolean;
}

export interface TeamMapGroup {
  id: string;
  dm?: boolean;
  memberIds: readonly string[];
  threadId: string;
  createdAt: number;
}

export interface TeamMapViewer {
  kind: string;
}

export interface TeamMapVisibility {
  bot(id: string): boolean;
  group(id: string): boolean;
}

export interface EventFeedClient {
  send(kind: string, json: string, id?: string): boolean;
  close(): void;
  focusKey?: string;
}

export interface BufferedEventFrame {
  seq: number;
  kind: string;
}

export interface TeamMapEventsRouteDeps<
  TViewer extends TeamMapViewer,
  TClient extends EventFeedClient,
  TBuffered extends BufferedEventFrame,
  TEdge extends TeamMapEdge = TeamMapEdge,
> {
  store: {
    readonly bots: readonly TeamMapBot[];
    readonly groups: readonly TeamMapGroup[];
  };
  viewerFor(auth: RequestAuth): TViewer;
  visibleTo(viewer: TViewer): TeamMapVisibility;
  lastRowAt(threadId: string): number | undefined;
  liveEdges(): readonly TEdge[];
  phoneKey(auth: RequestAuth): string | null | undefined;
  focusKeyForAuth(auth: RequestAuth): string | null | undefined;
  openEventFeed(
    req: IncomingMessage,
    res: ServerResponse,
    auth: RequestAuth,
    subscribe: (writer: EventWriter) => void,
    onClose: () => void,
  ): void;
  buildClient(input: {
    writer: EventWriter;
    auth: RequestAuth;
    viewer: TViewer;
    pushKey: string | undefined;
    focusKey: string | undefined;
    sessionId: string | undefined;
    screens: boolean;
    frames: BotFrameForm;
    compact: boolean;
    appWindow: boolean;
  }): TClient;
  streamId: string;
  lastSeq(): number;
  audienceChangedAt(): number;
  cursorSeq(raw: string | string[] | undefined): number | null;
  replayBuffer: {
    covers(since: number, lastSeq: number): boolean;
    [Symbol.iterator](): Iterator<TBuffered>;
  };
  botFramesResumable(since: number, client: TClient): boolean;
  botFramesClosed?(client: TClient): void;
  streamJson(client: TClient, buffered: TBuffered): string | null;
  sseClients: Set<TClient>;
  clearFocusedThread(focusKey: string): void;
}

export function createTeamMapEventsRoutes<
  TViewer extends TeamMapViewer,
  TClient extends EventFeedClient,
  TBuffered extends BufferedEventFrame,
  TEdge extends TeamMapEdge = TeamMapEdge,
>(deps: TeamMapEventsRouteDeps<TViewer, TClient, TBuffered, TEdge>): RouteHandler {
  return async ({ req, res, url, path, method, auth, json }) => {
    // Prompts and replies never leave their transcripts: this projection carries only ids, relationships, labels and timestamps.
    if (method === "GET" && path === "/api/team-map") {
      const visible = deps.visibleTo(deps.viewerFor(auth));
      const mapped = new Set(
        deps.store.bots
          .filter((bot) => !bot.hidden && visible.bot(bot.id))
          .map((bot) => bot.id),
      );
      const collaborations = deps.store.groups
        .filter(
          (group) =>
            group.dm === true &&
            group.memberIds.length === 2 &&
            group.memberIds.every((botId) => mapped.has(botId)),
        )
        .map((group) => ({
          groupId: group.id,
          botIds: [group.memberIds[0], group.memberIds[1]] as [string, string],
          lastAt: deps.lastRowAt(group.threadId) ?? group.createdAt,
        }))
        .sort((a, b) => b.lastAt - a.lastAt);
      const handoffs = deps.liveEdges().filter(
        (edge) =>
          mapped.has(edge.sourceBotId) &&
          mapped.has(edge.targetBotId) &&
          (!edge.groupId || visible.group(edge.groupId)),
      );
      const links = (state: "queued" | "running") =>
        handoffs.flatMap(({ state: edgeState, ...link }) => (edgeState === state ? [link] : []));
      json(res, 200, {
        collaborations,
        queued: links("queued"),
        running: links("running"),
      });
      return;
    }

    if (method === "GET" && path === "/api/events") {
      const viewer = deps.viewerFor(auth);
      const pushKey = deps.phoneKey(auth);
      const focusKey = deps.focusKeyForAuth(auth);
      let active: TClient | undefined;
      deps.openEventFeed(
        req,
        res,
        auth,
        (writer) => {
          const client = deps.buildClient({
            writer,
            auth,
            viewer,
            pushKey: pushKey ?? undefined,
            focusKey: focusKey ?? undefined,
            sessionId: auth.kind === "session" ? auth.session.id : undefined,
            screens: url.searchParams.get("screens") !== "off",
            frames: url.searchParams.get("frames") !== "thread" ? "whole" : url.searchParams.get("changes") === "any" ? "any" : "thread",
            compact: url.searchParams.get("compact") === "1",
            appWindow: url.searchParams.get("window") === "1",
          });
          active = client;
          const seq = deps.lastSeq();
          const since =
            deps.cursorSeq(req.headers["last-event-id"]) ??
            deps.cursorSeq(url.searchParams.get("since") ?? undefined);
          const audienceChangedAt = deps.audienceChangedAt();
          const resumed =
            since !== null &&
            since <= seq &&
            deps.replayBuffer.covers(since, seq) &&
            deps.botFramesResumable(since, client) &&
            !(viewer.kind === "member" && audienceChangedAt > 0 && since <= audienceChangedAt);
          if (
            !client.send(
              "hello",
              JSON.stringify({
                kind: "hello",
                cursor: `${deps.streamId}:${seq}`,
                resumed,
              } satisfies ServerFrame),
            )
          ) {
            return;
          }
          if (resumed) {
            for (const buffered of deps.replayBuffer) {
              if (buffered.seq <= since) continue;
              const payload = deps.streamJson(client, buffered);
              if (payload !== null && !client.send(buffered.kind, payload, `${deps.streamId}:${buffered.seq}`)) {
                return;
              }
            }
          }
          deps.sseClients.add(client);
        },
        () => {
          if (active && deps.sseClients.delete(active)) {
            deps.botFramesClosed?.(active);
            if (active.focusKey && ![...deps.sseClients].some((other) => other.focusKey === active!.focusKey)) {
              deps.clearFocusedThread(active.focusKey);
            }
          }
        },
      );
      return;
    }

    return PASS;
  };
}
