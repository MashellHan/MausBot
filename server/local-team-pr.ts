import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  LocalTeamPrCohort,
  LocalTeamPrDailyPoint,
  LocalTeamPrDistribution,
  LocalTeamPrMemberRow,
  LocalTeamPrScopeData,
  LocalTeamPrSelfSummary,
  LocalTeamPrSnapshot,
  LocalTeamPrWindowKey,
  LocalTeamPrWindowSummary,
} from "../shared/local-dashboard.ts";
import { redactSecretsInText } from "../shared/redact.ts";
import { augmentedPath, whichWin } from "./env-path.ts";

export const DEFAULT_TEAM_PR_FILE = join(homedir(), ".local", "share", "mymausbot", "usage", "team-pr-latest.json");
export const DEFAULT_TEAM_PR_CONFIG = join(homedir(), ".config", "agent-town", "team-pr.json");
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const STALE_AFTER_MS = 60 * 60_000;
const AUTO_REFRESH_COOLDOWN_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 90_000;
const WINDOW_KEYS: ReadonlyArray<LocalTeamPrWindowKey> = ["7d", "14d", "30d", "60d", "90d", "mtd"];

const unavailable: LocalTeamPrSnapshot = {
  status: "unavailable",
  asOf: null,
  timeZone: "Asia/Shanghai",
  defaultScopeId: null,
  defaultCohort: "fte",
  scopes: [],
  unavailableReason: null,
  error: null,
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Team PR record");
  return value as Record<string, unknown>;
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid integer");
  return value;
}

function nonNegativeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid number");
  return value;
}

function dayString(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Invalid date");
  return value;
}

function safeText(value: unknown, maxLen = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLen) throw new Error("Invalid text");
  if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new Error("Invalid characters");
  return redactSecretsInText(value);
}

function nullableText(value: unknown, maxLen = 256): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error("Invalid optional text");
  if (!value.trim()) return null;
  return safeText(value, maxLen);
}

function parseDistribution(raw: unknown): LocalTeamPrDistribution {
  const item = record(raw);
  return {
    memberCount: nonNegativeInt(item.memberCount),
    activeMemberCount: nonNegativeInt(item.activeMemberCount),
    totalPrs: nonNegativeInt(item.totalPrs),
    median: nonNegativeNumber(item.median),
    mean: nonNegativeNumber(item.mean),
    max: nonNegativeInt(item.max),
    min: nonNegativeInt(item.min),
  };
}

function parseSelfSummary(raw: unknown): LocalTeamPrSelfSummary {
  const item = record(raw);
  const rank = item.rank === null || item.rank === undefined ? null : nonNegativeInt(item.rank);
  const percentile = item.percentile === null || item.percentile === undefined ? null : nonNegativeNumber(item.percentile);
  return {
    alias: safeText(item.alias, 128),
    displayName: safeText(item.displayName, 256),
    prs: nonNegativeInt(item.prs),
    rank,
    percentile,
  };
}

function parseMember(raw: unknown): LocalTeamPrMemberRow {
  const item = record(raw);
  if (typeof item.isVendor !== "boolean") throw new Error("Invalid vendor flag");
  return {
    alias: safeText(item.alias, 128),
    displayName: safeText(item.displayName, 256),
    jobTitle: nullableText(item.jobTitle, 256),
    isVendor: item.isVendor,
    prs: nonNegativeInt(item.prs),
    activeDays: nonNegativeInt(item.activeDays),
  };
}

function parseDailyPoint(raw: unknown): LocalTeamPrDailyPoint {
  const item = record(raw);
  return {
    day: dayString(item.day),
    selfPrs: nonNegativeInt(item.selfPrs),
    totalPrs: nonNegativeInt(item.totalPrs),
    activeMemberCount: nonNegativeInt(item.activeMemberCount),
    median: nonNegativeNumber(item.median),
    mean: nonNegativeNumber(item.mean),
    max: nonNegativeInt(item.max),
    min: nonNegativeInt(item.min),
  };
}

function parseWindowSummary(raw: unknown): LocalTeamPrWindowSummary {
  const item = record(raw);
  const key = item.key as LocalTeamPrWindowKey;
  if (!WINDOW_KEYS.includes(key)) throw new Error("Invalid Team PR window key");
  const membersRaw = item.members;
  if (!Array.isArray(membersRaw) || membersRaw.length > 5_000) throw new Error("Invalid Team PR members");
  return {
    key,
    days: nonNegativeInt(item.days),
    startDay: dayString(item.startDay),
    endDay: dayString(item.endDay),
    distribution: parseDistribution(item.distribution),
    self: parseSelfSummary(item.self),
    members: membersRaw.map(parseMember),
  };
}

function parseCohortData(raw: unknown) {
  const item = record(raw);
  if (!Array.isArray(item.daily) || item.daily.length > 366) throw new Error("Invalid Team PR daily series");
  if (!Array.isArray(item.windows) || item.windows.length > 16) throw new Error("Invalid Team PR windows");
  return {
    daily: item.daily.map(parseDailyPoint),
    windows: item.windows.map(parseWindowSummary),
  };
}

function parseScope(raw: unknown): LocalTeamPrScopeData {
  const item = record(raw);
  const cohorts = record(item.cohorts);
  return {
    id: safeText(item.id, 64),
    label: safeText(item.label, 128),
    levelField: safeText(item.levelField, 64),
    cohorts: {
      fte: parseCohortData(cohorts.fte),
      all: parseCohortData(cohorts.all),
    },
  };
}

export function parseTeamPrSnapshot(raw: unknown, now: number): LocalTeamPrSnapshot {
  const item = record(raw);
  if (item.status !== "ready" && item.status !== "stale" && item.status !== "unavailable") {
    throw new Error("Invalid Team PR snapshot status");
  }
  const asOf = item.asOf === null || item.asOf === undefined ? null : nonNegativeInt(item.asOf);
  if (asOf !== null && asOf > now + 5 * 60_000) throw new Error("Invalid Team PR snapshot timestamp");
  const timeZone = nullableText(item.timeZone, 64) ?? "Asia/Shanghai";
  const defaultCohort: LocalTeamPrCohort = item.defaultCohort === "all" ? "all" : "fte";
  const defaultScopeId = nullableText(item.defaultScopeId, 64);
  if (!Array.isArray(item.scopes) || item.scopes.length > 32) throw new Error("Invalid Team PR scopes");
  const scopes = item.scopes.map(parseScope);
  const unavailableReason = nullableText(item.unavailableReason, 128);
  const error = nullableText(item.error, 512);
  const stale = asOf !== null && now - asOf > STALE_AFTER_MS;
  const status = item.status === "unavailable" || scopes.length === 0 ? "unavailable" : stale || item.status === "stale" ? "stale" : "ready";
  return {
    status,
    asOf,
    timeZone,
    defaultScopeId,
    defaultCohort,
    scopes,
    unavailableReason: status === "unavailable" ? (unavailableReason ?? "not_configured") : null,
    error,
  };
}

function classifyUnavailableReason(errorMessage: string | null, configPresent: boolean): string {
  if (!configPresent) return "not_configured";
  if (!errorMessage) return "snapshot_missing";
  const lowered = errorMessage.toLowerCase();
  if (
    lowered.includes("azure cli")
    || lowered.includes("az login")
    || lowered.includes("authentication required")
    || lowered.includes("token request")
    || lowered.includes("http 401")
    || lowered.includes("http 403")
  ) {
    return "az_auth_required";
  }
  return "collector_failed";
}

export function resolveTeamPrCollectorScript(env: NodeJS.ProcessEnv = process.env): string {
  const resources = env.OMB_RESOURCES_PATH?.trim();
  if (resources) {
    const packaged = join(resources, "usage-helpers", "refresh-local-team-pr.py");
    if (existsSync(packaged)) return packaged;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "scripts", "refresh-local-team-pr.py");
}

export interface PythonCommand {
  command: string;
  prefixArgs: string[];
}

const WINDOWS_APPS_SEGMENT = /(?:^|[\\/])microsoft[\\/]windowsapps(?:[\\/]|$)/i;

/** Returns true when a Windows path points to a Microsoft Store app-execution stub rather than a real Python install. */
export function isWindowsStorePythonAlias(candidate: string): boolean {
  const normalized = candidate.replace(/\//g, "\\");
  return WINDOWS_APPS_SEGMENT.test(normalized) && /^python(?:3(?:\.\d+)?)?\.exe$/i.test(win32.basename(normalized));
}

export function resolvePythonCommands(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  which?: (cli: string, env?: NodeJS.ProcessEnv) => string | null;
} = {}): PythonCommand[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const override = env.OMB_PYTHON?.trim();
  if (override) {
    return [{ command: override, prefixArgs: [] }];
  }
  if (platform !== "win32") {
    return [
      { command: "python3", prefixArgs: [] },
      { command: "python", prefixArgs: [] },
    ];
  }
  const probe = options.which ?? whichWin;
  const commands: PythonCommand[] = [];
  const seen = new Set<string>();
  const add = (command: string, prefixArgs: string[]) => {
    const key = `${command.toLowerCase()}\0${prefixArgs.join("\0")}`;
    if (seen.has(key)) return;
    seen.add(key);
    commands.push({ command, prefixArgs });
  };
  const py = probe("py", env);
  if (py && !isWindowsStorePythonAlias(py)) add(py, ["-3"]);
  for (const name of ["python", "python3"]) {
    const found = probe(name, env);
    if (found && !isWindowsStorePythonAlias(found)) add(found, []);
  }
  if (!commands.length) {
    add("py", ["-3"]);
    add("python", []);
  }
  return commands;
}

function isMissingOrStubPythonError(error: NodeJS.ErrnoException, stderr: string): boolean {
  if (error.code === "ENOENT") return true;
  const detail = `${stderr}\n${error.message}`.toLowerCase();
  return detail.includes("microsoft store")
    || detail.includes("app execution aliases")
    || detail.includes("python was not found")
    || detail.includes("no installed python found")
    || detail.includes("requested python version")
    || detail.includes("is not recognized as an internal or external command");
}

function execCollectorOnce(
  python: PythonCommand,
  options: {
    script: string;
    configFile: string;
    outputFile: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      python.command,
      [...python.prefixArgs, "-I", "-B", options.script, "--config", options.configFile, "--output", options.outputFile],
      { timeout: options.timeoutMs, maxBuffer: 512 * 1024, windowsHide: true, env: options.env },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const stderrText = typeof stderr === "string" ? stderr : "";
        const err = Object.assign(
          new Error(redactSecretsInText(stderrText.trim().split(/\r?\n/)[0] || error.message || "Team PR refresh failed")),
          {
            code: (error as NodeJS.ErrnoException).code,
            retryablePython: isMissingOrStubPythonError(error as NodeJS.ErrnoException, stderrText),
          },
        );
        reject(err);
      },
    );
  });
}

async function defaultRunCollector(options: {
  script: string;
  configFile: string;
  outputFile: string;
  timeoutMs: number;
}): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath(), PYTHONIOENCODING: "utf-8" };
  const candidates = resolvePythonCommands({ env });
  let lastError: Error | null = null;
  for (let index = 0; index < candidates.length; index++) {
    try {
      await execCollectorOnce(candidates[index]!, { ...options, env });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("Team PR refresh failed");
      const retryable = Boolean((error as { retryablePython?: boolean })?.retryablePython);
      if (!retryable || index === candidates.length - 1) throw lastError;
    }
  }
  throw lastError ?? new Error("Team PR refresh failed");
}

export interface LocalTeamPrProvider {
  get(): Promise<LocalTeamPrSnapshot>;
  getOptional(): Promise<LocalTeamPrSnapshot | undefined>;
  refresh(): Promise<LocalTeamPrSnapshot>;
}

export function createLocalTeamPrProvider({
  file = process.env.OMB_TEAM_PR_FILE?.trim() || DEFAULT_TEAM_PR_FILE,
  configFile = process.env.OMB_TEAM_PR_CONFIG?.trim() || DEFAULT_TEAM_PR_CONFIG,
  now = Date.now,
  runCollector = defaultRunCollector,
  autoRefreshOnStale = true,
}: {
  file?: string;
  configFile?: string;
  now?: () => number;
  runCollector?: (options: { script: string; configFile: string; outputFile: string; timeoutMs: number }) => Promise<void>;
  autoRefreshOnStale?: boolean;
} = {}): LocalTeamPrProvider {
  let lastGood: LocalTeamPrSnapshot | null = null;
  let lastError: string | null = null;
  let inFlight: Promise<LocalTeamPrSnapshot> | null = null;
  let lastAutoAttemptAt = 0;

  async function readFromDisk(): Promise<{ snapshot: LocalTeamPrSnapshot | null; corrupt: boolean }> {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("Invalid Team PR file");
      const raw = await readFile(file, "utf8");
      if (Buffer.byteLength(raw) > MAX_FILE_BYTES) throw new Error("Invalid Team PR file");
      const parsed = parseTeamPrSnapshot(JSON.parse(raw), now());
      if (parsed.status !== "unavailable") {
        lastGood = parsed;
      }
      return { snapshot: parsed, corrupt: false };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return { snapshot: null, corrupt: false };
      return { snapshot: null, corrupt: true };
    }
  }

  function buildResult(snapshot: LocalTeamPrSnapshot | null, corrupt: boolean): LocalTeamPrSnapshot {
    const configPresent = existsSync(configFile);
    if (snapshot) {
      if (lastError) {
        return {
          ...snapshot,
          status: snapshot.status === "unavailable" ? "unavailable" : "stale",
          unavailableReason: snapshot.status === "unavailable" ? classifyUnavailableReason(lastError, configPresent) : null,
          error: lastError,
        };
      }
      return snapshot;
    }
    if (lastGood) return { ...lastGood, status: "stale", unavailableReason: null, error: lastError ?? (corrupt ? "snapshot_unreadable" : null) };
    const reason = corrupt ? "snapshot_unreadable" : classifyUnavailableReason(lastError, configPresent);
    return { ...unavailable, unavailableReason: reason, error: lastError };
  }

  function maybeScheduleBackgroundRefresh(result: LocalTeamPrSnapshot) {
    if (!autoRefreshOnStale || result.status === "ready" || inFlight) return;
    if (!existsSync(configFile)) return;
    const current = now();
    if (current - lastAutoAttemptAt < AUTO_REFRESH_COOLDOWN_MS) return;
    lastAutoAttemptAt = current;
    void refresh().catch(() => {});
  }

  async function refresh(): Promise<LocalTeamPrSnapshot> {
    if (inFlight) return inFlight;
    const task = (async () => {
      if (!existsSync(configFile)) {
        lastError = null;
        return buildResult(null, false);
      }
      try {
        const script = resolveTeamPrCollectorScript();
        await runCollector({ script, configFile, outputFile: file, timeoutMs: REFRESH_TIMEOUT_MS });
        lastError = null;
      } catch (error) {
        lastError = error instanceof Error ? redactSecretsInText(error.message) : "refresh_failed";
      }
      const { snapshot, corrupt } = await readFromDisk();
      return buildResult(snapshot, corrupt);
    })();
    inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = null;
    }
  }

  async function get(): Promise<LocalTeamPrSnapshot> {
    const { snapshot, corrupt } = await readFromDisk();
    const result = buildResult(snapshot, corrupt);
    maybeScheduleBackgroundRefresh(result);
    return result;
  }

  async function getOptional(): Promise<LocalTeamPrSnapshot | undefined> {
    const { snapshot, corrupt } = await readFromDisk();
    if (!snapshot && !lastGood) {
      if (existsSync(configFile)) maybeScheduleBackgroundRefresh(unavailable);
      return undefined;
    }
    const result = buildResult(snapshot, corrupt);
    maybeScheduleBackgroundRefresh(result);
    return result;
  }

  return { get, getOptional, refresh };
}
