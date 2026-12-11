// Discovers other MausBot servers on the user's Tailscale network by probing online MagicDNS peers' public descriptor.
import { DEFAULT_PORT } from "./server-address.mjs";
import { isTailnetName, tailnetOrigin } from "./tailnet.mjs";

const DESCRIPTOR = "/.well-known/openmausbot/environment";
// Desktop companion Remote access (companion/src/routes.ts) refuses the descriptor with this 401 message.
const DESKTOP_APP_REFUSAL = /^pair this device from Remote access settings/;
const REFUSAL_MAX_BYTES = 4_096;
const DESCRIPTOR_MAX_BYTES = 16_384;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_TTL_MS = 30_000;

async function readBoundedText(response, maxBytes) {
  const lengthHeader = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(lengthHeader) && lengthHeader > maxBytes) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Probes one tailnet origin for a MausBot server descriptor or desktop companion refusal. */
export async function probeTailnetOrigin(origin, { fetch: fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(`${origin}${DESCRIPTOR}`, {
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (response.status === 401) {
    const text = await readBoundedText(response, REFUSAL_MAX_BYTES).catch(() => null);
    if (text === null) return null;
    let error;
    try {
      error = JSON.parse(text)?.error;
    } catch {
      return null;
    }
    return typeof error === "string" && DESKTOP_APP_REFUSAL.test(error) ? { status: "unshared" } : null;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  const text = await readBoundedText(response, DESCRIPTOR_MAX_BYTES).catch(() => null);
  if (text === null) return null;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body?.environmentId !== "string" || !body.environmentId.trim()) return null;
  return {
    status: "ready",
    environmentId: body.environmentId.trim(),
    label: typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 60) : null,
    version: typeof body.version === "string" && body.version.trim() ? body.version.trim().slice(0, 32) : null,
  };
}

function normalizedOrigins(list) {
  const origins = new Set();
  for (const item of list ?? []) {
    if (typeof item !== "string" || !item.trim()) continue;
    try {
      origins.add(new URL(item).origin);
    } catch {
    }
  }
  return origins;
}

function readSavedOrigins(savedOrigins) {
  try {
    return normalizedOrigins(savedOrigins());
  } catch {
    return new Set();
  }
}

/**
 * Single-flight, TTL-cached discovery of MausBot servers on the user's Tailscale network.
 * Probes only online peers with valid MagicDNS names over HTTPS (443) and HTTP (`port`), excluding this computer
 * (`ownEnvironmentId`) and already-saved server origins (`savedOrigins`).
 */
export function createTailnetPeerDiscovery({
  listPeers,
  probe,
  fetch: fetchImpl = globalThis.fetch,
  ownEnvironmentId = async () => null,
  savedOrigins = () => [],
  tailnet = null,
  port = DEFAULT_PORT,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
  onChange = null,
}) {
  const probeOrigin = probe ?? ((origin) => probeTailnetOrigin(origin, { fetch: fetchImpl, timeoutMs }));
  let cache = null;
  let inflight = null;
  let sameAccountCache = null;
  let sameAccountInflight = null;
  let lastNotifiedKey = null;

  const filterSaved = (snapshot) => {
    const saved = readSavedOrigins(savedOrigins);
    if (saved.size === 0 || snapshot.peers.length === 0) return snapshot;
    const peers = snapshot.peers.filter((peer) => !saved.has(peer.origin) && (!peer.fallbackOrigin || !saved.has(peer.fallbackOrigin)));
    return peers.length === snapshot.peers.length ? snapshot : { ...snapshot, peers };
  };

  async function probePeer(peer, saved) {
    const dnsName = typeof peer?.dnsName === "string" ? peer.dnsName.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!peer?.online || !isTailnetName(dnsName)) return null;
    const candidates = [
      { origin: tailnetOrigin(dnsName, 443, true), https: true },
      { origin: tailnetOrigin(dnsName, port, false), https: false },
    ];
    if (candidates.every((candidate) => saved.has(candidate.origin))) return null;
    let unshared = null;
    for (const candidate of candidates) {
      let result = null;
      try {
        result = await probeOrigin(candidate.origin, peer);
      } catch {
        result = null;
      }
      if (result?.status === "ready" && typeof result.environmentId === "string" && result.environmentId) {
        const fallbackOrigin = candidate.https ? candidates[1].origin : null;
        return {
          status: "ready",
          environmentId: result.environmentId,
          label: result.label || peer.hostName || dnsName.split(".")[0],
          version: result.version ?? null,
          origin: candidate.origin,
          ...(fallbackOrigin ? { fallbackOrigin } : {}),
          https: candidate.https,
          dnsName,
          hostName: peer.hostName || dnsName.split(".")[0],
          os: peer.os ?? null,
          online: true,
          ...(peer.sameAccount === true ? { sameAccount: true } : {}),
        };
      }
      if (result?.status === "unshared" && !unshared) unshared = candidate;
    }
    if (!unshared) return null;
    return {
      status: "unshared",
      environmentId: null,
      label: peer.hostName || dnsName.split(".")[0],
      version: null,
      origin: unshared.origin,
      https: unshared.https,
      dnsName,
      hostName: peer.hostName || dnsName.split(".")[0],
      os: peer.os ?? null,
      online: true,
      ...(peer.sameAccount === true ? { sameAccount: true } : {}),
    };
  }

  async function runScan({ sameAccountOnly = false, includeSaved = false } = {}) {
    if (typeof tailnet === "function" && !tailnet()) {
      return { peers: [], scannedAt: now(), tailnetReady: false };
    }
    let rawPeers;
    try {
      rawPeers = await listPeers();
    } catch {
      return { peers: [], scannedAt: now(), tailnetReady: false };
    }
    const onlinePeers = Array.isArray(rawPeers)
      ? rawPeers.filter((peer) => peer?.online === true && (!sameAccountOnly || peer.sameAccount === true))
      : [];
    const saved = includeSaved ? new Set() : readSavedOrigins(savedOrigins);
    const ownId = await Promise.resolve().then(() => ownEnvironmentId()).catch(() => null);
    const limit = Math.max(1, Math.min(concurrency, onlinePeers.length || 1));
    const discovered = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < onlinePeers.length) {
        const current = onlinePeers[cursor++];
        const found = await probePeer(current, saved);
        if (found) discovered.push(found);
      }
    };
    await Promise.all(Array.from({ length: limit }, worker));
    const seenEnv = new Set();
    const peers = [];
    for (const item of discovered) {
      if (saved.has(item.origin)) continue;
      if (item.status === "ready") {
        if (ownId && item.environmentId === ownId) continue;
        if (seenEnv.has(item.environmentId)) continue;
        seenEnv.add(item.environmentId);
      }
      peers.push(item);
    }
    peers.sort((a, b) =>
      Number(a.status !== "ready") - Number(b.status !== "ready")
      || a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
      || a.dnsName.localeCompare(b.dnsName),
    );
    return { peers, scannedAt: now(), tailnetReady: true };
  }

  return {
    async scan({ force = false, sameAccountOnly = false, includeSaved = false } = {}) {
      const applyFilter = (snapshot) => (includeSaved ? snapshot : filterSaved(snapshot));
      if (sameAccountOnly) {
        const cacheCovers = sameAccountCache && (!includeSaved || sameAccountCache.includeSaved);
        if (!force && cacheCovers && now() - sameAccountCache.snapshot.scannedAt < ttlMs) {
          return applyFilter(sameAccountCache.snapshot);
        }
        if (sameAccountInflight && (!includeSaved || sameAccountInflight.includeSaved)) {
          return sameAccountInflight.promise.then(applyFilter);
        }
        const promise = runScan({ sameAccountOnly: true, includeSaved })
          .then((snapshot) => {
            sameAccountCache = { snapshot, includeSaved };
            return snapshot;
          })
          .finally(() => {
            if (sameAccountInflight?.promise === promise) sameAccountInflight = null;
          });
        sameAccountInflight = { promise, includeSaved };
        return promise.then(applyFilter);
      }
      if (!force && cache && now() - cache.scannedAt < ttlMs) {
        return applyFilter(cache);
      }
      if (inflight) return inflight.then(applyFilter);
      inflight = runScan({ sameAccountOnly: false, includeSaved })
        .then((snapshot) => {
          cache = snapshot;
          const key = JSON.stringify([snapshot.tailnetReady, snapshot.peers]);
          if (onChange && key !== lastNotifiedKey) {
            lastNotifiedKey = key;
            try { onChange(snapshot); } catch {}
          }
          return snapshot;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight.then(applyFilter);
    },
    cached: () => (cache ? filterSaved(cache) : null),
    invalidate: () => { cache = null; sameAccountCache = null; },
  };
}
