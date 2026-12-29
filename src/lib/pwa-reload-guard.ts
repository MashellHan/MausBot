// Shared cross-module auto-reload circuit breaker and crash-loop safe-mode sentinel for PWA boots.

export const PWA_RELOAD_GUARD_KEY = "omb.pwa.reload.guard.v1";
export const PWA_BOOT_SENTINEL_KEY = "omb.pwa.boot.sentinel.v1";
export const PWA_RELOAD_BUDGET_MS = 90_000;
export const PWA_CRASH_LOOP_WINDOW_MS = 120_000;
export const PWA_CRASH_LOOP_THRESHOLD = 2;

export type GuardStorage = Pick<Storage, "getItem" | "setItem"> & { removeItem?: (key: string) => void };

export interface PwaReloadGuardRecord {
  lastReloadAt: number;
  source: string;
}

export interface PwaBootSentinelRecord {
  bootId: string;
  startedAt: number;
  mountedAt?: number;
  cleanExitAt?: number;
  dirtyCount: number;
  dirtySince?: number;
  safeMode?: boolean;
  safeModeEnteredAt?: number;
  reason?: string;
  origin?: string;
  bundle?: string;
  updatedAt?: number;
  phase?: string;
  status?: "dirty" | "mounted" | "clean";
  reloadCount?: number;
  recentEvents?: unknown[];
}

export interface PwaBootStartResult {
  bootId: string;
  previousDirty: boolean;
  dirtyCount: number;
  safeMode: boolean;
}

let inMemorySafeMode = false;
let inMemoryPreviousDirty = false;
let activeBootId: string | null = null;
let lastKnownSentinel: PwaBootSentinelRecord | null = null;
let storageGuardFailures = 0;

/** Diagnostic hook: count of swallowed storage availability/quota errors in this module. */
export function pwaReloadGuardStorageFailureCount(): number {
  return storageGuardFailures;
}

function readGlobalStorage(kind: "localStorage" | "sessionStorage"): GuardStorage | null {
  try {
    const candidate = (globalThis as Record<string, unknown>)[kind] as GuardStorage | undefined;
    return candidate ?? null;
  } catch {
    storageGuardFailures += 1;
    return null;
  }
}

function listGuardStorages(explicit?: GuardStorage | null): GuardStorage[] {
  if (explicit !== undefined) return explicit ? [explicit] : [];
  const out: GuardStorage[] = [];
  const local = readGlobalStorage("localStorage");
  if (local) out.push(local);
  const session = readGlobalStorage("sessionStorage");
  if (session) out.push(session);
  return out;
}

function primarySentinelStorage(explicit?: GuardStorage | null): GuardStorage | null {
  if (explicit !== undefined) return explicit;
  return readGlobalStorage("localStorage") ?? readGlobalStorage("sessionStorage");
}

function parseSentinel(raw: string | null): PwaBootSentinelRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PwaBootSentinelRecord> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const bootId = typeof parsed.bootId === "string" ? parsed.bootId : "";
    const startedAt = typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
    const dirtyCount = typeof parsed.dirtyCount === "number" && Number.isFinite(parsed.dirtyCount) && parsed.dirtyCount >= 0
      ? Math.floor(parsed.dirtyCount)
      : 0;
    if (!bootId && startedAt <= 0 && dirtyCount <= 0) return null;
    const rawDirtySince =
      typeof parsed.dirtySince === "number" && Number.isFinite(parsed.dirtySince)
        ? parsed.dirtySince
        : typeof (parsed as { dirtyWindowStart?: unknown }).dirtyWindowStart === "number" &&
            Number.isFinite((parsed as { dirtyWindowStart: number }).dirtyWindowStart)
          ? (parsed as { dirtyWindowStart: number }).dirtyWindowStart
          : undefined;
    return {
      bootId,
      startedAt,
      ...(typeof parsed.mountedAt === "number" && Number.isFinite(parsed.mountedAt) ? { mountedAt: parsed.mountedAt } : {}),
      ...(typeof parsed.cleanExitAt === "number" && Number.isFinite(parsed.cleanExitAt) ? { cleanExitAt: parsed.cleanExitAt } : {}),
      dirtyCount,
      ...(rawDirtySince !== undefined ? { dirtySince: rawDirtySince } : {}),
      ...(parsed.safeMode === true ? { safeMode: true } : {}),
      ...(typeof parsed.safeModeEnteredAt === "number" && Number.isFinite(parsed.safeModeEnteredAt) ? { safeModeEnteredAt: parsed.safeModeEnteredAt } : {}),
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      ...(typeof parsed.origin === "string" ? { origin: parsed.origin } : {}),
      ...(typeof parsed.bundle === "string" ? { bundle: parsed.bundle } : {}),
      ...(typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? { updatedAt: parsed.updatedAt } : {}),
      ...(typeof parsed.phase === "string" ? { phase: parsed.phase } : {}),
      ...(parsed.status === "dirty" || parsed.status === "mounted" || parsed.status === "clean" ? { status: parsed.status } : {}),
      ...(typeof parsed.reloadCount === "number" && Number.isFinite(parsed.reloadCount) ? { reloadCount: parsed.reloadCount } : {}),
      ...(Array.isArray(parsed.recentEvents) ? { recentEvents: parsed.recentEvents.slice(-25) } : {}),
    };
  } catch {
    return null;
  }
}

export function readPwaBootSentinel(storage?: GuardStorage | null): PwaBootSentinelRecord | null {
  const target = primarySentinelStorage(storage);
  if (!target) return null;
  try {
    return parseSentinel(target.getItem(PWA_BOOT_SENTINEL_KEY));
  } catch {
    return null;
  }
}

function writePwaBootSentinel(record: PwaBootSentinelRecord, storage?: GuardStorage | null): void {
  lastKnownSentinel = record;
  const target = primarySentinelStorage(storage);
  if (!target) return;
  try {
    target.setItem(PWA_BOOT_SENTINEL_KEY, JSON.stringify(record));
  } catch {
    storageGuardFailures += 1;
  }
}

function isDirtyRecord(record: PwaBootSentinelRecord, now: number): boolean {
  if (record.startedAt <= 0 || now < record.startedAt) return false;
  if (now - record.startedAt > PWA_CRASH_LOOP_WINDOW_MS) return false;
  if (record.status === "mounted" || record.status === "clean") return false;
  return record.mountedAt === undefined && record.cleanExitAt === undefined;
}

/**
 * Records the start of a boot attempt in `omb.pwa.boot.sentinel.v1`.
 * When `boot-theme.js` already started this exact page load (`window.__ombBootId`),
 * reuses its evaluation without double-counting the current boot.
 */
export function beginPwaBootSentinel(options: {
  now?: number;
  storage?: GuardStorage | null;
  bootId?: string;
} = {}): PwaBootStartResult {
  const now = options.now ?? Date.now();
  const win = typeof window !== "undefined" ? (window as unknown as {
    __ombBootId?: string;
    __ombBootSafeMode?: boolean;
    __ombBootPreviousDirty?: boolean;
    __ombBootDirtyCount?: number;
  }) : undefined;

  if (options.storage === undefined && options.bootId === undefined && win?.__ombBootId) {
    const existing = readPwaBootSentinel();
    const safeMode = Boolean(win.__ombBootSafeMode || existing?.safeMode);
    const previousDirty = Boolean(win.__ombBootPreviousDirty || (existing?.dirtyCount ?? 0) >= 1);
    const dirtyCount = typeof win.__ombBootDirtyCount === "number" ? win.__ombBootDirtyCount : (existing?.dirtyCount ?? 0);
    activeBootId = win.__ombBootId;
    inMemorySafeMode = safeMode;
    inMemoryPreviousDirty = previousDirty;
    lastKnownSentinel = existing;
    return { bootId: win.__ombBootId, previousDirty, dirtyCount, safeMode };
  }

  const prev = readPwaBootSentinel(options.storage);
  const bootId = options.bootId ?? `b_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const prevDirty = Boolean(prev && isDirtyRecord(prev, now));
  const withinWindow = Boolean(
    prev &&
    prev.dirtySince !== undefined &&
    now >= prev.dirtySince &&
    now - prev.dirtySince <= PWA_CRASH_LOOP_WINDOW_MS,
  );
  const dirtyCount = prevDirty
    ? (withinWindow ? prev!.dirtyCount : 0) + 1
    : (withinWindow ? prev!.dirtyCount : 0);
  const dirtySince = dirtyCount > 0 ? (withinWindow && prev?.dirtySince ? prev.dirtySince : (prev?.startedAt ?? now)) : undefined;
  const safeMode = dirtyCount >= PWA_CRASH_LOOP_THRESHOLD;
  const next: PwaBootSentinelRecord = {
    bootId,
    startedAt: now,
    dirtyCount,
    ...(dirtySince !== undefined ? { dirtySince } : {}),
    ...(safeMode ? { safeMode: true, safeModeEnteredAt: now, reason: "safe_mode_entered" } : {}),
  };
  writePwaBootSentinel(next, options.storage);
  activeBootId = bootId;
  inMemorySafeMode = safeMode;
  inMemoryPreviousDirty = prevDirty || dirtyCount >= 1;
  if (win && options.storage === undefined) {
    win.__ombBootId = bootId;
    win.__ombBootSafeMode = safeMode;
    win.__ombBootPreviousDirty = inMemoryPreviousDirty;
    win.__ombBootDirtyCount = dirtyCount;
  }
  return { bootId, previousDirty: inMemoryPreviousDirty, dirtyCount, safeMode };
}

/** Marks the active boot as mounted cleanly, clearing the dirty counter once React renders. */
export function markPwaBootHealthy(options: { now?: number; storage?: GuardStorage | null } = {}): void {
  const now = options.now ?? Date.now();
  const current = readPwaBootSentinel(options.storage) ?? lastKnownSentinel;
  const next: PwaBootSentinelRecord = {
    ...(current?.origin ? { origin: current.origin } : {}),
    ...(current?.bundle ? { bundle: current.bundle } : {}),
    ...(current?.phase ? { phase: current.phase } : {}),
    ...(current?.reloadCount !== undefined ? { reloadCount: current.reloadCount } : {}),
    ...(current?.recentEvents ? { recentEvents: current.recentEvents } : {}),
    bootId: current?.bootId ?? activeBootId ?? `b_${now}`,
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    mountedAt: now,
    status: "mounted",
    dirtyCount: 0,
    ...(current?.safeMode ? { safeMode: true, safeModeEnteredAt: current.safeModeEnteredAt ?? now, reason: current.reason ?? "safe_mode_entered" } : {}),
  };
  writePwaBootSentinel(next, options.storage);
  inMemoryPreviousDirty = false;
  if (typeof window !== "undefined" && options.storage === undefined) {
    (window as unknown as { __ombBootPreviousDirty?: boolean }).__ombBootPreviousDirty = false;
  }
}

export function isPwaCrashLoopSafeMode(storage?: GuardStorage | null): boolean {
  if (storage !== undefined) {
    return Boolean(readPwaBootSentinel(storage)?.safeMode);
  }
  if (inMemorySafeMode) return true;
  if (typeof window !== "undefined" && (window as unknown as { __ombBootSafeMode?: boolean }).__ombBootSafeMode) {
    return true;
  }
  return Boolean(readPwaBootSentinel()?.safeMode);
}

export function hasRecentDirtyPwaBoot(options: { now?: number; storage?: GuardStorage | null } = {}): boolean {
  const now = options.now ?? Date.now();
  if (options.storage === undefined && (inMemorySafeMode || inMemoryPreviousDirty)) return true;
  const sentinel = readPwaBootSentinel(options.storage);
  if (!sentinel) return false;
  if (sentinel.safeMode) return true;
  if (sentinel.dirtyCount >= 1) {
    const ref = sentinel.dirtySince ?? sentinel.startedAt;
    if (ref > 0 && now >= ref && now - ref <= PWA_CRASH_LOOP_WINDOW_MS) return true;
  }
  return false;
}

function readLastReloadAt(storage: GuardStorage): number {
  try {
    const raw = storage.getItem(PWA_RELOAD_GUARD_KEY);
    if (!raw) return 0;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw) as Partial<PwaReloadGuardRecord> | null;
      return typeof parsed?.lastReloadAt === "number" && Number.isFinite(parsed.lastReloadAt) ? parsed.lastReloadAt : 0;
    }
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : 0;
  } catch {
    return 0;
  }
}

/**
 * Claims the global 90-second automatic `location.reload()` budget shared across all recovery modules.
 * Refuses when a dirty previous boot / crash-loop safe mode is active, or when any module already
 * auto-reloaded within `PWA_RELOAD_BUDGET_MS`.
 */
export function claimPwaAutoReloadBudget(options: {
  source: string;
  now?: number;
  storage?: GuardStorage | null;
  sentinelStorage?: GuardStorage | null;
  allowUnwritableStorage?: boolean;
} = { source: "unknown" }): boolean {
  const now = options.now ?? Date.now();
  const sentinelStorage = options.sentinelStorage !== undefined ? options.sentinelStorage : options.storage;
  if (hasRecentDirtyPwaBoot({ now, storage: sentinelStorage })) {
    return false;
  }
  const candidates = listGuardStorages(options.storage);
  for (const storage of candidates) {
    const last = readLastReloadAt(storage);
    const age = now - last;
    if (last > 0 && age >= 0 && age < PWA_RELOAD_BUDGET_MS) {
      return false;
    }
  }
  const record: PwaReloadGuardRecord = { lastReloadAt: now, source: options.source };
  const encoded = JSON.stringify(record);
  let wrote = false;
  for (const storage of candidates) {
    try {
      if (typeof storage.getItem !== "function" || typeof storage.setItem !== "function") continue;
      storage.setItem(PWA_RELOAD_GUARD_KEY, encoded);
      wrote = true;
      break;
    } catch {
      storageGuardFailures += 1;
    }
  }
  return wrote || Boolean(options.allowUnwritableStorage);
}

export function clearPwaReloadGuard(storage?: GuardStorage | null): void {
  for (const candidate of listGuardStorages(storage)) {
    try {
      candidate.removeItem?.(PWA_RELOAD_GUARD_KEY);
    } catch {
      storageGuardFailures += 1;
    }
  }
}

export function resetPwaReloadGuardForTests(): void {
  inMemorySafeMode = false;
  inMemoryPreviousDirty = false;
  activeBootId = null;
  lastKnownSentinel = null;
  storageGuardFailures = 0;
  if (typeof window !== "undefined") {
    const win = window as unknown as {
      __ombBootId?: string;
      __ombBootSafeMode?: boolean;
      __ombBootPreviousDirty?: boolean;
      __ombBootDirtyCount?: number;
    };
    delete win.__ombBootId;
    delete win.__ombBootSafeMode;
    delete win.__ombBootPreviousDirty;
    delete win.__ombBootDirtyCount;
  }
}
