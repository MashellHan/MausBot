import { useEffect, useState } from "react";
import { profileForSession, type SessionState } from "@/lib/session";
import { readSharedSessionState } from "@/lib/shared-session";
import { useStore } from "@/state/store";
import { accountLine, useAccountSummary, type AccountSummary } from "./account-summary-core";

export { accountLine, useAccountSummary, type AccountSummary };

/** The name and photo the chrome shows for you, and the server session they came from. */
export function useYou(): { profile: { name?: string; email?: string; avatarUrl?: string } | undefined; session: SessionState | null } {
  const { state } = useStore();
  const [session, setSession] = useState<SessionState | null>(null);
  useEffect(() => {
    let alive = true;
    void readSharedSessionState().then((next) => { if (alive) setSession(next); });
    return () => { alive = false; };
  }, []);
  return { profile: profileForSession(state.config?.profile, session), session };
}
