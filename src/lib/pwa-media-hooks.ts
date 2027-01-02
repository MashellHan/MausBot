// Lightweight callback registry so `pwa-config.ts` can invalidate `pwa-media.ts` without statically bundling it.

const mediaRevokeListeners = new Set<() => void>();

export function registerPwaMediaRevoker(listener: () => void): () => void {
  mediaRevokeListeners.add(listener);
  return () => {
    mediaRevokeListeners.delete(listener);
  };
}

export function runRegisteredPwaMediaRevokers(): void {
  for (const listener of mediaRevokeListeners) {
    try {
      listener();
    } catch {
    }
  }
}
