import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { redactSecretsInText } from "../../shared/redact.ts";
import { isSecretName } from "../redact.ts";
import { appFailure } from "./validation.ts";

export const SIGNPOST_MINI_APP_SLUG = "signpost";
export const SIGNPOST_DEFAULT_LOCAL_DIR = join(homedir(), "workspace", "signpost-local");
export const SIGNPOST_CONSOLE_BASE_URL = "http://127.0.0.1:4389";
export const SIGNPOST_DASHBOARD_SCHEMA = "main";
export const SIGNPOST_DASHBOARD_TABLE = "signpost_dashboard_v1";

export const SIGNPOST_DASHBOARD_COLUMNS = [
  "row_key",
  "platform",
  "account_no",
  "connection",
  "health",
  "renewal",
  "checked_at",
  "success_at",
  "pending",
  "waiting",
  "running",
  "unknown_result",
  "completed",
  "alerts",
  "next_expiry",
  "source_state",
  "snapshot_at",
] as const;

export const NUMERIC_DASHBOARD_COLUMNS = new Set<string>([
  "pending",
  "waiting",
  "running",
  "unknown_result",
  "completed",
  "alerts",
]);

const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONNECTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;
const NOTIFICATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;
const SAFE_SHORT_TEXT_RE = /^(?!-)[^\r\n\0]{1,160}$/;
const SAFE_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SAFE_SUBJECT_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{2,159}$/;
const CONSOLE_PATH_RE = /^(?:\/|\/approve\/[A-Za-z0-9_-]{4,128})$/;

const FORBIDDEN_KEY_RE = /(cookie|password|passwd|secret|token|authorization|apikey|api_key|otp|verify_code|qr_code|private_key|session_id|credential)/i;
const CREDENTIAL_VALUE_RE = /(^\s*bearer\s+\S+|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bsk-[A-Za-z0-9_-]{16,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|;\s*(?:sessionid|sid|auth_token|a1|web_session)=)/i;
const EMAIL_RE = /\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export interface SignpostDashboardRow {
  row_key: string;
  platform: string;
  account_no: string;
  connection: string;
  health: string;
  renewal: string;
  checked_at: string;
  success_at: string;
  pending: number;
  waiting: number;
  running: number;
  unknown_result: number;
  completed: number;
  alerts: number;
  next_expiry: string;
  source_state: string;
  snapshot_at: string;
}

export interface SignpostConnectionSummary {
  id: string;
  platformId: string;
  accountNo: number;
  connectionState: string;
  healthStatus: string;
  adapterId: string;
  renewalState: string;
  autoRenewEnabled: boolean;
}

export interface SignpostPendingTaskSummary {
  id: string;
  platformId: string;
  connectionId: string | null;
  accountNo: number | null;
  status: string;
  expiresAt: string | null;
  approvalUrl: string;
}

export interface SignpostNotificationSummary {
  id: string;
  platformId: string;
  connectionId: string | null;
  accountSlot: string | null;
  status: string;
  title: string;
  nextStep: string | null;
  occurredCount: number;
  affectedTaskCount: number;
  updatedAt: string | null;
}

export interface SignpostServiceStatus {
  online: boolean;
  baseUrl: typeof SIGNPOST_CONSOLE_BASE_URL;
  mode: "local";
  source: "online" | "offline" | "uninitialized";
  updatedAt: string;
  connectionCount: number;
  taskCount: number;
  openAlertCount: number;
}

export interface SignpostSnapshot {
  rows: SignpostDashboardRow[];
  connections: SignpostConnectionSummary[];
  service: SignpostServiceStatus;
  pendingTasks: SignpostPendingTaskSummary[];
  openNotifications: SignpostNotificationSummary[];
}

export interface SignpostCliProbeEntry {
  platform: "github" | "microsoft" | "google";
  cli: "gh" | "az" | "gcloud";
  installed: boolean;
  authenticated: boolean;
  hint: string;
  durationMs: number;
}

export interface SignpostCommandResult {
  ok: boolean;
  code: number | string;
  stdout: string;
  stderr: string;
  killed?: boolean;
}

export interface SignpostBridgeRunner {
  execFile(command: string, args: string[], options?: { timeoutMs?: number; cwd?: string }): Promise<SignpostCommandResult>;
  spawnDetachedServe(cliPath: string, cwd: string): void;
  probeConsoleOverview(baseUrl: string, timeoutMs?: number): Promise<{ online: boolean; data?: Record<string, unknown> }>;
  openBrowserUrl(url: string): Promise<{ opened: boolean; launcher?: string }>;
  sleep(ms: number): Promise<void>;
}

const syncOpSchema = z.object({ op: z.literal("sync") }).strict();

const checkOpSchema = z.object({
  op: z.literal("check"),
  connectionId: z.string().regex(CONNECTION_ID_RE).optional(),
  platform: z.string().regex(PLATFORM_ID_RE).optional(),
  accountNo: z.coerce.number().int().min(1).max(9999).optional(),
  mode: z.enum(["check", "auto", "renew"]).optional(),
}).strict();

const probeLocalCliOpSchema = z.object({
  op: z.literal("probe-local-cli"),
  platform: z.enum(["github", "microsoft", "google", "all"]).optional(),
}).strict();

const connectOpSchema = z.object({
  op: z.literal("connect"),
  platform: z.string().regex(PLATFORM_ID_RE),
  adapter: z.enum(["github-gh", "official-client", "manual"]),
  label: z.string().regex(SAFE_SHORT_TEXT_RE).optional(),
  expectedLogin: z.string().regex(SAFE_LOGIN_RE).optional(),
  testRepo: z.string().regex(SAFE_REPO_RE).optional(),
  clientKind: z.enum(["az", "gcloud"]).optional(),
  expectedAccount: z.string().regex(SAFE_LOGIN_RE).optional(),
  readonlyProbe: z.enum(["none", "arm-subscription", "graph-me", "gcp-project"]).optional(),
  subscriptionId: z.string().regex(/^[A-Za-z0-9._-]{2,128}$/).optional(),
  projectId: z.string().regex(/^[A-Za-z0-9._:-]{2,128}$/).optional(),
  org: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).optional(),
  autoRenew: z.boolean().optional(),
  renewLeadSeconds: z.number().int().min(60).max(86_400).optional(),
  subject: z.string().regex(SAFE_SUBJECT_RE).optional(),
}).strict();

const disableOpSchema = z.object({
  op: z.literal("disable"),
  connectionId: z.string().regex(CONNECTION_ID_RE).optional(),
  platform: z.string().regex(PLATFORM_ID_RE).optional(),
  accountNo: z.coerce.number().int().min(1).max(9999).optional(),
  note: z.string().regex(SAFE_SHORT_TEXT_RE).optional(),
}).strict();

const removeOpSchema = z.object({
  op: z.literal("remove"),
  connectionId: z.string().regex(CONNECTION_ID_RE).optional(),
  platform: z.string().regex(PLATFORM_ID_RE).optional(),
  accountNo: z.coerce.number().int().min(1).max(9999).optional(),
  note: z.string().regex(SAFE_SHORT_TEXT_RE).optional(),
}).strict();

const dismissNotificationOpSchema = z.object({
  op: z.literal("dismiss-notification"),
  notificationId: z.string().regex(NOTIFICATION_ID_RE),
}).strict();

const ensureConsoleOpSchema = z.object({
  op: z.literal("ensure-console"),
  openBrowser: z.boolean().optional(),
  path: z.string().regex(CONSOLE_PATH_RE).optional(),
}).strict();

const signpostPostSchema = z.discriminatedUnion("op", [
  syncOpSchema,
  checkOpSchema,
  probeLocalCliOpSchema,
  connectOpSchema,
  disableOpSchema,
  removeOpSchema,
  dismissNotificationOpSchema,
  ensureConsoleOpSchema,
]);

export type SignpostPostRequest = z.infer<typeof signpostPostSchema>;

function assertNoSensitivePayload(value: unknown, prefix = "", depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (CREDENTIAL_VALUE_RE.test(value)) {
      throw appFailure(400, "Refused sensitive credential value in Signpost request.", "signpost_secret_forbidden");
    }
    return;
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitivePayload(item, `${prefix}[${index}]`, depth + 1));
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_RE.test(key) || isSecretName(key)) {
      throw appFailure(
        400,
        `Refused forbidden sensitive field "${prefix ? `${prefix}.${key}` : key}".`,
        "signpost_secret_forbidden",
      );
    }
    assertNoSensitivePayload(entry, prefix ? `${prefix}.${key}` : key, depth + 1);
  }
}

export function parseSignpostPostRequest(raw: unknown): SignpostPostRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw appFailure(400, "Signpost request body must be a JSON object.", "signpost_invalid_request");
  }
  assertNoSensitivePayload(raw);
  const parsed = signpostPostSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw appFailure(400, `Invalid Signpost request (${where}${issue?.message ?? "validation failed"}).`, "signpost_invalid_request");
  }
  const req = parsed.data;
  if ((req.op === "check" || req.op === "disable" || req.op === "remove") && !req.connectionId && !req.platform) {
    throw appFailure(400, `Operation "${req.op}" requires connectionId or platform.`, "signpost_missing_target");
  }
  if (req.op === "connect" && req.adapter === "official-client" && !req.clientKind) {
    if (req.platform !== "microsoft" && req.platform !== "google") {
      throw appFailure(400, "official-client adapter requires clientKind (az or gcloud).", "signpost_invalid_request");
    }
  }
  return req;
}

function maskEmail(text: string): string {
  return text.replace(EMAIL_RE, (_full, local: string, domain: string) => {
    const head = local.length <= 2 ? `${local[0] ?? "*"}*` : `${local.slice(0, 2)}***`;
    return `${head}@${domain}`;
  });
}

export function sanitizeSignpostHint(raw: string, maxChars = 180): string {
  const singleLine = maskEmail(redactSecretsInText(String(raw ?? "")))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!singleLine) return "";
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 1)}…` : singleLine;
}

export function parseDashboardTsv(tsv: string): SignpostDashboardRow[] {
  const lines = String(tsv ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.length > 0);
  if (lines.length === 0) return [];
  const header = lines[0]!.split("\t").map((col) => col.trim());
  if (header.length !== SIGNPOST_DASHBOARD_COLUMNS.length
      || SIGNPOST_DASHBOARD_COLUMNS.some((col, index) => header[index] !== col)) {
    throw appFailure(502, "Signpost dashboard TSV header did not match the 17-column contract.", "signpost_tsv_invalid");
  }
  const rows: SignpostDashboardRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    if (cells.length !== SIGNPOST_DASHBOARD_COLUMNS.length) {
      throw appFailure(502, "Signpost dashboard TSV row column count mismatch.", "signpost_tsv_invalid");
    }
    const entry: Record<string, string | number> = {};
    for (let i = 0; i < SIGNPOST_DASHBOARD_COLUMNS.length; i++) {
      const col = SIGNPOST_DASHBOARD_COLUMNS[i]!;
      const value = cells[i] ?? "";
      if (NUMERIC_DASHBOARD_COLUMNS.has(col)) {
        const parsed = Number(value);
        entry[col] = Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
      } else {
        entry[col] = value;
      }
    }
    rows.push(entry as unknown as SignpostDashboardRow);
  }
  return rows;
}

export function parseJsonOutput(raw: string): Record<string, unknown> | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function sanitizeConnection(raw: unknown): SignpostConnectionSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || typeof item.platformId !== "string") return null;
  const state = typeof item.connectionState === "string" ? item.connectionState : "unknown";
  if (state === "removed") return null;
  const accountNo = Number(item.accountNo);
  return {
    id: item.id,
    platformId: item.platformId,
    accountNo: Number.isInteger(accountNo) && accountNo > 0 ? accountNo : 0,
    connectionState: state,
    healthStatus: typeof item.healthStatus === "string" ? item.healthStatus : "unchecked",
    adapterId: typeof item.adapterId === "string" ? item.adapterId : "manual",
    renewalState: typeof item.renewalState === "string" ? item.renewalState : "unsupported",
    autoRenewEnabled: item.autoRenewEnabled === true,
  };
}

export function sanitizePendingTask(raw: unknown): SignpostPendingTaskSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(item.id)) return null;
  const accountNo = item.accountNo === null || item.accountNo === undefined ? null : Number(item.accountNo);
  return {
    id: item.id,
    platformId: typeof item.platformId === "string" ? item.platformId : "",
    connectionId: typeof item.connectionId === "string" ? item.connectionId : null,
    accountNo: accountNo !== null && Number.isInteger(accountNo) && accountNo > 0 ? accountNo : null,
    status: typeof item.status === "string" ? item.status : "paused_pending_approval",
    expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
    approvalUrl: `${SIGNPOST_CONSOLE_BASE_URL}/approve/${encodeURIComponent(item.id)}`,
  };
}

export function sanitizeNotification(raw: unknown): SignpostNotificationSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string") return null;
  return {
    id: item.id,
    platformId: typeof item.platformId === "string" ? item.platformId : "",
    connectionId: typeof item.connectionId === "string" ? item.connectionId : null,
    accountSlot: typeof item.accountSlot === "string" ? item.accountSlot : null,
    status: typeof item.status === "string" ? item.status : "open",
    title: sanitizeSignpostHint(typeof item.title === "string" ? item.title : "", 160),
    nextStep: typeof item.nextStep === "string" ? sanitizeSignpostHint(item.nextStep, 200) : null,
    occurredCount: Number.isFinite(Number(item.occurredCount)) ? Math.max(0, Math.trunc(Number(item.occurredCount))) : 1,
    affectedTaskCount: Number.isFinite(Number(item.affectedTaskCount)) ? Math.max(0, Math.trunc(Number(item.affectedTaskCount))) : 0,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
  };
}

export function sanitizeCheckOutcome(parsed: Record<string, unknown>, durationMs: number): Record<string, unknown> {
  const connection = sanitizeConnection(parsed.connection);
  const rawConn = parsed.connection && typeof parsed.connection === "object"
    ? parsed.connection as Record<string, unknown>
    : null;
  const detailSource = typeof parsed.detail === "string"
    ? parsed.detail
    : typeof parsed.note === "string"
      ? parsed.note
      : typeof rawConn?.lastResultNote === "string"
        ? rawConn.lastResultNote
        : "";
  return {
    ok: parsed.ok === true,
    reasonCode: typeof parsed.reasonCode === "string" ? parsed.reasonCode : (parsed.ok === true ? "verified" : "check_failed"),
    detail: sanitizeSignpostHint(detailSource, 240),
    renewed: parsed.renewed === true,
    baselineEstablished: parsed.baselineEstablished === true,
    readOnlyVerified: parsed.readOnlyVerified === true,
    readOnlyProbe: typeof parsed.readOnlyProbe === "string" ? parsed.readOnlyProbe : null,
    readOnlyUnverifiedReason: typeof parsed.readOnlyUnverifiedReason === "string" ? parsed.readOnlyUnverifiedReason : null,
    cacheOnly: parsed.cacheOnly === true,
    durationMs,
    ...(connection ? { connection } : {}),
  };
}
