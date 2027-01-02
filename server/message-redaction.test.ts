import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { redactBotAuthored } from "./message-redaction.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, mask } from "./redact.ts";
import type { OptionCardData, WireMessage } from "../shared/wire.ts";

type BotMessageInput = Omit<WireMessage, "id" | "at"> & { at?: number };

const OPENAI_KEY = "sk-proj-TestSecretKey1234567890abcd";
const GITHUB_TOKEN = "ghp_0123456789abcdefghijKLMNOPQRST";
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const JWT_TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
const BEARER_TOKEN = "bearerSecretTok_9876543210";
const BASIC_CREDS = "dXNlcjpzdXBlclNlY3JldA==";
const URL_PASS = "s3cr3tPassw0rd";
const PEM_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const PEM_BLOCK = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

const scrubCleanups: Array<() => void> = [];

function registerHeldSecret(secret: string): void {
  scrubCleanups.push(
    addHeldSecretScrubber((text) => text.split(secret).join(HELD_SECRET_MASK)),
  );
}

afterEach(() => {
  while (scrubCleanups.length > 0) {
    scrubCleanups.pop()?.();
  }
});

describe("redactBotAuthored", () => {
  it("returns non-bot (user) messages untouched by reference even when they contain secrets", () => {
    const userMessage: BotMessageInput = {
      role: "user",
      kind: "text",
      text: `Use ${OPENAI_KEY} and https://alice:${URL_PASS}@db.example.com/app`,
      textParams: { token: GITHUB_TOKEN, count: 2 },
      card: {
        title: `Title ${AWS_KEY}`,
        subtitle: `Sub ${OPENAI_KEY}`,
        options: ["OK"],
      },
    };

    const result = redactBotAuthored(userMessage);

    expect(result).toBe(userMessage);
    expect(result.text).toContain(OPENAI_KEY);
    expect(result.text).toContain(URL_PASS);
    expect(result.textParams?.token).toBe(GITHUB_TOKEN);
    expect(result.card?.title).toContain(AWS_KEY);
  });

  it("scrubs credential patterns across text, textParams, compaction, dataResult, and call without mutating input", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "text",
      text: [
        `OpenAI=${OPENAI_KEY}`,
        `JWT=${JWT_TOKEN}`,
        `Authorization: Bearer ${BEARER_TOKEN}`,
        `Authorization: Basic ${BASIC_CREDS}`,
        `URL=https://admin:${URL_PASS}@internal.example/v1`,
        `CLI=--token ${GITHUB_TOKEN}`,
        PEM_BLOCK,
      ].join("\n"),
      textParams: {
        secret: OPENAI_KEY,
        note: `key=${AWS_KEY}`,
        attempts: 3,
      },
      compaction: {
        summary: `Earlier turn leaked api_key=my_super_secret_1234 and ${GITHUB_TOKEN}`,
        firstKeptId: "m-10",
        foldedThroughId: "m-9",
        tokensBefore: 12000,
        by: "harness",
      },
      dataResult: {
        botId: "bot-1",
        cardId: "card-1",
        title: `Report for ${AWS_KEY}`,
        kind: "table",
        sql: `SELECT * FROM creds WHERE token = '${OPENAI_KEY}'`,
      },
      call: {
        callId: "call-1",
        botId: "bot-1",
        client: "desktop",
        startedAt: 1000,
        endedAt: 2000,
        seconds: 1,
        endReason: "hung-up",
        title: `Call with ${GITHUB_TOKEN}`,
      },
    };

    const snapshot = structuredClone(input);
    const result = redactBotAuthored(input);

    expect(result).not.toBe(input);
    expect(input).toEqual(snapshot);

    expect(result.text).toContain(mask(OPENAI_KEY));
    expect(result.text).toContain(mask(JWT_TOKEN));
    expect(result.text).toContain(`Authorization: Bearer ${mask(BEARER_TOKEN)}`);
    expect(result.text).toContain(`Authorization: Basic ${mask(BASIC_CREDS)}`);
    expect(result.text).toContain(`https://admin:${mask(URL_PASS)}@internal.example/v1`);
    expect(result.text).toContain(`--token ${mask(GITHUB_TOKEN)}`);
    expect(result.text).toContain(`-----BEGIN PRIVATE KEY-----\n${mask(PEM_BODY)}\n-----END PRIVATE KEY-----`);
    for (const secret of [OPENAI_KEY, GITHUB_TOKEN, AWS_KEY, JWT_TOKEN, BEARER_TOKEN, BASIC_CREDS, URL_PASS, PEM_BODY]) {
      expect(result.text).not.toContain(secret);
    }

    expect(result.textParams).toEqual({
      secret: mask(OPENAI_KEY),
      note: `key=${mask(AWS_KEY)}`,
      attempts: 3,
    });
    expect(result.compaction?.summary).toBe(
      `Earlier turn leaked api_key=${mask("my_super_secret_1234")} and ${mask(GITHUB_TOKEN)}`,
    );
    expect(result.dataResult?.title).toBe(`Report for ${mask(AWS_KEY)}`);
    expect(result.dataResult?.sql).toBe(`SELECT * FROM creds WHERE token = '${mask(OPENAI_KEY)}'`);
    expect(result.call?.title).toBe(`Call with ${mask(GITHUB_TOKEN)}`);
  });

  it("is idempotent when applied repeatedly to already-redacted messages", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "text",
      text: `Leak ${OPENAI_KEY} and ${JWT_TOKEN}`,
      textParams: { detail: `Bearer ${BEARER_TOKEN}`, n: 1 },
    };

    const once = redactBotAuthored(input);
    const twice = redactBotAuthored(once);

    expect(twice).toEqual(once);
  });

  it("preserves absent optional fields on dataResult and call", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "call",
      dataResult: {
        botId: "bot-1",
        cardId: "card-2",
        title: `Clean title ${OPENAI_KEY}`,
        kind: "chart",
      },
      call: {
        callId: "call-2",
        botId: "bot-1",
        client: "web",
        startedAt: 10,
        endedAt: 20,
        seconds: 10,
        endReason: "idle",
      },
    };

    const result = redactBotAuthored(input);

    expect(result.dataResult?.title).toBe(`Clean title ${mask(OPENAI_KEY)}`);
    expect("sql" in result.dataResult!).toBe(false);
    expect(result.call).toEqual(input.call);
  });

  it("scrubs tool name, summary, and params when tool.name is non-empty and skips empty tool.name", () => {
    const withName: BotMessageInput = {
      role: "bot",
      kind: "activity",
      tool: {
        name: `Run curl --token ${GITHUB_TOKEN}`,
        nameParams: { target: OPENAI_KEY, count: 4 },
        summary: `Failed with ${AWS_KEY}`,
        summaryParams: { err: `password=topsecret99`, code: 401 },
      },
    };

    const redacted = redactBotAuthored(withName);
    expect(redacted.tool?.name).toBe(`Run curl --token ${mask(GITHUB_TOKEN)}`);
    expect(redacted.tool?.nameParams).toEqual({ target: mask(OPENAI_KEY), count: 4 });
    expect(redacted.tool?.summary).toBe(`Failed with ${mask(AWS_KEY)}`);
    expect(redacted.tool?.summaryParams).toEqual({ err: `password=${mask("topsecret99")}`, code: 401 });

    const minimalTool: BotMessageInput = {
      role: "bot",
      kind: "activity",
      tool: { name: `Ping ${OPENAI_KEY}` },
    };
    const minimalResult = redactBotAuthored(minimalTool);
    expect(minimalResult.tool).toEqual({ name: `Ping ${mask(OPENAI_KEY)}` });

    const emptyToolName: BotMessageInput = {
      role: "bot",
      kind: "activity",
      tool: { name: "", summary: `Contains ${OPENAI_KEY}` },
    };
    const emptyNameResult = redactBotAuthored(emptyToolName);
    expect(emptyNameResult.tool).toEqual({ name: "", summary: `Contains ${mask(OPENAI_KEY)}` });
    expect(emptyNameResult.tool).not.toBe(emptyToolName.tool);
  });

  it("scrubs routineRun and goalRun fields including optional detail normalization", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "routine.run",
      routineRun: {
        runId: "run-1",
        routineId: "rt-1",
        routineName: `Sync ${OPENAI_KEY}`,
        status: "failed",
        summary: `Sent ${GITHUB_TOKEN}`,
        error: `Rejected https://svc:${URL_PASS}@api.example.com`,
      },
      goalRun: {
        runId: "goal-1",
        goal: `Rotate ${AWS_KEY}`,
        status: "blocked",
        coordinatorBotId: "coord-1",
        coordinatorName: `Chief ${OPENAI_KEY}`,
        turnCount: 2,
        maxTurns: 5,
        detail: `Using Bearer ${BEARER_TOKEN}`,
        detailParams: { key: GITHUB_TOKEN, turn: 2 },
        startedAt: 100,
      },
    };

    const result = redactBotAuthored(input);

    expect(result.routineRun?.routineName).toBe(`Sync ${mask(OPENAI_KEY)}`);
    expect(result.routineRun?.summary).toBe(`Sent ${mask(GITHUB_TOKEN)}`);
    expect(result.routineRun?.error).toBe(`Rejected https://svc:${mask(URL_PASS)}@api.example.com`);

    expect(result.goalRun?.goal).toBe(`Rotate ${mask(AWS_KEY)}`);
    expect(result.goalRun?.coordinatorName).toBe(`Chief ${mask(OPENAI_KEY)}`);
    expect(result.goalRun?.detail).toBe(`Using Bearer ${mask(BEARER_TOKEN)}`);
    expect(result.goalRun?.detailParams).toEqual({ key: mask(GITHUB_TOKEN), turn: 2 });

    const emptyGoalDetail: BotMessageInput = {
      role: "bot",
      kind: "goal.run",
      routineRun: {
        runId: "run-2",
        routineId: "rt-2",
        routineName: "Clean routine",
        status: "completed",
      },
      goalRun: {
        runId: "goal-2",
        goal: "Clean goal",
        status: "working",
        coordinatorBotId: "coord-1",
        coordinatorName: "Chief",
        turnCount: 1,
        maxTurns: 3,
        detail: "",
        startedAt: 200,
      },
    };
    const emptyResult = redactBotAuthored(emptyGoalDetail);
    expect(emptyResult.routineRun).toEqual(emptyGoalDetail.routineRun);
    expect(emptyResult.goalRun?.detail).toBeUndefined();
    expect("detailParams" in emptyResult.goalRun!).toBe(false);
  });

  it("scrubs option card text fields and enforces the commandAllowlist drop invariant", () => {
    const legacyCard: OptionCardData & { summary?: string } = {
      title: `Approve ${OPENAI_KEY}`,
      subtitle: `Sub ${GITHUB_TOKEN}`,
      summary: `Legacy summary ${AWS_KEY}`,
      summaryParams: { cmd: `api_key=abcdef123456`, retries: 2 },
      held: `Held because Bearer ${BEARER_TOKEN}`,
      answeredText: `Answered with ${JWT_TOKEN}`,
      options: ["Allow", "Deny"],
      commandAllowlist: {
        command: "git status --short",
        cwd: "/workspace/project",
        providerInstanceId: "inst-1",
      },
    };

    const cleanAllowlistResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: legacyCard,
    });
    const outCard = cleanAllowlistResult.card as OptionCardData & { summary?: string };

    expect(outCard.title).toBe(`Approve ${mask(OPENAI_KEY)}`);
    expect(outCard.subtitle).toBe(`Sub ${mask(GITHUB_TOKEN)}`);
    expect(outCard.summary).toBe(`Legacy summary ${mask(AWS_KEY)}`);
    expect(outCard.summaryParams).toEqual({ cmd: `api_key=${mask("abcdef123456")}`, retries: 2 });
    expect(outCard.held).toBe(`Held because Bearer ${mask(BEARER_TOKEN)}`);
    expect(outCard.answeredText).toBe(`Answered with ${mask(JWT_TOKEN)}`);
    expect(outCard.commandAllowlist).toEqual(legacyCard.commandAllowlist);

    const secretCommandResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Run command",
        subtitle: "Approve command",
        options: ["Allow", "Deny"],
        commandAllowlist: {
          command: `curl -H "Authorization: Bearer ${BEARER_TOKEN}" https://example.com`,
          cwd: "/workspace/project",
          providerInstanceId: "inst-1",
        },
      },
    });
    expect(secretCommandResult.card?.commandAllowlist).toBeUndefined();

    const secretCwdResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Run command",
        subtitle: "Approve command",
        options: ["Allow", "Deny"],
        commandAllowlist: {
          command: "ls -la",
          cwd: `/workspace/${GITHUB_TOKEN}`,
          providerInstanceId: "inst-1",
        },
      },
    });
    expect(secretCwdResult.card?.commandAllowlist).toBeUndefined();
  });

  it("scrubs nested questionRequest questions, optional headers, and option descriptions", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "options",
      card: {
        title: "Questions",
        subtitle: "Please answer",
        options: [],
        questionRequest: {
          version: 1,
          questions: [
            {
              question: `Rotate ${OPENAI_KEY}?`,
              header: `Header ${AWS_KEY}`,
              multiSelect: true,
              options: [
                { label: `Use ${GITHUB_TOKEN}`, description: `Stores https://u:${URL_PASS}@host` },
                { label: "Skip" },
              ],
            },
            {
              question: `Confirm ${JWT_TOKEN}`,
              options: [{ label: "Yes" }],
            },
          ],
        },
      },
    };

    const result = redactBotAuthored(input);
    const questions = result.card?.questionRequest?.questions ?? [];

    expect(questions).toHaveLength(2);
    expect(questions[0]).toEqual({
      question: `Rotate ${mask(OPENAI_KEY)}?`,
      header: `Header ${mask(AWS_KEY)}`,
      multiSelect: true,
      options: [
        { label: `Use ${mask(GITHUB_TOKEN)}`, description: `Stores https://u:${mask(URL_PASS)}@host` },
        { label: "Skip" },
      ],
    });
    expect("description" in questions[0]!.options[1]!).toBe(false);
    expect(questions[1]).toEqual({
      question: `Confirm ${mask(JWT_TOKEN)}`,
      options: [{ label: "Yes" }],
    });
    expect("header" in questions[1]!).toBe(false);
  });

  it("scrubs routineRequest create, update (full and partial), and non-text operations", () => {
    const baseRequest = {
      version: 1 as const,
      requestId: "req-1",
      botId: "bot-1",
      threadId: "thread-1",
      createdAt: 1000,
    };

    const createResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Create routine",
        subtitle: "Confirm",
        options: ["Create", "Cancel"],
        routineRequest: {
          ...baseRequest,
          operation: {
            action: "create",
            routine: {
              name: `Deploy ${OPENAI_KEY}`,
              instructions: `Authenticate with ${GITHUB_TOKEN}`,
              schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
              runOn: "maus",
              durationMinutes: 15,
            },
          },
        },
      },
    });
    expect(createResult.card?.routineRequest?.operation).toEqual({
      action: "create",
      routine: {
        name: `Deploy ${mask(OPENAI_KEY)}`,
        instructions: `Authenticate with ${mask(GITHUB_TOKEN)}`,
        schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] },
        runOn: "maus",
        durationMinutes: 15,
      },
    });

    const updateFullResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Update routine",
        subtitle: "Confirm",
        options: ["Update", "Cancel"],
        routineRequest: {
          ...baseRequest,
          operation: {
            action: "update",
            routineId: "rt-1",
            expectedUpdatedAt: 999,
            changes: {
              name: `Updated ${AWS_KEY}`,
              instructions: `Use --api-key ${OPENAI_KEY}`,
              durationMinutes: 30,
            },
          },
        },
      },
    });
    expect(updateFullResult.card?.routineRequest?.operation).toEqual({
      action: "update",
      routineId: "rt-1",
      expectedUpdatedAt: 999,
      changes: {
        name: `Updated ${mask(AWS_KEY)}`,
        instructions: `Use --api-key ${mask(OPENAI_KEY)}`,
        durationMinutes: 30,
      },
    });

    const updatePartialResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Update duration",
        subtitle: "Confirm",
        options: ["Update", "Cancel"],
        routineRequest: {
          ...baseRequest,
          operation: {
            action: "update",
            routineId: "rt-2",
            expectedUpdatedAt: 1000,
            changes: { durationMinutes: 45 },
          },
        },
      },
    });
    const partialOp = updatePartialResult.card?.routineRequest?.operation;
    expect(partialOp).toEqual({
      action: "update",
      routineId: "rt-2",
      expectedUpdatedAt: 1000,
      changes: { durationMinutes: 45 },
    });
    if (partialOp?.action === "update") {
      expect("name" in partialOp.changes).toBe(false);
      expect("instructions" in partialOp.changes).toBe(false);
    }

    const deleteResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Delete routine",
        subtitle: "Confirm",
        options: ["Delete", "Cancel"],
        routineRequest: {
          ...baseRequest,
          operation: {
            action: "delete",
            routineId: "rt-3",
            expectedUpdatedAt: 1234,
          },
        },
      },
    });
    expect(deleteResult.card?.routineRequest?.operation).toEqual({
      action: "delete",
      routineId: "rt-3",
      expectedUpdatedAt: 1234,
    });
  });

  it("scrubs skillRequest and drops sha256 whenever preview, references, or hash fail integrity checks", () => {
    const cleanPreview = "# Skill\nRun tests cleanly.";
    const cleanHash = sha256Hex(cleanPreview);
    const baseSkill = {
      version: 1 as const,
      requestId: "sr-1",
      botId: "bot-1",
      threadId: "thread-1",
      stagedId: "staged-1",
      action: "create" as const,
      name: "helper",
      createdAt: 500,
    };

    const cleanResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Enable skill",
        subtitle: "Review",
        options: ["Enable", "Deny"],
        skillRequest: {
          ...baseSkill,
          gist: `Fetched with ${OPENAI_KEY}`,
          source: `https://user:${URL_PASS}@github.com/org/repo`,
          preview: cleanPreview,
          sha256: cleanHash,
          references: [{ path: "references/guide.md", content: "Safe guide content." }],
          warnings: [`Found ${AWS_KEY} in metadata`],
        },
      },
    });
    expect(cleanResult.card?.skillRequest).toMatchObject({
      gist: `Fetched with ${mask(OPENAI_KEY)}`,
      source: `https://user:${mask(URL_PASS)}@github.com/org/repo`,
      preview: cleanPreview,
      sha256: cleanHash,
      references: [{ path: "references/guide.md", content: "Safe guide content." }],
      warnings: [`Found ${mask(AWS_KEY)} in metadata`],
    });

    const dirtyPreview = `# Skill\nToken: ${GITHUB_TOKEN}`;
    const dirtyPreviewResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Enable skill",
        subtitle: "Review",
        options: ["Enable", "Deny"],
        skillRequest: {
          ...baseSkill,
          gist: "Clean gist",
          preview: dirtyPreview,
          sha256: sha256Hex(dirtyPreview),
          warnings: [],
        },
      },
    });
    expect(dirtyPreviewResult.card?.skillRequest?.preview).toBe(`# Skill\nToken: ${mask(GITHUB_TOKEN)}`);
    expect(dirtyPreviewResult.card?.skillRequest?.sha256).toBeUndefined();

    const dirtyRefResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Enable skill",
        subtitle: "Review",
        options: ["Enable", "Deny"],
        skillRequest: {
          ...baseSkill,
          gist: "Clean gist",
          preview: cleanPreview,
          sha256: cleanHash,
          references: [{ path: "references/auth.md", content: `export API_KEY=${OPENAI_KEY}` }],
          warnings: [],
        },
      },
    });
    expect(dirtyRefResult.card?.skillRequest?.references).toEqual([
      { path: "references/auth.md", content: `export API_KEY=${mask(OPENAI_KEY)}` },
    ]);
    expect(dirtyRefResult.card?.skillRequest?.sha256).toBeUndefined();

    const wrongHashResult = redactBotAuthored({
      role: "bot",
      kind: "options",
      card: {
        title: "Enable skill",
        subtitle: "Review",
        options: ["Enable", "Deny"],
        skillRequest: {
          ...baseSkill,
          gist: "Clean gist",
          preview: cleanPreview,
          sha256: "0".repeat(64),
          warnings: [],
        },
      },
    });
    expect(wrongHashResult.card?.skillRequest?.sha256).toBeUndefined();
  });

  it("scrubs profileRequest string fields while preserving boolean toggles", () => {
    const input: BotMessageInput = {
      role: "bot",
      kind: "options",
      card: {
        title: "Update profile",
        subtitle: "Review",
        options: ["Apply", "Cancel"],
        profileRequest: {
          version: 1,
          requestId: "pr-1",
          botId: "bot-1",
          threadId: "thread-1",
          targetBotId: "bot-2",
          targetName: `Bot ${OPENAI_KEY}`,
          createdAt: 1000,
          reason: `Needs ${GITHUB_TOKEN}`,
          before: {
            name: `Old ${AWS_KEY}`,
            soul: `Prior Bearer ${BEARER_TOKEN}`,
            notifications: false,
            speakReplies: true,
          },
          changes: {
            title: `New ${JWT_TOKEN}`,
            cwd: `/srv/${OPENAI_KEY}`,
            browserProfile: `prof-${GITHUB_TOKEN}`,
            notifications: true,
            speakReplies: false,
          },
          expectedRevision: "rev-1",
        },
      },
    };

    const result = redactBotAuthored(input);
    const pr = result.card?.profileRequest;

    expect(pr?.targetName).toBe(`Bot ${mask(OPENAI_KEY)}`);
    expect(pr?.reason).toBe(`Needs ${mask(GITHUB_TOKEN)}`);
    expect(pr?.before).toEqual({
      name: `Old ${mask(AWS_KEY)}`,
      soul: `Prior Bearer ${mask(BEARER_TOKEN)}`,
      notifications: false,
      speakReplies: true,
    });
    expect(pr?.changes).toEqual({
      title: `New ${mask(JWT_TOKEN)}`,
      cwd: `/srv/${mask(OPENAI_KEY)}`,
      browserProfile: `prof-${mask(GITHUB_TOKEN)}`,
      notifications: true,
      speakReplies: false,
    });
  });

  it("scrubs connector, secret (with descriptionParts and empty reason), and signIn cards", () => {
    const fullInput: BotMessageInput = {
      role: "bot",
      kind: "secret",
      connector: {
        slug: "github",
        label: `GitHub ${GITHUB_TOKEN}`,
        description: `Connect using ${OPENAI_KEY}`,
        status: "failed",
        resumeKey: "rk-1",
        error: `Auth failed for https://u:${URL_PASS}@github.com`,
      },
      secret: {
        target: "customSecret",
        label: `Secret ${AWS_KEY}`,
        description: `Needed for ${JWT_TOKEN}`,
        descriptionParts: {
          baseCode: "secretCard.geminiTts.description",
          reason: `Reason ${OPENAI_KEY}`,
          bot: `Bot ${GITHUB_TOKEN}`,
        },
        placeholder: "Paste value",
        helpUrl: "",
        reason: `Custom reason Bearer ${BEARER_TOKEN}`,
        requestKey: "req-k1",
        error: `Bad key ${OPENAI_KEY}`,
      },
      signIn: {
        url: "https://example.com/login",
        site: "example.com",
        place: "browser",
        reason: `Sign in with ${GITHUB_TOKEN}`,
        error: `Rejected ${AWS_KEY}`,
      },
    };

    const fullResult = redactBotAuthored(fullInput);

    expect(fullResult.connector).toMatchObject({
      label: `GitHub ${mask(GITHUB_TOKEN)}`,
      description: `Connect using ${mask(OPENAI_KEY)}`,
      error: `Auth failed for https://u:${mask(URL_PASS)}@github.com`,
    });
    expect(fullResult.secret).toMatchObject({
      label: `Secret ${mask(AWS_KEY)}`,
      description: `Needed for ${mask(JWT_TOKEN)}`,
      descriptionParts: {
        baseCode: "secretCard.geminiTts.description",
        reason: `Reason ${mask(OPENAI_KEY)}`,
        bot: `Bot ${mask(GITHUB_TOKEN)}`,
      },
      reason: `Custom reason Bearer ${mask(BEARER_TOKEN)}`,
      error: `Bad key ${mask(OPENAI_KEY)}`,
    });
    expect(fullResult.signIn).toMatchObject({
      reason: `Sign in with ${mask(GITHUB_TOKEN)}`,
      error: `Rejected ${mask(AWS_KEY)}`,
    });

    const emptyOptionals: BotMessageInput = {
      role: "bot",
      kind: "secret",
      connector: {
        slug: "slack",
        label: "Slack",
        description: "Connect Slack",
        status: "required",
        resumeKey: "rk-2",
        error: "",
      },
      secret: {
        target: "openaiApiKey",
        label: "OpenAI API key",
        description: "Runs OpenAI models.",
        placeholder: "sk-…",
        helpUrl: "https://platform.openai.com/api-keys",
        reason: "",
        requestKey: "req-k2",
        error: "",
      },
      signIn: {
        url: "https://example.com/login",
        site: "example.com",
        place: "local",
        reason: "",
        error: "",
      },
    };

    const emptyResult = redactBotAuthored(emptyOptionals);
    expect(emptyResult.connector?.error).toBeUndefined();
    expect(emptyResult.secret?.reason).toBe("");
    expect("descriptionParts" in emptyResult.secret!).toBe(false);
    expect(emptyResult.secret?.error).toBeUndefined();
    expect(emptyResult.signIn?.reason).toBeUndefined();
    expect(emptyResult.signIn?.error).toBeUndefined();
  });

  it("applies registered held-secret scrubbers (including short values) across text and commandAllowlist", () => {
    registerHeldSecret("482910");
    registerHeldSecret("vault-only-passphrase");

    const result = redactBotAuthored({
      role: "bot",
      kind: "options",
      text: "482910",
      card: {
        title: "Run with vault-only-passphrase",
        subtitle: "OTP 482910",
        options: ["Allow", "Deny"],
        commandAllowlist: {
          command: "echo vault-only-passphrase",
          cwd: "/workspace/app",
          providerInstanceId: "inst-1",
        },
      },
    });

    expect(result.text).toBe(HELD_SECRET_MASK);
    expect(result.card?.title).toBe(`Run with ${HELD_SECRET_MASK}`);
    expect(result.card?.subtitle).toBe(`OTP ${HELD_SECRET_MASK}`);
    expect(result.card?.commandAllowlist).toBeUndefined();
  });

  it("scrubs every tool preview even with an empty name, without changing the caller's tool", () => {
    const secret = "sk-" + "x".repeat(24);
    const tool = {
      name: "", itemId: "call", label: secret, spoken: secret, problem: secret,
      input: secret, output: secret, summary: secret,
      whose: { person: secret, app: secret },
      step: { activity: "command" as const, target: secret, detail: secret },
    };
    const before = structuredClone(tool);
    const result = redactBotAuthored({ role: "bot", kind: "activity", tool });
    const safe = mask(secret);
    expect(result.tool).toEqual({
      name: "", itemId: "call", label: safe, spoken: safe, problem: safe,
      input: safe, output: safe, summary: safe,
      whose: { person: safe, app: safe },
      step: { activity: "command", target: safe, detail: safe },
    });
    expect(tool).toEqual(before);
  });
});
