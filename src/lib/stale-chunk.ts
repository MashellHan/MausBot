import { claimPwaAutoReloadBudget, PWA_RELOAD_BUDGET_MS } from "./pwa-reload-guard";

export const STALE_CHUNK_KEY = "omb.stale-chunk-reload";
export const STALE_CHUNK_WINDOW_MS = PWA_RELOAD_BUDGET_MS;

export type StaleChunkDeps = {
  now: () => number;
  read: () => string | null;
  write: (value: string) => void;
  remove: () => void;
  reload: () => void;
};

function sessionDeps(): StaleChunkDeps {
  return {
    now: () => Date.now(),
    read: () => sessionStorage.getItem(STALE_CHUNK_KEY),
    write: (value) => { sessionStorage.setItem(STALE_CHUNK_KEY, value); },
    remove: () => { sessionStorage.removeItem(STALE_CHUNK_KEY); },
    reload: () => location.reload(),
  };
}

/**
 * A failed dynamic import, from a chunk the server no longer serves: asks the event's handler to reload once.
 * Returns false when this tab already reloaded within the window or a recent dirty boot blocks auto-reload,
 * so the browser keeps showing the error page instead of triggering Safari's repeated-crash screen.
 */
export function guardStaleChunk(event: Event, deps?: StaleChunkDeps): boolean {
  const effective = deps ?? sessionDeps();
  const now = effective.now();
  let last = Number.NaN;
  try { last = Number(effective.read()); } catch { }
  const age = now - last;
  if (Number.isFinite(last) && last > 0 && age >= 0 && age < STALE_CHUNK_WINDOW_MS) return false;
  if (!claimPwaAutoReloadBudget({ source: "stale-chunk", now, allowUnwritableStorage: true })) {
    return false;
  }
  try { effective.write(String(now)); } catch { }
  event.preventDefault();
  effective.reload();
  return true;
}

/** Watches Vite's preload error for the life of the document; the listener is never removed. */
export function startStaleChunkGuard(deps?: StaleChunkDeps): void {
  window.addEventListener("vite:preloadError", (event) => { guardStaleChunk(event, deps); });
}
