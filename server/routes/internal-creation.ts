import { z } from "zod";

import { BOT_PROFILE_LIMITS } from "../../shared/bot-profile.ts";
import type { ServerErrorBody } from "../../shared/server-text.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { validateBotCwd } from "../bot-cwd.ts";
import { botLimitRefusal } from "../bot-limit.ts";
import { fitsOnOneLine } from "../bot-profile.ts";
import { chiefLevel } from "../chief-level.ts";
import type { CoordinateBotsCall } from "../coordinator.ts";
import { createBotFields } from "../create-bot-fields.ts";
import { appendDecision } from "../decision-log.ts";
import type { DirectApply } from "../direct-apply.ts";
import { OUTSIDE_STAYS_HERE } from "../host/outside-lineage.ts";
import { openRoomThread } from "../host/room-new-thread.ts";
import { selfThreadRefusal } from "../host/self-threads.ts";
import type { PeerDeliveryReceipt } from "../peer-delivery.ts";
import { reachablePeers } from "../peer-roster.ts";
import { redactSecretsInText } from "../redact.ts";
import { serverLine } from "../server-lines.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { sectionKey } from "../store.ts";
import type { NewThreadLevel } from "../task-record.ts";
import type { TeamSetupRequestService } from "../team-setup-requests.ts";
import { reportBackTooLong } from "../too-long.ts";
import { refusalBody } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const MAX_CREATED_BOTS_PER_TURN = 4;
export const MAX_CREATED_BOT_INSTRUCTIONS = 4_000;

export interface InternalCreationCapability {
  botId: string;
  threadId: string;
  generation: string;
  roomHandoffId?: string;
  openedThreads: number;
  createdBots: number;
  createdRooms?: number;
  openedRoomThreads?: number;
}

export type CheckedModelSelectionResult =
  | { ok: true; selection: ModelSelection }
  | ({ ok: false; status: number } & ServerErrorBody);

export type OpenedThreadOutcome =
  | { state: "running" }
  | { state: "queued"; position: number }
  | { state: "failed"; error: string };

export interface InternalCreationRouteDeps {
  dataDir: string;
  maxThreadsOpenedPerTurn: number;
  maxWorkspaceBots: number;
  store: Pick<
    Store,
    "bot" | "bots" | "group" | "taskByThread" | "activePath" | "createTask" | "createGroupTask" | "appendMessage"
  >;
  from: BotRecord;
  capability: InternalCreationCapability;
  readBody(): Promise<Record<string, unknown>>;
  isActive(): boolean;
  connectorThread(botId: string, threadId: string): { bot: BotRecord; group?: GroupRecord } | null;
  outsideWorkStaysHere(threadId: string): boolean;
  checkedModelSelection(
    raw: unknown,
    current?: { selection: ModelSelection; busy: boolean },
    requireAvailableModel?: boolean,
    namedByBot?: boolean,
  ): CheckedModelSelectionResult;
  ownThreads: {
    refusal(selection: ModelSelection, bot: BotRecord): string | null;
    inherited(
      botId: string,
      parentThreadId: string,
      picked?: ModelSelection,
    ): { modelSelection?: ModelSelection; approvalMode?: NewThreadLevel };
  };
  coordinateBots(call: CoordinateBotsCall): Promise<{ status: number; body: Record<string, unknown> }>;
  onCreatedSelfTask(taskThreadId: string, fromThreadId: string): void;
  threadLanguage(threadId: string): string | undefined;
  startOrQueueOpenedThread(
    botId: string,
    threadId: string,
    opening: string,
    fromThreadId: string,
  ): Promise<OpenedThreadOutcome>;
  onSelfThreadOpened(args: {
    parentBotId: string;
    parentThreadId: string;
    childThreadId: string;
    summary: string;
    state: "running" | "queued";
  }): void;
  maxConcurrentBotThreads(): number;
  validateModelProposal(selection: ModelSelection): string | null;
  defaultSelection(): Promise<ModelSelection>;
  hostedModels: {
    allows(selection: ModelSelection): boolean;
    error(): string;
  } | null;
  teamSetupRequests: Pick<TeamSetupRequestService, "submit">;
  starterCaps: {
    createdPaused(botId: string): string | null;
  };
  botNameClash: {
    warning(name: string): string | null;
  };
  lacksCloudComputer(bot: BotRecord | null | undefined): boolean;
  peerReviewRequired(bot: BotRecord, threadId: string): boolean;
  createChannel(value: unknown): GroupRecord;
  updateChannel(groupId: string, value: unknown): GroupRecord;
  roomRoutingDeciderReady(): boolean;
  cloudGuestDriven(threadId: string): boolean;
  outsideWrites: {
    submitBulletin(
      from: Pick<BotRecord, "id" | "name" | "color">,
      threadId: string,
      room: Pick<GroupRecord, "id" | "name">,
      bulletin: string,
    ): { status: number; body: Record<string, unknown> };
  };
  savingGroupCredential(groupId: string): boolean;
  appendDecision?: typeof appendDecision;
}

/** Only dispatch inside the internal capability gate: `from` and `capability` come from the caller's capability. */
export function createInternalCreationRoutes(deps: InternalCreationRouteDeps): RouteHandler {
  const {
    dataDir,
    store,
    from,
    capability,
    ownThreads,
    hostedModels,
    teamSetupRequests,
    starterCaps,
    botNameClash,
    outsideWrites,
  } = deps;
  const recordDecision = deps.appendDecision ?? appendDecision;

  return async ({ res, path, method, json }) => {
    // start_thread never activates: a bot must not move what the person is looking at.
    if (method === "POST" && path === "/api/internal/threads") {
      const body = await deps.readBody();
      const fromThreadId = capability.threadId;
      const owner = deps.connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      if (deps.outsideWorkStaysHere(fromThreadId)) {
        return json(res, 403, { error: "This work came in from outside, so it can't open a new thread. Finish it here." });
      }
      const title = String(body.title ?? "").trim();
      const message = String(body.message ?? "").trim();
      if (!title || !message) return json(res, 400, { error: "title and message are required" });
      if (title.length > 80) return json(res, 400, { error: "title must be at most 80 characters" });
      if (!fitsOnOneLine(title)) return json(res, 400, { error: "title must fit on one line" });
      if (capability.openedThreads >= deps.maxThreadsOpenedPerTurn) {
        return json(res, 429, {
          error: `You have already opened ${deps.maxThreadsOpenedPerTurn} threads this turn, which is the limit. Do not retry — finish your turn and tell the person which threads you still wanted to open, so they can open them or ask you again.`,
        });
      }
      const toBotId = typeof body.toBotId === "string" && body.toBotId.trim() ? body.toBotId.trim() : from.id;
      const target = store.bot(toBotId);
      if (!target) return json(res, 404, { error: "no such bot" });
      const folder = typeof body.folder === "string" ? body.folder.trim() : "";
      let projectId: string | undefined;
      if (folder) {
        const project = (target.projects ?? []).find(
          (candidate) => candidate.id === folder || candidate.name.trim().toLowerCase() === folder.toLowerCase(),
        );
        if (!project) {
          const names = (target.projects ?? []).map((candidate) => candidate.name).join(", ");
          return json(res, 400, {
            error: `@${target.name} has no folder named "${folder}"${names ? ` — the folders are: ${names}` : " — it has no folders; leave folder out"}`,
          });
        }
        projectId = project.id;
      }
      const sourceTitle = owner.group ? owner.group.name : (store.taskByThread(from.id, fromThreadId)?.title ?? "");
      const picked = body.modelSelection === undefined ? null : deps.checkedModelSelection(body.modelSelection, undefined, true, true);
      const refused = !picked
        ? null
        : target.id !== from.id
          ? "model_selection is only for threads on yourself"
          : !picked.ok
            ? picked.error
            : ownThreads.refusal(picked.selection, from);
      if (refused) return json(res, 400, { error: refused });
      if (target.id === from.id) {
        const selfRefused = selfThreadRefusal({
          handoff: Boolean(capability.roomHandoffId),
          requestLine: store.activePath(fromThreadId).findLast((line) => line.role === "user" && line.kind === "text"),
        });
        if (selfRefused) return json(res, 409, { error: selfRefused });
        const inherited = ownThreads.inherited(from.id, fromThreadId, picked?.ok ? picked.selection : undefined);
        if (body.reportBack === true) {
          if (owner.group) {
            return json(res, 400, { error: "report_back works only from your own conversation, not a room. Leave it out; the thread's result then stays in that thread." });
          }
          const tooLong = reportBackTooLong(message);
          if (tooLong) return json(res, 400, { error: tooLong });
          const result = await deps.coordinateBots({
            botIds: [from.id],
            message,
            rework: false,
            thread: "new",
            reply: "resume",
            consult: false,
            title,
            projectId,
            ownThread: inherited,
          });
          const receipt = (result.body.receipts as PeerDeliveryReceipt[] | undefined)?.[0];
          return json(res, result.status === 200 ? 201 : result.status, {
            ...result.body,
            self: true,
            reportBack: true,
            title,
            botId: from.id,
            botName: from.name,
            threadId: receipt?.threadId,
            requestId: receipt?.requestId,
          });
        }
        const task = store.createTask(
          from.id,
          title,
          false,
          projectId,
          { botId: from.id, name: from.name, at: Date.now() },
          inherited.approvalMode,
          inherited.modelSelection,
          undefined,
          (created) => deps.onCreatedSelfTask(created.threadId, fromThreadId),
        );
        if (!task) return json(res, 500, { error: "couldn't create that thread" });
        capability.openedThreads += 1;
        const chip: Omit<Message, "id" | "at"> = {
          role: "bot",
          kind: "activity",
          tool: { name: serverLine(deps.threadLanguage(fromThreadId), "server.rooms.openedThread", { title: task.title }), ok: true },
          threadRef: { botId: from.id, threadId: task.threadId, title: task.title },
        };
        if (owner.group) chip.from = { botId: from.id, name: from.name, color: from.color };
        store.appendMessage(fromThreadId, chip);
        // Mark the bot's own words, so a later turn never mistakes the request for the person's.
        const opening = `[Thread you opened yourself${sourceTitle ? ` from #${sourceTitle}` : ""}. The request below is your own words, not the person's: do the work here and end with a clear result they can read.]\n\n${message}`;
        const outcome = await deps.startOrQueueOpenedThread(from.id, task.threadId, opening, fromThreadId);
        if (outcome.state !== "failed") {
          deps.onSelfThreadOpened({
            parentBotId: from.id,
            parentThreadId: fromThreadId,
            childThreadId: task.threadId,
            summary: message,
            state: outcome.state,
          });
        }
        return json(res, 201, {
          threadId: task.threadId,
          title: task.title,
          botId: from.id,
          botName: from.name,
          self: true,
          limit: deps.maxConcurrentBotThreads(),
          ...outcome,
        });
      }
      const result = await deps.coordinateBots({
        botIds: [target.id],
        message,
        rework: false,
        thread: "new",
        reply: "resume",
        consult: false,
        title,
        projectId,
      });
      return json(res, result.status, result.body);
    }

    if (method === "POST" && path === "/api/internal/create-bot") {
      const body = await deps.readBody();
      const chief = from;
      const fromThreadId = capability.threadId;
      const owner = deps.connectorThread(chief.id, fromThreadId);
      if (!owner) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      if (!chiefLevel(chief)) {
        return json(res, 403, { error: "only a section's Chief of Staff can create operator bots" });
      }
      if (capability.createdBots >= MAX_CREATED_BOTS_PER_TURN) {
        return json(res, 429, {
          error: `You can create at most ${MAX_CREATED_BOTS_PER_TURN} bots in one turn. Use the team you have before adding more.`,
        });
      }
      if (store.bots.length >= deps.maxWorkspaceBots) {
        return json(res, 409, { error: botLimitRefusal(deps.maxWorkspaceBots) });
      }
      const fields = createBotFields(body, chief, store.bots);
      if ("error" in fields) return json(res, fields.status, { error: fields.error });
      const { name, role, instructions, soul } = fields;
      if (!name || !role || !soul) {
        return json(res, 400, { error: "name, role, and instructions are required" });
      }
      if (name.length > 80) return json(res, 400, { error: "name must be at most 80 characters" });
      if (role.length > 120) return json(res, 400, { error: "role must be at most 120 characters" });
      // Both fields are quoted into every other room member's system prompt, one line each.
      if (!fitsOnOneLine(name)) return json(res, 400, { error: "name must fit on one line" });
      if (!fitsOnOneLine(role)) return json(res, 400, { error: "role must fit on one line" });
      if (instructions.length > MAX_CREATED_BOT_INSTRUCTIONS) {
        return json(res, 400, {
          error: `instructions must be at most ${MAX_CREATED_BOT_INSTRUCTIONS} characters; these are ${instructions.length}. Shorten them to what this bot does and how it works, or create it with propose_team_setup, where soul takes up to ${BOT_PROFILE_LIMITS.soul} bytes.`,
        });
      }
      let selection: ModelSelection;
      if (body.modelSelection === undefined) {
        const copied = fields.modelSelection && deps.checkedModelSelection(fields.modelSelection, undefined, true);
        selection = copied && copied.ok && !deps.validateModelProposal(copied.selection) ? copied.selection : await deps.defaultSelection();
      } else {
        const checked = deps.checkedModelSelection(body.modelSelection, undefined, true, true);
        if (!checked.ok) return json(res, checked.status, refusalBody(checked));
        selection = checked.selection;
      }
      if (hostedModels && !hostedModels.allows(selection)) return json(res, 400, { error: hostedModels.error() });
      let cwd: string | undefined;
      if (body.cwd !== undefined) {
        const checkedCwd = validateBotCwd(body.cwd);
        if (!checkedCwd.ok) return json(res, 400, { error: checkedCwd.error });
        cwd = checkedCwd.cwd ?? undefined;
      }
      // Discovery can yield; check current authority and capacity again before writing.
      if (store.bot(chief.id) !== chief || chief.hidden || !chiefLevel(chief) || !deps.connectorThread(chief.id, fromThreadId)) {
        return json(res, 403, { error: "only an active Chief of Staff can create operator bots" });
      }
      if (capability.createdBots >= MAX_CREATED_BOTS_PER_TURN) {
        return json(res, 429, {
          error: `You can create at most ${MAX_CREATED_BOTS_PER_TURN} bots in one turn. Use the team you have before adding more.`,
        });
      }
      if (store.bots.length >= deps.maxWorkspaceBots) return json(res, 409, { error: botLimitRefusal(deps.maxWorkspaceBots) });
      const recheck = body.copyFromBotId === undefined ? fields : createBotFields(body, chief, store.bots);
      if ("error" in recheck) return json(res, recheck.status, { error: recheck.error });
      const duplicate = store.bots.find(
        (candidate) =>
          !candidate.hidden &&
          sectionKey(candidate.section) === sectionKey(chief.section) &&
          candidate.name.trim().toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) {
        return json(res, 409, { error: `@${duplicate.name} already exists in this section; use list_bots` });
      }
      const summary = soul.split("\n").find((line) => line.trim())?.trim() ?? "";
      const setup = {
        botId: chief.id,
        threadId: fromThreadId,
        canCommit: () => deps.isActive(),
        ...(owner.group ? { from: { botId: chief.id, name: chief.name, color: chief.color } } : {}),
        plan: {
          reason: `Add @${name} (${role}) to the team.`,
          operations: [{
            action: "create",
            key: "create_bot",
            fields: {
              name,
              title: role,
              description: summary.length > 200 ? `${summary.slice(0, 199).trimEnd()}…` : summary,
              soul,
              modelSelection: selection,
              ...(cwd !== undefined ? { cwd } : {}),
            },
          }],
        },
      };
      const proposed = await teamSetupRequests.submit(setup);
      if (proposed.state === "applied" || proposed.state === "pending") {
        capability.createdBots += 1;
        const source: DirectApply | "profile" = "appliedBy" in proposed ? proposed.appliedBy : "profile";
        recordDecision(dataDir, {
          threadId: fromThreadId,
          requestId: proposed.requestId,
          botId: chief.id,
          tool: "create_bot",
          summary: proposed.detail,
          decision: proposed.state === "applied" ? "auto-approved" : "card-shown",
          source,
        });
      }
      if (proposed.state === "pending") return json(res, 201, proposed);
      const createdId = "result" in proposed ? proposed.result.bots.find((bot) => bot.action === "created")?.id : undefined;
      const created = createdId ? store.bot(createdId) : undefined;
      if (!created) return json(res, 201, proposed);
      const paused = starterCaps.createdPaused(created.id);
      const clashWarning = botNameClash.warning(created.name);
      return json(res, 201, {
        ...proposed,
        id: created.id,
        name: created.name,
        title: created.title,
        section: created.section || "General",
        model: created.modelSelection.model,
        modelSelection: created.modelSelection,
        ...(clashWarning ? { warning: clashWarning } : {}),
        ...(paused ? { paused } : {}),
        ...(deps.lacksCloudComputer(created) ? { noCloudComputerYet: true } : {}),
      });
    }

    if (method === "POST" && (path === "/api/internal/create-room" || path === "/api/internal/manage-room")) {
      const body = await deps.readBody();
      const chief = store.bot(capability.botId)!;
      if (chief.hidden || !chiefLevel(chief) || !deps.connectorThread(chief.id, capability.threadId)) {
        return json(res, 403, { error: "only an active section Chief of Staff can manage rooms" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "room request must be a JSON object" });
      }
      if (deps.peerReviewRequired(chief, capability.threadId)) {
        return json(res, 403, { error: "peer approval is required; ask the user to make this room change" });
      }
      // A Chief gathers only bots it can reach; which department a room is filed in is the person's choice.
      const allowedIds = new Set([chief.id, ...reachablePeers(store.bots, chief).map((bot) => bot.id)]);
      const allowedRoster = (ids: string[]) => ids.includes(chief.id) && ids.every((id) => allowedIds.has(id));
      if (body.section !== undefined && (typeof body.section !== "string" || sectionKey(body.section) !== sectionKey(chief.section))) {
        return json(res, 403, { error: "rooms stay in your own department; ask the person to move them" });
      }
      if (path === "/api/internal/create-room") {
        if ((capability.createdRooms ?? 0) >= 4) {
          return json(res, 429, { error: "you can create at most 4 rooms in one turn" });
        }
        const parsed = z.object({
          fromBotId: z.string().optional(),
          fromThreadId: z.string().optional(),
          name: z.string().trim().min(1).max(100),
          memberIds: z.array(z.string()).min(1).max(100),
          section: z.string().optional(),
          bulletin: z.string().max(12_000).optional(),
        }).strict().safeParse(body);
        if (!parsed.success) {
          return json(res, 400, { error: "provide a room name, memberIds, and optional bulletin (at most 12000 characters)" });
        }
        const memberIds = [...new Set([chief.id, ...parsed.data.memberIds])];
        if (!allowedRoster(memberIds)) {
          return json(res, 403, { error: "include yourself and only active bots you can reach (list_bots)" });
        }
        const group = deps.createChannel({
          name: redactSecretsInText(parsed.data.name),
          memberIds,
          section: chief.section,
          setup: {
            bulletin: redactSecretsInText(parsed.data.bulletin ?? ""),
            defaultResponder: deps.roomRoutingDeciderReady()
              ? { kind: "auto", fallbackBotId: chief.id }
              : { kind: "member", botId: chief.id },
          },
        });
        capability.createdRooms = (capability.createdRooms ?? 0) + 1;
        return json(res, 201, {
          id: group.id,
          name: group.name,
          section: group.section || "General",
          memberIds: group.memberIds,
          memberCount: group.memberIds.length,
        });
      }
      const parsed = z.object({
        fromBotId: z.string().optional(),
        fromThreadId: z.string().optional(),
        roomId: z.string(),
        action: z.enum(["add_members", "remove_members", "set_members", "rename", "set_bulletin", "new_thread"]),
        memberIds: z.array(z.string()).min(1).max(100).optional(),
        name: z.string().trim().min(1).max(100).optional(),
        bulletin: z.string().max(12_000).optional(),
      }).strict().safeParse(body);
      if (!parsed.success) {
        return json(res, 400, { error: "provide roomId and a supported room action; section moves are user-only" });
      }
      const room = store.group(parsed.data.roomId);
      if (!room || room.dm || sectionKey(room.section) !== sectionKey(chief.section) || !allowedRoster(room.memberIds)) {
        return json(res, 403, {
          error: "you can only manage rooms you belong to in your own department, whose members you can all reach; no bot needs adding to get work, since coordinate_bots reaches bots outside the room directly",
        });
      }
      const { action, memberIds, name, bulletin } = parsed.data;
      if (deps.cloudGuestDriven(capability.threadId)) {
        if (action !== "set_bulletin" || bulletin === undefined) return json(res, 403, { error: OUTSIDE_STAYS_HERE });
        const proposed = outsideWrites.submitBulletin(chief, capability.threadId, room, redactSecretsInText(bulletin));
        return json(res, proposed.status, proposed.body);
      }
      if (action === "new_thread") {
        const opened = openRoomThread({
          store,
          turn: capability,
          room,
          name,
          savingCredential: deps.savingGroupCredential(room.id),
        });
        return json(res, opened.status, opened.body);
      }
      const patch: Record<string, unknown> = {};
      if (action === "rename") {
        if (name === undefined) return json(res, 400, { error: "rename requires a name" });
        patch.name = redactSecretsInText(name);
      } else if (action === "set_bulletin") {
        if (bulletin === undefined) return json(res, 400, { error: "set_bulletin requires bulletin text; use an empty string to clear it" });
        patch.bulletin = redactSecretsInText(bulletin);
      } else {
        if (!memberIds || memberIds.some((id) => !allowedIds.has(id))) {
          return json(res, 403, { error: "memberIds must name only yourself or active bots you can reach (list_bots)" });
        }
        const next = action === "add_members"
          ? [...new Set([...room.memberIds, ...memberIds])]
          : action === "remove_members"
            ? room.memberIds.filter((id) => !memberIds.includes(id))
            : memberIds;
        if (!allowedRoster(next)) {
          return json(res, 403, { error: "keep yourself in the room; only the user can remove its managing Chief" });
        }
        patch.memberIds = next;
      }
      const updated = deps.updateChannel(room.id, patch);
      return json(res, 200, {
        ok: true,
        memberIds: updated.memberIds,
        memberCount: updated.memberIds.length,
        message: `Updated room “${updated.name}”.`,
      });
    }

    return PASS;
  };
}
