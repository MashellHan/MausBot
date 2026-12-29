// Only the desktop app's own server may use this computer. A second OpenMausBot server on the same computer (a copy run
// from source, a demo) finds the app's driver record on disk, in the folder the app keeps it in, and still never mounts
// this computer or drives it; the app's own server, which hears the record over its parent port, still can.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { runRoomHandoffAgent } from "./testing/room-handoff-agent.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOT_THE_APP = "Only the OpenMausBot app on this computer can let a bot use it.";

describe("this computer belongs to the desktop app's own server", () => {
  let home = "";
  let data = "";
  let ui = "";
  let stateFile = "";
  let dumpFile = "";
  let finishFile = "";
  let output = "";
  let child: ChildProcess | null = null;
  let base = "";
  type CaseTrace = {
    label: string;
    startedAt: number;
    phases: Array<{ name: string; atMs: number }>;
    serverPort: number | null;
    healthAttempts: number;
    healthStatus: number | null;
    healthError: string | null;
    child: ChildProcess | null;
    childError: Error | null;
    stdoutBytes: number;
    stderrBytes: number;
    lastOutputAtMs: number | null;
    base: string;
    dataDir: string;
    tempRoot: string;
    botId: string | null;
    threadId: string | null;
    instanceId: string | null;
    sendKind: "queued" | "direct" | "unknown" | null;
    probeFile: string;
    promptFile: string;
    textDumpFile: string;
  };
  let activeTrace: CaseTrace | null = null;
  const record = { mode: "embedded", status: "ready", socketPath: "", mcpCommand: "/fixture/cua-driver", mcpArgs: ["mcp"], mcpEnv: {} };

  const active = (trace: CaseTrace) => activeTrace === trace;
  const mark = (trace: CaseTrace, name: string) => {
    if (active(trace) && trace.phases.length < 24) trace.phases.push({ name, atMs: Math.round(performance.now() - trace.startedAt) });
  };
  const beginCase = (label: string): CaseTrace => {
    output = "";
    const trace: CaseTrace = {
      label, startedAt: performance.now(), phases: [], serverPort: null, healthAttempts: 0,
      healthStatus: null, healthError: null, child: null, childError: null,
      stdoutBytes: 0, stderrBytes: 0, lastOutputAtMs: null,
      base: "", dataDir: "", tempRoot: "", botId: null, threadId: null, instanceId: null, sendKind: null,
      probeFile: "", promptFile: "", textDumpFile: "",
    };
    activeTrace = trace;
    mark(trace, "case.begin");
    return trace;
  };
  const retire = (trace: CaseTrace) => { if (active(trace)) activeTrace = null; };
  const updateOwned = (trace: CaseTrace, proc: ChildProcess, update: () => void) => {
    if (active(trace) && trace.child === proc) update();
  };
  const observed = async <T>(trace: CaseTrace, name: string, run: () => Promise<T>): Promise<T> => {
    mark(trace, `${name}.begin`);
    const value = await run();
    mark(trace, `${name}.done`);
    return value;
  };
  const errorKind = (error: unknown) => {
    if (!(error instanceof Error)) return typeof error;
    const direct = (error as NodeJS.ErrnoException).code;
    const cause = (error as { cause?: { code?: unknown } }).cause?.code;
    return typeof direct === "string" ? direct : typeof cause === "string" ? cause : error.name;
  };
  const safeInstanceId = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value) ? value : null;
  const markerEntries = (file: string): number | null => {
    if (!file || !existsSync(file)) return 0;
    try {
      if (statSync(file).size > 1_048_576) return null;
      let count = 0;
      for (const byte of readFileSync(file)) if (byte === 10) count++;
      return count;
    } catch { return null; }
  };
  const taskFailureState = async ({ base, botId, threadId }: Pick<CaseTrace, "base" | "botId" | "threadId">) => {
    if (!base || !botId || !threadId) return { read: "not_ready" };
    const signal = AbortSignal.timeout(750);
    try {
      const [botsResponse, messagesResponse] = await Promise.all([
        fetch(`${base}/api/bots?messages=0`, { signal }),
        fetch(`${base}/api/threads/${encodeURIComponent(threadId)}/messages?limit=20`, { signal }),
      ]);
      if (!botsResponse.ok || !messagesResponse.ok) return { read: "http_error", botsStatus: botsResponse.status, messagesStatus: messagesResponse.status };
      const bots = (await botsResponse.json() as { bots?: any[] }).bots ?? [];
      const messages = (await messagesResponse.json() as { messages?: any[] }).messages ?? [];
      const bot = bots.find((item) => item.id === botId);
      const task = bot?.tasks?.find((item: any) => item.threadId === threadId);
      const terminal = messages.findLast((item) => typeof item.turnSucceeded === "boolean");
      const failures = messages.filter((item) => item.role === "bot" && item.kind === "activity" && item.tool?.ok === false);
      const lastFailure = failures.at(-1)?.tool?.name;
      const failureKind = typeof lastFailure !== "string" ? null
        : lastFailure.includes("permission broker could not bind a local socket") ? "broker_bind"
          : lastFailure.includes("stdin write failed") ? "stdin_write_failed" : "other_failed_turn";
      return { read: "ok", busy: typeof task?.busy === "boolean" ? task.busy : null,
        terminal: typeof terminal?.turnSucceeded === "boolean" ? terminal.turnSucceeded : null,
        failedActivityCount: failures.length, failureKind };
    } catch { return { read: "unavailable", reasonCode: signal.aborted ? "timeout" : "read_error" }; }
  };
  const captureFailure = (trace: CaseTrace) => {
    const brokerLine = output.slice(-8192).split("\n").find((line) => line.includes("permission broker unavailable on"));
    const prefix = trace.threadId?.replace(/[^\w-]/g, "").slice(0, 4) ?? "xxxx";
    return {
      target: { base: trace.base, botId: trace.botId, threadId: trace.threadId },
      record: {
        case: trace.label, elapsedMs: Math.round(performance.now() - trace.startedAt), phases: trace.phases.map((phase) => ({ ...phase })),
        serverPort: trace.serverPort, health: { attempts: trace.healthAttempts, status: trace.healthStatus, error: trace.healthError },
        child: { pid: trace.child?.pid ?? null, live: Boolean(trace.child && trace.child.exitCode === null && trace.child.signalCode === null && !trace.childError),
          exitCode: trace.child?.exitCode ?? null, signalCode: trace.child?.signalCode ?? null, error: trace.childError && errorKind(trace.childError),
          stdoutBytes: trace.stdoutBytes, stderrBytes: trace.stderrBytes, lastOutputAtMs: trace.lastOutputAtMs },
        files: { dump: Boolean(dumpFile && existsSync(dumpFile)), finish: Boolean(finishFile && existsSync(finishFile)), textDump: Boolean(trace.textDumpFile && existsSync(trace.textDumpFile)) },
        engine: { instanceId: trace.instanceId, sendKind: trace.sendKind,
          probeEntries: markerEntries(trace.probeFile), promptEntries: markerEntries(trace.promptFile),
          socketPathBytes: trace.dataDir && trace.tempRoot ? {
            primary: Buffer.byteLength(join(trace.dataDir, `perm-${prefix}xxxx.sock`)),
            fallback: Buffer.byteLength(join(trace.tempRoot, `omb-perm-${"x".repeat(16)}.sock`)),
          } : null,
          brokerLogCode: brokerLine ? brokerLine.includes("EINVAL") ? "broker_bind_einval" : "broker_bind_other" : null },
      },
    };
  };
  const failureState = async (snapshot: ReturnType<typeof captureFailure>, readTask = taskFailureState) =>
    ({ ...snapshot.record, task: await readTask(snapshot.target) });

  const resetTurn = () => {
    if (stateFile) writeFileAtomic(stateFile, JSON.stringify({ noContainers: true }));
    if (dumpFile) rmSync(dumpFile, { force: true });
    if (finishFile) rmSync(finishFile, { force: true });
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(hostTimeout(20_000)),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const apiOk = async (method: string, path: string, body?: unknown) => {
    const result = await api(method, path, body);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(400);
    return result.body;
  };
  async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
    const end = Date.now() + hostTimeout(30_000);
    for (;;) {
      const value = await read();
      if (accept(value)) return value;
      if (Date.now() >= end) throw new Error(`Fixture wait expired: ${JSON.stringify(value)}\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  const dump = (): Promise<any> => until((): any => {
    if (!existsSync(dumpFile)) return null;
    try { return JSON.parse(readFileSync(dumpFile, "utf8")); } catch { return null; }
  }, Boolean);
  const threadState = (botId: string, threadId: string) =>
    api("GET", "/api/bots?messages=0").then(({ body }) =>
      body.bots.find((bot: any) => bot.id === botId)?.tasks.find((task: any) => task.threadId === threadId));
  const idle = (botId: string, threadId: string) => until(() => threadState(botId, threadId), task => Boolean(task) && !task.busy);
  const rows = async (threadId: string) =>
    ((await apiOk("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[])
      .map((message) => String(message.tool?.name ?? message.text ?? ""));

  /** `desktop`: launched as the app launches its own server, hearing the driver record over the parent port. */
  async function start(trace: CaseTrace, desktop: boolean, env: Record<string, string> = {}) {
    mark(trace, "startup.configure");
    data = mkdtempSync(join(home, "data-"));
    trace.dataDir = data;
    trace.tempRoot = home;
    trace.probeFile = join(data, "probes.log");
    trace.promptFile = join(data, "prompts.jsonl");
    trace.textDumpFile = join(data, "text-dump.json");
    stateFile = join(data, "vm.json");
    dumpFile = join(data, "dump.json");
    finishFile = join(data, "finish");
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: {
      driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") },
      environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_DUMP: dumpFile,
        FAKE_CLAUDE_TEXT_DUMP: trace.textDumpFile, FAKE_CLAUDE_SLOW_FINISH_GATE: finishFile,
        FAKE_CLAUDE_PROBE_LOG: trace.probeFile, FAKE_CLAUDE_PROMPTS: trace.promptFile },
    } } }));
    mark(trace, "startup.ports");
    const port = await freePortBlock([0, 1]);
    if (active(trace)) trace.serverPort = port;
    base = `http://127.0.0.1:${port}`;
    trace.base = base;
    const healthUrl = `${base}/api/health`;
    output = "";
    const hooks = ["--import", pathToFileURL(join(ROOT, "server/testing/group-local-vm-hooks.mjs")).href,
      ...(desktop ? ["--import", pathToFileURL(join(ROOT, "server/testing/desktop-parent.mjs")).href] : [])];
    mark(trace, "startup.spawn");
    const proc = spawn(process.execPath, [...hooks, join(ROOT, "server/index.ts")], {
      cwd: ROOT, env: {
        ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
        PATH: dirname(process.execPath), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: home, USERPROFILE: home, OMB_DATA_DIR: data,
        APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
        TEMP: home, TMP: home, TMPDIR: home,
        OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_STATIC_DIR: ui, OMB_TEST_VM_STATE: stateFile,
        OMB_TEST_SEALED_PATH: "1",
        OMB_DISABLE_MODEL_MANIFEST_FETCH: "1",
        OMB_DISABLE_MODEL_CATALOG_FETCH: "1",
        OMB_DISABLE_ANNOUNCEMENTS: "1",
        // The app's record, where the app keeps it and where this server is pointed: neither lets it in.
        OMB_USER_DATA: join(home, "user-data"),
        ...(desktop ? { OMB_TEST_DESKTOP_CUA_CONNECTION: join(home, "user-data", "cua-connection.json") } : {}),
        ...env,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;
    trace.child = proc;
    proc.stdout!.on("data", chunk => updateOwned(trace, proc, () => {
      trace.stdoutBytes += chunk.length;
      trace.lastOutputAtMs = Math.round(performance.now() - trace.startedAt);
      output += chunk;
    }));
    proc.stderr!.on("data", chunk => updateOwned(trace, proc, () => {
      trace.stderrBytes += chunk.length;
      trace.lastOutputAtMs = Math.round(performance.now() - trace.startedAt);
      output += chunk;
    }));
    proc.on("error", error => updateOwned(trace, proc, () => { trace.childError = error; }));
    mark(trace, "startup.health");
    await until(async () => {
      if (trace.childError) throw trace.childError;
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`server exited during boot:\n${output}`);
      updateOwned(trace, proc, () => { trace.healthAttempts++; });
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(hostTimeout(2_000)) });
        updateOwned(trace, proc, () => { trace.healthStatus = response.status; trace.healthError = null; });
        return response.ok;
      } catch (error) { updateOwned(trace, proc, () => { trace.healthError = errorKind(error); }); return false; }
    }, Boolean);
    mark(trace, "startup.ready");
  }
  async function stop() {
    if (!child) return;
    const proc = child;
    child = null;
    if (finishFile) writeFileSync(finishFile, "finish");
    await waitForExit(proc, { signal: "SIGTERM", graceMs: hostTimeout(5_000) });
  }
  const itHost = process.platform === "linux" ? it.skip : it;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "omb-d-"));
    ui = join(home, "static");
    record.socketPath = join(home, "cua.sock");
    mkdirSync(join(ui, "assets"), { recursive: true });
    writeFileSync(join(ui, "index.html"), "<title>Desktop computer</title>");
    writeFileSync(join(ui, "assets", "test.css"), "body{}");
    for (const folder of [join(home, "user-data"), join(home, "Library", "Application Support", "OpenMausBot")]) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "cua-connection.json"), JSON.stringify(record), { mode: 0o600 });
    }
  });
  afterAll(async () => {
    await stop();
    if (home) await removeTempDir(home);
  });
  afterEach(async ({ task }) => {
    const failed = task.result?.state === "fail";
    const trace = activeTrace;
    const owned = trace?.child ?? child;
    const snapshot = failed && trace ? captureFailure(trace) : null;
    if (trace) retire(trace);
    if (snapshot) console.error("desktop fixture failure " + JSON.stringify(await failureState(snapshot)));
    await stop();
    resetTurn();
    if (failed) console.error("desktop fixture cleanup " + JSON.stringify({ complete: true, exitCode: owned?.exitCode ?? null, signalCode: owned?.signalCode ?? null }));
  });

  it("a server the app did not launch mounts no computer on Auto, though the app's record is on disk", async () => {
    const trace = beginCase("non-app auto");
    await start(trace, false);
    const { bot } = await observed(trace, "bot.create", () => apiOk("POST", "/api/bots", { name: "Second Server Bot" }));
    trace.botId = bot.id;
    trace.instanceId = safeInstanceId(bot.modelSelection?.instanceId);
    const { task } = await observed(trace, "task.create", () => apiOk("POST", `/api/bots/${bot.id}/tasks`, {}));
    trace.threadId = task.threadId;
    trace.instanceId = safeInstanceId(task.modelSelection?.instanceId) ?? trace.instanceId;
    resetTurn();
    mark(trace, "turn.reset");
    const sendReceipt = await observed(trace, "turn.send", () => apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Plan my week using my calendar.", threadId: task.threadId }));
    trace.sendKind = sendReceipt?.ok === true ? sendReceipt.queued === true ? "queued" : "direct" : "unknown";
    const sent = await observed(trace, "dump.wait", dump);
    expect(sent.mcpConfig?.mcpServers?.computer).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("/fixture/cua-driver");
    writeFileSync(finishFile, "finish");
    mark(trace, "finish.released");
    await observed(trace, "turn.idle", () => idle(bot.id, task.threadId));
  }, hostTimeout(75_000));

  it("a server the app did not launch refuses this computer even when the person picks it, in plain words", async () => {
    const trace = beginCase("non-app refusal");
    await start(trace, false);
    const { bot } = await observed(trace, "bot.create", () => apiOk("POST", "/api/bots", { name: "Second Server Pin Bot" }));
    trace.botId = bot.id;
    trace.instanceId = safeInstanceId(bot.modelSelection?.instanceId);
    const { task } = await observed(trace, "task.create", () => apiOk("POST", `/api/bots/${bot.id}/tasks`, {}));
    trace.threadId = task.threadId;
    trace.instanceId = safeInstanceId(task.modelSelection?.instanceId) ?? trace.instanceId;
    await observed(trace, "surface.set", () => apiOk("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "local" }));
    resetTurn();
    mark(trace, "turn.reset");
    const sendReceipt = await observed(trace, "turn.send", () => apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on this computer.", threadId: task.threadId }));
    trace.sendKind = sendReceipt?.ok === true ? sendReceipt.queued === true ? "queued" : "direct" : "unknown";
    const failed = await observed(trace, "refusal.wait", () => until(() => rows(task.threadId), (lines) => lines.some((line) => line.includes(NOT_THE_APP))));
    expect(failed.join("\n")).not.toMatch(/CUA|Cua Driver|DevTools|descriptor/);
    expect(existsSync(dumpFile)).toBe(false);
    await observed(trace, "turn.idle", () => idle(bot.id, task.threadId));
  }, hostTimeout(75_000));

  it("keeps non-screen routine work available when the app's computer driver is unavailable", async () => {
    const trace = beginCase("app-owned unavailable computer");
    const descriptor = join(home, "user-data", "cua-connection.json");
    const reason = "embedded host failed: Screen Recording required; grant access in System Settings and restart OpenMausBot";
    writeFileSync(descriptor, JSON.stringify({ mode: "unavailable", reason }), { mode: 0o600 });
    try {
      await start(trace, true);
      const { bot } = await apiOk("POST", "/api/bots", { name: "Non-screen fixture" });
      trace.botId = bot.id;
      await apiOk("PATCH", `/api/bots/${bot.id}`, { computer: "local" });
      const { routine } = await apiOk("POST", "/api/routines", {
        botId: bot.id, name: "Non-screen development", prompt: "Review the repository with Git and coordinate a teammate; no screen work.",
        schedule: { type: "daily", time: "09:00", weekdays: [1] },
      });
      resetTurn();
      const { run } = await apiOk("POST", `/api/routines/${routine.id}/run`);
      const started = await until(() => apiOk("GET", "/api/routines"), value =>
        Boolean(value.runs.find((entry: any) => entry.id === run.id)?.threadId));
      const threadId = started.runs.find((entry: any) => entry.id === run.id).threadId;
      trace.threadId = threadId;
      const sent = await dump();
      expect(sent.mcpConfig?.mcpServers?.computer).toBeUndefined();
      expect(sent.mcpConfig?.mcpServers?.agents).toBeTruthy();
      if (process.platform === "linux") {
        expect(sent.systemPrompt).not.toContain(reason);
        expect(sent.systemPrompt).toContain("make sure OpenMausBot has the permissions it asks for");
      } else expect(sent.systemPrompt).toContain(reason);
      expect(sent.systemPrompt).toContain("No computer tools are mounted");
      expect(sent.systemPrompt).toContain("If the task needs this screen, report it as unavailable");
      expect(JSON.stringify(sent)).not.toContain("/fixture/cua-driver");
      writeFileSync(finishFile, "finish");
      await until(() => apiOk("GET", "/api/routines"), value =>
        value.runs.find((entry: any) => entry.id === run.id)?.status === "completed");
      await idle(bot.id, threadId);
      const { messages } = await apiOk("GET", `/api/threads/${threadId}/messages?limit=100`);
      expect(messages.some((message: any) => message.turnSucceeded === true)).toBe(true);
    } finally {
      writeFileSync(descriptor, JSON.stringify(record), { mode: 0o600 });
    }
  }, hostTimeout(75_000));

  itHost("the app's own server still uses this computer, from the record the app hands it", async () => {
    const trace = beginCase("app-owned");
    await start(trace, true);
    const { bot } = await observed(trace, "bot.create", () => apiOk("POST", "/api/bots", { name: "Desktop Server Bot" }));
    trace.botId = bot.id;
    trace.instanceId = safeInstanceId(bot.modelSelection?.instanceId);
    const { task } = await observed(trace, "task.create", () => apiOk("POST", `/api/bots/${bot.id}/tasks`, {}));
    trace.threadId = task.threadId;
    trace.instanceId = safeInstanceId(task.modelSelection?.instanceId) ?? trace.instanceId;
    await observed(trace, "surface.set", () => apiOk("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { surface: "local" }));
    resetTurn();
    mark(trace, "turn.reset");
    const sendReceipt = await observed(trace, "turn.send", () => apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on this computer.", threadId: task.threadId }));
    trace.sendKind = sendReceipt?.ok === true ? sendReceipt.queued === true ? "queued" : "direct" : "unknown";
    const sent = await observed(trace, "dump.wait", dump);
    expect(sent.mcpConfig.mcpServers.computer.env.OMB_CUA_COMMAND).toBe("/fixture/cua-driver");
    writeFileSync(finishFile, "finish");
    mark(trace, "finish.released");
    await observed(trace, "turn.idle", () => idle(bot.id, task.threadId));
  }, hostTimeout(75_000));

  it("retired diagnostic work cannot enter the next case", async () => {
    stateFile = join(home, "trace-vm.json");
    dumpFile = join(home, "trace-dump.json");
    finishFile = join(home, "trace-finish");
    const first = beginCase("first");
    const oldChild = {} as ChildProcess;
    first.child = oldChild;
    first.base = "http://127.0.0.1:9";
    first.botId = "bot-first";
    first.threadId = "thread-first";
    let complete!: (value: string) => void;
    const pending = observed(first, "dump.wait", () => new Promise<string>(resolve => { complete = resolve; }));
    updateOwned(first, oldChild, () => { first.healthAttempts++; first.stdoutBytes += 5; });
    const frozen = captureFailure(first);
    retire(first);
    let finishRead!: () => void;
    const diagnostic = failureState(frozen, async (target) => {
      expect(target).toEqual({ base: "http://127.0.0.1:9", botId: "bot-first", threadId: "thread-first" });
      return new Promise<{ read: string }>((resolve) => { finishRead = () => resolve({ read: "unavailable" }); });
    });
    const next = beginCase("next");
    try {
      next.child = {} as ChildProcess;
      mark(next, "task.wait");
      const nextBefore = { phases: [...next.phases], healthAttempts: next.healthAttempts, stdoutBytes: next.stdoutBytes, stderrBytes: next.stderrBytes };
      complete("done");
      expect(await pending).toBe("done");
      updateOwned(first, oldChild, () => { first.healthAttempts++; first.stdoutBytes += 7; });
      updateOwned(next, oldChild, () => { next.stderrBytes++; });
      first.base = "http://127.0.0.1:99";
      first.botId = "changed";
      first.threadId = "changed";
      expect(frozen.target).toEqual({ base: "http://127.0.0.1:9", botId: "bot-first", threadId: "thread-first" });
      expect(frozen.record.phases.map(({ name }) => name)).toEqual(["case.begin", "dump.wait.begin"]);
      expect(frozen.record.health.attempts).toBe(1);
      expect(frozen.record.child.stdoutBytes).toBe(5);
      expect(next).toMatchObject(nextBefore);
      expect(first.phases.map(({ name }) => name)).toEqual(["case.begin", "dump.wait.begin"]);
      expect(first.healthAttempts).toBe(1);
      expect(first.stdoutBytes).toBe(5);
    } finally { finishRead(); }
    const captured = await diagnostic;
    expect(captured.phases).toEqual(frozen.record.phases);
    expect(captured.phases.every((phase) => phase.atMs <= captured.elapsedMs)).toBe(true);
    expect(captured.task).toEqual({ read: "unavailable" });
    output = "permission broker unavailable on /private/synthetic-secret: EINVAL";
    const snapshot = JSON.stringify(await failureState(captureFailure(next)));
    expect(snapshot).toContain('"brokerLogCode":"broker_bind_einval"');
    expect(snapshot).not.toContain("synthetic-secret");
  });

  it.skipIf(process.platform !== "linux")("keeps the Hyprland diagnostic in computer choices, tool refusal and pinned startup", async () => {
    const descriptor = join(home, "user-data", "cua-connection.json");
    const reason = "To use This computer on Omarchy, install and enable cua-hyprland-plugin, reload Hyprland, then try again (Cua's Omarchy guide: https://cua.ai/docs/cua-sdk/guides/omarchy).";
    writeFileSync(descriptor, JSON.stringify({
      schemaVersion: 1, mode: "unavailable", platform: "linux", enabled: false, status: "unavailable",
      reasonCode: "linux-hyprland-plugin-required", message: reason, compositor: "hyprland", ownerPid: process.pid,
    }), { mode: 0o600 });
    try {
      const trace = beginCase("hyprland-diagnostic");
      await start(trace, true, { FAKE_CLAUDE_TEXT_DUMP: join(home, "text-dump.json") });
      const { bot } = await apiOk("POST", "/api/bots", { name: "Hyprland diagnostic" });
      await apiOk("PATCH", `/api/bots/${bot.id}`, { browser: false });
      const { task: pinned } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
      await apiOk("PATCH", `/api/bots/${bot.id}/tasks/${pinned.threadId}`, { surface: "local" });
      resetTurn();
      await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Open this computer.", threadId: pinned.threadId });
      const pinnedSent = await dump();
      expect(pinnedSent.mcpConfig?.mcpServers?.computer).toBeUndefined();
      expect(pinnedSent.systemPrompt).toContain(`OpenMausBot can't use this computer yet — ${reason}`);
      expect(pinnedSent.systemPrompt).toContain("No computer tools are mounted");
      writeFileSync(finishFile, "finish");
      await idle(bot.id, pinned.threadId);

      const { task } = await apiOk("POST", `/api/bots/${bot.id}/tasks`, {});
      resetTurn();
      await apiOk("POST", `/api/bots/${bot.id}/messages`, { text: "Check the computer choices.", threadId: task.threadId });
      const sent = await until<any>(async () => {
        const value = await dump();
        return value.mcpConfig?.mcpServers?.agents?.env?.OMB_THREAD_ID === task.threadId ? value : null;
      }, Boolean);
      expect(sent.mcpConfig.mcpServers.computer).toBeUndefined();
      const headers = { authorization: `Bearer ${sent.mcpConfig.mcpServers.agents.env.OMB_COMMS_TOKEN}`, "content-type": "application/json" };
      const listing = await fetch(base + "/api/internal/computer/select", { headers });
      const options = await listing.json() as any;
      const local = options.options.find((option: any) => option.surface === "local");
      expect(local).toMatchObject({ available: false, ready: false, canStart: false, canCreate: false });
      const selected = await fetch(base + "/api/internal/computer/select", { method: "POST", headers, body: JSON.stringify({ surface: "local" }) });
      const refusal = await selected.json() as any;
      expect(selected.status, JSON.stringify(refusal)).toBe(409);

      const planPath = join(home, "diagnostic-plan.json");
      writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [
        { tool: "select_computer", arguments: { surface: "local" }, expectError: true },
      ], reply: "Computer selection refused." } }));
      await runRoomHandoffAgent([], planPath, undefined, { integration: sent.mcpConfig.mcpServers.agents, system: "Fixture" });
      const evidence = JSON.parse(readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim());
      const tool = evidence.evidence.find((row: any) => row.step?.tool === "select_computer").response.result;
      expect(tool.isError).toBe(true);
      writeFileSync(finishFile, "finish");
      await idle(bot.id, task.threadId);
      expect({ localReason: local.reason, refusal: refusal.error, toolText: tool.content[0].text }).toMatchObject({
        localReason: `OpenMausBot can't use this computer yet — ${reason}`,
        refusal: `OpenMausBot can't use this computer yet — ${reason}`,
        toolText: `OpenMausBot can't use this computer yet — ${reason}`,
      });
    } finally {
      writeFileSync(descriptor, JSON.stringify(record), { mode: 0o600 });
    }
  }, hostTimeout(75_000));
});
