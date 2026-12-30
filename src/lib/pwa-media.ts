// Media blob caching, bounded concurrency queueing, transient retry, and authenticated remote downloads for the PWA client.
import {
  getPwaAuth,
  isRelayMediaPath,
  remoteFetch,
  remoteUrl,
} from "./pwa-transport.ts";

export const MAX_CACHED_IMAGE_BLOBS = 96;
export const MAX_CACHED_VIDEO_BLOBS = 8;
export const MAX_CACHED_IMAGE_BYTES = 48 * 1024 * 1024;
export const MAX_CACHED_VIDEO_BYTES = 64 * 1024 * 1024;
export const MAX_CONCURRENT_IMAGE_FETCHES = 4;
export const MAX_CONCURRENT_VIDEO_FETCHES = 2;

const DOWNLOAD_BLOB_REVOKE_DELAY_MS = 60_000;
const IMAGE_ATTEMPT_TIMEOUT_MS = 20_000;
const VIDEO_ATTEMPT_TIMEOUT_MS = 45_000;
const VIDEO_STALL_TIMEOUT_MS = 20_000;
const MAX_TRANSIENT_RETRIES = 3;
const RETRY_BASE_DELAYS_MS = [400, 1_200, 2_800] as const;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const LIVE_RECONNECT_EVENT = "omb:pwa-media-reconnect";

export type MediaPoolKind = "image" | "video";

export interface ResolveRemoteMediaOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  kind?: MediaPoolKind;
  priority?: "high" | "normal";
  retryDelaysMs?: readonly number[];
  attemptTimeoutMs?: number;
}

export class RemoteMediaError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(message: string, opts: { status?: number; code?: string; retryable?: boolean } = {}) {
    super(message);
    this.name = "RemoteMediaError";
    this.status = opts.status;
    this.code = opts.code;
    this.retryable = Boolean(opts.retryable);
  }
}

interface CacheEntry {
  cacheKey: string;
  blobUrl: string;
  bytes: number;
  pool: MediaPoolKind;
  refCount: number;
  stale: boolean;
}

interface QueueJob {
  pool: MediaPoolKind;
  priority: "high" | "normal";
  signal?: AbortSignal;
  onAbort?: () => void;
  start: () => void;
  reject: (reason: unknown) => void;
}

interface InFlightEntry {
  promise: Promise<string>;
  cancel: () => void;
  waiters: number;
  signal: AbortSignal;
}

const mediaBlobCache = new Map<string, CacheEntry>();
const blobUrlIndex = new Map<string, CacheEntry>();
const mediaInFlight = new Map<string, InFlightEntry>();
const pendingQueues: Record<MediaPoolKind, QueueJob[]> = { image: [], video: [] };
const activeSlots: Record<MediaPoolKind, number> = { image: 0, video: 0 };
let mediaCacheEpoch = 0;

function poolLimits(pool: MediaPoolKind): { maxCount: number; maxBytes: number; maxConcurrent: number } {
  return pool === "video"
    ? { maxCount: MAX_CACHED_VIDEO_BLOBS, maxBytes: MAX_CACHED_VIDEO_BYTES, maxConcurrent: MAX_CONCURRENT_VIDEO_FETCHES }
    : { maxCount: MAX_CACHED_IMAGE_BLOBS, maxBytes: MAX_CACHED_IMAGE_BYTES, maxConcurrent: MAX_CONCURRENT_IMAGE_FETCHES };
}

function inferPoolKind(src: string, explicit?: MediaPoolKind): MediaPoolKind {
  if (explicit) return explicit;
  if (/[?&]media=/.test(src) || /\.(?:mp4|m4v|webm|mov)(?:[?#]|$)/i.test(src)) return "video";
  return "image";
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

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

function destroyEntry(entry: CacheEntry): void {
  if (mediaBlobCache.get(entry.cacheKey) === entry) {
    mediaBlobCache.delete(entry.cacheKey);
  }
  if (blobUrlIndex.get(entry.blobUrl) === entry) {
    blobUrlIndex.delete(entry.blobUrl);
  }
  revokeObjectUrlQuietly(entry.blobUrl);
}

function evictPool(pool: MediaPoolKind, protectedKey?: string): void {
  const { maxCount, maxBytes } = poolLimits(pool);
  let count = 0;
  let totalBytes = 0;
  for (const entry of mediaBlobCache.values()) {
    if (entry.pool !== pool) continue;
    count += 1;
    totalBytes += entry.bytes;
  }
  if (count <= maxCount && totalBytes <= maxBytes) return;

  for (const entry of mediaBlobCache.values()) {
    if (count <= maxCount && totalBytes <= maxBytes) break;
    if (entry.pool !== pool || entry.refCount > 0 || entry.cacheKey === protectedKey) continue;
    destroyEntry(entry);
    count -= 1;
    totalBytes -= entry.bytes;
  }
}

function setCachedMediaBlob(cacheKey: string, blobUrl: string, bytes: number, pool: MediaPoolKind): void {
  const existing = mediaBlobCache.get(cacheKey);
  if (existing) {
    mediaBlobCache.delete(cacheKey);
    if (existing.blobUrl === blobUrl) {
      existing.bytes = bytes;
      existing.pool = pool;
      existing.stale = false;
      mediaBlobCache.set(cacheKey, existing);
      blobUrlIndex.set(blobUrl, existing);
      evictPool(pool, cacheKey);
      return;
    }
    if (existing.refCount > 0) {
      existing.stale = true;
    } else {
      if (blobUrlIndex.get(existing.blobUrl) === existing) {
        blobUrlIndex.delete(existing.blobUrl);
      }
      revokeObjectUrlQuietly(existing.blobUrl);
    }
  }
  const retainedSameUrl = blobUrlIndex.get(blobUrl);
  if (retainedSameUrl && retainedSameUrl.cacheKey === cacheKey) {
    retainedSameUrl.bytes = bytes;
    retainedSameUrl.pool = pool;
    retainedSameUrl.stale = false;
    mediaBlobCache.set(cacheKey, retainedSameUrl);
    evictPool(pool, cacheKey);
    return;
  }
  const next: CacheEntry = { cacheKey, blobUrl, bytes, pool, refCount: 0, stale: false };
  mediaBlobCache.set(cacheKey, next);
  blobUrlIndex.set(blobUrl, next);
  evictPool(pool, cacheKey);
}

export function retainMediaBlobUrl(blobUrl: string | null | undefined): () => void {
  if (!blobUrl || !blobUrl.startsWith("blob:")) return () => {};
  const entry = blobUrlIndex.get(blobUrl);
  if (!entry) return () => {};
  entry.refCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount === 0) {
      if (entry.stale || mediaBlobCache.get(entry.cacheKey) !== entry) {
        destroyEntry(entry);
      } else {
        evictPool(entry.pool);
      }
    }
  };
}

export function notifyPwaMediaReconnect(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(LIVE_RECONNECT_EVENT));
  }
}

export function subscribePwaMediaReconnect(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  window.addEventListener(LIVE_RECONNECT_EVENT, listener);
  return () => window.removeEventListener(LIVE_RECONNECT_EVENT, listener);
}

export function revokeMediaBlobCache(): void {
  mediaCacheEpoch += 1;
  const toRevoke = new Set<string>();
  for (const entry of mediaBlobCache.values()) toRevoke.add(entry.blobUrl);
  for (const entry of blobUrlIndex.values()) toRevoke.add(entry.blobUrl);
  for (const blobUrl of toRevoke) revokeObjectUrlQuietly(blobUrl);
  mediaBlobCache.clear();
  blobUrlIndex.clear();
  const flights = [...mediaInFlight.values()];
  mediaInFlight.clear();
  for (const flight of flights) flight.cancel();
  for (const pool of ["image", "video"] as const) {
    const queued = pendingQueues[pool].splice(0);
    for (const job of queued) {
      if (job.signal && job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
      job.reject(new Error("PWA media request invalidated"));
    }
  }
}

function drainQueue(pool: MediaPoolKind): void {
  const { maxConcurrent } = poolLimits(pool);
  const queue = pendingQueues[pool];
  while (activeSlots[pool] < maxConcurrent && queue.length > 0) {
    const highIndex = queue.findIndex((item) => item.priority === "high");
    const [job] = queue.splice(highIndex >= 0 ? highIndex : 0, 1);
    if (!job) break;
    if (job.signal && job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
    if (job.signal?.aborted) {
      job.reject(abortError());
      continue;
    }
    activeSlots[pool] += 1;
    job.start();
  }
}

function withMediaSlot<T>(
  pool: MediaPoolKind,
  priority: "high" | "normal",
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      void run().then(resolve, reject).finally(() => {
        activeSlots[pool] = Math.max(0, activeSlots[pool] - 1);
        drainQueue(pool);
      });
    };
    const { maxConcurrent } = poolLimits(pool);
    if (activeSlots[pool] < maxConcurrent && pendingQueues[pool].length === 0) {
      activeSlots[pool] += 1;
      start();
      return;
    }
    const job: QueueJob = { pool, priority, signal, start, reject };
    if (signal) {
      const onAbort = () => {
        const idx = pendingQueues[pool].indexOf(job);
        if (idx >= 0) {
          pendingQueues[pool].splice(idx, 1);
          reject(abortError());
        }
      };
      job.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pendingQueues[pool].push(job);
  });
}

function isAllowedMediaMime(raw: string | null | undefined): boolean {
  const mime = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime || mime === "image/svg+xml") return false;
  return mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/");
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Math.max(0, Number(trimmed) * 1000), MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return null;
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return signal.aborted ? Promise.reject(abortError()) : Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readErrorCode(res: Response): Promise<string | undefined> {
  const contentType = res.headers?.get?.("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("json") || typeof res.text !== "function") return undefined;
  try {
    const body = JSON.parse(await res.text()) as { code?: unknown };
    return typeof body?.code === "string" ? body.code : undefined;
  } catch {
    return undefined;
  }
}

function getVideoReadableStream(
  res: Response,
  pool: MediaPoolKind,
): ReadableStream<Uint8Array> | null {
  if (pool !== "video") return null;
  const body = (res as Response & { body?: ReadableStream<Uint8Array> | null }).body;
  return body && typeof body.getReader === "function" ? body : null;
}

async function readBlobWithAbort(res: Response, signal: AbortSignal): Promise<Blob> {
  if (signal.aborted) throw abortError();
  return await new Promise<Blob>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    void res.blob().then(
      (blob) => {
        signal.removeEventListener("abort", onAbort);
        resolve(blob);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function readResponseBlob(
  res: Response,
  streamBody: ReadableStream<Uint8Array> | null,
  mime: string,
  signal: AbortSignal,
  stallMs: number,
): Promise<Blob> {
  if (streamBody) {
    const reader = streamBody.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const armStall = () => {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        void reader.cancel().catch(() => undefined);
      }, stallMs);
    };
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    armStall();
    try {
      for (;;) {
        if (signal.aborted) throw abortError();
        const { value, done } = await reader.read();
        if (signal.aborted) throw abortError();
        if (stalled) throw new RemoteMediaError("Media stream stalled", { retryable: true });
        if (done) break;
        if (value) chunks.push(new Uint8Array(value));
        armStall();
      }
      return new Blob(chunks, { type: mime });
    } catch (err) {
      if (stalled && !signal.aborted) {
        throw new RemoteMediaError("Media stream stalled", { retryable: true });
      }
      throw err;
    } finally {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
  }
  const blob = await readBlobWithAbort(res, signal);
  if (!mime || blob.type === mime) return blob;
  return new Blob([blob], { type: mime });
}

async function fetchMediaBlobOnce(
  src: string,
  pool: MediaPoolKind,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ blob: Blob; retryAfterMs: number | null }> {
  if (signal.aborted) throw abortError();
  const attemptController = new AbortController();
  const timeoutController = new AbortController();
  let timedOut = false;
  const onParentAbort = () => attemptController.abort();
  signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    attemptController.abort();
    timeoutController.abort();
  }, timeoutMs);

  try {
    const res = await remoteFetch(src, { cache: "no-store", signal: attemptController.signal }, fetchImpl);
    if (!res.ok) {
      clearTimeout(timer);
      const code = await readErrorCode(res);
      const retryable = RETRYABLE_HTTP_STATUSES.has(res.status);
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null);
      const err = new RemoteMediaError(`Media load failed (${res.status})`, { status: res.status, code, retryable });
      throw Object.assign(err, { retryAfterMs });
    }
    const headerMime = res.headers.get("content-type");
    if (headerMime !== null && !isAllowedMediaMime(headerMime)) {
      clearTimeout(timer);
      throw new RemoteMediaError(`Unsupported media type (${headerMime || "unknown"})`, { retryable: false });
    }
    const probeMime = (headerMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const streamBody = getVideoReadableStream(res, pool);
    if (streamBody) {
      clearTimeout(timer);
    }
    const blob = await readResponseBlob(
      res,
      streamBody,
      probeMime,
      streamBody ? attemptController.signal : timeoutController.signal,
      Math.min(timeoutMs, VIDEO_STALL_TIMEOUT_MS),
    );
    clearTimeout(timer);
    const effectiveMime = (headerMime ?? blob.type).split(";")[0]?.trim().toLowerCase() ?? "";
    if (!isAllowedMediaMime(effectiveMime)) {
      throw new RemoteMediaError(`Unsupported media type (${blob.type || "unknown"})`, { retryable: false });
    }
    // WebKit/iOS Safari refuses to decode <video>/<audio> blob: URLs when Blob.type is empty or carries charset params.
    const typedBlob = blob.type === effectiveMime ? blob : new Blob([blob], { type: effectiveMime });
    return { blob: typedBlob, retryAfterMs: null };
  } catch (err) {
    clearTimeout(timer);
    if (timedOut && !signal.aborted) {
      throw new RemoteMediaError("Media load timed out", { retryable: true });
    }
    if (signal.aborted || isAbortError(err)) throw abortError();
    if (err instanceof RemoteMediaError) throw err;
    throw new RemoteMediaError(err instanceof Error ? err.message : String(err), { retryable: true });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onParentAbort);
  }
}

export function resolveRemoteMediaUrl(
  src: string,
  fetchImplOrOptions?: typeof fetch | ResolveRemoteMediaOptions,
): Promise<string> {
  const options: ResolveRemoteMediaOptions = typeof fetchImplOrOptions === "function"
    ? { fetchImpl: fetchImplOrOptions }
    : (fetchImplOrOptions ?? {});
  const fetchImpl = options.fetchImpl ?? fetch;
  const callerSignal = options.signal;
  const auth = getPwaAuth();
  if (!auth || !isRelayMediaPath(src)) return Promise.resolve(src);
  if (callerSignal?.aborted) return Promise.reject(abortError());

  const fullUrl = remoteUrl(src);
  const cacheKey = `${auth.ownerKey}\0${fullUrl}`;
  const cached = mediaBlobCache.get(cacheKey);
  if (cached) {
    mediaBlobCache.delete(cacheKey);
    mediaBlobCache.set(cacheKey, cached);
    return Promise.resolve(cached.blobUrl);
  }

  const wrapWithCallerAbort = (entry: InFlightEntry): Promise<string> => {
    entry.waiters += 1;
    let settled = false;
    const detach = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        if (mediaInFlight.get(cacheKey) === entry) {
          mediaInFlight.delete(cacheKey);
        }
        entry.cancel();
      }
    };
    if (!callerSignal) {
      return entry.promise.finally(() => {
        if (!settled) {
          settled = true;
          entry.waiters = Math.max(0, entry.waiters - 1);
        }
      });
    }
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        detach();
        reject(abortError());
      };
      callerSignal.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then(
        (value) => {
          callerSignal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            entry.waiters = Math.max(0, entry.waiters - 1);
            resolve(value);
          }
        },
        (reason) => {
          callerSignal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            entry.waiters = Math.max(0, entry.waiters - 1);
            reject(reason);
          }
        },
      );
    });
  };

  const existingFlight = mediaInFlight.get(cacheKey);
  if (existingFlight && !existingFlight.signal.aborted) return wrapWithCallerAbort(existingFlight);

  const startedEpoch = mediaCacheEpoch;
  const pool = inferPoolKind(src, options.kind);
  const priority = options.priority ?? "normal";
  const retryDelays = options.retryDelaysMs ?? RETRY_BASE_DELAYS_MS;
  const timeoutMs = options.attemptTimeoutMs ?? (pool === "video" ? VIDEO_ATTEMPT_TIMEOUT_MS : IMAGE_ATTEMPT_TIMEOUT_MS);
  const flightController = new AbortController();

  const runWithRetries = async (): Promise<string> => {
    const maxRetries = Math.min(retryDelays.length, MAX_TRANSIENT_RETRIES);
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { blob } = await withMediaSlot(pool, priority, flightController.signal, () =>
          fetchMediaBlobOnce(src, pool, fetchImpl, flightController.signal, timeoutMs),
        );
        const effectivePool: MediaPoolKind = blob.type.startsWith("video/") ? "video" : pool;
        const blobUrl = URL.createObjectURL(blob);
        if (getPwaAuth()?.ownerKey !== auth.ownerKey) {
          revokeObjectUrlQuietly(blobUrl);
          throw new Error("PWA session changed");
        }
        if (mediaCacheEpoch !== startedEpoch || mediaInFlight.get(cacheKey) !== entry) {
          revokeObjectUrlQuietly(blobUrl);
          throw new Error("PWA media request invalidated");
        }
        setCachedMediaBlob(cacheKey, blobUrl, blob.size, effectivePool);
        return blobUrl;
      } catch (err) {
        if (flightController.signal.aborted || isAbortError(err)) throw err;
        if (mediaCacheEpoch !== startedEpoch || mediaInFlight.get(cacheKey) !== entry) {
          throw new Error("PWA media request invalidated");
        }
        const retryable = err instanceof RemoteMediaError ? err.retryable : false;
        if (!retryable || attempt >= maxRetries) throw err;
        const retryAfter = (err as { retryAfterMs?: number | null }).retryAfterMs;
        const baseDelay = retryDelays[attempt] ?? RETRY_BASE_DELAYS_MS[RETRY_BASE_DELAYS_MS.length - 1];
        const delayMs = retryAfter != null
          ? retryAfter
          : options.retryDelaysMs
            ? baseDelay
            : Math.round(baseDelay * (0.85 + Math.random() * 0.3));
        await waitWithAbort(delayMs, flightController.signal);
      }
    }
  };

  const entry: InFlightEntry = {
    promise: Promise.resolve(""),
    cancel: () => flightController.abort(),
    waiters: 0,
    signal: flightController.signal,
  };
  entry.promise = runWithRetries().finally(() => {
    if (mediaInFlight.get(cacheKey) === entry) {
      mediaInFlight.delete(cacheKey);
    }
  });
  mediaInFlight.set(cacheKey, entry);
  return wrapWithCallerAbort(entry);
}

export function clearCachedMediaBlob(src: string): void {
  const auth = getPwaAuth();
  if (!auth) return;
  const key = `${auth.ownerKey}\0${remoteUrl(src)}`;
  const flight = mediaInFlight.get(key);
  if (flight) {
    mediaInFlight.delete(key);
    flight.cancel();
  }
  const prev = mediaBlobCache.get(key);
  if (prev) {
    mediaBlobCache.delete(key);
    if (prev.refCount > 0) {
      prev.stale = true;
    } else {
      if (blobUrlIndex.get(prev.blobUrl) === prev) {
        blobUrlIndex.delete(prev.blobUrl);
      }
      revokeObjectUrlQuietly(prev.blobUrl);
    }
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
