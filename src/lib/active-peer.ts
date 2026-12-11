// Active remote peer routing for seamless in-place bot switching.

let activePeerId: string | null = null;

export function getActivePeerId(): string | null {
  return activePeerId;
}

export function setActivePeerId(peerId: string | null): void {
  activePeerId = peerId && peerId.trim() ? peerId.trim() : null;
}

export function peerProxyBase(peerId: string): string {
  return `/api/peers/${encodeURIComponent(peerId)}/proxy`;
}

export function peerBotStoreId(peerId: string, botId: string): string {
  return `peer:${peerId}:${botId}`;
}

export function parsePeerBotStoreId(storeId: string): { peerId: string; botId: string } | null {
  if (!storeId.startsWith("peer:")) return null;
  const secondColon = storeId.indexOf(":", 5);
  if (secondColon <= 5 || secondColon >= storeId.length - 1) return null;
  return {
    peerId: storeId.slice(5, secondColon),
    botId: storeId.slice(secondColon + 1),
  };
}

/**
 * Rewrites a local `/api/...` path to route through `/api/peers/:peerId/proxy/api/...`
 * when an active remote peer is selected, unwrapping any namespaced `peer:<peerId>:<botId>` segment.
 */
export function resolvePeerApiPath(path: string, peerId: string | null = activePeerId): string {
  if (!peerId || !path.startsWith("/api/") || path.startsWith("/api/peers")) return path;
  const prefix = `peer:${peerId}:`;
  const encodedPrefix = encodeURIComponent(prefix);
  let normalized = path;
  const botsPrefix = "/api/bots/";
  if (normalized.startsWith(botsPrefix)) {
    const rest = normalized.slice(botsPrefix.length);
    const slash = rest.indexOf("/");
    const query = rest.indexOf("?");
    const end = slash >= 0 ? slash : query >= 0 ? query : rest.length;
    const rawSegment = rest.slice(0, end);
    const tail = rest.slice(end);
    if (rawSegment.startsWith(prefix)) {
      normalized = `${botsPrefix}${encodeURIComponent(rawSegment.slice(prefix.length))}${tail}`;
    } else if (rawSegment.startsWith(encodedPrefix)) {
      const decoded = decodeURIComponent(rawSegment);
      if (decoded.startsWith(prefix)) {
        normalized = `${botsPrefix}${encodeURIComponent(decoded.slice(prefix.length))}${tail}`;
      }
    }
  }
  return `${peerProxyBase(peerId)}${normalized}`;
}
