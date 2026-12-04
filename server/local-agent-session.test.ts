import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  codexSessionId,
  createLocalAgentSessionReader,
  dashboardText,
  discoverCodexSessionFiles,
  unavailableMemberUsage,
} from "./local-agent-session.ts";

const tempDirs: string[] = [];

async function makeCodexHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "omb-local-agent-session-"));
  tempDirs.push(dir);
  return dir;
}

function codexAgent(id: string) {
  return {
    agent: "codex",
    agent_session: { kind: "id", agent: "codex", value: id },
  };
}

function jsonl(entries: unknown[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("unavailableMemberUsage, dashboardText, and codexSessionId", () => {
  it("returns the canonical unavailable member usage shape", () => {
    expect(unavailableMemberUsage()).toEqual({
      coverage: "unavailable",
      knownTokens: null,
      estimatedCost: { coverage: "unavailable", usd: null },
    });
  });

  it("redacts secrets, strips control/format characters, and bounds dashboardText", () => {
    expect(dashboardText(null, 20)).toBeNull();
    expect(dashboardText("   \u0000\u200B  ", 20)).toBeNull();
    const cleaned = dashboardText("  Investigate\nkey sk-ant-api03-1234567890abcdef1234567890abcdef  ", 80);
    expect(cleaned).not.toBeNull();
    expect(cleaned).toContain("Investigate");
    expect(cleaned).not.toContain("sk-ant-api03-1234567890abcdef");
    expect(dashboardText("abcdef", 4)).toBe("abcd");
  });

  it("extracts valid lowercase Codex UUID session ids and rejects invalid or non-Codex agents", () => {
    const uuid = "12345678-1234-4234-8234-1234567890AB";
    expect(codexSessionId(codexAgent(uuid))).toBe(uuid.toLowerCase());
    expect(codexSessionId({ agent: "claude", agent_session: { kind: "id", agent: "codex", value: uuid } })).toBeNull();
    expect(codexSessionId({ agent: "codex", agent_session: { kind: "name", agent: "codex", value: uuid } })).toBeNull();
    expect(codexSessionId({ agent: "codex", agent_session: { kind: "id", agent: "codex", value: "not-a-uuid" } })).toBeNull();
  });
});

describe("discoverCodexSessionFiles", () => {
  it("discovers matching session JSONL files under YYYY/MM/DD and marks duplicate ids as null", async () => {
    const home = await makeCodexHome();
    const idA = "aaaaaaaa-1111-4111-8111-111111111111";
    const idB = "bbbbbbbb-2222-4222-8222-222222222222";
    const idMissing = "cccccccc-3333-4333-8333-333333333333";

    const day1 = join(home, "sessions", "2026", "12", "03");
    const day2 = join(home, "sessions", "2026", "12", "04");
    const ignored = join(home, "sessions", "not-year", "12", "04");
    await mkdir(day1, { recursive: true });
    await mkdir(day2, { recursive: true });
    await mkdir(ignored, { recursive: true });

    const fileA = join(day2, `rollout-2026-12-04-${idA}.jsonl`);
    const fileB1 = join(day1, `rollout-2026-12-03-${idB}.jsonl`);
    const fileB2 = join(day2, `rollout-2026-12-04-${idB}.jsonl`);
    await writeFile(fileA, "");
    await writeFile(fileB1, "");
    await writeFile(fileB2, "");
    await writeFile(join(ignored, `rollout-${idMissing}.jsonl`), "");

    const found = await discoverCodexSessionFiles(home, new Set([idA, idB, idMissing]));
    expect(found.get(idA)).toBe(fileA);
    expect(found.get(idB)).toBeNull();
    expect(found.has(idMissing)).toBe(false);
  });
});

describe("createLocalAgentSessionReader", () => {
  it("parses session metadata, turn context, previews, incremental appends, and rolling usage windows", async () => {
    const home = await makeCodexHome();
    const id = "dddddddd-4444-4444-8444-444444444444";
    const missingId = "eeeeeeee-5555-4555-8555-555555555555";
    const dir = join(home, "sessions", "2026", "12", "04");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-04-${id}.jsonl`);

    const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const sessionStartIso = "2026-11-20T00:00:00.000Z";
    const firstTurnIso = "2026-12-04T11:50:00.000Z";
    const secondTurnIso = "2026-12-04T11:52:00.000Z";

    await writeFile(file, jsonl([
      { type: "session_meta", timestamp: sessionStartIso, payload: { id, cwd: "/tmp/workspace", timestamp: sessionStartIso } },
      { type: "turn_context", timestamp: firstTurnIso, payload: { model: "gpt-5.4", effort: "high", model_context_window: 200000 } },
      { type: "event_msg", timestamp: firstTurnIso, payload: { type: "user_message", message: "Audit backend coverage" } },
      {
        type: "event_msg",
        timestamp: firstTurnIso,
        payload: {
          type: "token_count",
          info: {
            model_context_window: 200000,
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, total_tokens: 1300 },
            total_token_usage: { total_tokens: 1300 },
          },
        },
      },
      {
        type: "response_item",
        timestamp: firstTurnIso,
        payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Finished first pass." }] },
      },
    ]));

    let clock = nowMs;
    const reader = createLocalAgentSessionReader(home, () => clock);
    const first = await reader([codexAgent(id), codexAgent(missingId)]);

    const obs = first.get(id)!;
    expect(obs).toMatchObject({
      model: "gpt-5.4",
      reasoningEffort: "high",
      contextUsed: 1300,
      contextWindow: 200000,
      taskHint: "Audit backend coverage",
      messagePreview: "Finished first pass.",
      sessionCwd: "/tmp/workspace",
      sessionStartedAt: Date.parse(sessionStartIso),
      lastActivityAt: Date.parse(firstTurnIso),
      tokenUsage24h: { coverage: "ready", knownTokens: 1300 },
      tokenUsage7d: { coverage: "ready", knownTokens: 1300 },
    });

    const memberFull = obs.memberUsage(null);
    expect(memberFull.tokenUsage24h).toMatchObject({
      coverage: "ready",
      knownTokens: 1300,
      outputTokens: 300,
    });
    expect(memberFull.tokenUsage7d.coverage).toBe("ready");

    const memberAfterSwitch = obs.memberUsage(Date.parse(firstTurnIso) + 1000);
    expect(memberAfterSwitch.tokenUsage24h).toEqual(unavailableMemberUsage());

    const missing = first.get(missingId)!;
    expect(missing.model).toBeNull();
    expect(missing.tokenUsage24h).toEqual({ coverage: "unavailable", knownTokens: null });
    expect(missing.memberUsage(null).tokenUsage24h).toEqual(unavailableMemberUsage());

    // Incremental append adds another token sample and updates taskHint/contextUsed.
    await appendFile(file, jsonl([
      {
        type: "event_msg",
        timestamp: secondTurnIso,
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", content: [{ text: "Run final checks" }] },
        },
      },
      {
        type: "event_msg",
        timestamp: secondTurnIso,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 200, total_tokens: 700 },
            total_token_usage: { total_tokens: 2000 },
          },
        },
      },
    ]));

    clock += 1000;
    const second = await reader([codexAgent(id)]);
    const obs2 = second.get(id)!;
    expect(obs2.taskHint).toBe("Run final checks");
    expect(obs2.contextUsed).toBe(700);
    expect(obs2.tokenUsage24h).toEqual({ coverage: "ready", knownTokens: 2000 });
    expect(obs2.memberUsage(null).tokenUsage24h).toMatchObject({
      coverage: "ready",
      knownTokens: 2000,
      outputTokens: 500,
      activeSeconds: 121,
    });
  });

  it("handles corrupted lines, mismatched session_meta ids, and shrunk/rewritten logs safely", async () => {
    const home = await makeCodexHome();
    const id = "ffffffff-6666-4666-8666-666666666666";
    const badId = "11111111-7777-4777-8777-777777777777";
    const dir = join(home, "sessions", "2026", "12", "04");
    await mkdir(dir, { recursive: true });
    const file = join(dir, `rollout-2026-12-04-${id}.jsonl`);
    const badFile = join(dir, `rollout-2026-12-04-${badId}.jsonl`);

    const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
    const t0 = "2026-11-20T00:00:00.000Z";
    const t1 = "2026-12-04T11:55:00.000Z";

    await writeFile(badFile, jsonl([
      { type: "session_meta", timestamp: t0, payload: { id: "00000000-0000-4000-8000-000000000000", cwd: "relative/path" } },
    ]));
    await writeFile(file, jsonl([
      { type: "session_meta", timestamp: t0, payload: { id, cwd: "/tmp/work", timestamp: t0 } },
      { type: "turn_context", timestamp: t1, payload: { model: "gpt-5.4" } },
      {
        type: "event_msg",
        timestamp: t1,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 100, total_tokens: 500 },
            total_token_usage: { total_tokens: 500 },
          },
        },
      },
    ]) + "{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\""); // malformed trailing partial line

    let clock = nowMs;
    const reader = createLocalAgentSessionReader(home, () => clock);
    const first = await reader([codexAgent(id), codexAgent(badId)]);
    expect(first.get(badId)?.sessionCwd).toBeNull();
    expect(first.get(badId)?.tokenUsage24h).toEqual({ coverage: "unavailable", knownTokens: null });
    expect(first.get(id)?.tokenUsage24h).toEqual({ coverage: "partial", knownTokens: 500 });

    // Rewrite/shrink log with lower total triggers lostAt so member usage downgrades to partial.
    await writeFile(file, jsonl([
      { type: "session_meta", timestamp: t0, payload: { id, cwd: "/tmp/work", timestamp: t0 } },
      { type: "turn_context", timestamp: t1, payload: { model: "gpt-5.4" } },
      {
        type: "event_msg",
        timestamp: t1,
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, total_tokens: 150 },
            total_token_usage: { total_tokens: 150 },
          },
        },
      },
    ]));
    clock += 15_000;
    const second = await reader([codexAgent(id)]);
    expect(second.get(id)?.memberUsage(null).tokenUsage24h).toMatchObject({
      coverage: "partial",
      knownTokens: 150,
    });
  });
});
