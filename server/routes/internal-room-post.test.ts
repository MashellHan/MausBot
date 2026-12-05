import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { HandoffView } from "../coordinator.ts";
import { OUTSIDE_STAYS_HERE } from "../host/outside-lineage.ts";
import type { ApprovalBus } from "../peer-approval.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RoomPostBudget } from "../room-post-budget.ts";
import type { RoutineRun } from "../routines.ts";
import type { BotRecord, GroupRecord, Message, TaskRecord } from "../store.ts";
import {
  createInternalRoomPostRoutes,
  type InternalRoomPostCapability,
  type InternalRoomPostRouteDeps,
} from "./internal-room-post.ts";
import { PASS } from "./table.ts";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "chief-1",
    name: "Chief",
    title: "Chief of Staff",
    color: "#3366ff",
    section: "Engineering",
    chiefOfStaff: true,
    busy: false,
    ...overrides,
  } as unknown as BotRecord;
}

function makeRoom(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "room-1",
    name: "Eng Room",
    section: "Engineering",
    threadId: "room-thread-1",
    cwd: "/workspace/eng",
    memberIds: ["chief-1", "peer-1"],
    ...overrides,
  } as unknown as GroupRecord;
}

function makeAssignment(overrides: Record<string, unknown> = {}) {
  return {
    id: "asgn-1",
    rootId: "root-1",
    assignee: { botId: "peer-1" },
    status: "completed" as const,
    result: "Done.",
    mode: "work" as const,
    reply: "resume" as const,
    createdAt: 1000,
    ...overrides,
  };
}

interface HarnessOptions {
  body?: Record<string, unknown>;
  from?: BotRecord;
  bots?: BotRecord[];
  rooms?: GroupRecord[];
  capability?: Partial<InternalRoomPostCapability>;
  deps?: Partial<InternalRoomPostRouteDeps>;
}

function makeHarness(options: HarnessOptions = {}) {
  const chief = options.from ?? makeBot();
  const peer = makeBot({ id: "peer-1", name: "Peer", title: "Engineer", chiefOfStaff: false, section: "Engineering" });
  const bots = options.bots ?? [chief, peer];
  const rooms = options.rooms ?? [makeRoom()];
  const capability: InternalRoomPostCapability = {
    botId: chief.id,
    threadId: "thread-1",
    generation: "gen-1",
    ...options.capability,
  };
  const roomPostBudgets = new Map<string, RoomPostBudget>();
  const assignment = makeAssignment();
  const rootNode = { id: "root-1", threadId: "thread-1", status: "running" } as unknown as HandoffView;

  const mocks = {
    bot: vi.fn<InternalRoomPostRouteDeps["store"]["bot"]>((id) => bots.find((candidate) => candidate.id === id) ?? null),
    botByThread: vi.fn<InternalRoomPostRouteDeps["store"]["botByThread"]>(() => peer),
    group: vi.fn<InternalRoomPostRouteDeps["store"]["group"]>((id) => rooms.find((candidate) => candidate.id === id)),
    groupByThread: vi.fn<InternalRoomPostRouteDeps["store"]["groupByThread"]>(() => undefined),
    taskByThread: vi.fn<InternalRoomPostRouteDeps["store"]["taskByThread"]>(() => ({ threadId: "peer-thread-1", title: "Deploy" } as unknown as TaskRecord)),
    messagesFor: vi.fn<InternalRoomPostRouteDeps["store"]["messagesFor"]>(() => []),
    appendMessage: vi.fn<InternalRoomPostRouteDeps["store"]["appendMessage"]>(() => ({ id: "msg-1", at: 1 } as unknown as Message)),
    markGroupThreadUnread: vi.fn<InternalRoomPostRouteDeps["store"]["markGroupThreadUnread"]>(() => rooms[0] ?? null),
    node: vi.fn<InternalRoomPostRouteDeps["coordinator"]["node"]>((id) => (id === "root-1" ? rootNode : undefined)),
    status: vi.fn<InternalRoomPostRouteDeps["coordinator"]["status"]>(() => ({
      assignment,
      children: [],
      inbox: [],
    }) as unknown as ReturnType<InternalRoomPostRouteDeps["coordinator"]["status"]>),
    poll: vi.fn<InternalRoomPostRouteDeps["coordinator"]["poll"]>(() => ({ items: [], assignments: [] })),
    outstandingFor: vi.fn<InternalRoomPostRouteDeps["coordinator"]["outstandingFor"]>(() => [rootNode]),
    requireActive: vi.fn<InternalRoomPostRouteDeps["requireActive"]>(),
    connectorThread: vi.fn<InternalRoomPostRouteDeps["connectorThread"]>(() => ({ bot: chief, group: undefined })),
    directChatOf: vi.fn<InternalRoomPostRouteDeps["directChatOf"]>(() => true),
    queuedStatus: vi.fn<InternalRoomPostRouteDeps["queuedStatus"]>(() => "waiting for slot"),
    cloudGuestDriven: vi.fn<InternalRoomPostRouteDeps["cloudGuestDriven"]>(() => false),
    audienceOf: vi.fn<InternalRoomPostRouteDeps["audienceOf"]>(() => "team"),
    personalReaches: vi.fn<InternalRoomPostRouteDeps["personalReach"]["reaches"]>(() => false),
    personalCrossDepartment: vi.fn<InternalRoomPostRouteDeps["personalReach"]["crossDepartment"]>(() => false),
    personalPeers: vi.fn<InternalRoomPostRouteDeps["personalReach"]["peers"]>(() => [peer]),
    reworkRequestKey: vi.fn<InternalRoomPostRouteDeps["reworkRequestKey"]>((threadId) => threadId),
    reworkTake: vi.fn<InternalRoomPostRouteDeps["reworkCap"]["take"]>(() => null),
    handoffCoordinate: vi.fn<InternalRoomPostRouteDeps["handoffFiles"]["coordinate"]>(async (call) => call.send()),
    saveTurnFileForHandoff: vi.fn<InternalRoomPostRouteDeps["saveTurnFileForHandoff"]>(),
    coordinateBots: vi.fn<InternalRoomPostRouteDeps["coordinateBots"]>(async () => ({ status: 200, body: { receipts: [], message: "Sent." } })),
    refusedSettled: vi.fn<InternalRoomPostRouteDeps["refusedHandoffs"]["settled"]>(),
    activeRoutineRunForTurn: vi.fn<InternalRoomPostRouteDeps["activeRoutineRunForTurn"]>(() => null),
    postedElsewhere: vi.fn<InternalRoomPostRouteDeps["automationReports"]["postedElsewhere"]>(),
    keepReply: vi.fn<InternalRoomPostRouteDeps["automationReports"]["keepReply"]>(),
    roomHandoffProblem: vi.fn<InternalRoomPostRouteDeps["roomHandoffProblem"]>(() => undefined),
    teamReadableFrom: vi.fn<InternalRoomPostRouteDeps["teamReadableFrom"]>(() => () => true),
    outsideLineageMayReach: vi.fn<InternalRoomPostRouteDeps["outsideLineageMayReach"]>(() => true),
    isUnattended: vi.fn<InternalRoomPostRouteDeps["isUnattended"]>(() => false),
    retryThread: vi.fn<InternalRoomPostRouteDeps["retryThread"]>(async () => "turn"),
    threadLanguage: vi.fn<InternalRoomPostRouteDeps["threadLanguage"]>(() => "en"),
    roomPostEligibility: vi.fn<InternalRoomPostRouteDeps["roomPostEligibility"]>(() => ({ ok: true })),
    personAskAt: vi.fn<InternalRoomPostRouteDeps["personAskAt"]>(() => undefined),
    lastHumanRoomMessageAt: vi.fn<InternalRoomPostRouteDeps["lastHumanRoomMessageAt"]>(() => undefined),
    peerReviewRequired: vi.fn<InternalRoomPostRouteDeps["peerReviewRequired"]>(() => false),
    detachAudio: vi.fn<() => void>(),
    parkedTurnAudio: vi.fn<InternalRoomPostRouteDeps["parkedTurnAudio"]>(() => ({ audio: [], detach: () => mocks.detachAudio() })),
    requestPeerApproval: vi.fn<NonNullable<InternalRoomPostRouteDeps["requestPeerApproval"]>>(async () => "allow"),
    postToThread: vi.fn<NonNullable<InternalRoomPostRouteDeps["postToThread"]>>(async () => ({ status: 200, body: { ok: true } })),
  };

  const deps: InternalRoomPostRouteDeps = {
    store: {
      bot: mocks.bot,
      bots,
      botByThread: mocks.botByThread,
      group: mocks.group,
      groups: rooms,
      groupByThread: mocks.groupByThread,
      taskByThread: mocks.taskByThread,
      messagesFor: mocks.messagesFor,
      appendMessage: mocks.appendMessage,
      markGroupThreadUnread: mocks.markGroupThreadUnread,
    },
    coordinator: {
      node: mocks.node,
      status: mocks.status,
      poll: mocks.poll,
      outstandingFor: mocks.outstandingFor,
    },
    from: chief,
    capability,
    external: false,
    cloudTeam: false,
    maxRoomPostsPerTurn: 3,
    roomPostMaxChars: 4_000,
    roomPostBudgets,
    approvalBus: {} as unknown as ApprovalBus,
    readBody: vi.fn(async () => options.body ?? {}),
    requireActive: mocks.requireActive,
    connectorThread: mocks.connectorThread,
    directChatOf: mocks.directChatOf,
    queuedStatus: mocks.queuedStatus,
    cloudGuestDriven: mocks.cloudGuestDriven,
    audienceOf: mocks.audienceOf,
    personalReach: {
      reaches: mocks.personalReaches,
      crossDepartment: mocks.personalCrossDepartment,
      peers: mocks.personalPeers,
    },
    reworkRequestKey: mocks.reworkRequestKey,
    reworkCap: { take: mocks.reworkTake },
    handoffFiles: { coordinate: mocks.handoffCoordinate },
    saveTurnFileForHandoff: mocks.saveTurnFileForHandoff,
    coordinateBots: mocks.coordinateBots,
    refusedHandoffs: { settled: mocks.refusedSettled },
    activeRoutineRunForTurn: mocks.activeRoutineRunForTurn,
    automationReports: {
      postedElsewhere: mocks.postedElsewhere,
      keepReply: mocks.keepReply,
    },
    roomHandoffProblem: mocks.roomHandoffProblem,
    teamReadableFrom: mocks.teamReadableFrom,
    outsideLineageMayReach: mocks.outsideLineageMayReach,
    isUnattended: mocks.isUnattended,
    retryThread: mocks.retryThread,
    threadLanguage: mocks.threadLanguage,
    roomPostEligibility: mocks.roomPostEligibility,
    personAskAt: mocks.personAskAt,
    lastHumanRoomMessageAt: mocks.lastHumanRoomMessageAt,
    peerReviewRequired: mocks.peerReviewRequired,
    parkedTurnAudio: mocks.parkedTurnAudio,
    requestPeerApproval: mocks.requestPeerApproval,
    postToThread: mocks.postToThread,
    waitStepMs: 1,
    ...options.deps,
  };

  const handler = createInternalRoomPostRoutes(deps);

  async function call(
    method: string,
    pathWithQuery: string,
  ): Promise<{ result: typeof PASS | void; response: { status: number; body: unknown } | null }> {
    let response: { status: number; body: unknown } | null = null;
    const url = new URL(`http://localhost${pathWithQuery}`);
    const result = await handler({
      req: {} as unknown as IncomingMessage,
      res: {} as unknown as ServerResponse,
      url,
      path: url.pathname,
      method,
      auth: { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth,
      json: (_res, status, body) => {
        response = { status, body };
      },
      readBody: async () => options.body ?? {},
    });
    return { result, response };
  }

  return { call, mocks, deps, capability, chief, peer, rooms, roomPostBudgets };
}

describe("createInternalRoomPostRoutes", () => {
  it("returns PASS for non-matching paths and methods", async () => {
    const { call } = makeHarness();
    expect((await call("POST", "/api/internal/assignment-status")).result).toBe(PASS);
    expect((await call("GET", "/api/internal/coordinate-bots")).result).toBe(PASS);
    expect((await call("POST", "/api/internal/other")).result).toBe(PASS);
  });

  describe("GET /api/internal/assignment-status", () => {
    it("refuses unowned source thread and same-turn assignment checks", async () => {
      const notOwned = makeHarness();
      notOwned.mocks.connectorThread.mockReturnValue(null);
      expect((await notOwned.call("GET", "/api/internal/assignment-status")).response).toEqual({
        status: 403,
        body: { error: "source conversation does not belong to sender" },
      });

      const sameTurn = makeHarness({ capability: { delegatedThisTurn: new Set(["asgn-1"]) } });
      expect((await sameTurn.call("GET", "/api/internal/assignment-status?id=asgn-1")).response).toEqual({
        status: 409,
        body: expect.objectContaining({ sentThisTurn: true, error: expect.stringContaining("handed out during this turn") }),
      });
    });

    it("lists outstanding assignments, returns 404 for unknown id, and polls undelivered inbox for external callers", async () => {
      const list = makeHarness();
      expect((await list.call("GET", "/api/internal/assignment-status")).response).toEqual({
        status: 200,
        body: { outstanding: [expect.objectContaining({ id: "asgn-1", botId: "peer-1", botName: "Peer", status: "completed" })] },
      });

      const missing = makeHarness();
      missing.mocks.status.mockReturnValueOnce(undefined);
      expect((await missing.call("GET", "/api/internal/assignment-status?id=unknown")).response).toEqual({
        status: 404,
        body: { error: "unknown assignment id" },
      });

      const external = makeHarness({ deps: { external: true } });
      external.mocks.status.mockReturnValue({
        assignment: makeAssignment(),
        children: [],
        inbox: [{ ownerBotId: "chief-1", ownerThreadId: "thread-1", ownerRunId: "run-1" }],
      } as unknown as ReturnType<InternalRoomPostRouteDeps["coordinator"]["status"]>);
      const { response } = await external.call("GET", "/api/internal/assignment-status?id=asgn-1");
      expect(external.mocks.poll).toHaveBeenCalledWith({ botId: "chief-1", threadId: "thread-1", runId: "run-1" });
      expect(response).toEqual({
        status: 200,
        body: expect.objectContaining({ assignment: expect.objectContaining({ id: "asgn-1" }) }),
      });
    });
  });

  describe("POST /api/internal/coordinate-bots and /api/internal/post-to-thread", () => {
    it("validates coordinate-bots payloads, enforces rework cap, and notifies refusedHandoffs on completion", async () => {
      const invalid = makeHarness({ body: { botIds: [], message: "" } });
      expect((await invalid.call("POST", "/api/internal/coordinate-bots")).response?.status).toBe(400);

      const reworkBlocked = makeHarness({ body: { botIds: ["peer-1"], message: "Try again", rework: true } });
      reworkBlocked.mocks.reworkTake.mockReturnValueOnce("rework cap reached");
      expect((await reworkBlocked.call("POST", "/api/internal/coordinate-bots")).response).toEqual({
        status: 400,
        body: { error: "rework cap reached" },
      });

      const ok = makeHarness({ body: { botIds: ["peer-1"], message: "Please check" } });
      expect((await ok.call("POST", "/api/internal/coordinate-bots")).response).toEqual({
        status: 200,
        body: { receipts: [], message: "Sent." },
      });
      expect(ok.mocks.coordinateBots).toHaveBeenCalledWith(expect.objectContaining({ botIds: ["peer-1"], message: "Please check" }));
      expect(ok.mocks.refusedSettled).toHaveBeenCalledWith("thread-1", ok.chief, ["peer-1"], 200);
    });

    it("delegates post-to-thread and notifies automationReports when posted", async () => {
      const run = { id: "run-1" } as unknown as RoutineRun;
      const { call, mocks } = makeHarness({ body: { toThreadId: "peer-thread-1", message: "Update" } });
      mocks.activeRoutineRunForTurn.mockReturnValueOnce(run);
      expect((await call("POST", "/api/internal/post-to-thread")).response).toEqual({
        status: 200,
        body: { ok: true },
      });
      expect(mocks.postedElsewhere).toHaveBeenCalledWith(run);
    });
  });

  describe("GET /api/internal/room-targets", () => {
    it("refuses non-member rooms and handoff problems, and returns reachable rooms and peers", async () => {
      const dmRoom = makeRoom({ dm: true });
      const badSource = makeHarness();
      badSource.mocks.groupByThread.mockReturnValueOnce(dmRoom);
      expect((await badSource.call("GET", "/api/internal/room-targets")).response).toEqual({
        status: 403,
        body: { error: "Coordination needs a room you are a member of, or your own conversation." },
      });

      const blocked = makeHarness();
      blocked.mocks.roomHandoffProblem.mockReturnValueOnce("Room setup unfinished");
      expect((await blocked.call("GET", "/api/internal/room-targets")).response).toEqual({
        status: 403,
        body: { error: "Room setup unfinished" },
      });

      const ok = makeHarness();
      expect((await ok.call("GET", "/api/internal/room-targets")).response).toEqual({
        status: 200,
        body: {
          currentRoom: null,
          bots: [{ id: "peer-1", name: "Peer", title: "Engineer", section: "Engineering", busy: false }],
          rooms: [{ id: "room-1", name: "Eng Room", workingFolder: "/workspace/eng", members: [{ id: "peer-1", name: "Peer", title: "Engineer", busy: false }] }],
          note: expect.stringContaining("coordinate_bots files"),
        },
      });
    });
  });

  describe("POST /api/internal/retry-thread", () => {
    it("enforces Chief gate, target validation, room-thread rejection, lineage fence, and handles started/queued/error outcomes", async () => {
      const nonChief = makeHarness({ from: makeBot({ chiefOfStaff: false }), body: { toBotId: "peer-1", toThreadId: "peer-thread-1" } });
      expect((await nonChief.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 403,
        body: { error: "only a Chief of Staff can retry a teammate's thread" },
      });

      const roomThread = makeHarness({ body: { toBotId: "peer-1", toThreadId: "room-thread-1" } });
      roomThread.mocks.groupByThread.mockReturnValueOnce(makeRoom());
      expect((await roomThread.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 400,
        body: { error: "that is a room thread — use coordinate_bots in the room instead" },
      });

      const outside = makeHarness({ body: { toBotId: "peer-1", toThreadId: "peer-thread-1" } });
      outside.mocks.outsideLineageMayReach.mockReturnValueOnce(false);
      expect((await outside.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 403,
        body: { error: OUTSIDE_STAYS_HERE },
      });

      const queued = makeHarness({ body: { toBotId: "peer-1", toThreadId: "peer-thread-1", note: "retry" } });
      queued.mocks.retryThread.mockResolvedValueOnce({ queued: true });
      expect((await queued.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 200,
        body: expect.objectContaining({ queued: true }),
      });

      const started = makeHarness({ body: { toBotId: "peer-1", toThreadId: "peer-thread-1" } });
      started.mocks.retryThread.mockResolvedValueOnce("request");
      expect((await started.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 200,
        body: expect.objectContaining({ started: true }),
      });

      const failed = makeHarness({ body: { toBotId: "peer-1", toThreadId: "peer-thread-1" } });
      failed.mocks.retryThread.mockRejectedValueOnce(new Error("thread is still running"));
      expect((await failed.call("POST", "/api/internal/retry-thread")).response).toEqual({
        status: 409,
        body: { error: "thread is still running" },
      });
    });
  });

  describe("POST /api/internal/post-to-room", () => {
    it("enforces validation, turn cap, same-room guard, eligibility, and peer review denial", async () => {
      const badAttach = makeHarness({ body: { groupId: "room-1", message: "Hi", attachVoiceNote: "yes" } });
      expect((await badAttach.call("POST", "/api/internal/post-to-room")).response).toEqual({
        status: 400,
        body: { error: "attachVoiceNote must be true or false" },
      });

      const run = { id: "run-1" } as unknown as RoutineRun;
      const capped = makeHarness({ body: { groupId: "room-1", message: "Hi" }, capability: { roomPosts: 3 } });
      capped.mocks.activeRoutineRunForTurn.mockReturnValueOnce(run);
      expect((await capped.call("POST", "/api/internal/post-to-room")).response?.status).toBe(429);
      expect(capped.mocks.keepReply).toHaveBeenCalledWith(run);

      const sameRoom = makeHarness({ body: { groupId: "room-1", message: "Hi" } });
      sameRoom.mocks.connectorThread.mockReturnValueOnce({ bot: sameRoom.chief, group: makeRoom() });
      expect((await sameRoom.call("POST", "/api/internal/post-to-room")).response).toEqual({
        status: 409,
        body: { error: "you are already speaking in that room — say it in your reply instead" },
      });

      const peerDenied = makeHarness({ body: { groupId: "room-1", message: "Hi" } });
      peerDenied.mocks.peerReviewRequired.mockReturnValueOnce(true);
      peerDenied.mocks.requestPeerApproval.mockResolvedValueOnce("deny");
      expect((await peerDenied.call("POST", "/api/internal/post-to-room")).response?.status).toBe(200);
      expect(peerDenied.mocks.appendMessage).not.toHaveBeenCalled();
    });

    it("posts to room with optional parked voice note, detaches audio, marks unread, and increments roomPosts", async () => {
      const missingAudio = makeHarness({ body: { groupId: "room-1", message: "Status update", attachVoiceNote: true } });
      expect((await missingAudio.call("POST", "/api/internal/post-to-room")).response).toEqual({
        status: 400,
        body: { error: "no voice note to attach — call send_voice_note in this turn first" },
      });

      const run = { id: "run-2" } as unknown as RoutineRun;
      const ok = makeHarness({ body: { groupId: "room-1", message: "Status update", attachVoiceNote: true } });
      ok.mocks.activeRoutineRunForTurn.mockReturnValueOnce(run);
      ok.mocks.parkedTurnAudio.mockReturnValueOnce({
        audio: [{ kind: "audio", path: "/tmp/voice.ogg", mime: "audio/ogg", text: "hello" }],
        detach: () => ok.mocks.detachAudio(),
      });

      const { response } = await ok.call("POST", "/api/internal/post-to-room");
      expect(response).toEqual({
        status: 201,
        body: { ok: true, messageId: "msg-1", roomName: "Eng Room", attachedVoiceNote: true },
      });
      expect(ok.capability.roomPosts).toBe(1);
      expect(ok.mocks.detachAudio).toHaveBeenCalledTimes(1);
      expect(ok.mocks.markGroupThreadUnread).toHaveBeenCalledWith("room-1", "room-thread-1", true);
      expect(ok.mocks.postedElsewhere).toHaveBeenCalledWith(run);
    });
  });
});
