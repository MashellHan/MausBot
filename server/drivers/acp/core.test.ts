import { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { LiveSwitchRefused } from "./driver-hooks.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import { armedIdleCount, warmEngineKeys } from "../session-idle.ts";
import { sawThread } from "../../thread-presence.ts";
import { skipSubscriptionAuthForLocalInject } from "../local-inject.ts";
import * as procs from "../../procs.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";

interface RpcMessage {
  id?: number;
  method?: string;
  params?: Record<string, any>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

class MockAcpChild extends ChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sent: RpcMessage[] = [];
  private closed = false;

  readonly closedStdin?: boolean;

  constructor(
    pid: number,
    onRequest?: (msg: RpcMessage, child: MockAcpChild) => void,
    options: { ignoreEof?: boolean } = {},
  ) {
    super();
    Object.defineProperty(this, "pid", { value: pid, configurable: true });
    let buffer = "";
    const origWrite = this.stdin.write.bind(this.stdin);
    this.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      buffer += text;
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as RpcMessage;
        this.sent.push(msg);
        onRequest?.(msg, this);
      }
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof this.stdin.write;
    this.stdin.on("error", () => {});
    if (!options.ignoreEof) {
      this.stdin.on("finish", () => {
        queueMicrotask(() => this.terminate(0, null));
      });
    }
  }

  pushStdout(payload: unknown): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  reply(id: number | undefined, result: unknown): void {
    if (id !== undefined) this.pushStdout({ jsonrpc: "2.0", id, result });
  }

  replyError(id: number | undefined, error: { code: number; message: string; data?: unknown }): void {
    if (id !== undefined) this.pushStdout({ jsonrpc: "2.0", id, error });
  }

  terminate(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    Object.defineProperty(this, "exitCode", { value: code, configurable: true });
    Object.defineProperty(this, "signalCode", { value: signal, configurable: true });
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

const baseSupport = (overrides: Partial<AcpSupport> = {}): AcpSupport => ({
  driverKind: "customAcp",
  displayName: "Core Test Engine",
  models: { default: "model-a", options: [{ id: "model-a", label: "Model A" }] },
  defaultCli: "core-test-cli",
  nativeSource: "core-test.acp",
  loginNote: "Sign in to Core Test Engine first.",
  spawnArgs: () => ["acp"],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  ...overrides,
});

const tempDirs: string[] = [];
const instances: ProviderInstance[] = [];
let nextPid = 91_000;

const makeTempDir = (prefix = "omb-acp-core-test-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) await removeTempDir(dir);
});

function installMockSpawn(
  handler: (msg: RpcMessage, child: MockAcpChild, spawnIndex: number) => void,
  onKill?: (child: MockAcpChild) => void,
) {
  let seq = 0;
  const children: MockAcpChild[] = [];
  const spawnSpy = vi.spyOn(procs, "spawnCli").mockImplementation((_cli, _args, _opts, owner) => {
    const idx = seq++;
    const child = new MockAcpChild(nextPid++, (msg, current) => handler(msg, current, idx), {
      ignoreEof: owner === "bot",
    });
    children.push(child);
    return child as unknown as ReturnType<typeof procs.spawnCli>;
  });
  const killSpy = vi.spyOn(procs, "killCliTree").mockImplementation(async (child) => {
    const mock = child as unknown as MockAcpChild;
    onKill?.(mock);
    if (mock instanceof MockAcpChild) mock.terminate(0, null);
    return true;
  });
  return { children, spawnSpy, killSpy };
}

async function createTestInstance(
  supportOverrides: Partial<AcpSupport> = {},
  configOverrides: Record<string, unknown> = {},
  environment: Record<string, string> = {},
) {
  ensureDirs();
  const driver = createAcpDriver(baseSupport(supportOverrides));
  const decoded = driver.decodeConfig({ cli: "core-test-cli", fullAuto: false, ...configOverrides });
  const instance = await driver.create({
    instanceId: "core-test-inst",
    displayName: "Core Test Instance",
    enabled: true,
    environment,
    config: decoded,
  });
  instances.push(instance);
  return { driver, instance, recorder: recordEvents(instance.adapter) };
}

describe("ACP core driver metadata and constructor validation", () => {
  it("recognizes local inject models only when encoded with host::model", () => {
    expect(skipSubscriptionAuthForLocalInject("omlx::qwen3")).toBe(true);
    expect(skipSubscriptionAuthForLocalInject("gpt-5")).toBe(false);
    expect(skipSubscriptionAuthForLocalInject(undefined)).toBe(false);
  });

  it("rejects sessionScopedApproval without configureSession", () => {
    expect(() =>
      createAcpDriver(baseSupport({ displayName: "Strict Engine", sessionScopedApproval: true })),
    ).toThrow("Strict Engine: sessionScopedApproval needs configureSession to apply each turn's mode");
  });

  it("exposes optional capabilities and omits background/refresh surfaces when unsupported", async () => {
    const driver = createAcpDriver(
      baseSupport({
        backgroundText: false,
        configurableContextWindow: true,
        images: true,
        effortLevels: ["low", "high"],
        modelVariants: true,
        cliVersion: /^core-test /,
      }),
    );
    expect(driver.metadata.cliVersion).toEqual(/^core-test /);
    expect(driver.defaultConfig()).toEqual({ cli: "core-test-cli", fullAuto: false, workspace: undefined });

    const instance = await driver.create({
      instanceId: "cap-inst",
      displayName: "Cap Instance",
      enabled: true,
      environment: {},
      config: driver.defaultConfig(),
    });
    instances.push(instance);

    expect(instance.generateMemoryText).toBeUndefined();
    expect(instance.refreshModels).toBeUndefined();
    expect(instance.adapter.capabilities).toMatchObject({
      configurableContextWindow: true,
      images: true,
      nativeImageInput: true,
      effortLevels: ["low", "high"],
      modelVariants: true,
    });
  });
});

describe("ACP core snapshot and background memory generation", () => {
  it("reports unavailable reasons across ENOENT, EACCES, timeout, empty version, and foreign binary probes", async () => {
    const { instance } = await createTestInstance({
      cliVersion: /^core-test-cli \d+/,
      credentialEnv: ["CUSTOM_TEST_KEY"],
    }, {}, { CUSTOM_TEST_KEY: "secret-key" });

    const probeCases: Array<{
      err: (Error & { code?: string; killed?: boolean }) | null;
      stdout: string;
      expected: Partial<{ state: string; reason: RegExp; notEngineCli: boolean; authenticated: boolean; version: string }>;
    }> = [
      { err: Object.assign(new Error("missing"), { code: "ENOENT" }), stdout: "", expected: { state: "unavailable", reason: /isn't installed/ } },
      { err: Object.assign(new Error("denied"), { code: "EACCES" }), stdout: "", expected: { state: "unavailable", reason: /isn't executable/ } },
      { err: Object.assign(new Error("timeout"), { killed: true }), stdout: "", expected: { state: "unavailable", reason: /timed out after 8 seconds/ } },
      { err: Object.assign(new Error("exit 2"), { code: "2" }), stdout: "", expected: { state: "unavailable", reason: /version check failed/ } },
      { err: null, stdout: "   \n", expected: { state: "unavailable", reason: /returned no version/ } },
      { err: null, stdout: "other-tool 9.0.0\n", expected: { state: "unavailable", notEngineCli: true, reason: /is not Core Test Engine/ } },
      { err: null, stdout: "core-test-cli 1.2.3\n", expected: { state: "available", authenticated: true, version: "core-test-cli 1.2.3" } },
    ];

    for (const c of probeCases) {
      vi.spyOn(procs, "execCli").mockImplementationOnce((_cli, _args, _opts, cb) => {
        cb(c.err, c.stdout, "");
      });
      const snap = await instance.snapshot();
      expect(snap.state).toBe(c.expected.state);
      if (c.expected.reason) expect(snap.reason).toMatch(c.expected.reason);
      if (c.expected.notEngineCli !== undefined) expect(snap.notEngineCli).toBe(c.expected.notEngineCli);
      if (c.expected.authenticated !== undefined) expect(snap.authenticated).toBe(c.expected.authenticated);
      if (c.expected.version !== undefined) expect(snap.version).toBe(c.expected.version);
    }
  });

  it("enforces auth gating before spawning generateMemoryText and runs one-shot calls with cleanup", async () => {
    const authFail = await createTestInstance({
      requireAuthenticationBeforeSpawn: true,
      isAuthenticated: () => false,
    });
    await expect(authFail.instance.generateMemoryText!("summarize")).rejects.toThrow("Sign in to Core Test Engine first.");

    let oneShotCwd = "";
    installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") {
        oneShotCwd = String(msg.params?.cwd ?? "");
        child.reply(msg.id, { sessionId: "bg-1" });
      } else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "bg-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "memory note" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const scratchRoot = makeTempDir("omb-acp-oneshot-root-");
    const { instance } = await createTestInstance({
      oneShotFolder: async () => scratchRoot,
    });
    const text = await instance.generateMemoryText!("summarize");
    expect(text).toBe("memory note");
    expect(oneShotCwd.startsWith(scratchRoot)).toBe(true);
    // Clean up removes temporary working directory created inside oneShotFolder.
    expect(() => readFileSync(oneShotCwd)).toThrow();
  });
});

describe("ACP core sendTurn preflight, toolScope, contextWindow, and localComputer gating", () => {
  it("validates toolScope, narrowsNativeTools support, and requested context window bounds", async () => {
    const cwd = makeTempDir();
    const { instance } = await createTestInstance({ configurableContextWindow: false });

    await expect(
      instance.adapter.sendTurn({ threadId: "t-scope-bad", cwd, text: "hi", toolScope: ["bad"] as unknown as SendTurnInput["toolScope"] }),
    ).rejects.toThrow("Tool selection must contain only valid allow and deny lists.");

    await expect(
      instance.adapter.sendTurn({ threadId: "t-scope-unsupported", cwd, text: "hi", toolScope: { allow: ["native:read_file"] } }),
    ).rejects.toThrow(/native tool selection is not supported by this engine/);

    await expect(
      instance.adapter.sendTurn({ threadId: "t-ctx-invalid", cwd, text: "hi", contextWindowTokens: 12 }),
    ).rejects.toThrow("The requested context window is invalid.");

    await expect(
      instance.adapter.sendTurn({ threadId: "t-ctx-unsupported", cwd, text: "hi", contextWindowTokens: 64_000 }),
    ).rejects.toThrow("Core Test Engine does not support setting a context window.");
  });

  it("forwards toolScopeSessionParams into session/new and separates session pool contracts via toolScopeCacheKey", async () => {
    const cwd = makeTempDir();
    let scopeKey = "policy-v1";
    const sessionNewParams: Array<Record<string, any>> = [];
    const { children } = installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") {
        sessionNewParams.push(msg.params ?? {});
        child.reply(msg.id, { sessionId: `s-${sessionNewParams.length}` });
      } else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createTestInstance({
      toolScopeSessionParams: (turn) => ({ _meta: { restrictedTools: turn.toolScope?.allow ?? [] } }),
      toolScopeCacheKey: () => scopeKey,
    });

    const t1 = await instance.adapter.sendTurn({ threadId: "t-scope", cwd, text: "first", toolScope: { allow: ["native:read_file"] } });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);

    const t2 = await instance.adapter.sendTurn({ threadId: "t-scope", cwd, text: "second", toolScope: { allow: ["native:read_file"] } });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    expect(children).toHaveLength(1);

    scopeKey = "policy-v2";
    const t3 = await instance.adapter.sendTurn({ threadId: "t-scope", cwd, text: "third", toolScope: { allow: ["native:read_file"] } });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t3.turnId);

    expect(children).toHaveLength(2);
    expect(sessionNewParams[0]!._meta).toEqual({ restrictedTools: ["native:read_file"] });
    expect(sessionNewParams[1]!._meta).toEqual({ restrictedTools: ["native:read_file"] });
  });

  it("blocks local-computer under legacy fullAuto config without explicit full mode, while allowing explicit ask/full approvalMode", async () => {
    const cwd = makeTempDir();
    installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-cua" });
      else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-cua", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createTestInstance({}, { fullAuto: true });
    const localComputer = { command: "node", args: [], env: {}, scope: "local-computer" as const };

    await expect(
      instance.adapter.sendTurn({
        threadId: "t-cua-block",
        cwd,
        text: "run",
        integrations: { localComputer },
      }),
    ).rejects.toThrow("local computer control requires interactive provider approvals");

    await instance.adapter.sendTurn({
      threadId: "t-cua-ask",
      cwd,
      text: "run safely",
      approvalMode: "ask",
      integrations: { localComputer },
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("handles auth_required and setup_required before spawn without starting a child process", async () => {
    const cwd = makeTempDir();
    const { spawnSpy } = installMockSpawn(() => {});

    const unauth = await createTestInstance({
      requireAuthenticationBeforeSpawn: true,
      isAuthenticated: () => false,
    });
    const { turnId: authTurnId } = await unauth.instance.adapter.sendTurn({ threadId: "t-unauth", cwd, text: "hi" });
    const authDone = await unauth.recorder.until((e) => e.type === "turn.completed");
    expect(authDone).toMatchObject({ turnId: authTurnId, ok: false, stopReason: "auth_required" });
    expect(unauth.recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "Sign in to Core Test Engine first.",
      setup: true,
    });

    const badResolve = await createTestInstance({
      resolveCommand: async () => {
        throw new Error("managed binary download missing");
      },
    });
    const { turnId: setupTurnId } = await badResolve.instance.adapter.sendTurn({ threadId: "t-setup", cwd, text: "hi" });
    const setupDone = await badResolve.recorder.until((e) => e.type === "turn.completed");
    expect(setupDone).toMatchObject({ turnId: setupTurnId, ok: false, stopReason: "setup_required" });
    expect(badResolve.recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "managed binary download missing",
      setup: true,
    });

    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("rejects concurrent sendTurn on the same thread and rejects turns while disposing", async () => {
    const cwd = makeTempDir();
    let releasePrompt: (() => void) | null = null;
    installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-busy" });
      else if (msg.method === "session/prompt") {
        releasePrompt = () => {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s-busy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } } },
          });
          child.reply(msg.id, { stopReason: "end_turn" });
        };
      }
    });

    const { instance, recorder } = await createTestInstance();
    await instance.adapter.sendTurn({ threadId: "t-dup", cwd, text: "turn 1" });
    await expect(instance.adapter.sendTurn({ threadId: "t-dup", cwd, text: "turn 2" })).rejects.toThrow(
      "a turn is already running on this thread",
    );

    releasePrompt!();
    await recorder.until((e) => e.type === "turn.completed");
    await instance.dispose();

    await expect(instance.adapter.sendTurn({ threadId: "t-after-dispose", cwd, text: "turn 3" })).rejects.toThrow(
      "Core Test Engine is shutting down",
    );
  });
});

describe("ACP core session lifecycle, resume recovery, and session/mcp resets", () => {
  it("rebuilds from recoveryText on missing session and fails loudly when recoveryText is absent or -32602 is non-missing", async () => {
    const cwd = makeTempDir();
    installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/resume") {
        if (msg.params?.sessionId === "bad-model-cursor") {
          child.replyError(msg.id, { code: -32602, message: "Invalid params: unsupported model setting" });
        } else {
          child.replyError(msg.id, { code: -32602, message: `Invalid params: Session "${msg.params?.sessionId}" not found (session/resume)` });
        }
      } else if (msg.method === "session/new") {
        child.reply(msg.id, { sessionId: "rebuilt-session" });
      } else if (msg.method === "session/prompt") {
        const promptText = String(msg.params?.prompt?.[0]?.text ?? "");
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "rebuilt-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `got:${promptText}` } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createTestInstance({ resumeMethod: "resume" });

    // Non-missing -32602 invalidParams error is rethrown, never silently rebuilt.
    await instance.adapter.sendTurn({ threadId: "t-bad-params", cwd, text: "hi", resumeCursor: "bad-model-cursor", recoveryText: "prior" });
    const badDone = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-bad-params");
    expect(badDone).toMatchObject({ ok: false, stopReason: "rpc_error" });

    // Missing session without recoveryText fails clearly instead of starting blank.
    await instance.adapter.sendTurn({ threadId: "t-no-recovery", cwd, text: "hi", resumeCursor: "gone-1" });
    const noRecoveryDone = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-no-recovery");
    expect(noRecoveryDone).toMatchObject({ ok: false, stopReason: "rpc_error" });
    expect(
      recorder.events.find((e) => e.threadId === "t-no-recovery" && e.type === "runtime.error"),
    ).toMatchObject({
      message: expect.stringMatching(/carries no recovery text to rebuild from/),
    });

    // Missing session with recoveryText starts session/new and marks session.started rebuilt: true.
    await instance.adapter.sendTurn({
      threadId: "t-rebuilt",
      cwd,
      text: "latest question",
      resumeCursor: "gone-2",
      recoveryText: "user: earlier question\nassistant: earlier answer",
    });
    const rebuiltDone = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-rebuilt");
    expect(rebuiltDone).toMatchObject({ ok: true });
    expect(recorder.events.find((e) => e.threadId === "t-rebuilt" && e.type === "session.started")).toMatchObject({
      sessionId: "rebuilt-session",
      rebuilt: true,
    });
  });

  it("handles session/new missing sessionId, configureSession confirmation errors, LiveSwitchRefused respawn, and restartOnMcpChange", async () => {
    const cwd = makeTempDir();
    let newCount = 0;
    let refuseSwitchOnce = true;

    const { children } = installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") {
        newCount += 1;
        if (newCount === 1) {
          child.reply(msg.id, {});
        } else {
          child.reply(msg.id, { sessionId: `sess-${newCount}` });
        }
      } else if (msg.method === "session/load") {
        child.reply(msg.id, { models: { currentModelId: "model-a", availableModels: [{ modelId: "model-a" }] } });
      } else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const missingId = await createTestInstance();
    await missingId.instance.adapter.sendTurn({ threadId: "t-no-sid", cwd, text: "hi" });
    await missingId.recorder.until((e) => e.type === "turn.completed");
    expect(missingId.recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({
      message: "session/new returned no sessionId",
    });

    const switching = await createTestInstance({
      sessionScopedApproval: true,
      restartOnMcpChange: true,
      configureSession: async ({ turn }) => {
        if (turn.model === "trigger-live-refuse" && refuseSwitchOnce) {
          refuseSwitchOnce = false;
          throw new LiveSwitchRefused("cannot switch in-place");
        }
        if (turn.model === "trigger-approval-fail") {
          throw new Error("could not confirm approval mode");
        }
      },
    });

    // Warm session first (spawn #2).
    const tWarm = await switching.instance.adapter.sendTurn({ threadId: "t-switch", cwd, text: "warm", model: "model-a" });
    await switching.recorder.until((e) => e.type === "turn.completed" && e.turnId === tWarm.turnId);
    expect(children).toHaveLength(2);

    // Changing MCP servers with restartOnMcpChange on a healthy pooled session spawns a fresh child (spawn #3).
    const tMcp = await switching.instance.adapter.sendTurn({
      threadId: "t-switch",
      cwd,
      text: "after mcp change",
      model: "model-a",
      integrations: { custom: { app1: { command: "echo", args: [], env: {} } } },
    });
    await switching.recorder.until((e) => e.type === "turn.completed" && e.turnId === tMcp.turnId);
    expect(children).toHaveLength(3);

    // LiveSwitchRefused on pooled session closes session cleanly and retries on fresh child (spawn #4).
    const tRetry = await switching.instance.adapter.sendTurn({
      threadId: "t-switch",
      cwd,
      text: "retry switch",
      model: "trigger-live-refuse",
      integrations: { custom: { app1: { command: "echo", args: [], env: {} } } },
    });
    await switching.recorder.until((e) => e.type === "turn.completed" && e.turnId === tRetry.turnId);
    expect(children).toHaveLength(4);

    // Unconfirmed approval mode fails turn and evicts session (closing with "approval-unconfirmed").
    // Clear live running child cleanly when configureSession fails (without ending stdin inside core until settle/closeSession).
    const tFail = await switching.instance.adapter.sendTurn({
      threadId: "t-switch",
      cwd,
      text: "fail approval",
      model: "trigger-approval-fail",
      integrations: { custom: { app1: { command: "echo", args: [], env: {} } } },
    });
    const failedTurn = await switching.recorder.until((e) => e.type === "turn.completed" && e.turnId === tFail.turnId);
    expect(failedTurn).toMatchObject({ ok: false });
    expect(["rpc_error", "exit_before_result"]).toContain((failedTurn as { stopReason?: string }).stopReason);
    expect(switching.recorder.events.find((e) => e.type === "session.started" && e.turnId === tFail.turnId)).toBeDefined();

    // Evicted session requires spawning a fresh child (spawn #5) rather than reusing the unconfirmed one.
    const tFresh = await switching.instance.adapter.sendTurn({
      threadId: "t-switch",
      cwd,
      text: "fresh",
      model: "model-a",
      integrations: { custom: { app1: { command: "echo", args: [], env: {} } } },
    });
    await switching.recorder.until((e) => e.type === "turn.completed" && e.turnId === tFresh.turnId);
    expect(children).toHaveLength(5);
  });
});

describe("ACP core permission brokering, question requests, fs client requests, and between-turns refuse", () => {
  it("brokers permissions, sessionAllows memory, local-computer restrictions, question choices, and missing options", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-perm" });
      else if (msg.method === "session/cancel") {
        // Complete cancelled prompt shortly after receiving session/cancel.
        const pendingPrompt = child.sent.findLast((m) => m.method === "session/prompt");
        if (pendingPrompt) child.reply(pendingPrompt.id, { stopReason: "cancelled" });
      }
    });

    const { instance, recorder } = await createTestInstance();
    await instance.adapter.sendTurn({ threadId: "t-perm", cwd, text: "run commands", approvalMode: "ask" });
    await vi.waitFor(() => expect(activeChild?.sent.some((m) => m.method === "session/prompt")).toBe(true));
    const child = activeChild!;
    await new Promise((r) => setTimeout(r, 10));

    // 1) Normal permission request with "allow_once" + always: true populates sessionAllows.
    child.pushStdout({
      jsonrpc: "2.0",
      id: 101,
      method: "session/request_permission",
      params: {
        sessionId: "s-perm",
        toolCall: { kind: "execute", title: "echo hi", rawInput: { command: "echo hi", dangerouslyDisableSandbox: true } },
        options: [
          { optionId: "allow-1", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-1", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
    const opened1 = await recorder.until((e) => e.type === "request.opened") as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(opened1).toMatchObject({
      requestType: "permission",
      tool: "shell",
      allowSession: true,
      requiresExplicitApproval: true,
    });
    expect(await instance.adapter.respondToRequest("t-perm", "unknown-id", { behavior: "allow" })).toBe("unavailable");
    const opened1Id = requireRequestId(opened1);
    expect(await instance.adapter.respondToRequest("t-perm", opened1Id, { behavior: "allow", always: true })).toBe("allowed-once");
    await recorder.until((e) => e.type === "request.resolved" && e.requestId === opened1Id);
    expect(readJsonRpcResponse(child, 101)?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-1" } });

    // 2) Identical safe command is auto-approved from sessionAllows without opening another request card.
    const openedBefore = recorder.events.filter((e) => e.type === "request.opened").length;
    child.pushStdout({
      jsonrpc: "2.0",
      id: 102,
      method: "session/request_permission",
      params: {
        sessionId: "s-perm",
        toolCall: { kind: "execute", title: "echo hi", rawInput: { command: "echo hi", dangerouslyDisableSandbox: true } },
        options: [{ optionId: "allow-2", kind: "allow_once", name: "Allow once" }],
      },
    });
    await vi.waitFor(() => {
      const reply = readJsonRpcResponse(child, 102);
      expect(reply?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-2" } });
    });
    expect(recorder.events.filter((e) => e.type === "request.opened").length).toBe(openedBefore);

    // 3) Interactive question request rejects mismatched choice, interrupts turn, and emits QUESTION_NO_MATCH_NOTE.
    child.pushStdout({
      jsonrpc: "2.0",
      id: 103,
      method: "session/request_permission",
      params: {
        sessionId: "s-perm",
        toolCall: { toolCallId: "interaction_q1", title: "Pick color" },
        options: [
          { optionId: "opt-red", kind: "allow_once", name: "Red" },
          { optionId: "opt-blue", kind: "allow_once", name: "Blue" },
        ],
      },
    });
    const qOpened = await recorder.until(
      (e) => e.type === "request.opened" && e.requestId !== opened1.requestId,
    ) as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(qOpened).toMatchObject({ requestType: "question", choices: ["Red", "Blue"] });
    expect(qOpened.allowSession).toBeUndefined();

    expect(
      await instance.adapter.respondToRequest("t-perm", requireRequestId(qOpened), { behavior: "answer", message: "Green" }),
    ).toBe("rejected");
    const errEvent = await recorder.until((e) => e.type === "runtime.error" && /choices|isn't one of the choices/.test(e.message));
    expect(errEvent).toBeDefined();
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("disables sessionAllows and sets local-computer approvalScope on host-control turns, and delegates fs + unrouted requests", async () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "sample.txt"), "hello world\n", "utf8");
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-fs" });
    });

    const { instance, recorder } = await createTestInstance({ clientFileSystem: true });
    const localComputer = { command: "node", args: [], env: {}, scope: "local-computer" as const };
    await instance.adapter.sendTurn({
      threadId: "t-fs",
      cwd,
      text: "check files",
      approvalMode: "ask",
      integrations: { localComputer },
    });
    await vi.waitFor(() => expect(activeChild?.sent.some((m) => m.method === "session/prompt")).toBe(true));
    const child = activeChild!;
    await new Promise((r) => setTimeout(r, 10));

    // fs/read_text_file delegates when clientFileSystem is enabled (ACP requires absolute paths), and unknown method returns -32601.
    child.pushStdout({ jsonrpc: "2.0", id: 201, method: "fs/read_text_file", params: { sessionId: "s-fs", path: join(cwd, "sample.txt") } });
    child.pushStdout({ jsonrpc: "2.0", id: 202, method: "vendor/unknown_method", params: { sessionId: "s-fs" } });
    await vi.waitFor(() => {
      expect(readJsonRpcResponse(child, 201)?.result).toEqual({ content: "hello world\n" });
      expect(readJsonRpcResponse(child, 202)?.error).toMatchObject({ code: -32601, message: "method not found" });
    });

    // local-computer permission omits allowSession, tags approvalScope: "local-computer", and does not remember sessionAllows.
    child.pushStdout({
      jsonrpc: "2.0",
      id: 203,
      method: "session/request_permission",
      params: {
        sessionId: "s-fs",
        toolCall: { kind: "execute", title: "click", rawInput: { command: "click" } },
        options: [{ optionId: "allow-cua", kind: "allow_once", name: "Allow" }],
      },
    });
    const req1 = await recorder.until((e) => e.type === "request.opened") as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(req1.approvalScope).toBe("local-computer");
    expect(req1.allowSession).toBeUndefined();
    expect(await instance.adapter.respondToRequest("t-fs", requireRequestId(req1), { behavior: "allow", always: true })).toBe("allowed-once");
    const res1 = await recorder.until((e) => e.type === "request.resolved") as Extract<RuntimeEvent, { type: "request.resolved" }>;
    expect(res1.approvalScope).toBe("local-computer");

    // Repeating same command opens another permission request because sessionAllows is disabled for local-computer.
    child.pushStdout({
      jsonrpc: "2.0",
      id: 204,
      method: "session/request_permission",
      params: {
        sessionId: "s-fs",
        toolCall: { kind: "execute", title: "click", rawInput: { command: "click" } },
        options: [{ optionId: "allow-cua-2", kind: "allow_once", name: "Allow" }],
      },
    });
    const req2 = await recorder.until((e) => e.type === "request.opened" && e.requestId !== req1.requestId) as Extract<RuntimeEvent, { type: "request.opened" }>;
    expect(req2.approvalScope).toBe("local-computer");

    // Finish prompt so between-turns refuse handler becomes active.
    const promptMsg = child.sent.find((m) => m.method === "session/prompt")!;
    child.reply(promptMsg.id, { stopReason: "end_turn" });
    await recorder.until((e) => e.type === "turn.completed");

    // Between turns, requests hit `refuse` and are immediately answered so the agent never deadlocks.
    child.pushStdout({ jsonrpc: "2.0", id: 205, method: "session/request_permission", params: { sessionId: "s-fs" } });
    child.pushStdout({ jsonrpc: "2.0", id: 206, method: "vendor/between_turns", params: { sessionId: "s-fs" } });
    await vi.waitFor(() => {
      expect(readJsonRpcResponse(child, 205)?.result).toEqual({ outcome: { outcome: "cancelled" } });
      expect(readJsonRpcResponse(child, 206)?.error).toMatchObject({ code: -32601, message: "method not found" });
    });
  });
});

describe("ACP core error propagation, stopAll, and dispose lifecycle", () => {
  it("emits turn.completed cancelled before clearing listeners on dispose and stops engine child trees", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    const { killSpy } = installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-dispose" });
    });

    const { instance, recorder } = await createTestInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-dispose", cwd, text: "long run" });
    await vi.waitFor(() => expect(activeChild?.sent.some((m) => m.method === "session/prompt")).toBe(true));
    expect(instance.adapter.hasSession("t-dispose")).toBe(true);
    expect(instance.adapter.enginePid?.("t-dispose")).toBe(activeChild!.pid);

    await instance.dispose();

    expect(instance.adapter.hasSession("t-dispose")).toBe(false);
    expect(killSpy).toHaveBeenCalled();
    expect(recorder.events.find((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({
      ok: false,
      stopReason: "cancelled",
    });
  });

  it("propagates spawn errors and early child exit diagnostics accurately", async () => {
    const cwd = makeTempDir();
    mkdirSync(cwd, { recursive: true });
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((_msg, child, idx) => {
      activeChild = child;
      if (idx === 0) {
        queueMicrotask(() => {
          child.stderr.write("fatal stderr line\n");
          child.terminate(1, null);
        });
      } else if (idx === 1) {
        queueMicrotask(() => {
          child.emit("error", Object.assign(new Error("spawn missing"), { code: "ENOENT" }));
        });
      }
    });

    const { instance, recorder } = await createTestInstance();
    await instance.adapter.sendTurn({ threadId: "t-exit", cwd, text: "crash early" });
    const exitDone = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-exit");
    expect(exitDone).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    const exitError = recorder.events.find(
      (e): e is Extract<RuntimeEvent, { type: "runtime.error" }> =>
        e.threadId === "t-exit" && e.type === "runtime.error",
    );
    expect(exitError?.message).toContain("fatal stderr line");

    await instance.adapter.sendTurn({ threadId: "t-err", cwd, text: "enoent" });
    const errDone = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-err");
    expect(errDone).toMatchObject({ ok: false, stopReason: "spawn_error" });
    expect(recorder.events.find((e) => e.threadId === "t-err" && e.type === "runtime.error")).toMatchObject({
      setup: true,
      message: expect.stringMatching(/isn't installed/),
    });
    expect(activeChild).toBeDefined();
  });

  it("supports stopAll and steer refusal when steering with images or without active session", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-stopall" });
    });

    const { instance, recorder } = await createTestInstance({
      steer: { kind: "request", method: "_session/steering", supported: () => true },
    });
    await instance.adapter.sendTurn({ threadId: "t-stopall", cwd, text: "stay open" });
    await vi.waitFor(() => expect(activeChild?.sent.some((m) => m.method === "session/prompt")).toBe(true));

    expect(
      await instance.adapter.steer?.("t-stopall", "with image", [{ path: "/tmp/a.png", mime: "image/png", bytes: 10 }]),
    ).toBe("refused");

    await instance.adapter.stopAll();
    const completed = await recorder.until((e) => e.type === "turn.completed" && e.threadId === "t-stopall");
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(await instance.adapter.steer?.("t-stopall", "after stop")).toBe("refused");
  });

  it("wakes post-end_turn async tool drain immediately on interruptTurn without waiting for the cancel timer", async () => {
    const cwd = makeTempDir();
    const children: MockAcpChild[] = [];
    installMockSpawn((msg, child) => {
      children.push(child);
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-drain-stop" });
      else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "s-drain-stop",
            update: { sessionUpdate: "tool_call", toolCallId: "tc-slow", name: "run_command", status: "in_progress", title: "slow command" },
          },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
      // Deliberately ignore session/cancel so only waking onPostEndActivity settles promptly.
    });

    const { instance, recorder } = await createTestInstance({
      drainAsyncToolsOnEndTurn: { maxWaitMs: 30_000, modelWaitMs: 30_000, replyQuietMs: 30_000 },
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-drain-stop", cwd, text: "run slow command" });
    await recorder.until((e) => e.type === "item.started" && e.turnId === turnId && e.itemType === "tool");

    const stoppedAt = Date.now();
    await instance.adapter.interruptTurn("t-drain-stop");
    const completed = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 2_000);
    expect(Date.now() - stoppedAt).toBeLessThan(1_500);
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(children.at(-1)?.sent.some((m) => m.method === "session/cancel")).toBe(true);
  });

  it("suppresses standalone WAIT_FOR_* markers before end_turn and keeps draining until the async tool and final reply arrive", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-wait-marker" });
      else if (msg.method === "session/prompt") {
        const sid = "s-wait-marker";
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "tool_call", toolCallId: "tc-bg", name: "run_command", status: "in_progress", title: "slow patrol" },
          },
        });
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "WAIT_FOR_FIN_TRADER_0950_PATROL" } },
          },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
        // Tool finishes after textedProbeMs (50ms), followed by the real final answer.
        setTimeout(() => {
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "tool_call_update", toolCallId: "tc-bg", status: "completed", title: "slow patrol" },
            },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Real final patrol report." } },
            },
          });
          child.pushStdout({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 100, size: 1000 } },
          });
        }, 120);
      }
    });

    const { instance, recorder } = await createTestInstance({
      drainAsyncToolsOnEndTurn: { textedProbeMs: 50, replyQuietMs: 50, modelWaitMs: 500, maxWaitMs: 2_000 },
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-wait-marker", cwd, text: "run patrol" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId, 2_000);
    const texts = recorder.events
      .filter((e) => e.turnId === turnId && e.type === "item.completed" && e.itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    const deltas = recorder.events
      .filter((e) => e.turnId === turnId && e.type === "content.delta" && e.streamKind === "assistant_text")
      .map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(["Real final patrol report."]);
    expect(deltas.join("")).not.toContain("WAIT_FOR_FIN_TRADER_0950_PATROL");
    expect(activeChild).not.toBeNull();
  });

  it("strips cross-chunk <thought>/<thinking> tags from agent_message_chunk and routes them to reasoning_text", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-thought" });
      else if (msg.method === "session/prompt") {
        const sid = "s-thought";
        const sendChunk = (text: string) =>
          child.pushStdout({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        sendChunk("<tho");
        sendChunk("ught> Let's wait for ");
        sendChunk("background task </thou");
        sendChunk("ght> Visible reply start.");
        sendChunk("\n\n```xml\n<thought>code example</thought>\n```\nDone.");
        sendChunk("<thinking>trailing unclosed");
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createTestInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-thought", cwd, text: "hi" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);

    const reasoning = recorder.events
      .filter((e): e is Extract<RuntimeEvent, { type: "content.delta" }> => e.type === "content.delta" && e.streamKind === "reasoning_text")
      .map((e) => e.delta)
      .join("");
    const assistant = recorder.events
      .filter((e): e is Extract<RuntimeEvent, { type: "content.delta" }> => e.type === "content.delta" && e.streamKind === "assistant_text")
      .map((e) => e.delta)
      .join("");
    const completed = recorder.events.find(
      (e): e is Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }> =>
        e.type === "item.completed" && e.itemType === "assistant_text",
    );

    expect(reasoning).toBe(" Let's wait for background task trailing unclosed");
    expect(assistant).toBe("Visible reply start.\n\n```xml\n<thought>code example</thought>\n```\nDone.");
    expect(completed?.text).toBe("Visible reply start.\n\n```xml\n<thought>code example</thought>\n```\nDone.");
    expect(assistant).not.toContain("background task");
    expect(activeChild).toBeDefined();
  });

  it("classifies a turn with only <thought> after tool calls as ended_after_tools without publishing a visible reply", async () => {
    const cwd = makeTempDir();
    installMockSpawn((msg, child) => {
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-thought-tools" });
      else if (msg.method === "session/prompt") {
        const sid = "s-thought-tools";
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking now." } } },
        });
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", status: "completed" } },
        });
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<thought>silently deliberating only</thought>" } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const { instance, recorder } = await createTestInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-thought-tools", cwd, text: "check" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "ended_after_tools" });
    const replies = recorder.events.filter(
      (e): e is Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }> =>
        e.type === "item.completed" && e.itemType === "assistant_text",
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toBe("Checking now.");
  });

  it("clears renewed idle timer and warmEngines when an idle ACP child exits unexpectedly", async () => {
    const cwd = makeTempDir();
    let activeChild: MockAcpChild | null = null;
    installMockSpawn((msg, child) => {
      activeChild = child;
      if (msg.method === "initialize") child.reply(msg.id, { protocolVersion: 1 });
      else if (msg.method === "session/new") child.reply(msg.id, { sessionId: "s-idle-exit" });
      else if (msg.method === "session/prompt") {
        child.pushStdout({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s-idle-exit", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } },
        });
        child.reply(msg.id, { stopReason: "end_turn" });
      }
    });

    const threadId = "t-acp-idle-exit";
    const { instance, recorder } = await createTestInstance();
    const { turnId } = await instance.adapter.sendTurn({ threadId, cwd, text: "hello" });
    await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).resolves.toMatchObject({ ok: true });
    const key = `${instance.instanceId}\0${threadId}`;
    expect(warmEngineKeys()).toContain(key);
    expect(armedIdleCount()).toBeGreaterThan(0);

    sawThread(threadId);
    activeChild!.terminate(null, "SIGKILL");
    await expect.poll(() => warmEngineKeys().includes(key)).toBe(false);
    expect(armedIdleCount()).toBe(0);
  });
});

function readJsonRpcResponse(child: MockAcpChild, id: number): RpcMessage | undefined {
  return child.sent.find((msg) => msg.id === id && (msg.result !== undefined || msg.error !== undefined));
}

function requireRequestId(event: RuntimeEvent): string {
  if (!event.requestId) {
    throw new Error(`Expected requestId on ${event.type} event`);
  }
  return event.requestId;
}
