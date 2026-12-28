import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { BotFrameForm } from "../host/bot-frames.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { EventWriter } from "./event-feed.ts";
import { PASS } from "./pass.ts";
import { createTeamMapEventsRoutes, type BufferedEventFrame, type EventFeedClient } from "./team-map-events.ts";

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

interface FakeClient extends EventFeedClient {
  sessionId?: string;
  screens: boolean;
  frames: BotFrameForm;
  compact: boolean;
  appWindow: boolean;
}

interface FakeBuffered extends BufferedEventFrame {
  payload: string | null;
}

function makeReq(headers: Record<string, string | undefined> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function makeDeps(overrides: Partial<Parameters<typeof createTeamMapEventsRoutes<{ kind: string }, FakeClient, FakeBuffered>>[0]> = {}) {
  const sseClients = new Set<FakeClient>();
  const clearFocusedThread = vi.fn();
  const bufferedItems: FakeBuffered[] = [
    { seq: 2, kind: "bot", payload: '{"kind":"bot","seq":2}' },
    { seq: 3, kind: "secret", payload: null },
    { seq: 4, kind: "message", payload: '{"kind":"message","seq":4}' },
  ];
  let subscribeFn: ((writer: EventWriter) => void) | undefined;
  let onCloseFn: (() => void) | undefined;

  const deps: Parameters<typeof createTeamMapEventsRoutes<{ kind: string }, FakeClient, FakeBuffered>>[0] = {
    store: {
      bots: [
        { id: "bot-a" },
        { id: "bot-b" },
        { id: "bot-hidden", hidden: true },
        { id: "bot-restricted" },
      ],
      groups: [
        { id: "dm-1", dm: true, memberIds: ["bot-a", "bot-b"], threadId: "t-dm-1", createdAt: 100 },
        { id: "dm-2", dm: true, memberIds: ["bot-b", "bot-a"], threadId: "t-dm-2", createdAt: 300 },
        { id: "dm-hidden", dm: true, memberIds: ["bot-a", "bot-hidden"], threadId: "t-dm-h", createdAt: 999 },
        { id: "room-1", dm: false, memberIds: ["bot-a", "bot-b"], threadId: "t-room", createdAt: 500 },
      ],
    },
    viewerFor: () => ({ kind: "all" }),
    visibleTo: () => ({
      bot: (id) => id !== "bot-restricted",
      group: (id) => id !== "g-hidden",
    }),
    lastRowAt: (threadId) => (threadId === "t-dm-1" ? 450 : undefined),
    liveEdges: () => [
      { sourceBotId: "bot-a", targetBotId: "bot-b", state: "running", id: "edge-1" },
      { sourceBotId: "bot-b", targetBotId: "bot-a", groupId: "g-ok", state: "queued", id: "edge-2" },
      { sourceBotId: "bot-a", targetBotId: "bot-b", groupId: "g-hidden", state: "queued", id: "edge-hidden-group" },
      { sourceBotId: "bot-a", targetBotId: "bot-restricted", state: "running", id: "edge-restricted" },
    ],
    phoneKey: () => undefined,
    focusKeyForAuth: () => "focus-1",
    openEventFeed: (_req, _res, _auth, subscribe, onClose) => {
      subscribeFn = subscribe;
      onCloseFn = onClose;
    },
    buildClient: ({ writer, focusKey, sessionId, screens, frames, compact, appWindow }) => ({
      ...writer,
      focusKey,
      sessionId,
      screens,
      frames,
      compact,
      appWindow,
    }),
    streamId: "abc12345",
    lastSeq: () => 4,
    audienceChangedAt: () => 0,
    cursorSeq: (raw) => {
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (!value) return null;
      const [stream, seq] = value.split(":");
      return stream === "abc12345" ? Number(seq) : null;
    },
    replayBuffer: {
      covers: (since, lastSeq) => since >= 1 && lastSeq >= since,
      [Symbol.iterator]: () => bufferedItems[Symbol.iterator](),
    },
    botFramesResumable: () => true,
    streamJson: (_client, buffered) => buffered.payload,
    sseClients,
    clearFocusedThread,
    ...overrides,
  };

  return {
    deps,
    sseClients,
    clearFocusedThread,
    triggerSubscribe: (writer: EventWriter) => subscribeFn?.(writer),
    triggerClose: () => onCloseFn?.(),
  };
}

describe("createTeamMapEventsRoutes", () => {
  it("passes through unrelated routes", async () => {
    const { deps } = makeDeps();
    const handler = createTeamMapEventsRoutes(deps);
    const json = vi.fn();
    const result = await handler({
      req: makeReq(),
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/other"),
      path: "/api/other",
      method: "GET",
      auth: LOOPBACK_AUTH,
      json,
      readBody: vi.fn(),
    });
    expect(result).toBe(PASS);
    expect(json).not.toHaveBeenCalled();
  });

  it("projects visible DM collaborations sorted by last activity and filters live handoff edges", async () => {
    const { deps } = makeDeps();
    const handler = createTeamMapEventsRoutes(deps);
    const json = vi.fn();
    const result = await handler({
      req: makeReq(),
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/team-map"),
      path: "/api/team-map",
      method: "GET",
      auth: LOOPBACK_AUTH,
      json,
      readBody: vi.fn(),
    });
    expect(result).toBeUndefined();
    expect(json).toHaveBeenCalledWith(expect.anything(), 200, {
      collaborations: [
        { groupId: "dm-1", botIds: ["bot-a", "bot-b"], lastAt: 450 },
        { groupId: "dm-2", botIds: ["bot-b", "bot-a"], lastAt: 300 },
      ],
      queued: [{ sourceBotId: "bot-b", targetBotId: "bot-a", groupId: "g-ok", id: "edge-2" }],
      running: [{ sourceBotId: "bot-a", targetBotId: "bot-b", id: "edge-1" }],
    });
  });

  it("resumes SSE event streams from Last-Event-ID, replays non-null buffered frames, and clears focus on last disconnect", async () => {
    const { deps, sseClients, clearFocusedThread, triggerSubscribe, triggerClose } = makeDeps();
    const handler = createTeamMapEventsRoutes(deps);
    const send = vi.fn().mockReturnValue(true);
    const close = vi.fn();

    await handler({
      req: makeReq({ "last-event-id": "abc12345:2" }),
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/events?screens=off&frames=thread&window=1&compact=1"),
      path: "/api/events",
      method: "GET",
      auth: LOOPBACK_AUTH,
      json: vi.fn(),
      readBody: vi.fn(),
    });

    triggerSubscribe({ send, close });
    expect(send).toHaveBeenNthCalledWith(
      1,
      "hello",
      JSON.stringify({ kind: "hello", cursor: "abc12345:4", resumed: true }),
    );
    expect(send).toHaveBeenNthCalledWith(2, "message", '{"kind":"message","seq":4}', "abc12345:4");
    expect(send).toHaveBeenCalledTimes(2);
    expect(sseClients.size).toBe(1);
    const [client] = [...sseClients];
    expect(client.screens).toBe(false);
    expect(client.frames).toBe("thread");
    expect(client.compact).toBe(true);
    expect(client.appWindow).toBe(true);

    triggerClose();
    expect(sseClients.size).toBe(0);
    expect(clearFocusedThread).toHaveBeenCalledWith("focus-1");
  });

  it("disables resume for members when audience changed after cursor and skips adding client if hello send fails", async () => {
    const { deps, sseClients, triggerSubscribe } = makeDeps({
      viewerFor: () => ({ kind: "member" }),
      audienceChangedAt: () => 3,
    });
    const handler = createTeamMapEventsRoutes(deps);
    const send = vi.fn().mockReturnValue(false);

    await handler({
      req: makeReq(),
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/events?since=abc12345:2"),
      path: "/api/events",
      method: "GET",
      auth: LOOPBACK_AUTH,
      json: vi.fn(),
      readBody: vi.fn(),
    });

    triggerSubscribe({ send, close: vi.fn() });
    expect(send).toHaveBeenCalledWith(
      "hello",
      JSON.stringify({ kind: "hello", cursor: "abc12345:4", resumed: false }),
    );
    expect(sseClients.size).toBe(0);
  });

  it("keeps focused thread when another SSE client shares the same focusKey", async () => {
    const { deps, sseClients, clearFocusedThread, triggerSubscribe, triggerClose } = makeDeps();
    sseClients.add({
      send: () => true,
      close: () => {},
      focusKey: "focus-1",
      screens: true,
      frames: "whole",
      compact: false,
      appWindow: false,
    });
    const handler = createTeamMapEventsRoutes(deps);

    await handler({
      req: makeReq(),
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/events"),
      path: "/api/events",
      method: "GET",
      auth: LOOPBACK_AUTH,
      json: vi.fn(),
      readBody: vi.fn(),
    });

    triggerSubscribe({ send: vi.fn().mockReturnValue(true), close: vi.fn() });
    expect(sseClients.size).toBe(2);

    triggerClose();
    expect(sseClients.size).toBe(1);
    expect(clearFocusedThread).not.toHaveBeenCalled();
  });
});
