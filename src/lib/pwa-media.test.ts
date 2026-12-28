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
  MAX_CONCURRENT_IMAGE_FETCHES,
  RemoteMediaError,
  clearCachedMediaBlob,
  downloadRemoteUrl,
  resolveRemoteMediaUrl,
  retainMediaBlobUrl,
  revokeMediaBlobCache,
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
}): Response {
  const {
    ok = true,
    status = 200,
    contentType = "image/png",
    blobType = "",
    bodyText = "bytes",
    byteLength,
    retryAfter = null,
  } = opts;
  const payload = byteLength !== undefined ? new Uint8Array(byteLength) : bodyText;
  const blob = new Blob([payload], blobType ? { type: blobType } : undefined);
  return {
    ok,
    status,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === "content-type") return contentType;
        if (lower === "retry-after") return retryAfter;
        return null;
      },
    },
    blob: async () => blob,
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
});
