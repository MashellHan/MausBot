// Progress-aware idle timeout + hard total cap for MCP JSON-RPC tool calls,
// so active long-running tools renew their idle budget on matching notifications/progress
// frames while runaway progress floods are bounded by a hard total deadline.

export const MAX_MCP_CALL_TIMEOUT_MS = 60 * 60_000;
/** Extra matched progress frames tolerated per session beyond the static RPC frame budget. */
export const MAX_MCP_PROGRESS_FRAMES = 50_000;

export type ProgressToken = string | number;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalized map key distinguishing string vs finite number JSON-RPC ids/tokens. */
export function rpcIdKey(value: unknown): string | undefined {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
    ? `${typeof value}:${value}`
    : undefined;
}

/** Valid MCP progressToken (non-empty string or finite number). */
export function readProgressToken(value: unknown): ProgressToken | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return undefined;
}

/** Extracts `params.progressToken` from a `notifications/progress` JSON-RPC frame, if valid. */
export function progressNotificationToken(message: Record<string, unknown>): ProgressToken | undefined {
  if (message.method !== "notifications/progress" || !isRecord(message.params)) return undefined;
  return readProgressToken(message.params.progressToken);
}

/** Extracts `params.requestId` key from a `notifications/cancelled` JSON-RPC frame, if valid. */
export function cancelledRequestIdKey(message: Record<string, unknown>): string | undefined {
  if (message.method !== "notifications/cancelled" || !isRecord(message.params)) return undefined;
  return rpcIdKey(message.params.requestId);
}

/** Ensures a `tools/call` params object carries `_meta.progressToken`, returning the active token. */
export function withCallProgressToken(
  params: unknown,
  fallbackToken: string,
): { params: unknown; token: ProgressToken } {
  const base = isRecord(params) ? params : {};
  const meta = isRecord(base._meta) ? base._meta : undefined;
  const existing = meta ? readProgressToken(meta.progressToken) : undefined;
  if (existing !== undefined) return { params, token: existing };
  return {
    params: { ...base, _meta: { ...meta, progressToken: fallbackToken } },
    token: fallbackToken,
  };
}

/** Hard total cap for a progress-renewed MCP call: 3x the idle timeout, bounded by MAX_MCP_CALL_TIMEOUT_MS (or at least timeoutMs). */
export function defaultMaxTotalTimeoutMs(timeoutMs: number): number {
  const safe = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1;
  return Math.max(safe, Math.min(safe * 3, MAX_MCP_CALL_TIMEOUT_MS));
}

export interface ProgressTimeoutHandle {
  /** Resets the idle deadline when matching progress arrives, still bounded by the total cap. */
  touch(): void;
  clear(): void;
}

/** Runs an idle timeout that resets on `touch()` while enforcing a non-renewable `maxTotalTimeoutMs` ceiling. */
export function createProgressTimeout(
  idleMs: number,
  maxTotalMs: number | undefined,
  onTimeout: (kind: "idle" | "total") => void,
): ProgressTimeoutHandle {
  let cleared = false;
  let idleTimer: NodeJS.Timeout | undefined;
  let totalTimer: NodeJS.Timeout | undefined;
  const effectiveTotal = maxTotalMs !== undefined && Number.isFinite(maxTotalMs) && maxTotalMs > 0
    ? maxTotalMs
    : undefined;
  const effectiveIdle = effectiveTotal !== undefined ? Math.min(idleMs, effectiveTotal) : idleMs;
  const clear = () => {
    cleared = true;
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    idleTimer = undefined;
    totalTimer = undefined;
  };
  const fire = (kind: "idle" | "total") => {
    if (cleared) return;
    clear();
    onTimeout(kind);
  };
  const armIdle = () => {
    if (cleared) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => fire("idle"), effectiveIdle);
    idleTimer.unref?.();
  };
  armIdle();
  if (effectiveTotal !== undefined) {
    totalTimer = setTimeout(() => fire("total"), effectiveTotal);
    totalTimer.unref?.();
  }
  return { touch: armIdle, clear };
}
