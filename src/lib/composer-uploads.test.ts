import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardUnsentUpload, releaseAttachmentImagePreview } from "./composer-attachments";
import { getDraftAttachments, setDraftAttachments } from "./drafts";
import { makePwaOwnerKey } from "./pwa-config";
import { setActivePwaAuth } from "./pwa-transport";
import {
  PWA_IMAGE_COMPRESS_CONCURRENCY,
  PWA_ONLINE_COMPRESS_THRESHOLD_BYTES,
  PWA_REMOTE_IMAGE_UPLOAD_CONCURRENCY,
  cancelDraftImageUpload,
  uploadDraftImage,
} from "./composer-uploads";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const draftId = "bot:upload:thread";
let store: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  store = memoryStorage();
  vi.stubGlobal("localStorage", store);
});

afterEach(() => {
  for (const attachment of getDraftAttachments(store, draftId)) {
    if (attachment.kind === "image") releaseAttachmentImagePreview(attachment);
  }
  setActivePwaAuth(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function pendingUpload() {
  vi.spyOn(crypto, "randomUUID").mockReturnValue("abc12345-1111-2222-3333-abcdef123456");
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      started.resolve();
      return response.promise;
    }
    return Response.json({ ok: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  const file = new File(["image bytes"], "photo.png", { type: "image/png" });
  const uploading = uploadDraftImage(draftId, file);
  const path = "/private/attachments/abc12345-1111-2222-3333-abcdef123456.png";
  return {
    started: started.promise,
    uploading,
    fetchMock,
    path,
    finish: () => response.resolve(Response.json({ path, mime: file.type, bytes: file.size })),
    refuse: () => response.resolve(Response.json({ error: "upload refused" }, { status: 413 })),
  };
}

describe("draft image uploads", () => {
  it("discards a completed upload removed while its preview was still uploading", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const pending = pendingUpload();
    await pending.started;
    const image = getDraftAttachments(store, draftId)[0]!;
    expect(image).toMatchObject({ kind: "image", uploading: true, path: "" });
    if (image.kind !== "image") throw new Error("expected pending image");
    releaseAttachmentImagePreview(image);
    discardUnsentUpload(image);
    setDraftAttachments(store, draftId, []);
    expect(pending.fetchMock).toHaveBeenCalledTimes(1);

    pending.finish();
    await pending.uploading;

    expect(getDraftAttachments(store, draftId)).toEqual([]);
    expect(pending.fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([
      ["/api/attachments/abc12345-1111-2222-3333-abcdef123456.png", { method: "DELETE" }],
    ]);
    expect(revoke).toHaveBeenCalledWith(image.previewUrl);
  });

  it("keeps the uploaded file in its original draft when another draft is opened", async () => {
    const pending = pendingUpload();
    await pending.started;
    expect(getDraftAttachments(store, "bot:other:thread")).toEqual([]);

    pending.finish();
    await pending.uploading;

    expect(getDraftAttachments(store, draftId)).toEqual([
      expect.objectContaining({ kind: "image", path: pending.path, name: "photo.png" }),
    ]);
    expect(getDraftAttachments(store, draftId)[0]).not.toHaveProperty("uploading");
    expect(getDraftAttachments(store, "bot:other:thread")).toEqual([]);
    expect(pending.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves a newer attachment when the removed upload finishes", async () => {
    const pending = pendingUpload();
    await pending.started;
    const replacement = { kind: "file" as const, id: "new-file", path: "/private/attachments/notes.txt", name: "notes.txt", size: 10 };
    setDraftAttachments(store, draftId, [replacement]);

    pending.finish();
    await pending.uploading;

    expect(getDraftAttachments(store, draftId)).toEqual([replacement]);
    expect(pending.fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([
      ["/api/attachments/abc12345-1111-2222-3333-abcdef123456.png", { method: "DELETE" }],
    ]);
  });

  it("does not request deletion when a removed upload fails without a saved file", async () => {
    const pending = pendingUpload();
    await pending.started;
    setDraftAttachments(store, draftId, []);

    pending.refuse();
    await expect(pending.uploading).rejects.toThrow("upload refused");

    expect(getDraftAttachments(store, draftId)).toEqual([]);
    expect(pending.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("queues an uploading HEIC placeholder without previewUrl and yields a paint frame before transcoding", async () => {
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-1",
      deviceId: "dev-1",
      token: "tok-pwa",
      environmentId: "env-1",
      ownerKey: makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1"),
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:transcoded-webp");
    const decodeDeferred = Promise.withResolvers<{ width: number; height: number; close: () => void }>();
    const createImageBitmapMock = vi.fn(() => decodeDeferred.promise);
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(public width: number, public height: number) {}
      getContext() { return { drawImage: vi.fn() }; }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array(64)], { type: opts?.type || "image/webp" });
      }
    });
    vi.spyOn(crypto, "randomUUID").mockReturnValue("11111111-1111-4111-8111-111111111111");
    const fetchDeferred = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(() => fetchDeferred.promise);
    vi.stubGlobal("fetch", fetchMock);

    const heic = new File([new Uint8Array(16)], "IMG_0001.HEIC", { type: "" });
    const uploading = uploadDraftImage(draftId, heic);

    // Synchronously in the first frame: placeholder is added with uploading: true and no raw HEIC blob URL,
    // and neither heavy decoding nor network upload has started yet.
    const initial = getDraftAttachments(store, draftId);
    expect(initial).toHaveLength(1);
    expect(initial[0]).toMatchObject({ kind: "image", uploading: true, path: "", name: "IMG_0001.HEIC", mime: "image/heic" });
    expect((initial[0] as { previewUrl?: string }).previewUrl).toBeUndefined();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Flush the animation frame so background transcoding starts.
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    await vi.waitFor(() => expect(createImageBitmapMock).toHaveBeenCalledTimes(1));

    // Resolve transcoding: previewUrl updates smoothly while upload is still in flight.
    decodeDeferred.resolve({ width: 1000, height: 800, close: vi.fn() });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const midUpload = getDraftAttachments(store, draftId);
    expect(midUpload[0]).toMatchObject({
      kind: "image",
      uploading: true,
      name: "IMG_0001.webp",
      mime: "image/webp",
      previewUrl: "blob:transcoded-webp",
    });

    fetchDeferred.resolve(new Response(JSON.stringify({
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.webp",
      mime: "image/webp",
      bytes: 64,
    }), { status: 201, headers: { "content-type": "application/json" } }));
    await uploading;

    const done = getDraftAttachments(store, draftId);
    expect(done[0]).toMatchObject({
      kind: "image",
      path: "/private/attachments/11111111-1111-4111-8111-111111111111.webp",
      name: "IMG_0001.webp",
      previewUrl: "blob:transcoded-webp",
    });
    expect(done[0]).not.toHaveProperty("uploading");
  });

  it("aborts compression and upload if the placeholder is removed before the paint frame yields", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:removed-early");
    const createImageBitmapMock = vi.fn();
    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const jpg = new File([new Uint8Array(16)], "shot.jpg", { type: "image/jpeg" });
    const uploading = uploadDraftImage(draftId, jpg);
    expect(getDraftAttachments(store, draftId)).toHaveLength(1);

    setDraftAttachments(store, draftId, []);
    rafQueue.shift()!(16);
    await expect(uploading).resolves.toBeNull();
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith("blob:removed-early");
  });

  it("rolls back the placeholder when HEIC transcoding fails", async () => {
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-1",
      deviceId: "dev-1",
      token: "tok-pwa",
      environmentId: "env-1",
      ownerKey: makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1"),
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("decode failed")));
    const heic = new File([new Uint8Array(16)], "corrupt.heic", { type: "image/heic" });
    await expect(uploadDraftImage(draftId, heic)).rejects.toThrow("Unsupported image type");
    expect(getDraftAttachments(store, draftId)).toEqual([]);
  });

  it("aborts an in-flight upload immediately on cancel without error or PWA offline fallback", async () => {
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-cancel",
      deviceId: "dev-cancel",
      token: "tok-cancel",
      environmentId: "env-cancel",
      ownerKey: makePwaOwnerKey("https://relay.mxhan.com", "env-cancel", "ses-cancel"),
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    const started = Promise.withResolvers<AbortSignal>();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error("expected AbortSignal");
      started.resolve(signal);
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:cancelled-upload");

    const file = new File([new Uint8Array(32)], "slow.png", { type: "image/png" });
    const uploading = uploadDraftImage(draftId, file);
    const signal = await started.promise;
    const placeholder = getDraftAttachments(store, draftId)[0]!;
    expect(placeholder).toMatchObject({ kind: "image", uploading: true, path: "" });
    expect(signal.aborted).toBe(false);

    expect(cancelDraftImageUpload(placeholder.id)).toBe(true);
    expect(signal.aborted).toBe(true);
    await expect(uploading).resolves.toBeNull();
    expect(getDraftAttachments(store, draftId)).toEqual([]);
    expect(revoke).toHaveBeenCalledWith("blob:cancelled-upload");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not swallow an external AbortError: rethrows locally and falls back to offline queue in remote PWA", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("Timed out", "AbortError"); }));
    const file = new File([new Uint8Array(32)], "timeout.png", { type: "image/png" });
    await expect(uploadDraftImage(draftId, file)).rejects.toMatchObject({ name: "AbortError" });
    expect(getDraftAttachments(store, draftId)).toEqual([]);

    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com", sessionId: "ses-timeout", deviceId: "dev-timeout",
      token: "tok-timeout", environmentId: "env-timeout",
      ownerKey: makePwaOwnerKey("https://relay.mxhan.com", "env-timeout", "ses-timeout"),
      serverName: "Mac mini", scopes: ["admin"], pairedAt: 100,
    });
    await expect(uploadDraftImage(draftId, file)).resolves.toBeNull();
    expect(getDraftAttachments(store, draftId)).toMatchObject([
      { kind: "image", path: "", name: "timeout.png", compressedBlob: expect.any(Blob) },
    ]);
  });

  it("caps concurrent compression and remote PWA uploads at 2 across a 10-photo burst and compresses >800 KiB images online", async () => {
    setActivePwaAuth({
      relayUrl: "https://relay.mxhan.com",
      sessionId: "ses-burst",
      deviceId: "dev-burst",
      token: "tok-burst",
      environmentId: "env-burst",
      ownerKey: makePwaOwnerKey("https://relay.mxhan.com", "env-burst", "ses-burst"),
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });
    expect(PWA_ONLINE_COMPRESS_THRESHOLD_BYTES).toBe(800 * 1024);

    let activeCompress = 0;
    let peakCompress = 0;
    vi.stubGlobal("createImageBitmap", vi.fn(async () => {
      activeCompress += 1;
      peakCompress = Math.max(peakCompress, activeCompress);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      activeCompress -= 1;
      return { width: 2000, height: 1500, close: vi.fn() };
    }));
    vi.stubGlobal("OffscreenCanvas", class {
      constructor(public width: number, public height: number) {}
      getContext() { return { drawImage: vi.fn() }; }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array(512)], { type: opts?.type || "image/webp" });
      }
    });

    let activeUploads = 0;
    let peakUploads = 0;
    let seq = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      activeUploads += 1;
      peakUploads = Math.max(peakUploads, activeUploads);
      const id = ++seq;
      const uploadId = new URL(String(url), "http://localhost").searchParams.get("uploadId")
        ?? `11111111-1111-4111-8111-${String(id).padStart(12, "0")}`;
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      activeUploads -= 1;
      return Response.json({
        path: `/private/attachments/${uploadId}.webp`,
        mime: "image/webp",
        bytes: 512,
      });
    }));

    const files = Array.from({ length: 10 }, (_, idx) =>
      new File([new Uint8Array(900 * 1024)], `batch-${idx + 1}.jpg`, { type: "image/jpeg" }),
    );
    await Promise.all(files.map((file) => uploadDraftImage(draftId, file)));

    expect(peakCompress).toBeGreaterThanOrEqual(1);
    expect(peakCompress).toBeLessThanOrEqual(PWA_IMAGE_COMPRESS_CONCURRENCY);
    expect(peakUploads).toBeGreaterThanOrEqual(1);
    expect(peakUploads).toBeLessThanOrEqual(PWA_REMOTE_IMAGE_UPLOAD_CONCURRENCY);
    const saved = getDraftAttachments(store, draftId);
    expect(saved).toHaveLength(10);
    expect(saved.every((att) => att.kind === "image" && att.path.endsWith(".webp") && !att.uploading)).toBe(true);
  });
});
