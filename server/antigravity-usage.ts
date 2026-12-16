// Antigravity's quota, read with Google's own CLI: `agy usage --json` prints the signed-in account's 5-hour and weekly
// windows. It runs the same executable and profile the account's turns use, so the reading is that account's.
import { execFile } from "node:child_process";
import { lstat, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

import { parseVersionTriple, versionAtLeast } from "./drivers/acp/version-probe.ts";
import { prepareAntigravityProfile } from "./drivers/antigravity-acp.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./drivers/antigravity-profile-paths.ts";
import { resolveAntigravityRuntime } from "./drivers/antigravity-runtime.ts";
import { antigravityCliProcessGate } from "./drivers/antigravity.ts";
import { augmentedPath } from "./env-path.ts";

const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MAX_BUFFER = 1_000_000;
/** `agy usage` is a subcommand from 1.5.22; 1.5.16 to 1.5.21 answer the same report to the `/usage` slash command. */
const USAGE_SUBCOMMAND = [1, 5, 22] as const;
const USAGE_SLASH_COMMAND = [1, 5, 16] as const;

/** The CLI answered that no Google account is signed in. */
export class AntigravityUsageSignedOut extends Error {}

/** The arguments that print the usage report as JSON for this CLI version, or null for one too old to print it. */
export function antigravityUsageArgs(version: string | null): string[] | null {
  const triple = version ? parseVersionTriple(version) : null;
  if (!triple || versionAtLeast(triple, [...USAGE_SUBCOMMAND])) return ["usage", "--json"];
  if (versionAtLeast(triple, [...USAGE_SLASH_COMMAND])) return ["-p", "/usage", "--output-format", "json"];
  return null;
}

/** The CLI has no `--gemini-dir` outside `acp` and keeps its data in `~/.gemini/antigravity-cli`, so the usage read gets
 * a home of its own inside the profile whose data folder is the one `acp` uses there. */
export async function antigravityUsageHome(profileDirectory: string): Promise<string> {
  const home = join(profileDirectory, "usage-home");
  const gemini = join(home, ".gemini");
  await mkdir(gemini, { recursive: true, mode: 0o700 });
  for (const [name, target] of [["antigravity-cli", ANTIGRAVITY_APP_DATA_DIR], ["config", "config"]] as const) {
    const link = join(gemini, name);
    if (await lstat(link).then(() => true, () => false)) continue;
    await mkdir(join(profileDirectory, target), { recursive: true, mode: 0o700 });
    // Two reads at once can both find the link missing: the one that loses finds it made.
    await symlink(join(profileDirectory, target), link, "junction").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  return home;
}

/** The parsed JSON report, or null when the account runs the retired Classic runtime or a CLI too old to report usage. */
export async function readAntigravityUsage(instanceId: string, cli: string | undefined, baseEnv: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  // The same PATH turns search, so an agy from Homebrew or ~/.local/bin is found when the app was opened from the Dock.
  const env = { ...baseEnv, PATH: augmentedPath() };
  const runtime = await resolveAntigravityRuntime(cli, env);
  if (runtime.harnessPath !== null) return null;
  const args = antigravityUsageArgs(runtime.version);
  if (!args) return null;
  const profile = await prepareAntigravityProfile({ instanceId, runtime, baseEnv: env });
  const home = await antigravityUsageHome(profile.directory);
  const track = await antigravityCliProcessGate(instanceId);
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(runtime.executablePath, args, {
      env: { ...profile.environment, HOME: home, USERPROFILE: home },
      cwd: profile.directory,
      timeout: USAGE_TIMEOUT_MS,
      maxBuffer: USAGE_MAX_BUFFER,
      windowsHide: true,
    }, (error, out, err) => {
      if (error) reject(/sign in/iu.test(String(err)) ? new AntigravityUsageSignedOut(String(err).trim()) : error);
      else resolve(String(out));
    });
    track(child);
  });
  return JSON.parse(stdout) as unknown;
}

import type { PlanAccount, PlanExtra, PlanModelUsage, PlanProviderRow, PlanWindow, PlanWindows } from "./plan-usage.ts";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const finiteNumber = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const isoOrNull = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
};
const clampPercent = (value: number): number => Math.min(100, Math.max(0, value));
const closedWindow = (): PlanWindow => ({ available: false, remainingPercent: null, usedPercent: null, resetsAt: null });
const openWindow = (usedPercent: number, resetsAt: string | null) => {
  const used = clampPercent(usedPercent);
  return { available: true as const, usedPercent: used, remainingPercent: clampPercent(100 - used), resetsAt };
};
const extraLine = (label: string, window: ReturnType<typeof openWindow>): PlanExtra => ({
  label, usedPercent: window.usedPercent, remainingPercent: window.remainingPercent, resetsAt: window.resetsAt,
});

/** `agy usage --json` groups models that share limits; each group has a `5h` and a `weekly` bucket with the fraction
 * left. The headline windows are the tightest group's, and with more than one group each is listed by name. */
export function parseAntigravityUsage(body: unknown): PlanWindows {
  const data = asRecord(asRecord(asRecord(body)?.command)?.data);
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  let fiveHour = closedWindow(), weekly = closedWindow();
  const models: PlanModelUsage[] = [];
  for (const group of groups.map(asRecord)) {
    const name = typeof group?.name === "string" ? group.name : "Antigravity";
    const windows: PlanExtra[] = [];
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets.map(asRecord) : []) {
      const left = finiteNumber(bucket?.remaining_fraction);
      if (left == null || (bucket?.window !== "5h" && bucket?.window !== "weekly")) continue;
      // Each headline window is the tightest group's, so it carries that group's name.
      const window: PlanWindow = { ...openWindow(100 - left * 100, isoOrNull(bucket.reset_time)), meter: name };
      if (bucket.window === "5h") {
        if (!fiveHour.available || window.usedPercent! > fiveHour.usedPercent!) fiveHour = window;
        windows.push(extraLine("5-hour", window as ReturnType<typeof openWindow>));
      } else {
        if (!weekly.available || window.usedPercent! > weekly.usedPercent!) weekly = window;
        windows.push(extraLine("Weekly", window as ReturnType<typeof openWindow>));
      }
    }
    if (windows.length) models.push({ name, windows });
  }
  return { plan: null, fiveHour, weekly, extra: [], models: models.length > 1 ? models : [] };
}

/** Antigravity has no usage endpoint of its own to call: its CLI prints the report. */
export async function fetchAntigravityCliRow(
  account: PlanAccount,
  read: (account: PlanAccount) => Promise<unknown>,
): Promise<PlanProviderRow | null> {
  let body: unknown;
  try {
    body = await read(account);
  } catch (error) {
    return {
      id: account.id, name: account.name, driver: account.driver, plan: null, ok: false,
      error: error instanceof AntigravityUsageSignedOut ? "Sign in again in Antigravity" : "Could not reach Antigravity",
      fiveHour: closedWindow(), weekly: closedWindow(), extra: [], models: [],
    };
  }
  if (body === null) return null; // the Classic runtime, or a CLI too old to report usage
  const windows = parseAntigravityUsage(body);
  if (windows.fiveHour.available || windows.weekly.available) {
    return {
      id: account.id, name: account.name, driver: account.driver, plan: windows.plan, ok: true, error: null,
      fiveHour: windows.fiveHour, weekly: windows.weekly, extra: windows.extra, models: windows.models,
    };
  }
  return {
    id: account.id, name: account.name, driver: account.driver, plan: null, ok: false,
    error: "Unexpected Antigravity usage response",
    fiveHour: closedWindow(), weekly: closedWindow(), extra: [], models: [],
  };
}
