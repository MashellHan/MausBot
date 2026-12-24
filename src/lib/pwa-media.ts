// Media blob caching and authenticated remote downloads for the PWA client.
import {
  getPwaAuth,
  isRelayMediaPath,
  remoteFetch,
  remoteUrl,
} from "./pwa-transport.ts";

const MAX_CACHED_MEDIA_BLOBS = 32;
const DOWNLOAD_BLOB_REVOKE_DELAY_MS = 60_000;
const mediaBlobCache = new Map<string, string>();
const mediaInFlight = new Map<string, Promise<string>>();
let mediaCacheEpoch = 0;

function revokeObjectUrlQuietly(url: string): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch (err) {
    if (typeof console !== "undefined" && typeof console.debug === "function") {
      console.debug("[pwa-media] revokeObjectURL ignored", err instanceof Error ? err.message : String(err));
    }
  }
}

export function revokeMediaBlobCache(): void {
  mediaCacheEpoch += 1;
  for (const blobUrl of mediaBlobCache.values()) {
    revokeObjectUrlQuietly(blobUrl);
  }
  mediaBlobCache.clear();
  mediaInFlight.clear();
}

function setCachedMediaBlob(cacheKey: string, blobUrl: string): void {
  if (mediaBlobCache.has(cacheKey)) {
    const existing = mediaBlobCache.get(cacheKey)!;
    mediaBlobCache.delete(cacheKey);
    if (existing !== blobUrl) {
      revokeObjectUrlQuietly(existing);
    }
  }
  mediaBlobCache.set(cacheKey, blobUrl);
  while (mediaBlobCache.size > MAX_CACHED_MEDIA_BLOBS) {
    const oldestKey = mediaBlobCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestUrl = mediaBlobCache.get(oldestKey);
    mediaBlobCache.delete(oldestKey);
    if (oldestUrl) {
      revokeObjectUrlQuietly(oldestUrl);
    }
  }
}

function isAllowedMediaMime(raw: string | null | undefined): boolean {
  const mime = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime || mime === "image/svg+xml") return false;
  return mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/");
}

export function resolveRemoteMediaUrl(src: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const auth = getPwaAuth();
  if (!auth || !isRelayMediaPath(src)) return Promise.resolve(src);
  const fullUrl = remoteUrl(src);
  const cacheKey = `${auth.ownerKey}\0${fullUrl}`;
  const cached = mediaBlobCache.get(cacheKey);
  if (cached) {
    mediaBlobCache.delete(cacheKey);
    mediaBlobCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }
  const existingFlight = mediaInFlight.get(cacheKey);
  if (existingFlight) return existingFlight;

  const startedEpoch = mediaCacheEpoch;
  const flight = remoteFetch(src, { cache: "no-store" }, fetchImpl)
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(`Media load failed (${res.status})`);
      }
      const headerMime = res.headers.get("content-type");
      if (headerMime !== null && !isAllowedMediaMime(headerMime)) {
        throw new Error(`Unsupported media type (${headerMime || "unknown"})`);
      }
      const blob = await res.blob();
      const effectiveMime = (headerMime ?? blob.type).split(";")[0]?.trim().toLowerCase() ?? "";
      if (!isAllowedMediaMime(effectiveMime)) {
        throw new Error(`Unsupported media type (${blob.type || "unknown"})`);
      }
      // WebKit/iOS Safari refuses to decode <video>/<audio> blob: URLs when Blob.type is empty or carries charset params.
      const typedBlob = blob.type === effectiveMime ? blob : new Blob([blob], { type: effectiveMime });
      const blobUrl = URL.createObjectURL(typedBlob);
      if (getPwaAuth()?.ownerKey !== auth.ownerKey) {
        revokeObjectUrlQuietly(blobUrl);
        throw new Error("PWA session changed");
      }
      if (mediaCacheEpoch !== startedEpoch || mediaInFlight.get(cacheKey) !== flight) {
        revokeObjectUrlQuietly(blobUrl);
        throw new Error("PWA media request invalidated");
      }
      setCachedMediaBlob(cacheKey, blobUrl);
      return blobUrl;
    })
    .finally(() => {
      if (mediaInFlight.get(cacheKey) === flight) {
        mediaInFlight.delete(cacheKey);
      }
    });

  mediaInFlight.set(cacheKey, flight);
  return flight;
}

export function clearCachedMediaBlob(src: string): void {
  const auth = getPwaAuth();
  if (!auth) return;
  const key = `${auth.ownerKey}\0${remoteUrl(src)}`;
  mediaInFlight.delete(key);
  const prev = mediaBlobCache.get(key);
  if (prev) {
    mediaBlobCache.delete(key);
    revokeObjectUrlQuietly(prev);
  }
}

export async function downloadRemoteUrl(url: string, filename: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await remoteFetch(url, undefined, fetchImpl);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = new Blob([await res.arrayBuffer()], { type: "application/octet-stream" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // iOS Safari shows an async download confirmation sheet; keep the blob URL alive long enough for the user to confirm.
    setTimeout(() => revokeObjectUrlQuietly(objectUrl), DOWNLOAD_BLOB_REVOKE_DELAY_MS);
  }
}
