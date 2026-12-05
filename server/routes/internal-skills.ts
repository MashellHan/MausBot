import { isSkillSwitchAction, type SkillSwitchAction } from "../../shared/skill-request.ts";
import { roomSkillsRefusal } from "../agents-turn.ts";
import { appendDecision } from "../decision-log.ts";
import { ownSkillWriteApplies, type DirectApply } from "../direct-apply.ts";
import { gitAudience } from "../github/git-access.ts";
import { skillImportToken } from "../skill-fetch.ts";
import { learnSource } from "../skill-learn.ts";
import { skillWriteRequest } from "../skill-patch.ts";
import { importedSkillRequest, parseSkillManageReferences } from "../skill-request-card.ts";
import { listStagedSkillWrites, rejectStagedSkillWrite, stageSkillWrite, type SkillListing, type StagedSkillWrite } from "../skills.ts";
import { personRuleSkillTexts } from "../skills-index.ts";
import type { BotRecord } from "../store.ts";
import { TURN_ENDED_REFUSAL } from "../turn-dispatch-guard.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface InternalSkillsCapability {
  threadId: string;
  generation: string;
  skillAuthoring: boolean;
  skillCwd?: string | null;
  roomHandoffId?: string;
}

export interface InternalSkillsRouteDeps {
  dataDir: string;
  from: BotRecord;
  capability: InternalSkillsCapability;
  callSignal: AbortSignal;
  readBody(): Promise<Record<string, unknown>>;
  skillAuthoringEnabled(): boolean;
  isActive(): boolean;
  isRoomThread(threadId: string): boolean;
  ownsThread(botId: string, threadId: string): boolean;
  listBotSkills(bot: BotRecord, threadId: string, cwd: string | null, includeVm: boolean): SkillListing[];
  readBotSkillFile(bot: BotRecord, name: string): string | null;
  stagedSkillListing(staged: StagedSkillWrite): Omit<StagedSkillWrite, "files" | "baseSha256" | "baseAppliedStageId">;
  skillsHost: {
    harnessListing(botId: string, skills: SkillListing[]): Array<SkillListing & { revision?: string }>;
    harnessRename(
      from: BotRecord,
      threadId: string,
      name: string,
      to: string,
      baseRevision: unknown,
      direct: DirectApply | null,
    ): [status: number, body: Record<string, unknown>];
    editable(botId: string, name: string): boolean;
    harnessUpdate(
      from: BotRecord,
      threadId: string,
      name: string,
      skillMd: string,
      gist: unknown,
      baseRevision: unknown,
      direct: DirectApply | null,
    ): [status: number, body: Record<string, unknown>];
  };
  teammateSkills: {
    stage(
      from: BotRecord,
      threadId: string,
      body: Record<string, unknown>,
      direct: DirectApply | null,
    ): { status: number; body: Record<string, unknown> };
  };
  allBotsSkills: {
    stage(
      from: BotRecord,
      threadId: string,
      received: Record<string, unknown>,
      direct: () => DirectApply | null,
      withImport: (body: Record<string, unknown>) => Promise<Record<string, unknown> | { importError: string }>,
      active: () => boolean,
      actsFor?: () => string | null,
    ): Promise<{ status: number; body: Record<string, unknown> } | null>;
  };
  skillSwitch: {
    stage(
      from: BotRecord,
      threadId: string,
      action: SkillSwitchAction,
      body: Record<string, unknown>,
      direct: DirectApply | null,
    ): { status: number; body: Record<string, unknown> };
  };
  appliesDirectly(botId: string, threadId: string): DirectApply | null;
  actsFor(): string | null;
  skillProposalPersistence(
    botId: string,
    threadId: string,
    opensCard?: boolean,
  ): { ok: true } | { ok: false; status: number; error: string };
  applyOwnStagedSkill(
    from: BotRecord,
    threadId: string,
    staged: StagedSkillWrite,
    direct: DirectApply,
  ): ({ result: SkillListing; settlementPending?: true; message?: string } | { error: string }) & {
    shared?: string;
    shareError?: string;
  };
  appendSkillRequestCard(args: {
    botId: string;
    threadId: string;
    staged: StagedSkillWrite;
  }): { requestId: string; summary: string };
  listStagedSkillWrites?: typeof listStagedSkillWrites;
  stageSkillWrite?: typeof stageSkillWrite;
  rejectStagedSkillWrite?: typeof rejectStagedSkillWrite;
  appendDecision?: typeof appendDecision;
  personRuleSkillTexts?: typeof personRuleSkillTexts;
  importedSkillRequest?: typeof importedSkillRequest;
  skillImportToken?: typeof skillImportToken;
  gitAudience?: typeof gitAudience;
}

/** Only dispatch inside the internal capability gate: `from` and `capability` come from the caller's capability. */
export function createInternalSkillsRoutes(deps: InternalSkillsRouteDeps): RouteHandler {
  const {
    dataDir,
    from,
    capability,
    callSignal,
    skillsHost,
    teammateSkills,
    allBotsSkills,
    skillSwitch,
  } = deps;
  const listStaged = deps.listStagedSkillWrites ?? listStagedSkillWrites;
  const stageWrite = deps.stageSkillWrite ?? stageSkillWrite;
  const rejectStaged = deps.rejectStagedSkillWrite ?? rejectStagedSkillWrite;
  const recordDecision = deps.appendDecision ?? appendDecision;
  const ruleSkillTexts = deps.personRuleSkillTexts ?? personRuleSkillTexts;
  const resolveImport = deps.importedSkillRequest ?? importedSkillRequest;
  const importToken = deps.skillImportToken ?? skillImportToken;
  const audienceFor = deps.gitAudience ?? gitAudience;

  return async ({ res, path, method, json }) => {
    if (method === "GET" && path === "/api/internal/skills") {
      if (!deps.skillAuthoringEnabled()) return json(res, 403, { error: "skill authoring is not enabled in Settings" });
      if (!capability.skillAuthoring) {
        return json(res, 403, {
          error: deps.isRoomThread(capability.threadId)
            ? roomSkillsRefusal(Boolean(capability.roomHandoffId))
            : "skill authoring is not enabled for this turn",
        });
      }
      const fromThreadId = capability.threadId;
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      return json(res, 200, {
        skills: skillsHost.harnessListing(from.id, deps.listBotSkills(from, fromThreadId, capability.skillCwd ?? null, false)),
        staged: listStaged(from.id).map(deps.stagedSkillListing),
      });
    }
    if (method === "POST" && path === "/api/internal/skills/stage") {
      if (!deps.skillAuthoringEnabled()) return json(res, 403, { error: "skill authoring is not enabled in Settings" });
      if (!capability.skillAuthoring) {
        return json(res, 403, {
          error: deps.isRoomThread(capability.threadId)
            ? roomSkillsRefusal(Boolean(capability.roomHandoffId))
            : "skill authoring is not enabled for this turn",
        });
      }
      const received = skillWriteRequest(
        await deps.readBody(),
        (name) => deps.readBotSkillFile(from, name),
        () => ruleSkillTexts(from.id),
      );
      if ("patchError" in received) return json(res, 422, { error: received.patchError });
      const fromThreadId = capability.threadId;
      if (!deps.ownsThread(from.id, fromThreadId)) {
        return json(res, 403, { error: "source conversation does not belong to sender" });
      }
      if (received.action === "teammates") {
        const staged = teammateSkills.stage(from, fromThreadId, received, deps.appliesDirectly(from.id, fromThreadId));
        return json(res, staged.status, staged.body);
      }
      const everywhere = await allBotsSkills.stage(
        from,
        fromThreadId,
        received,
        () => deps.appliesDirectly(from.id, fromThreadId),
        (asked) => resolveImport(asked, fetch, callSignal, () => importToken(audienceFor(fromThreadId))),
        () => deps.isActive() && deps.skillAuthoringEnabled(),
        () => deps.actsFor(),
      );
      if (everywhere) return json(res, everywhere.status, everywhere.body);
      if (isSkillSwitchAction(received.action)) {
        const staged = skillSwitch.stage(from, fromThreadId, received.action, received, deps.appliesDirectly(from.id, fromThreadId));
        return json(res, staged.status, staged.body);
      }
      if (received.action === "rename") {
        const renamed = skillsHost.harnessRename(
          from,
          fromThreadId,
          typeof received.skill_name === "string" ? received.skill_name.trim() : "",
          typeof received.new_name === "string" ? received.new_name.trim() : "",
          received.base_revision,
          deps.appliesDirectly(from.id, fromThreadId),
        );
        return json(res, renamed[0], renamed[1]);
      }
      const body = await resolveImport(received, fetch, callSignal, () => importToken(audienceFor(fromThreadId)));
      if ("importError" in body) return json(res, 422, { error: body.importError });
      if (!deps.isActive()) return json(res, 401, { error: TURN_ENDED_REFUSAL });
      if (!deps.skillAuthoringEnabled()) return json(res, 403, { error: "skill authoring is not enabled in Settings" });
      const level = deps.appliesDirectly(from.id, fromThreadId);
      const direct = ownSkillWriteApplies(level, received.action === "import");
      const persistence = deps.skillProposalPersistence(from.id, fromThreadId, !direct);
      if (!persistence.ok) return json(res, persistence.status, { error: persistence.error });
      const action = body.action === "create" || body.action === "update" ? body.action : "";
      if (!action) return json(res, 400, { error: 'action must be "create", "update" or "import"' });
      const skillMd = typeof body.skill_md === "string" ? body.skill_md : "";
      if (!skillMd.trim()) {
        return json(res, 400, { error: 'skill_manage needs skill_md: the full SKILL.md including YAML frontmatter, for example ---\\nname: file-expense\\ndescription: Files an expense in the company portal.\\n---\\n\\n# File expense\\n' });
      }
      const source = typeof body.source === "string" ? body.source.trim() : "";
      if (!source) return json(res, 400, { error: 'source must be a URL, folder, or "conversation"' });
      const targetName = typeof body.skill_name === "string" ? body.skill_name.trim() : "";
      if (action === "update" && !targetName) {
        return json(res, 400, { error: "skill_name is required when action is update" });
      }
      const references = parseSkillManageReferences(body.references);
      if ("error" in references) return json(res, 400, references);
      if (action === "update" && skillsHost.editable(from.id, targetName)) {
        return references.length
          ? json(res, 400, { error: "A skill shared through the team library cannot keep reference files yet; put that guidance in SKILL.md." })
          : json(res, ...skillsHost.harnessUpdate(from, fromThreadId, targetName, skillMd, body.gist, body.base_revision, level));
      }
      const staged = stageWrite(from.id, {
        action,
        targetName: targetName || undefined,
        files: [{ path: "SKILL.md", content: skillMd }, ...references],
        gist: typeof body.gist === "string" ? body.gist : undefined,
        source: learnSource(source),
      });
      if ("error" in staged) return json(res, 422, { error: staged.error });
      if (direct) {
        const applied = deps.applyOwnStagedSkill(from, fromThreadId, staged, direct);
        if ("error" in applied) return json(res, 422, { state: "failed", error: applied.error });
        return json(res, 201, {
          state: "applied",
          stagedId: staged.id,
          name: staged.name,
          action: staged.action,
          gist: staged.gist,
          warnings: staged.warnings,
          ...applied,
          summary: `Skill ${staged.name} ${staged.action === "create" ? "enabled" : "updated"}.`,
        });
      }
      let card: ReturnType<InternalSkillsRouteDeps["appendSkillRequestCard"]>;
      try {
        card = deps.appendSkillRequestCard({ botId: from.id, threadId: fromThreadId, staged });
      } catch (error) {
        rejectStaged(from.id, staged.id);
        throw error;
      }
      recordDecision(dataDir, {
        threadId: fromThreadId,
        requestId: card.requestId,
        botId: from.id,
        botName: from.name,
        tool: "stage_skill",
        summary: card.summary,
        decision: "card-shown",
        source: "skill",
      });
      return json(res, 201, {
        state: "pending",
        stagedId: staged.id,
        name: staged.name,
        action: staged.action,
        gist: staged.gist,
        warnings: staged.warnings,
        summary: card.summary,
      });
    }
    return PASS;
  };
}
