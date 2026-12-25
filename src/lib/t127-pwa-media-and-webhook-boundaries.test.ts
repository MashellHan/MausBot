import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PwaAuthRecord } from "./pwa-transport.ts";
import type { WebhookCredential } from "./webhooks.js";

const mockTransport = vi.hoisted(() => ({
  getPwaAuth: vi.fn<() => PwaAuthRecord | null>(),
  isRelayMediaPath: vi.fn<(path: string | null | undefined) => boolean>(),
  remoteFetch: vi.fn<(path: string, init?: RequestInit, fetchImpl?: typeof fetch) => Promise<Response>>(),
  remoteUrl: vi.fn<(path: string) => string>(),
}));

vi.mock("./pwa-transport.ts", () => mockTransport);

import {
  clearCachedMediaBlob,
  downloadRemoteUrl,
  resolveRemoteMediaUrl,
  revokeMediaBlobCache,
} from "./pwa-media.ts";
import {
  loadWebhookCredentials,
  removeWebhookCredential,
  saveWebhookCredential,
} from "./webhook-credentials.js";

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

function makeFakeResponse(contentType = "image/png", bodyText = "bytes"): Response {
  const blob = new Blob([bodyText], { type: contentType });
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null),
    },
    blob: async () => blob,
    arrayBuffer: async () => new TextEncoder().encode(bodyText).buffer,
  } as unknown as Response;
}

function deferredResponse(): { promise: Promise<Response>; resolve: (res: Response) => void } {
  let resolve!: (res: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeMemoryStore(initial?: string) {
  const map = new Map<string, string>();
  if (initial !== undefined) {
    map.set("omb-webhook-credentials", initial);
  }
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeCredential(id: string): WebhookCredential {
  return {
    endpointUrl: `http://127.0.0.1:8800/hooks/${id}`,
    secret: `whsec_${id}`,
    url: `http://127.0.0.1:8800/hooks/${id}/whsec_${id}`,
  };
}

describe("pwa-media race and TTL boundaries", () => {
  let activeAuth: PwaAuthRecord | null;
  let urlCounter: number;
  let createObjectURL: ReturnType<typeof vi.fn<(blob: Blob) => string>>;
  let revokeObjectURL: ReturnType<typeof vi.fn<(url: string) => void>>;

  beforeEach(() => {
    activeAuth = makeAuth("owner-a");
    urlCounter = 0;
    createObjectURL = vi.fn(() => {
      urlCounter += 1;
      return `blob:https://app.example/${urlCounter}`;
    });
    revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    mockTransport.getPwaAuth.mockImplementation(() => activeAuth);
    mockTransport.isRelayMediaPath.mockImplementation((path) => {
      if (!path || !activeAuth) return false;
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

  it("revokes blob URL, rejects, and skips cache when revokeMediaBlobCache runs mid-flight", async () => {
    const flight = deferredResponse();
    mockTransport.remoteFetch
      .mockImplementationOnce(() => flight.promise)
      .mockResolvedValueOnce(makeFakeResponse("image/png"));

    const pending = resolveRemoteMediaUrl("/api/media/epoch-race.png");
    revokeMediaBlobCache();

    flight.resolve(makeFakeResponse("image/png"));
    await expect(pending).rejects.toThrow("PWA media request invalidated");
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");

    await expect(resolveRemoteMediaUrl("/api/media/epoch-race.png")).resolves.toBe("blob:https://app.example/2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);
  });

  it("invalidates superseded flight on mid-flight clearCachedMediaBlob while second flight populates cache", async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    mockTransport.remoteFetch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const p1 = resolveRemoteMediaUrl("/api/media/superseded.png");
    clearCachedMediaBlob("/api/media/superseded.png");
    const p2 = resolveRemoteMediaUrl("/api/media/superseded.png");

    first.resolve(makeFakeResponse("image/png"));
    await expect(p1).rejects.toThrow("PWA media request invalidated");
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");

    second.resolve(makeFakeResponse("image/png"));
    await expect(p2).resolves.toBe("blob:https://app.example/2");

    await expect(resolveRemoteMediaUrl("/api/media/superseded.png")).resolves.toBe("blob:https://app.example/2");
    expect(mockTransport.remoteFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps downloadRemoteUrl object URL alive at 59_999ms and revokes at 60_000ms", async () => {
    vi.useFakeTimers();
    const link = { href: "", download: "", style: { display: "" }, click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", {
      createElement: vi.fn(() => link),
      body: { append: vi.fn() },
    });
    mockTransport.remoteFetch.mockResolvedValueOnce(makeFakeResponse("application/pdf", "%PDF-1.4"));

    await downloadRemoteUrl("/api/files/boundary.pdf", "boundary.pdf");
    expect(link.click).toHaveBeenCalledTimes(1);
    expect(link.remove).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(59_999);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:https://app.example/1");
  });
});

describe("webhook-credentials resilience and lock serialization boundaries", () => {
  afterEach(() => {
    revokeMediaBlobCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns empty on corrupted or non-object JSON and throwing getItem, then recovers on write", async () => {
    for (const payload of ["{bad-json", "[]", "null", "42"]) {
      const store = makeMemoryStore(payload);
      expect(await loadWebhookCredentials(store)).toEqual({});

      await removeWebhookCredential(store, "missing");
      expect(await loadWebhookCredentials(store)).toEqual({});

      const recovered = makeCredential("recovered");
      const storeForSave = makeMemoryStore(payload);
      await saveWebhookCredential(storeForSave, "recovered", recovered);
      expect(await loadWebhookCredentials(storeForSave)).toEqual({ recovered });
    }

    let failReads = true;
    const map = new Map<string, string>();
    const flakyReadStore = {
      getItem: (key: string) => {
        if (failReads) throw new Error("read denied");
        return map.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    expect(await loadWebhookCredentials(flakyReadStore)).toEqual({});
    const saved = makeCredential("after-read-err");
    await expect(removeWebhookCredential(flakyReadStore, "other")).resolves.toBeUndefined();
    await expect(saveWebhookCredential(flakyReadStore, "after-read-err", saved)).resolves.toBeUndefined();
    failReads = false;
    expect(await loadWebhookCredentials(flakyReadStore)).toEqual({ "after-read-err": saved });
  });

  it("swallows throwing setItem in save, remove, and legacy plaintext migration", async () => {
    const legacy = makeCredential("legacy-hook");
    const quotaStore = {
      getItem: () => JSON.stringify({ "legacy-hook": legacy }),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    await expect(loadWebhookCredentials(quotaStore)).resolves.toEqual({ "legacy-hook": legacy });
    await expect(saveWebhookCredential(quotaStore, "new-hook", makeCredential("new-hook"))).resolves.toBeUndefined();
    await expect(removeWebhookCredential(quotaStore, "legacy-hook")).resolves.toBeUndefined();
  });

  it("skips truncated (<13 bytes) and invalid base64 entries while preserving valid sibling credentials", async () => {
    const store = makeMemoryStore();
    const alpha = makeCredential("alpha");
    const beta = makeCredential("beta");
    await saveWebhookCredential(store, "alpha", alpha);

    const raw = JSON.parse(store.getItem("omb-webhook-credentials") ?? "{}") as Record<string, unknown>;
    raw.emptyCipher = btoa("");
    raw.ivOnly12Bytes = btoa("0123456789ab");
    raw.short13Bytes = btoa("0123456789abc");
    raw.badBase64 = "not!valid@base64==";
    raw.beta = beta;
    store.setItem("omb-webhook-credentials", JSON.stringify(raw));

    expect(await loadWebhookCredentials(store)).toEqual({ alpha, beta });
  });

  it("serializes concurrent save and remove calls via locked() without losing entries", async () => {
    let lockTail: Promise<void> = Promise.resolve();
    const requestLock = vi.fn(async <T>(_name: string, action: () => Promise<T>): Promise<T> => {
      const previous = lockTail;
      let release!: () => void;
      lockTail = new Promise<void>((res) => {
        release = res;
      });
      await previous;
      try {
        return await action();
      } finally {
        release();
      }
    });
    vi.stubGlobal("navigator", { locks: { request: requestLock } });

    const store = makeMemoryStore();
    const hookA = makeCredential("hook-a");
    const hookB = makeCredential("hook-b");
    const hookC = makeCredential("hook-c");

    await Promise.all([
      saveWebhookCredential(store, "hook-a", hookA),
      saveWebhookCredential(store, "hook-b", hookB),
      removeWebhookCredential(store, "hook-b"),
      saveWebhookCredential(store, "hook-c", hookC),
    ]);

    expect(requestLock).toHaveBeenCalledTimes(4);
    expect(requestLock).toHaveBeenCalledWith("omb-webhook-credentials", expect.any(Function));
    expect(await loadWebhookCredentials(store)).toEqual({
      "hook-a": hookA,
      "hook-c": hookC,
    });
  });
});
