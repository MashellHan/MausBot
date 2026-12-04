import { useEffect, useRef } from "react";
import { useLanguageChoice } from "@/lib/language-preference";
import { isPageAttended } from "@/lib/notify";
import { composerKey, duePing, dueTyping, openTarget, presenceBody, presenceFocusBody, shownLanguage } from "@/lib/presence-client";
import { isStandalonePwa } from "@/lib/web-push";
import { useShowThreads } from "@/lib/thread-preferences";
import { existingThreadTarget } from "@/lib/thread-target";
import { openThread } from "@/state/thread-navigation";
import { api, type Action, type AppState } from "@/state/store";

const ACTIVITY = ["focus", "pointerdown", "keydown"] as const;
const FOCUS_HEARTBEAT_MS = 2 * 60_000;

function selection(state: AppState): string {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const threadId = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId;
  return `${state.selectedId}\n${threadId ?? ""}\n${state.newChat?.session ?? ""}`;
}

/** The bot conversation open in front of the person, if one is. */
function openChat(state: AppState): string | undefined {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  return bot ? bot.switchingTo ?? bot.threadId : undefined;
}

/** Threads visibly open on screen when the app is attended (main bot/group thread plus any attached fork panel). */
export function focusedThreadsOf(state: AppState, attended: boolean): string[] {
  if (!attended || state.activeView !== "chat") return [];
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const primary = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId;
  const fork = state.forkPanel?.ownerId === state.selectedId ? state.forkPanel.threadId : undefined;
  return [...new Set([primary, fork].filter((id): id is string => Boolean(id)))].slice(0, 2);
}

/** Tells the server the person is here and which chat they have open, and opens the chat the answer names: the brief the
 * Chief posted for this arrival. */
export function usePresence(state: AppState, dispatch: (action: Action) => void): void {
  const showThreads = useShowThreads();
  const lastPing = useRef<number | null>(null);
  const lastTyping = useRef<{ threadId: string; at: number } | null>(null);
  const lastFocusSig = useRef<string | null>(null);
  const wasConnected = useRef(state.connected);
  const language = shownLanguage(state.config?.language, useLanguageChoice());
  const latest = useRef({ state, dispatch, showThreads, language });
  latest.current = { state, dispatch, showThreads, language };
  const sentLanguage = useRef(language);
  const pingNow = useRef<() => void>(() => {});
  const syncFocusNow = useRef<(attended?: boolean, keepalive?: boolean, force?: boolean) => void>(() => {});
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const primaryThread = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId ?? "";
  const forkThread = state.forkPanel?.ownerId === state.selectedId ? state.forkPanel.threadId : "";
  const viewKey = `${state.activeView}\n${state.selectedId}\n${primaryThread}\n${forkThread}`;

  useEffect(() => {
    if (!state.hydrated) return;
    const syncFocus = (attended = isPageAttended(), keepalive = false, force = false) => {
      const threads = focusedThreadsOf(latest.current.state, attended);
      const sig = threads.join(",");
      if (!force && lastFocusSig.current === sig) return;
      lastFocusSig.current = sig;
      const init: RequestInit = { method: "POST", body: JSON.stringify(presenceFocusBody(threads)), ...(keepalive ? { keepalive: true } : {}) };
      void api("/api/presence/active", init).catch(() => {
        if (lastFocusSig.current === sig) lastFocusSig.current = null;
      });
    };
    const ping = (force = false, typing = false) => {
      const now = Date.now();
      if (!force && !duePing(lastPing.current, now)) return;
      lastPing.current = now;
      const sentFrom = selection(latest.current.state);
      sentLanguage.current = latest.current.language;
      const chat = openChat(latest.current.state);
      if (typing && chat) lastTyping.current = { threadId: chat, at: now };
      const focused = focusedThreadsOf(latest.current.state, isPageAttended());
      lastFocusSig.current = focused.join(",");
      const body = presenceBody(
        Intl.DateTimeFormat().resolvedOptions().timeZone,
        sentLanguage.current,
        chat,
        typing,
        focused.length === 1 && focused[0] === chat ? undefined : focused,
      );
      void api("/api/presence/active", { method: "POST", body: JSON.stringify(body) }).then((answer) => {
        const live = latest.current;
        const target = existingThreadTarget(openTarget(answer), live.state);
        if (target && !live.state.newChat && selection(live.state) === sentFrom) openThread(live.dispatch, target, live.state, live.showThreads);
      }, () => {});
    };
    const onActivity = (event: Event) => {
      const chat = composerKey(event) ? openChat(latest.current.state) : undefined;
      if (chat && dueTyping(lastTyping.current, chat, Date.now())) ping(true, true);
      else ping();
      syncFocus(event?.type === "focus" ? true : isPageAttended(), false);
    };
    const onBlur = () => {
      if (document.visibilityState === "visible" && (isStandalonePwa() || document.activeElement?.tagName === "IFRAME")) return;
      syncFocus(false, true);
    };
    const onPageHide = () => { syncFocus(false, true); };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        ping();
        syncFocus(isPageAttended(), false);
      } else if (lastFocusSig.current !== null) {
        syncFocus(false, true);
      }
    };
    pingNow.current = () => ping(true);
    syncFocusNow.current = syncFocus;
    onVisible();
    const heartbeat = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const attended = isPageAttended() || document.activeElement?.tagName === "IFRAME";
      if (focusedThreadsOf(latest.current.state, attended).length === 0) return;
      syncFocus(true, false, true);
    }, FOCUS_HEARTBEAT_MS);
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true });
    window.addEventListener("blur", onBlur, { passive: true });
    window.addEventListener("pagehide", onPageHide, { passive: true });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(heartbeat);
      pingNow.current = () => {};
      syncFocusNow.current = () => {};
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [state.hydrated]);
  useEffect(() => {
    if (language !== sentLanguage.current) pingNow.current();
  }, [language]);
  useEffect(() => {
    if (!state.hydrated) return;
    if (lastFocusSig.current === null && document.visibilityState === "hidden") return;
    syncFocusNow.current();
  }, [state.hydrated, viewKey]);
  useEffect(() => {
    const reconnected = !wasConnected.current && state.connected;
    wasConnected.current = state.connected;
    if (!reconnected || !state.hydrated) return;
    if (document.visibilityState === "hidden") return;
    lastFocusSig.current = null;
    syncFocusNow.current(isPageAttended(), false, true);
  }, [state.hydrated, state.connected]);
}
