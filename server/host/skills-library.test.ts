import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SkillRequestCardData, SkillShareRecord } from "../../shared/skill-request.ts";
import type { AppConfig } from "../config.ts";
import type { BotRecord } from "../store.ts";

// config.ts resolves DATA_DIR at import time; isolate into a fresh temp directory before loading host modules.
const testDataDir = mkdtempSync(join(tmpdir(), "omb-skills-library-host-"));
process.env.OMB_DATA_DIR = testDataDir;

const { createSkillsLibraryHost } = await import("./skills-library.ts");
const { flushDecisionLog } = await import("../decision-log.ts");
const { UNDO_STALE } = await import("../direct-apply.ts");
const { storeImportedSkills } = await import("../imported-skills.ts");
const { installLibrarySkill, readLibrarySkillFile, setLibrarySkillEveryBot, setLibrarySkillOptOut } = await import("../skill-library.ts");
const { learnSource } = await import("../skill-learn.ts");
const { SHARED_REVISION_CHARS } = await import("../skill-share.ts");
const { applyStagedSkillWrite, installSkill, setSkillEnabled, stageSkillWrite } = await import("../skills.ts");
const { Store } = await import("../store.ts");
const { workspaceDir } = await import("../workspace.ts");

const skillMd = (name: string, body = "Follow these steps.", description = `Helps with ${name}.`) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

const defaultSelection = () => ({ instanceId: "claude", model: "claude-sonnet-5" });

function learnOwnSkill(botId: string, name: string, body?: string) {
  const staged = stageSkillWrite(botId, {
    action: "create",
    files: [{ path: "SKILL.md", content: skillMd(name, body) }],
    source: learnSource("conversation"),
  });
  if ("error" in staged) throw new Error(staged.error);
  const applied = applyStagedSkillWrite(botId, staged.id, { expectedSha256: staged.sha256 });
  if ("error" in applied) throw new Error(applied.error);
  return staged;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHost(
  store: InstanceType<typeof Store>,
  cfg: AppConfig,
  extra: Partial<Parameters<typeof createSkillsLibraryHost>[0]> = {},
) {
  const appendSkillRequestCard = vi.fn<Parameters<typeof createSkillsLibraryHost>[0]["appendSkillRequestCard"]>(
    (args) => ({ requestId: `req-${args.staged.name}`, summary: `${args.staged.action} ${args.staged.name}` }),
  );
  const host = createSkillsLibraryHost({
    store,
    cfg,
    appendSkillRequestCard,
    ...extra,
  });
  return { host, appendSkillRequestCard };
}

function makeBotInStore(
  store: InstanceType<typeof Store>,
  name: string,
  patch: Partial<BotRecord> = {},
): BotRecord {
  const created = store.createBot({ name, modelSelection: defaultSelection() });
  return Object.keys(patch).length ? store.patchBot(created.id, patch) ?? created : created;
}

let store: InstanceType<typeof Store>;
let libraryCfg: AppConfig;

beforeEach(() => {
  store = new Store(defaultSelection);
  libraryCfg = {
    features: { skillsLibrary: true, shareLearnedSkills: "ask" },
  } as AppConfig;
});

afterAll(async () => {
  await flushDecisionLog(testDataDir);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  rmSync(testDataDir, { recursive: true, force: true });
});

describe("createSkillsLibraryHost", () => {
  it("lists, reads, and prioritizes private, library, imported, and project skills without leaking opted-out or tampered skills", () => {
    const projectDir = makeTempDir("omb-proj-skills-");
    mkdirSync(join(projectDir, ".agents", "skills", "proj-helper"), { recursive: true });
    writeFileSync(join(projectDir, ".agents", "skills", "proj-helper", "SKILL.md"), skillMd("proj-helper", "Project body."));
    mkdirSync(join(projectDir, ".agents", "skills", "shared-collide"), { recursive: true });
    writeFileSync(join(projectDir, ".agents", "skills", "shared-collide", "SKILL.md"), skillMd("shared-collide", "Project shadowed."));

    const importSource = makeTempDir("omb-import-skills-");
    const importedOrigin = join(importSource, "imp-only");
    mkdirSync(importedOrigin, { recursive: true });
    const importedText = skillMd("imp-only", "Imported body.");
    writeFileSync(join(importedOrigin, "SKILL.md"), importedText);
    const storedImports = storeImportedSkills([{
      name: "imp-only",
      skillMd: importedText,
      files: [],
      entry: {
        description: "Imported helper.",
        source: "claudeCode",
        root: importSource,
        origin: importedOrigin,
        label: "Claude Code",
        sha256: createHash("sha256").update(importedText).digest("hex"),
        warnings: [],
      },
    }]);
    expect(storedImports).toEqual([{ name: "imp-only", stored: true, leftOut: 0 }]);

    const bot = makeBotInStore(store, "Alpha", { cwd: projectDir });

    const libAssigned = installLibrarySkill({
      name: "lib-assigned",
      instructions: skillMd("lib-assigned", "Library assigned body."),
      source: "library:test",
      reviewState: "approved",
      files: [{ path: "references/notes.md", content: "Library side note." }],
    });
    if ("error" in libAssigned) throw new Error(libAssigned.error);

    const libEvery = installLibrarySkill({
      name: "lib-every",
      instructions: skillMd("lib-every", "Every-bot body."),
      source: "library:test",
      reviewState: "approved",
    });
    if ("error" in libEvery) throw new Error(libEvery.error);
    const everySet = setLibrarySkillEveryBot("lib-every", true);
    if ("error" in everySet) throw new Error(everySet.error);

    const libCollide = installLibrarySkill({
      name: "shared-collide",
      instructions: skillMd("shared-collide", "Library version."),
      source: "library:test",
      reviewState: "approved",
    });
    if ("error" in libCollide) throw new Error(libCollide.error);

    const libUnassigned = installLibrarySkill({
      name: "lib-unassigned",
      instructions: skillMd("lib-unassigned", "Unassigned body."),
      source: "library:test",
      reviewState: "approved",
    });
    if ("error" in libUnassigned) throw new Error(libUnassigned.error);

    installSkill(bot.id, "private:test", [
      { path: "SKILL.md", content: skillMd("shared-collide", "Private wins.") },
      { path: "references/own.md", content: "Own ref." },
    ]);
    setSkillEnabled(bot.id, "shared-collide", true);
    const assignedBot = store.patchBot(bot.id, { assignedSkills: ["lib-assigned", "shared-collide"] })!;

    const { host } = makeHost(store, libraryCfg, {
      instanceOf: () => ({ instanceId: "claude", driverKind: "claudeAgent" }),
    });

    const listed = host.listBotSkills(assignedBot, assignedBot.threadId, projectDir);
    expect(listed.map((skill) => skill.name)).toEqual(
      expect.arrayContaining(["shared-collide", "lib-assigned", "lib-every", "imp-only", "proj-helper"]),
    );
    expect(listed.map((skill) => skill.name)).not.toContain("lib-unassigned");

    // Private copy wins over library and project skills of the same name.
    expect(host.readBotSkillFile(assignedBot, "shared-collide")).toContain("Private wins.");
    const decode = (content: string | Uint8Array) => (typeof content === "string" ? content : new TextDecoder().decode(content));
    const ownSideFiles = host.readBotSkillFiles(assignedBot, "shared-collide");
    expect(ownSideFiles?.map((file) => ({ path: file.path, text: decode(file.content) }))).toEqual([
      { path: "references/own.md", text: "Own ref." },
    ]);

    // Assigned library skill and every-bot skill are readable; unassigned library skill is not.
    expect(host.readBotSkillFile(assignedBot, "lib-assigned")).toContain("Library assigned body.");
    const libSideFiles = host.readBotSkillFiles(assignedBot, "lib-assigned");
    expect(libSideFiles?.map((file) => ({ path: file.path, text: decode(file.content) }))).toEqual([
      { path: "references/notes.md", text: "Library side note." },
    ]);
    expect(host.readBotSkillFile(assignedBot, "lib-every")).toContain("Every-bot body.");
    expect(host.readBotSkillFile(assignedBot, "lib-unassigned")).toBeNull();
    expect(host.readBotSkillFiles(assignedBot, "lib-unassigned")).toEqual([]);

    // Opting out of an every-bot library skill prevents reading it.
    setLibrarySkillOptOut(assignedBot.id, "lib-every", true);
    expect(host.readBotSkillFile(assignedBot, "lib-every")).toBeNull();

    // Imported and project skills fall back cleanly and return empty side files.
    expect(host.readBotSkillFile(assignedBot, "imp-only")).toContain("Imported body.");
    expect(host.readBotSkillFiles(assignedBot, "imp-only")).toEqual([]);
    expect(host.readBotSkillFile(assignedBot, "proj-helper")).toContain("Project body.");

    // Tampering with a private skill prevents fallthrough to the same-named library copy.
    writeFileSync(join(workspaceDir(assignedBot.id), "skills", "shared-collide", "SKILL.md"), "corrupted bytes");
    expect(host.readBotSkillFile(assignedBot, "shared-collide")).toBeNull();
    expect(host.readBotSkillFiles(assignedBot, "shared-collide")).toBeNull();

    // Invalid/traversal skill names return null / empty safely.
    expect(host.readBotSkillFile(assignedBot, "../etc/passwd")).toBeNull();
    expect(host.readBotSkillFiles(assignedBot, "../etc/passwd")).toEqual([]);
  });

  it("respects skillsLibrary off mode for mode, conversationSkills, shareNote, reviewSkills, and harnessListing", () => {
    const bot = makeBotInStore(store, "Solo", { assignedSkills: ["lib-assigned"] });
    const offCfg = { features: { skillsLibrary: false, shareLearnedSkills: "auto" } } as AppConfig;
    const { host } = makeHost(store, offCfg);

    expect(host.mode()).toBe("off");
    expect(host.conversationSkills(bot, bot.threadId)).toBeUndefined();
    expect(host.shareNote(bot, bot.threadId, true).text).toBe("");
    expect(host.reviewSkills(bot.id, [{ name: "own-one" }])).toEqual([{ name: "own-one" }]);
    expect(host.editable(bot.id, "lib-assigned")).toBe(false);
    expect(host.sharedSha(bot.id, "lib-assigned")).toBeNull();
    expect(host.harnessListing(bot.id, [])).toEqual([]);
    expect(host.shareFromReceipt(bot.threadId, "req-1")).toEqual({
      ok: false,
      status: 404,
      error: "sharing learned skills is not enabled",
    });
  });

  it("builds skillsIndex, turnSettings, and expands /skill commands across own and project skills", () => {
    const projectDir = makeTempDir("omb-expand-proj-");
    mkdirSync(join(projectDir, ".agents", "skills", "deploy-check"), { recursive: true });
    writeFileSync(join(projectDir, ".agents", "skills", "deploy-check", "SKILL.md"), skillMd("deploy-check", "Check deploy."));

    const bot = makeBotInStore(store, "Builder", { cwd: projectDir });
    installSkill(bot.id, "private:test", [{ path: "SKILL.md", content: skillMd("lint-fix", "Fix lint errors.") }]);
    setSkillEnabled(bot.id, "lint-fix", true);

    const { host } = makeHost(store, libraryCfg, {
      instanceOf: () => ({ instanceId: "claude", driverKind: "claudeAgent" }),
    });

    const index = host.skillsIndex(bot, bot.threadId, { instanceId: "claude", driverKind: "claudeAgent" }, projectDir);
    expect(index).toContain("lint-fix");
    expect(index).toContain("deploy-check");

    // Non-antigravity engines omit skillFiles; antigravityAgent attaches turnSkillFiles.
    const claudeSettings = host.turnSettings(bot, bot.threadId, { instanceId: "claude", driverKind: "claudeAgent" }, false, projectDir);
    expect("skillFiles" in claudeSettings).toBe(false);

    const agySettings = host.turnSettings(bot, bot.threadId, { instanceId: "agy", driverKind: "antigravityAgent" }, false, projectDir);
    expect(Array.isArray((agySettings as { skillFiles?: string[] }).skillFiles)).toBe(true);
    expect((agySettings as { skillFiles?: string[] }).skillFiles?.some((file) => file.endsWith("SKILL.md"))).toBe(true);

    // /skill command expansion resolves enabled private and project skills, leaving plain text or unowned starts unchanged.
    expect(host.expandSkillCommand(bot, bot.threadId, "just normal text", undefined, [], true)).toBe("just normal text");
    expect(host.expandSkillCommand(bot, bot.threadId, "/lint-fix please", undefined, [], false)).toBe("/lint-fix please");
    const expandedOwn = host.expandSkillCommand(bot, bot.threadId, "/lint-fix please", undefined, [], true);
    expect(expandedOwn).toContain("lint-fix");
    expect(expandedOwn).toContain("SKILL.md");

    const expandedProject = host.expandSkillCommand(
      bot,
      bot.threadId,
      "/deploy-check now",
      { instanceId: "claude", driverKind: "claudeAgent" },
      [],
      true,
    );
    expect(expandedProject).toContain("deploy-check");
    expect(expandedProject).toContain("SKILL.md");
  });

  it("shares a learned skill across same-section teammates, supports harness updates with revision checks, reviewSkills, and undoReceipt", async () => {
    const author = makeBotInStore(store, "Cutter", { section: "Editorial" });
    const mate = makeBotInStore(store, "Colorist", { section: "Editorial" });
    const outsider = makeBotInStore(store, "Finance", { section: "Accounting" });
    const staged = learnOwnSkill(author.id, "team-cut", "Version 1 instructions.");

    const { host, appendSkillRequestCard } = makeHost(store, {
      features: { skillsLibrary: true, shareLearnedSkills: "auto" },
    } as AppConfig);

    // Prepare a receipt message so afterOwnApply and shareFromReceipt can update it.
    const receiptMsg = store.appendMessage(author.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: author.id, name: author.name, color: author.color },
      card: {
        title: "Saved skill",
        subtitle: "",
        options: [],
        requestId: "req-create-1",
        autoApplied: true,
        answered: "allow",
        skillRequest: {
          version: 1,
          requestId: "req-create-1",
          botId: author.id,
          threadId: author.threadId,
          stagedId: staged.id,
          action: "create",
          name: "team-cut",
          gist: "Team cutting guide",
          source: learnSource("conversation"),
          preview: skillMd("team-cut", "Version 1 instructions."),
          sha256: staged.sha256,
          warnings: [],
          createdAt: Date.now(),
        },
      },
    });

    // Pending settlement stays private until settled.
    const pendingResult = host.afterOwnApply(author.id, author.threadId, { id: staged.id, name: "team-cut" }, { settlementPending: true });
    expect(pendingResult.shared).toBeUndefined();

    // Settled auto-mode shares with Editorial teammates and patches the receipt card.
    const autoShared = host.afterOwnApply(author.id, author.threadId, { id: staged.id, name: "team-cut" }, { settlementPending: false });
    expect(autoShared.shared).toContain("Shared with Cutter, Colorist.");
    expect(store.bot(author.id)?.assignedSkills).toContain("team-cut");
    expect(store.bot(mate.id)?.assignedSkills).toContain("team-cut");
    expect(store.bot(outsider.id)?.assignedSkills ?? []).not.toContain("team-cut");

    const updatedReceipt = store.messagesFor(author.threadId).find((m) => m.id === receiptMsg.id);
    const shareRecord = updatedReceipt?.card?.skillRequest?.shared;
    expect(shareRecord).toBeDefined();

    // Re-calling shareFromReceipt returns the already-recorded share idempotently.
    expect(host.shareFromReceipt(author.threadId, "req-create-1")).toEqual({ ok: true, shared: shareRecord });

    // Teammate's earlier conversation receives a one-time shareNote whose commit runs only after dispatch resolves.
    store.appendMessage(mate.threadId, { role: "user", kind: "text", text: "Hello earlier" });
    const firstMsg = store.messagesFor(mate.threadId)[0]!;
    firstMsg.at = 1;
    const note = host.shareNote(store.bot(mate.id)!, mate.threadId, true);
    expect(note.text).toContain("team-cut");
    await note.after(Promise.resolve("dispatched"));
    expect(host.shareNote(store.bot(mate.id)!, mate.threadId, true).text).toBe("");

    // Editable shared skill appears in reviewSkills, sharedSha, and harnessListing with truncated revision.
    expect(host.editable(mate.id, "team-cut")).toBe(true);
    const sha = host.sharedSha(mate.id, "team-cut");
    expect(sha).toBe(staged.sha256);

    const reviewed = host.reviewSkills(mate.id, [{ name: "unrelated-own" }]);
    expect(reviewed).toEqual(expect.arrayContaining([
      { name: "unrelated-own" },
      expect.objectContaining({ name: "team-cut", editable: true, sha256: staged.sha256 }),
    ]));

    const harnessListed = host.harnessListing(mate.id, host.listBotSkills(store.bot(mate.id)!));
    const teamCutEntry = harnessListed.find((entry) => entry.name === "team-cut");
    expect(teamCutEntry?.editable).toBe(true);
    expect(teamCutEntry?.revision).toBe(staged.sha256.slice(0, SHARED_REVISION_CHARS));

    // harnessUpdate refuses without direct permission or missing/stale base_revision.
    expect(host.harnessUpdate(store.bot(mate.id)!, mate.threadId, "team-cut", skillMd("team-cut", "v2"), "v2", sha, null)).toEqual([
      422,
      { state: "failed", error: "this conversation cannot update a shared team skill" },
    ]);
    expect(host.harnessUpdate(store.bot(mate.id)!, mate.threadId, "team-cut", skillMd("team-cut", "v2"), "v2", undefined, "full-access")[0]).toBe(422);
    expect(host.harnessUpdate(store.bot(mate.id)!, mate.threadId, "team-cut", skillMd("team-cut", "v2"), "v2", "0".repeat(64), "full-access")[0]).toBe(422);

    // Valid harnessUpdate updates library bytes, records receipt card, and returns 201.
    const [status, body] = host.harnessUpdate(
      store.bot(mate.id)!,
      mate.threadId,
      "team-cut",
      skillMd("team-cut", "Version 2 instructions."),
      "Updated with v2",
      sha,
      "full-access",
    );
    expect(status).toBe(201);
    expect(body).toMatchObject({ state: "applied", name: "team-cut", action: "update", summary: "Shared skill team-cut updated." });
    expect(appendSkillRequestCard).toHaveBeenCalledTimes(1);
    expect(readLibrarySkillFile("team-cut")).toContain("Version 2 instructions.");

    // applyReviewUpdate succeeds with current revision and fails with stale revision.
    const nextSha = host.sharedSha(mate.id, "team-cut")!;
    expect(host.applyReviewUpdate(store.bot(mate.id)!, mate.threadId, {
      name: "team-cut",
      skillMd: skillMd("team-cut", "Version 3 instructions."),
      gist: "Review refinement",
      baseSha256: nextSha,
    }, "self")).toEqual({ ok: true });
    expect(readLibrarySkillFile("team-cut")).toContain("Version 3 instructions.");

    const staleReview = host.applyReviewUpdate(store.bot(mate.id)!, mate.threadId, {
      name: "team-cut",
      skillMd: skillMd("team-cut", "Version 4"),
      gist: "Stale",
      baseSha256: sha!,
    }, "self");
    expect(staleReview).toEqual({ ok: false, error: expect.stringContaining("changed since it was read") });

    // undoReceipt on the original create receipt fails as stale because the skill was updated since.
    const createRequest = updatedReceipt!.card!.skillRequest! as SkillRequestCardData & { action: "create"; shared: SkillShareRecord };
    expect(host.undoReceipt(author.id, author.threadId, updatedReceipt!, createRequest)).toEqual({
      claimed: true,
      state: "invalid",
      error: UNDO_STALE,
      status: 409,
      stale: true,
    });
  });

  it("validates shareFromReceipt error branches and successfully undoes a fresh shared create", () => {
    const author = makeBotInStore(store, "Writer", { section: "Docs" });
    const other = makeBotInStore(store, "Other", { section: "Docs" });
    const staged = learnOwnSkill(author.id, "doc-style", "Use short sentences.");
    const { host } = makeHost(store, libraryCfg);

    expect(host.shareFromBot("missing-bot", "doc-style")).toEqual({ error: "unknown bot" });
    expect(host.shareFromReceipt(author.threadId, "nonexistent-req")).toEqual({
      ok: false,
      status: 404,
      error: "this skill is no longer in the conversation",
    });

    // Unapplied / switch cards return 409.
    store.appendMessage(author.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: author.id, name: author.name, color: author.color },
      card: {
        title: "Switch skill",
        subtitle: "Turn off doc-style",
        options: [],
        requestId: "req-switch",
        autoApplied: true,
        answered: "allow",
        skillRequest: {
          version: 1,
          requestId: "req-switch",
          botId: author.id,
          threadId: author.threadId,
          stagedId: "st-switch",
          action: "disable",
          name: "doc-style",
          gist: "Turn off",
          warnings: [],
          createdAt: Date.now(),
        },
      },
    });
    expect(host.shareFromReceipt(author.threadId, "req-switch")).toEqual({
      ok: false,
      status: 409,
      error: "only a new or updated skill that applied and was not undone can be shared",
    });

    // Mismatched botId on receipt returns 403.
    store.appendMessage(author.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: other.id, name: other.name, color: other.color },
      card: {
        title: "Saved skill",
        subtitle: "Style guide",
        options: [],
        requestId: "req-wrong-bot",
        autoApplied: true,
        answered: "allow",
        skillRequest: {
          version: 1,
          requestId: "req-wrong-bot",
          botId: author.id,
          threadId: author.threadId,
          stagedId: staged.id,
          action: "create",
          name: "doc-style",
          gist: "Style guide",
          sha256: staged.sha256,
          warnings: [],
          createdAt: Date.now(),
        },
      },
    });
    expect(host.shareFromReceipt(author.threadId, "req-wrong-bot")).toEqual({
      ok: false,
      status: 403,
      error: "this skill belongs to a different bot",
    });

    // Valid receipt shares and then undoReceipt cleanly retires it and marks card.undone = true.
    const validMsg = store.appendMessage(author.threadId, {
      role: "bot",
      kind: "options",
      from: { botId: author.id, name: author.name, color: author.color },
      card: {
        title: "Saved skill",
        subtitle: "Style guide",
        options: [],
        requestId: "req-valid",
        autoApplied: true,
        answered: "allow",
        skillRequest: {
          version: 1,
          requestId: "req-valid",
          botId: author.id,
          threadId: author.threadId,
          stagedId: staged.id,
          action: "create",
          name: "doc-style",
          gist: "Style guide",
          sha256: staged.sha256,
          warnings: [],
          createdAt: Date.now(),
        },
      },
    });

    const shared = host.shareFromReceipt(author.threadId, "req-valid");
    expect(shared.ok).toBe(true);
    if (!shared.ok) throw new Error(shared.error);

    const refreshed = store.messagesFor(author.threadId).find((m) => m.id === validMsg.id)!;
    const request = refreshed.card!.skillRequest! as SkillRequestCardData & { action: "create"; shared: SkillShareRecord };
    expect(host.undoReceipt(author.id, author.threadId, refreshed, request)).toEqual({ claimed: true, state: "undone" });
    expect(store.messagesFor(author.threadId).find((m) => m.id === validMsg.id)?.card?.undone).toBe(true);
    expect(readLibrarySkillFile("doc-style")).toBeNull();
  });
});
