import { claimPwaAutoReloadBudget, clearPwaReloadGuard, PWA_BOOT_SENTINEL_KEY, PWA_RELOAD_BUDGET_MS } from "./pwa-reload-guard";

export const STALE_MODULE_RELOAD_KEY = "omb-stale-module-reload-at";
const STALE_MODULE_RELOAD_COOLDOWN_MS = PWA_RELOAD_BUDGET_MS;
let reloadScheduled = false;

const CHUNK_LOAD_ERROR_PATTERNS = [
  /Importing a module script failed/i,
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Loading chunk [\w-]+ failed/i,
  /Unable to preload CSS/i,
];

export function isStaleModuleError(error: unknown): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export async function clearPwaShellCaches(): Promise<void> {
  if (typeof caches === "undefined" || typeof caches.keys !== "function") return;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith("omb-pwa-shell-") || key.startsWith("omb-pwa-assets-"))
        .map((key) => caches.delete(key).catch(() => false)),
    );
  } catch {
    // Best-effort only; never block reload.
  }
}

export function clearPwaBootRecoveryLocks(
  storage?: (Pick<Storage, "getItem" | "setItem"> & { removeItem?: (key: string) => void }) | null,
): void {
  clearPwaReloadGuard(storage);
  const targets = candidateCooldownStorages(storage);
  for (const target of targets) {
    try {
      (target as { removeItem?: (key: string) => void }).removeItem?.(STALE_MODULE_RELOAD_KEY);
    } catch {}
    try {
      (target as { removeItem?: (key: string) => void }).removeItem?.(PWA_BOOT_SENTINEL_KEY);
    } catch {}
  }
}

type CooldownStorage = Pick<Storage, "getItem" | "setItem">;

function candidateCooldownStorages(explicit: CooldownStorage | null | undefined): CooldownStorage[] {
  if (explicit !== undefined) return explicit ? [explicit] : [];
  const candidates: CooldownStorage[] = [];
  try {
    if (typeof localStorage !== "undefined" && localStorage) candidates.push(localStorage);
  } catch {}
  try {
    if (typeof sessionStorage !== "undefined" && sessionStorage) candidates.push(sessionStorage);
  } catch {}
  return candidates;
}

function claimStaleModuleReloadCooldown(now: number, explicit: CooldownStorage | null | undefined): boolean {
  const candidates = candidateCooldownStorages(explicit);
  for (const storage of candidates) {
    try {
      const last = Number(storage.getItem(STALE_MODULE_RELOAD_KEY) ?? 0);
      if (Number.isFinite(last) && last > 0 && now - last >= 0 && now - last < STALE_MODULE_RELOAD_COOLDOWN_MS) {
        return false;
      }
    } catch {}
  }
  if (!claimPwaAutoReloadBudget({ source: "stale-module-recovery", now, storage: explicit })) {
    return false;
  }
  for (const storage of candidates) {
    try {
      if (typeof storage.getItem !== "function" || typeof storage.setItem !== "function") continue;
      storage.setItem(STALE_MODULE_RELOAD_KEY, String(now));
      return true;
    } catch {}
  }
  return false;
}

export function attemptStaleModuleAutoReload(
  error: unknown,
  options: {
    now?: number;
    storage?: CooldownStorage | null;
    reload?: () => void;
    clearCaches?: () => Promise<void>;
  } = {},
): boolean {
  if (!isStaleModuleError(error)) return false;
  if (options.reload === undefined && reloadScheduled) return false;
  const now = options.now ?? Date.now();
  if (!claimStaleModuleReloadCooldown(now, options.storage)) return false;
  if (options.reload === undefined) reloadScheduled = true;
  const doReload = options.reload ?? (() => {
    if (typeof window !== "undefined") window.location.reload();
  });
  const cleaner = options.clearCaches ?? clearPwaShellCaches;
  void cleaner().finally(() => {
    doReload();
  });
  return true;
}

export function installStaleModuleRecovery(): () => void {
  if (typeof window === "undefined") return () => {};
  const onPreloadError = (event: Event) => {
    const payload = (event as CustomEvent<unknown>).detail ?? (event as { payload?: unknown }).payload ?? new Error("Importing a module script failed.");
    if (attemptStaleModuleAutoReload(payload)) {
      event.preventDefault();
    }
  };
  const onSwMessage = (event: MessageEvent) => {
    if (event.data && typeof event.data === "object" && (event.data as { type?: unknown }).type === "omb:stale-asset-reload") {
      attemptStaleModuleAutoReload(new Error("Importing a module script failed."));
    }
  };
  window.addEventListener("vite:preloadError", onPreloadError);
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", onSwMessage);
  }
  return () => {
    window.removeEventListener("vite:preloadError", onPreloadError);
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator && navigator.serviceWorker) {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
    }
  };
}
