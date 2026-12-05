import { z } from "zod";

import { assignmentReadRefusal } from "../assignment-read.ts";
import { fitsOnOneLine } from "../bot-profile.ts";
import { chiefLevel } from "../chief-level.ts";
import { sameTurnReturns, type CoordinateBotsCall, type Coordinator, type HandoffView } from "../coordinator.ts";
import { retriedMessage } from "../host/chief-notices.ts";
import { handoffFilesSchema, type PassedFile } from "../host/handoff-files.ts";
import { OUTSIDE_STAYS_HERE } from "../host/outside-lineage.ts";
import { postToThread, threadWaitsOn } from "../host/thread-posts.ts";
import type { ParkedTurnAttachment } from "../host/turn-attachments.ts";
import type { SavedBotAttachment } from "../bot-attachment.ts";
import { peerApprovalFailure, requestPeerApproval, type ApprovalBus } from "../peer-approval.ts";
import { canManage, canReach, type RosterMember } from "../peer-roster.ts";
import { redactSecretsInText } from "../redact.ts";
import { decideRoomPost, emptyRoomPostBudget, type RoomPostAttempt, type RoomPostBudget } from "../room-post-budget.ts";
import type { RoutineRun } from "../routines.ts";
import { roomPostRefusal } from "../same-name-mentions.ts";
import { serverLine } from "../server-lines.ts";
import type { BotRecord, GroupRecord, Message, Store } from "../store.ts";
import { coordinateMessageMax, coordinateTooLong } from "../too-long.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface InternalRoomPostCapability {
  botId: string;
  threadId: string;
  generation: string;
  roomHandoffId?: string;
  delegatedThisTurn?: Set<string>;
  roomPosts?: number;
}

export interface InternalRoomPostRouteDeps {
  store: Pick<
    Store,
    | "bot"
    | "bots"
    | "botByThread"
    | "group"
    | "groups"
    | "groupByThread"
    | "taskByThread"
    | "messagesFor"
    | "appendMessage"
    | "markGroupThreadUnread"
  >;
  coordinator: Pick<Coordinator, "node" | "status" | "poll" | "outstandingFor">;
  from: BotRecord;
  capability: InternalRoomPostCapability;
  external: boolean;
  cloudTeam: boolean;
  maxRoomPostsPerTurn: number;
  roomPostMaxChars: number;
  roomPostBudgets: Map<string, RoomPostBudget>;
  approvalBus: ApprovalBus;
  readBody(): Promise<Record<string, unknown>>;
  requireActive(): void;
  connectorThread(botId: string, threadId: string): { bot: BotRecord; group?: GroupRecord } | null;
  directChatOf(botId: string, threadId: string): boolean;
  queuedStatus(node: HandoffView): string;
  cloudGuestDriven(threadId: string): boolean;
  audienceOf(threadId: string): string;
  personalReach: {
    reaches(from: RosterMember, target: RosterMember, threadId: string): boolean;
    crossDepartment(from: RosterMember, target: RosterMember): boolean;
    peers(bots: readonly BotRecord[], from: RosterMember, threadId: string): BotRecord[];
  };
  reworkRequestKey(threadId: string): string;
  reworkCap: {
    take(request: string, botIds: readonly string[], name: (botId: string) => string): string | null;
  };
  handoffFiles: {
    coordinate(call: {
      paths?: readonly string[];
      answers?: string;
      senderId: string;
      recipients: number;
      saveOne(path: string): Promise<SavedBotAttachment>;
      send(files?: readonly PassedFile[]): Promise<{ status: number; body: Record<string, unknown> }>;
    }): Promise<{ status: number; body: Record<string, unknown> }>;
  };
  saveTurnFileForHandoff(path: string): Promise<SavedBotAttachment>;
  coordinateBots(call: CoordinateBotsCall): Promise<{ status: number; body: Record<string, unknown> }>;
  refusedHandoffs: {
    settled(threadId: string, from: RosterMember, named: readonly string[], status: number): void;
  };
  activeRoutineRunForTurn(threadId: string): RoutineRun | null;
  automationReports: {
    postedElsewhere(run: RoutineRun | null): void;
    keepReply(run: RoutineRun | null): void;
  };
  roomHandoffProblem(
    node: Pick<HandoffView, "groupId" | "threadId" | "botId"> & Partial<Pick<HandoffView, "kind" | "id" | "origin">>,
    parent?: Pick<HandoffView, "groupId" | "threadId" | "botId">,
  ): string | undefined;
  teamReadableFrom(fromThreadId: string): (threadId: string) => boolean;
  outsideLineageMayReach(fromThreadId: string, targetThreadId: string): boolean;
  isUnattended(botId: string, threadId: string): boolean;
  retryThread(input: {
    chief: BotRecord;
    bot: BotRecord;
    threadId: string;
    unattended: boolean;
    note?: string;
    coordinateBots?: (call: CoordinateBotsCall) => Promise<{ status: number; body: Record<string, unknown> }>;
  }): Promise<"request" | "turn" | { queued: true }>;
  threadLanguage(threadId: string): string | undefined;
  roomPostEligibility(
    bot: BotRecord,
    group: GroupRecord,
    fromThreadId: string,
  ): { ok: true } | { ok: false; status: number; error: string };
  personAskAt(threadId: string): number | undefined;
  lastHumanRoomMessageAt(group: GroupRecord): number | undefined;
  peerReviewRequired(bot: BotRecord, threadId: string): boolean;
  parkedTurnAudio(): {
    audio: Array<Extract<ParkedTurnAttachment, { kind: "audio" }>>;
    detach(): void;
  };
  requestPeerApproval?: typeof requestPeerApproval;
  postToThread?: typeof postToThread;
  waitStepMs?: number;
}

/** Only dispatch inside the internal capability gate: `from` and `capability` come from the caller's capability. */
export function createInternalRoomPostRoutes(deps: InternalRoomPostRouteDeps): RouteHandler {
  const {
    store,
    coordinator,
    from,
    capability,
    external,
    cloudTeam,
    maxRoomPostsPerTurn,
    roomPostMaxChars,
    roomPostBudgets,
    approvalBus,
    personalReach,
    reworkCap,
    handoffFiles,
    refusedHandoffs,
    automationReports,
  } = deps;
  const askPeerApproval = deps.requestPeerApproval ?? requestPeerApproval;
  const runPostToThread = deps.postToThread ?? postToThread;
  const waitStepMs = deps.waitStepMs ?? 500;

  return async ({ res, url, path, method, json }) => {
    if (method === "GET" && path === "/api/internal/assignment-status") {
      const id = url.searchParams.get("id")?.trim() ?? "";
      const fromThreadId = capability.threadId;
      if (!deps.connectorThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      type Row = NonNullable<ReturnType<Coordinator["status"]>>["assignment"];
      const queuedWaiting = (assignmentId: string) => {
        const node = coordinator.node(assignmentId);
        return node?.status === "queued" ? { waiting: deps.queuedStatus(node) } : {};
      };
      const shape = (a: Row) => ({
        id: a.id,
        botId: a.assignee.botId,
        botName: store.bot(a.assignee.botId)?.name ?? a.assignee.botId,
        status: a.status,
        ...(a.outcome !== undefined ? { outcome: a.outcome } : {}),
        ...(a.outcomeDetail !== undefined ? { outcomeDetail: a.outcomeDetail } : {}),
        result: a.result,
        ...(a.question !== undefined ? { question: a.question } : {}),
        mode: a.mode,
        reply: a.reply,
        ...queuedWaiting(a.id),
        createdAt: a.createdAt,
        ...(a.startedAt !== undefined ? { startedAt: a.startedAt } : {}),
        ...(a.finishedAt !== undefined ? { finishedAt: a.finishedAt } : {}),
      });
      const readRefusal = (a: Row) =>
        assignmentReadRefusal(fromThreadId, coordinator.node(a.rootId)?.threadId, {
          ownChat: (threadId) => deps.directChatOf(from.id, threadId),
          guest: deps.cloudGuestDriven,
          audienceOf: deps.audienceOf,
        });
      const reachable = (a: Row) => {
        const target = store.bot(a.assignee.botId);
        return (
          !target ||
          target.id === from.id ||
          canReach(from, target) ||
          personalReach.reaches(from, target, fromThreadId) ||
          personalReach.crossDepartment(from, target)
        );
      };
      if (!id) {
        const outstanding = coordinator.outstandingFor(fromThreadId).flatMap((n) => {
          const row = coordinator.status(n.id)?.assignment;
          return row && reachable(row) ? [shape(row)] : [];
        });
        return json(res, 200, { outstanding });
      }
      if (capability.delegatedThisTurn?.has(id)) {
        return json(res, 409, {
          error: `Assignment ${id} was handed out during this turn. Finish your response now so the teammate can work; ${sameTurnReturns(coordinator.status(id)?.assignment.reply)}. Do not check or wait for it until a later turn.`,
          sentThisTurn: true,
        });
      }
      const waitMs = Math.min(Math.max(Number(url.searchParams.get("wait_ms")) || 0, 0), 240_000);
      const deadline = Date.now() + waitMs;
      const settled = new Set(["completed", "failed", "cancelled"]);
      for (;;) {
        deps.requireActive();
        const status = coordinator.status(id);
        if (!status) return json(res, 404, { error: "unknown assignment id" });
        const refused = readRefusal(status.assignment);
        if (refused) return json(res, 403, { error: refused });
        if (!reachable(status.assignment)) {
          return json(res, 403, { error: "Result withheld: team access changed while the teammate was working" });
        }
        if (settled.has(status.assignment.status) || Date.now() >= deadline) {
          const sentHere = coordinator.node(status.assignment.rootId)?.threadId === fromThreadId; // only the sending conversation takes its results
          if (external && !status.assignment.parentId && sentHere) {
            const lanes = new Map<string, { botId?: string; threadId?: string; runId?: string }>();
            for (const item of status.inbox) {
              if (item.deliveredAt !== undefined) continue;
              lanes.set(`${item.ownerBotId}\u0000${item.ownerThreadId}\u0000${item.ownerRunId}`, {
                ...(item.ownerBotId !== undefined ? { botId: item.ownerBotId } : {}),
                ...(item.ownerThreadId !== undefined ? { threadId: item.ownerThreadId } : {}),
                ...(item.ownerRunId !== undefined ? { runId: item.ownerRunId } : {}),
              });
            }
            for (const lane of lanes.values()) coordinator.poll(lane);
          }
          const current = coordinator.status(id) ?? status;
          return json(res, 200, {
            assignment: shape(current.assignment),
            children: current.children.map(shape),
            inbox: current.inbox,
            ...(sentHere ? {} : { sentElsewhere: true }),
          });
        }
        await new Promise((wake) => setTimeout(wake, waitStepMs));
      }
    }

    if (method === "POST" && path === "/api/internal/coordinate-bots") {
      const parsed = z.object({
        groupId: z.string().min(1).max(128).optional(),
        botIds: z.array(z.string().min(1).max(128)).min(1).max(4).refine((ids) => new Set(ids).size === ids.length),
        message: z.string().trim().min(1).max(coordinateMessageMax),
        reason: z.string().trim().max(200).optional(),
        rework: z.boolean().default(false),
        thread: z.string().trim().min(1).max(128).default("standing"),
        title: z.string().trim().max(80).refine(fitsOnOneLine).optional(),
        reply: z.enum(["resume", "none"]).default("resume"),
        consult: z.boolean().default(false),
        inMyFolder: z.boolean().optional(),
        done_when: z.string().trim().max(1000).optional(),
        answers: z.string().trim().min(1).max(128).optional(),
        files: handoffFilesSchema,
      }).safeParse(await deps.readBody());
      if (!parsed.success) {
        return json(res, 400, {
          error: coordinateTooLong(parsed.error.issues)
            ?? `Provide 1-4 distinct botIds and a message of 1-${coordinateMessageMax} characters; thread is standing, new or the id of a thread you opened on that teammate, title one line of at most 80 characters, reply is resume or none, consult is a boolean, done_when at most 1000 characters, files at most 5 paths.`,
        });
      }
      const { groupId, botIds, message, reason, rework, thread, title, reply, consult, inMyFolder, done_when: doneWhen, answers, files: paths } = parsed.data;
      const reworkRefused = rework
        ? reworkCap.take(deps.reworkRequestKey(capability.threadId), botIds, (id) => store.bot(id)?.name ?? "that teammate")
        : null;
      if (reworkRefused) return json(res, 400, { error: reworkRefused });
      const result = await handoffFiles.coordinate({
        paths,
        answers,
        senderId: from.id,
        recipients: botIds.length,
        saveOne: (filePath) => deps.saveTurnFileForHandoff(filePath),
        send: (files) =>
          deps.coordinateBots({
            groupId,
            botIds,
            message,
            reason: reason || undefined,
            rework,
            thread,
            title: title || undefined,
            reply,
            consult,
            inMyFolder,
            doneWhen: doneWhen || undefined,
            ...(answers ? { answers } : {}),
            ...(files ? { files } : {}),
          }),
      });
      refusedHandoffs.settled(capability.threadId, from, botIds, result.status);
      return json(res, result.status, result.body);
    }

    if (method === "POST" && path === "/api/internal/post-to-thread") {
      const fromRun = deps.activeRoutineRunForTurn(capability.threadId);
      const posted = await runPostToThread(await deps.readBody(), {
        senderId: from.id,
        fromThreadId: capability.threadId,
        store,
        coordinateBots: deps.coordinateBots,
        waitsOn: (threadId) => threadWaitsOn(coordinator, capability.roomHandoffId ?? capability.generation, threadId),
      });
      if (posted.status === 200) automationReports.postedElsewhere(fromRun);
      return json(res, posted.status, posted.body);
    }

    if (method === "GET" && path === "/api/internal/room-targets") {
      const source = store.groupByThread(capability.threadId);
      if (source && (source.dm || !source.memberIds.includes(from.id))) {
        return json(res, 403, { error: "Coordination needs a room you are a member of, or your own conversation." });
      }
      const address = { groupId: source?.id, threadId: capability.threadId, botId: from.id };
      const problem = deps.roomHandoffProblem(address);
      if (problem) return json(res, 403, { error: problem });
      const rooms = store.groups.filter((g) => !g.dm).map((g) => ({
        id: g.id,
        name: g.name,
        workingFolder: g.cwd || null,
        members: g.memberIds
          .map((id) => store.bot(id))
          .filter(
            (b) =>
              b &&
              b.id !== from.id &&
              !deps.roomHandoffProblem({ groupId: g.id, threadId: g.id === source?.id ? address.threadId : g.threadId, botId: b.id }, address),
          )
          .map((b) => ({ id: b!.id, name: b!.name, title: b!.title, busy: b!.busy })),
      })).filter((g) => g.members.length);
      return json(res, 200, {
        currentRoom: source ? { id: source.id, name: source.name, workingFolder: source.cwd || null } : null,
        bots: personalReach.peers(store.bots, from, capability.threadId).map((bot) => ({
          id: bot.id,
          name: bot.name,
          title: bot.title,
          section: bot.section,
          busy: bot.busy,
        })),
        rooms,
        note: "Each bot uses its own environment and permissions. To give a teammate a file, pass it with coordinate_bots files; a bare path only works when the recipient can already read it.",
      });
    }

    if (method === "POST" && path === "/api/internal/retry-thread") {
      const body = await deps.readBody();
      const fromThreadId = capability.threadId;
      if (!chiefLevel(from) || from.hidden) {
        return json(res, 403, { error: "only a Chief of Staff can retry a teammate's thread" });
      }
      // `toBotId`/`toThreadId`: the guard above reads bare botId/threadId as the caller's own identity.
      const botId = typeof body.toBotId === "string" ? body.toBotId : "";
      const threadId = typeof body.toThreadId === "string" ? body.toThreadId : "";
      const note = typeof body.note === "string" ? body.note.trim() : "";
      const target = store.bot(botId);
      if (!target || target.id === from.id) return json(res, 404, { error: "no such teammate" });
      if (!canManage(from, target)) {
        return json(res, 403, { error: "that bot is not on this Chief's team — call list_bots for the ones you can reach" });
      }
      if (store.groupByThread(threadId)) {
        return json(res, 400, { error: "that is a room thread — use coordinate_bots in the room instead" });
      }
      const task = store.taskByThread(target.id, threadId);
      if (!task || (cloudTeam && !deps.teamReadableFrom(fromThreadId)(threadId))) {
        return json(res, 404, { error: "no such thread on that bot" });
      }
      if (!deps.outsideLineageMayReach(fromThreadId, threadId)) {
        return json(res, 403, { error: OUTSIDE_STAYS_HERE });
      }
      deps.requireActive();
      let retried: "request" | "turn" | { queued: true };
      try {
        retried = await deps.retryThread({
          chief: from,
          bot: target,
          threadId,
          note,
          unattended: deps.isUnattended(from.id, fromThreadId),
          ...(store.groupByThread(fromThreadId) ? {} : { coordinateBots: deps.coordinateBots }),
        });
      } catch (error) {
        return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
      }
      if (typeof retried === "object") {
        store.appendMessage(fromThreadId, {
          role: "bot",
          kind: "activity",
          tool: { name: serverLine(deps.threadLanguage(fromThreadId), "server.chief.retryQueued", { name: target.name, title: task.title }), ok: true },
          threadRef: { botId: target.id, threadId, title: task.title },
        });
        return json(res, 200, {
          queued: true,
          message: `${target.name} is busy right now, so the retry of thread #${task.title} is queued and starts by itself when ${target.name} frees up. Its result stays in that thread; you are not woken for it — do not report this hand-off as failed and do not retry again.`,
        });
      }
      store.appendMessage(fromThreadId, {
        role: "bot",
        kind: "activity",
        tool: { name: `Retried ${target.name}'s thread #${task.title}`, ok: true },
        threadRef: { botId: target.id, threadId, title: task.title },
      });
      return json(res, 200, { started: true, message: retriedMessage(target.name, task.title, retried) });
    }

    // post_to_room appends role "bot", never "user" (which would start a round of real turns), starts no turn, and takes membership from the record.
    if (method === "POST" && path === "/api/internal/post-to-room") {
      const fromRun = deps.activeRoutineRunForTurn(capability.threadId);
      const body = await deps.readBody();
      const fromThreadId = capability.threadId;
      const owner = deps.connectorThread(from.id, fromThreadId);
      if (!owner) return json(res, 403, { error: "source conversation does not belong to sender" });
      const groupId = String(body.groupId ?? "").trim();
      const message = String(body.message ?? "").trim();
      const attachVoiceNote = body.attachVoiceNote === true;
      if (body.attachVoiceNote !== undefined && typeof body.attachVoiceNote !== "boolean") {
        return json(res, 400, { error: "attachVoiceNote must be true or false" });
      }
      if (!groupId || !message) {
        return json(res, 400, { error: "post_to_room needs group_id (from list_rooms) and message" });
      }
      if ((capability.roomPosts ?? 0) >= maxRoomPostsPerTurn) {
        automationReports.keepReply(fromRun);
        return json(res, 429, {
          error: `You have already posted ${maxRoomPostsPerTurn} times this turn, which is the limit. Do not retry — finish your turn and say anything further to the user directly.`,
        });
      }
      if (message.length > roomPostMaxChars) {
        automationReports.keepReply(fromRun);
        return json(res, 400, {
          error: `a room post is at most ${roomPostMaxChars} characters — post the short version and keep the detail in your own reply`,
        });
      }
      let room = store.group(groupId);
      if (!room) {
        return json(res, 404, { error: "no such room — call list_rooms and copy the exact id from the result" });
      }
      if (!deps.outsideLineageMayReach(fromThreadId, room.threadId)) {
        return json(res, 403, { error: OUTSIDE_STAYS_HERE });
      }
      if (room.id === owner.group?.id) {
        automationReports.keepReply(fromRun);
        return json(res, 409, { error: "you are already speaking in that room — say it in your reply instead" });
      }
      const eligibility = deps.roomPostEligibility(from, room, fromThreadId);
      if (!eligibility.ok) return json(res, eligibility.status, { error: eligibility.error });
      const sameName = roomPostRefusal(body.mentionIds, message, room, (id) => store.bot(id));
      if (sameName) return json(res, sameName.status, { error: sameName.error });
      // The budget is read BEFORE any approval card and CHARGED only on the path that actually appends.
      const askBudget = (bot: BotRecord, group: GroupRecord) => {
        const attempt: RoomPostAttempt = {
          botId: bot.id,
          botName: bot.name,
          text: message,
          now: Date.now(),
        };
        const askedAt = owner.group ? undefined : deps.personAskAt(fromThreadId);
        const spokeAt = Math.max(deps.lastHumanRoomMessageAt(group) ?? -Infinity, askedAt ?? -Infinity);
        if (Number.isFinite(spokeAt)) attempt.lastHumanAt = spokeAt;
        return decideRoomPost(roomPostBudgets.get(group.id) ?? emptyRoomPostBudget(), attempt);
      };
      // A refusal is stored, an allowance is not: losing a refusal would let a ring re-form one call later.
      const preflight = askBudget(from, room);
      if (!preflight.allowed) {
        roomPostBudgets.delete(room.id);
        if (roomPostBudgets.size >= 1_000) roomPostBudgets.delete(roomPostBudgets.keys().next().value!);
        roomPostBudgets.set(room.id, preflight.budget);
        automationReports.keepReply(fromRun);
        return json(res, 429, { error: preflight.message });
      }
      let poster = from;
      if (deps.peerReviewRequired(from, fromThreadId)) {
        const verdict = await askPeerApproval(approvalBus, from, { id: room.id, name: room.name }, message, "post_to_room", fromThreadId);
        deps.requireActive();
        if (verdict !== "allow") return json(res, 200, peerApprovalFailure(verdict));
        const freshFrom = store.bot(from.id);
        const freshRoom = store.group(groupId);
        if (!freshFrom || !freshRoom) return json(res, 404, { error: "that bot or room no longer exists" });
        const stillEligible = deps.roomPostEligibility(freshFrom, freshRoom, fromThreadId);
        if (!stillEligible.ok) return json(res, stillEligible.status, { error: stillEligible.error });
        poster = freshFrom;
        room = freshRoom;
      }
      const decision = askBudget(poster, room);
      roomPostBudgets.delete(room.id);
      if (roomPostBudgets.size >= 1_000) roomPostBudgets.delete(roomPostBudgets.keys().next().value!);
      roomPostBudgets.set(room.id, decision.budget);
      if (!decision.allowed) {
        automationReports.keepReply(fromRun);
        return json(res, 429, { error: decision.message });
      }
      // Reading the mark keeps its window alive through a turn that only posts; an aged-out mark would hand the next hop to auto-approve.
      const unattended = deps.isUnattended(poster.id, capability.threadId);
      let attachedVoiceNote = false;
      let stagedAttachments: NonNullable<Message["attachments"]> = [];
      let detachParkedAudio: (() => void) | undefined;
      if (attachVoiceNote) {
        const parkedAudio = deps.parkedTurnAudio();
        if (!parkedAudio.audio.length) {
          return json(res, 400, { error: "no voice note to attach — call send_voice_note in this turn first" });
        }
        stagedAttachments = parkedAudio.audio.map((attachment) => ({
          kind: "audio" as const,
          path: attachment.path,
          mime: attachment.mime,
          ...(attachment.text?.trim() ? { text: redactSecretsInText(attachment.text.trim()) } : {}),
        }));
        attachedVoiceNote = true;
        // Unpark only after the append lands: a persistence failure must leave the clip parked.
        detachParkedAudio = parkedAudio.detach;
      }
      const posted = store.appendMessage(room.threadId, {
        role: "bot",
        kind: "text",
        text: message,
        from: { botId: poster.id, name: poster.name, color: poster.color },
        peerPost: unattended ? { unattended: true } : {},
        ...(attachedVoiceNote ? { attachments: stagedAttachments } : {}),
      });
      capability.roomPosts = (capability.roomPosts ?? 0) + 1;
      detachParkedAudio?.();
      store.markGroupThreadUnread(room.id, room.threadId, true);
      const chip: Omit<Message, "id" | "at"> = {
        role: "bot",
        kind: "activity",
        tool: { name: serverLine(deps.threadLanguage(fromThreadId), "server.rooms.postedIn", { room: room.name }), ok: true },
        comm: { groupId: room.id, withBotId: poster.id, withName: room.name, withColor: poster.color },
      };
      if (owner.group) chip.from = { botId: poster.id, name: poster.name, color: poster.color };
      store.appendMessage(fromThreadId, chip);
      automationReports.postedElsewhere(fromRun); // a run's room post is its report
      return json(res, 201, { ok: true, messageId: posted.id, roomName: room.name, attachedVoiceNote });
    }

    return PASS;
  };
}
