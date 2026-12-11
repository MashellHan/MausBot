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
 * Local workspace/global endpoints that must never be implicitly forwarded to an active
 * remote peer, so background refreshes and sidebar layout reads stay bound to the local host.
 */
const LOCAL_GLOBAL_PREFIXES = [
  "/api/auth",
  "/api/config",
  "/api/department",
  "/api/events",
  "/api/groups",
  "/api/instances",
  "/api/live/call",
  "/api/notifications",
  "/api/peers",
  "/api/routine-runs",
  "/api/routines",
  "/api/sidebar-layout",
  "/api/sidebar-sections",
  "/api/team",
  "/api/webhooks",
] as const;

function isLocalGlobalPath(path: string): boolean {
  // Exact `/api/bots` or `/api/bots?...` is the local workspace bot list refresh.
  if (path === "/api/bots" || path.startsWith("/api/bots?")) return true;
  return LOCAL_GLOBAL_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`),
  );
}

/**
 * Resolves a `/api/...` path for peer proxy routing:
 * 1. Explicit `peer:<peerId>:<botId>` segments in `/api/bots/<id>...` always route to that peer
 *    (even when that peer is not the currently selected active peer).
 * 2. Otherwise, only non-global bot/thread/tool paths are rewritten when `peerId` is active.
 */
export function resolvePeerApiPath(
  path: string,
  peerId: string | null = activePeerId,
  options?: { local?: boolean },
): string {
  if (options?.local || !path.startsWith("/api/") || path.startsWith("/api/peers")) return path;

  const botsPrefix = "/api/bots/";
  if (path.startsWith(botsPrefix)) {
    const rest = path.slice(botsPrefix.length);
    const slash = rest.indexOf("/");
    const query = rest.indexOf("?");
    const end = slash >= 0 ? slash : query >= 0 ? query : rest.length;
    const rawSegment = rest.slice(0, end);
    const tail = rest.slice(end);
    let decodedSegment = rawSegment;
    try {
      decodedSegment = decodeURIComponent(rawSegment);
    } catch {
      decodedSegment = rawSegment;
    }
    const parsed = parsePeerBotStoreId(decodedSegment);
    if (parsed) {
      return `${peerProxyBase(parsed.peerId)}${botsPrefix}${encodeURIComponent(parsed.botId)}${tail}`;
    }
  }

  if (!peerId || isLocalGlobalPath(path)) return path;
  return `${peerProxyBase(peerId)}${path}`;
}
