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

type PresenceSource = AppState | { hydrated?: boolean; language?: string; read: () => AppState };
const readState = (source: PresenceSource): AppState => ("read" in source ? source.read() : source);

function selection(state: AppState): string {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const threadId = bot ? bot.switchingTo ?? bot.threadId : state.groups.find((group) => group.id === state.selectedId)?.threadId;
  return `${state.selectedId}\n${threadId ?? ""}\n${state.newChat?.session ?? ""}`;
}

/** The bot conversation open in front of the person, if one is: none while the bot's blank chat covers it. */
export function openChat(state: Pick<AppState, "bots" | "selectedId" | "newChat">): string | undefined {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  return bot && state.newChat?.botId !== bot.id ? bot.switchingTo ?? bot.threadId : undefined;
}

/** The bot whose blank chat is open in front of the person, if one is. */
export function openBlankChat(state: Pick<AppState, "selectedId" | "newChat">): string | undefined {
  return state.newChat && state.newChat.botId === state.selectedId ? state.newChat.botId : undefined;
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
export function usePresence(source: PresenceSource, dispatch: (action: Action) => void): void {
  const showThreads = useShowThreads();
  const lastPing = useRef<number | null>(null);
  const lastTyping = useRef<{ threadId: string; at: number } | null>(null);
  const lastFocusSig = useRef<string | null>(null);
  const language = shownLanguage("read" in source ? source.language : source.config?.language, useLanguageChoice());
  const latest = useRef({ source, dispatch, showThreads, language });
  latest.current = { source, dispatch, showThreads, language };
  const sentLanguage = useRef(language);
  const pingNow = useRef<() => void>(() => {});
  const syncFocusNow = useRef<(attended?: boolean, keepalive?: boolean, force?: boolean) => void>(() => {});
  const initialState = readState(source);
  const wasConnected = useRef(initialState.hydrated ? initialState.connected : false);
  const bot = initialState.bots.find((candidate) => candidate.id === initialState.selectedId);
  const primaryThread = bot ? bot.switchingTo ?? bot.threadId : initialState.groups.find((group) => group.id === initialState.selectedId)?.threadId ?? "";
  const forkThread = initialState.forkPanel?.ownerId === initialState.selectedId ? initialState.forkPanel.threadId : "";
  const viewKey = `${initialState.activeView}\n${initialState.selectedId}\n${primaryThread}\n${forkThread}`;

  useEffect(() => {
    if (!source.hydrated) return;
    const syncFocus = (attended = isPageAttended(), keepalive = false, force = false) => {
      const threads = focusedThreadsOf(readState(latest.current.source), attended);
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
      const current = readState(latest.current.source);
      const sentFrom = selection(current);
      sentLanguage.current = latest.current.language;
      const chat = openChat(current);
      if (typing && chat) lastTyping.current = { threadId: chat, at: now };
      const focused = focusedThreadsOf(current, isPageAttended());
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
        const liveState = readState(live.source);
        const target = existingThreadTarget(openTarget(answer), liveState);
        if (target && !liveState.newChat && selection(liveState) === sentFrom) openThread(live.dispatch, target, liveState, live.showThreads);
      }, () => {});
    };
    const onActivity = (event: Event) => {
      const current = composerKey(event) ? readState(latest.current.source) : undefined;
      const blank = current ? openBlankChat(current) : undefined;
      if (blank) latest.current.dispatch({ type: "prepareNewChat", botId: blank });
      const chat = current ? openChat(current) : undefined;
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
      const liveState = readState(latest.current.source);
      if (!liveState.connected || !isPageAttended()) return;
      if (focusedThreadsOf(liveState, true).length === 0) return;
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
  }, [source.hydrated]);
  useEffect(() => {
    if (language !== sentLanguage.current) pingNow.current();
  }, [language]);
  useEffect(() => {
    if (!source.hydrated) return;
    if (lastFocusSig.current === null && document.visibilityState === "hidden") return;
    syncFocusNow.current();
  }, [source.hydrated, viewKey]);
  useEffect(() => {
    const liveState = readState(source);
    const reconnected = !wasConnected.current && liveState.connected;
    wasConnected.current = liveState.connected;
    if (!reconnected || !source.hydrated) return;
    if (document.visibilityState === "hidden") return;
    lastFocusSig.current = null;
    syncFocusNow.current(isPageAttended(), false, true);
  }, [source.hydrated, initialState.connected]);
}
