import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PwaAuthRecord } from "./pwa-transport.ts";

const mockTransport = vi.hoisted(() => ({
  getPwaAuth: vi.fn<() => PwaAuthRecord | null>(),
  isRelayMediaPath: vi.fn<(path: string | null | undefined) => boolean>(),
  remoteFetch: vi.fn<(path: string, init?: RequestInit, fetchImpl?: typeof fetch) => Promise<Response>>(),
  remoteUrl: vi.fn<(path: string) => string>(),
}));

vi.mock("./pwa-transport.ts", () => mockTransport);

import {
  MAX_CACHED_IMAGE_BLOBS,
  MAX_CACHED_IMAGE_BYTES,
  MAX_CACHED_VIDEO_BLOBS,
  MAX_CONCURRENT_IMAGE_FETCHES,
  MAX_CONCURRENT_VIDEO_FETCHES,
  RemoteMediaError,
  clearCachedMediaBlob,
  downloadRemoteUrl,
  notifyPwaMediaReconnect,
  resolveRemoteMediaUrl,
  retainMediaBlobUrl,
  revokeMediaBlobCache,
  subscribePwaMediaReconnect,
} from "./pwa-media.ts";

function makeAuth(ownerKey: string, relayUrl = "https://relay.example"): PwaAuthRecord {
  return {
    ownerKey,
    relayUrl,
    token: `tok-${ownerKey}`,
    deviceId: "dev-1",
    environmentId: "env-1",
    sessionId: "sess-1",
    serverName: "Mac",
    scopes: ["read"],
    pairedAt: 1_700_000_000_000,
  };
}

function makeFakeResponse(opts: {
  ok?: boolean;
  status?: number;
  contentType?: string | null;
  blobType?: string;
  bodyText?: string;
  byteLength?: number;
  retryAfter?: string | null;
  body?: ReadableStream<Uint8Array> | null;
  blobImpl?: () => Promise<Blob>;
}): Response {
  const {
    ok = true,
    status = 200,
    contentType = "image/png",
    blobType = "",
    bodyText = "bytes",
    byteLength,
    retryAfter = null,
    body = null,
    blobImpl,
  } = opts;
  const payload = byteLength !== undefined ? new Uint8Array(byteLength) : bodyText;
  const blob = new Blob([payload], blobType ? { type: blobType } : undefined);
  return {
    ok,
    status,
    body,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === "content-type") return contentType;
        if (lower === "retry-after") return retryAfter;
        return null;
      },
    },
    blob: blobImpl ?? (async () => blob),
    text: async () => bodyText,
    arrayBuffer: async () => new TextEncoder().encode(bodyText).buffer,
  } as unknown as Response;
}

describe("pwa-media", () => {
  let activeAuth: PwaAuthRecord | null;
  let createdBlobs: Blob[];
  let urlCounter: number;
  let createObjectURL: ReturnType<typeof vi.fn<(blob: Blob) => string>>;
  let revokeObjectURL: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    activeAuth = makeAuth("owner-a");
    createdBlobs = [];
    urlCounter = 0;

    createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      urlCounter += 1;
      return `blob:https://app.example/${urlCounter}`;
    });
    revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    mockTransport.getPwaAuth.mockImplementation(() => activeAuth);
    mockTransport.isRelayMediaPath.mockImplementation((path) => {
      if (!path || path.startsWith("blob:") || path.startsWith("data:") || !activeAuth) return false;
      return path.startsWith("/api/") || path.startsWith(`${activeAuth.relayUrl}/api/`);
    });
    mockTransport.remoteUrl.mockImplementation((path) => {
      if (!activeAuth) return path;
      return path.startsWith("/") ? `${activeAuth.relayUrl}${path}` : path;
    });
    mockTransport.remoteFetch.mockReset();
  });

  afterEach(() => {
    revokeMediaBlobCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("passes through unauthenticated or non-relay paths without calling remoteFetch", async () => {
    activeAuth = null;
    await expect(resolveRemoteMediaUrl("/api/media/photo.png")).resolves.toBe("/api/media/photo.png");

    activeAuth = makeAuth("owner-a");
    await expect(resolveRemoteMediaUrl("blob:https://app.example/existing")).resolves.toBe(
      "blob:https://app.example/existing",
    );
    await expect(resolveRemoteMediaUrl("data:image/png;base64,AA==")).resolves.toBe("data:image/png;base64,AA==");
    await expect(resolveRemoteMediaUrl("https://cdn.example.com/pic.png")).resolves.toBe(
      "https://cdn.example.com/pic.png",
    );
    expect(mockTransport.remoteFetch).not.toHaveBeenCalled();
  });

  it("rejects on HTTP error and clears in-flight state so a retry succeeds", async () => {
    mockTransport.remoteFetch
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 404 }))
      .mockResolvedValueOnce(makeFakeResponse({ ok: true, status: 200, contentType: "image/png" }));

    await expect(resolveRemoteMediaUrl("/api/media/retry.png")).rejects.toThrow("Media load failed (404)");
    await expect(resolveRemoteMediaUrl("/api/media/retry.png")).resolves.toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects disallowed, empty, and unknown MIME types", async () => {
    const cases: Array<{ contentType: string | null; blobType?: string; expected: string }> = [
      { contentType: "image/svg+xml", expected: "Unsupported media type (image/svg+xml)" },
      { contentType: "text/html; charset=utf-8", expected: "Unsupported media type (text/html; charset=utf-8)" },
      { contentType: "application/javascript", expected: "Unsupported media type (application/javascript)" },
      { contentType: "", expected: "Unsupported media type (unknown)" },
      { contentType: null, blobType: "", expected: "Unsupported media type (unknown)" },
    ];

    for (const [idx, item] of cases.entries()) {
      mockTransport.remoteFetch.mockResolvedValueOnce(
        makeFakeResponse({ contentType: item.contentType, blobType: item.blobType }),
      );
      await expect(resolveRemoteMediaUrl(`/api/media/bad-${idx}`)).rejects.toThrow(item.expected);
    }
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("accepts image/audio/video MIME types and normalizes Blob.type", async () => {
    mockTransport.remoteFetch
      .mockResolvedValueOnce(makeFakeResponse({ contentType: 'video/mp4; codecs="avc1"', blobType: "" }))
      .mockResolvedValueOnce(makeFakeResponse({ contentType: "image/webp", blobType: "" }))
      .mockResolvedValueOnce(makeFakeResponse({ contentType: null, blobType: "audio/mpeg" }));

    await expect(resolveRemoteMediaUrl("/api/media/clip.mp4")).resolves.toBe("blob:https://app.example/1");
    expect(createdBlobs[0]?.type).toBe("video/mp4");

    await expect(resolveRemoteMediaUrl("/api/media/pic.webp")).resolves.toBe("blob:https://app.example/2");
    expect(createdBlobs[1]?.type).toBe("image/webp");

    await expect(resolveRemoteMediaUrl("/api/media/song.mp3")).resolves.toBe("blob:https://app.example/3");
    expect(createdBlobs[2]?.type).toBe("audio/mpeg");
  });

  it("deduplicates concurrent in-flight requests for the same owner and URL", async () => {
    let resolveFetch!: (res: Response) => void;
    mockTransport.remoteFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const p1 = resolveRemoteMediaUrl("/api/media/shared.png");
    const p2 = resolveRemoteMediaUrl("/api/media/shared.png");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(1);

    resolveFetch(makeFakeResponse({ contentType: "image/png" }));
    const [u1, u2] = await Promise.all([p1, p2]);
    expect(u1).toBe("blob:https://app.example/1");
    expect(u2).toBe(u1);
  });

  it("enforces LRU eviction at image pool limit and promotes recently accessed items", async () => {
    mockTransport.remoteFetch.mockImplementation(async () => makeFakeResponse({ contentType: "image/png" }));

    for (let i = 1; i <= MAX_CACHED_IMAGE_BLOBS; i += 1) {
      await resolveRemoteMediaUrl(`/api/media/item-${i}`);
    }
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Touch item-1 so item-2 becomes the least-recently-used entry.
    await expect(resolveRemoteMediaUrl("/api/media/item-1")).resolves.toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CACHED_IMAGE_BLOBS);

    await expect(resolveRemoteMediaUrl(`/api/media/item-${MAX_CACHED_IMAGE_BLOBS + 1}`)).resolves.toBe(
      `blob:https://app.example/${MAX_CACHED_IMAGE_BLOBS + 1}`,
    );
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/2");

    // item-1 is still cached; item-2 was evicted and must re-fetch.
    await resolveRemoteMediaUrl("/api/media/item-1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CACHED_IMAGE_BLOBS + 1);
    await resolveRemoteMediaUrl("/api/media/item-2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CACHED_IMAGE_BLOBS + 2);
  });

  it("caps concurrent image fetches at MAX_CONCURRENT_IMAGE_FETCHES and cancels queued requests on AbortSignal", async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];
    mockTransport.remoteFetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          resolvers.push(() => {
            active -= 1;
            resolve(makeFakeResponse({ contentType: "image/png" }));
          });
        }),
    );

    const abortedController = new AbortController();
    const promises: Array<Promise<string>> = [];
    for (let i = 1; i <= 12; i += 1) {
      const opts = i === 10 ? { signal: abortedController.signal } : undefined;
      promises.push(resolveRemoteMediaUrl(`/api/media/grid-${i}.png`, opts));
    }

    expect(peak).toBe(MAX_CONCURRENT_IMAGE_FETCHES);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_IMAGE_FETCHES);

    // Abort a queued item before it starts: it rejects immediately and never hits remoteFetch.
    abortedController.abort();
    await expect(promises[9]).rejects.toThrow("Aborted");

    while (resolvers.length > 0) {
      const next = resolvers.shift()!;
      next();
      await Promise.resolve();
      await Promise.resolve();
    }

    const settled = await Promise.allSettled(promises);
    expect(settled.filter((entry) => entry.status === "fulfilled")).toHaveLength(11);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(11);
    expect(peak).toBe(MAX_CONCURRENT_IMAGE_FETCHES);
  });

  it("retries transient 429/503/network failures with Retry-After and backoff, but fails fast on 403/404", async () => {
    mockTransport.remoteFetch
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 429, retryAfter: "0" }))
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 503 }))
      .mockRejectedValueOnce(new TypeError("network down"))
      .mockResolvedValueOnce(makeFakeResponse({ ok: true, status: 200, contentType: "image/png" }));

    const url = await resolveRemoteMediaUrl("/api/media/flaky.png", { retryDelaysMs: [1, 1, 1] });
    expect(url).toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(4);

    mockTransport.remoteFetch
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 403 }))
      .mockResolvedValueOnce(
        makeFakeResponse({
          ok: false,
          status: 404,
          contentType: "application/json",
          bodyText: JSON.stringify({ code: "media_link_expired", error: "expired" }),
        }),
      );

    await expect(resolveRemoteMediaUrl("/api/media/denied.png", { retryDelaysMs: [1, 1] })).rejects.toMatchObject({
      status: 403,
      retryable: false,
    });
    const expiredErr = await resolveRemoteMediaUrl("/api/threads/t/messages/m/file?media=abc", {
      retryDelaysMs: [1, 1],
    }).catch((err: unknown) => err);
    expect(expiredErr).toBeInstanceOf(RemoteMediaError);
    expect((expiredErr as RemoteMediaError).status).toBe(404);
    expect((expiredErr as RemoteMediaError).code).toBe("media_link_expired");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(6);
  });

  it("never revokes retained active blobs under LRU/byte-budget pressure until released", async () => {
    const bigChunk = Math.floor(MAX_CACHED_IMAGE_BYTES / 2) + 1024;
    mockTransport.remoteFetch.mockImplementation(async () =>
      makeFakeResponse({ contentType: "image/png", byteLength: bigChunk }),
    );

    const firstUrl = await resolveRemoteMediaUrl("/api/media/huge-1.png");
    const releaseFirst = retainMediaBlobUrl(firstUrl);

    const secondUrl = await resolveRemoteMediaUrl("/api/media/huge-2.png");
    // Combined bytes exceed MAX_CACHED_IMAGE_BYTES, but firstUrl is actively retained so it must stay alive.
    expect(revokeObjectURL).not.toHaveBeenCalled();

    const thirdUrl = await resolveRemoteMediaUrl("/api/media/huge-3.png");
    // secondUrl has refCount 0 and gets evicted; firstUrl remains untouched.
    expect(revokeObjectURL).toHaveBeenCalledWith(secondUrl);
    expect(revokeObjectURL).not.toHaveBeenCalledWith(firstUrl);
    expect(thirdUrl).toBe("blob:https://app.example/3");

    // Releasing firstUrl triggers byte-budget cleanup now that it is idle.
    releaseFirst();
    expect(revokeObjectURL).toHaveBeenCalledWith(firstUrl);
  });

  it("isolates cache by ownerKey and rejects if session changes mid-flight", async () => {
    mockTransport.remoteFetch.mockImplementation(async () => makeFakeResponse({ contentType: "image/png" }));

    const urlA = await resolveRemoteMediaUrl("/api/media/avatar.png");
    activeAuth = makeAuth("owner-b");
    const urlB = await resolveRemoteMediaUrl("/api/media/avatar.png");
    expect(urlA).toBe("blob:https://app.example/1");
    expect(urlB).toBe("blob:https://app.example/2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    let resolveMidFlight!: (res: Response) => void;
    mockTransport.remoteFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveMidFlight = resolve;
        }),
    );

    const pending = resolveRemoteMediaUrl("/api/media/session-race.png");
    activeAuth = makeAuth("owner-a");
    resolveMidFlight(makeFakeResponse({ contentType: "image/png" }));

    await expect(pending).rejects.toThrow("PWA session changed");
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/3");
  });

  it("clears single owner cache entries and swallows revokeObjectURL errors on full clear", async () => {
    mockTransport.remoteFetch.mockImplementation(async () => makeFakeResponse({ contentType: "image/png" }));

    activeAuth = null;
    clearCachedMediaBlob("/api/media/none.png");
    expect(revokeObjectURL).not.toHaveBeenCalled();

    activeAuth = makeAuth("owner-a");
    await resolveRemoteMediaUrl("/api/media/a.png");
    activeAuth = makeAuth("owner-b");
    await resolveRemoteMediaUrl("/api/media/a.png");

    activeAuth = makeAuth("owner-a");
    clearCachedMediaBlob("/api/media/missing.png");
    expect(revokeObjectURL).not.toHaveBeenCalled();

    clearCachedMediaBlob("/api/media/a.png");
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");

    // owner-b entry remains cached.
    activeAuth = makeAuth("owner-b");
    await expect(resolveRemoteMediaUrl("/api/media/a.png")).resolves.toBe("blob:https://app.example/2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    revokeObjectURL.mockImplementationOnce(() => {
      throw new Error("revoke failed");
    });
    expect(() => revokeMediaBlobCache()).not.toThrow();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/2");
  });

  it("downloadRemoteUrl rejects on non-OK response without touching DOM or object URLs", async () => {
    const createElement = vi.fn();
    vi.stubGlobal("document", { createElement, body: { append: vi.fn() } });
    mockTransport.remoteFetch.mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 500 }));

    await expect(downloadRemoteUrl("/api/files/doc.pdf", "doc.pdf")).rejects.toThrow("Download failed (500)");
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(createElement).not.toHaveBeenCalled();
  });

  it("downloadRemoteUrl creates octet-stream blob, removes link even on click throw, and schedules deferred revoke", async () => {
    vi.useFakeTimers();
    const link = {
      href: "",
      download: "",
      style: { display: "" },
      click: vi.fn(() => {
        throw new Error("click blocked");
      }),
      remove: vi.fn(),
    };
    const append = vi.fn();
    vi.stubGlobal("document", {
      createElement: vi.fn(() => link),
      body: { append },
    });
    const customFetch = vi.fn() as unknown as typeof fetch;
    mockTransport.remoteFetch.mockResolvedValueOnce(
      makeFakeResponse({ ok: true, contentType: "text/html", bodyText: "<html/>" }),
    );

    await expect(downloadRemoteUrl("/api/files/report.html", "report.html", customFetch)).rejects.toThrow(
      "click blocked",
    );
    expect(mockTransport.remoteFetch).toHaveBeenCalledWith("/api/files/report.html", undefined, customFetch);
    expect(createdBlobs[0]?.type).toBe("application/octet-stream");
    expect(link.href).toBe("blob:https://app.example/1");
    expect(link.download).toBe("report.html");
    expect(link.style.display).toBe("none");
    expect(append).toHaveBeenCalledWith(link);
    expect(link.remove).toHaveBeenCalledTimes(1);

    // Revocation is deferred (not synchronous inside finally) and fires once the cleanup timer elapses.
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");
  });

  it("starts a fresh fetch when a second caller arrives synchronously after the sole waiter aborts", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let resolveSecond!: (res: Response) => void;
    mockTransport.remoteFetch
      .mockImplementationOnce((_path, init) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
      })
      .mockImplementationOnce((_path, init) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        });
      });

    const firstController = new AbortController();
    const p1 = resolveRemoteMediaUrl("/api/media/sync-reenter.png", { signal: firstController.signal });
    firstController.abort();
    const p2 = resolveRemoteMediaUrl("/api/media/sync-reenter.png");

    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0]?.aborted).toBe(true);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    resolveSecond(makeFakeResponse({ contentType: "image/png" }));
    await expect(p2).resolves.toBe("blob:https://app.example/1");
  });

  it("keeps shared in-flight fetch alive on partial waiter abort and cancels only when the final waiter aborts", async () => {
    const capturedSignals: Array<AbortSignal | undefined> = [];
    let resolveFirst!: (res: Response) => void;
    mockTransport.remoteFetch
      .mockImplementationOnce((_path, init) => {
        capturedSignals.push(init?.signal ?? undefined);
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      })
      .mockImplementationOnce((_path, init) => {
        capturedSignals.push(init?.signal ?? undefined);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
      });

    const w1 = new AbortController();
    const w2 = new AbortController();
    const p1 = resolveRemoteMediaUrl("/api/media/multi-waiter-a.png", { signal: w1.signal });
    const p2 = resolveRemoteMediaUrl("/api/media/multi-waiter-a.png", { signal: w2.signal });
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(1);

    w1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignals[0]?.aborted).toBe(false);

    resolveFirst(makeFakeResponse({ contentType: "image/png" }));
    await expect(p2).resolves.toBe("blob:https://app.example/1");

    const w3 = new AbortController();
    const w4 = new AbortController();
    const p3 = resolveRemoteMediaUrl("/api/media/multi-waiter-b.png", { signal: w3.signal });
    const p4 = resolveRemoteMediaUrl("/api/media/multi-waiter-b.png", { signal: w4.signal });
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    w3.abort();
    await expect(p3).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignals[1]?.aborted).toBe(false);

    w4.abort();
    await expect(p4).rejects.toMatchObject({ name: "AbortError" });
    expect(capturedSignals[1]?.aborted).toBe(true);
    // Allow aborted flight's finally() to release its concurrency slot cleanly.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("caps video pool concurrency separately from images and infers video pool from URL, explicit kind, and MIME", async () => {
    let activeVideos = 0;
    let peakVideos = 0;
    let resolvedVideos = 0;
    const videoResolvers: Array<() => void> = [];
    const imageResolvers: Array<() => void> = [];

    mockTransport.remoteFetch.mockImplementation((path) => {
      if (path.includes("img-free")) {
        return new Promise<Response>((resolve) => {
          imageResolvers.push(() => resolve(makeFakeResponse({ contentType: "image/png" })));
        });
      }
      return new Promise<Response>((resolve) => {
        activeVideos += 1;
        peakVideos = Math.max(peakVideos, activeVideos);
        videoResolvers.push(() => {
          activeVideos -= 1;
          resolvedVideos += 1;
          resolve(makeFakeResponse({ contentType: "video/mp4" }));
        });
      });
    });

    const videoPromises = [
      resolveRemoteMediaUrl("/api/media/clip-1.mp4"),
      resolveRemoteMediaUrl("/api/media/clip-2.webm"),
      resolveRemoteMediaUrl("/api/media/clip-3.mov"),
      resolveRemoteMediaUrl("/api/threads/t/messages/m/file?media=clip-4"),
      resolveRemoteMediaUrl("/api/media/explicit-video", { kind: "video" }),
    ];

    expect(peakVideos).toBe(MAX_CONCURRENT_VIDEO_FETCHES);
    expect(videoResolvers).toHaveLength(MAX_CONCURRENT_VIDEO_FETCHES);

    // Saturated video slots must not block image fetches.
    const imagePromise = resolveRemoteMediaUrl("/api/media/img-free.png");
    expect(imageResolvers).toHaveLength(1);
    imageResolvers.shift()!();
    await expect(imagePromise).resolves.toMatch(/^blob:/);

    while (resolvedVideos < videoPromises.length) {
      if (videoResolvers.length > 0) {
        videoResolvers.shift()!();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(videoPromises);
    expect(peakVideos).toBe(MAX_CONCURRENT_VIDEO_FETCHES);

    // Video pool LRU eviction and MIME promotion from an image-like URL returning video/*.
    mockTransport.remoteFetch.mockReset();
    mockTransport.remoteFetch.mockImplementation(async () => makeFakeResponse({ contentType: "video/mp4" }));
    revokeMediaBlobCache();
    revokeObjectURL.mockClear();
    urlCounter = 0;

    for (let i = 1; i <= MAX_CACHED_VIDEO_BLOBS; i += 1) {
      await resolveRemoteMediaUrl(`/api/media/vid-${i}.mp4`);
    }
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Opaque URL infers image pool initially, but video/mp4 response promotes it into the video cache pool.
    const promotedUrl = await resolveRemoteMediaUrl("/api/media/opaque-video-id");
    expect(promotedUrl).toBe(`blob:https://app.example/${MAX_CACHED_VIDEO_BLOBS + 1}`);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");
  });

  it("dispatches priority='high' queued entries ahead of normal-priority queued entries", async () => {
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    mockTransport.remoteFetch.mockImplementation((path) => {
      started.push(path);
      return new Promise<Response>((resolve) => {
        resolvers.set(path, () => resolve(makeFakeResponse({ contentType: "image/png" })));
      });
    });

    const initial: Array<Promise<string>> = [];
    for (let i = 1; i <= MAX_CONCURRENT_IMAGE_FETCHES; i += 1) {
      initial.push(resolveRemoteMediaUrl(`/api/media/slot-${i}.png`));
    }
    const normalA = resolveRemoteMediaUrl("/api/media/normal-a.png");
    const normalB = resolveRemoteMediaUrl("/api/media/normal-b.png");
    const high1 = resolveRemoteMediaUrl("/api/media/high-1.png", { priority: "high" });
    const high2 = resolveRemoteMediaUrl("/api/media/high-2.png", { priority: "high" });

    expect(started).toHaveLength(MAX_CONCURRENT_IMAGE_FETCHES);

    resolvers.get("/api/media/slot-1.png")!();
    await initial[0];
    expect(started[MAX_CONCURRENT_IMAGE_FETCHES]).toBe("/api/media/high-1.png");

    resolvers.get("/api/media/slot-2.png")!();
    await initial[1];
    expect(started[MAX_CONCURRENT_IMAGE_FETCHES + 1]).toBe("/api/media/high-2.png");

    resolvers.get("/api/media/slot-3.png")!();
    await initial[2];
    expect(started[MAX_CONCURRENT_IMAGE_FETCHES + 2]).toBe("/api/media/normal-a.png");

    resolvers.get("/api/media/slot-4.png")!();
    await initial[3];
    expect(started[MAX_CONCURRENT_IMAGE_FETCHES + 3]).toBe("/api/media/normal-b.png");

    for (const key of [
      "/api/media/high-1.png",
      "/api/media/high-2.png",
      "/api/media/normal-a.png",
      "/api/media/normal-b.png",
    ]) {
      resolvers.get(key)!();
    }
    await Promise.all([normalA, normalB, high1, high2]);
  });

  it("times out stalled headers and non-streaming body reads as retryable errors and retries cleanly", async () => {
    vi.useFakeTimers();

    // 1. Header-stage timeout retries and succeeds.
    mockTransport.remoteFetch
      .mockImplementationOnce((_path, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true,
          });
        });
      })
      .mockResolvedValueOnce(makeFakeResponse({ contentType: "image/png" }));

    const headerRetryPromise = resolveRemoteMediaUrl("/api/media/slow-header.png", {
      attemptTimeoutMs: 50,
      retryDelaysMs: [10],
    });
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(10);
    await expect(headerRetryPromise).resolves.toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    // 2. Non-streaming res.blob() body hang after headers arrive must still time out and retry.
    mockTransport.remoteFetch
      .mockResolvedValueOnce(
        makeFakeResponse({
          contentType: "image/png",
          blobImpl: () => new Promise<Blob>(() => {}),
        }),
      )
      .mockResolvedValueOnce(makeFakeResponse({ contentType: "image/png" }));

    const bodyRetryPromise = resolveRemoteMediaUrl("/api/media/hanging-body.png", {
      attemptTimeoutMs: 50,
      retryDelaysMs: [10],
    });
    await vi.advanceTimersByTimeAsync(50);
    await vi.advanceTimersByTimeAsync(10);
    await expect(bodyRetryPromise).resolves.toBe("blob:https://app.example/2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(4);

    // 3. Exhausted timeout surfaces retryable RemoteMediaError.
    mockTransport.remoteFetch.mockResolvedValueOnce(
      makeFakeResponse({
        contentType: "image/png",
        blobImpl: () => new Promise<Blob>(() => {}),
      }),
    );
    const exhaustedPromise = resolveRemoteMediaUrl("/api/media/always-hangs.png", {
      attemptTimeoutMs: 40,
      retryDelaysMs: [],
    });
    const exhaustedCatch = exhaustedPromise.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(40);
    const timeoutErr = await exhaustedCatch;
    expect(timeoutErr).toBeInstanceOf(RemoteMediaError);
    expect((timeoutErr as RemoteMediaError).message).toBe("Media load timed out");
    expect((timeoutErr as RemoteMediaError).retryable).toBe(true);
  });

  it("aborts a hanging non-streaming res.blob() immediately on caller abort or revokeMediaBlobCache and frees the slot", async () => {
    vi.useFakeTimers();

    // Fill all image concurrency slots with responses whose headers resolve immediately while res.blob() hangs.
    const controllers: AbortController[] = [];
    const blobResolvers: Array<(blob: Blob) => void> = [];
    mockTransport.remoteFetch.mockImplementation((path) => {
      if (path === "/api/media/queued-next.png") {
        return Promise.resolve(makeFakeResponse({ contentType: "image/png" }));
      }
      return Promise.resolve(
        makeFakeResponse({
          contentType: "image/png",
          blobImpl: () =>
            new Promise<Blob>((resolve) => {
              blobResolvers.push(resolve);
            }),
        }),
      );
    });

    const activePromises: Array<Promise<string>> = [];
    for (let i = 0; i < MAX_CONCURRENT_IMAGE_FETCHES; i += 1) {
      const controller = new AbortController();
      controllers.push(controller);
      activePromises.push(
        resolveRemoteMediaUrl(`/api/media/hang-slot-${i}.png`, {
          signal: controller.signal,
          attemptTimeoutMs: 60_000,
          retryDelaysMs: [],
        }),
      );
    }
    const queuedPromise = resolveRemoteMediaUrl("/api/media/queued-next.png", {
      attemptTimeoutMs: 60_000,
      retryDelaysMs: [],
    });

    // Wait for headers to resolve and enter res.blob() without advancing timers.
    await Promise.resolve();
    await Promise.resolve();
    expect(blobResolvers).toHaveLength(MAX_CONCURRENT_IMAGE_FETCHES);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_IMAGE_FETCHES);

    // Caller abort must immediately abort readBlobWithAbort and free the slot for the queued request.
    controllers[0]!.abort();
    await expect(activePromises[0]).rejects.toMatchObject({ name: "AbortError" });
    await expect(queuedPromise).resolves.toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(MAX_CONCURRENT_IMAGE_FETCHES + 1);

    // revokeMediaBlobCache() must also immediately reject the remaining hanging res.blob() reads as invalidated.
    const remaining = activePromises.slice(1).map((p) => p.catch((err: unknown) => err));
    revokeMediaBlobCache();
    const errors = await Promise.all(remaining);
    for (const err of errors) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("PWA media request invalidated");
    }
  });

  it("allows slow valid video streams beyond initial timeout but cancels stalled ReadableStream readers", async () => {
    vi.useFakeTimers();

    // Slow but continuously progressing video stream: 4 chunks * 30ms = 120ms > attemptTimeoutMs (50ms).
    let chunkCount = 0;
    const steadyStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            chunkCount += 1;
            if (chunkCount <= 4) {
              controller.enqueue(new Uint8Array([chunkCount]));
            } else {
              controller.close();
            }
            resolve();
          }, 30);
        });
      },
    });
    mockTransport.remoteFetch.mockResolvedValueOnce(
      makeFakeResponse({ contentType: "video/mp4", body: steadyStream }),
    );

    const steadyPromise = resolveRemoteMediaUrl("/api/media/steady.mp4", {
      attemptTimeoutMs: 50,
      retryDelaysMs: [],
    });
    await vi.advanceTimersByTimeAsync(160);
    await expect(steadyPromise).resolves.toBe("blob:https://app.example/1");
    expect(createdBlobs[0]?.size).toBe(4);
    expect(createdBlobs[0]?.type).toBe("video/mp4");

    // Stalled stream: emits one chunk then stalls past stall timeout -> reader.cancel() & retryable error.
    const cancelSpy = vi.fn(async () => undefined);
    let readCalls = 0;
    let resolvePendingRead!: (result: { value: undefined; done: true }) => void;
    const stalledBody = {
      getReader: () => ({
        read: () => {
          readCalls += 1;
          if (readCalls === 1) {
            return Promise.resolve({ value: new Uint8Array([1, 2]), done: false });
          }
          return new Promise<{ value: undefined; done: true }>((resolve) => {
            resolvePendingRead = resolve;
          });
        },
        cancel: () => {
          void cancelSpy();
          resolvePendingRead?.({ value: undefined, done: true });
          return Promise.resolve();
        },
        releaseLock: vi.fn(),
      }),
    } as unknown as ReadableStream<Uint8Array>;

    mockTransport.remoteFetch.mockResolvedValueOnce(
      makeFakeResponse({ contentType: "video/mp4", body: stalledBody }),
    );

    const stalledPromise = resolveRemoteMediaUrl("/api/media/stalled.mp4", {
      attemptTimeoutMs: 50,
      retryDelaysMs: [],
    });
    const stalledCatch = stalledPromise.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(50);
    const stallErr = await stalledCatch;
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(stallErr).toBeInstanceOf(RemoteMediaError);
    expect((stallErr as RemoteMediaError).message).toBe("Media stream stalled");
    expect((stallErr as RemoteMediaError).retryable).toBe(true);
  });

  it("parses HTTP-date Retry-After headers, caps Retry-After at 10s, and caps transient retries at MAX_TRANSIENT_RETRIES", async () => {
    vi.useFakeTimers();
    const baseTime = Date.parse("2026-12-30T00:00:00.000Z");
    vi.setSystemTime(baseTime);

    const inThreeSeconds = new Date(baseTime + 3_000).toUTCString();
    const inSixtySeconds = new Date(baseTime + 60_000).toUTCString();

    mockTransport.remoteFetch
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 429, retryAfter: inThreeSeconds }))
      .mockResolvedValueOnce(makeFakeResponse({ ok: false, status: 503, retryAfter: inSixtySeconds }))
      .mockResolvedValueOnce(makeFakeResponse({ ok: true, status: 200, contentType: "image/png" }));

    const pending = resolveRemoteMediaUrl("/api/media/retry-after-date.png", { retryDelaysMs: [50, 50, 50] });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    // 60s HTTP-date must be capped at 10_000ms.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("blob:https://app.example/1");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(3);

    // Even when 5 retry delays are provided, MAX_TRANSIENT_RETRIES (3) caps total attempts at 4.
    mockTransport.remoteFetch.mockReset();
    mockTransport.remoteFetch.mockResolvedValue(makeFakeResponse({ ok: false, status: 503 }));

    const cappedPromise = resolveRemoteMediaUrl("/api/media/retry-cap.png", {
      retryDelaysMs: [10, 10, 10, 10, 10],
    });
    const cappedCatch = cappedPromise.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(100);
    const err = await cappedCatch;
    expect(err).toBeInstanceOf(RemoteMediaError);
    expect((err as RemoteMediaError).status).toBe(503);
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(4);
  });

  it("defers revocation for retained blobs cleared via clearCachedMediaBlob and preserves refCount on same-blobUrl re-insertion", async () => {
    mockTransport.remoteFetch.mockImplementation(async () => makeFakeResponse({ contentType: "image/png" }));

    const url1 = await resolveRemoteMediaUrl("/api/media/retained.png");
    const r1 = retainMediaBlobUrl(url1);
    const r2 = retainMediaBlobUrl(url1);

    clearCachedMediaBlob("/api/media/retained.png");
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Cache entry was cleared, so a new request fetches a replacement URL.
    const url2 = await resolveRemoteMediaUrl("/api/media/retained.png");
    expect(url2).toBe("blob:https://app.example/2");
    expect(revokeObjectURL).not.toHaveBeenCalled();

    r1();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Final release revokes the stale blob; extra calls are idempotent.
    r2();
    r2();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(url1);

    // Re-inserting an identical blobUrl preserves active refCount instead of clobbering it to 0.
    revokeObjectURL.mockClear();
    const bigChunk = Math.floor(MAX_CACHED_IMAGE_BYTES / 2) + 1024;
    mockTransport.remoteFetch.mockImplementation(async () =>
      makeFakeResponse({ contentType: "image/png", byteLength: bigChunk }),
    );
    createObjectURL.mockImplementationOnce(() => "blob:https://app.example/same");
    const sameUrl = await resolveRemoteMediaUrl("/api/media/same-url.png");
    const releaseSame = retainMediaBlobUrl(sameUrl);

    clearCachedMediaBlob("/api/media/same-url.png");
    createObjectURL.mockImplementationOnce(() => "blob:https://app.example/same");
    await expect(resolveRemoteMediaUrl("/api/media/same-url.png")).resolves.toBe("blob:https://app.example/same");

    // Trigger byte-budget eviction pressure: retained sameUrl must NOT be evicted.
    await resolveRemoteMediaUrl("/api/media/pressure-1.png");
    await resolveRemoteMediaUrl("/api/media/pressure-2.png");
    expect(revokeObjectURL).not.toHaveBeenCalledWith("blob:https://app.example/same");

    releaseSame();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/same");
  });

  it("dispatches and unsubscribes reconnect notifications via notifyPwaMediaReconnect and subscribePwaMediaReconnect", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    });

    const listener = vi.fn();
    const unsubscribe = subscribePwaMediaReconnect(listener);

    notifyPwaMediaReconnect();
    notifyPwaMediaReconnect();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    notifyPwaMediaReconnect();
    expect(listener).toHaveBeenCalledTimes(2);

    // Safe no-op when window is unavailable.
    vi.stubGlobal("window", undefined);
    const noopUnsub = subscribePwaMediaReconnect(listener);
    expect(() => notifyPwaMediaReconnect()).not.toThrow();
    expect(() => noopUnsub()).not.toThrow();
  });
});
