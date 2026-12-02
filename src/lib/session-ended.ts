import { useSyncExternalStore } from "react";
import { TEAM_LEFT_REFUSAL } from "../../shared/cloud-hints";
import { clearPwaAuth, isRemotePwaMode } from "./pwa-config";
import { readSessionState, type SessionState } from "./session";
import { forgetSharedSession } from "./session-reuse";

export const SESSION_ENDED_REASON = "Your session ended. Pair this device again to keep using it.";
const ENDED_KEY = "omb.session-ended";
const SESSION_CONFIRM_BACKOFF_MS = 400;

let ended = false;
let checking: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function isConfirmedSessionRevocation(state: SessionState): boolean {
  if (state.kind !== "unauthenticated") return false;
  if (state.error === TEAM_LEFT_REFUSAL) return true;
  return /expired or was revoked|invalid bearer|session.*ended/i.test(state.error);
}

export function markSessionEnded(options?: { clearStoredPwaAuth?: boolean }): void {
  if (options?.clearStoredPwaAuth && isRemotePwaMode()) {
    void clearPwaAuth().catch(() => undefined);
  }
  if (ended) return;
  ended = true;
  try { sessionStorage.setItem(ENDED_KEY, "1"); } catch { }
  for (const listener of listeners) listener();
}

/** A request was refused (401/403): asks the server whether this device is still signed in,
 * retrying once after a brief backoff on a transient unauthenticated response before dropping an active remote PWA session. */
export function noteRefusedRequest(): void {
  forgetSharedSession();
  if (ended || checking) return;
  checking = (async () => {
    const first = await readSessionState();
    if (first.kind !== "unauthenticated") return;
    await new Promise((resolve) => setTimeout(resolve, SESSION_CONFIRM_BACKOFF_MS));
    const confirmed = await readSessionState();
    if (confirmed.kind !== "unauthenticated") return;
    markSessionEnded({ clearStoredPwaAuth: isConfirmedSessionRevocation(confirmed) });
  })().finally(() => { checking = null; });
}

/** The check a refused request started, if one is running. */
export function sessionCheck(): Promise<void> {
  return checking ?? Promise.resolve();
}

export function sessionEnded(): boolean {
  return ended;
}

export function useSessionEnded(): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, sessionEnded, sessionEnded);
}

/** This tab saw its session end before it reloaded: the pairing page says so. */
export function endedBeforeReload(): boolean {
  try { return sessionStorage.getItem(ENDED_KEY) === "1"; } catch { return false; }
}

export function forgetEndedSession(): void {
  try { sessionStorage.removeItem(ENDED_KEY); } catch { }
}
