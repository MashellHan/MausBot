import { remoteFetch } from "./pwa-transport.ts";

export const UPLOAD_ATTEMPTS = 3;
const UPLOAD_RETRY_BASE_DELAYS_MS = [400, 1_200] as const;

function retryableUploadStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function parseUploadRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1_000), 10_000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), 10_000);
  }
  return undefined;
}

function uploadRetryDelayMs(attempt: number, retryAfterMs?: number): number {
  const base = UPLOAD_RETRY_BASE_DELAYS_MS[Math.min(attempt, UPLOAD_RETRY_BASE_DELAYS_MS.length - 1)] ?? 1_200;
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.max(Math.round(base * jitter), retryAfterMs ?? 0);
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Upload cancelled", "AbortError"));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Upload cancelled", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function uploadWithRetry<T>(url: string, init: RequestInit): Promise<T> {
  for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
    if (init.signal?.aborted) throw new DOMException("Upload cancelled", "AbortError");
    let response: Response;
    try {
      response = await remoteFetch(url, init);
    } catch (error) {
      const aborted = typeof error === "object" && error !== null && "name" in error && (error.name === "AbortError" || error.name === "TimeoutError");
      if (aborted || init.signal?.aborted || attempt === UPLOAD_ATTEMPTS - 1) throw error;
      await sleepWithAbort(uploadRetryDelayMs(attempt), init.signal);
      continue;
    }
    if (!response.ok) {
      if (retryableUploadStatus(response.status) && attempt < UPLOAD_ATTEMPTS - 1) {
        const retryAfterMs = parseUploadRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
        await response.body?.cancel().catch(() => undefined);
        await sleepWithAbort(uploadRetryDelayMs(attempt, retryAfterMs), init.signal);
        continue;
      }
      // An answer without the server's reason came from something in front of it, and over HTTP/2 it has no status text.
      const detail = (await response.json().catch(() => null)) as {
        error?: string;
        errorKey?: unknown;
        errorParams?: unknown;
      } | null;
      throw Object.assign(new Error(detail?.error || response.statusText || "upload failed"), {
        status: response.status,
        tooBig: response.status === 413 && !detail?.error,
        errorKey: detail?.errorKey,
        errorParams: detail?.errorParams,
      });
    }
    try {
      return await response.json() as T;
    } catch (error) {
      if (attempt === UPLOAD_ATTEMPTS - 1) {
        throw new Error("upload returned an invalid response", { cause: error });
      }
      await sleepWithAbort(uploadRetryDelayMs(attempt), init.signal);
    }
  }
  throw new Error("upload failed");
}
