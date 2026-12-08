import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { miniAppExtensionRegistry } from "./registry";
import type {
  MiniAppBridgeChannel,
  MiniAppBridgeMountContext,
  MiniAppExtension,
  MiniAppExtensionRegistry,
  MiniAppHostExtensionSnapshot,
} from "./types";

interface ExtensionsContextValue {
  host: MiniAppHostExtensionSnapshot;
  registry: MiniAppExtensionRegistry;
  channel: MiniAppBridgeChannel;
}

const ExtensionsContext = createContext<ExtensionsContextValue | null>(null);

function useExtensionsList(registry: MiniAppExtensionRegistry): readonly MiniAppExtension[] {
  return useSyncExternalStore(registry.subscribe, registry.list, registry.list);
}

export function useMiniAppExtensionHost(): MiniAppHostExtensionSnapshot | null {
  return useContext(ExtensionsContext)?.host ?? null;
}

export function useMiniAppBridgeChannel(): MiniAppBridgeChannel | null {
  return useContext(ExtensionsContext)?.channel ?? null;
}

export function MiniAppExtensionsProvider({
  registry = miniAppExtensionRegistry,
  host,
  children,
}: {
  registry?: MiniAppExtensionRegistry;
  host: Omit<MiniAppHostExtensionSnapshot, "supportsPointing">;
  children: ReactNode;
}) {
  const extensions = useExtensionsList(registry);
  const framesRef = useRef<Set<MiniAppBridgeMountContext>>(new Set());
  const subscribersRef = useRef<Map<string, Set<(payload: unknown) => void>>>(new Map());
  const [frameCount, setFrameCount] = useState(0);

  const channel = useMemo<MiniAppBridgeChannel>(() => ({
    registerFrame(frame) {
      framesRef.current.add(frame);
      setFrameCount(framesRef.current.size);
      return () => {
        if (framesRef.current.delete(frame)) {
          setFrameCount(framesRef.current.size);
        }
      };
    },
    publish(topic, payload) {
      const listeners = subscribersRef.current.get(topic);
      if (!listeners) return;
      for (const listener of listeners) listener(payload);
    },
    subscribe(topic, listener) {
      let set = subscribersRef.current.get(topic);
      if (!set) {
        set = new Set();
        subscribersRef.current.set(topic, set);
      }
      set.add(listener);
      return () => {
        const current = subscribersRef.current.get(topic);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) subscribersRef.current.delete(topic);
      };
    },
    postToActiveFrames(message) {
      for (const frame of framesRef.current) {
        frame.postToFrame(message);
      }
    },
  }), []);

  const snapshot = useMemo<MiniAppHostExtensionSnapshot>(
    () => ({
      app: host.app,
      document: host.document,
      appState: host.appState,
      bot: host.bot,
      storageKey: host.storageKey,
      canRestore: host.canRestore,
      onRestorePrevious: host.onRestorePrevious,
      onRefresh: host.onRefresh,
      supportsPointing: frameCount > 0,
    }),
    [
      host.app,
      host.document,
      host.appState,
      host.bot,
      host.storageKey,
      host.canRestore,
      host.onRestorePrevious,
      host.onRefresh,
      frameCount,
    ],
  );

  const value = useMemo<ExtensionsContextValue>(
    () => ({ host: snapshot, registry, channel }),
    [snapshot, registry, channel],
  );

  let wrapped = children;
  for (let index = extensions.length - 1; index >= 0; index -= 1) {
    const Provider = extensions[index]!.Provider;
    if (Provider) {
      wrapped = <Provider key={extensions[index]!.id} host={snapshot}>{wrapped}</Provider>;
    }
  }

  return <ExtensionsContext value={value}>{wrapped}</ExtensionsContext>;
}

export function MiniAppHeaderActionsSlot() {
  const ctx = useContext(ExtensionsContext);
  const registry = ctx?.registry ?? miniAppExtensionRegistry;
  const extensions = useExtensionsList(registry);
  if (!ctx) return null;
  const items = extensions
    .map((ext) => {
      const render = ext.slots["miniApp.header.actions"];
      if (!render) return null;
      const node = render({ host: ctx.host });
      return node ? <Fragment key={ext.id}>{node}</Fragment> : null;
    })
    .filter(Boolean);
  return items.length ? <>{items}</> : null;
}

export function MiniAppFrameDrawerSlot() {
  const ctx = useContext(ExtensionsContext);
  const registry = ctx?.registry ?? miniAppExtensionRegistry;
  const extensions = useExtensionsList(registry);
  if (!ctx) return null;
  const items = extensions
    .map((ext) => {
      const render = ext.slots["miniApp.frame.drawer"];
      if (!render) return null;
      const node = render({ host: ctx.host });
      return node ? <Fragment key={ext.id}>{node}</Fragment> : null;
    })
    .filter(Boolean);
  return items.length ? <>{items}</> : null;
}

export function useMiniAppExtensionCallback<T extends unknown[]>(
  fn: ((...args: T) => void) | undefined,
) {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: T) => ref.current?.(...args), []);
}
