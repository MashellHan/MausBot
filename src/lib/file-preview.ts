import { useCallback, useEffect, useRef } from "react";
import type { MessageAttachmentContext } from "@/components/AttachmentPreview";
import { useOptionalStoreRef } from "@/state/store-ref";
import { writeComputerPanelView } from "./computer-panel-view";
import { rememberComputerPanelOpen } from "./computer-panel-focus";
import { isRemotePwaMode } from "./pwa-transport";
import { tableDelimiter } from "./table-helpers";

export interface MessageFilePreview {
  kind?: "markdown" | "table" | "changes";
  path: string;
  /** Decoded host path for display and Finder reveal; server requests still use raw `path`. */
  displayPath?: string;
  name: string;
  message: MessageAttachmentContext;
  /** For "changes": the person's file this one is an edit of, in the message that attached it. */
  original?: { path: string; name: string; messageId: string };
}

export interface PanelFilePreview extends MessageFilePreview {
  botId: string;
  nonce: number;
  at: number;
  returnFocus: HTMLElement | null;
}

export function filePreviewKind(name: string, path = name): "markdown" | "table" | null {
  if (/\.(md|markdown)$/i.test(name) || /\.(md|markdown)$/i.test(path)) return "markdown";
  return tableDelimiter(name) || tableDelimiter(path) ? "table" : null;
}

let pending: PanelFilePreview | null = null;
let nonce = 0;
const takers = new Set<() => void>();

/** Wide-tablet Remote PWA split preview channel (`>= 1024px`). */
let splitPreviewActive = false;
let splitPreviewFile: PanelFilePreview | null = null;
const splitPreviewListeners = new Set<(file: PanelFilePreview | null) => void>();

function notifySplitPreview(): void {
  for (const listener of splitPreviewListeners) listener(splitPreviewFile);
}

/** Register whether the wide-tablet split preview container is currently mounted and able to take previews. */
export function setPwaSplitPreviewActive(active: boolean): void {
  splitPreviewActive = active;
  if (!active && splitPreviewFile) {
    splitPreviewFile = null;
    notifySplitPreview();
  }
}

export function isPwaSplitPreviewActive(): boolean {
  return splitPreviewActive;
}

export function openPwaSplitPreview(file: PanelFilePreview): boolean {
  if (!splitPreviewActive) return false;
  splitPreviewFile = file;
  notifySplitPreview();
  return true;
}

export function closePwaSplitPreview(): void {
  if (!splitPreviewFile) return;
  const returnFocus = splitPreviewFile.returnFocus;
  splitPreviewFile = null;
  notifySplitPreview();
  if (returnFocus?.isConnected) returnFocus.focus();
}

export function currentPwaSplitPreview(): PanelFilePreview | null {
  return splitPreviewFile;
}

export function subscribePwaSplitPreview(listener: (file: PanelFilePreview | null) => void): () => void {
  splitPreviewListeners.add(listener);
  return () => { splitPreviewListeners.delete(listener); };
}

export function useFilePreviewScope(botId: string | undefined, threadId: string | undefined, open: boolean): void {
  useEffect(() => {
    if (pending && (!open || pending.botId !== botId || pending.message.threadId !== threadId)) pending = null;
  }, [botId, threadId, open]);
  useEffect(() => {
    if (splitPreviewFile && (splitPreviewFile.botId !== botId || splitPreviewFile.message.threadId !== threadId)) {
      splitPreviewFile = null;
      notifySplitPreview();
    }
  }, [botId, threadId]);
}

export function usePanelFileRequest(botId: string, threadId: string, open: (file: PanelFilePreview) => void): void {
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const take = () => {
      const file = pending;
      if (!file || file.botId !== botId || file.message.threadId !== threadId) return;
      pending = null;
      if (Date.now() - file.at <= 10_000) latest.current(file);
    };
    take();
    takers.add(take);
    return () => { takers.delete(take); };
  }, [botId, threadId]);
}

export function useFilePanelOpener(): (file: MessageFilePreview, trigger: HTMLElement) => boolean {
  const store = useOptionalStoreRef();
  const latest = useRef(store);
  latest.current = store;
  return useCallback((file: MessageFilePreview, trigger: HTMLElement) => {
    const app = latest.current;
    const state = app?.state();
    const bot = state?.bots.find((candidate) => candidate.id === state.selectedId && candidate.threadId === file.message.threadId);
    if (!app || !bot) return false;
    if (file.kind !== "changes" && !filePreviewKind(file.name, file.path)) return false;
    if (isRemotePwaMode()) {
      if (!splitPreviewActive) return false;
      return openPwaSplitPreview({ ...file, botId: bot.id, nonce: ++nonce, at: Date.now(), returnFocus: trigger });
    }
    if (window.ogb?.remoteClient?.active) return false;
    pending = { ...file, botId: bot.id, nonce: ++nonce, at: Date.now(), returnFocus: trigger };
    if (!trigger.closest("[data-computer-panel]")) rememberComputerPanelOpen({ botId: bot.id, opener: trigger, tabs: false });
    writeComputerPanelView(bot.id, "files");
    for (const take of takers) take();
    app.dispatch({ type: "toggleComputer", open: true });
    return true;
  }, []);
}

export function useChangesPanelOpener(): (file: Omit<MessageFilePreview, "kind"> & { original: NonNullable<MessageFilePreview["original"]> }, trigger: HTMLElement) => boolean {
  const openPanel = useFilePanelOpener();
  return useCallback((file, trigger) => openPanel({ ...file, kind: "changes" }, trigger), [openPanel]);
}
