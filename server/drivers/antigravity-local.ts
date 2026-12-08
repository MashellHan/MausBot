import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { writeFileAtomic } from "../atomic.ts";
import { augmentedPath } from "../env-path.ts";
import { ANTIGRAVITY_APP_DATA_DIR } from "./antigravity-profile-paths.ts";

export interface LocalAntigravityConfig {
  configured: boolean;
  baseUrl?: string;
  modelContextWindows: Map<string, number>;
}

export interface LocalAntigravityCli {
  executablePath: string;
  baseUrl?: string;
  modelContextWindows: Map<string, number>;
}

interface ParsedGeminiDotEnv {
  hasApiKey: boolean;
  googleGeminiBaseUrl?: string;
  agyRavenBaseUrl?: string;
}

const MAX_LOCAL_CONFIG_BYTES = 256 * 1024;

const MODEL_ID_PATTERN = /\/models\/([^/?#]+)$/u;
const LOOPBACK_GEMINI_API_PATTERN = /^gemini-api:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?\//iu;

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const quote = trimmed[0];
    if ((quote === "\"" || quote === "'") && trimmed.at(-1) === quote) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** Security: never retain or return GEMINI_API_KEY values; only record non-empty presence. */
function parseGeminiDotEnv(source: string): ParsedGeminiDotEnv {
  let hasApiKey = false;
  let googleGeminiBaseUrl: string | undefined;
  let agyRavenBaseUrl: string | undefined;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (key === "GEMINI_API_KEY") {
      hasApiKey = unquoteEnvValue(rawValue!).trim().length > 0;
    } else if (key === "GOOGLE_GEMINI_BASE_URL") {
      googleGeminiBaseUrl = unquoteEnvValue(rawValue!).trim() || undefined;
    } else if (key === "AGY_RAVEN_BASE_URL") {
      agyRavenBaseUrl = unquoteEnvValue(rawValue!).trim() || undefined;
    }
  }
  return { hasApiKey, googleGeminiBaseUrl, agyRavenBaseUrl };
}

/** Reads a small regular, non-symlink file so hostile symlinks or huge files under `~/.gemini` cannot be copied into a scoped profile. */
async function readSmallRegularFile(path: string, maxBytes: number = MAX_LOCAL_CONFIG_BYTES): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function ensurePrivateDirectory(root: string, segments: readonly string[] = []): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Antigravity profile path is not a regular directory: ${root}`);
  }
  if (process.platform !== "win32") await chmod(root, 0o700);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code !== "EEXIST") throw error;
    });
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Antigravity scoped directory is not a regular directory: ${current}`);
    }
    if (process.platform !== "win32") await chmod(current, 0o700);
  }
  return current;
}

async function readJsonBestEffort(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    if (process.platform !== "win32") await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSearchPath(env: NodeJS.ProcessEnv): string {
  const pathValue = process.platform === "win32"
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === "PATH")?.[1]
    : env.PATH;
  return pathValue ?? augmentedPath();
}

export async function readLocalAntigravityConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalAntigravityConfig> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const geminiDir = join(home, ".gemini");

  let dotEnv: ParsedGeminiDotEnv = { hasApiKey: false };
  try {
    dotEnv = parseGeminiDotEnv(await readFile(join(geminiDir, ".env"), "utf8"));
  } catch {}

  const hasApiKey = Boolean(env.GEMINI_API_KEY?.trim() || dotEnv.hasApiKey);
  let baseUrl = env.AGY_RAVEN_BASE_URL?.trim()
    || env.GOOGLE_GEMINI_BASE_URL?.trim()
    || dotEnv.agyRavenBaseUrl
    || dotEnv.googleGeminiBaseUrl
    || undefined;

  const settings = await readJsonBestEffort(join(geminiDir, "settings.json"));
  const security = settings?.security;
  const auth = security && typeof security === "object" && !Array.isArray(security)
    ? (security as Record<string, unknown>).auth
    : undefined;
  const authType = auth && typeof auth === "object" && !Array.isArray(auth)
    && typeof (auth as Record<string, unknown>).selectedType === "string"
    ? ((auth as Record<string, unknown>).selectedType as string).trim()
    : undefined;

  const modelContextWindows = new Map<string, number>();
  const cliSettings = await readJsonBestEffort(join(geminiDir, "antigravity-cli", "settings.json"));
  const customModelsConfig = cliSettings?.customModelsConfig;
  const customModels = customModelsConfig && typeof customModelsConfig === "object" && !Array.isArray(customModelsConfig)
    ? (customModelsConfig as Record<string, unknown>).customModels
    : undefined;

  if (customModels && typeof customModels === "object" && !Array.isArray(customModels)) {
    for (const entry of Object.values(customModels as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const modelName = typeof record.modelName === "string" ? record.modelName.trim() : "";
      if (!modelName) continue;

      const modelMatch = MODEL_ID_PATTERN.exec(modelName);
      const rawMaxTokens = record.maxTokens;
      if (modelMatch && typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0) {
        const tokens = Math.floor(rawMaxTokens);
        if (tokens > 0) {
          const previous = modelContextWindows.get(modelMatch[1]!);
          if (previous === undefined || tokens > previous) {
            modelContextWindows.set(modelMatch[1]!, tokens);
          }
        }
      }

      if (!baseUrl) {
        const loopbackMatch = LOOPBACK_GEMINI_API_PATTERN.exec(modelName);
        if (loopbackMatch) {
          baseUrl = `http://${loopbackMatch[1]}${loopbackMatch[2] ? `:${loopbackMatch[2]}` : ""}`;
        }
      }
    }
  }

  const configured = hasApiKey && (Boolean(baseUrl) || authType === "gemini-api-key");
  return { configured, baseUrl, modelContextWindows };
}

export async function resolveLocalAntigravityCli(
  env: NodeJS.ProcessEnv = process.env,
  preferredPath?: string,
): Promise<LocalAntigravityCli | null> {
  const config = await readLocalAntigravityConfig(env);
  if (!config.configured) return null;

  const preferred = preferredPath?.trim();
  if (preferred && (preferred.includes("/") || preferred.includes("\\"))) {
    const candidate = resolve(preferred);
    if (await isExecutableFile(candidate)) {
      return {
        executablePath: candidate,
        baseUrl: config.baseUrl,
        modelContextWindows: config.modelContextWindows,
      };
    }
  }

  const binaryNames = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const directories = resolveSearchPath(env)
    .split(delimiter)
    .map((part) => part.trim().replace(/^"|"$/gu, ""))
    .filter(Boolean);

  for (const directory of directories) {
    for (const name of binaryNames) {
      const candidate = resolve(directory, name);
      if (await isExecutableFile(candidate)) {
        return {
          executablePath: candidate,
          baseUrl: config.baseUrl,
          modelContextWindows: config.modelContextWindows,
        };
      }
    }
  }
  return null;
}

/** Deterministic relative `--app-data-dir` segments for a local-cli thread or probe, keeping concurrent ACP processes
 * from sharing `~/.gemini/antigravity-cli` (where Antigravity CLI 1.5.x resumes other live processes' conversations). */
export function antigravityLocalAppDataSegments(scope?: string): readonly string[] {
  const key = scope?.trim()
    ? createHash("sha256").update(scope.trim()).digest("hex").slice(0, 24)
    : "probe";
  return [ANTIGRAVITY_APP_DATA_DIR, "local-threads", key];
}

/** Local Antigravity CLI (`agy acp`) isolates its state per thread/probe under the profile directory so concurrent
 * ACP processes never share `~/.gemini/antigravity-cli/conversation_summaries.db` and auto-resume each other's active turns. */
export function antigravityLocalLaunchArgs(profileDirectory: string, appDataDir: string = ANTIGRAVITY_APP_DATA_DIR): string[] {
  return ["acp", "--gemini-dir", profileDirectory, "--app-data-dir", appDataDir];
}

/** Security: only used to hydrate the child ACP spawn environment when `~/.gemini/.env` holds the user's local-cli
 * credentials; never persisted into profile files or returned to callers outside the child env. */
function parseLocalGeminiDotEnv(source: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (key !== "GEMINI_API_KEY" && key !== "GOOGLE_GEMINI_BASE_URL" && key !== "AGY_RAVEN_BASE_URL") continue;
    const unquoted = unquoteEnvValue(rawValue!).trim();
    if (unquoted) values[key] = unquoted;
  }
  return values;
}

/** Prepares the per-thread/probe isolated `--app-data-dir` for local-cli, copying `~/.gemini/antigravity-cli/settings.json`
 * and hydrating missing GEMINI_API_KEY / base-URL variables from `~/.gemini/.env` into the child env. */
export async function prepareLocalAntigravityScope(input: {
  profileDirectory: string;
  baseEnv: NodeJS.ProcessEnv;
  environment: NodeJS.ProcessEnv;
  scope?: string;
}): Promise<string> {
  const segments = antigravityLocalAppDataSegments(input.scope);
  const appDataDir = segments.join("/");
  const scopedDir = await ensurePrivateDirectory(input.profileDirectory, segments);
  // Pre-create `conversations/` so turn-1 outcome checks can prove the directory before the CLI writes `<sessionId>.db`.
  await ensurePrivateDirectory(scopedDir, ["conversations"]);
  const home = input.baseEnv.HOME || input.baseEnv.USERPROFILE || homedir();
  const userGeminiDir = join(home, ".gemini");
  if (!input.environment.GEMINI_API_KEY?.trim() || (!input.environment.GOOGLE_GEMINI_BASE_URL?.trim() && !input.environment.AGY_RAVEN_BASE_URL?.trim())) {
    const rawDotEnv = await readSmallRegularFile(join(userGeminiDir, ".env"));
    if (rawDotEnv !== null) {
      const dotEnvValues = parseLocalGeminiDotEnv(rawDotEnv);
      for (const [key, value] of Object.entries(dotEnvValues)) {
        if (!input.environment[key]?.trim()) input.environment[key] = value;
      }
    }
  }
  const userCliSettings = await readSmallRegularFile(join(userGeminiDir, "antigravity-cli", "settings.json"));
  if (userCliSettings !== null) {
    let validObject = false;
    try {
      const parsed = JSON.parse(userCliSettings) as unknown;
      validObject = Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    } catch {}
    if (validObject) {
      const targetPath = join(scopedDir, "settings.json");
      const existing = await readSmallRegularFile(targetPath);
      if (existing !== userCliSettings) {
        writeFileAtomic(targetPath, userCliSettings, { mode: 0o600 });
      }
    }
  }
  return appDataDir;
}

/** Removes an ephemeral one-shot local-cli scope directory (for example memory-text runs) once its child process exits. */
export async function cleanupLocalAntigravityScope(profileDirectory: string, scope: string): Promise<void> {
  const trimmed = scope.trim();
  if (!trimmed) return;
  const scopedDir = join(profileDirectory, ...antigravityLocalAppDataSegments(trimmed));
  await rm(scopedDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => undefined);
}
