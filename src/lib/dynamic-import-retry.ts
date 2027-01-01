// Bounded exponential-backoff retry for dynamic ES module imports, separating true stale deploys
// (404 or SPA text/html fallback) from transient WebKit / cross-border network module fetch blips.
import { attemptStaleModuleAutoReload, isStaleModuleError } from "./stale-module-recovery";

export const DEFAULT_DYNAMIC_IMPORT_DELAYS_MS: readonly number[] = [400, 1_200];

export interface RetryDynamicImportOptions {
  /** Backoff delays (ms) between retries; length determines retry count (default: [400, 1200] -> 3 total attempts). */
  delaysMs?: readonly number[];
  /** Override sleep for deterministic unit tests. */
  delay?: (ms: number) => Promise<void>;
  /** Returns true when a failed module error is confirmed to come from a stale deployment (404 or text/html). */
  probeStale?: (error: unknown) => Promise<boolean>;
  /** Trigger controlled cache-clearing reload when a confirmed stale deploy is detected. */
  onStaleDeploy?: (error: unknown) => boolean;
}

const defaultDelay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function extractFailedAssetUrl(error: unknown): string | null {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : "";
  const absMatch = /https?:\/\/[^\s"'<>)]+\/assets\/[A-Za-z0-9._-]+\.(?:m?js|css)(?:[?#][^\s"'<>)]*)?/i.exec(message);
  if (absMatch) return absMatch[0];
  const relMatch = /\/assets\/[A-Za-z0-9._-]+\.(?:m?js|css)(?:[?#][^\s"'<>)]*)?/i.exec(message);
  return relMatch ? relMatch[0] : null;
}

function isSameOriginUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith("/")) return !rawUrl.startsWith("//");
  try {
    if (typeof location === "undefined" || !location.origin) return false;
    return new URL(rawUrl, location.origin).origin === location.origin;
  } catch {
    return false;
  }
}

/** Probes whether a failed asset URL (or current entry script when WebKit hides the URL) is genuinely stale (404 or text/html). */
export async function probeStaleDeployAsset(
  error: unknown,
  fetchImpl: typeof fetch | null = typeof fetch === "function" ? fetch : null,
): Promise<boolean> {
  if (!fetchImpl || !isStaleModuleError(error)) return false;
  let targetUrl = extractFailedAssetUrl(error);
  if (!targetUrl && typeof document !== "undefined" && typeof document.querySelector === "function") {
    const entry = document.querySelector('script[type="module"][src*="/assets/"]');
    const src = entry?.getAttribute("src") ?? "";
    if (src) targetUrl = src;
  }
  if (!targetUrl || !isSameOriginUrl(targetUrl)) return false;
  try {
    const res = await fetchImpl(targetUrl, { method: "HEAD", cache: "no-store" });
    if (res.status === 404 || res.status === 410) return true;
    const contentType = res.headers?.get("content-type") ?? "";
    if (res.ok && /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) return true;
    return false;
  } catch {
    // Network errors during probe indicate transient connectivity loss, not a stale deploy.
    return false;
  }
}

/**
 * Retries a dynamic `import()` loader with bounded backoff without caching rejected promises.
 * Confirmed stale deploys (404 / text/html fallback) trigger one guarded shell+asset cache reload instead of futile retries.
 */
export async function retryDynamicImport<T>(
  loader: () => Promise<T>,
  options: RetryDynamicImportOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? DEFAULT_DYNAMIC_IMPORT_DELAYS_MS;
  const wait = options.delay ?? defaultDelay;
  const probe = options.probeStale ?? probeStaleDeployAsset;
  const triggerStaleReload = options.onStaleDeploy ?? ((err: unknown) => attemptStaleModuleAutoReload(err));

  let lastError: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await loader();
    } catch (error) {
      lastError = error;
      if (!isStaleModuleError(error)) {
        throw error;
      }
      const isStale = await probe(error).catch(() => false);
      if (isStale) {
        triggerStaleReload(error);
        throw error;
      }
      if (attempt < delays.length) {
        await wait(delays[attempt]!);
      }
    }
  }
  throw lastError;
}
