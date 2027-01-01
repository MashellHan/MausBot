// PWA client crash & pre-crash log queue, dirty-boot sentinel, safe-mode telemetry,
// throttled global error hooks, and pairing-preserving local cache recovery.
import { redactSecretsInText } from "../../shared/redact";
import { OMB_PWA_DB_NAME, whenPwaStorageIdle } from "./pwa-auth-store";
import { clearAllPwaLastPlacesSync, clearPwaMemoryCaches } from "./pwa-cache";
import { getPwaAuth, isElectronDesktop, remoteFetch } from "./pwa-transport";
import { readPwaBootBreadcrumbs, type PwaBootBreadcrumb } from "./pwa-perf";
import { clearPwaBootRecoveryLocks, clearPwaShellCaches } from "./stale-module-recovery";
import { resetPwaServiceWorkersForRecovery } from "./pwa-sw";

export const PWA_CLIENT_LOG_ENDPOINT = "/api/diagnostics/pwa-client-log";
export const PWA_BOOT_SENTINEL_KEY = "omb.pwa.boot.sentinel.v1";
export const PWA_CRASH_QUEUE_KEY = "omb.pwa.crash.queue.v1";
export const PWA_CRASH_QUEUE_MAX = 5;
export const PWA_RECENT_EVENTS_MAX = 25;
const GLOBAL_ERROR_THROTTLE_MS = 15_000;
const DIRTY_BOOT_SAFE_MODE_WINDOW_MS = 120_000;
const DIRTY_BOOT_SAFE_MODE_THRESHOLD = 2;
const IDB_DELETE_TIMEOUT_MS = 3_000;

export type PwaClientLogKind =
  | "react_error_boundary"
  | "window_error"
  | "unhandled_rejection"
  | "boot_recovery"
  | "unclean_exit_recovered"
  | "safe_mode_entered"
  | "manual_report";

export type PwaClientLogEventType =
  | "boot_milestone"
  | "api_response"
  | "visibility"
  | "pagehide"
  | "sw_message"
  | "reload_attempt"
  | "js_error"
  | "safe_mode_entered"
  | "cache_recovery"
  | "boot_watchdog"
  | "asset_error";

export interface PwaClientLogEvent {
  at: number;
  type: PwaClientLogEventType;
  code?: string;
  status?: number;
  bytes?: number;
  ms?: number;
  count?: number;
}

export interface PwaBootSentinel {
  bootId: string;
  origin?: string;
  bundle?: string;
  startedAt: number;
  updatedAt: number;
  mountedAt?: number;
  cleanExitAt?: number;
  phase: string;
  status: "dirty" | "mounted" | "clean";
  reloadCount: number;
  dirtyCount: number;
  dirtySince?: number;
  dirtyWindowStart?: number;
  safeMode?: boolean;
  safeModeEnteredAt?: number;
  reason?: string;
  recentEvents?: PwaClientLogEvent[];
}

export interface PwaClientLogPayload {
  kind: PwaClientLogKind;
  occurredAt: number;
  origin?: string;
  pathname?: string;
  bundle?: string;
  swState?: "controlled" | "uncontrolled" | "unsupported" | "unknown";
  displayMode?: "standalone" | "browser" | "minimal-ui" | "fullscreen" | "unknown";
  userAgent?: string;
  viewport?: { width: number; height: number; dpr?: number };
  errorName?: string;
  errorMessage?: string;
  crashArea?: string;
  crashComponent?: string;
  stackTop?: string[];
  bootBreadcrumbs?: PwaBootBreadcrumb[];
  recentEvents?: PwaClientLogEvent[];
  source?: "auto" | "manual" | "boot" | "smoke";
}

export interface QueuedPwaCrashReport {
  id: string;
  payload: PwaClientLogPayload;
}

export interface PwaCrashLogOptions {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

const recentEventsRing: PwaClientLogEvent[] = [];
let activeBootId: string | null = null;
let flushInFlight: Promise<{ sent: number; remaining: number }> | null = null;
const sentReportIds = new Set<string>();
const inFlightReportIds = new Set<string>();
const globalErrorThrottle = new Map<string, number>();
let bestEffortFailures = 0;

/** Diagnostic hook for tests and telemetry: count of swallowed best-effort browser/storage failures in this module. */
export function pwaCrashLogBestEffortFailureCount(): number {
  return bestEffortFailures;
}

function noteBestEffortFailure(error: unknown): void {
  bestEffortFailures += 1;
  void error;
}

function resolveStorage(explicit?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function stripUrlQueryHash(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>)]+/gi, (raw) => {
    const cut = raw.search(/[?#]/);
    const base = cut < 0 ? raw : raw.slice(0, cut);
    return base.replace(/^(https?:\/\/)[^/@\s]*@/i, "$1[REDACTED]@");
  });
}

function stripControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : text[i];
  }
  return out;
}

function scrubText(raw: unknown, maxLen: number): string | undefined {
  const str = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw);
  const compact = stripControlChars(str).replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  let clean = redactSecretsInText(stripUrlQueryHash(compact));
  clean = clean
    .replace(/\bomb_(?:bridge|sess|pair|dpop)_[A-Za-z0-9_-]{6,}/gi, "[REDACTED]")
    .replace(/\b(bearer|dpop)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
  if (clean.length > maxLen) clean = `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
  return clean;
}

function scrubStackTop(stack: unknown): string[] | undefined {
  if (typeof stack !== "string" || !stack.trim()) return undefined;
  const lines: string[] = [];
  for (const raw of stack.split(/\r?\n/)) {
    if (lines.length >= 8) break;
    const cleaned = scrubText(raw, 220);
    if (cleaned) lines.push(cleaned);
  }
  return lines.length > 0 ? lines : undefined;
}

export function detectCurrentBundleName(): string | undefined {
  try {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return undefined;
    const scripts = document.querySelectorAll('script[type="module"][src]');
    for (const script of scripts) {
      const src = script.getAttribute("src") ?? "";
      const match = /\/assets\/([A-Za-z0-9._-]+\.js)(?:[?#]|$)/.exec(src);
      if (match?.[1]) return `assets/${match[1]}`;
    }
  } catch (error) {
    noteBestEffortFailure(error);
  }
  return undefined;
}

function detectSwState(): PwaClientLogPayload["swState"] {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) {
      return "unsupported";
    }
    return navigator.serviceWorker.controller ? "controlled" : "uncontrolled";
  } catch {
    return "unknown";
  }
}

function detectDisplayMode(): PwaClientLogPayload["displayMode"] {
  try {
    if (typeof navigator !== "undefined" && (navigator as { standalone?: boolean }).standalone === true) {
      return "standalone";
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      if (window.matchMedia("(display-mode: standalone)").matches) return "standalone";
      if (window.matchMedia("(display-mode: fullscreen)").matches) return "fullscreen";
      if (window.matchMedia("(display-mode: minimal-ui)").matches) return "minimal-ui";
      return "browser";
    }
  } catch (error) {
    noteBestEffortFailure(error);
  }
  return "unknown";
}

function readViewport(): { width: number; height: number; dpr?: number } | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    const width = Number(window.innerWidth);
    const height = Number(window.innerHeight);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return undefined;
    const dpr = typeof window.devicePixelRatio === "number" && Number.isFinite(window.devicePixelRatio)
      ? Math.round(window.devicePixelRatio * 100) / 100
      : undefined;
    return dpr && dpr > 0 ? { width: Math.round(width), height: Math.round(height), dpr } : { width: Math.round(width), height: Math.round(height) };
  } catch {
    return undefined;
  }
}

function makeReportId(kind: PwaClientLogKind, occurredAt: number, errorMessage?: string): string {
  const sig = (errorMessage ?? "").slice(0, 48).replace(/[^A-Za-z0-9]/g, "");
  return `${kind}:${Math.floor(occurredAt / 1000)}:${sig || "none"}`;
}

export function readPwaBootSentinel(storage?: Pick<Storage, "getItem"> | null): PwaBootSentinel | null {
  try {
    const ls = resolveStorage(storage as Pick<Storage, "getItem" | "setItem" | "removeItem"> | null | undefined);
    const raw = ls?.getItem(PWA_BOOT_SENTINEL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PwaBootSentinel> | null;
    if (!parsed || typeof parsed !== "object" || typeof parsed.bootId !== "string" || typeof parsed.startedAt !== "number") {
      return null;
    }
    const mountedAt = typeof parsed.mountedAt === "number" && Number.isFinite(parsed.mountedAt) ? parsed.mountedAt : undefined;
    const cleanExitAt = typeof parsed.cleanExitAt === "number" && Number.isFinite(parsed.cleanExitAt) ? parsed.cleanExitAt : undefined;
    const derivedStatus: "dirty" | "mounted" | "clean" =
      parsed.status === "mounted" || parsed.status === "clean" || parsed.status === "dirty"
        ? parsed.status
        : cleanExitAt !== undefined
          ? "clean"
          : mountedAt !== undefined
            ? "mounted"
            : "dirty";
    const dirtySince =
      typeof parsed.dirtySince === "number" && Number.isFinite(parsed.dirtySince)
        ? parsed.dirtySince
        : typeof parsed.dirtyWindowStart === "number" && Number.isFinite(parsed.dirtyWindowStart)
          ? parsed.dirtyWindowStart
          : undefined;
    const dirtyCount =
      typeof parsed.dirtyCount === "number" && Number.isFinite(parsed.dirtyCount) && parsed.dirtyCount >= 0
        ? Math.floor(parsed.dirtyCount)
        : 0;
    return {
      bootId: parsed.bootId,
      origin: typeof parsed.origin === "string" ? parsed.origin : undefined,
      bundle: typeof parsed.bundle === "string" ? parsed.bundle : undefined,
      startedAt: parsed.startedAt,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : parsed.startedAt,
      ...(mountedAt !== undefined ? { mountedAt } : {}),
      ...(cleanExitAt !== undefined ? { cleanExitAt } : {}),
      phase: typeof parsed.phase === "string" ? parsed.phase : "boot",
      status: derivedStatus,
      reloadCount: typeof parsed.reloadCount === "number" && Number.isFinite(parsed.reloadCount) ? parsed.reloadCount : 0,
      dirtyCount,
      ...(dirtySince !== undefined ? { dirtySince, dirtyWindowStart: dirtySince } : {}),
      ...(parsed.safeMode === true ? { safeMode: true } : {}),
      ...(typeof parsed.safeModeEnteredAt === "number" && Number.isFinite(parsed.safeModeEnteredAt) ? { safeModeEnteredAt: parsed.safeModeEnteredAt } : {}),
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      ...(Array.isArray(parsed.recentEvents) ? { recentEvents: parsed.recentEvents.slice(-PWA_RECENT_EVENTS_MAX) } : {}),
    };
  } catch {
    return null;
  }
}

function writePwaBootSentinel(sentinel: PwaBootSentinel, storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null): void {
  try {
    const ls = resolveStorage(storage);
    ls?.setItem(PWA_BOOT_SENTINEL_KEY, JSON.stringify(sentinel));
  } catch (error) {
    noteBestEffortFailure(error);
  }
}

export function readPwaCrashQueue(storage?: Pick<Storage, "getItem"> | null): QueuedPwaCrashReport[] {
  try {
    const ls = resolveStorage(storage as Pick<Storage, "getItem" | "setItem" | "removeItem"> | null | undefined);
    const raw = ls?.getItem(PWA_CRASH_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: QueuedPwaCrashReport[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<QueuedPwaCrashReport>;
      if (typeof rec.id === "string" && rec.payload && typeof rec.payload === "object" && typeof rec.payload.kind === "string") {
        valid.push({ id: rec.id, payload: rec.payload });
      }
    }
    return valid.slice(-PWA_CRASH_QUEUE_MAX);
  } catch {
    return [];
  }
}

function writePwaCrashQueue(
  queue: readonly QueuedPwaCrashReport[],
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): void {
  try {
    const ls = resolveStorage(storage);
    if (!ls) return;
    if (queue.length === 0) {
      ls.removeItem(PWA_CRASH_QUEUE_KEY);
    } else {
      ls.setItem(PWA_CRASH_QUEUE_KEY, JSON.stringify(queue.slice(-PWA_CRASH_QUEUE_MAX)));
    }
  } catch (error) {
    noteBestEffortFailure(error);
  }
}

export function enqueuePwaCrashReport(
  payload: PwaClientLogPayload,
  options: { id?: string; storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null } = {},
): QueuedPwaCrashReport {
  const id = options.id ?? makeReportId(payload.kind, payload.occurredAt, payload.errorMessage);
  const existing = readPwaCrashQueue(options.storage);
  if (existing.some((item) => item.id === id)) {
    return existing.find((item) => item.id === id)!;
  }
  const entry: QueuedPwaCrashReport = { id, payload };
  const next = [...existing, entry].slice(-PWA_CRASH_QUEUE_MAX);
  writePwaCrashQueue(next, options.storage);
  return entry;
}

export function buildPwaClientLogPayload(
  input: {
    kind: PwaClientLogKind;
    occurredAt?: number;
    errorName?: string;
    errorMessage?: string;
    crashArea?: string;
    crashComponent?: string | null;
    stack?: string;
    stackTop?: string[];
    source?: "auto" | "manual" | "boot" | "smoke";
    recentEvents?: PwaClientLogEvent[];
  },
  nowMs: number = Date.now(),
): PwaClientLogPayload {
  const occurredAt = input.occurredAt ?? nowMs;
  const origin = typeof location !== "undefined" && location.origin ? location.origin : undefined;
  const pathname = typeof location !== "undefined" && location.pathname ? location.pathname : undefined;
  const userAgent = typeof navigator !== "undefined" && navigator.userAgent ? scrubText(navigator.userAgent, 220) : undefined;
  const errorMessage = scrubText(input.errorMessage, 500);
  const stackTop = input.stackTop ?? scrubStackTop(input.stack);
  const bootBreadcrumbs = readPwaBootBreadcrumbs().slice(-5);
  const events = (input.recentEvents ?? recentEventsRing).slice(-PWA_RECENT_EVENTS_MAX);

  return {
    kind: input.kind,
    occurredAt,
    ...(origin ? { origin } : {}),
    ...(pathname ? { pathname } : {}),
    ...(detectCurrentBundleName() ? { bundle: detectCurrentBundleName() } : {}),
    swState: detectSwState(),
    displayMode: detectDisplayMode(),
    ...(userAgent ? { userAgent } : {}),
    ...(readViewport() ? { viewport: readViewport() } : {}),
    ...(input.errorName ? { errorName: input.errorName.slice(0, 64) } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(input.crashArea ? { crashArea: input.crashArea.slice(0, 48) } : {}),
    ...(input.crashComponent ? { crashComponent: input.crashComponent.slice(0, 48) } : {}),
    ...(stackTop && stackTop.length > 0 ? { stackTop } : {}),
    ...(bootBreadcrumbs.length > 0 ? { bootBreadcrumbs } : {}),
    ...(events.length > 0 ? { recentEvents: events } : {}),
    ...(input.source ? { source: input.source } : {}),
  };
}

export function recordPwaCrashBreadcrumb(
  event: Omit<PwaClientLogEvent, "at"> & { at?: number },
  options: { storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null; now?: () => number } = {},
): PwaClientLogEvent {
  const entry: PwaClientLogEvent = {
    at: Math.round(event.at ?? (options.now ?? Date.now)()),
    type: event.type,
    ...(event.code ? { code: event.code.slice(0, 64) } : {}),
    ...(typeof event.status === "number" && Number.isFinite(event.status) ? { status: Math.round(event.status) } : {}),
    ...(typeof event.bytes === "number" && Number.isFinite(event.bytes) ? { bytes: Math.round(event.bytes) } : {}),
    ...(typeof event.ms === "number" && Number.isFinite(event.ms) ? { ms: Math.round(event.ms * 100) / 100 } : {}),
    ...(typeof event.count === "number" && Number.isFinite(event.count) ? { count: Math.round(event.count) } : {}),
  };
  recentEventsRing.push(entry);
  if (recentEventsRing.length > PWA_RECENT_EVENTS_MAX) {
    recentEventsRing.splice(0, recentEventsRing.length - PWA_RECENT_EVENTS_MAX);
  }
  const current = readPwaBootSentinel(options.storage);
  if (current) {
    writePwaBootSentinel(
      { ...current, updatedAt: entry.at, recentEvents: recentEventsRing.slice(-PWA_RECENT_EVENTS_MAX) },
      options.storage,
    );
  }
  return entry;
}

export function getPwaCrashBreadcrumbs(): readonly PwaClientLogEvent[] {
  return [...recentEventsRing];
}

/** Coordinates with `public/boot-theme.js` and `pwa-reload-guard.ts` on startup: detects any previous dirty boot
 * (e.g. WebKit Jetsam kill), enqueues `unclean_exit_recovered` (plus `safe_mode_entered` when Crash-Loop Safe Mode
 * triggered), and updates the current sentinel without double-counting dirty boots. */
export function initPwaCrashSentinel(
  options: PwaCrashLogOptions & {
    bootStart?: { bootId: string; previousDirty: boolean; dirtyCount: number; safeMode: boolean };
  } = {},
): {
  bootId: string;
  recoveredDirtyBoot: boolean;
  safeMode: boolean;
} {
  const now = options.now ?? Date.now;
  const nowMs = now();
  const ls = resolveStorage(options.storage);
  const existing = readPwaBootSentinel(ls);
  const win = typeof window !== "undefined"
    ? (window as unknown as {
      __ombBootId?: string;
      __ombBootSafeMode?: boolean;
      __ombBootPreviousDirty?: boolean;
      __ombBootDirtyCount?: number;
    })
    : undefined;
  const coordinatedBootId = options.bootStart?.bootId ?? (options.storage === undefined ? win?.__ombBootId : undefined);
  const alreadyInitializedByPreBoot = Boolean(coordinatedBootId && existing && existing.bootId === coordinatedBootId);

  let recoveredDirtyBoot = false;
  let safeMode = false;
  let dirtyCount = 0;
  let dirtySince: number | undefined;
  let safeModeEnteredAt: number | undefined;

  if (alreadyInitializedByPreBoot && existing) {
    // boot-theme.js or beginPwaBootSentinel() already evaluated dirtyCount & safeMode for this page load;
    // reuse its result without double-counting while ensuring crash telemetry is queued.
    dirtyCount = options.bootStart?.dirtyCount ?? (typeof win?.__ombBootDirtyCount === "number" ? win.__ombBootDirtyCount : existing.dirtyCount);
    dirtySince = existing.dirtySince ?? existing.dirtyWindowStart;
    safeMode = Boolean(options.bootStart?.safeMode || win?.__ombBootSafeMode || existing.safeMode);
    safeModeEnteredAt = existing.safeModeEnteredAt ?? (safeMode ? nowMs : undefined);
    recoveredDirtyBoot = Boolean(options.bootStart?.previousDirty || win?.__ombBootPreviousDirty || dirtyCount >= 1);
    if (existing.recentEvents && existing.recentEvents.length > 0 && recentEventsRing.length === 0) {
      recentEventsRing.push(...existing.recentEvents.slice(-PWA_RECENT_EVENTS_MAX));
    }
    const queue = readPwaCrashQueue(ls);
    const priorEvents: PwaClientLogEvent[] = [
      ...recentEventsRing,
      ...(safeMode && !recentEventsRing.some((e) => e.type === "safe_mode_entered")
        ? [{ at: nowMs, type: "safe_mode_entered" as const, count: Math.max(dirtyCount, DIRTY_BOOT_SAFE_MODE_THRESHOLD) }]
        : []),
    ].slice(-PWA_RECENT_EVENTS_MAX);
    if (recoveredDirtyBoot && !queue.some((item) => item.payload.kind === "unclean_exit_recovered")) {
      enqueuePwaCrashReport(
        buildPwaClientLogPayload(
          {
            kind: "unclean_exit_recovered",
            occurredAt: dirtySince ?? existing.startedAt,
            errorName: "UncleanExit",
            errorMessage: `Previous boot did not complete (phase=${existing.phase}, dirtyCount=${dirtyCount})`,
            source: "boot",
            recentEvents: priorEvents,
          },
          nowMs,
        ),
        { id: `unclean:${existing.bootId}`, storage: ls },
      );
    }
    if (safeMode && !queue.some((item) => item.payload.kind === "safe_mode_entered")) {
      enqueuePwaCrashReport(
        buildPwaClientLogPayload(
          {
            kind: "safe_mode_entered",
            occurredAt: safeModeEnteredAt ?? nowMs,
            errorName: "CrashLoopSafeMode",
            errorMessage: `Entered crash-loop safe mode after ${Math.max(dirtyCount, DIRTY_BOOT_SAFE_MODE_THRESHOLD)} dirty boots`,
            source: "boot",
            recentEvents: priorEvents,
          },
          nowMs,
        ),
        { id: `safe_mode:${existing.bootId}`, storage: ls },
      );
    }
  } else if (existing && existing.status === "dirty") {
    const withinWindow =
      existing.dirtySince !== undefined &&
      nowMs - existing.dirtySince >= 0 &&
      nowMs - existing.dirtySince <= DIRTY_BOOT_SAFE_MODE_WINDOW_MS;
    dirtySince = withinWindow ? existing.dirtySince : existing.startedAt;
    dirtyCount = (withinWindow ? existing.dirtyCount : 0) + 1;
    recoveredDirtyBoot = true;
    safeMode = existing.safeMode === true || dirtyCount >= DIRTY_BOOT_SAFE_MODE_THRESHOLD;
    safeModeEnteredAt = safeMode ? (existing.safeModeEnteredAt ?? nowMs) : undefined;

    const priorEvents: PwaClientLogEvent[] = [
      ...(existing.recentEvents ?? []),
      ...(safeMode ? [{ at: nowMs, type: "safe_mode_entered" as const, count: dirtyCount }] : []),
    ].slice(-PWA_RECENT_EVENTS_MAX);

    enqueuePwaCrashReport(
      buildPwaClientLogPayload(
        {
          kind: "unclean_exit_recovered",
          occurredAt: existing.updatedAt || existing.startedAt,
          errorName: "UncleanExit",
          errorMessage: `Previous boot did not complete (phase=${existing.phase}, reloads=${existing.reloadCount}, dirtyCount=${dirtyCount})`,
          source: "boot",
          recentEvents: priorEvents,
        },
        nowMs,
      ),
      { id: `unclean:${existing.bootId}`, storage: ls },
    );
    if (safeMode) {
      enqueuePwaCrashReport(
        buildPwaClientLogPayload(
          {
            kind: "safe_mode_entered",
            occurredAt: nowMs,
            errorName: "CrashLoopSafeMode",
            errorMessage: `Entered crash-loop safe mode after ${dirtyCount} dirty boots`,
            source: "boot",
            recentEvents: priorEvents,
          },
          nowMs,
        ),
        { id: `safe_mode:${existing.bootId}`, storage: ls },
      );
    }
  } else if (options.bootStart && (options.bootStart.previousDirty || options.bootStart.safeMode)) {
    dirtyCount = options.bootStart.dirtyCount;
    safeMode = options.bootStart.safeMode;
    recoveredDirtyBoot = options.bootStart.previousDirty || dirtyCount >= 1;
    safeModeEnteredAt = safeMode ? nowMs : undefined;
    if (recoveredDirtyBoot) {
      enqueuePwaCrashReport(
        buildPwaClientLogPayload(
          {
            kind: "unclean_exit_recovered",
            occurredAt: nowMs,
            errorName: "UncleanExit",
            errorMessage: `Previous boot did not complete (dirtyCount=${dirtyCount})`,
            source: "boot",
          },
          nowMs,
        ),
        { id: `unclean:${options.bootStart.bootId}`, storage: ls },
      );
    }
    if (safeMode) {
      enqueuePwaCrashReport(
        buildPwaClientLogPayload(
          {
            kind: "safe_mode_entered",
            occurredAt: nowMs,
            errorName: "CrashLoopSafeMode",
            errorMessage: `Entered crash-loop safe mode after ${Math.max(dirtyCount, DIRTY_BOOT_SAFE_MODE_THRESHOLD)} dirty boots`,
            source: "boot",
          },
          nowMs,
        ),
        { id: `safe_mode:${options.bootStart.bootId}`, storage: ls },
      );
    }
  }

  const bootId = coordinatedBootId || `b_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  activeBootId = bootId;
  const sentinel: PwaBootSentinel = {
    bootId,
    origin: typeof location !== "undefined" ? location.origin : existing?.origin,
    bundle: detectCurrentBundleName() ?? existing?.bundle,
    startedAt: alreadyInitializedByPreBoot && existing ? existing.startedAt : nowMs,
    updatedAt: nowMs,
    phase: "main_entry",
    status: "dirty",
    reloadCount: alreadyInitializedByPreBoot && existing ? existing.reloadCount : 0,
    dirtyCount,
    ...(dirtySince !== undefined ? { dirtySince, dirtyWindowStart: dirtySince } : {}),
    ...(safeMode ? { safeMode: true, safeModeEnteredAt: safeModeEnteredAt ?? nowMs, reason: "safe_mode_entered" } : {}),
    recentEvents: recentEventsRing.slice(-PWA_RECENT_EVENTS_MAX),
  };
  writePwaBootSentinel(sentinel, ls);
  return { bootId, recoveredDirtyBoot, safeMode };
}

export function markPwaBootSentinelPhase(
  phase: string,
  status: "dirty" | "mounted" | "clean" = "dirty",
  options: { storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null; now?: () => number } = {},
): void {
  const ls = resolveStorage(options.storage);
  const current = readPwaBootSentinel(ls);
  const nowMs = (options.now ?? Date.now)();
  if (!current) {
    if (!activeBootId) return;
    writePwaBootSentinel(
      {
        bootId: activeBootId,
        origin: typeof location !== "undefined" ? location.origin : undefined,
        bundle: detectCurrentBundleName(),
        startedAt: nowMs,
        updatedAt: nowMs,
        ...(status === "mounted" ? { mountedAt: nowMs } : {}),
        ...(status === "clean" ? { cleanExitAt: nowMs } : {}),
        phase,
        status,
        reloadCount: 0,
        dirtyCount: 0,
        recentEvents: recentEventsRing.slice(-PWA_RECENT_EVENTS_MAX),
      },
      ls,
    );
    return;
  }
  const next: PwaBootSentinel = {
    ...current,
    updatedAt: nowMs,
    phase,
    status,
    ...(status === "mounted" ? { mountedAt: nowMs, dirtyCount: 0 } : {}),
    ...(status === "clean" ? { cleanExitAt: nowMs, dirtyCount: 0 } : {}),
    recentEvents: recentEventsRing.slice(-PWA_RECENT_EVENTS_MAX),
  };
  writePwaBootSentinel(next, ls);
}

/** Uploads a single report immediately via `remoteFetch` with `keepalive: true`. Returns true when server accepted it. */
export async function uploadPwaClientLogReport(
  payload: PwaClientLogPayload,
  options: { fetchImpl?: typeof fetch; requireRemotePwaAuth?: boolean } = {},
): Promise<boolean> {
  if (isElectronDesktop()) return false;
  if (options.requireRemotePwaAuth !== false && !getPwaAuth()) return false;
  try {
    const res = await remoteFetch(
      PWA_CLIENT_LOG_ENDPOINT,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      },
      options.fetchImpl ?? fetch,
    );
    return res.ok || res.status === 202;
  } catch {
    return false;
  }
}

/** Flushes all queued crash reports once PWA auth is available, clearing delivered entries and deduplicating in-session. */
export async function flushPwaCrashLogQueue(options: PwaCrashLogOptions & { requireRemotePwaAuth?: boolean } = {}): Promise<{ sent: number; remaining: number }> {
  if (isElectronDesktop()) return { sent: 0, remaining: readPwaCrashQueue(options.storage).length };
  if (options.requireRemotePwaAuth !== false && !getPwaAuth()) {
    return { sent: 0, remaining: readPwaCrashQueue(options.storage).length };
  }
  if (flushInFlight && !options.storage && !options.fetchImpl) {
    return flushInFlight;
  }
  const run = async (): Promise<{ sent: number; remaining: number }> => {
    const ls = resolveStorage(options.storage);
    const queue = readPwaCrashQueue(ls);
    if (queue.length === 0) return { sent: 0, remaining: 0 };

    let sent = 0;
    const keep: QueuedPwaCrashReport[] = [];
    let stopSending = false;

    for (const item of queue) {
      if (sentReportIds.has(item.id)) continue;
      if (inFlightReportIds.has(item.id)) {
        keep.push(item);
        continue;
      }
      if (stopSending) {
        keep.push(item);
        continue;
      }
      inFlightReportIds.add(item.id);
      let ok = false;
      try {
        ok = await uploadPwaClientLogReport(item.payload, {
          fetchImpl: options.fetchImpl,
          requireRemotePwaAuth: options.requireRemotePwaAuth,
        });
      } finally {
        inFlightReportIds.delete(item.id);
      }
      if (ok) {
        sentReportIds.add(item.id);
        sent += 1;
      } else {
        keep.push(item);
        stopSending = true;
      }
    }

    // Re-read to avoid dropping entries enqueued concurrently while uploads were in flight.
    const latest = readPwaCrashQueue(ls);
    const keepIds = new Set(keep.map((entry) => entry.id));
    const remaining = latest.filter((entry) => !sentReportIds.has(entry.id) && (keepIds.has(entry.id) || !queue.some((orig) => orig.id === entry.id)));
    writePwaCrashQueue(remaining, ls);
    return { sent, remaining: remaining.length };
  };

  if (!options.storage && !options.fetchImpl) {
    flushInFlight = run().finally(() => {
      flushInFlight = null;
    });
    return flushInFlight;
  }
  return run();
}

/** Reports an error immediately if authenticated (with queue fallback so it is delivered on next boot). */
export async function reportPwaClientError(
  input: Parameters<typeof buildPwaClientLogPayload>[0],
  options: PwaCrashLogOptions & { id?: string; requireRemotePwaAuth?: boolean } = {},
): Promise<boolean> {
  const nowMs = (options.now ?? Date.now)();
  const payload = buildPwaClientLogPayload(input, nowMs);
  const id = options.id ?? makeReportId(payload.kind, payload.occurredAt, payload.errorMessage);
  enqueuePwaCrashReport(payload, { id, storage: options.storage });
  const persisted = readPwaCrashQueue(options.storage).some((item) => item.id === id);
  if (!persisted) {
    // Restricted storage (e.g. private browsing / SecurityError): still upload directly.
    if (sentReportIds.has(id) || inFlightReportIds.has(id)) return true;
    inFlightReportIds.add(id);
    try {
      const ok = await uploadPwaClientLogReport(payload, {
        fetchImpl: options.fetchImpl,
        requireRemotePwaAuth: options.requireRemotePwaAuth,
      });
      if (ok) sentReportIds.add(id);
      return ok;
    } finally {
      inFlightReportIds.delete(id);
    }
  }
  await flushPwaCrashLogQueue(options);
  return sentReportIds.has(id);
}

/** Records a safe-mode entry event into the queue so it uploads once auth is ready. */
export function recordPwaSafeModeEntered(
  dirtyCount: number,
  options: PwaCrashLogOptions = {},
): QueuedPwaCrashReport {
  const nowMs = (options.now ?? Date.now)();
  recordPwaCrashBreadcrumb({ type: "safe_mode_entered", count: dirtyCount, at: nowMs }, options);
  const payload = buildPwaClientLogPayload(
    {
      kind: "safe_mode_entered",
      occurredAt: nowMs,
      errorName: "CrashLoopSafeMode",
      errorMessage: `Entered crash-loop safe mode after ${dirtyCount} dirty boots`,
      source: "boot",
    },
    nowMs,
  );
  return enqueuePwaCrashReport(payload, { id: `safe_mode:${Math.floor(nowMs / 1000)}:${dirtyCount}`, storage: options.storage });
}

function shouldThrottleGlobalError(signature: string, nowMs: number): boolean {
  const prev = globalErrorThrottle.get(signature);
  if (prev !== undefined && nowMs - prev < GLOBAL_ERROR_THROTTLE_MS) return true;
  globalErrorThrottle.set(signature, nowMs);
  if (globalErrorThrottle.size > 64) {
    for (const [k, ts] of globalErrorThrottle) {
      if (nowMs - ts >= GLOBAL_ERROR_THROTTLE_MS) globalErrorThrottle.delete(k);
    }
  }
  return false;
}

/** Installs throttled `window.onerror`, `unhandledrejection`, `visibilitychange`, `pagehide`, and SW message listeners. */
export function installPwaGlobalCrashHandlers(options: PwaCrashLogOptions & { requireRemotePwaAuth?: boolean } = {}): () => void {
  if (typeof window === "undefined") return () => {};
  const now = options.now ?? Date.now;

  const onError = (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : null;
    const message = err?.message || event.message || "Unhandled script error";
    const name = err?.name || "Error";
    const nowMs = now();
    if (shouldThrottleGlobalError(`err:${name}:${message.slice(0, 80)}`, nowMs)) return;
    recordPwaCrashBreadcrumb({ type: "js_error", code: name, at: nowMs }, options);
    void reportPwaClientError(
      {
        kind: "window_error",
        occurredAt: nowMs,
        errorName: name,
        errorMessage: message,
        stack: err?.stack,
        source: "auto",
      },
      options,
    );
  };

  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const err = reason instanceof Error ? reason : null;
    const name = err?.name || "UnhandledRejection";
    const message = err?.message || (typeof reason === "string" ? reason : String(reason ?? "Unhandled promise rejection"));
    const nowMs = now();
    if (shouldThrottleGlobalError(`rej:${name}:${message.slice(0, 80)}`, nowMs)) return;
    recordPwaCrashBreadcrumb({ type: "js_error", code: name, at: nowMs }, options);
    void reportPwaClientError(
      {
        kind: "unhandled_rejection",
        occurredAt: nowMs,
        errorName: name,
        errorMessage: message,
        stack: err?.stack,
        source: "auto",
      },
      options,
    );
  };

  const onVisibilityChange = () => {
    const state = typeof document !== "undefined" ? document.visibilityState : "unknown";
    recordPwaCrashBreadcrumb({ type: "visibility", code: state }, options);
  };

  const onPageHide = () => {
    recordPwaCrashBreadcrumb({ type: "pagehide" }, options);
    markPwaBootSentinelPhase("pagehide", "clean", options);
  };

  const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : null;
  const onSwMessage = (event: MessageEvent) => {
    const msgType = event.data && typeof event.data === "object" && typeof (event.data as { type?: unknown }).type === "string"
      ? (event.data as { type: string }).type
      : "unknown";
    recordPwaCrashBreadcrumb({ type: "sw_message", code: msgType }, options);
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  window.addEventListener("pagehide", onPageHide);
  sw?.addEventListener?.("message", onSwMessage);

  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    window.removeEventListener("pagehide", onPageHide);
    sw?.removeEventListener?.("message", onSwMessage);
  };
}

function deleteIndexedDbSafe(name: string, idb?: Pick<IDBFactory, "deleteDatabase"> | null): Promise<void> {
  const factory = idb === undefined
    ? (typeof indexedDB !== "undefined" ? indexedDB : null)
    : idb;
  if (!factory || typeof factory.deleteDatabase !== "function") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, IDB_DELETE_TIMEOUT_MS);
    try {
      const req = factory.deleteDatabase(name);
      req.onsuccess = finish;
      req.onerror = finish;
      req.onblocked = finish;
    } catch {
      finish();
    }
  });
}

/** One-click recovery: clears poisoned local cache (`omb-pwa-v1` snapshot DB, `omb.pwa.lastPlace.v1:*`,
 * CacheStorage shell + asset caches, reload cooldown/sentinel locks, and stale SW registrations)
 * while STRICTLY preserving `omb-pwa-auth-v1` (pairing session & DPoP keys), then navigates to Home (`/`). */
export async function clearPwaLocalCachePreservingPairing(options: {
  storage?: Storage | null;
  idb?: Pick<IDBFactory, "deleteDatabase"> | null;
  clearShellCachesFn?: () => Promise<void>;
  resetServiceWorkersFn?: () => Promise<void>;
  navigate?: (href: string) => void;
} = {}): Promise<void> {
  const ls = options.storage === undefined
    ? (typeof localStorage !== "undefined" ? localStorage : null)
    : options.storage;
  recordPwaCrashBreadcrumb({ type: "cache_recovery", code: "manual_clear" }, { storage: ls });
  clearPwaMemoryCaches();
  clearAllPwaLastPlacesSync(ls);
  clearPwaBootRecoveryLocks(ls);
  try {
    ls?.removeItem(PWA_BOOT_SENTINEL_KEY);
  } catch (error) {
    noteBestEffortFailure(error);
  }
  await whenPwaStorageIdle(1_000).catch(() => undefined);
  await Promise.all([
    deleteIndexedDbSafe(OMB_PWA_DB_NAME, options.idb),
    (options.clearShellCachesFn ?? clearPwaShellCaches)(),
    (options.resetServiceWorkersFn ?? (() => resetPwaServiceWorkersForRecovery()))(),
  ]);
  const go = options.navigate ?? ((href: string) => {
    if (typeof window !== "undefined" && window.location) {
      if (typeof window.location.assign === "function") window.location.assign(href);
      else window.location.href = href;
    }
  });
  go("/");
}

export function resetPwaCrashLogStateForTests(): void {
  recentEventsRing.length = 0;
  activeBootId = null;
  flushInFlight = null;
  sentReportIds.clear();
  inFlightReportIds.clear();
  globalErrorThrottle.clear();
  bestEffortFailures = 0;
}
