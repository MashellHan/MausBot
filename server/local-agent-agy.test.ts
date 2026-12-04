import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { agyModelFromArgv, agySessionId, readAgySession } from "./local-agent-agy.ts";
import { createLocalAgentActivityProvider } from "./local-agent-activity.ts";
import { createLocalAgentConfigurationProvider } from "./local-agent-configuration.ts";
import { localAgentOccupantId } from "./local-agent-occupant.ts";
import { createLocalAgentTeamsProvider } from "./local-agent-teams.ts";

const SESSION = "434a295d-b277-43f9-942c-8899d25c25c8";
const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

async function createAgyFixture(nowMs: number) {
  const home = await mkdtemp(join(tmpdir(), "mausbot-agy-team-"));
  folders.push(home);
  const project = join(home, "workspace", "OpenMausBot");
  const agyHome = join(home, ".gemini", "antigravity-cli");
  const transcriptDir = join(agyHome, "brain", SESSION, ".system_generated", "logs");
  await mkdir(join(project, ".agents", "team", "roles"), { recursive: true });
  await mkdir(transcriptDir, { recursive: true });
  await writeFile(join(project, "AGENTS.md"), "Read `.agents/team/playbook.md` and `.agents/team/roles/`.\n");
  await writeFile(join(project, ".agents", "team", "playbook.md"), [
    "| Herdr name | Role | Observed runtime | Observed model | Observed effort | Context requested at launch | Role file |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| mausbot-review | Reviewer One | agy | gemini-4-neon | high | 1,048,576 | [reviewer](roles/reviewer.md) |",
  ].join("\n") + "\n");
  await writeFile(join(project, ".agents", "team", "roles", "reviewer.md"), "---\nid: reviewer\nname: MausBot Reviewer One\n---\n# Reviewer\n");
  await writeFile(join(agyHome, "settings.json"), JSON.stringify({
    model: "Gemini 4 Neon (1M / High)",
    modelProvider: "gemini",
    customModelsConfig: {
      customModels: {
        "gemini-4-neon-1m": {
          maxTokens: 1048576,
          modelName: "gemini-api://127.0.0.1:7024/models/gemini-4-neon",
          label: "Gemini 4 Neon (1M / High)",
        },
      },
    },
  }));
  const db = new DatabaseSync(join(agyHome, "conversation_summaries.db"));
  try {
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(SESSION, JSON.stringify([pathToFileURL(project).href]));
  } finally {
    db.close();
  }
  const t1 = new Date(nowMs - 60_000).toISOString();
  const t2 = new Date(nowMs - 30_000).toISOString();
  await writeFile(join(transcriptDir, "transcript.jsonl"), [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: t1, content: "<USER_REQUEST>\nReview PR #1218 at exact head.\n</USER_REQUEST>" }),
    JSON.stringify({
      step_index: 1, type: "PLANNER_RESPONSE", created_at: t2, model: "MODEL_GOOGLE_GEMINI_INTERNAL_BYOM",
      input_tokens: 15_000, cache_read_tokens: 20_000, output_tokens: 1_000,
      tool_calls: [{ name: "read_file", args: { Path: "server/local-agent-teams.ts" } }],
      content: "READY: mausbot-review (agy / Gemini 4 Neon High 1M)",
    }),
  ].join("\n") + "\n");
  return { home, project, agyHome };
}

describe("Antigravity CLI (agy) support in Agent Team", () => {
  it("parses herdr:antigravity_cli session identity and --model argv", () => {
    expect(agySessionId({
      agent: "agy",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION.toUpperCase() },
    })).toBe(SESSION);
    expect(agySessionId({
      agent: "agy",
      agent_session: { agent: "agy", kind: "id", source: "other:agy", value: SESSION },
    })).toBeNull();
    expect(agyModelFromArgv(["antigravity", "--model", "gemini-4-neon-1m", "--dangerously-skip-permissions"])).toBe("gemini-4-neon-1m");
    expect(agyModelFromArgv(["agy", "--model=gemini-4-neon-high"])).toBe("gemini-4-neon-high");
  });

  it("verifies agy member identity, role, model, effort, 1M context, tokens, cost, configuration, and activity", async () => {
    const nowMs = Date.UTC(2026, 10, 25, 3, 30);
    const { home, project } = await createAgyFixture(nowMs);
    const seat = {
      pane_id: "w6:p5",
      workspace_id: "w6",
      name: "mausbot-review",
      agent: "agy",
      agent_status: "idle",
      cwd: project,
      terminal_id: "term_agy_review",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    };
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) {
        return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      }
      if (args.includes("process-info")) {
        return JSON.stringify({
          result: {
            process_info: {
              pane_id: "w6:p5",
              foreground_processes: [{ argv: ["antigravity", "--model", "gemini-4-neon-1m"] }],
            },
          },
        });
      }
      return JSON.stringify({ result: { agents: [seat] } });
    };

    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const snapshot = await teams.get();
    const team = snapshot.teams[0]!;
    const member = team.agents[0]!;
    expect(member).toMatchObject({
      id: "w6:p5",
      name: "mausbot-review",
      kind: "agy",
      role: "Reviewer One",
      model: "gemini-4-neon",
      reasoningEffort: "high",
      contextUsed: 35_000,
      contextWindow: 1_048_576,
      state: "idle",
      taskHint: "Review PR #1218 at exact head.",
      messagePreview: "READY: mausbot-review (agy / Gemini 4 Neon High 1M)",
    });
    expect(member.tokenUsage24h).toMatchObject({ coverage: "partial", knownTokens: 36_000, outputTokens: 1_000, estimatedCost: { coverage: "partial" } });
    expect(member.tokenUsage24h!.estimatedCost.usd).toBeGreaterThan(0);
    expect(team.tokenUsage24h).toEqual({ coverage: "partial", knownTokens: 36_000 });

    const config = createLocalAgentConfigurationProvider({ home, run });
    const cfg = await config.getAgent("w6:p5");
    expect(cfg.occupantId).toBe(localAgentOccupantId(seat, "w6:p5"));
    expect(cfg.agent).toMatchObject({ status: "ready", markdown: expect.stringContaining("# Reviewer") });

    const activity = createLocalAgentActivityProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const recent = await activity.get("w6:p5");
    expect(recent.status).toBe("ready");
    expect(recent.events.map((e) => [e.kind, e.tool, e.text])).toEqual([
      ["user", null, "Review PR #1218 at exact head."],
      ["tool-call", "read_file", "Path: [path]"],
      ["assistant", null, "READY: mausbot-review (agy / Gemini 4 Neon High 1M)"],
    ]);
    const paged = await activity.get("w6:p5", { occupantId: cfg.occupantId! });
    expect(paged.status).toBe("ready");
    expect(paged.events).toHaveLength(3);
  });

  it("reports ready zero for verified quiet 24h OpenCode and agy sessions when the window is continuously covered", async () => {
    const day = 24 * 60 * 60 * 1000;
    const nowMs = Date.UTC(2026, 10, 25, 12);
    const { home, project } = await createAgyFixture(nowMs - 2 * day);
    const dataHome = join(home, "xdg-data");
    const opencodeDir = join(dataHome, "opencode");
    await mkdir(opencodeDir, { recursive: true });
    const opencodeDb = join(opencodeDir, "opencode.db");
    const ocSession = "ses_QuietVerifiedSeat";
    const db = new DatabaseSync(opencodeDb);
    try {
      db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER);
        CREATE TABLE session_message (session_id TEXT, type TEXT, time_created INTEGER, data TEXT)`);
      db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run(ocSession, project, nowMs - 3 * day);
      db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
        ocSession, "assistant", nowMs - 2 * day,
        JSON.stringify({
          time: { completed: nowMs - 2 * day + 1_000 },
          tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 500, write: 0 } },
          model: { providerID: "raven", id: "gemini-4-hydrogen" },
        }),
      );
    } finally {
      db.close();
    }
    const prevXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;
    try {
      const agents = [
        {
          pane_id: "w6:p5", workspace_id: "w6", name: "mausbot-review", agent: "agy", agent_status: "idle",
          cwd: project, terminal_id: "term_agy",
          agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
        },
        {
          pane_id: "w6:p6", workspace_id: "w6", name: "mausbot-upstream", agent: "opencode", agent_status: "done",
          cwd: project, terminal_id: "term_oc",
          agent_session: { agent: "opencode", kind: "id", source: "herdr:opencode", value: ocSession },
        },
      ];
      const run = async (args: readonly string[]) => {
        if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
        if (args.includes("process-info")) return JSON.stringify({ result: { process_info: { pane_id: "w6:p5", foreground_processes: [{ argv: ["antigravity", "--model", "gemini-4-neon-1m"] }] } } });
        return JSON.stringify({ result: { agents } });
      };
      const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
      const snap = await teams.get();
      const byName = new Map(snap.teams[0]!.agents.map((m) => [m.name, m]));
      expect(byName.get("mausbot-review")!.tokenUsage24h).toEqual({
        coverage: "ready", knownTokens: 0, outputTokens: 0, activeSeconds: 0, estimatedCost: { coverage: "ready", usd: 0 },
      });
      expect(byName.get("mausbot-review")!.tokenUsage7d).toMatchObject({ coverage: "partial", knownTokens: 36_000, outputTokens: 1_000, activeSeconds: 30 });
      expect(byName.get("mausbot-upstream")!.tokenUsage24h).toEqual({
        coverage: "ready", knownTokens: 0, outputTokens: 0, activeSeconds: 0, estimatedCost: { coverage: "ready", usd: 0 },
      });
      expect(byName.get("mausbot-upstream")!.tokenUsage7d).toMatchObject({ coverage: "partial", knownTokens: 1_600, outputTokens: 100, activeSeconds: 1 });
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
    }
  });

  it("backscans beyond RECENT_TAIL_BYTES to retain messagePreview and taskHint during long tool-only Agy runs", async () => {
    const nowMs = Date.UTC(2026, 10, 26, 7, 20);
    const { home, project, agyHome } = await createAgyFixture(nowMs);
    const transcriptFile = join(agyHome, "brain", SESSION, ".system_generated", "logs", "transcript.jsonl");
    const t0 = new Date(nowMs - 120_000).toISOString();
    const t1 = new Date(nowMs - 110_000).toISOString();
    const rows = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: t0, content: "<USER_REQUEST>\nImplement upstream theme sync.\n</USER_REQUEST>" }),
      JSON.stringify({
        step_index: 1, type: "PLANNER_RESPONSE", created_at: t1, model: "gemini-4-hydrogen-high",
        input_tokens: 10_000, cache_read_tokens: 5_000, output_tokens: 400,
        content: "Started upstream theme sync; running tests now.",
      }),
    ];
    // Append > 600 KiB of tool-call/tool-output rows with no assistant text so RECENT_TAIL_BYTES (512 KiB) has only tool rows.
    const bigToolOutput = "x".repeat(40_000);
    for (let i = 0; i < 16; i += 1) {
      const ts = new Date(nowMs - (90 - i) * 1000).toISOString();
      rows.push(JSON.stringify({
        step_index: 2 + i * 2, type: "PLANNER_RESPONSE", created_at: ts, model: "gemini-4-hydrogen-high",
        input_tokens: 12_000, cache_read_tokens: 6_000, output_tokens: 100,
        tool_calls: [{ name: "run_command", args: { CommandLine: "pnpm test" } }],
      }));
      rows.push(JSON.stringify({
        step_index: 3 + i * 2, type: "GENERIC", created_at: ts, content: bigToolOutput,
      }));
    }
    await writeFile(transcriptFile, rows.join("\n") + "\n");

    const agents = [{
      pane_id: "w6:p6", workspace_id: "w6", name: "mausbot-upstream", agent: "agy", agent_status: "working",
      cwd: project, terminal_id: "term_agy_long",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    }];
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      return JSON.stringify({ result: { agents } });
    };
    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const snap = await teams.get();
    const member = snap.teams[0]!.agents[0]!;
    expect(member.messagePreview).toBe("Started upstream theme sync; running tests now.");
    expect(member.taskHint).toBe("Implement upstream theme sync.");
    // Full-file incremental token scan includes the early PLANNER_RESPONSE before RECENT_TAIL_BYTES (15,400 + 16 * 18,100).
    expect(member.tokenUsage24h?.knownTokens).toBe(15_400 + 16 * 18_100);
    expect(member.tokenUsage7d?.knownTokens).toBe(15_400 + 16 * 18_100);
  });

  it("includes CHECKPOINT compaction tokens and incrementally appends new steps without re-scanning", async () => {
    const nowMs = Date.UTC(2026, 10, 26, 9, 0);
    const { home, project, agyHome } = await createAgyFixture(nowMs);
    const transcriptFile = join(agyHome, "brain", SESSION, ".system_generated", "logs", "transcript.jsonl");
    const bigToolOutput = "y".repeat(40_000);
    const rows = [
      JSON.stringify({
        step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 3_600_000).toISOString(),
        model: "gemini-4-neon-high", input_tokens: 100_000, cache_read_tokens: 200_000, output_tokens: 1_000,
      }),
      JSON.stringify({
        step_index: 2, type: "CHECKPOINT", created_at: new Date(nowMs - 1_800_000).toISOString(),
        input_tokens: 50_000, cache_read_tokens: 10_000, output_tokens: 500,
      }),
    ];
    for (let i = 0; i < 16; i += 1) {
      rows.push(JSON.stringify({ step_index: 3 + i, type: "GENERIC", created_at: new Date(nowMs - (100 - i) * 1000).toISOString(), content: bigToolOutput }));
    }
    await writeFile(transcriptFile, rows.join("\n") + "\n");
    const agents = [{
      pane_id: "w6:p1", workspace_id: "w6", name: "mausbot-lead", agent: "agy", agent_status: "idle",
      cwd: project, terminal_id: "term_agy_cp",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    }];
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      return JSON.stringify({ result: { agents } });
    };
    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const first = await teams.get(true);
    expect(first.teams[0]!.agents[0]!.tokenUsage24h?.knownTokens).toBe(361_500);
    rows.push(JSON.stringify({
      step_index: 19, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 10_000).toISOString(),
      model: "gemini-4-neon-high", input_tokens: 2_000, cache_read_tokens: 8_000, output_tokens: 500,
    }));
    await writeFile(transcriptFile, rows.join("\n") + "\n");
    const second = await teams.get(true);
    expect(second.teams[0]!.agents[0]!.tokenUsage24h?.knownTokens).toBe(372_000);
  });

  it("drops oversized lines across chunks cleanly and invalidates incremental cache on same-inode overwrite", async () => {
    const nowMs = Date.UTC(2026, 10, 26, 11, 0);
    const { home, project, agyHome } = await createAgyFixture(nowMs);
    const transcriptFile = join(agyHome, "brain", SESSION, ".system_generated", "logs", "transcript.jsonl");
    const agents = [{
      pane_id: "w6:p1", workspace_id: "w6", name: "mausbot-lead", agent: "agy", agent_status: "idle",
      cwd: project, terminal_id: "term_agy_hardening",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    }];
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      return JSON.stringify({ result: { agents } });
    };

    // Build a > 4 MiB transcript where an oversized (> 1 MiB) GENERIC row spans the 4 MiB scan chunk boundary.
    const filler = JSON.stringify({ step_index: 1, type: "GENERIC", created_at: new Date(nowMs - 120_000).toISOString(), content: "a".repeat(500_000) });
    const rows: string[] = [];
    for (let i = 0; i < 7; i += 1) rows.push(filler);
    const oversizedRow = JSON.stringify({ step_index: 8, type: "GENERIC", created_at: new Date(nowMs - 90_000).toISOString(), content: "z".repeat(1_500_000) });
    rows.push(oversizedRow);
    const plannerRow = JSON.stringify({
      step_index: 9, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 30_000).toISOString(),
      model: "gemini-4-neon-high", input_tokens: 10_000, cache_read_tokens: 5_000, output_tokens: 500,
    });
    rows.push(plannerRow);
    await writeFile(transcriptFile, rows.join("\n") + "\n");

    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const first = await teams.get(true);
    expect(first.teams[0]!.agents[0]!.tokenUsage24h?.knownTokens).toBe(15_500);

    // Rewriting the same inode with different content above the previous offset and a larger total size must invalidate cached samples.
    const overwritten = rows.slice(0, 7).map((line, idx) => line.replace('"a"', `"b${idx}"`));
    overwritten.push(oversizedRow);
    overwritten.push(JSON.stringify({
      step_index: 9, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 20_000).toISOString(),
      model: "gemini-4-neon-high", input_tokens: 20_000, cache_read_tokens: 5_000, output_tokens: 500,
    }));
    overwritten.push(JSON.stringify({
      step_index: 10, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 10_000).toISOString(),
      model: "gemini-4-neon-high", input_tokens: 3_000, cache_read_tokens: 2_000, output_tokens: 250,
    }));
    await writeFile(transcriptFile, overwritten.join("\n") + "\n");

    const second = await teams.get(true);
    expect(second.teams[0]!.agents[0]!.tokenUsage24h?.knownTokens).toBe(30_750);
  });

  it("preserves trailing GENERIC activity timestamps and continuous activeSeconds across 512 KiB boundary", async () => {
    const nowMs = Date.UTC(2026, 10, 26, 12, 0);
    const { home, project, agyHome } = await createAgyFixture(nowMs);
    const transcriptFile = join(agyHome, "brain", SESSION, ".system_generated", "logs", "transcript.jsonl");
    const tUser = nowMs - 120_000;
    const tTool1 = nowMs - 90_000;
    const tTool2 = nowMs - 60_000;
    const tPlanner = nowMs - 30_000;
    const tTrailingGeneric = nowMs - 5_000;
    const bigToolOutput = "g".repeat(40_000);
    const rows = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: new Date(tUser).toISOString(), content: "Run long tool" }),
      JSON.stringify({ step_index: 1, type: "GENERIC", created_at: new Date(tTool1).toISOString(), content: bigToolOutput }),
    ];
    for (let i = 0; i < 14; i += 1) {
      rows.push(JSON.stringify({ step_index: 2 + i, type: "GENERIC", created_at: new Date(tTool1 + (i + 1) * 1_000).toISOString(), content: bigToolOutput }));
    }
    rows.push(JSON.stringify({ step_index: 16, type: "GENERIC", created_at: new Date(tTool2).toISOString(), content: "step" }));
    rows.push(JSON.stringify({
      step_index: 17, type: "PLANNER_RESPONSE", created_at: new Date(tPlanner).toISOString(),
      model: "gemini-4-neon-high", input_tokens: 4_000, cache_read_tokens: 1_000, output_tokens: 200,
    }));
    rows.push(JSON.stringify({ step_index: 18, type: "GENERIC", created_at: new Date(tTrailingGeneric).toISOString(), content: "trailing" }));
    await writeFile(transcriptFile, rows.join("\n") + "\n");

    const agents = [{
      pane_id: "w6:p2", workspace_id: "w6", name: "mausbot-dev1", agent: "agy", agent_status: "working",
      cwd: project, terminal_id: "term_agy_generic",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    }];
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      return JSON.stringify({ result: { agents } });
    };
    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const snap = await teams.get(true);
    const team = snap.teams[0]!;
    const member = team.agents[0]!;
    expect(team.lastActivityAt).toBe(tTrailingGeneric);
    expect(member.tokenUsage24h).toMatchObject({ knownTokens: 5_200, activeSeconds: 90 });

    // Also verify readAgySession directly: trailing GENERIC timestamp must never regress behind tokenScan.
    const direct = await readAgySession(agyHome, SESSION, nowMs);
    expect(direct?.lastActivityAt).toBe(tTrailingGeneric);
    expect(direct?.usage(nowMs - 24 * 60 * 60 * 1000).tokenUsage24h).toMatchObject({ knownTokens: 5_200, activeSeconds: 90 });

    // Verify configured effort & contextWindow changes invalidate the scan cache even when transcript stats are unchanged.
    const byomRows = [
      JSON.stringify({
        step_index: 0, type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 10_000).toISOString(),
        model: "MODEL_GOOGLE_GEMINI_INTERNAL_BYOM", input_tokens: 1_000, cache_read_tokens: 500, output_tokens: 100,
      }),
    ];
    for (let i = 0; i < 15; i += 1) {
      byomRows.push(JSON.stringify({ step_index: 1 + i, type: "GENERIC", created_at: new Date(nowMs - 5_000).toISOString(), content: bigToolOutput }));
    }
    await writeFile(transcriptFile, byomRows.join("\n") + "\n");
    const highCfg = await readAgySession(agyHome, SESSION, nowMs, { configuredModel: "gemini-4-neon-high" });
    expect(highCfg).toMatchObject({ model: "gemini-4-neon", reasoningEffort: "high", contextWindow: 1_048_576 });
    const lowCfg = await readAgySession(agyHome, SESSION, nowMs, { configuredModel: "gemini-4-neon-low" });
    expect(lowCfg).toMatchObject({ model: "gemini-4-neon", reasoningEffort: "low", contextWindow: 1_048_576 });
    const settingsChanged = await readAgySession(agyHome, SESSION, nowMs, {
      configuredModel: "custom-model",
      settings: {
        defaultModel: null,
        byKey: new Map([["custom-model", { modelId: "gemini-4-neon", effort: "medium", maxTokens: 200_000 }]]),
        byLabel: new Map(),
      },
    });
    expect(settingsChanged).toMatchObject({ model: "gemini-4-neon", reasoningEffort: "medium", contextWindow: 200_000 });
  });

  it("caches pane process-info per stable occupant for 30s and re-probes immediately when occupant changes", async () => {
    let clock = Date.UTC(2026, 10, 26, 8, 0);
    const { home, project } = await createAgyFixture(clock);
    let processInfoCalls = 0;
    let terminalId = "term_agy_1";
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) return JSON.stringify({ result: { workspaces: [{ workspace_id: "w6", label: "mymausbot" }] } });
      if (args.includes("process-info")) {
        processInfoCalls += 1;
        return JSON.stringify({
          result: {
            process_info: {
              pane_id: "w6:p5",
              foreground_processes: [{ argv: ["antigravity", "--model", "gemini-4-neon-1m"] }],
            },
          },
        });
      }
      return JSON.stringify({
        result: {
          agents: [{
            pane_id: "w6:p5", workspace_id: "w6", name: "mausbot-review", agent: "agy", agent_status: "idle",
            cwd: project, terminal_id: terminalId,
            agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
          }],
        },
      });
    };
    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => clock });
    await teams.get(true);
    expect(processInfoCalls).toBe(1);
    clock += 5_000;
    await teams.get(true);
    expect(processInfoCalls).toBe(1);
    clock += 31_000;
    await teams.get(true);
    expect(processInfoCalls).toBe(2);
    terminalId = "term_agy_2";
    clock += 2_000;
    await teams.get(true);
    expect(processInfoCalls).toBe(3);
  });

  it("verifies alphanumeric Herdr workspace IDs such as wA across teams, configuration, and activity", async () => {
    const nowMs = Date.UTC(2026, 10, 26, 10, 0);
    const { home, project } = await createAgyFixture(nowMs);
    const seat = {
      pane_id: "wA:p3",
      workspace_id: "wA",
      name: "mausbot-review",
      agent: "agy",
      agent_status: "done",
      cwd: project,
      terminal_id: "term_wa_3",
      agent_session: { agent: "agy", kind: "id", source: "herdr:antigravity_cli", value: SESSION },
    };
    const run = async (args: readonly string[]) => {
      if (args.includes("workspace")) {
        return JSON.stringify({ result: { workspaces: [{ workspace_id: "wA", label: "Finance Research" }] } });
      }
      if (args.includes("process-info")) {
        return JSON.stringify({
          result: {
            process_info: {
              pane_id: "wA:p3",
              foreground_processes: [{ argv: ["antigravity", "--model", "gemini-4-neon-1m"] }],
            },
          },
        });
      }
      return JSON.stringify({ result: { agents: [seat] } });
    };

    const teams = createLocalAgentTeamsProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const snapshot = await teams.get();
    const team = snapshot.teams[0]!;
    const member = team.agents[0]!;
    expect(team).toMatchObject({ id: "wA", name: "Finance Research", tokenUsage24h: { coverage: "partial", knownTokens: 36_000 } });
    expect(member).toMatchObject({
      id: "wA:p3",
      name: "mausbot-review",
      role: "Reviewer One",
      model: "gemini-4-neon",
      contextUsed: 35_000,
      tokenUsage24h: { coverage: "partial", knownTokens: 36_000 },
    });

    const config = createLocalAgentConfigurationProvider({ home, run });
    const rules = await config.getTeamRules("wA");
    expect(rules).toMatchObject({ teamId: "wA", status: "ready" });
    const cfg = await config.getAgent("wA:p3");
    expect(cfg.occupantId).toBe(localAgentOccupantId(seat, "wA:p3"));
    expect(cfg.agent.status).toBe("ready");

    const activity = createLocalAgentActivityProvider({ home, codexHome: join(home, ".codex"), run, now: () => nowMs });
    const recent = await activity.get("wA:p3");
    expect(recent.status).toBe("ready");
    expect(recent.events).toHaveLength(3);
  });
});
