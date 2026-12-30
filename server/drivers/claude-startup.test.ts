import { describe, expect, it } from "vitest";

import { serversWaitedFor } from "./claude-startup.ts";

describe("serversWaitedFor", () => {
  const url = "https://tools.office.example/mcp", office = { url };
  const failed = [{ name: "office", status: "failed" }, { name: "agents", status: "failed" }];

  it("holds a URL server a whole wait went to in vain, until it connects", () => {
    const servers = serversWaitedFor();
    expect(servers.has(url)).toBe(false);
    servers.note(failed, { office }, 30_100);
    expect(servers.has(url)).toBe(true);
    expect(servers.has("https://other.example/mcp")).toBe(false);
    servers.note([{ name: "office", status: "connected" }], { office }, null);
    expect(servers.has(url)).toBe(false);
  });

  it.each([["failed at once", failed, 120], ["failed before the turn took its process", failed, null], ["is still connecting", [{ name: "office", status: "pending" }], 30_100], ["is not named", undefined, 30_100]])("does not hold one that %s", (_what, statuses, waitedMs) => {
    const servers = serversWaitedFor();
    servers.note(statuses, { office }, waitedMs);
    expect(servers.has(url)).toBe(false);
  });

  it("does not hold a command server", () => {
    const servers = serversWaitedFor();
    expect(() => servers.note(failed, { office: { command: "npx", args: ["office-mcp"], env: {} } }, 30_100)).not.toThrow();
    expect(servers.has(url)).toBe(false);
  });

  it("offers it to Claude Code again after half an hour, whose own proxy may reach it", () => {
    let now = 0;
    const servers = serversWaitedFor(() => now);
    servers.note(failed, { office }, 30_100);
    now = 30 * 60_000 - 1;
    expect(servers.has(url)).toBe(true);
    now += 1;
    expect(servers.has(url)).toBe(false);
  });
});
