import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { ModelSelection } from "../../shared/wire.ts";
import { OUTSIDE_STAYS_HERE } from "../host/outside-lineage.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, GroupTaskRecord, TaskRecord } from "../store.ts";
import {
  createInternalCreationRoutes,
  MAX_CREATED_BOTS_PER_TURN,
  type InternalCreationCapability,
  type InternalCreationRouteDeps,
} from "./internal-creation.ts";
import { PASS } from "./table.ts";

const DEFAULT_MODEL: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "chief-1",
    name: "Chief",
    title: "Chief of Staff",
    color: "#3366ff",
    section: "Engineering",
    chiefOfStaff: true,
    modelSelection: DEFAULT_MODEL,
    projects: [{ id: "proj-1", name: "Roadmap" }],
    ...overrides,
  } as unknown as BotRecord;
}

function makeRoom(overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id: "room-1",
    name: "Eng Room",
    section: "Engineering",
    threadId: "room-thread-1",
    memberIds: ["chief-1", "peer-1"],
    ...overrides,
  } as unknown as GroupRecord;
}

interface HarnessOptions {
  body?: unknown;
  from?: BotRecord;
  bots?: BotRecord[];
  rooms?: GroupRecord[];
  capability?: Partial<InternalCreationCapability>;
  deps?: Partial<InternalCreationRouteDeps>;
}

function makeHarness(options: HarnessOptions = {}) {
  const chief = options.from ?? makeBot();
  const peer = makeBot({ id: "peer-1", name: "Peer", chiefOfStaff: false, section: "Engineering", projects: [] });
  const bots = options.bots ?? [chief, peer];
  const rooms = options.rooms ?? [makeRoom()];

  const capability: InternalCreationCapability = {
    botId: chief.id,
    threadId: "thread-1",
    generation: "gen-1",
    openedThreads: 0,
    createdBots: 0,
    ...options.capability,
  };

  const createdTask = { threadId: "child-thread-1", title: "Follow up" } as unknown as TaskRecord;
  const createdGroupTask = { threadId: "room-thread-2", title: "Sprint 2" } as unknown as GroupTaskRecord;

  const mocks = {
    bot: vi.fn<InternalCreationRouteDeps["store"]["bot"]>((id) => bots.find((candidate) => candidate.id === id) ?? null),
    group: vi.fn<InternalCreationRouteDeps["store"]["group"]>((id) => rooms.find((candidate) => candidate.id === id)),
    taskByThread: vi.fn<InternalCreationRouteDeps["store"]["taskByThread"]>(() => ({ threadId: "thread-1", title: "Main" } as unknown as TaskRecord)),
    activePath: vi.fn<InternalCreationRouteDeps["store"]["activePath"]>(() => []),
    createTask: vi.fn<InternalCreationRouteDeps["store"]["createTask"]>((_botId, _title, _activate, _projectId, _openedBy, _approval, _model, _cwd, onCreated) => {
      onCreated?.(createdTask);
      return createdTask;
    }),
    createGroupTask: vi.fn<InternalCreationRouteDeps["store"]["createGroupTask"]>(() => createdGroupTask),
    appendMessage: vi.fn<InternalCreationRouteDeps["store"]["appendMessage"]>(() => ({ id: "msg-1", at: 1 } as unknown as ReturnType<InternalCreationRouteDeps["store"]["appendMessage"]>)),
    connectorThread: vi.fn<InternalCreationRouteDeps["connectorThread"]>(() => ({ bot: chief, group: undefined })),
    outsideWorkStaysHere: vi.fn<InternalCreationRouteDeps["outsideWorkStaysHere"]>(() => false),
    checkedModelSelection: vi.fn<InternalCreationRouteDeps["checkedModelSelection"]>((raw) => ({
      ok: true,
      selection: raw as ModelSelection,
    })),
    ownThreadsRefusal: vi.fn<InternalCreationRouteDeps["ownThreads"]["refusal"]>(() => null),
    ownThreadsInherited: vi.fn<InternalCreationRouteDeps["ownThreads"]["inherited"]>(() => ({ approvalMode: "full" })),
    coordinateBots: vi.fn<InternalCreationRouteDeps["coordinateBots"]>(async () => ({
      status: 200,
      body: { receipts: [{ threadId: "report-thread-1", requestId: "req-rb-1" }] },
    })),
    onCreatedSelfTask: vi.fn<InternalCreationRouteDeps["onCreatedSelfTask"]>(),
    threadLanguage: vi.fn<InternalCreationRouteDeps["threadLanguage"]>(() => "en"),
    startOrQueueOpenedThread: vi.fn<InternalCreationRouteDeps["startOrQueueOpenedThread"]>(async () => ({ state: "running" })),
    onSelfThreadOpened: vi.fn<InternalCreationRouteDeps["onSelfThreadOpened"]>(),
    maxConcurrentBotThreads: vi.fn<InternalCreationRouteDeps["maxConcurrentBotThreads"]>(() => 4),
    validateModelProposal: vi.fn<InternalCreationRouteDeps["validateModelProposal"]>(() => null),
    defaultSelection: vi.fn<InternalCreationRouteDeps["defaultSelection"]>(async () => DEFAULT_MODEL),
    hostedAllows: vi.fn<(selection: ModelSelection) => boolean>(() => true),
    hostedError: vi.fn<() => string>(() => "This model is not assigned to this workspace."),
    teamSetupSubmit: vi.fn<InternalCreationRouteDeps["teamSetupRequests"]["submit"]>(async () => ({
      requestId: "req-setup-1",
      messageId: "msg-setup-1",
      title: "Team setup applied",
      summary: "Team setup applied",
      detail: "Add @Helper to the team.",
      applied: true,
      state: "applied" as const,
      appliedBy: "full-access" as const,
      result: {
        state: "applied" as const,
        bots: [{ action: "created" as const, id: "new-bot-1", name: "Helper" }],
        newTeams: [],
      },
    }) as unknown as Awaited<ReturnType<InternalCreationRouteDeps["teamSetupRequests"]["submit"]>>),
    createdPaused: vi.fn<InternalCreationRouteDeps["starterCaps"]["createdPaused"]>(() => null),
    botNameClashWarning: vi.fn<InternalCreationRouteDeps["botNameClash"]["warning"]>(() => null),
    lacksCloudComputer: vi.fn<InternalCreationRouteDeps["lacksCloudComputer"]>(() => false),
    peerReviewRequired: vi.fn<InternalCreationRouteDeps["peerReviewRequired"]>(() => false),
    createChannel: vi.fn<InternalCreationRouteDeps["createChannel"]>(() => makeRoom({ id: "room-new", name: "Launch" })),
    updateChannel: vi.fn<InternalCreationRouteDeps["updateChannel"]>((_id, patch) =>
      makeRoom({
        name: typeof (patch as { name?: unknown }).name === "string" ? (patch as { name: string }).name : "Eng Room",
        memberIds: Array.isArray((patch as { memberIds?: unknown }).memberIds) ? (patch as { memberIds: string[] }).memberIds : ["chief-1", "peer-1"],
      }),
    ),
    roomRoutingDeciderReady: vi.fn<InternalCreationRouteDeps["roomRoutingDeciderReady"]>(() => true),
    cloudGuestDriven: vi.fn<InternalCreationRouteDeps["cloudGuestDriven"]>(() => false),
    submitBulletin: vi.fn<InternalCreationRouteDeps["outsideWrites"]["submitBulletin"]>(() => ({
      status: 201,
      body: { state: "pending", requestId: "req-bulletin-1" },
    })),
    savingGroupCredential: vi.fn<InternalCreationRouteDeps["savingGroupCredential"]>(() => false),
    appendDecision: vi.fn<NonNullable<InternalCreationRouteDeps["appendDecision"]>>(),
  };

  const deps: InternalCreationRouteDeps = {
    dataDir: "/tmp/maus-creation-test",
    maxThreadsOpenedPerTurn: 5,
    maxWorkspaceBots: 100,
    store: {
      bot: mocks.bot,
      bots,
      group: mocks.group,
      taskByThread: mocks.taskByThread,
      activePath: mocks.activePath,
      createTask: mocks.createTask,
      createGroupTask: mocks.createGroupTask,
      appendMessage: mocks.appendMessage,
    },
    from: chief,
    capability,
    readBody: vi.fn(async () => (options.body ?? {}) as Record<string, unknown>),
    isActive: () => true,
    connectorThread: mocks.connectorThread,
    outsideWorkStaysHere: mocks.outsideWorkStaysHere,
    checkedModelSelection: mocks.checkedModelSelection,
    ownThreads: {
      refusal: mocks.ownThreadsRefusal,
      inherited: mocks.ownThreadsInherited,
    },
    coordinateBots: mocks.coordinateBots,
    onCreatedSelfTask: mocks.onCreatedSelfTask,
    threadLanguage: mocks.threadLanguage,
    startOrQueueOpenedThread: mocks.startOrQueueOpenedThread,
    onSelfThreadOpened: mocks.onSelfThreadOpened,
    maxConcurrentBotThreads: mocks.maxConcurrentBotThreads,
    validateModelProposal: mocks.validateModelProposal,
    defaultSelection: mocks.defaultSelection,
    hostedModels: null,
    teamSetupRequests: { submit: mocks.teamSetupSubmit },
    starterCaps: { createdPaused: mocks.createdPaused },
    botNameClash: { warning: mocks.botNameClashWarning },
    lacksCloudComputer: mocks.lacksCloudComputer,
    peerReviewRequired: mocks.peerReviewRequired,
    createChannel: mocks.createChannel,
    updateChannel: mocks.updateChannel,
    roomRoutingDeciderReady: mocks.roomRoutingDeciderReady,
    cloudGuestDriven: mocks.cloudGuestDriven,
    outsideWrites: { submitBulletin: mocks.submitBulletin },
    savingGroupCredential: mocks.savingGroupCredential,
    appendDecision: mocks.appendDecision,
    ...options.deps,
  };

  const handler = createInternalCreationRoutes(deps);

  async function call(method: string, path: string): Promise<{ result: typeof PASS | void; response: { status: number; body: unknown } | null }> {
    let response: { status: number; body: unknown } | null = null;
    const result = await handler({
      req: {} as unknown as IncomingMessage,
      res: {} as unknown as ServerResponse,
      url: new URL(`http://localhost${path}`),
      path,
      method,
      auth: { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth,
      json: (_res, status, body) => {
        response = { status, body };
      },
      readBody: async () => options.body ?? {},
    });
    return { result, response };
  }

  return { call, mocks, deps, capability, chief, peer };
}

describe("createInternalCreationRoutes", () => {
  it("returns PASS for non-matching paths and methods", async () => {
    const { call } = makeHarness();
    expect((await call("GET", "/api/internal/threads")).result).toBe(PASS);
    expect((await call("GET", "/api/internal/create-bot")).result).toBe(PASS);
    expect((await call("POST", "/api/internal/other")).result).toBe(PASS);
  });

  describe("POST /api/internal/threads", () => {
    it("enforces ownership, outside-work fence, validation, turn cap, unknown bot, and unknown folder", async () => {
      const notOwned = makeHarness({ body: { title: "Work", message: "Do it" } });
      notOwned.mocks.connectorThread.mockReturnValue(null);
      expect((await notOwned.call("POST", "/api/internal/threads")).response).toEqual({
        status: 403,
        body: { error: "source conversation does not belong to sender" },
      });

      const outside = makeHarness({ body: { title: "Work", message: "Do it" } });
      outside.mocks.outsideWorkStaysHere.mockReturnValue(true);
      expect((await outside.call("POST", "/api/internal/threads")).response).toEqual({
        status: 403,
        body: { error: "This work came in from outside, so it can't open a new thread. Finish it here." },
      });

      const missing = makeHarness({ body: { title: "", message: "Do it" } });
      expect((await missing.call("POST", "/api/internal/threads")).response).toEqual({
        status: 400,
        body: { error: "title and message are required" },
      });

      const multiline = makeHarness({ body: { title: "Line 1\nLine 2", message: "Do it" } });
      expect((await multiline.call("POST", "/api/internal/threads")).response).toEqual({
        status: 400,
        body: { error: "title must fit on one line" },
      });

      const capped = makeHarness({ body: { title: "Work", message: "Do it" }, capability: { openedThreads: 5 } });
      expect((await capped.call("POST", "/api/internal/threads")).response).toEqual({
        status: 429,
        body: { error: expect.stringContaining("already opened 5 threads this turn") },
      });

      const unknownBot = makeHarness({ body: { title: "Work", message: "Do it", toBotId: "missing" } });
      expect((await unknownBot.call("POST", "/api/internal/threads")).response).toEqual({
        status: 404,
        body: { error: "no such bot" },
      });

      const badFolder = makeHarness({ body: { title: "Work", message: "Do it", folder: "Unknown" } });
      expect((await badFolder.call("POST", "/api/internal/threads")).response).toEqual({
        status: 400,
        body: { error: '@Chief has no folder named "Unknown" — the folders are: Roadmap' },
      });
    });

    it("opens a self thread, records activity chip and recovery hook, and increments openedThreads", async () => {
      const { call, mocks, capability } = makeHarness({
        body: { title: "Follow up", message: "Investigate logs", folder: "roadmap" },
      });
      const { response } = await call("POST", "/api/internal/threads");
      expect(mocks.createTask).toHaveBeenCalledTimes(1);
      expect(mocks.onCreatedSelfTask).toHaveBeenCalledWith("child-thread-1", "thread-1");
      expect(mocks.appendMessage).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({
          kind: "activity",
          threadRef: { botId: "chief-1", threadId: "child-thread-1", title: "Follow up" },
        }),
      );
      expect(mocks.onSelfThreadOpened).toHaveBeenCalledWith({
        parentBotId: "chief-1",
        parentThreadId: "thread-1",
        childThreadId: "child-thread-1",
        summary: "Investigate logs",
        state: "running",
      });
      expect(capability.openedThreads).toBe(1);
      expect(response).toEqual({
        status: 201,
        body: {
          threadId: "child-thread-1",
          title: "Follow up",
          botId: "chief-1",
          botName: "Chief",
          self: true,
          limit: 4,
          state: "running",
        },
      });
    });

    it("supports reportBack for self threads (rejecting room origin) and delegates peer threads via coordinateBots", async () => {
      const inRoom = makeHarness({ body: { title: "Follow up", message: "Check", reportBack: true } });
      inRoom.mocks.connectorThread.mockReturnValue({ bot: inRoom.chief, group: makeRoom() });
      expect((await inRoom.call("POST", "/api/internal/threads")).response).toEqual({
        status: 400,
        body: { error: "report_back works only from your own conversation, not a room. Leave it out; the thread's result then stays in that thread." },
      });

      const reportBack = makeHarness({ body: { title: "Follow up", message: "Check", reportBack: true } });
      expect((await reportBack.call("POST", "/api/internal/threads")).response).toEqual({
        status: 201,
        body: expect.objectContaining({
          self: true,
          reportBack: true,
          threadId: "report-thread-1",
          requestId: "req-rb-1",
        }),
      });

      const peerThread = makeHarness({ body: { title: "Peer task", message: "Help out", toBotId: "peer-1" } });
      peerThread.mocks.coordinateBots.mockResolvedValueOnce({ status: 200, body: { receipts: [], message: "Sent." } });
      expect((await peerThread.call("POST", "/api/internal/threads")).response).toEqual({
        status: 200,
        body: { receipts: [], message: "Sent." },
      });
      expect(peerThread.mocks.coordinateBots).toHaveBeenCalledWith(
        expect.objectContaining({ botIds: ["peer-1"], title: "Peer task" }),
      );
    });
  });

  describe("POST /api/internal/create-bot", () => {
    it("refuses non-chief callers, turn caps, workspace caps, invalid fields, hosted model denial, and duplicate names", async () => {
      const nonChief = makeHarness({
        from: makeBot({ chiefOfStaff: false }),
        body: { name: "Helper", role: "Ops", instructions: "Help out." },
      });
      expect((await nonChief.call("POST", "/api/internal/create-bot")).response).toEqual({
        status: 403,
        body: { error: "only a section's Chief of Staff can create operator bots" },
      });

      const capped = makeHarness({
        capability: { createdBots: MAX_CREATED_BOTS_PER_TURN },
        body: { name: "Helper", role: "Ops", instructions: "Help out." },
      });
      expect((await capped.call("POST", "/api/internal/create-bot")).response).toEqual({
        status: 429,
        body: { error: expect.stringContaining(`at most ${MAX_CREATED_BOTS_PER_TURN} bots in one turn`) },
      });

      const workspaceFull = makeHarness({
        body: { name: "Helper", role: "Ops", instructions: "Help out." },
        deps: { maxWorkspaceBots: 2 },
      });
      expect((await workspaceFull.call("POST", "/api/internal/create-bot")).response?.status).toBe(409);

      const missing = makeHarness({ body: { name: "Helper", role: "", instructions: "Help out." } });
      expect((await missing.call("POST", "/api/internal/create-bot")).response).toEqual({
        status: 400,
        body: { error: "name, role, and instructions are required" },
      });

      const hostedDenied = makeHarness({
        body: { name: "Helper", role: "Ops", instructions: "Help out." },
        deps: { hostedModels: { allows: () => false, error: () => "Not allowed" } },
      });
      expect((await hostedDenied.call("POST", "/api/internal/create-bot")).response).toEqual({
        status: 400,
        body: { error: "Not allowed" },
      });

      const duplicate = makeHarness({
        body: { name: "peer", role: "Ops", instructions: "Help out." },
      });
      expect((await duplicate.call("POST", "/api/internal/create-bot")).response).toEqual({
        status: 409,
        body: { error: "@Peer already exists in this section; use list_bots" },
      });
    });

    it("submits setup, records decision, increments createdBots, and returns enriched created bot payload", async () => {
      const createdBot = makeBot({ id: "new-bot-1", name: "Helper", title: "Ops", chiefOfStaff: false });
      const chief = makeBot();
      const { call, mocks, capability } = makeHarness({
        from: chief,
        bots: [chief],
        body: { name: "Helper", role: "Ops", instructions: "First line summary\nSecond line." },
      });
      mocks.bot.mockImplementation((id) => (id === chief.id ? chief : id === "new-bot-1" ? createdBot : null));
      mocks.botNameClashWarning.mockReturnValue("Shares a name with a teammate.");
      mocks.lacksCloudComputer.mockReturnValue(true);

      const { response } = await call("POST", "/api/internal/create-bot");
      expect(capability.createdBots).toBe(1);
      expect(mocks.appendDecision).toHaveBeenCalledWith(
        "/tmp/maus-creation-test",
        expect.objectContaining({
          threadId: "thread-1",
          requestId: "req-setup-1",
          botId: "chief-1",
          tool: "create_bot",
          decision: "auto-approved",
          source: "full-access",
        }),
      );
      expect(response).toEqual({
        status: 201,
        body: expect.objectContaining({
          state: "applied",
          id: "new-bot-1",
          name: "Helper",
          title: "Ops",
          section: "Engineering",
          model: "claude-sonnet-5",
          warning: "Shares a name with a teammate.",
          noCloudComputerYet: true,
        }),
      });
    });

    it("returns pending setup response directly without looking up created bot", async () => {
      const { call, mocks, capability } = makeHarness({
        body: { name: "Helper", role: "Ops", instructions: "Help out." },
      });
      mocks.teamSetupSubmit.mockResolvedValueOnce({
        requestId: "req-pending-1",
        messageId: "msg-pending-1",
        title: "Create @Helper",
        summary: "Create @Helper",
        detail: "Why: Add @Helper",
        applied: false,
        state: "pending",
      } as unknown as Awaited<ReturnType<InternalCreationRouteDeps["teamSetupRequests"]["submit"]>>);

      const { response } = await call("POST", "/api/internal/create-bot");
      expect(capability.createdBots).toBe(1);
      expect(mocks.appendDecision).toHaveBeenCalledWith(
        "/tmp/maus-creation-test",
        expect.objectContaining({ decision: "card-shown", source: "profile" }),
      );
      expect(response).toEqual({
        status: 201,
        body: expect.objectContaining({ state: "pending", requestId: "req-pending-1" }),
      });
    });
  });

  describe("POST /api/internal/create-room and /api/internal/manage-room", () => {
    it("refuses unauthorized callers, peer-review holds, cross-department sections, and room turn caps", async () => {
      const nonChief = makeHarness({
        from: makeBot({ chiefOfStaff: false }),
        body: { name: "Launch", memberIds: ["chief-1"] },
      });
      expect((await nonChief.call("POST", "/api/internal/create-room")).response).toEqual({
        status: 403,
        body: { error: "only an active section Chief of Staff can manage rooms" },
      });

      const peerReview = makeHarness({ body: { name: "Launch", memberIds: ["chief-1"] } });
      peerReview.mocks.peerReviewRequired.mockReturnValue(true);
      expect((await peerReview.call("POST", "/api/internal/create-room")).response).toEqual({
        status: 403,
        body: { error: "peer approval is required; ask the user to make this room change" },
      });

      const crossDept = makeHarness({ body: { name: "Launch", memberIds: ["chief-1"], section: "Sales" } });
      expect((await crossDept.call("POST", "/api/internal/create-room")).response).toEqual({
        status: 403,
        body: { error: "rooms stay in your own department; ask the person to move them" },
      });

      const capped = makeHarness({
        capability: { createdRooms: 4 },
        body: { name: "Launch", memberIds: ["chief-1"] },
      });
      expect((await capped.call("POST", "/api/internal/create-room")).response).toEqual({
        status: 429,
        body: { error: "you can create at most 4 rooms in one turn" },
      });
    });

    it("creates a room with reachable members and increments createdRooms", async () => {
      const { call, mocks, capability } = makeHarness({
        body: { name: "Launch", memberIds: ["peer-1"], bulletin: "Release checklist" },
      });
      const { response } = await call("POST", "/api/internal/create-room");
      expect(mocks.createChannel).toHaveBeenCalledWith({
        name: "Launch",
        memberIds: ["chief-1", "peer-1"],
        section: "Engineering",
        setup: {
          bulletin: "Release checklist",
          defaultResponder: { kind: "auto", fallbackBotId: "chief-1" },
        },
      });
      expect(capability.createdRooms).toBe(1);
      expect(response).toEqual({
        status: 201,
        body: {
          id: "room-new",
          name: "Launch",
          section: "Engineering",
          memberIds: ["chief-1", "peer-1"],
          memberCount: 2,
        },
      });
    });

    it("manages room rename, member edits, guest bulletin proposals, and new_thread", async () => {
      const renamed = makeHarness({ body: { roomId: "room-1", action: "rename", name: "Core Eng" } });
      expect((await renamed.call("POST", "/api/internal/manage-room")).response).toEqual({
        status: 200,
        body: { ok: true, memberIds: ["chief-1", "peer-1"], memberCount: 2, message: "Updated room “Core Eng”." },
      });

      const removeSelf = makeHarness({ body: { roomId: "room-1", action: "remove_members", memberIds: ["chief-1"] } });
      expect((await removeSelf.call("POST", "/api/internal/manage-room")).response).toEqual({
        status: 403,
        body: { error: "keep yourself in the room; only the user can remove its managing Chief" },
      });

      const guestBlocked = makeHarness({ body: { roomId: "room-1", action: "rename", name: "No" } });
      guestBlocked.mocks.cloudGuestDriven.mockReturnValue(true);
      expect((await guestBlocked.call("POST", "/api/internal/manage-room")).response).toEqual({
        status: 403,
        body: { error: OUTSIDE_STAYS_HERE },
      });

      const guestBulletin = makeHarness({ body: { roomId: "room-1", action: "set_bulletin", bulletin: "Updated note" } });
      guestBulletin.mocks.cloudGuestDriven.mockReturnValue(true);
      expect((await guestBulletin.call("POST", "/api/internal/manage-room")).response).toEqual({
        status: 201,
        body: { state: "pending", requestId: "req-bulletin-1" },
      });

      const newThread = makeHarness({ body: { roomId: "room-1", action: "new_thread", name: "Sprint 2" } });
      expect((await newThread.call("POST", "/api/internal/manage-room")).response).toEqual({
        status: 201,
        body: expect.objectContaining({ ok: true, threadId: "room-thread-2", title: "Sprint 2" }),
      });
      expect(newThread.capability.openedRoomThreads).toBe(1);
    });
  });
});
