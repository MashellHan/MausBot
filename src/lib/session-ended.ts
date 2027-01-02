import { useSyncExternalStore } from "react";
import { TEAM_LEFT_REFUSAL } from "../../shared/cloud-hints";
import { forgetCachedInventory } from "./connected-apps-cache";
import { clearPwaAuth, isRemotePwaMode } from "./pwa-config";
import { readSessionState, rememberTeamSignIn, type SessionState } from "./session";
import { forgetSharedSession } from "./session-reuse";

const ENDED_KEY = "omb.session-ended";
const TAILNET_REAUTH_ATTEMPTED_KEY = "omb.tailnet-reauth-attempted";
const SESSION_CONFIRM_BACKOFF_MS = 400;

let ended = false;
let checking: Promise<SessionState | null> | null = null;
let tailnetReauthAttempted = false;
let tailnetReauthPending: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function hasAttemptedTailnetReauth(): boolean {
  if (tailnetReauthAttempted) return true;
  try { return sessionStorage.getItem(TAILNET_REAUTH_ATTEMPTED_KEY) === "1"; } catch { return false; }
}

function recordTailnetReauthAttempt(): void {
  tailnetReauthAttempted = true;
  try { sessionStorage.setItem(TAILNET_REAUTH_ATTEMPTED_KEY, "1"); } catch { }
}

export function clearTailnetPeerReauthAttempt(): void {
  tailnetReauthAttempted = false;
  try { sessionStorage.removeItem(TAILNET_REAUTH_ATTEMPTED_KEY); } catch { }
}

export function isConfirmedSessionRevocation(state: SessionState): boolean {
  if (state.kind !== "unauthenticated") return false;
  if (state.error === TEAM_LEFT_REFUSAL) return true;
  return /expired or was revoked|invalid bearer|session.*ended/i.test(state.error);
}

/** Attempt silent same-account Tailscale peer re-authentication when running inside the desktop app on a peer's `*.ts.net` origin. */
export async function tryTailnetPeerReauth(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (typeof window === "undefined" || typeof location === "undefined") return false;
  if (isRemotePwaMode()) return false;
  const ogb = window.ogb;
  if (!ogb || ogb.app?.ownPage === true || ogb.remoteClient?.active === true) return false;
  if (!/\.ts\.net$/i.test(location.hostname)) return false;
  if (tailnetReauthPending) return tailnetReauthPending;
  if (hasAttemptedTailnetReauth()) return false;
  recordTailnetReauthAttempt();
  tailnetReauthPending = (async () => {
    try {
      const res = await fetchImpl("/api/auth/tailnet-peer", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ cookie: true }),
      });
      return res.ok;
    } catch {
      return false;
    }
  })().finally(() => { tailnetReauthPending = null; });
  return tailnetReauthPending;
}

export function markSessionEnded(options?: { clearStoredPwaAuth?: boolean }): void {
  if (options?.clearStoredPwaAuth && isRemotePwaMode()) {
    void clearPwaAuth().catch(() => undefined);
  }
  if (ended) return;
  ended = true;
  forgetCachedInventory();
  try { sessionStorage.setItem(ENDED_KEY, "1"); } catch { }
  for (const listener of listeners) listener();
}

/** Confirms whether the active session is still valid, retrying once after a brief backoff on a transient
 * unauthenticated response before marking the session ended. Concurrent callers share one in-flight check. */
export function verifyActiveSession(): Promise<SessionState | null> {
  if (ended) return Promise.resolve(null);
  if (checking) return checking;
  checking = (async () => {
    const first = await readSessionState();
    if (first.kind === "session") {
      clearTailnetPeerReauthAttempt();
      rememberTeamSignIn(first.teamSignIn);
      return first;
    }
    if (first.kind !== "unauthenticated") return first;
    await new Promise((resolve) => setTimeout(resolve, SESSION_CONFIRM_BACKOFF_MS));
    const confirmed = await readSessionState();
    if (confirmed.kind === "session") {
      clearTailnetPeerReauthAttempt();
      rememberTeamSignIn(confirmed.teamSignIn);
      return confirmed;
    }
    if (confirmed.kind === "unauthenticated") {
      if (await tryTailnetPeerReauth()) {
        const refreshed = await readSessionState();
        if (refreshed.kind === "session") {
          clearTailnetPeerReauthAttempt();
          rememberTeamSignIn(refreshed.teamSignIn);
          return refreshed;
        }
      }
      markSessionEnded({ clearStoredPwaAuth: isConfirmedSessionRevocation(confirmed) });
    }
    return confirmed;
  })().finally(() => { checking = null; });
  return checking;
}

/** A request was refused (401/403): invalidates cached session state and confirms whether this device is still signed in. */
export function noteRefusedRequest(): void {
  forgetSharedSession();
  void verifyActiveSession();
}

/** The check a refused request started, if one is running. */
export function sessionCheck(): Promise<void> {
  return checking ? checking.then(() => undefined) : Promise.resolve();
}

export function sessionEnded(): boolean {
  return ended;
}

export function onSessionEnded(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSessionEnded(): boolean {
  return useSyncExternalStore(onSessionEnded, sessionEnded, sessionEnded);
}

/** This tab saw its session end before it reloaded: the pairing page says so. */
export function endedBeforeReload(): boolean {
  try { return sessionStorage.getItem(ENDED_KEY) === "1"; } catch { return false; }
}

export function forgetEndedSession(): void {
  clearTailnetPeerReauthAttempt();
  try { sessionStorage.removeItem(ENDED_KEY); } catch { }
}
