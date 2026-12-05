import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { createLocalTeamPrProvider, isWindowsStorePythonAlias, resolvePythonCommands, resolveTeamPrCollectorScript } from "./local-team-pr.ts";
import type { LocalTeamPrSnapshot, LocalTeamPrWindowSummary } from "../shared/local-dashboard.ts";

const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

function sampleSnapshot(asOf: number): LocalTeamPrSnapshot {
  const window = (key: LocalTeamPrWindowSummary["key"], days: number): LocalTeamPrWindowSummary => ({
    key,
    days,
    startDay: "2026-11-14",
    endDay: "2026-11-20",
    distribution: { memberCount: 2, activeMemberCount: 2, totalPrs: 9, median: 4.5, mean: 4.5, max: 5, min: 4 },
    self: { alias: "alice", displayName: "Alice One", prs: 4, rank: 2, percentile: 50 },
    members: [
      { alias: "bob", displayName: "Bob Two", jobTitle: "Engineer", isVendor: false, prs: 5, activeDays: 3 },
      { alias: "alice", displayName: "Alice One", jobTitle: "Engineer", isVendor: false, prs: 4, activeDays: 2 },
    ],
  });
  const cohort = {
    daily: [
      { day: "2026-11-20", selfPrs: 2, totalPrs: 5, activeMemberCount: 2, median: 2.5, mean: 2.5, max: 3, min: 2 },
    ],
    windows: [
      window("7d", 7),
      window("14d", 14),
      window("30d", 30),
      window("60d", 60),
      window("90d", 90),
      window("mtd", 20),
    ],
  };
  return {
    status: "ready",
    asOf,
    timeZone: "Asia/Shanghai",
    defaultScopeId: "team-alpha",
    defaultCohort: "fte",
    scopes: [
      {
        id: "team-alpha",
        label: "Team Alpha",
        levelField: "OrgLevel6",
        cohorts: { fte: cohort, all: cohort },
      },
    ],
    unavailableReason: null,
    error: null,
  };
}

describe("createLocalTeamPrProvider", () => {
  it("returns unavailable when cache and config are absent", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mausbot-team-pr-"));
    folders.push(folder);
    const provider = createLocalTeamPrProvider({
      file: join(folder, "missing.json"),
      configFile: join(folder, "no-config.json"),
    });
    expect(await provider.get()).toEqual({
      status: "unavailable",
      asOf: null,
      timeZone: "Asia/Shanghai",
      defaultScopeId: null,
      defaultCohort: "fte",
      scopes: [],
      unavailableReason: "not_configured",
      error: null,
    });
    expect(await provider.getOptional()).toBeUndefined();
    expect((await provider.refresh()).status).toBe("unavailable");
  });

  it("classifies Azure CLI auth failures and generic collector failures cleanly when no cache exists", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mausbot-team-pr-"));
    folders.push(folder);
    const configFile = join(folder, "team-pr.json");
    await writeFile(configFile, "{}");

    const authProvider = createLocalTeamPrProvider({
      file: join(folder, "missing.json"),
      configFile,
      runCollector: async () => {
        throw new Error("Azure CLI authentication required (az login)");
      },
    });
    const authRes = await authProvider.refresh();
    expect(authRes.status).toBe("unavailable");
    expect(authRes.unavailableReason).toBe("az_auth_required");

    const errProvider = createLocalTeamPrProvider({
      file: join(folder, "missing.json"),
      configFile,
      runCollector: async () => {
        throw new Error("Power BI request error: URLError");
      },
    });
    const errRes = await errProvider.refresh();
    expect(errRes.status).toBe("unavailable");
    expect(errRes.unavailableReason).toBe("collector_failed");
  });

  it("parses snapshots, marks aged snapshots stale, and preserves last good on corruption", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mausbot-team-pr-"));
    folders.push(folder);
    const file = join(folder, "team-pr-latest.json");
    const asOf = Date.parse("2026-11-20T08:00:00Z");
    await writeFile(file, JSON.stringify(sampleSnapshot(asOf)));

    let now = asOf + 10 * 60_000;
    const provider = createLocalTeamPrProvider({
      file,
      configFile: join(folder, "no-config.json"),
      now: () => now,
    });
    const fresh = await provider.get();
    expect(fresh.status).toBe("ready");
    expect(fresh.scopes[0]?.id).toBe("team-alpha");

    now = asOf + 61 * 60_000;
    expect((await provider.get()).status).toBe("stale");

    await writeFile(file, "{invalid-json");
    const retained = await provider.get();
    expect(retained.status).toBe("stale");
    expect(retained.scopes[0]?.id).toBe("team-alpha");
    expect(retained.error).toBe("snapshot_unreadable");
  });

  it("deduplicates concurrent refresh calls and persists sanitized errors without leaking secrets", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mausbot-team-pr-"));
    folders.push(folder);
    const file = join(folder, "team-pr-latest.json");
    const configFile = join(folder, "team-pr.json");
    await writeFile(configFile, "{}");
    const asOf = Date.parse("2026-11-20T08:00:00Z");

    const runCollector = vi.fn(async () => {
      await writeFile(file, JSON.stringify(sampleSnapshot(asOf)));
    });
    const provider = createLocalTeamPrProvider({
      file,
      configFile,
      now: () => asOf,
      runCollector,
    });
    const [first, second] = await Promise.all([provider.refresh(), provider.refresh()]);
    expect(runCollector).toHaveBeenCalledTimes(1);
    expect(first.status).toBe("ready");
    expect(second.status).toBe("ready");

    const failing = createLocalTeamPrProvider({
      file,
      configFile,
      now: () => asOf,
      runCollector: async () => {
        throw new Error("failed with token ghp_1234567890abcdefghijklmnop");
      },
    });
    const degraded = await failing.refresh();
    expect(degraded.status).toBe("stale");
    expect(degraded.error).not.toContain("ghp_1234567890abcdefghijklmnop");
  });

  it("prefers packaged usage-helpers when OMB_RESOURCES_PATH contains the collector script", async () => {
    const folder = await mkdtemp(join(tmpdir(), "mausbot-team-pr-res-"));
    folders.push(folder);
    const scriptDir = join(folder, "usage-helpers");
    await import("node:fs/promises").then((fs) => fs.mkdir(scriptDir, { recursive: true }));
    const packagedScript = join(scriptDir, "refresh-local-team-pr.py");
    await writeFile(packagedScript, "#!/usr/bin/env python3\n");
    expect(resolveTeamPrCollectorScript({ OMB_RESOURCES_PATH: folder })).toBe(packagedScript);
  });

  it("resolves cross-platform Python candidates while skipping Windows Store aliases", () => {
    expect(isWindowsStorePythonAlias("C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe")).toBe(true);
    expect(isWindowsStorePythonAlias("C:/Users/alice/AppData/Local/Microsoft/WindowsApps/python.exe")).toBe(true);
    expect(isWindowsStorePythonAlias("C:\\Python312\\python.exe")).toBe(false);
    expect(isWindowsStorePythonAlias("C:\\Windows\\py.exe")).toBe(false);

    expect(resolvePythonCommands({ platform: "darwin", env: {} })).toEqual([
      { command: "python3", prefixArgs: [] },
      { command: "python", prefixArgs: [] },
    ]);

    expect(resolvePythonCommands({ platform: "win32", env: { OMB_PYTHON: "C:\\Custom\\python.exe" } })).toEqual([
      { command: "C:\\Custom\\python.exe", prefixArgs: [] },
    ]);

    const winWithLauncher = resolvePythonCommands({
      platform: "win32",
      env: {},
      which: (cli) => ({
        py: "C:\\Windows\\py.exe",
        python: "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe",
        python3: "C:\\Python312\\python3.exe",
      }[cli] ?? null),
    });
    expect(winWithLauncher).toEqual([
      { command: "C:\\Windows\\py.exe", prefixArgs: ["-3"] },
      { command: "C:\\Python312\\python3.exe", prefixArgs: [] },
    ]);

    const winOnlyStoreStubs = resolvePythonCommands({
      platform: "win32",
      env: {},
      which: (cli) => ({
        py: null,
        python: "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe",
        python3: "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe",
      }[cli] ?? null),
    });
    expect(winOnlyStoreStubs).toEqual([
      { command: "py", prefixArgs: ["-3"] },
      { command: "python", prefixArgs: [] },
    ]);
  });
});
