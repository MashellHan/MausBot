import type { LinkState } from "./link.ts";
import { stateSchema } from "./link.ts";

export function readLinkState(raw: unknown, environmentId?: string, log?: (line: string) => void): LinkState | null {
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) return null;
  const loaded = parsed.data;
  if (!environmentId) return loaded;
  if (loaded.self.id !== environmentId) {
    log?.(`bot-link: saved record names this place as another (${loaded.self.id}), not ${environmentId}; ignoring it`);
    return null;
  }
  const drop = new Set(Object.entries(loaded.peers).filter(([, peer]) => peer.place.id === environmentId).map(([key]) => key));
  if (drop.size === 0) return loaded;
  const peers = Object.fromEntries(Object.entries(loaded.peers).filter(([key]) => !drop.has(key)));
  if (Object.keys(peers).length === 0) return null;
  const threads = Object.fromEntries(Object.entries(loaded.threads).filter(([key]) => !drop.has(key.split(":")[0]!)));
  const work = Object.fromEntries(Object.entries(loaded.work).filter(([, entry]) => !drop.has(entry.peer)));
  return { ...loaded, peers, threads, work };
}

