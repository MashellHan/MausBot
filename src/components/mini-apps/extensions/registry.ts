import type {
  MiniAppBridgeDocumentContext,
  MiniAppBridgeMountContext,
  MiniAppBridgeMountHandle,
  MiniAppExtension,
  MiniAppExtensionRegistry,
} from "./types";

export function createMiniAppExtensionRegistry(): MiniAppExtensionRegistry {
  let ordered: MiniAppExtension[] = [];
  const insertionOrder = new Map<string, number>();
  const listeners = new Set<() => void>();
  let seq = 0;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const resort = (items: MiniAppExtension[]) =>
    [...items].sort(
      (a, b) => (a.order ?? 0) - (b.order ?? 0) || (insertionOrder.get(a.id) ?? 0) - (insertionOrder.get(b.id) ?? 0),
    );

  return {
    register(extension) {
      if (!insertionOrder.has(extension.id)) {
        insertionOrder.set(extension.id, ++seq);
      }
      ordered = resort([...ordered.filter((item) => item.id !== extension.id), extension]);
      notify();
      return () => {
        const current = ordered.find((item) => item.id === extension.id);
        if (current !== extension) return;
        ordered = ordered.filter((item) => item.id !== extension.id);
        insertionOrder.delete(extension.id);
        notify();
      };
    },
    list() {
      return ordered;
    },
    get(id) {
      return ordered.find((item) => item.id === id);
    },
    clear() {
      if (ordered.length === 0) return;
      ordered = [];
      insertionOrder.clear();
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    documentScripts(ctx: MiniAppBridgeDocumentContext) {
      const scripts: string[] = [];
      for (const ext of ordered) {
        const bridge = ext.slots["miniApp.frame.bridge"];
        if (!bridge?.documentScripts) continue;
        for (const script of bridge.documentScripts(ctx)) {
          if (typeof script === "string" && script.length > 0) scripts.push(script);
        }
      }
      return scripts;
    },
    mountBridges(ctx: MiniAppBridgeMountContext): MiniAppBridgeMountHandle {
      const releaseFrame = ctx.channel?.registerFrame(ctx);
      const handles: MiniAppBridgeMountHandle[] = [];
      for (const ext of ordered) {
        const bridge = ext.slots["miniApp.frame.bridge"];
        if (!bridge?.mount) continue;
        const handle = bridge.mount(ctx);
        if (handle) handles.push(handle);
      }
      return {
        onMessage(event) {
          for (const handle of handles) {
            if (handle.onMessage?.(event)) return true;
          }
          return false;
        },
        onInitialized() {
          for (const handle of handles) handle.onInitialized?.();
        },
        onUpdate(state, document) {
          for (const handle of handles) handle.onUpdate?.(state, document);
        },
        dispose() {
          for (const handle of handles) handle.dispose?.();
          releaseFrame?.();
        },
      };
    },
  };
}

export const miniAppExtensionRegistry: MiniAppExtensionRegistry = createMiniAppExtensionRegistry();
