import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { PASS } from "./table.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { createInternalProposalRoutes, type InternalProposalRouteDeps } from "./internal-proposals.ts";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Alpha",
    color: "#3366ff",
    section: "eng",
    threadId: "thread-1",
    ...overrides,
  } as BotRecord;
}

function makeHarness(
  body: unknown,
  overrides: Partial<InternalProposalRouteDeps> = {},
) {
  const bot = makeBot();
  const group = { id: "group-1", name: "Ops", threadId: "thread-room" } as unknown as GroupRecord;
  const teamMemoryRequests = {
    forget: vi.fn().mockReturnValue({ status: 201, body: { status: "applied", requestId: "tm-f1" } }),
    submit: vi.fn().mockReturnValue({ status: 201, body: { status: "applied", requestId: "tm-1" } }),
  };
  const profileRequests = {
    submit: vi.fn().mockReturnValue({
      requestId: "prof-1",
      detail: "Update name",
      state: "applied",
      appliedBy: "full-access" as const,
    }),
  };
  const modelRequests = {
    submit: vi.fn().mockReturnValue({
      requestId: "mod-1",
      detail: "Switch model",
      state: "pending",
    }),
  };
  const teamSetupRequests = {
    submit: vi.fn().mockResolvedValue({
      requestId: "ts-1",
      detail: "Add specialist",
      state: "applied",
      appliedBy: "level" as const,
    }),
    submitDeletion: vi.fn().mockResolvedValue({
      requestId: "del-1",
      detail: "Remove specialist",
      state: "pending",
    }),
  };
  const appendDecision = vi.fn();

  const deps: InternalProposalRouteDeps = {
    readBody: vi.fn().mockResolvedValue(body),
    capabilityBotId: () => bot.id,
    capabilityThreadId: () => "thread-1",
    capabilityIsActive: () => true,
    bot: (id) => (id === bot.id ? bot : null),
    connectorThread: (botId, threadId) => {
      if (botId !== bot.id) return null;
      if (threadId === "thread-1") return {};
      if (threadId === "thread-room") return { group };
      return null;
    },
    canPublishTeamMemory: () => true,
    appliesDirectly: () => "level",
    teamMemoryRequests,
    profileRequests,
    modelRequests,
    teamSetupRequests,
    appendDecision,
    ...overrides,
  };

  const handler = createInternalProposalRoutes(deps);

  async function call(
    method: string,
    path: string,
  ): Promise<{ result: typeof PASS | void; response: { status: number; body: unknown } | null }> {
    let response: { status: number; body: unknown } | null = null;
    const result = await handler({
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://localhost${path}`),
      path,
      method,
      auth: { kind: "loopback", scopes: ["admin"] },
      json: (_res, status, payload) => {
        response = { status, body: payload };
      },
      readBody: async () => body,
    });
    return { result, response };
  }

  return {
    call,
    bot,
    group,
    teamMemoryRequests,
    profileRequests,
    modelRequests,
    teamSetupRequests,
    appendDecision,
  };
}

describe("createInternalProposalRoutes", () => {
  it("returns PASS for non-POST requests and unrelated paths", async () => {
    const h = makeHarness({});
    expect((await h.call("GET", "/api/internal/team-memory")).result).toBe(PASS);
    expect((await h.call("POST", "/api/internal/other")).result).toBe(PASS);
  });

  describe("POST /api/internal/team-memory", () => {
    it("submits a valid save proposal and validates kind", async () => {
      const h = makeHarness({
        fromBotId: "bot-1",
        fromThreadId: "thread-1",
        kind: "term",
        name: "OKR",
        detail: "Quarterly goal",
        aliases: ["Goals"],
      });
      const res = await h.call("POST", "/api/internal/team-memory");
      expect(res.response).toEqual({
        status: 201,
        body: { status: "applied", requestId: "tm-1" },
      });
      expect(h.teamMemoryRequests.submit).toHaveBeenCalledWith(
        h.bot,
        "thread-1",
        false,
        { key: undefined, kind: "term", name: "OKR", detail: "Quarterly goal", aliases: ["Goals"] },
        "level",
      );

      const badKind = makeHarness({
        fromBotId: "bot-1",
        fromThreadId: "thread-1",
        kind: "invalid-kind",
        name: "OKR",
        detail: "Quarterly goal",
      });
      const badRes = await badKind.call("POST", "/api/internal/team-memory");
      expect(badRes.response?.status).toBe(400);
    });

    it("enforces audience restriction and handles forget action", async () => {
      const restricted = makeHarness(
        {
          fromBotId: "bot-1",
          fromThreadId: "thread-1",
          kind: "term",
          name: "OKR",
          detail: "Quarterly goal",
        },
        { canPublishTeamMemory: () => false },
      );
      expect((await restricted.call("POST", "/api/internal/team-memory")).response?.status).toBe(403);

      const forget = makeHarness({
        fromBotId: "bot-1",
        fromThreadId: "thread-room",
        action: "forget",
        kind: "term",
        name: "OKR",
        detail: "Deprecated",
      });
      const res = await forget.call("POST", "/api/internal/team-memory");
      expect(res.response).toEqual({
        status: 201,
        body: { status: "applied", requestId: "tm-f1" },
      });
      expect(forget.teamMemoryRequests.forget).toHaveBeenCalledWith(
        forget.bot,
        "thread-room",
        true,
        { key: undefined, kind: "term", name: "OKR" },
        "Deprecated",
        "level",
      );
    });
  });

  describe("POST /api/internal/profile-requests and /api/internal/model-requests", () => {
    it("submits profile request, defaults targetBotId, and logs auto-approved decision", async () => {
      const h = makeHarness({
        fromBotId: "bot-1",
        fromThreadId: "thread-room",
        changes: { name: "Beta" },
        reason: "Clarify role",
      });
      const res = await h.call("POST", "/api/internal/profile-requests");
      expect(res.response?.status).toBe(201);
      expect(h.profileRequests.submit).toHaveBeenCalledWith({
        botId: "bot-1",
        threadId: "thread-room",
        targetBotId: "bot-1",
        changes: { name: "Beta" },
        reason: "Clarify role",
        from: { botId: "bot-1", name: "Alpha", color: "#3366ff" },
      });
      expect(h.appendDecision).toHaveBeenCalledWith({
        threadId: "thread-room",
        requestId: "prof-1",
        botId: "bot-1",
        botName: "Alpha",
        tool: "update_profile",
        summary: "Update name",
        decision: "auto-approved",
        source: "full-access",
      });
    });

    it("submits model request with explicit forBotId and logs card-shown decision", async () => {
      const h = makeHarness({
        fromBotId: "bot-1",
        fromThreadId: "thread-1",
        forBotId: "bot-2",
        modelSelection: { engine: "openai", model: "gpt-5" },
        reason: "Need reasoning",
      });
      const res = await h.call("POST", "/api/internal/model-requests");
      expect(res.response?.status).toBe(201);
      expect(h.modelRequests.submit).toHaveBeenCalledWith({
        botId: "bot-1",
        threadId: "thread-1",
        targetBotId: "bot-2",
        selection: { engine: "openai", model: "gpt-5" },
        reason: "Need reasoning",
        from: undefined,
      });
      expect(h.appendDecision).toHaveBeenCalledWith({
        threadId: "thread-1",
        requestId: "mod-1",
        botId: "bot-1",
        botName: "Alpha",
        tool: "update_model",
        summary: "Switch model",
        decision: "card-shown",
        source: "model",
      });
    });
  });

  describe("POST /api/internal/team-setup-requests and /api/internal/bot-deletion-requests", () => {
    it("submits team setup request using capability bot/thread and records decision", async () => {
      const h = makeHarness(
        { plan: { reason: "Add specialist", operations: [] } },
        { capabilityThreadId: () => "thread-room" },
      );
      const res = await h.call("POST", "/api/internal/team-setup-requests");
      expect(res.response?.status).toBe(201);
      expect(h.teamSetupRequests.submit).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: "bot-1",
          threadId: "thread-room",
          plan: { reason: "Add specialist", operations: [] },
          from: { botId: "bot-1", name: "Alpha", color: "#3366ff" },
        }),
      );
      expect(h.appendDecision).toHaveBeenCalledWith({
        threadId: "thread-room",
        requestId: "ts-1",
        botId: "bot-1",
        tool: "set_up_team",
        summary: "Add specialist",
        decision: "auto-approved",
        source: "level",
      });
    });

    it("submits bot deletion request and rejects invalid body or detached thread", async () => {
      const invalid = makeHarness({ targetBotId: "", reason: "" });
      expect((await invalid.call("POST", "/api/internal/bot-deletion-requests")).response?.status).toBe(400);

      const detached = makeHarness(
        { targetBotId: "bot-2", reason: "No longer needed" },
        { capabilityThreadId: () => "unknown-thread" },
      );
      expect((await detached.call("POST", "/api/internal/bot-deletion-requests")).response?.status).toBe(403);

      const ok = makeHarness({ targetBotId: "bot-2", reason: "No longer needed" });
      const res = await ok.call("POST", "/api/internal/bot-deletion-requests");
      expect(res.response?.status).toBe(201);
      expect(ok.teamSetupRequests.submitDeletion).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: "bot-1",
          threadId: "thread-1",
          targetBotId: "bot-2",
          reason: "No longer needed",
        }),
      );
      expect(ok.appendDecision).toHaveBeenCalledWith({
        threadId: "thread-1",
        requestId: "del-1",
        botId: "bot-1",
        tool: "delete_bot",
        summary: "Remove specialist",
        decision: "card-shown",
        source: "profile",
      });
    });
  });
});
