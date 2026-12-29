/** Authenticated, rate-limited, redacted PWA client crash & pre-crash log ingestion and loopback-only reader. */
import fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { redactSecretsInText } from "../../shared/redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export const PWA_CLIENT_LOG_PATH = "/api/diagnostics/pwa-client-log";
export const PWA_CLIENT_LOG_MAX_BODY_BYTES = 16 * 1024;
export const PWA_CLIENT_LOG_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PWA_CLIENT_LOG_RATE_LIMIT_MAX = 10;
export const PWA_CLIENT_LOG_RATE_LIMIT_WINDOW_MS = 60_000;
export const PWA_CLIENT_LOG_DEFAULT_LIMIT = 50;
export const PWA_CLIENT_LOG_MAX_LIMIT = 200;

const JSON_CONTENT_TYPE = /^application\/json\b/i;
const MAX_ERROR_MESSAGE_CHARS = 500;
const MAX_STACK_LINES = 8;
const MAX_STACK_LINE_CHARS = 240;
const MAX_BOOT_BREADCRUMBS = 5;
const MAX_RECENT_EVENTS = 25;
const MAX_RATE_BUCKETS = 1_024;

export const PWA_CLIENT_LOG_KINDS = [
  "react_error_boundary",
  "window_error",
  "unhandled_rejection",
  "boot_recovery",
  "unclean_exit_recovered",
  "safe_mode_entered",
  "manual_report",
] as const;

export type PwaClientLogKind = (typeof PWA_CLIENT_LOG_KINDS)[number];
const ALLOWED_KINDS = new Set<string>(PWA_CLIENT_LOG_KINDS);

const ALLOWED_EVENT_KINDS = new Set<string>([
  "boot_milestone",
  "api_response",
  "visibility",
  "pagehide",
  "sw_message",
  "reload_attempt",
  "js_error",
  "safe_mode_entered",
  "cache_recovery",
  "boot_watchdog",
  "asset_error",
]);

const ALLOWED_BOOT_PATHS = new Set<string>(["unknown", "cached", "network", "pair"]);
const ALLOWED_BOOT_PHASES = new Set<string>([
  "html_shell_start",
  "main_entry",
  "pwa_config_ready",
  "idb_cache_ready",
  "locale_ready",
  "root_render_called",
  "first_cached_paint",
  "first_live_sse_connected",
  "idb_snapshot_write",
]);

const ALLOWED_DISPLAY_MODES = new Set<string>(["standalone", "browser", "minimal-ui", "fullscreen", "unknown"]);
const ALLOWED_SW_STATES = new Set<string>(["controlled", "uncontrolled", "unsupported", "unknown"]);
const ALLOWED_SOURCES = new Set<string>(["auto", "manual", "boot", "smoke"]);

const EXTRA_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bomb_(?:bridge|sess|pair|dpop)_[A-Za-z0-9_-]{6,}/gi,
  /\b(bearer\s+)([A-Za-z0-9._~+/=-]{6,})/gi,
  /\b(dpop\s+)([A-Za-z0-9._~+/=-]{6,})/gi,
];

export interface SanitizedPwaBootBreadcrumb {
  startedAt: number;
  bootPath: string;
  lastPhase: string;
  detail?: string;
}

export interface SanitizedPwaRecentEvent {
  at: number;
  type: string;
  code?: string;
  status?: number;
  bytes?: number;
  ms?: number;
  count?: number;
}

export interface SanitizedPwaClientLogRecord {
  receivedAt: string;
  sessionId?: string;
  deviceLabel?: string;
  kind: PwaClientLogKind;
  occurredAt: string;
  origin?: string;
  pathname?: string;
  bundle?: string;
  swState?: string;
  displayMode?: string;
  userAgent?: string;
  viewport?: { width: number; height: number; dpr?: number };
  errorName?: string;
  errorMessage?: string;
  crashArea?: string;
  crashComponent?: string;
  stackTop?: string[];
  bootBreadcrumbs?: SanitizedPwaBootBreadcrumb[];
  recentEvents?: SanitizedPwaRecentEvent[];
  source?: string;
}

export interface PwaClientLogRouteDeps {
  live: (auth: RequestAuth) => boolean;
  logFilePath?: string;
  maxFileBytes?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  now?: () => number;
  logSummary?: (line: string) => void;
}

function defaultPlatformLogDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === "darwin") {
    return join(home, "Library", "Logs", "MausBot");
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || env.APPDATA || join(home, "AppData", "Local");
    return join(base, "MausBot", "Logs");
  }
  const userData = env.OMB_USER_DATA;
  if (userData && isAbsolute(userData)) return join(userData, "logs");
  const xdgState = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(xdgState, "MausBot", "logs");
}

export function resolvePwaClientLogPath(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  return join(defaultPlatformLogDir(options.platform, options.env, options.home), "pwa-client-errors.ndjson");
}

function stripControls(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      out += " ";
    } else {
      out += text[i];
    }
  }
  return out;
}

function stripUrlQueryAndHash(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>)]+/gi, (raw) => {
    const cut = raw.search(/[?#]/);
    const base = cut < 0 ? raw : raw.slice(0, cut);
    return base.replace(/^(https?:\/\/)[^/@\s]*@/i, "$1[REDACTED]@");
  });
}

export function redactPwaLogText(raw: string, maxLen: number): string {
  let out = stripControls(raw).replace(/\s+/g, " ").trim();
  if (!out) return "";
  out = stripUrlQueryAndHash(out);
  out = redactSecretsInText(out);
  for (const pattern of EXTRA_TOKEN_PATTERNS) {
    out = out.replace(pattern, (_match, lead?: string) => (lead ? `${lead}[REDACTED]` : "[REDACTED]"));
  }
  if (out.length > maxLen) out = `${out.slice(0, Math.max(0, maxLen - 1))}…`;
  return out;
}

function sanitizeOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.origin.slice(0, 128);
  } catch {
    return undefined;
  }
}

function sanitizePathname(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = stripControls(value).trim();
  if (!trimmed.startsWith("/")) return undefined;
  const cut = trimmed.search(/[?#]/);
  const pathOnly = cut < 0 ? trimmed : trimmed.slice(0, cut);
  return pathOnly.replace(/\s+/g, "").slice(0, 160) || "/";
}

function sanitizeIdentifier(value: unknown, maxLen: number, pattern: RegExp): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = stripControls(value).trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return pattern.test(trimmed) ? trimmed : undefined;
}

function sanitizeOccurredAt(value: unknown, nowMs: number): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const clamped = Math.min(Math.max(value, nowMs - 30 * 86_400_000), nowMs + 5 * 60_000);
    return new Date(clamped).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) {
      const clamped = Math.min(Math.max(parsed, nowMs - 30 * 86_400_000), nowMs + 5 * 60_000);
      return new Date(clamped).toISOString();
    }
  }
  return new Date(nowMs).toISOString();
}

function sanitizeViewport(value: unknown): { width: number; height: number; dpr?: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const width = typeof obj.width === "number" && Number.isFinite(obj.width) ? Math.round(obj.width) : NaN;
  const height = typeof obj.height === "number" && Number.isFinite(obj.height) ? Math.round(obj.height) : NaN;
  if (!(width >= 0 && width <= 16_384 && height >= 0 && height <= 16_384)) return undefined;
  const dprRaw = typeof obj.dpr === "number" && Number.isFinite(obj.dpr) ? Math.round(obj.dpr * 100) / 100 : undefined;
  const dpr = dprRaw !== undefined && dprRaw > 0 && dprRaw <= 16 ? dprRaw : undefined;
  return dpr !== undefined ? { width, height, dpr } : { width, height };
}

function sanitizeStackTop(value: unknown): string[] | undefined {
  const rawLines: string[] = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? value.split(/\r?\n/)
      : [];
  const cleaned: string[] = [];
  for (const line of rawLines) {
    if (cleaned.length >= MAX_STACK_LINES) break;
    const scrubbed = redactPwaLogText(line, MAX_STACK_LINE_CHARS);
    if (scrubbed) cleaned.push(scrubbed);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeBootBreadcrumbs(value: unknown): SanitizedPwaBootBreadcrumb[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SanitizedPwaBootBreadcrumb[] = [];
  for (const item of value.slice(-MAX_BOOT_BREADCRUMBS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) && rec.startedAt > 0
      ? Math.round(rec.startedAt)
      : 0;
    const bootPath = typeof rec.bootPath === "string" && ALLOWED_BOOT_PATHS.has(rec.bootPath) ? rec.bootPath : "unknown";
    const lastPhase = typeof rec.lastPhase === "string" && ALLOWED_BOOT_PHASES.has(rec.lastPhase) ? rec.lastPhase : null;
    if (!startedAt || !lastPhase) continue;
    const detail = sanitizeIdentifier(rec.detail, 48, /^[A-Za-z0-9._:-]+$/);
    out.push(detail ? { startedAt, bootPath, lastPhase, detail } : { startedAt, bootPath, lastPhase });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeRecentEvents(value: unknown): SanitizedPwaRecentEvent[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SanitizedPwaRecentEvent[] = [];
  for (const item of value.slice(-MAX_RECENT_EVENTS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const at = typeof rec.at === "number" && Number.isFinite(rec.at) && rec.at > 0 ? Math.round(rec.at) : 0;
    const type = typeof rec.type === "string" && ALLOWED_EVENT_KINDS.has(rec.type) ? rec.type : null;
    if (!at || !type) continue;
    const entry: SanitizedPwaRecentEvent = { at, type };
    const code = sanitizeIdentifier(rec.code, 64, /^[A-Za-z0-9._:/-]+$/);
    if (code) entry.code = code;
    if (typeof rec.status === "number" && Number.isFinite(rec.status) && rec.status >= 0 && rec.status <= 999) {
      entry.status = Math.round(rec.status);
    }
    if (typeof rec.bytes === "number" && Number.isFinite(rec.bytes) && rec.bytes >= 0 && rec.bytes <= 1_000_000_000) {
      entry.bytes = Math.round(rec.bytes);
    }
    if (typeof rec.ms === "number" && Number.isFinite(rec.ms) && rec.ms >= 0 && rec.ms <= 86_400_000) {
      entry.ms = Math.round(rec.ms * 100) / 100;
    }
    if (typeof rec.count === "number" && Number.isFinite(rec.count) && rec.count >= 0 && rec.count <= 100_000) {
      entry.count = Math.round(rec.count);
    }
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizePwaClientLogPayload(
  raw: unknown,
  auth: RequestAuth,
  nowMs: number,
): SanitizedPwaClientLogRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== "string" || !ALLOWED_KINDS.has(obj.kind)) return null;

  const record: SanitizedPwaClientLogRecord = {
    receivedAt: new Date(nowMs).toISOString(),
    kind: obj.kind as PwaClientLogKind,
    occurredAt: sanitizeOccurredAt(obj.occurredAt, nowMs),
  };

  if (auth.kind === "session") {
    record.sessionId = auth.session.id.slice(0, 64);
    const label = redactPwaLogText(auth.session.label ?? "", 64);
    if (label) record.deviceLabel = label;
  } else if (auth.companionDevice) {
    record.sessionId = `companion:${auth.companionDevice.slice(0, 48)}`;
  }

  const origin = sanitizeOrigin(obj.origin);
  if (origin) record.origin = origin;
  const pathname = sanitizePathname(obj.pathname);
  if (pathname) record.pathname = pathname;
  const bundle = sanitizeIdentifier(obj.bundle, 128, /^[A-Za-z0-9._/-]+$/);
  if (bundle) record.bundle = bundle;
  if (typeof obj.swState === "string" && ALLOWED_SW_STATES.has(obj.swState)) record.swState = obj.swState;
  if (typeof obj.displayMode === "string" && ALLOWED_DISPLAY_MODES.has(obj.displayMode)) record.displayMode = obj.displayMode;
  if (typeof obj.userAgent === "string") {
    const ua = redactPwaLogText(obj.userAgent, 220);
    if (ua) record.userAgent = ua;
  }
  const viewport = sanitizeViewport(obj.viewport);
  if (viewport) record.viewport = viewport;
  const errorName = sanitizeIdentifier(obj.errorName, 64, /^[A-Za-z_$][\w$.-]{0,63}$/);
  if (errorName) record.errorName = errorName;
  if (typeof obj.errorMessage === "string") {
    const msg = redactPwaLogText(obj.errorMessage, MAX_ERROR_MESSAGE_CHARS);
    if (msg) record.errorMessage = msg;
  }
  const crashArea = sanitizeIdentifier(obj.crashArea, 48, /^[A-Za-z0-9_.-]+$/);
  if (crashArea) record.crashArea = crashArea;
  const crashComponent = sanitizeIdentifier(obj.crashComponent, 48, /^[A-Za-z_$][\w$.]{0,47}$/);
  if (crashComponent) record.crashComponent = crashComponent;
  const stackTop = sanitizeStackTop(obj.stackTop);
  if (stackTop) record.stackTop = stackTop;
  const bootBreadcrumbs = sanitizeBootBreadcrumbs(obj.bootBreadcrumbs);
  if (bootBreadcrumbs) record.bootBreadcrumbs = bootBreadcrumbs;
  const recentEvents = sanitizeRecentEvents(obj.recentEvents);
  if (recentEvents) record.recentEvents = recentEvents;
  if (typeof obj.source === "string" && ALLOWED_SOURCES.has(obj.source)) record.source = obj.source;

  return record;
}

const BENIGN_CHMOD_CODES = new Set(["ENOENT", "EPERM", "EROFS"]);
const BENIGN_CLOSE_CODES = new Set(["EBADF", "ENOENT"]);

function formatIoWarning(action: "chmod" | "close", error: unknown): string {
  const code = typeof (error as NodeJS.ErrnoException)?.code === "string"
    ? (error as NodeJS.ErrnoException).code
    : "UNKNOWN";
  return `[pwa-client-log] ${action} failed code=${code}`;
}

function chmodRotatedLogQuietly(rotatedPath: string, onWarn?: (line: string) => void): void {
  try {
    fs.chmodSync(rotatedPath, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (typeof code === "string" && BENIGN_CHMOD_CODES.has(code)) return;
    (onWarn ?? ((line: string) => console.warn(line)))(formatIoWarning("chmod", error));
  }
}

function closeLogHandleQuietly(handle: number, onWarn?: (line: string) => void): void {
  try {
    fs.closeSync(handle);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (typeof code === "string" && BENIGN_CLOSE_CODES.has(code)) return;
    (onWarn ?? ((line: string) => console.warn(line)))(formatIoWarning("close", error));
  }
}

/** Appends one NDJSON line with symlink/hardlink checks, `0o600` permissions, and size rotation at `maxBytes`. */
export function appendPwaClientLogRecord(
  filePath: string,
  maxBytes: number,
  record: SanitizedPwaClientLogRecord,
  onWarn?: (line: string) => void,
): void {
  const line = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  fs.mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const win = process.platform === "win32";
  const openFlags = fs.constants.O_WRONLY | (win ? 0 : fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);

  const rotateIfNeeded = (): void => {
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.nlink !== 1) return;
      if (stat.size + line.length <= maxBytes) return;
      const rotated = `${filePath}.1`;
      try {
        const rotStat = fs.lstatSync(rotated);
        if (!rotStat.isFile() || rotStat.nlink !== 1) fs.rmSync(rotated, { force: true });
      } catch {
        // Absent rotated file is normal.
      }
      fs.renameSync(filePath, rotated);
      if (!win) chmodRotatedLogQuietly(rotated, onWarn);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  };

  rotateIfNeeded();

  let handle: number | null = null;
  try {
    let before: fs.Stats | null = null;
    try {
      before = fs.lstatSync(filePath);
      if (!before.isFile() || before.nlink !== 1) throw new Error("refusing non-regular log target");
      handle = fs.openSync(filePath, openFlags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      handle = fs.openSync(filePath, openFlags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    }
    const stats = fs.fstatSync(handle);
    if (!stats.isFile() || stats.nlink !== 1) throw new Error("refusing non-regular log target");
    if (before && (before.dev !== stats.dev || before.ino !== stats.ino)) {
      throw new Error("log target changed during open");
    }
    if (!win) fs.fchmodSync(handle, 0o600);
    fs.writeSync(handle, line, 0, line.length, win ? stats.size : null);
  } finally {
    if (handle !== null) closeLogHandleQuietly(handle, onWarn);
  }
}

export function readPwaClientLogTail(
  filePath: string,
  limit: number,
  onWarn?: (line: string) => void,
): SanitizedPwaClientLogRecord[] {
  const safeLimit = Math.max(1, Math.min(PWA_CLIENT_LOG_MAX_LIMIT, Math.floor(limit)));
  let handle: number | null = null;
  try {
    const before = fs.lstatSync(filePath);
    if (!before.isFile() || before.nlink !== 1) return [];
    const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW);
    handle = fs.openSync(filePath, flags);
    const after = fs.fstatSync(handle);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) return [];
    const maxBytes = 512 * 1024;
    const start = Math.max(0, after.size - maxBytes);
    const buf = Buffer.alloc(after.size - start);
    fs.readSync(handle, buf, 0, buf.length, start);
    let text = buf.toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl < 0 ? "" : text.slice(nl + 1);
    }
    const out: SanitizedPwaClientLogRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SanitizedPwaClientLogRecord;
        if (parsed && typeof parsed === "object" && typeof parsed.kind === "string") out.push(parsed);
      } catch {
        // Ignore partial or corrupted lines.
      }
    }
    return out.slice(-safeLimit);
  } catch {
    return [];
  } finally {
    if (handle !== null) closeLogHandleQuietly(handle, onWarn);
  }
}

function rateLimitKey(auth: RequestAuth): string {
  if (auth.kind === "session") return `session:${auth.session.id}`;
  if (auth.companionDevice) return `companion:${auth.companionDevice}`;
  return "loopback:owner";
}

function isLocalAdminRead(auth: RequestAuth): boolean {
  return auth.kind === "loopback" && auth.trust !== "service" && auth.companionDevice === undefined && auth.scopes.includes("admin");
}

function formatSummaryLine(record: SanitizedPwaClientLogRecord): string {
  const origin = record.origin ?? "-";
  const bundle = record.bundle ?? "-";
  const area = record.crashArea ?? record.pathname ?? "-";
  const msg = (record.errorMessage ?? record.errorName ?? "-").slice(0, 140);
  return `[pwa-client-log] kind=${record.kind} origin=${origin} bundle=${bundle} area=${area} msg=${msg}`;
}

export function createPwaClientLogRoutes(deps: PwaClientLogRouteDeps): RouteHandler {
  const filePath = deps.logFilePath ?? resolvePwaClientLogPath();
  const maxFileBytes = deps.maxFileBytes ?? PWA_CLIENT_LOG_MAX_FILE_BYTES;
  const maxRequests = deps.rateLimitMax ?? PWA_CLIENT_LOG_RATE_LIMIT_MAX;
  const windowMs = deps.rateLimitWindowMs ?? PWA_CLIENT_LOG_RATE_LIMIT_WINDOW_MS;
  const now = deps.now ?? Date.now;
  const logSummary = deps.logSummary ?? ((line: string) => console.warn(line));
  const buckets = new Map<string, number[]>();

  function consumeRateLimit(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const cutoff = nowMs - windowMs;
    const prev = buckets.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);
    if (active.length >= maxRequests) {
      buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    active.push(nowMs);
    buckets.set(key, active);
    if (buckets.size > MAX_RATE_BUCKETS) {
      for (const [bucketKey, stamps] of buckets) {
        if (stamps.every((ts) => ts <= cutoff)) buckets.delete(bucketKey);
        if (buckets.size <= MAX_RATE_BUCKETS) break;
      }
    }
    return { allowed: true };
  }

  return async ({ req, res, url, path, method, auth, json, readBody }: RouteContext): Promise<typeof PASS | void> => {
    if (path !== PWA_CLIENT_LOG_PATH) return PASS;
    res.setHeader("Cache-Control", "no-store");

    if (method === "GET") {
      if (!isLocalAdminRead(auth)) {
        return json(res, 403, { error: "Loopback admin access required" });
      }
      const rawLimit = Number(url.searchParams.get("limit") ?? PWA_CLIENT_LOG_DEFAULT_LIMIT);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : PWA_CLIENT_LOG_DEFAULT_LIMIT;
      const entries = readPwaClientLogTail(filePath, limit, logSummary);
      return json(res, 200, { entries, logPath: filePath });
    }

    if (method !== "POST") {
      return json(res, 405, { error: "Method not allowed" });
    }

    if (auth.kind === "loopback" && auth.trust === "service") {
      return json(res, 403, { error: "Authenticated client session required" });
    }
    if (!deps.live(auth)) {
      return json(res, 401, { error: "Session expired" });
    }
    if (!JSON_CONTENT_TYPE.test(String(req.headers["content-type"] ?? ""))) {
      return json(res, 415, { error: "JSON required" });
    }

    const nowMs = now();
    const limitResult = consumeRateLimit(rateLimitKey(auth), nowMs);
    if (!limitResult.allowed) {
      res.setHeader("Retry-After", String(limitResult.retryAfterSec));
      return json(res, 429, { error: "Too many client log reports", retryAfterSec: limitResult.retryAfterSec });
    }

    let rawBody: unknown;
    try {
      rawBody = await readBody(req, PWA_CLIENT_LOG_MAX_BODY_BYTES);
    } catch (error) {
      const status = (error as { status?: unknown })?.status === 413 ? 413 : 400;
      return json(res, status, { error: status === 413 ? "Request body too large" : "Invalid JSON body" });
    }

    if (!deps.live(auth)) {
      return json(res, 401, { error: "Session expired" });
    }

    const record = sanitizePwaClientLogPayload(rawBody, auth, nowMs);
    if (!record) {
      return json(res, 400, { error: "Invalid client log payload" });
    }

    try {
      appendPwaClientLogRecord(filePath, maxFileBytes, record, logSummary);
    } catch {
      return json(res, 500, { error: "Failed to persist client log" });
    }

    logSummary(formatSummaryLine(record));
    return json(res, 202, { ok: true, receivedAt: record.receivedAt });
  };
}
