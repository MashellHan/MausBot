import { join } from "node:path";

import { MCP_CLOCK_ENV, readMcpClock } from "../mcp-start-clock.ts";
import { mcpKindOf } from "../perf/engine-start.ts";

/** Names the folder the process's tool servers note their first listing in; set on the process's own environment,
 * which the launch key leaves out, so a warm process is still taken. */
export function withMcpClock(env: NodeJS.ProcessEnv, privateDir: string | null): string | null {
  if (!privateDir) return null;
  const dir = join(privateDir, "mcp-clock");
  env[MCP_CLOCK_ENV] = dir;
  return dir;
}

/** A process started for its turn, at its first `init`: how long it took and when each tool server had listed, a
 * person's own servers by kind only. */
export function claudeStartup(spawnedAt: number, clockDir: string | null, now: () => number = Date.now): { initMs: number; mcp?: Array<{ server: string; ms: number }> } {
  const mcp = (clockDir ? readMcpClock(clockDir, spawnedAt) : []).map(({ server, ms }) => ({ server: mcpKindOf(server), ms }));
  return { initMs: Math.max(0, Math.round(now() - spawnedAt)), ...(mcp.length ? { mcp } : {}) };
}
/** Claude Code (2.1.358) gives a tool server 30 s to connect, and a new process's first turn waits for all of them. */
const NEARLY_WHOLE_WAIT_MS = 20_000;
/** Claude Code may have a proxy that only its own settings name: a server left out is offered to it again after this long. */
const COUNTS_FOR_MS = 30 * 60_000;

/** The URL servers a first turn waited for in vain, by address. Until one connects, the app's own try of its address
 * counts for Claude Code too, though it connects by itself. */
export function serversWaitedFor(now: () => number = Date.now) {
  const inVain = new Map<string, number>();
  return {
    has: (url: string): boolean => now() - (inVain.get(url) ?? -Infinity) < COUNTS_FOR_MS,
    /** `statuses`: the `mcp_servers` of an `init`. `waitedMs`: how long its turn waited for it, when it started the process. */
    note(statuses: unknown, custom: Readonly<Record<string, object>> = {}, waitedMs: number | null): void {
      for (const { name, status } of Array.isArray(statuses) ? statuses as Array<{ name: string; status?: unknown }> : []) {
        const server = Object.hasOwn(custom, name) ? custom[name]! : {};
        if (!("url" in server) || typeof server.url !== "string") continue;
        if (status === "connected") inVain.delete(server.url);
        else if (status === "failed" && waitedMs !== null && waitedMs >= NEARLY_WHOLE_WAIT_MS) inVain.set(server.url, now());
      }
    },
  };
}
