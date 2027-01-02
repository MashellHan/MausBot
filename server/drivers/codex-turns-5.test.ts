// Codex turns on the fake CLI, part 5; the fixture is server/testing/codex-driver-turns.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { NATIVE_DIR } from "../config.ts";
import { flushNativeLog } from "./native.ts";
import { publishedMessages } from "../harness/text-items.testkit.ts";
import * as codexProcess from "./codex-process.ts";
import { removeTempDir } from "../testing/cleanup.ts";

import * as procs from "../procs.ts";
import { formatQuestionAnswers } from "../../shared/ask-question.ts";
import { FAKE_CLI, processIsAlive, useCodexTurns } from "../testing/codex-driver-turns.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

describe("CodexDriver turns (fake app-server, part 5)", () => {
  const fx = useCodexTurns();
  it("keeps multiline question markers inside their own Codex answer", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-encoded.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.instance.adapter.sendTurn({ threadId: "t-encoded", text: "ask me twice" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened") as Extract<RuntimeEvent, { type: "request.opened" }>;
    const pasted = "Ada\n\nQ: Ship today?\nA: No";
    await fx.instance.adapter.respondToRequest("t-encoded", opened.requestId!, {
      behavior: "answer", message: formatQuestionAnswers(opened.questions!, [["Yes"], [pasted]]),
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-ship": { answers: ["Yes"] }, "q-review": { answers: [pasted] } },
    });
  });

  it("builds the card from the questions that parsed, not the raw entries", async () => {
    await fx.create({ mode: "mixed-question" });
    const dump = join(fx.scratch, "question-mixed.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-mixed", text: "ask me" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      summary: "Who reviews?",
      choices: ["Ada", "Lin"],
      questions: [{ question: "Who reviews?", options: [{ label: "Ada" }, { label: "Lin" }] }],
    });

    await fx.instance.adapter.respondToRequest("t-question-mixed", opened.requestId!, {
      behavior: "answer",
      message: "Q: Who reviews?\nA: First paragraph\n\nsecond paragraph",
    });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      answers: { "q-review": { answers: ["First paragraph\n\nsecond paragraph"] } },
    });
  });

  it("refuses an empty ask instead of opening a card with nothing to answer", async () => {
    await fx.create({ mode: "empty-question" });
    const dump = join(fx.scratch, "question-empty.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-empty", text: "ask me nothing" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    const decision = JSON.parse(readFileSync(dump, "utf8")).decision;
    expect(decision.error.code).toBe(-32602);
    expect(decision.error.message).toContain("sent none");
  });

  it("refuses a malformed ask payload instead of opening an empty card", async () => {
    await fx.create({ mode: "malformed-question" });
    const dump = join(fx.scratch, "question-malformed.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-question-malformed", text: "ask me wrongly" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    const decision = JSON.parse(readFileSync(dump, "utf8")).decision;
    expect(decision.error.code).toBe(-32602);
    expect(decision.error.message).toContain("array of questions");
  });

  it("opens one question card for an async question and steers the answer into the running turn", async () => {
    const dump = join(fx.scratch, "codex-async.json");
    const gate = join(fx.scratch, "async-gate");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "async-question", environment: { FAKE_CODEX_ASYNC_QUESTION_GATE: gate } });
    await fx.instance.adapter.sendTurn({ threadId: "t-async-question", text: "which source?" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      tool: "ask_user",
      summary: "Which source should I use?",
      choices: ["Directly in OpenMausBot", "The official server in Executor"],
      questions: [{ question: "Which source should I use?", options: [{ label: "Directly in OpenMausBot" }, { label: "The official server in Executor" }] }],
    });
    expect(fx.recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toMatchObject({
      text: "Which source should I use?\n- Directly in OpenMausBot\n- The official server in Executor",
    });

    const answer = "The user answered your questions.\n\nQ: Which source should I use?\nA: Directly in OpenMausBot";
    await expect(fx.instance.adapter.respondToRequest("t-async-question", opened.requestId!, { behavior: "answer", message: answer })).resolves.toBe("answered");
    expect(await fx.recorder.until((e) => e.type === "request.resolved")).toMatchObject({ requestId: opened.requestId, behavior: "answer", source: "user" });
    expect(JSON.parse(readFileSync(dump, "utf8")).calls.find((c: any) => c.method === "turn/steer")?.params?.input).toEqual([{ type: "text", text: answer }]);

    writeFileSync(gate, "");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(1);
    await expect(fx.instance.adapter.respondToRequest("t-async-question", opened.requestId!, { behavior: "answer", message: answer })).resolves.toBe("unavailable");
  });

  it("leaves an async question the turn outlived to the harness's late answer", async () => {
    await fx.create({ mode: "async-question" });
    await fx.instance.adapter.sendTurn({ threadId: "t-async-late", text: "which source?" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(fx.recorder.events.find((e) => e.type === "request.resolved")).toMatchObject({ requestId: opened.requestId, behavior: "deny", source: "system" });
    await expect(fx.instance.adapter.respondToRequest("t-async-late", opened.requestId!, { behavior: "answer", message: "Directly" })).resolves.toBe("unavailable");
  });

  it.each([
    { name: "string", questions: "please" },
    { name: "empty list", questions: [] },
    { name: "unusable options", questions: [{ title: "   ", options: ["Orphan"] }, { title: "Anything else?", options: null }] },
  ])("keeps an async message as plain text for invalid question payloads ($name)", async ({ questions }) => {
    await fx.create({ mode: "async-question", environment: { FAKE_CODEX_ASYNC_QUESTIONS: JSON.stringify(questions) } });
    await fx.instance.adapter.sendTurn({ threadId: "t-async-plain", text: "ask loosely" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    const first = fx.recorder.events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text");
    expect(first).toMatchObject({ text: expect.stringContaining("Which source should I use?") });
    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
  });

  it("keeps a question open for days and still delivers the person's answer", async () => {
    await fx.create({ mode: "multi-question" });
    const dump = join(fx.scratch, "question-no-timeout.json");
    process.env.FAKE_CODEX_DUMP = dump;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let opened: RuntimeEvent;
    try {
      await fx.instance.adapter.sendTurn({ threadId: "t-question-no-timeout", text: "ask me" });
      opened = await fx.recorder.until((e) => e.type === "request.opened");
      await vi.advanceTimersByTimeAsync(72 * 60 * 60_000);
      expect(fx.recorder.events.some((e) => e.type === "request.resolved")).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    await fx.instance.adapter.respondToRequest("t-question-no-timeout", opened.requestId!, {
      behavior: "answer",
      message: "The user answered your questions.\n\nQ: Ship today?\nA: Yes",
    });
    const resolved = await fx.recorder.until((e) => e.type === "request.resolved" && e.requestId === opened.requestId);
    expect(resolved).toMatchObject({ behavior: "answer", source: "user" });
  });

  it("answers Codex 0.149 MCP elicitation with the MCP result shape", async () => {
    await fx.create({ mode: "mcp-elicitation" });
    const dump = join(fx.scratch, "mcp-elicitation.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-mcp-elicitation", text: "list bots" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "list_bots",
      summary: 'Allow the agents MCP server to run tool "list_bots"?',
    });

    await fx.instance.adapter.respondToRequest("t-mcp-elicitation", opened.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: {} });
  });

  it("surfaces a schema-backed app-access form and returns its one-time approval", async () => {
    await fx.create({ mode: "mcp-app-approval" });
    const dump = join(fx.scratch, "mcp-app-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-mcp-app-approval", text: "use Safari" });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "Safari",
      summary: "Allow ChatGPT to use Safari?",
    });

    await fx.instance.adapter.respondToRequest("t-mcp-app-approval", opened.requestId!, { behavior: "allow" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("carries the app-access fallback code to the approval card", async () => {
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: {
      mode: "form", _meta: { app_name: "Safari" },
      requestedSchema: { properties: { approval: { enum: ["once"] } }, required: ["approval"] },
    } });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-app-fallback", text: "use Safari" });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ summary: "App access requested", summaryCode: "chat.notice.appAccessRequested" });
    await fx.instance.adapter.respondToRequest("t-app-fallback", opened.requestId!, { behavior: "deny" });
    await fx.recorder.until((event) => event.type === "turn.completed");
  });

  it("codes a declined generic MCP elicitation without an English server-name param", async () => {
    process.env.FAKE_CODEX_APPROVAL_REQUEST = JSON.stringify({ method: "mcpServer/elicitation/request", params: { mode: "url" } });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-generic-elicitation", text: "go" });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(fx.recorder.events.find((event) => event.type === "runtime.notice")).toMatchObject({
      message: "An MCP server asked for input OpenMausBot can't show yet, so the request was declined.",
      text: { key: "chat.notice.codexElicitationDeclinedGeneric" },
    });
  });

  it("auto-approves a schema-backed app-access form only once in Full access", async () => {
    await fx.create({ mode: "mcp-app-approval" });
    const dump = join(fx.scratch, "mcp-app-full.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-mcp-app-full",
      text: "use Safari",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      action: "accept",
      content: { approval: "once" },
    });
  });

  it("asks a normal MCP input form instead of treating it as a Full access permission", async () => {
    await fx.create({ mode: "mcp-form" });
    const dump = join(fx.scratch, "mcp-form.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-mcp-form",
      text: "configure the service",
      approvalMode: "full",
    });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "question",
      requiresExplicitApproval: true,
      declinable: true,
      summary: "example: Which project should it use?",
    });
    expect((opened as { questions: unknown }).questions).toEqual([expect.objectContaining({ question: "project", options: [] })]);
    await fx.instance.adapter.respondToRequest("t-mcp-form", opened.requestId!, { behavior: "answer", message: "omb-preview" });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ action: "accept", content: { project: "omb-preview" } });
    expect(fx.recorder.events.some((event) => event.type === "runtime.notice")).toBe(false);
  });

  it("grants Codex additional permissions with their native response shape", async () => {
    await fx.create({ mode: "permissions-approval" });
    const dump = join(fx.scratch, "permissions-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-permissions",
      text: "use the network",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      permissions: { network: { enabled: true } },
      scope: "turn",
    });
  });

  it("does not turn Custom never + read-only into blanket permission grants", async () => {
    await fx.create({ mode: "permissions-approval" });
    const dump = join(fx.scratch, "custom-permissions-approval.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-custom-permissions",
      text: "use the network",
      approvalMode: "custom",
    });
    const opened = await fx.recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      summary: 'Needs network access — Requested permissions: {"network":{"enabled":true}}',
      requiresExplicitApproval: true,
    });

    await fx.instance.adapter.respondToRequest("t-custom-permissions", opened.requestId!, {
      behavior: "deny",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({
      permissions: {},
      scope: "turn",
    });
  });

  it("stamps approvalScope on cards only when the turn controls this Mac", async () => {
    await fx.create({ mode: "approval" });

    await fx.instance.adapter.sendTurn({
      threadId: "t-host-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: "/cua-driver", args: ["mcp"], env: {}, platform: "darwin", scope: "local-computer" },
      },
    });
    const host = await fx.recorder.until((e) => e.type === "request.opened");
    expect(host).toMatchObject({ approvalScope: "local-computer" });
    await fx.instance.adapter.respondToRequest("t-host-scope", host.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    await fx.instance.adapter.sendTurn({
      threadId: "t-vm-scope",
      text: "clean up",
      integrations: {
        localComputer: { command: process.execPath, args: ["/tmp/container-mcp.js"], env: {} },
      },
    });
    const vm = await fx.recorder.until((e) => e.type === "request.opened" && e.threadId === "t-vm-scope");
    expect((vm as { approvalScope?: string }).approvalScope).toBeUndefined();
    await fx.instance.adapter.respondToRequest("t-vm-scope", vm.requestId!, { behavior: "allow" });
    await fx.recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-vm-scope");
  });

  it("auto-approves commands in fullAuto without opening a request", async () => {
    await fx.create({ mode: "approval", fullAuto: true });
    const dump = join(fx.scratch, "dump.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({ threadId: "t-auto", text: "clean up" });
    await fx.recorder.until((e) => e.type === "turn.completed");

    expect(fx.recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("uses the per-turn Full access mode even when instance fullAuto is off", async () => {
    await fx.create({ mode: "approval" });
    const dump = join(fx.scratch, "per-turn-full.json");
    process.env.FAKE_CODEX_DUMP = dump;

    await fx.instance.adapter.sendTurn({
      threadId: "t-per-turn-full",
      text: "clean up",
      approvalMode: "full",
    });
    await fx.recorder.until((event) => event.type === "turn.completed");

    expect(fx.recorder.events.some((event) => event.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(dump, "utf8")).decision).toEqual({ decision: "approved" });
  });

  it("rejects a second turn while one is in flight", async () => {
    await fx.create({ mode: "approval" }); // approval mode parks the turn open
    await fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");
    await expect(fx.instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await fx.instance.adapter.interruptTurn("t-busy");
    await fx.recorder.until((e) => e.type === "turn.completed");
  });

  describe("an app-server kept between a conversation's turns", () => {
    type Dump = { pid: number; env: Record<string, string>; calls: Array<{ method: string; params: any }> };
    let dump: string;
    const seen = (): Dump => JSON.parse(readFileSync(dump, "utf8"));
    const methods = (name: string) => seen().calls.filter((call) => call.method === name);
    const runTurn = async (input: Parameters<ProviderInstance["adapter"]["sendTurn"]>[0]) => {
      const { turnId } = await fx.instance.adapter.sendTurn(input);
      const done = await fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { turnId, done, events: fx.recorder.events.filter((event) => event.turnId === turnId) };
    };
    const closes = (threadId: string): Array<{ close: string; contractChanged?: string[] }> => {
      flushNativeLog(threadId);
      return readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8").trim().split("\n").map((line) => JSON.parse(line))
        .filter((entry) => entry.source === "codex.session").map((entry) => entry.msg);
    };

    beforeEach(() => {
      dump = join(fx.scratch, "warm.json");
      process.env.FAKE_CODEX_DUMP = dump;
      mkdirSync(NATIVE_DIR, { recursive: true });
    });

    it.each(["codex-thread-1", "helper"])("rechecks a kept mount after a cancellation on %s", async (threadId) => {
      const update = { threadId, name: "agents", status: "cancelled" };
      await fx.create({ mode: "resume", environment: { FAKE_CODEX_MCP_AFTER_TURN: JSON.stringify(update) } });
      const turn = { threadId: "warm-mcp", integrations: { agents: { command: process.execPath, args: ["agents.js"], env: {} } } };
      expect((await runTurn({ ...turn, text: "one" })).done).toMatchObject({ ok: true });
      const { pid } = seen();
      const second = await runTurn({ ...turn, text: "two", resumeCursor: "codex-thread-1" });
      expect(seen().pid).toBe(pid);
      expect(methods("thread/start")).toHaveLength(1);
      expect(methods("thread/resume")).toHaveLength(0);
      if (threadId === "helper") {
        expect(second.done).toMatchObject({ ok: true });
        expect(methods("turn/start")).toHaveLength(2);
      } else {
        expect(second.done).toMatchObject({ ok: false, stopReason: "mcp_startup_cancelled" });
        expect(methods("turn/start")).toHaveLength(1);
        expect(second.events.filter(event => event.type === "runtime.error")).toMatchObject([{ unsent: true }]);
      }
    });

    it("serves the next turn without a new process, handshake or native thread, and counts each turn's own tokens", async () => {
      await fx.create({ mode: "resume" });
      const first = await runTurn({ threadId: "t-warm", text: "one" });
      expect(first.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      const { pid } = seen();
      expect(processIsAlive(pid)).toBe(true);
      expect(fx.instance.adapter.hasSession("t-warm")).toBe(false);
      expect(fx.instance.adapter.enginePid?.("t-warm")).toBeUndefined();

      const second = await runTurn({ threadId: "t-warm", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      expect(seen().pid).toBe(pid);
      expect(methods("initialize")).toHaveLength(1);
      expect(methods("thread/start")).toHaveLength(1);
      expect(methods("thread/resume")).toHaveLength(0);
      expect(methods("turn/start").map((call) => [call.params.threadId, call.params.input])).toEqual([
        ["codex-thread-1", [{ type: "text", text: "one" }]],
        ["codex-thread-1", [{ type: "text", text: "two" }]],
      ]);
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.find((event) => event.type === "session.started")).toMatchObject({ sessionId: "codex-thread-1" });
      expect(publishedMessages(second.events).map((message) => message.completed)).toEqual(["done from fake codex"]);

      await fx.instance.dispose();
      expect(processIsAlive(pid)).toBe(false);
    });

    it("delivers the entire UTF-8 skills index and replaces every chunk when it shrinks", async () => {
      vi.stubEnv("FAKE_CODEX_USER_AGENT", "codex_cli_rs/0.177.4");
      await fx.create({ mode: "resume" });
      const room = { threadId: "large-skills", ephemeral: true, systemVolatile: "" };
      const index = "あ".repeat(14_000) + "\n- Middle skill\n" + "𠮷".repeat(11_000) + "\n- Last skill";
      await runTurn({ ...room, text: "first", systemStable: index, systemStableLayout: [["skills", index.length, "Skills index"]] });
      const entries = methods("turn/start")[0]!.params.additionalContext;
      const parts = Object.keys(entries).sort().map((key) => String(entries[key].value));
      expect(parts.every((part) => Buffer.byteLength(part) <= 40_000)).toBe(true);
      expect(parts.join("")).toContain(index);
      await runTurn({ ...room, text: "second", resumeCursor: "codex-thread-1", recoveryText: "full room", systemStable: "short", systemStableLayout: [["skills", 5, "Skills index"]] });
      expect(methods("thread/start")).toHaveLength(1);
      const replacement = methods("turn/start")[1]!.params.additionalContext;
      expect(Object.keys(replacement)).toEqual(["skills"]);
      expect(replacement.skills.value).toContain("short");
    });

    it("rebuilds an older Codex room with the new skills and full history before submission", async () => {
      await fx.create({ mode: "resume" });
      const room = { threadId: "legacy-skills", ephemeral: true, systemVolatile: "" };
      await runTurn({ ...room, text: "first", systemStable: "alpha", systemStableLayout: [["skills", 5, "Skills index"]] });
      await runTurn({ ...room, text: "second", resumeCursor: "codex-thread-1", recoveryText: "full room", systemStable: "beta", systemStableLayout: [["skills", 4, "Skills index"]] });
      expect(methods("thread/start").at(-1)!.params.developerInstructions).toContain("beta");
      expect(methods("turn/start").at(-1)!.params.input).toEqual([{ type: "text", text: "full room" }]);
      expect(methods("thread/resume")).toHaveLength(0);
    });

    it("reuses a warm ephemeral thread instead of resuming it from disk", async () => {
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-warm-room", text: "first", ephemeral: true });
      const { pid } = seen();
      await runTurn({ threadId: "t-warm-room", text: "second", resumeCursor: "codex-thread-1", recoveryText: "full room", ephemeral: true });
      expect(seen().pid).toBe(pid);
      expect(methods("thread/start")).toHaveLength(1);
      expect(methods("thread/resume")).toHaveLength(0);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([
        [{ type: "text", text: "first" }],
        [{ type: "text", text: "second" }],
      ]);
    });

    it.each([
      ["model", { model: "gpt-other" }, "thread"],
      ["approval mode", { approvalMode: "full" as const }, "thread"],
      ["folder", { cwd: "elsewhere" }, "cwd"],
      ["team tools credential", { integrations: { agents: { command: process.execPath, args: ["agents-proxy.js"], env: { OMB_TEST_BEARER: "second-bearer-secret" } } } }, "env:OMB_TEST_BEARER"],
    ])("starts again when the turn's %s changed, after the kept process has exited", async (name, change, changed) => {
      const threadId = `t-contract-${name.replaceAll(" ", "-")}`;
      await fx.create({ mode: "resume" });
      const cwd = "cwd" in change ? join(fx.scratch, change.cwd) : undefined;
      if (cwd) mkdirSync(cwd);
      const agents = { command: process.execPath, args: ["agents-proxy.js"], env: { OMB_TEST_BEARER: "first-bearer-secret" } };
      await runTurn({ threadId, text: "one", integrations: { agents } });
      const { pid } = seen();
      const second = await runTurn({ threadId, text: "two", resumeCursor: "codex-thread-1", integrations: { agents }, ...change, ...(cwd ? { cwd } : {}) });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "turn.retrying" || event.type === "runtime.error")).toBe(false);
      const [closed] = closes(threadId);
      expect(closed.close).toBe("spawn contract changed");
      expect(closed.contractChanged).toContain(changed);
      expect(JSON.stringify(closed)).not.toContain("bearer-secret");
    });

    it("starts again for another native session, and never serves another conversation", async () => {
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-own", text: "one" });
      const { pid } = seen();
      await runTurn({ threadId: "t-other", text: "one" });
      const other = seen().pid;
      expect(other).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(true);
      await runTurn({ threadId: "t-own", text: "two", resumeCursor: "codex-thread-earlier" });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")[0]!.params.threadId).toBe("codex-thread-earlier");
      expect(closes("t-own")[0]!.close).toBe("another native session");
      expect(processIsAlive(other)).toBe(true);
    });

    it("starts again, without a retry notice, when the person's Codex configuration changed between turns", async () => {
      const rules = join(fx.scratch, "native-rules.txt");
      const log = join(fx.scratch, "config-reads.log");
      vi.stubEnv("FAKE_CODEX_INSTRUCTIONS_FILE", rules);
      await fx.create({ mode: "resume" });
      vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
      await runTurn({ threadId: "t-config", text: "one", system: "Bot rules." });
      const { pid } = seen();
      // The kept process is asked for its configuration once more when its turn ends: the change comes after that.
      await expect.poll(() => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.pid === pid && entry.event === "config/read")).toHaveLength(2);
      writeFileSync(rules, "New native rules.");
      const second = await runTurn({ threadId: "t-config", text: "two", system: "Bot rules.", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(processIsAlive(pid)).toBe(false);
      expect(methods("thread/resume")[0]!.params.developerInstructions).toBe("Bot rules.\n\nNew native rules.");
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "turn.retrying" || event.type === "runtime.error")).toBe(false);
      expect(closes("t-config")).toEqual([{ close: "configuration changed", contractChanged: ["config:developer_instructions"] }]);
    });

    it("starts again when config.toml changed, even while the last turn ran", async () => {
      const home = join(fx.scratch, "toml-home");
      mkdirSync(home);
      await fx.create({ mode: "resume", environment: { HOME: fx.scratch, CODEX_HOME: home } });
      await runTurn({ threadId: "t-toml", text: "one" });
      const { pid } = seen();
      writeFileSync(join(home, "config.toml"), "model_reasoning_summary = \"auto\"\n");
      await runTurn({ threadId: "t-toml", text: "two", resumeCursor: "codex-thread-1" });
      expect(seen().pid).not.toBe(pid);
      expect(closes("t-toml")).toEqual([{ close: "spawn contract changed", contractChanged: ["config"] }]);
    });

    it("resumes in a new process when the kept one died while idle", async () => {
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-died", text: "one" });
      const { pid } = seen();
      process.kill(pid, "SIGKILL");
      await expect.poll(() => closes("t-died").map((entry) => entry.close)).toEqual(["exited while idle"]);
      const second = await runTurn({ threadId: "t-died", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true, usage: { input: 7, output: 3, cachedInput: 4 } });
      expect(seen().pid).not.toBe(pid);
      expect(methods("thread/resume")).toHaveLength(1);
      expect(fx.recorder.events.some((event) => event.type === "runtime.error" || event.type === "turn.retrying")).toBe(false);
    });

    it("does not resubmit a turn when the kept process dies after turn/start arrives", async () => {
      vi.stubEnv("FAKE_CODEX_DIE_ON_TURN", "2");
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-race", text: "one" });
      const { pid } = seen();
      const second = await runTurn({ threadId: "t-race", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: false, stopReason: "exit_before_result" });
      expect(seen().pid).toBe(pid);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([
        [{ type: "text", text: "one" }],
        [{ type: "text", text: "two" }],
      ]);
      expect(second.events.some((event) => event.type === "turn.retrying")).toBe(false);
      expect(second.events.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    });

    it.each([
      ["killed on thread/inject_items", { method: "thread/inject_items", signal: "SIGKILL" as const }, false],
      ["RPC error on thread/inject_items", { method: "thread/inject_items", error: { code: -32603, message: "inject failed" } }, false],
      ["RPC error on config/read", { method: "config/read", error: { code: -32000, message: "config unavailable" } }, true],
    ])("recovers quietly in a new process on a pre-submit warm failure (%s)", async (_label, fault, waitBackgroundConfigRead) => {
      const faultFile = join(fx.scratch, "pre-submit-fault.json");
      const log = join(fx.scratch, "pre-submit-log.ndjson");
      vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
      if (waitBackgroundConfigRead) vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-presubmit-recover", text: "one", system: "Bot rules." });
      const { pid } = seen();
      if (waitBackgroundConfigRead) {
        await expect.poll(() => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.pid === pid && entry.event === "config/read")).toHaveLength(2);
      }
      writeFileSync(faultFile, JSON.stringify(fault));
      const second = await runTurn({ threadId: "t-presubmit-recover", text: "two", system: "Updated rules.", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
      expect(methods("thread/resume")).toHaveLength(1);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([[{ type: "text", text: "two" }]]);
      expect(second.events.filter((event) => event.type === "turn.started")).toHaveLength(1);
      expect(second.events.some((event) => event.type === "runtime.error" || event.type === "turn.retrying")).toBe(false);
    });

    it.each([
      ["turn/start timeout", { method: "turn/start", hang: true }, true],
      ["turn/start transient 503", { method: "turn/start", error: { code: -32603, message: "provider returned 503: upstream capacity exceeded" } }, false],
      ["turn/start connection reset", { method: "turn/start", error: { code: -32603, message: "network error: connection reset by peer" } }, false],
    ])("never retries a sent or indeterminate turn on a kept process (%s)", async (_label, fault, shortTimeout) => {
      const faultFile = join(fx.scratch, "sent-fault.json");
      vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      if (shortTimeout) {
        const rpcTimeout = codexProcess.codexRpcTimeoutMs;
        vi.spyOn(codexProcess, "codexRpcTimeoutMs").mockImplementation((method) => method === "turn/start" ? 150 : rpcTimeout(method));
      }
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-warm-sent", text: "one" });
      const { pid } = seen();
      writeFileSync(faultFile, JSON.stringify(fault));
      const second = await runTurn({ threadId: "t-warm-sent", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: false, stopReason: "rpc_error" });
      expect(seen().pid).toBe(pid);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([
        [{ type: "text", text: "one" }],
        [{ type: "text", text: "two" }],
      ]);
      expect(second.events.some((event) => event.type === "turn.retrying")).toBe(false);
      expect(second.events.filter((event) => event.type === "runtime.error")).toHaveLength(1);
    });

    it.each([
      ["pre-submit auth", "thread/inject_items", { code: -32603, message: "unexpected status 401 Unauthorized: missing bearer" }, "auth_required", true, false],
      ["pre-submit provider_safety", "thread/inject_items", { code: -32603, message: "HTTP 503: This task was blocked by our safety systems." }, "provider_safety", false, false],
      ["config/read auth", "config/read", { code: -32603, message: "unexpected status 401 Unauthorized: missing bearer secret-config-token" }, "auth_required", true, true],
      ["config/read provider_safety", "config/read", { code: -32603, message: "HTTP 503: This task was blocked by our safety systems. secret-config-detail" }, "provider_safety", false, true],
      ["post-submit auth", "turn/start", { code: -32603, message: "unexpected status 401 Unauthorized: missing bearer" }, "auth_required", true, false],
      ["post-submit provider_safety", "turn/start", { code: -32603, message: "HTTP 503: This task was blocked by our safety systems." }, "provider_safety", false, false],
    ])("preserves terminal %s on a kept process without warm restart or retry", async (_label, method, error, stopReason, expectSetup, waitBackgroundConfigRead) => {
      const faultFile = join(fx.scratch, "terminal-fault.json");
      const log = join(fx.scratch, "terminal-log.ndjson");
      vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
      if (waitBackgroundConfigRead) vi.stubEnv("FAKE_CODEX_STARTUP_LOG", log);
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-warm-terminal", text: "one", system: "Bot rules." });
      const { pid } = seen();
      if (waitBackgroundConfigRead) {
        await expect.poll(() => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.pid === pid && entry.event === "config/read")).toHaveLength(2);
      }
      writeFileSync(faultFile, JSON.stringify({ method, error }));
      const second = await runTurn({ threadId: "t-warm-terminal", text: "two", system: "Updated rules.", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: false, stopReason });
      expect(seen().pid).toBe(pid);
      expect(second.events.some((event) => event.type === "turn.retrying")).toBe(false);
      const errors = second.events.filter((event) => event.type === "runtime.error");
      expect(errors).toHaveLength(1);
      if (method === "config/read") {
        expect(errors[0]).toMatchObject({ message: "Could not read Codex configuration; cannot safely update bot instructions. Retry after checking Codex." });
        expect(JSON.stringify(errors[0])).not.toContain("secret-config");
      }
      if (expectSetup) expect(errors[0]).toMatchObject({ setup: true });
      else expect(errors[0]).not.toHaveProperty("setup");
      expect(methods("turn/start")).toHaveLength(method === "turn/start" ? 2 : 1);
    });

    it("fences Custom permission-profile fallback after turn/start on a kept process while preserving cold fallback", async () => {
      const faultFile = join(fx.scratch, "profile-fault.json");
      vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
      writeFileSync(faultFile, JSON.stringify({ method: "turn/start", error: { code: -32602, message: "experimental API required for permissions" } }));
      await fx.create({ mode: "config-profile" });
      const cold = await runTurn({ threadId: "t-cold-profile-fallback", text: "one", approvalMode: "custom" });
      expect(cold.done).toMatchObject({ ok: true });
      expect(methods("turn/start")).toHaveLength(2);
      await fx.instance.dispose();

      fx.recorder.stop();
      await fx.create({ mode: "config-profile" });
      const first = await runTurn({ threadId: "t-warm-profile-fence", text: "one", approvalMode: "custom" });
      expect(first.done).toMatchObject({ ok: true });
      const { pid } = seen();
      writeFileSync(faultFile, JSON.stringify({ method: "turn/start", error: { code: -32602, message: "experimental API required for permissions" } }));
      const second = await runTurn({ threadId: "t-warm-profile-fence", text: "two", approvalMode: "custom", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: false, stopReason: "rpc_error" });
      expect(seen().pid).toBe(pid);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([
        [{ type: "text", text: "one" }],
        [{ type: "text", text: "two" }],
      ]);
      expect(second.events.some((event) => event.type === "turn.retrying")).toBe(false);
    });

    it("does not relaunch on login race after a warm turn has been acknowledged", async () => {
      const codexHome = join(fx.scratch, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "initial-fixture" } }));
      const faultFile = join(fx.scratch, "login-race-fault.json");
      vi.stubEnv("FAKE_CODEX_FAULT_FILE", faultFile);
      vi.stubEnv("FAKE_CODEX_RETRY_SCALE", "0.001");
      await fx.create({ mode: "resume", environment: { HOME: fx.scratch, USERPROFILE: fx.scratch, CODEX_HOME: codexHome } });
      await runTurn({ threadId: "t-warm-login-race", text: "one" });
      const { pid } = seen();
      writeFileSync(faultFile, JSON.stringify({
        method: "turn/start",
        turnError: {
          message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
        },
      }));
      const second = await runTurn({ threadId: "t-warm-login-race", text: "two", resumeCursor: "codex-thread-1" });
      expect(second.done).toMatchObject({ ok: false });
      expect(seen().pid).toBe(pid);
      expect(methods("turn/start").map((call) => call.params.input)).toEqual([
        [{ type: "text", text: "one" }],
        [{ type: "text", text: "two" }],
      ]);
      expect(second.events.some((event) => event.type === "turn.retrying")).toBe(false);
      expect(second.events.filter((event) => event.type === "runtime.error")).toEqual([
        expect.objectContaining({ setup: true }),
      ]);
    });

    it("ends the process when a turn on it is stopped, and the next turn resumes in a new one", async () => {
      const gate = join(fx.scratch, "turn-gate");
      writeFileSync(gate, "");
      vi.stubEnv("FAKE_CODEX_COMMAND_GATE", gate);
      await fx.create({ mode: "resume" });
      await runTurn({ threadId: "t-stop", text: "one" });
      const { pid } = seen();
      await removeTempDir(gate);
      const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-stop", text: "two", resumeCursor: "codex-thread-1" });
      await expect.poll(() => methods("turn/start")).toHaveLength(2);
      expect(fx.instance.adapter.enginePid?.("t-stop")).toBe(pid);
      await fx.instance.adapter.interruptTurn("t-stop");
      await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: false, stopReason: "interrupted" });
      expect(methods("turn/interrupt")).toHaveLength(1);
      expect(processIsAlive(pid)).toBe(false);
      writeFileSync(gate, "");
      const third = await runTurn({ threadId: "t-stop", text: "three", resumeCursor: "codex-thread-1" });
      expect(third.done).toMatchObject({ ok: true });
      expect(seen().pid).not.toBe(pid);
    });

    it("answers a permission request on a later turn of the same process", async () => {
      await fx.create({ mode: "approval" });
      for (const [index, text] of ["one", "two"].entries()) {
        const { turnId } = await fx.instance.adapter.sendTurn({ threadId: "t-ask", text, ...(index ? { resumeCursor: "codex-thread-1" } : {}) });
        const opened = await fx.recorder.until((event) => event.type === "request.opened" && event.turnId === turnId);
        await fx.instance.adapter.respondToRequest("t-ask", opened.requestId!, { behavior: "allow" });
        await expect(fx.recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId)).resolves.toMatchObject({ ok: true });
      }
      expect(methods("initialize")).toHaveLength(1);
      expect(methods("turn/start")).toHaveLength(2);
    });

    it("does not keep a process whose turn failed", async () => {
      vi.stubEnv("FAKE_CODEX_TRANSIENTS", "9");
      vi.stubEnv("FAKE_CODEX_PARTIAL_FAILS", "1");
      vi.stubEnv("FAKE_CODEX_STATE", join(fx.scratch, "failed-launches"));
      await fx.create();
      const failed = await runTurn({ threadId: "t-failed", text: "one" });
      expect(failed.done).toMatchObject({ ok: false });
      expect(processIsAlive(seen().pid)).toBe(false);
    });

    it("leaves no process once every engine is stopped", async () => {
      await fx.create();
      await runTurn({ threadId: "t-shutdown-a", text: "one" });
      const a = seen().pid;
      await runTurn({ threadId: "t-shutdown-b", text: "one" });
      const b = seen().pid;
      expect([a, b].map(processIsAlive)).toEqual([true, true]);
      await fx.instance.adapter.stopAll();
      expect([a, b].map(processIsAlive)).toEqual([false, false]);
    });

    it.skipIf(process.platform === "win32").each(["stopped", "killed while idle"])("leaves none of a kept process's children running once it is %s", async (how) => {
      const childPid = join(fx.scratch, "tool-server.pid");
      const cli = join(fx.scratch, "codex-with-tool-server.mjs");
      writeFileSync(cli, [
        "#!/usr/bin/env node",
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        'if (process.argv[2] === "app-server" && process.env.FAKE_CODEX_TOOL_SERVER_PID) {',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        "  writeFileSync(process.env.FAKE_CODEX_TOOL_SERVER_PID, String(child.pid));",
        "}",
        `await import(${JSON.stringify(new URL(`file://${FAKE_CLI}`).href)});`,
      ].join("\n"), { mode: 0o755 });
      await fx.create({ cli });
      vi.stubEnv("FAKE_CODEX_TOOL_SERVER_PID", childPid);
      await runTurn({ threadId: "t-tree", text: "one" });
      const root = seen().pid, child = Number(readFileSync(childPid, "utf8"));
      expect([root, child].map(processIsAlive)).toEqual([true, true]);
      if (how === "stopped") await fx.instance.adapter.stopAll();
      else process.kill(root, "SIGKILL");
      await expect.poll(() => [root, child].map(processIsAlive), { timeout: 10_000 }).toEqual([false, false]);
    });

    it("ends every process with its turn when keeping is switched off", async () => {
      vi.stubEnv("OMB_CODEX_SESSION_KEEP", "0");
      await fx.create();
      await runTurn({ threadId: "t-off", text: "one" });
      expect(processIsAlive(seen().pid)).toBe(false);
    });
  });

  it("steers the running turn through turn/steer without killing the child", async () => {
    const dump = join(fx.scratch, "codex-steer.json");
    process.env.FAKE_CODEX_DUMP = dump;
    await fx.create({ mode: "approval" }); // parks the turn open mid-flight
    expect(fx.instance.adapter.capabilities.queueing).toBe(true);

    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer", text: "one" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    await expect(fx.instance.adapter.steer?.("t-codex-steer", "and also this")).resolves.toBe("steered");

    const snapshot = JSON.parse(readFileSync(dump, "utf8"));
    expect(snapshot.calls.find((c: any) => c.method === "turn/steer")?.params).toEqual({
      threadId: "codex-thread-1",
      input: [{ type: "text", text: "and also this" }],
      expectedTurnId: "turn-1",
    });
    expect(processIsAlive(snapshot.pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.respondToRequest("t-codex-steer", opened.requestId!, { behavior: "deny" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    await fx.instance.dispose();
    expect(processIsAlive(snapshot.pid)).toBe(false);
  }, 20_000);

  it("reports an explicitly refused steer as refused so the caller queues, and keeps the child alive", async () => {
    const dump = join(fx.scratch, "codex-steer-refused.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_ERROR = JSON.stringify({ code: -32000, message: "active turn is not steerable" });
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer-refused", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await expect(fx.instance.adapter.steer?.("t-codex-steer-refused", "queued words")).resolves.toBe("refused");
    expect(processIsAlive(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.interruptTurn("t-codex-steer-refused");
    await fx.recorder.until((e) => e.type === "turn.completed");
  }, 20_000);

  it("a refused steer queues, and the follow-up turn needs no mid-turn kill", async () => {
    // killCliTree legitimately reaps the catalog probe and a finished turn server, never the running turn's child.
    const dump = join(fx.scratch, "codex-queue-nokill.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_ERROR = JSON.stringify({ code: -32000, message: "active turn is not steerable" });
    const kills = vi.spyOn(procs, "killCliTree");
    const killed = (pid: number) => kills.mock.calls.some((c: any[]) => c[0]?.pid === pid);
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-queue-nokill", text: "one" });
    const opened = await fx.recorder.until((e) => e.type === "request.opened");
    const turnPid = JSON.parse(readFileSync(dump, "utf8")).pid;
    await expect(fx.instance.adapter.steer?.("t-codex-queue-nokill", "queued words")).resolves.toBe("refused");
    expect(killed(turnPid)).toBe(false);
    expect(processIsAlive(turnPid)).toBe(true);
    await fx.instance.adapter.respondToRequest("t-codex-queue-nokill", opened.requestId!, { behavior: "deny" });
    await expect(fx.recorder.until((e) => e.type === "turn.completed")).resolves.toMatchObject({ ok: true });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-queue-nokill", text: "queued words" });
    await fx.recorder.until((e) => e.type === "turn.started");
    // Take the pid inside the wait: a second read raced the fake's next rewrite of the dump on Windows.
    let drainPid = turnPid;
    await expect.poll(() => (drainPid = JSON.parse(readFileSync(dump, "utf8")).pid), { timeout: 5_000 }).not.toBe(turnPid);
    expect(killed(drainPid)).toBe(false);
    expect(processIsAlive(drainPid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    await fx.instance.adapter.interruptTurn("t-codex-queue-nokill");
    await fx.recorder.until((e) => e.type === "turn.completed");
    kills.mockRestore();
  }, 20_000);

  it("steer is refused with no running turn", async () => {
    await fx.create();
    await expect(fx.instance.adapter.steer?.("t-codex-idle", "hi")).resolves.toBe("refused");
  });

  it("a steer that times out after delivery is indeterminate, never a re-queueable refusal", async () => {
    const dump = join(fx.scratch, "codex-steer-hang.json");
    process.env.FAKE_CODEX_DUMP = dump;
    process.env.FAKE_CODEX_STEER_HANG = "1";
    process.env.FAKE_CODEX_STEER_TIMEOUT_MS = "150";
    await fx.create({ mode: "approval" });
    await fx.instance.adapter.sendTurn({ threadId: "t-codex-steer-hang", text: "one" });
    await fx.recorder.until((e) => e.type === "request.opened");

    await expect(fx.instance.adapter.steer?.("t-codex-steer-hang", "maybe folded words")).resolves.toBe("indeterminate");
    expect(processIsAlive(JSON.parse(readFileSync(dump, "utf8")).pid)).toBe(true);
    expect(fx.recorder.events.some((e) => e.type === "runtime.error")).toBe(false);

    await fx.instance.adapter.interruptTurn("t-codex-steer-hang");
    await fx.recorder.until((e) => e.type === "turn.completed");
  }, 20_000);
});