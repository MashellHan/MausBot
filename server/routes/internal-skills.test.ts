import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import { roomSkillsRefusal } from "../agents-turn.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SkillListing, StagedSkillWrite } from "../skills.ts";
import type { BotRecord } from "../store.ts";
import { TURN_ENDED_REFUSAL } from "../turn-dispatch-guard.ts";
import {
  createInternalSkillsRoutes,
  type InternalSkillsCapability,
  type InternalSkillsRouteDeps,
} from "./internal-skills.ts";
import { PASS } from "./table.ts";

const SAMPLE_SKILL_MD = "---\nname: file-expense\ndescription: Files an expense.\n---\n\n# File expense\n";

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Maus",
    ...overrides,
  } as unknown as BotRecord;
}

function makeListing(overrides: Partial<SkillListing> = {}): SkillListing {
  return {
    name: "file-expense",
    description: "Files an expense.",
    enabled: true,
    source: "learn:conversation",
    sha256: "a".repeat(64),
    editable: true,
    ...overrides,
  } as unknown as SkillListing;
}

function makeStaged(overrides: Partial<StagedSkillWrite> = {}): StagedSkillWrite {
  return {
    id: "stage-1",
    action: "create",
    name: "file-expense",
    gist: "Files an expense.",
    source: "learn:conversation",
    files: [{ path: "SKILL.md", content: SAMPLE_SKILL_MD }],
    sha256: "b".repeat(64),
    warnings: [],
    skippedFiles: [],
    createdAt: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

interface HarnessOptions {
  body?: Record<string, unknown>;
  capability?: Partial<InternalSkillsCapability>;
  deps?: Partial<InternalSkillsRouteDeps>;
}

function makeHarness(options: HarnessOptions = {}) {
  const from = makeBot();
  const capability: InternalSkillsCapability = {
    threadId: "thread-1",
    generation: "gen-1",
    skillAuthoring: true,
    skillCwd: "/workspace/task",
    ...options.capability,
  };
  const stagedItem = makeStaged();
  const listingItem = makeListing();

  const mocks = {
    listBotSkills: vi.fn((_bot: BotRecord, _threadId: string, _cwd: string | null, _includeVm: boolean) => [listingItem]),
    readBotSkillFile: vi.fn((_bot: BotRecord, _name: string): string | null => null),
    stagedSkillListing: vi.fn((staged: StagedSkillWrite) => {
      const { files: _files, baseSha256: _baseSha256, baseAppliedStageId: _baseAppliedStageId, ...rest } = staged;
      return rest;
    }),
    harnessListing: vi.fn((_botId: string, skills: SkillListing[]) => skills.map((s) => ({ ...s, revision: "aaaa1111" }))),
    harnessRename: vi.fn(
      (_from: BotRecord, _threadId: string, _name: string, _to: string, _baseRevision: unknown, _direct: "full-access" | "level" | "self" | null): [number, Record<string, unknown>] =>
        [201, { state: "applied", name: "renamed-skill", action: "rename", summary: "Renamed." }],
    ),
    editable: vi.fn((_botId: string, _name: string) => false),
    harnessUpdate: vi.fn(
      (_from: BotRecord, _threadId: string, _name: string, _skillMd: string, _gist: unknown, _baseRevision: unknown, _direct: "full-access" | "level" | "self" | null): [number, Record<string, unknown>] =>
        [201, { state: "applied", name: "shared-skill", action: "update", summary: "Shared skill shared-skill updated.", shared: "Shared with Beta." }],
    ),
    teammateStage: vi.fn(() => ({ status: 201, body: { state: "applied", teammates: true } })),
    allBotsStage: vi.fn<InternalSkillsRouteDeps["allBotsSkills"]["stage"]>(async () => null),
    skillSwitchStage: vi.fn(() => ({ status: 201, body: { state: "applied", switched: true } })),
    appliesDirectly: vi.fn((): "full-access" | "level" | "self" | null => "level"),
    actsFor: vi.fn((): string | null => "person-1"),
    skillProposalPersistence: vi.fn((): { ok: true } | { ok: false; status: number; error: string } => ({ ok: true })),
    applyOwnStagedSkill: vi.fn(() => ({ result: listingItem })),
    appendSkillRequestCard: vi.fn(() => ({ requestId: "req-1", summary: "Enable skill file-expense" })),
    listStagedSkillWrites: vi.fn(() => [stagedItem]),
    stageSkillWrite: vi.fn((): StagedSkillWrite | { error: string } => stagedItem),
    rejectStagedSkillWrite: vi.fn(() => ({ rejected: true }) as unknown as ReturnType<NonNullable<InternalSkillsRouteDeps["rejectStagedSkillWrite"]>>),
    appendDecision: vi.fn(),
    personRuleSkillTexts: vi.fn(() => [] as string[]),
    importedSkillRequest: vi.fn(async (body: Record<string, unknown>): Promise<Record<string, unknown> | { importError: string }> => body),
    skillImportToken: vi.fn(async () => ({ token: null })),
    gitAudience: vi.fn(() => "audience-1"),
  };

  const deps: InternalSkillsRouteDeps = {
    dataDir: "/tmp/maus-test-data",
    from,
    capability,
    callSignal: new AbortController().signal,
    readBody: vi.fn(async () => options.body ?? {}),
    skillAuthoringEnabled: () => true,
    isActive: () => true,
    isRoomThread: () => false,
    ownsThread: () => true,
    listBotSkills: mocks.listBotSkills,
    readBotSkillFile: mocks.readBotSkillFile,
    stagedSkillListing: mocks.stagedSkillListing,
    skillsHost: {
      harnessListing: mocks.harnessListing,
      harnessRename: mocks.harnessRename,
      editable: mocks.editable,
      harnessUpdate: mocks.harnessUpdate,
    },
    teammateSkills: { stage: mocks.teammateStage },
    allBotsSkills: { stage: mocks.allBotsStage },
    skillSwitch: { stage: mocks.skillSwitchStage },
    appliesDirectly: mocks.appliesDirectly,
    actsFor: mocks.actsFor,
    skillProposalPersistence: mocks.skillProposalPersistence,
    applyOwnStagedSkill: mocks.applyOwnStagedSkill,
    appendSkillRequestCard: mocks.appendSkillRequestCard,
    listStagedSkillWrites: mocks.listStagedSkillWrites,
    stageSkillWrite: mocks.stageSkillWrite,
    rejectStagedSkillWrite: mocks.rejectStagedSkillWrite,
    appendDecision: mocks.appendDecision,
    personRuleSkillTexts: mocks.personRuleSkillTexts,
    importedSkillRequest: mocks.importedSkillRequest as unknown as InternalSkillsRouteDeps["importedSkillRequest"],
    skillImportToken: mocks.skillImportToken,
    gitAudience: mocks.gitAudience,
    ...options.deps,
  };

  const handler = createInternalSkillsRoutes(deps);

  async function call(method: string, path: string) {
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

  return { call, mocks, deps, stagedItem, listingItem };
}

describe("createInternalSkillsRoutes", () => {
  it("returns PASS for non-matching routes and methods", async () => {
    const { call } = makeHarness();
    expect((await call("GET", "/api/internal/other")).result).toBe(PASS);
    expect((await call("POST", "/api/internal/skills")).result).toBe(PASS);
    expect((await call("GET", "/api/internal/skills/stage")).result).toBe(PASS);
  });

  describe("GET /api/internal/skills", () => {
    it("refuses when skill authoring is disabled in Settings", async () => {
      const { call } = makeHarness({ deps: { skillAuthoringEnabled: () => false } });
      const { response } = await call("GET", "/api/internal/skills");
      expect(response).toEqual({ status: 403, body: { error: "skill authoring is not enabled in Settings" } });
    });

    it("refuses when capability.skillAuthoring is false on a direct turn vs a room turn", async () => {
      const direct = makeHarness({ capability: { skillAuthoring: false }, deps: { isRoomThread: () => false } });
      expect((await direct.call("GET", "/api/internal/skills")).response).toEqual({
        status: 403,
        body: { error: "skill authoring is not enabled for this turn" },
      });

      const roomFollowUp = makeHarness({ capability: { skillAuthoring: false }, deps: { isRoomThread: () => true } });
      expect((await roomFollowUp.call("GET", "/api/internal/skills")).response).toEqual({
        status: 403,
        body: { error: roomSkillsRefusal(false) },
      });

      const roomHandoff = makeHarness({
        capability: { skillAuthoring: false, roomHandoffId: "handoff-1" },
        deps: { isRoomThread: () => true },
      });
      expect((await roomHandoff.call("GET", "/api/internal/skills")).response).toEqual({
        status: 403,
        body: { error: roomSkillsRefusal(true) },
      });
    });

    it("refuses when the source conversation does not belong to sender", async () => {
      const { call } = makeHarness({ deps: { ownsThread: () => false } });
      const { response } = await call("GET", "/api/internal/skills");
      expect(response).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
    });

    it("returns harness skills and staged skill listings", async () => {
      const { call, mocks, stagedItem } = makeHarness({ capability: { skillCwd: undefined } });
      const { response } = await call("GET", "/api/internal/skills");
      expect(mocks.listBotSkills).toHaveBeenCalledWith(expect.objectContaining({ id: "bot-1" }), "thread-1", null, false);
      expect(mocks.harnessListing).toHaveBeenCalledTimes(1);
      expect(mocks.listStagedSkillWrites).toHaveBeenCalledWith("bot-1");
      const { files: _files, baseSha256: _base, baseAppliedStageId: _applied, ...expectedStaged } = stagedItem;
      expect(response).toEqual({
        status: 200,
        body: {
          skills: [expect.objectContaining({ name: "file-expense", revision: "aaaa1111" })],
          staged: [expectedStaged],
        },
      });
    });
  });

  describe("POST /api/internal/skills/stage", () => {
    it("refuses when Settings or turn capability disallows skill authoring or sender does not own thread", async () => {
      const off = makeHarness({ deps: { skillAuthoringEnabled: () => false } });
      expect((await off.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 403,
        body: { error: "skill authoring is not enabled in Settings" },
      });

      const turnOff = makeHarness({ capability: { skillAuthoring: false }, deps: { isRoomThread: () => true } });
      expect((await turnOff.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 403,
        body: { error: roomSkillsRefusal(false) },
      });

      const notOwned = makeHarness({ body: { action: "create" }, deps: { ownsThread: () => false } });
      expect((await notOwned.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 403,
        body: { error: "source conversation does not belong to sender" },
      });
    });

    it("returns 422 when skillWriteRequest reports a patchError", async () => {
      const { call } = makeHarness({ body: { action: "patch", skill_name: "" } });
      const { response } = await call("POST", "/api/internal/skills/stage");
      expect(response).toEqual({
        status: 422,
        body: { error: "skill_manage patch needs skill_name: the exact name from skills_list." },
      });
    });

    it("routes action teammates to teammateSkills.stage", async () => {
      const body = { action: "teammates", changes: [] };
      const { call, mocks } = makeHarness({ body });
      const { response } = await call("POST", "/api/internal/skills/stage");
      expect(mocks.teammateStage).toHaveBeenCalledWith(expect.objectContaining({ id: "bot-1" }), "thread-1", body, "level");
      expect(response).toEqual({ status: 201, body: { state: "applied", teammates: true } });
    });

    it("routes everywhere requests when allBotsSkills.stage claims them and wires its callbacks", async () => {
      let activeCheck: boolean | undefined;
      let requester: string | null | undefined;
      let directCheck: string | null | undefined;
      const { call, mocks } = makeHarness({
        body: { action: "create", all_bots: true, skill_md: SAMPLE_SKILL_MD, source: "conversation" },
      });
      mocks.allBotsStage.mockImplementationOnce(async (_from, _threadId, _received, direct, withImport, active, actsFor) => {
        directCheck = direct();
        activeCheck = active();
        requester = actsFor?.();
        await withImport({ action: "import", source: "acme/skills" });
        return { status: 201, body: { state: "applied", allBots: true } };
      });
      const { response } = await call("POST", "/api/internal/skills/stage");
      expect(response).toEqual({ status: 201, body: { state: "applied", allBots: true } });
      expect(directCheck).toBe("level");
      expect(activeCheck).toBe(true);
      expect(requester).toBe("person-1");
      expect(mocks.importedSkillRequest).toHaveBeenCalledTimes(1);
    });

    it("routes skill switch actions (enable/disable/delete) to skillSwitch.stage", async () => {
      const body = { action: "disable", skill_name: "file-expense" };
      const { call, mocks } = makeHarness({ body });
      const { response } = await call("POST", "/api/internal/skills/stage");
      expect(mocks.skillSwitchStage).toHaveBeenCalledWith(
        expect.objectContaining({ id: "bot-1" }),
        "thread-1",
        "disable",
        body,
        "level",
      );
      expect(response).toEqual({ status: 201, body: { state: "applied", switched: true } });
    });

    it("routes action rename to skillsHost.harnessRename with trimmed names", async () => {
      const { call, mocks } = makeHarness({
        body: { action: "rename", skill_name: " old-name ", new_name: " new-name ", base_revision: "abcd1234" },
      });
      const { response } = await call("POST", "/api/internal/skills/stage");
      expect(mocks.harnessRename).toHaveBeenCalledWith(
        expect.objectContaining({ id: "bot-1" }),
        "thread-1",
        "old-name",
        "new-name",
        "abcd1234",
        "level",
      );
      expect(response).toEqual({
        status: 201,
        body: { state: "applied", name: "renamed-skill", action: "rename", summary: "Renamed." },
      });
    });

    it("returns 422 on importError, 401 when turn ended after import, and 403 when settings turned off after import", async () => {
      const importErr = makeHarness({ body: { action: "import", source: "acme/skills" } });
      importErr.mocks.importedSkillRequest.mockResolvedValueOnce({ importError: "fetch failed" });
      expect((await importErr.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 422,
        body: { error: "fetch failed" },
      });

      const turnEnded = makeHarness({ body: { action: "create" }, deps: { isActive: () => false } });
      expect((await turnEnded.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 401,
        body: { error: TURN_ENDED_REFUSAL },
      });

      let enabled = true;
      const settingsOffLater = makeHarness({
        body: { action: "create" },
        deps: { skillAuthoringEnabled: () => enabled },
      });
      settingsOffLater.mocks.importedSkillRequest.mockImplementationOnce(async (body) => {
        enabled = false;
        return body;
      });
      expect((await settingsOffLater.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 403,
        body: { error: "skill authoring is not enabled in Settings" },
      });
    });

    it("enforces persistence limits and validates action, skill_md, source, skill_name, and references", async () => {
      const persistFail = makeHarness({
        body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "conversation" },
      });
      persistFail.mocks.skillProposalPersistence.mockReturnValueOnce({
        ok: false,
        status: 429,
        error: "confirm or cancel an existing learned-skill card first",
      });
      expect((await persistFail.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 429,
        body: { error: "confirm or cancel an existing learned-skill card first" },
      });

      const badAction = makeHarness({ body: { action: "bogus" } });
      expect((await badAction.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: 'action must be "create", "update" or "import"' },
      });

      const blankMd = makeHarness({ body: { action: "create", skill_md: "   ", source: "conversation" } });
      expect((await blankMd.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: expect.stringContaining("skill_manage needs skill_md:") },
      });

      const blankSource = makeHarness({ body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "  " } });
      expect((await blankSource.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: 'source must be a URL, folder, or "conversation"' },
      });

      const missingTarget = makeHarness({ body: { action: "update", skill_md: SAMPLE_SKILL_MD, source: "conversation" } });
      expect((await missingTarget.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: "skill_name is required when action is update" },
      });

      const badRefs = makeHarness({
        body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "conversation", references: "not-an-array" },
      });
      expect((await badRefs.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: 'references must be a list of { path: "references/<topic>.md", content } objects' },
      });
    });

    it("handles editable shared team-library updates with and without reference files", async () => {
      const withRefs = makeHarness({
        body: {
          action: "update",
          skill_name: "shared-skill",
          skill_md: SAMPLE_SKILL_MD,
          source: "conversation",
          references: [{ path: "references/notes.md", content: "# Notes\n" }],
        },
      });
      withRefs.mocks.editable.mockReturnValue(true);
      expect((await withRefs.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 400,
        body: { error: "A skill shared through the team library cannot keep reference files yet; put that guidance in SKILL.md." },
      });
      expect(withRefs.mocks.harnessUpdate).not.toHaveBeenCalled();

      const withoutRefs = makeHarness({
        body: {
          action: "update",
          skill_name: "shared-skill",
          skill_md: SAMPLE_SKILL_MD,
          source: "conversation",
          gist: "Updated steps",
          base_revision: "abcd1234",
        },
      });
      withoutRefs.mocks.editable.mockReturnValue(true);
      const { response } = await withoutRefs.call("POST", "/api/internal/skills/stage");
      expect(withoutRefs.mocks.harnessUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: "bot-1" }),
        "thread-1",
        "shared-skill",
        SAMPLE_SKILL_MD,
        "Updated steps",
        "abcd1234",
        "level",
      );
      expect(response).toEqual({
        status: 201,
        body: {
          state: "applied",
          name: "shared-skill",
          action: "update",
          summary: "Shared skill shared-skill updated.",
          shared: "Shared with Beta.",
        },
      });
    });

    it("returns 422 when stageSkillWrite fails", async () => {
      const { call, mocks } = makeHarness({
        body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "conversation" },
      });
      mocks.stageSkillWrite.mockReturnValueOnce({ error: "invalid frontmatter" });
      expect((await call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 422,
        body: { error: "invalid frontmatter" },
      });
    });

    it("applies directly when allowed and handles apply errors", async () => {
      const success = makeHarness({
        body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "conversation", gist: "Expense flow" },
      });
      const { response } = await success.call("POST", "/api/internal/skills/stage");
      expect(success.mocks.stageSkillWrite).toHaveBeenCalledWith("bot-1", {
        action: "create",
        targetName: undefined,
        files: [{ path: "SKILL.md", content: SAMPLE_SKILL_MD }],
        gist: "Expense flow",
        source: "learn:conversation",
      });
      expect(success.mocks.applyOwnStagedSkill).toHaveBeenCalledWith(
        expect.objectContaining({ id: "bot-1" }),
        "thread-1",
        success.stagedItem,
        "level",
      );
      expect(response).toEqual({
        status: 201,
        body: expect.objectContaining({
          state: "applied",
          stagedId: "stage-1",
          name: "file-expense",
          action: "create",
          summary: "Skill file-expense enabled.",
        }),
      });

      const failure = makeHarness({
        body: { action: "create", skill_md: SAMPLE_SKILL_MD, source: "conversation" },
      });
      failure.mocks.applyOwnStagedSkill.mockReturnValueOnce({ error: "disk full" } as unknown as ReturnType<InternalSkillsRouteDeps["applyOwnStagedSkill"]>);
      expect((await failure.call("POST", "/api/internal/skills/stage")).response).toEqual({
        status: 422,
        body: { state: "failed", error: "disk full" },
      });
    });

    it("creates a pending card and logs decision when an imported skill requires confirmation, rolling back staged write if card append throws", async () => {
      const pending = makeHarness({
        body: { action: "import", source: "acme/skills" },
      });
      pending.mocks.appliesDirectly.mockReturnValue(null);
      pending.mocks.importedSkillRequest.mockResolvedValueOnce({
        action: "create",
        skill_md: SAMPLE_SKILL_MD,
        source: "acme/skills",
      });

      const { response } = await pending.call("POST", "/api/internal/skills/stage");
      expect(pending.mocks.skillProposalPersistence).toHaveBeenCalledWith("bot-1", "thread-1", true);
      expect(pending.mocks.appendSkillRequestCard).toHaveBeenCalledWith({
        botId: "bot-1",
        threadId: "thread-1",
        staged: pending.stagedItem,
      });
      expect(pending.mocks.appendDecision).toHaveBeenCalledWith("/tmp/maus-test-data", {
        threadId: "thread-1",
        requestId: "req-1",
        botId: "bot-1",
        botName: "Maus",
        tool: "stage_skill",
        summary: "Enable skill file-expense",
        decision: "card-shown",
        source: "skill",
      });
      expect(response).toEqual({
        status: 201,
        body: {
          state: "pending",
          stagedId: "stage-1",
          name: "file-expense",
          action: "create",
          gist: "Files an expense.",
          warnings: [],
          summary: "Enable skill file-expense",
        },
      });

      const rollback = makeHarness({
        body: { action: "import", source: "acme/skills" },
      });
      rollback.mocks.appliesDirectly.mockReturnValue(null);
      rollback.mocks.importedSkillRequest.mockResolvedValueOnce({
        action: "create",
        skill_md: SAMPLE_SKILL_MD,
        source: "acme/skills",
      });
      rollback.mocks.appendSkillRequestCard.mockImplementationOnce(() => {
        throw new Error("store unavailable");
      });
      await expect(rollback.call("POST", "/api/internal/skills/stage")).rejects.toThrow("store unavailable");
      expect(rollback.mocks.rejectStagedSkillWrite).toHaveBeenCalledWith("bot-1", "stage-1");
      expect(rollback.mocks.appendDecision).not.toHaveBeenCalled();
    });
  });
});
