import { describe, expect, it } from "vitest";

import { callSkillTool, SKILL_TOOL_NAMES } from "./agents-skill-tools.ts";

interface RecordedCall {
  path: string;
  body?: Record<string, unknown>;
}

function makeContext(
  apiAnswer: Record<string, unknown> = {},
  apiResponseAnswer: { ok: boolean; status: number; body: Record<string, unknown> } = {
    ok: true,
    status: 200,
    body: {},
  },
) {
  const calls: RecordedCall[] = [];
  const context = {
    botId: "bot-1",
    threadId: "thread-1",
    client: {
      api: async (path: string, init?: { body?: string }) => {
        calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
        return apiAnswer;
      },
      apiResponse: async (path: string, init?: { body?: string }) => {
        calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
        return apiResponseAnswer;
      },
    },
  } as never;
  return { calls, context };
}

describe("SKILL_TOOL_NAMES", () => {
  it("exposes exactly skills_list and skill_manage", () => {
    expect([...SKILL_TOOL_NAMES].sort()).toEqual(["skill_manage", "skills_list"]);
  });
});

describe("skills_list", () => {
  it("returns empty-state guidance when no skills and nothing staged exist", async () => {
    const { calls, context } = makeContext({ skills: [], staged: [] });
    const result = await callSkillTool("skills_list", {}, context);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("no skills yet and nothing staged");
    expect(calls).toEqual([
      { path: "/api/internal/skills?fromBotId=bot-1&fromThreadId=thread-1", body: undefined },
    ]);
  });

  it("formats live skills with status, ownership kind, revision, unlisted marker, and staged items", async () => {
    const { context } = makeContext({
      skills: [
        { name: "deploy", enabled: true, editable: true, revision: "r4", listed: false },
        { name: "org-policy", enabled: false, allBots: true },
        { name: "vendor-guide", enabled: true, editable: false, listed: true },
      ],
      staged: [{ action: "create", name: "new-skill" }],
    });
    const result = await callSkillTool("skills_list", {}, context);
    expect(result.text).toContain("- deploy (enabled, learned: yours to patch, shared with your team, revision r4, not in your prompt: search to read it)");
    expect(result.text).toContain("- org-policy (disabled, on all your bots: update/delete changes all)");
    expect(result.text).toContain("- vendor-guide (enabled, imported: read-only)");
    expect(result.text).toContain("- create new-skill");
  });

  it("searches only enabled skills with string names, collapses description whitespace, and caps hits at 8", async () => {
    const manyEnabled = Array.from({ length: 10 }, (_, idx) => ({
      name: `expense-${idx}`,
      enabled: true,
      description: `Expense\n\tpolicy ${idx} ${"x".repeat(320)}`,
      file: `/skills/expense-${idx}/SKILL.md`,
    }));
    const { context } = makeContext({
      skills: [
        ...manyEnabled,
        { name: "expense-disabled", enabled: false, description: "Expense disabled", file: "/disabled" },
        { name: 42, enabled: true, description: "Expense invalid name" },
      ],
      staged: [],
    });

    const hitResult = await callSkillTool("skills_list", { query: "  expense  " }, context);
    expect(hitResult.text).toContain('Skills that fit "expense", best first:');
    expect(hitResult.text).not.toContain("expense-disabled");
    const hitLines = hitResult.text.split("\n").filter((line) => line.startsWith("- expense-"));
    expect(hitLines).toHaveLength(8);
    expect(hitLines[0]).not.toContain("\n");
    expect(hitLines[0]!.length).toBeLessThan(380);

    const missContext = makeContext({ skills: manyEnabled, staged: [] }).context;
    const missResult = await callSkillTool("skills_list", { query: "nonexistent-xyz-token" }, missContext);
    expect(missResult.text).toContain('No enabled skill matches "nonexistent-xyz-token"');
  });
});

describe("skill_manage validation and permission boundaries", () => {
  it("rejects unsupported actions with allowed action names before calling the API", async () => {
    const { calls, context } = makeContext();
    const result = await callSkillTool("skill_manage", { action: "unknown" }, context);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('skill_manage action must be "create", "update", "patch", "rename", "import", "enable", "disable", "delete", "teammates" or "batch"');
    expect(calls).toEqual([]);
  });

  it("validates switch actions require non-blank skill_name", async () => {
    for (const action of ["enable", "disable", "delete"]) {
      const { calls, context } = makeContext();
      const result = await callSkillTool("skill_manage", { action, skill_name: "   " }, context);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("needs skill_name");
      expect(calls).toEqual([]);
    }
  });

  it("validates rename requires skill_name, new_name, and base_revision", async () => {
    const missingNames = makeContext();
    const res1 = await callSkillTool("skill_manage", { action: "rename", skill_name: "a", new_name: "  " }, missingNames.context);
    expect(res1.isError).toBe(true);
    expect(res1.text).toContain("needs skill_name");
    expect(missingNames.calls).toEqual([]);

    const missingRevision = makeContext();
    const res2 = await callSkillTool("skill_manage", { action: "rename", skill_name: "a", new_name: "b" }, missingRevision.context);
    expect(res2.isError).toBe(true);
    expect(res2.text).toContain("needs base_revision");
    expect(missingRevision.calls).toEqual([]);
  });

  it("validates write actions (create, update, patch, import) before calling the API", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ action: "update", skill_md: "---\nname: a\n---", source: "conversation" }, "needs skill_name for an update"],
      [{ action: "patch", skill_name: "  ", old_string: "a", new_string: "b", source: "conversation" }, "needs skill_name for a patch"],
      [{ action: "patch", skill_name: "a", old_string: "", new_string: "b", source: "conversation" }, "patch needs old_string"],
      [{ action: "patch", skill_name: "a", old_string: "old", source: "conversation" }, "patch needs old_string"],
      [{ action: "create", skill_md: "   ", source: "conversation" }, "needs skill_md"],
      [{ action: "create", skill_md: "# Skill", source: "  " }, "needs source"],
      [{ action: "import", source: "" }, "needs source"],
    ];
    for (const [args, expected] of cases) {
      const { calls, context } = makeContext();
      const result = await callSkillTool("skill_manage", args as never, context);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text, JSON.stringify(args)).toContain(expected);
      expect(calls).toEqual([]);
    }
  });

  it("allows patch with empty string new_string and import without skill_md", async () => {
    const patch = makeContext({ state: "pending", name: "my-skill" });
    const patchRes = await callSkillTool(
      "skill_manage",
      { action: "patch", skill_name: "my-skill", old_string: "remove me", new_string: "", source: "conversation" },
      patch.context,
    );
    expect(patchRes.isError).toBeUndefined();
    expect(patch.calls[0]?.body).toMatchObject({
      action: "patch",
      skill_name: "my-skill",
      old_string: "remove me",
      new_string: "",
    });

    const imp = makeContext({ state: "pending", name: "imported" });
    const impRes = await callSkillTool(
      "skill_manage",
      { action: "import", source: "https://github.com/org/repo" },
      imp.context,
    );
    expect(impRes.isError).toBeUndefined();
    expect(imp.calls[0]?.body).toMatchObject({
      action: "import",
      skill_md: "",
      source: "https://github.com/org/repo",
    });
  });
});

describe("skill_manage stage execution and responses", () => {
  it("formats pending confirmation card and scan warnings on create/update", async () => {
    const { calls, context } = makeContext({
      state: "pending",
      name: "expense-bot",
      warnings: ["SKILL.md:shell"],
    });
    const result = await callSkillTool(
      "skill_manage",
      {
        action: "create",
        skill_md: "---\nname: expense-bot\ndescription: d\n---\n",
        source: "conversation",
        person_rules: true,
        all_bots: true,
        references: ["ref.md"],
        gist: "short",
        base_revision: "r1",
      },
      context,
    );
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("new skill “expense-bot”");
    expect(result.text).toContain("staged and inactive until the user reviews");
    expect(calls[0]?.body).toMatchObject({
      fromBotId: "bot-1",
      fromThreadId: "thread-1",
      action: "create",
      person_rules: true,
      all_bots: true,
      references: ["ref.md"],
      gist: "short",
      base_revision: "r1",
    });
  });

  it("handles applied and failed rename responses", async () => {
    const applied = makeContext({ state: "applied" });
    const okRes = await callSkillTool(
      "skill_manage",
      { action: "rename", skill_name: "old-s", new_name: "new-s", base_revision: "r2" },
      applied.context,
    );
    expect(okRes.isError).toBeUndefined();
    expect(okRes.text).toContain("Applied renaming skill “old-s” to “new-s”");

    const pending = makeContext({ state: "pending" });
    const failRes = await callSkillTool(
      "skill_manage",
      { action: "rename", skill_name: "old-s", new_name: "new-s", base_revision: "r2" },
      pending.context,
    );
    expect(failRes.isError).toBe(true);
    expect(failRes.text).toContain("did not complete");
  });

  it("handles teammates and switch actions for both pending and completed states", async () => {
    const teammates = makeContext({ state: "pending" });
    const teamRes = await callSkillTool("skill_manage", { action: "teammates", changes: [{ botId: "b2", enabled: true }] }, teammates.context);
    expect(teamRes.isError).toBeUndefined();
    expect(teamRes.text).toContain("teammate skill to turn on or off");

    const switchApplied = makeContext({ state: "applied" });
    const switchRes = await callSkillTool("skill_manage", { action: "enable", skill_name: "deploy" }, switchApplied.context);
    expect(switchRes.isError).toBeUndefined();
    expect(switchRes.text).toContain("Applied a request to turn on skill “deploy”");
  });

  it("handles batch applied, partial, mixed pending, and HTTP error responses", async () => {
    const httpErr = makeContext({}, { ok: false, status: 400, body: { error: "invalid batch" } });
    const errRes = await callSkillTool("skill_manage", { action: "batch", skills: [] }, httpErr.context);
    expect(errRes.isError).toBe(true);
    expect(errRes.text).toBe("invalid batch");

    const partial = makeContext({}, {
      ok: false,
      status: 207,
      body: {
        state: "partial",
        results: [
          { name: "s1", status: "applied" },
          { name: "s2", status: "failed", error: "conflict" },
        ],
        settlementPending: true,
        message: "Wait for reload.",
      },
    });
    const partialRes = await callSkillTool("skill_manage", { action: "batch", skills: [] }, partial.context);
    expect(partialRes.isError).toBe(true);
    expect(partialRes.text).toContain("Skill batch partially applied.");
    expect(partialRes.text).toContain("- s1: applied");
    expect(partialRes.text).toContain("- s2: failed — conflict");
    expect(partialRes.text).toContain("Wait for reload.");

    const applied = makeContext({}, {
      ok: true,
      status: 200,
      body: { state: "applied", results: [{ name: "s1", status: "applied" }] },
    });
    const appliedRes = await callSkillTool("skill_manage", { action: "batch", skills: [] }, applied.context);
    expect(appliedRes.isError).toBeUndefined();
    expect(appliedRes.text).toContain("Applied every skill in the batch.");

    const mixedPending = makeContext({}, {
      ok: true,
      status: 200,
      body: {
        state: "pending",
        results: [{ name: "s1", status: "applied" }],
        items: [{ name: "s2", status: "pending" }],
      },
    });
    const mixedRes = await callSkillTool("skill_manage", { action: "batch", skills: [] }, mixedPending.context);
    expect(mixedRes.isError).toBeUndefined();
    expect(mixedRes.text).toContain("Skill batch partially applied.");
    expect(mixedRes.text).toContain("A confirmation card is now visible for 1 skill.");
    expect(mixedRes.text).toContain("the applied items above are already installed");
  });
});
