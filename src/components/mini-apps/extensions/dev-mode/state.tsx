import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { api, useStore, type Bot, type Message } from "@/state/store";
import { openBotThread } from "@/state/thread-navigation";
import {
  marksMessage,
  POINT_LIMITS,
  pointMessage,
  type PointMark,
  type PointedPart,
  type PointRect,
  type PointSelectionState,
} from "../../../../../shared/app-frame/point";
import type { MiniAppDevContext } from "../../../../../shared/mini-apps";
import { miniAppDisplayName } from "../../mini-app-display";
import { useMiniAppBridgeChannel } from "../host";
import type { MiniAppHostExtensionSnapshot } from "../types";
import {
  DEV_MODE_BRIDGE_EVENT_TOPIC,
  DEV_MODE_BRIDGE_SYNC_TOPIC,
  DEV_MODE_POINTING_TOPIC,
  DEV_MODE_PROBE_REGION_TOPIC,
  type DevModeFrameEventPayload,
} from "./bridge";
import { resolveDevModeTargetBot } from "./target-bot";

const DEV_MODE_OPEN_KEY = "omb-mini-app-dev-mode-open";

export interface DevModePointedChip extends PointedPart {
  id: string;
  appId: string;
  rev: number;
  note?: string;
}

export type DevModeThreadMode = "active" | "dedicated";

export interface DevModeSentPreview {
  sendId: string;
  botId: string;
  threadId: string;
  text: string;
  at: number;
  pointedCount: number;
}

interface AppDraft {
  text: string;
  chips: DevModePointedChip[];
  manualBotId: string | null;
  threadMode: DevModeThreadMode;
  dedicatedThreadByBot: Record<string, string>;
  editingChipId: string | null;
  baselineVersion: { revision: number; templateVersion: number } | null;
  localSent: DevModeSentPreview[];
}

const EMPTY_DRAFT: AppDraft = {
  text: "",
  chips: [],
  manualBotId: null,
  threadMode: "active",
  dedicatedThreadByBot: {},
  editingChipId: null,
  baselineVersion: null,
  localSent: [],
};

function readSavedOpen(): boolean {
  try {
    const raw = localStorage.getItem(DEV_MODE_OPEN_KEY);
    return raw === "1" || raw === "true";
  } catch {
    return false;
  }
}

function writeSavedOpen(open: boolean): void {
  try {
    localStorage.setItem(DEV_MODE_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Storage may be unavailable.
  }
}

export interface DevModeContextValue {
  open: boolean;
  setOpen(next: boolean): void;
  toggleOpen(): void;
  popoverOpen: boolean;
  setPopoverOpen(next: boolean): void;
  historyOpen: boolean;
  setHistoryOpen(next: boolean): void;
  anchorRect: PointRect | null;
  setAnchorRect(rect: PointRect | null): void;
  probeRegion(rect: PointRect): void;
  pointing: boolean;
  setPointing(next: boolean): void;
  togglePointing(): void;
  selectionState: PointSelectionState;
  text: string;
  setText(next: string): void;
  chips: readonly DevModePointedChip[];
  editingChipId: string | null;
  setEditingChipId(id: string | null): void;
  setChipNote(id: string, note: string): void;
  removeChip(id: string): void;
  clearChips(): void;
  bots: readonly Bot[];
  targetBot: Bot | null;
  setTargetBotId(botId: string): void;
  threadMode: DevModeThreadMode;
  setThreadMode(mode: DevModeThreadMode): void;
  effectiveThreadId: string | null;
  previewMessages: readonly Message[];
  localSent: readonly DevModeSentPreview[];
  botActivity: "idle" | "thinking" | "working" | "done";
  sending: boolean;
  sendError: string;
  send(): Promise<void>;
  openInChat(): void;
  baselineVersion: { revision: number; templateVersion: number } | null;
  dismissVersionPill(): void;
  versionPillDismissed: boolean;
}

const DevModeContext = createContext<DevModeContextValue | null>(null);

export function useDevMode(): DevModeContextValue | null {
  return useContext(DevModeContext);
}

function samePointedTarget(left: DevModePointedChip, right: Omit<DevModePointedChip, "id">): boolean {
  if (left.appId !== right.appId || left.selector !== right.selector) return false;
  if (!left.range || !right.range) return !left.range && !right.range;
  return left.rev === right.rev
    && left.range.start === right.range.start
    && left.range.end === right.range.end
    && left.range.fingerprint === right.range.fingerprint;
}

function marksForApp(chips: readonly DevModePointedChip[], appId: string | null, rev: number): PointMark[] {
  if (!appId) return [];
  return chips.map((chip) => {
    if (chip.appId !== appId || chip.rev !== rev) return "";
    return chip.range ? { selector: chip.selector, range: chip.range } : chip.selector;
  });
}

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches("input, textarea, select"));
}

export function DevModeProvider({
  host,
  children,
}: {
  host: MiniAppHostExtensionSnapshot;
  children: ReactNode;
}) {
  const { state, dispatch } = useStore();
  const channel = useMiniAppBridgeChannel();
  const [open, setOpenState] = useState<boolean>(() => readSavedOpen());
  const [pointing, setPointingState] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<PointRect | null>(null);
  const [versionPillDismissed, setVersionPillDismissed] = useState(false);
  const [selectionState, setSelectionState] = useState<PointSelectionState>("none");
  const [drafts, setDrafts] = useState<Record<string, AppDraft>>({});
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [fetchedMessages, setFetchedMessages] = useState<Record<string, Message[]>>({});

  const bots = useMemo(() => (state?.bots ?? []).filter((bot) => !bot.hidden), [state?.bots]);
  const app = host.app;
  const appId = app?.id ?? null;
  const currentRevision = host.appState?.revision ?? app?.revision ?? 0;
  const currentTemplateVersion = host.document?.app.templateVersion ?? app?.templateVersion ?? 0;

  const draft = appId ? (drafts[appId] ?? EMPTY_DRAFT) : EMPTY_DRAFT;
  const activeChatBotId = state?.selectedId ?? host.bot?.id ?? null;

  const targetBot = useMemo(() => {
    if (draft.manualBotId) {
      const manual = bots.find((bot) => bot.id === draft.manualBotId);
      if (manual) return manual;
    }
    return resolveDevModeTargetBot(app, bots, activeChatBotId);
  }, [draft.manualBotId, app, bots, activeChatBotId]);

  const dedicatedTitle = app ? t("computer.miniApps.devMode.threadTitle", { title: miniAppDisplayName(app) }) : "";

  const effectiveThreadId = useMemo(() => {
    if (!targetBot) return null;
    if (draft.threadMode === "active") return targetBot.threadId;
    const remembered = draft.dedicatedThreadByBot[targetBot.id];
    if (remembered) {
      const rememberedTask = targetBot.tasks?.find((task) => task.threadId === remembered);
      if (!rememberedTask || rememberedTask.archivedAt === undefined) return remembered;
    }
    const existing = targetBot.tasks?.find(
      (task) => task.archivedAt === undefined && task.title === dedicatedTitle,
    );
    return existing?.threadId ?? null;
  }, [targetBot, draft.threadMode, draft.dedicatedThreadByBot, dedicatedTitle]);

  const updateDraft = useCallback((id: string, updater: (prev: AppDraft) => AppDraft) => {
    setDrafts((prev) => ({
      ...prev,
      [id]: updater(prev[id] ?? EMPTY_DRAFT),
    }));
  }, []);

  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    writeSavedOpen(next);
    if (next) {
      if (host.supportsPointing) {
        setPointingState(true);
      } else {
        setPopoverOpen(true);
      }
      setHistoryOpen(false);
    } else {
      setPointingState(false);
      setPopoverOpen(false);
      setHistoryOpen(false);
      setAnchorRect(null);
      setSelectionState("none");
    }
  }, [host.supportsPointing]);

  const toggleOpen = useCallback(() => {
    setOpen(!open);
  }, [open, setOpen]);

  const setPointing = useCallback((next: boolean) => {
    if (next && !host.supportsPointing) return;
    setPointingState(next);
    setSelectionState("none");
  }, [host.supportsPointing]);

  const togglePointing = useCallback(() => {
    setPointing(!pointing);
  }, [pointing, setPointing]);

  const probeRegion = useCallback((rect: PointRect) => {
    if (!channel || !host.supportsPointing) return;
    channel.publish(DEV_MODE_PROBE_REGION_TOPIC, rect);
  }, [channel, host.supportsPointing]);

  const dismissVersionPill = useCallback(() => {
    setVersionPillDismissed(true);
  }, []);

  // Turn pointing off when switching Mini Apps or losing HTML frame support.
  useEffect(() => {
    setPointingState(false);
    setPopoverOpen(false);
    setHistoryOpen(false);
    setAnchorRect(null);
    setVersionPillDismissed(false);
    setSelectionState("none");
    setSendError("");
  }, [appId, host.supportsPointing]);

  // Record baseline version when Ask Bot is used for an app so live updates highlight vX -> vY.
  useEffect(() => {
    if ((!open && !popoverOpen && !historyOpen && draft.localSent.length === 0) || !appId || !app) return;
    updateDraft(appId, (prev) => {
      if (prev.baselineVersion) return prev;
      return {
        ...prev,
        baselineVersion: { revision: currentRevision, templateVersion: currentTemplateVersion },
      };
    });
  }, [open, popoverOpen, historyOpen, draft.localSent.length, appId, app, currentRevision, currentTemplateVersion, updateDraft]);

  // Reset dismissed state when a new version lands.
  useEffect(() => {
    setVersionPillDismissed(false);
  }, [currentRevision, currentTemplateVersion]);

  const pointingRef = useRef(pointing);
  pointingRef.current = pointing;
  const openRef = useRef(open);
  openRef.current = open;
  const appIdRef = useRef(appId);
  appIdRef.current = appId;
  const revRef = useRef(currentRevision);
  revRef.current = currentRevision;
  const chipsRef = useRef(draft.chips);
  chipsRef.current = draft.chips;

  const pushBridgeState = useCallback(() => {
    if (!channel) return;
    channel.publish(DEV_MODE_POINTING_TOPIC, pointingRef.current);
    channel.postToActiveFrames(pointMessage(pointingRef.current));
    channel.postToActiveFrames(marksMessage(marksForApp(chipsRef.current, appIdRef.current, revRef.current)));
  }, [channel]);

  useEffect(() => {
    pushBridgeState();
  }, [pushBridgeState, pointing, draft.chips, appId, currentRevision, host.supportsPointing]);

  useEffect(() => {
    if (!channel) return;
    const unsubSync = channel.subscribe(DEV_MODE_BRIDGE_SYNC_TOPIC, () => {
      pushBridgeState();
    });
    const unsubEvent = channel.subscribe(DEV_MODE_BRIDGE_EVENT_TOPIC, (raw) => {
      const payload = raw as DevModeFrameEventPayload | null;
      if (!payload || payload.appId !== appIdRef.current) return;
      const ev = payload.event;
      if (ev.kind === "ended") {
        setPointingState(false);
        setSelectionState("none");
        return;
      }
      if (!pointingRef.current) return;
      if (ev.kind === "selection") {
        setSelectionState(ev.state);
        return;
      }
      if (ev.kind === "pointed" && appIdRef.current) {
        const targetId = appIdRef.current;
        const rev = payload.revision;
        let hitLimit = false;
        updateDraft(targetId, (prev) => {
          const nextItem: Omit<DevModePointedChip, "id"> = { appId: targetId, rev, ...ev.part };
          const existingIndex = prev.chips.findIndex((item) => samePointedTarget(item, nextItem));
          if (existingIndex >= 0) {
            return {
              ...prev,
              chips: prev.chips.map((item, index) => (index === existingIndex ? { ...item, ...nextItem } : item)),
            };
          }
          if (prev.chips.length >= POINT_LIMITS.perMessage) {
            hitLimit = true;
            return prev;
          }
          return {
            ...prev,
            chips: [...prev.chips, { ...nextItem, id: randomUuid() }],
          };
        });
        if (ev.part.rect) setAnchorRect(ev.part.rect);
        setPopoverOpen(true);
        setHistoryOpen(false);
        if (hitLimit) setPointingState(false);
      }
    });
    return () => {
      unsubSync();
      unsubEvent();
    };
  }, [channel, pushBridgeState, updateDraft]);

  const popoverOpenRef = useRef(popoverOpen);
  popoverOpenRef.current = popoverOpen;
  const historyOpenRef = useRef(historyOpen);
  historyOpenRef.current = historyOpen;

  // Escape closes popover/history first, then exits pointing mode / Ask Bot.
  useEffect(() => {
    if (!pointing && !open && !popoverOpen && !historyOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches?.("[data-mini-app-dev-chip-note-input]")) return;
      if (popoverOpenRef.current) {
        event.preventDefault();
        event.stopPropagation();
        setPopoverOpen(false);
        return;
      }
      if (historyOpenRef.current) {
        event.preventDefault();
        event.stopPropagation();
        setHistoryOpen(false);
        return;
      }
      if (pointingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        setPointingState(false);
        setSelectionState("none");
        setOpen(false);
        return;
      }
      if (!openRef.current) return;
      const insideOverlay = Boolean(target?.closest?.("[data-mini-app-dev-drawer], [data-mini-app-dev-popover], [data-mini-app-dev-history]"));
      if (!insideOverlay && isTypingTarget(event.target)) return;
      if (insideOverlay || !document.querySelector("[data-mini-app-maximized='true']")) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pointing, open, popoverOpen, historyOpen, setOpen]);

  // Fetch non-active dedicated thread history when needed.
  const activeTask = targetBot?.tasks?.find((task) => task.threadId === effectiveThreadId);
  const dedicatedBusy = Boolean(effectiveThreadId && effectiveThreadId !== targetBot?.threadId && activeTask?.busy);
  const dedicatedStamp = activeTask?.updatedAt ?? 0;

  useEffect(() => {
    if ((!open && !historyOpen && !popoverOpen) || !effectiveThreadId || !targetBot || effectiveThreadId === targetBot.threadId) return;
    let active = true;
    void api<{ messages?: Message[] }>(`/api/threads/${encodeURIComponent(effectiveThreadId)}/messages?limit=30`, {
      background: true,
      timeoutMs: 10_000,
    }).then((res) => {
      if (active && Array.isArray(res?.messages)) {
        setFetchedMessages((prev) => ({ ...prev, [effectiveThreadId]: res.messages! }));
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [open, effectiveThreadId, targetBot?.id, targetBot?.threadId, dedicatedBusy, dedicatedStamp]);

  const previewMessages = useMemo(() => {
    if (!effectiveThreadId || !targetBot) return [];
    let base: Message[];
    if (effectiveThreadId === targetBot.threadId) {
      base = targetBot.messages ?? [];
    } else {
      base = fetchedMessages[effectiveThreadId] ?? [];
      const buffered = state?.backgroundThreadEvents?.[effectiveThreadId] ?? [];
      if (buffered.length > 0) {
        const map = new Map(base.map((m) => [m.id, m]));
        for (const ev of buffered) {
          if (ev.type === "messageAdded" || ev.type === "messagePatched") {
            map.set(ev.message.id, ev.message);
          }
        }
        base = [...map.values()].sort((a, b) => a.at - b.at);
      }
    }
    return base.filter((m) => m.kind === "text" || (m.kind === "activity" && m.tool?.name)).slice(-12);
  }, [effectiveThreadId, targetBot, fetchedMessages, state?.backgroundThreadEvents]);

  const botActivity = useMemo<"idle" | "thinking" | "working" | "done">(() => {
    if (sending) return "thinking";
    if (!targetBot || !effectiveThreadId) return "idle";
    const isActiveThread = effectiveThreadId === targetBot.threadId;
    const busy = isActiveThread ? Boolean(targetBot.busy) : Boolean(activeTask?.busy);
    if (busy) {
      return previewMessages.at(-1)?.role === "user" ? "thinking" : "working";
    }
    const last = previewMessages.at(-1);
    if (last?.role === "bot" && last.kind === "text") return "done";
    return "idle";
  }, [sending, targetBot, effectiveThreadId, activeTask?.busy, previewMessages]);

  const setText = useCallback((next: string) => {
    if (!appId) return;
    setSendError("");
    updateDraft(appId, (prev) => ({ ...prev, text: next }));
  }, [appId, updateDraft]);

  const setEditingChipId = useCallback((id: string | null) => {
    if (!appId) return;
    updateDraft(appId, (prev) => ({ ...prev, editingChipId: id }));
  }, [appId, updateDraft]);

  const setChipNote = useCallback((id: string, note: string) => {
    if (!appId) return;
    const clipped = Array.from(note).slice(0, POINT_LIMITS.note).join("");
    updateDraft(appId, (prev) => ({
      ...prev,
      chips: prev.chips.map((chip) => {
        if (chip.id !== id) return chip;
        const { note: _old, ...rest } = chip;
        return clipped.trim() ? { ...rest, note: clipped } : rest;
      }),
    }));
  }, [appId, updateDraft]);

  const removeChip = useCallback((id: string) => {
    if (!appId) return;
    updateDraft(appId, (prev) => ({
      ...prev,
      chips: prev.chips.filter((chip) => chip.id !== id),
      editingChipId: prev.editingChipId === id ? null : prev.editingChipId,
    }));
  }, [appId, updateDraft]);

  const clearChips = useCallback(() => {
    if (!appId) return;
    updateDraft(appId, (prev) => ({ ...prev, chips: [], editingChipId: null }));
  }, [appId, updateDraft]);

  const setTargetBotId = useCallback((botId: string) => {
    if (!appId) return;
    updateDraft(appId, (prev) => ({ ...prev, manualBotId: botId }));
  }, [appId, updateDraft]);

  const setThreadMode = useCallback((mode: DevModeThreadMode) => {
    if (!appId) return;
    updateDraft(appId, (prev) => ({ ...prev, threadMode: mode }));
  }, [appId, updateDraft]);

  const send = useCallback(async () => {
    if (!app || !appId || !targetBot || sending) return;
    const trimmed = draft.text.trim();
    if (!trimmed) return;
    setSending(true);
    setSendError("");
    try {
      let threadId = effectiveThreadId;
      if (draft.threadMode === "dedicated" && !threadId) {
        const created = await api<{ bot?: Bot; task?: { threadId: string } }>(`/api/bots/${encodeURIComponent(targetBot.id)}/tasks`, {
          method: "POST",
          body: JSON.stringify({ title: dedicatedTitle, select: false }),
          timeoutMs: 15_000,
        });
        if (created?.bot) {
          dispatch({ type: "botPatched", bot: created.bot });
        }
        threadId = created?.task?.threadId ?? null;
        if (!threadId) throw new Error(t("computer.miniApps.devMode.sendFailed"));
        updateDraft(appId, (prev) => ({
          ...prev,
          dedicatedThreadByBot: { ...prev.dedicatedThreadByBot, [targetBot.id]: threadId! },
        }));
      }
      threadId = threadId ?? targetBot.threadId;
      const sendId = randomUuid();
      const miniAppContext: MiniAppDevContext = {
        appId: app.id,
        slug: app.slug,
        title: app.title,
        revision: currentRevision,
        templateVersion: currentTemplateVersion,
        responsibleBotId: app.responsibleBotId ?? null,
        ...(draft.chips.length > 0
          ? {
              pointed: draft.chips.map((chip) => ({
                tag: chip.tag,
                role: chip.role,
                text: chip.text,
                selector: chip.selector,
                html: chip.html,
                ...(chip.range ? { range: chip.range } : {}),
                ...(chip.rect ? { rect: chip.rect } : {}),
                ...(chip.region ? { region: chip.region } : {}),
                ...(chip.note?.trim() ? { note: chip.note.trim() } : {}),
              })),
            }
          : {}),
      };
      const res = await api<{ ok?: boolean; threadId?: string; message?: Message }>(`/api/bots/${encodeURIComponent(targetBot.id)}/messages`, {
        method: "POST",
        body: JSON.stringify({
          text: trimmed,
          threadId,
          sendId,
          miniAppContext,
        }),
        timeoutMs: 15_000,
      });
      const acceptedMessage = res?.message;
      if (acceptedMessage && threadId !== targetBot.threadId) {
        setFetchedMessages((prev) => {
          const existing = prev[threadId!] ?? [];
          if (existing.some((m) => m.id === acceptedMessage.id)) return prev;
          return { ...prev, [threadId!]: [...existing, acceptedMessage] };
        });
      }
      setPointingState(false);
      setPopoverOpen(false);
      setOpenState(false);
      writeSavedOpen(false);
      setSelectionState("none");
      updateDraft(appId, (prev) => ({
        ...prev,
        text: "",
        chips: [],
        editingChipId: null,
        localSent: [
          ...prev.localSent.slice(-9),
          { sendId, botId: targetBot.id, threadId, text: trimmed, at: Date.now(), pointedCount: draft.chips.length },
        ],
      }));
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : t("computer.miniApps.devMode.sendFailed"));
    } finally {
      setSending(false);
    }
  }, [
    app, appId, targetBot, sending, draft.text, draft.threadMode, draft.chips,
    effectiveThreadId, dedicatedTitle, currentRevision, currentTemplateVersion, dispatch, updateDraft,
  ]);

  const openInChat = useCallback(() => {
    if (!targetBot) return;
    const threadId = effectiveThreadId ?? targetBot.threadId;
    openBotThread(dispatch, targetBot, threadId, true);
  }, [targetBot, effectiveThreadId, dispatch]);

  const value = useMemo<DevModeContextValue>(() => ({
    open,
    setOpen,
    toggleOpen,
    popoverOpen,
    setPopoverOpen,
    historyOpen,
    setHistoryOpen,
    anchorRect,
    setAnchorRect,
    probeRegion,
    pointing,
    setPointing,
    togglePointing,
    selectionState,
    text: draft.text,
    setText,
    chips: draft.chips,
    editingChipId: draft.editingChipId,
    setEditingChipId,
    setChipNote,
    removeChip,
    clearChips,
    bots,
    targetBot,
    setTargetBotId,
    threadMode: draft.threadMode,
    setThreadMode,
    effectiveThreadId,
    previewMessages,
    localSent: draft.localSent,
    botActivity,
    sending,
    sendError,
    send,
    openInChat,
    baselineVersion: draft.baselineVersion,
    dismissVersionPill,
    versionPillDismissed,
  }), [
    open, setOpen, toggleOpen, popoverOpen, historyOpen, anchorRect, probeRegion, pointing, setPointing, togglePointing, selectionState,
    draft.text, setText, draft.chips, draft.editingChipId, setEditingChipId,
    setChipNote, removeChip, clearChips, bots, targetBot, setTargetBotId,
    draft.threadMode, setThreadMode, effectiveThreadId, previewMessages,
    draft.localSent, botActivity, sending, sendError, send, openInChat, draft.baselineVersion,
    dismissVersionPill, versionPillDismissed,
  ]);

  return <DevModeContext value={value}>{children}</DevModeContext>;
}
