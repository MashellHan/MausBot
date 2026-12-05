import { z } from "zod";
import { PASS, type RouteHandler } from "../http/router.ts";
import type { DecisionRow } from "../decision-log.ts";
import type { DirectApply } from "../direct-apply.ts";
import { TEAM_MEMORY_KINDS, type TeamMemoryKind } from "../team-memory.ts";
import type { BotRecord, GroupRecord } from "../store.ts";

export interface InternalProposalRouteOwner {
  group?: GroupRecord | null;
}

export interface InternalProposalRouteDeps {
  readBody: () => Promise<unknown>;
  capabilityBotId: () => string;
  capabilityThreadId: () => string;
  capabilityIsActive: () => boolean;
  bot: (botId: string) => BotRecord | null | undefined;
  connectorThread: (botId: string, threadId: string) => InternalProposalRouteOwner | null | undefined;
  canPublishTeamMemory: (bot: BotRecord, threadId: string, owner: InternalProposalRouteOwner) => boolean;
  appliesDirectly: (botId: string, threadId: string) => DirectApply | null;
  teamMemoryRequests: {
    forget: (
      from: BotRecord,
      threadId: string,
      inRoom: boolean,
      ref: { key?: string; kind?: string; name?: string },
      reason: string,
      direct: DirectApply | null,
    ) => { status: number; body: unknown };
    submit: (
      from: BotRecord,
      threadId: string,
      inRoom: boolean,
      input: { key?: string; kind: TeamMemoryKind; name: string; detail: string; aliases?: string[] },
      direct: DirectApply | null,
    ) => { status: number; body: unknown };
  };
  profileRequests: {
    submit: (args: {
      botId: string;
      threadId: string;
      targetBotId: string;
      changes: unknown;
      reason: unknown;
      from?: { botId: string; name: string; color: string };
    }) => {
      requestId: string;
      detail: string;
      state: string;
      appliedBy?: DecisionRow["source"];
      [key: string]: unknown;
    };
  };
  modelRequests: {
    submit: (args: {
      botId: string;
      threadId: string;
      targetBotId: string;
      selection: unknown;
      reason: unknown;
      from?: { botId: string; name: string; color: string };
    }) => {
      requestId: string;
      detail: string;
      state: string;
      appliedBy?: DecisionRow["source"];
      [key: string]: unknown;
    };
  };
  teamSetupRequests: {
    submit: (args: {
      botId: string;
      threadId: string;
      plan: unknown;
      canCommit: () => boolean;
      from?: { botId: string; name: string; color: string };
    }) => Promise<{
      state: string;
      requestId?: string;
      detail?: string;
      appliedBy?: DecisionRow["source"];
      [key: string]: unknown;
    }>;
    submitDeletion: (args: {
      botId: string;
      threadId: string;
      targetBotId: string;
      reason: string;
      canCommit: () => boolean;
      from?: { botId: string; name: string; color: string };
    }) => Promise<{
      state: string;
      requestId?: string;
      detail?: string;
      appliedBy?: DecisionRow["source"];
      [key: string]: unknown;
    }>;
  };
  appendDecision: (row: Omit<DecisionRow, "at">) => void;
}

const teamMemoryBodySchema = z.object({
  fromBotId: z.string().min(1).max(128),
  fromThreadId: z.string().min(1).max(128),
  action: z.enum(["save", "forget"]).optional(),
  kind: z.string().optional(),
  key: z.string().max(240).optional(),
  name: z.string().optional(),
  detail: z.string().optional(),
  aliases: z.array(z.string()).optional(),
}).strict();

const profileProposalBodySchema = z.object({
  fromBotId: z.string().min(1).max(128),
  fromThreadId: z.string().min(1).max(128),
  forBotId: z.string().max(128).optional(),
  changes: z.unknown(),
  reason: z.unknown(),
}).strict();

const modelProposalBodySchema = z.object({
  fromBotId: z.string().min(1).max(128),
  fromThreadId: z.string().min(1).max(128),
  forBotId: z.string().max(128).optional(),
  modelSelection: z.unknown(),
  reason: z.unknown(),
}).strict();

const teamSetupBodySchema = z.object({
  fromBotId: z.string().optional(),
  fromThreadId: z.string().optional(),
  plan: z.unknown(),
}).strict();

const botDeletionBodySchema = z.object({
  fromBotId: z.string().optional(),
  fromThreadId: z.string().optional(),
  targetBotId: z.string().min(1),
  reason: z.string().trim().min(1).max(500),
}).strict();

export function createInternalProposalRoutes(deps: InternalProposalRouteDeps): RouteHandler {
  return async ({ res, path, method, json }) => {
    if (method !== "POST") return PASS;

    if (path === "/api/internal/team-memory") {
      const parsed = teamMemoryBodySchema.safeParse(await deps.readBody());
      const body = parsed.data;
      const saved =
        body && body.kind !== undefined && body.name !== undefined && body.detail !== undefined
          ? { kind: body.kind, name: body.name, detail: body.detail }
          : null;
      if (!body || (body.action !== "forget" && !saved)) {
        return json(res, 400, { error: "invalid team memory proposal" });
      }
      const from = deps.bot(body.fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const owner = deps.connectorThread(from.id, body.fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (!deps.canPublishTeamMemory(from, body.fromThreadId, owner)) {
        return json(res, 403, {
          error:
            "restricted conversations cannot publish section-wide memory; ask an admin to add it. A preference of the person's own goes in their About me with memory_update action=prefer.",
        });
      }
      if (body.action === "forget") {
        const forgotten = deps.teamMemoryRequests.forget(
          from,
          body.fromThreadId,
          Boolean(owner.group),
          { key: body.key, kind: body.kind, name: body.name },
          body.detail ?? "",
          deps.appliesDirectly(from.id, body.fromThreadId),
        );
        return json(res, forgotten.status, forgotten.body);
      }
      if (!saved || !(TEAM_MEMORY_KINDS as readonly string[]).includes(saved.kind)) {
        return json(res, 400, { error: `kind must be one of ${TEAM_MEMORY_KINDS.join(", ")}` });
      }
      try {
        const input = {
          key: body.key,
          kind: saved.kind as TeamMemoryKind,
          name: saved.name,
          detail: saved.detail,
          aliases: body.aliases,
        };
        const submitted = deps.teamMemoryRequests.submit(
          from,
          body.fromThreadId,
          Boolean(owner.group),
          input,
          deps.appliesDirectly(from.id, body.fromThreadId),
        );
        return json(res, submitted.status, submitted.body);
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    if (path === "/api/internal/profile-requests") {
      const parsed = profileProposalBodySchema.safeParse(await deps.readBody());
      if (!parsed.success) return json(res, 400, { error: "invalid profile proposal" });
      const body = parsed.data;
      const from = deps.bot(body.fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const owner = deps.connectorThread(from.id, body.fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      const targetBotId = body.forBotId?.trim() || from.id;
      const proposed = deps.profileRequests.submit({
        botId: from.id,
        threadId: body.fromThreadId,
        targetBotId,
        changes: body.changes,
        reason: body.reason,
        from: owner.group ? { botId: from.id, name: from.name, color: from.color } : undefined,
      });
      deps.appendDecision({
        threadId: body.fromThreadId,
        requestId: proposed.requestId,
        botId: from.id,
        botName: from.name,
        tool: "update_profile",
        summary: proposed.detail,
        decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
        source: proposed.state === "applied" ? (proposed.appliedBy ?? "full-access") : "profile",
      });
      return json(res, 201, proposed);
    }

    if (path === "/api/internal/model-requests") {
      const parsed = modelProposalBodySchema.safeParse(await deps.readBody());
      if (!parsed.success) return json(res, 400, { error: "invalid model proposal" });
      const body = parsed.data;
      const from = deps.bot(body.fromBotId);
      if (!from) return json(res, 403, { error: "unknown sender" });
      const owner = deps.connectorThread(from.id, body.fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      const proposed = deps.modelRequests.submit({
        botId: from.id,
        threadId: body.fromThreadId,
        targetBotId: body.forBotId?.trim() || from.id,
        selection: body.modelSelection,
        reason: body.reason,
        from: owner.group ? { botId: from.id, name: from.name, color: from.color } : undefined,
      });
      deps.appendDecision({
        threadId: body.fromThreadId,
        requestId: proposed.requestId,
        botId: from.id,
        botName: from.name,
        tool: "update_model",
        summary: proposed.detail,
        decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
        source: proposed.state === "applied" ? (proposed.appliedBy ?? "full-access") : "model",
      });
      return json(res, 201, proposed);
    }

    if (path === "/api/internal/team-setup-requests") {
      const parsed = teamSetupBodySchema.safeParse(await deps.readBody());
      if (!parsed.success) return json(res, 400, { error: "Invalid team setup request" });
      const chief = deps.bot(deps.capabilityBotId())!;
      const threadId = deps.capabilityThreadId();
      const owner = deps.connectorThread(chief.id, threadId);
      if (!owner) return json(res, 403, { error: "Source conversation no longer belongs to the Chief" });
      const proposed = await deps.teamSetupRequests.submit({
        botId: chief.id,
        threadId,
        plan: parsed.data.plan,
        canCommit: () => deps.capabilityIsActive(),
        ...(owner.group ? { from: { botId: chief.id, name: chief.name, color: chief.color } } : {}),
      });
      if (proposed.state === "applied" || proposed.state === "pending") {
        deps.appendDecision({
          threadId,
          requestId: proposed.requestId!,
          botId: chief.id,
          tool: "set_up_team",
          summary: proposed.detail!,
          decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
          source: "appliedBy" in proposed && proposed.appliedBy ? proposed.appliedBy : "profile",
        });
      }
      return json(res, 201, proposed);
    }

    if (path === "/api/internal/bot-deletion-requests") {
      const parsed = botDeletionBodySchema.safeParse(await deps.readBody());
      if (!parsed.success) return json(res, 400, { error: "An exact bot id and deletion reason are required" });
      const chief = deps.bot(deps.capabilityBotId())!;
      const threadId = deps.capabilityThreadId();
      const owner = deps.connectorThread(chief.id, threadId);
      if (!owner) return json(res, 403, { error: "Source conversation no longer belongs to the Chief" });
      const proposed = await deps.teamSetupRequests.submitDeletion({
        botId: chief.id,
        threadId,
        targetBotId: parsed.data.targetBotId,
        reason: parsed.data.reason,
        canCommit: () => deps.capabilityIsActive(),
        ...(owner.group ? { from: { botId: chief.id, name: chief.name, color: chief.color } } : {}),
      });
      if (proposed.state === "applied" || proposed.state === "pending") {
        deps.appendDecision({
          threadId,
          requestId: proposed.requestId!,
          botId: chief.id,
          tool: "delete_bot",
          summary: proposed.detail!,
          decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
          source: "appliedBy" in proposed && proposed.appliedBy ? proposed.appliedBy : "profile",
        });
      }
      return json(res, 201, proposed);
    }

    return PASS;
  };
}
