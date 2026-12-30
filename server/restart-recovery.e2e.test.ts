import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { parseCompleteJsonLines } from "./testing/complete-json-lines.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { ownTurnText } from "./testing/room-handoff-agent.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const RECOVERY_HEADER = "[From OpenMausBot (restart recovery)]";
const jsonl = (path: string): any[] => existsSync(path)
  ? parseCompleteJsonLines<any>(readFileSync(path, "utf8")) : [];

function readBackgroundTasks(dataDir: string): Array<Record<string, unknown>> {
  const path = join(dataDir, "messages.db");
  if (!existsSync(path)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000");
    return db.prepare("SELECT * FROM background_tasks ORDER BY started_at ASC").all() as Array<Record<string, unknown>>;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

async function waitForPortRelease(port: number, timeoutMs: number): Promise<void> {
  const probe = () => new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  await expect.poll(probe, { timeout: timeoutMs }).toBe(true);
}

async function scenario(test: (f: any) => Promise<void>) {
  const parentEnv: NodeJS.ProcessEnv = { ...process.env };
  const session = await launchVerificationServer(parentEnv, undefined, undefined, undefined, undefined, { scripted: true });
  const url = session.info.url;
  const dataDir = session.info.dataDir;
  let server: ChildProcess = session.child;
  let restarted = false;

  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { "content-type": "application/json", origin: url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(hostTimeout(20_000)),
      });
      const raw = await response.text();
      let parsed: any = raw;
      try { parsed = JSON.parse(raw); } catch {}
      return { status: response.status, body: parsed };
    };
    const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
    const bot = (await cli("new-bot", "--name", "Worker", "--section", "Engineering")).bot;
    const planPath = join(dataDir, "room-plan.json");
    const plan: Record<string, { script: unknown[] }> = { [bot.id]: { script: [] } };
    const script = (botId: string, ...entries: unknown[]) => {
      (plan[botId] ??= { script: [] }).script.push(...entries);
      writeFileSync(planPath, JSON.stringify(plan));
    };
    writeFileSync(planPath, JSON.stringify(plan));
    const say = async (botId: string, threadId: string, text: string) => {
      const sent = await api("POST", `/api/bots/${botId}/messages`, { text, threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
      return sent.body;
    };
    const turns = (): any[] => jsonl(`${planPath}.evidence.jsonl`).filter((turn) => turn.botId === bot.id);
    const turn = (key: string) => turns().find((candidate) => candidate.planKey === key);
    const own = (record: any): string => ownTurnText(record?.prompt);
    const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=300`)).body.messages ?? [];
    const gate = (name: string) => join(dataDir, `${name}.gate`);
    const open = (name: string) => writeFileSync(gate(name), "open");
    const ready = (name: string) => join(dataDir, `${name}.ready`);
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const restart = async (signal: NodeJS.Signals = "SIGTERM") => {
      await waitForExit(server, { signal, graceMs: hostTimeout(5_000) });
      const port = Number(new URL(url).port);
      await waitForPortRelease(port, hostTimeout(10_000));
      await waitForPortRelease(port + 1, hostTimeout(10_000));
      const env = verificationServerEnvironment(parentEnv, dataDir, port);
      const log = openSync(session.info.logPath, "a", 0o600);
      server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
      restarted = true;
      closeSync(log);
      await expect.poll(async () => {
        if (server.exitCode !== null || server.signalCode !== null) {
          const tail = existsSync(session.info.logPath) ? readFileSync(session.info.logPath, "utf8").slice(-2048) : "";
          throw new Error(`restarted server exited early (code=${server.exitCode}, signal=${server.signalCode}); log tail:\n${tail}`);
        }
        try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(hostTimeout(2_000)) })).ok; } catch { return false; }
      }, { timeout: hostTimeout(30_000) }).toBe(true);
    };

    await test({ api, bot, dataDir, script, say, turns, turn, own, messages, gate, open, ready, settle, restart });
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM", graceMs: hostTimeout(5_000) });
    await session.close();
  }
}

it("recovers interrupted self-started parallel subtask after SIGTERM with workingDir context, and does not loop on second restart", () => scenario(async (f) => {
  const parentThread = f.bot.activeTaskId as string;
  f.script(
    f.bot.id,
    {
      key: "P-RECOVER",
      match: [RECOVERY_HEADER, "T23-E2E-CHILD"],
      readyFile: f.ready("recover"),
      reply: "R1: Resumed after restart and verified workspace.",
    },
    {
      key: "P-START",
      match: ["T23-E2E-PARENT"],
      steps: [{
        tool: "start_thread",
        arguments: { title: "parallel-work", message: "T23-E2E-CHILD: run parallel step" },
      }],
      reply: "Parent handed work to parallel thread.",
    },
    {
      key: "C-HOLD",
      match: ["T23-E2E-CHILD"],
      readyFile: f.ready("child"),
      gateFile: f.gate("child"),
      reply: "never finished before restart",
    },
  );

  await f.say(f.bot.id, parentThread, "T23-E2E-PARENT: kick off background thread work.");
  await expect.poll(() => existsSync(f.ready("child")), { timeout: hostTimeout(30_000) }).toBe(true);
  await expect.poll(() => readBackgroundTasks(f.dataDir).filter(r => r.status === "running").length, { timeout: hostTimeout(15_000) }).toBe(1);
  const childRow = readBackgroundTasks(f.dataDir)[0]!;
  expect(childRow.kind).toBe("self_thread");
  expect(typeof childRow.working_dir).toBe("string");

  // 1st restart: parent thread should be woken once with RECOVERY_HEADER + child's working_dir.
  await f.restart("SIGTERM");
  await expect.poll(() => Boolean(f.turn("P-RECOVER")), { timeout: hostTimeout(30_000) }).toBe(true);
  const recoveryOwn = f.own(f.turn("P-RECOVER"));
  expect(recoveryOwn).toContain(RECOVERY_HEADER);
  expect(recoveryOwn).toContain(String(childRow.working_dir));

  await expect.poll(async () => {
    const res = await f.api("GET", `/api/restart-recovery/tasks?threadId=${parentThread}`);
    return res.status === 200 ? res.body.tasks[0] : null;
  }, { timeout: hostTimeout(15_000) }).toMatchObject({ status: "completed", recoveryAttempts: 1 });

  // 2nd restart: completed task does not re-trigger recovery.
  await f.restart("SIGTERM");
  await f.settle(1_000);
  expect(f.turns().filter((record: any) => record.planKey === "P-RECOVER")).toHaveLength(1);
}), hostTimeout(120_000));

it("supports PATCH config, thread opt-out, dismiss route, and posts blocked notice when maxAutoRecoveries is 0", () => scenario(async (f) => {
  expect((await f.api("PATCH", "/api/config", { restartRecovery: { maxAutoRecoveries: 0, maxAgeHours: 8 } })).status).toBe(200);
  const cfgRes = await f.api("GET", "/api/config");
  expect(cfgRes.status).toBe(200);
  expect(cfgRes.body.restartRecovery).toEqual({ enabled: true, maxAutoRecoveries: 0, maxAgeHours: 8 });

  const parentThread = f.bot.activeTaskId as string;
  f.script(
    f.bot.id,
    {
      key: "P-START",
      match: ["T23-E2E-NOAUTO-PARENT"],
      steps: [{
        tool: "start_thread",
        arguments: { title: "opt-out-child", message: "T23-E2E-NOAUTO-CHILD: hold until killed" },
      }],
      reply: "Started child.",
    },
    {
      key: "C-HOLD",
      match: ["T23-E2E-NOAUTO-CHILD"],
      readyFile: f.ready("child2"),
      gateFile: f.gate("child2"),
      reply: "never",
    },
  );

  await f.say(f.bot.id, parentThread, "T23-E2E-NOAUTO-PARENT: test blocked recovery.");
  await expect.poll(() => existsSync(f.ready("child2")), { timeout: hostTimeout(30_000) }).toBe(true);
  await expect.poll(() => readBackgroundTasks(f.dataDir).filter((r) => r.status === "running").length, { timeout: hostTimeout(15_000) }).toBe(1);

  await f.restart("SIGTERM");
  await expect.poll(async () => {
    const msgs = await f.messages(parentThread);
    return msgs.some((m: any) => String(m.tool?.name ?? "").includes("automatic recovery reached its retry limit"));
  }, { timeout: hostTimeout(20_000) }).toBe(true);
  await f.settle(500);
  expect(f.turns().filter((record: any) => f.own(record).includes(RECOVERY_HEADER))).toHaveLength(0);

  const patchThread = await f.api("PATCH", `/api/threads/${parentThread}/restart-recovery`, { autoRecover: false });
  expect(patchThread.status).toBe(200);
  expect(patchThread.body).toEqual({ threadId: parentThread, autoRecover: false });

  const tasksRes = await f.api("GET", `/api/restart-recovery/tasks?threadId=${parentThread}`);
  expect(tasksRes.status).toBe(200);
  expect(tasksRes.body.autoRecover).toBe(false);
  expect(tasksRes.body.tasks).toHaveLength(1);
  // Since maxAutoRecoveries=0 already transitioned this task to dismissed, also verify dismissing an active/interrupted task via track or route shape.
  expect(tasksRes.body.tasks[0].status).toBe("dismissed");
  const dismissRes = await f.api("POST", `/api/restart-recovery/tasks/${encodeURIComponent(tasksRes.body.tasks[0].id)}/dismiss`);
  expect(dismissRes.status).toBe(200);
  expect(dismissRes.body).toMatchObject({ ok: true, dismissed: false });
}), hostTimeout(120_000));
