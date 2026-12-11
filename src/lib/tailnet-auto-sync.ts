// Same-account Tailscale computers synced automatically into this sidebar (electron/tailnet-auto-sync.mjs).
import { useEffect, useSyncExternalStore } from "react";
import type { TailnetAutoSyncState, TailnetSyncedBotRow, TailnetSyncedPeer } from "../../electron/tailnet-auto-sync.mjs";

export type { TailnetAutoSyncState, TailnetSyncedBotRow, TailnetSyncedPeer };

export const syncedBotKey = (peerId: string, botId: string): string => `${peerId}:${botId}`;

export function matchingSyncedRows(rows: readonly TailnetSyncedBotRow[], query: string): TailnetSyncedBotRow[] {
  const wanted = query.trim().toLowerCase();
  return wanted
    ? rows.filter((row) =>
      row.name.toLowerCase().includes(wanted)
      || (row.title ?? "").toLowerCase().includes(wanted)
      || row.peerName.toLowerCase().includes(wanted))
    : [...rows];
}

const bridge = () => (typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.tailnetSync);

let known: TailnetAutoSyncState | null = null;
let watching = 0;
let unsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();
const publish = (next: TailnetAutoSyncState | null) => {
  known = next;
  for (const listener of listeners) listener();
};
const read = () => {
  void bridge()?.state().then(publish, () => publish(null));
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTailnetAutoSync(): TailnetAutoSyncState | null {
  useEffect(() => {
    const page = bridge();
    if (!page) return;
    if (watching++ === 0) {
      unsubscribe = page.onChanged(read);
      window.addEventListener("focus", read);
      read();
    }
    return () => {
      if (--watching > 0) return;
      unsubscribe?.();
      unsubscribe = null;
      window.removeEventListener("focus", read);
    };
  }, []);
  return useSyncExternalStore(subscribe, () => known, () => null);
}

export async function refreshTailnetAutoSync(): Promise<TailnetAutoSyncState | null> {
  const page = bridge();
  if (!page) return null;
  const next = await page.refresh().catch(() => null);
  if (next) publish(next);
  return next;
}

export function openTailnetSyncedBot(_peerId: string, _botId: string): void {
  // Replaced by seamless in-place peer switching via /api/peers/:peerId/proxy; no full-page navigation.
}

export function resetTailnetAutoSyncForTest(): void {
  known = null;
  listeners.clear();
}
