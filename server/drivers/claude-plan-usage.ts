// Reads Claude's plan usage windows from Claude Code's own `get_usage` control request in an empty folder.
// Security: never reads stored logins or keychains and strips API keys so the reading belongs to the CLI's own login.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { boxMemory, isSmallBox } from "../box-memory.ts";
import { cliToLaunch } from "../cli-version-probe.ts";
import { findCliCandidates } from "../env-path.ts";
import { killCliTree, spawnCli } from "../procs.ts";

const PLAN_USAGE_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 512_000;
const UNSUPPORTED_CONTROL = /unsupported control request/i;

export async function readClaudePlanUsage(input: {
  cli: string;
  env: NodeJS.ProcessEnv;
  hardened?: boolean;
  small?: boolean;
  timeoutMs?: number;
}): Promise<unknown> {
  if (input.hardened || (input.small ?? isSmallBox(boxMemory().bytes))) return null;
  const env = { ...input.env };
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[key];
  const at = findCliCandidates(input.cli, env.PATH ?? "")[0];
  const launch = cliToLaunch(input.cli, at);
  const cwd = mkdtempSync(join(tmpdir(), "omb-claude-plan-usage-"));
  const removeCwd = () => {
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources", "project",
    "--tools", "",
  ];
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(launch, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      removeCwd();
      reject(error);
      return;
    }
    let finishing = false;
    let buffer = "";
    let outputBytes = 0;
    const finish = async (outcome: { ok: true; value: unknown } | { ok: false; error: Error }) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      let stopped = await killCliTree(child, 1_000);
      if (!stopped && child.pid) {
        try {
          if (process.platform === "win32") child.kill("SIGKILL");
          else process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch {}
        }
        stopped = await killCliTree(child, 1_000);
      }
      removeCwd();
      if (!outcome.ok) reject(outcome.error);
      else if (!stopped) reject(new Error("Claude process did not stop after usage read"));
      else resolve(outcome.value);
    };
    const timer = setTimeout(() => {
      void finish({ ok: false, error: new Error("Claude plan usage read timed out") });
    }, input.timeoutMs ?? PLAN_USAGE_TIMEOUT_MS);
    timer.unref?.();
    child.stdin.on("error", () => {
      void finish({ ok: false, error: new Error("Claude plan usage write failed") });
    });
    child.stderr.resume();
    child.on("error", (error) => {
      void finish({ ok: false, error });
    });
    child.on("close", () => {
      void finish({ ok: false, error: new Error("Claude exited before answering usage read") });
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (finishing) return;
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_OUTPUT_BYTES) {
        void finish({ ok: false, error: new Error("Claude usage response exceeded size limit") });
        return;
      }
      buffer += chunk;
      let newline: number;
      while (!finishing && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let frame: {
          type?: unknown;
          response?: { request_id?: unknown; subtype?: unknown; response?: unknown; error?: unknown };
        };
        try {
          frame = JSON.parse(line) as typeof frame;
        } catch {
          continue;
        }
        if (frame?.type !== "control_response" || frame.response?.request_id !== "plan-usage-1") continue;
        if (frame.response.subtype === "success") {
          void finish({ ok: true, value: frame.response.response ?? null });
          return;
        }
        if (frame.response.subtype === "error") {
          const message = String(frame.response.error ?? "Claude usage read failed");
          if (UNSUPPORTED_CONTROL.test(message)) void finish({ ok: true, value: null });
          else void finish({ ok: false, error: new Error(message) });
          return;
        }
      }
    });
    try {
      child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "plan-usage-1", request: { subtype: "get_usage", skip_behaviors: true } })}\n`);
    } catch (error) {
      void finish({ ok: false, error: error instanceof Error ? error : new Error(String(error)) });
    }
  });
}
