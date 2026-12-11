import { useEffect, useRef, useState } from "react";
import type { Action } from "@/state/store";
import {
  hasSavedComputerPanelView,
  readComputerPanelView,
  writeComputerPanelView,
  type ComputerPanelView,
} from "@/lib/computer-panel-view";

const STORAGE_PREFIX = "omb-mini-app-bot-pin";
const CHANGE_EVENT = "omb-mini-app-bot-pin-change";

export type MiniAppsBotContext = {
  id: string;
  name: string;
};

function storageKey(botId: string): string {
  return `${STORAGE_PREFIX}:${botId}`;
}

export function readPinnedMiniApp(
  botId: string | null | undefined,
  storage: Pick<Storage, "getItem"> = localStorage,
): string | null {
  if (!botId) return null;
  try {
    const value = storage.getItem(storageKey(botId))?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function writePinnedMiniApp(
  botId: string,
  appId: string | null,
  storage: Pick<Storage, "setItem" | "removeItem"> = localStorage,
): void {
  if (!botId) return;
  const trimmed = appId?.trim() || null;
  try {
    if (trimmed) storage.setItem(storageKey(botId), trimmed);
    else storage.removeItem(storageKey(botId));
  } catch {
    // Storage may be unavailable or full.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { botId, appId: trimmed } }));
  }
}

export function togglePinnedMiniApp(
  botId: string,
  appId: string,
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = localStorage,
): string | null {
  const current = readPinnedMiniApp(botId, storage);
  const next = current === appId ? null : appId;
  writePinnedMiniApp(botId, next, storage);
  if (next) writeComputerPanelView(botId, "mini-apps", storage);
  return next;
}

export function usePinnedMiniApp(botId: string | null | undefined): string | null {
  const [pinnedId, setPinnedId] = useState<string | null>(() => readPinnedMiniApp(botId));
  useEffect(() => {
    setPinnedId(readPinnedMiniApp(botId));
    if (!botId || typeof window === "undefined") return;
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; appId?: string | null }>).detail;
      if (detail?.botId !== botId) return;
      setPinnedId(detail.appId ?? null);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === storageKey(botId)) setPinnedId(readPinnedMiniApp(botId));
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [botId]);
  return pinnedId;
}

export function initialBotPanelView(
  viewId: string,
  botId: string,
  defaultView?: ComputerPanelView,
  remotePwa = false,
  storage: Pick<Storage, "getItem"> = localStorage,
): ComputerPanelView {
  if (hasSavedComputerPanelView(viewId, storage)) {
    return readComputerPanelView(viewId, storage, defaultView ?? "computer");
  }
  if (!remotePwa && viewId === botId && readPinnedMiniApp(botId, storage)) {
    return "mini-apps";
  }
  return readComputerPanelView(viewId, storage, defaultView ?? "computer");
}

export function useBotPinnedMiniAppSelection(options: {
  botId: string | undefined;
  apps: Array<{ id: string }> | null;
  requestedApp?: { id: string; nonce: number };
  onSelect(appId: string): void;
}): void {
  const { botId, apps, requestedApp, onSelect } = options;
  const appliedForBot = useRef<string | null>(null);
  const lastRequestNonce = useRef<number | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  useEffect(() => {
    if (!botId) {
      appliedForBot.current = null;
      return;
    }
    if (!apps) return;
    const isFreshRequest = Boolean(
      requestedApp
      && requestedApp.nonce !== lastRequestNonce.current
      && apps.some((app) => app.id === requestedApp.id),
    );
    if (requestedApp) lastRequestNonce.current = requestedApp.nonce;
    if (appliedForBot.current === botId) return;
    appliedForBot.current = botId;
    if (isFreshRequest) return;
    const pinned = readPinnedMiniApp(botId);
    if (!pinned) return;
    if (apps.some((app) => app.id === pinned)) {
      onSelectRef.current(pinned);
    } else {
      writePinnedMiniApp(botId, null);
    }
  }, [botId, apps, requestedApp]);
}

export function useAutoOpenPinnedMiniApp(options: {
  botId: string | undefined;
  activeView: string;
  hydrated: boolean;
  enabled: boolean;
  blocked: boolean;
  computerOpen: boolean;
  dispatch: (action: Action) => void;
}): void {
  const { botId, activeView, hydrated, enabled, blocked, computerOpen, dispatch } = options;
  const lastOpenedFor = useRef<string | null>(null);
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!hydrated || !enabled || activeView !== "chat" || !botId) {
      if (activeView !== "chat" || !botId) {
        lastOpenedFor.current = null;
        autoOpened.current = false;
      }
      return;
    }
    if (blocked) return;
    if (lastOpenedFor.current === botId) {
      if (!computerOpen) autoOpened.current = false;
      return;
    }
    lastOpenedFor.current = botId;
    if (readPinnedMiniApp(botId)) {
      if (!computerOpen) {
        autoOpened.current = true;
        dispatch({ type: "toggleComputer", open: true });
      }
      return;
    }
    if (autoOpened.current) {
      autoOpened.current = false;
      if (computerOpen) dispatch({ type: "toggleComputer", open: false });
    }
  }, [botId, activeView, hydrated, enabled, blocked, computerOpen, dispatch]);
}
