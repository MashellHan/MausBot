import type { ComponentType, ReactNode } from "react";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../../shared/mini-apps";
import type { MiniAppsBotContext } from "../mini-app-bot-pin";

export const MINI_APP_SLOT_HEADER_ACTIONS = "miniApp.header.actions" as const;
export const MINI_APP_SLOT_FRAME_DRAWER = "miniApp.frame.drawer" as const;
export const MINI_APP_SLOT_FRAME_BRIDGE = "miniApp.frame.bridge" as const;

export type MiniAppSlotName =
  | typeof MINI_APP_SLOT_HEADER_ACTIONS
  | typeof MINI_APP_SLOT_FRAME_DRAWER
  | typeof MINI_APP_SLOT_FRAME_BRIDGE;

export interface MiniAppHostExtensionSnapshot {
  app: MiniAppSummary | null;
  document: MiniAppDocument | null;
  appState: MiniAppState | null;
  bot?: MiniAppsBotContext;
  storageKey?: string | null;
  canRestore: boolean;
  onRestorePrevious?: () => void;
  onRefresh?: () => void;
  supportsPointing: boolean;
}

export interface MiniAppBridgeChannel {
  registerFrame(frame: MiniAppBridgeMountContext): () => void;
  publish(topic: string, payload: unknown): void;
  subscribe(topic: string, listener: (payload: unknown) => void): () => void;
  postToActiveFrames(message: unknown): void;
}

export interface MiniAppBridgeDocumentContext {
  document: MiniAppDocument;
}

export interface MiniAppBridgeMountContext {
  document: MiniAppDocument;
  state: MiniAppState;
  iframe: HTMLIFrameElement;
  channel: MiniAppBridgeChannel | null;
  getInitialized(): boolean;
  postToFrame(message: unknown): void;
}

export interface MiniAppBridgeMountHandle {
  onMessage?(event: MessageEvent): boolean;
  onInitialized?(): void;
  onUpdate?(state: MiniAppState, document: MiniAppDocument): void;
  dispose?(): void;
}

export interface MiniAppSlotRenderContext {
  host: MiniAppHostExtensionSnapshot;
}

export interface MiniAppExtension {
  id: string;
  order?: number;
  Provider?: ComponentType<{ host: MiniAppHostExtensionSnapshot; children: ReactNode }>;
  slots: {
    [MINI_APP_SLOT_HEADER_ACTIONS]?: (ctx: MiniAppSlotRenderContext) => ReactNode;
    [MINI_APP_SLOT_FRAME_DRAWER]?: (ctx: MiniAppSlotRenderContext) => ReactNode;
    [MINI_APP_SLOT_FRAME_BRIDGE]?: {
      documentScripts?(ctx: MiniAppBridgeDocumentContext): readonly string[];
      mount?(ctx: MiniAppBridgeMountContext): MiniAppBridgeMountHandle | void;
    };
  };
}

export interface MiniAppExtensionRegistry {
  register(extension: MiniAppExtension): () => void;
  list(): readonly MiniAppExtension[];
  get(id: string): MiniAppExtension | undefined;
  clear(): void;
  subscribe(listener: () => void): () => void;
  documentScripts(ctx: MiniAppBridgeDocumentContext): string[];
  mountBridges(ctx: MiniAppBridgeMountContext): MiniAppBridgeMountHandle;
}
