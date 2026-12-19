import { appendDraftAttachments, cancelDraftSendRequest, getDraftAttachments, replaceDraftAttachment } from "./drafts";
import {
  AttachError,
  IMAGE_MAX_BYTES,
  discardUnsentUpload,
  handoffAttachmentImagePreview,
  imageAttachmentFromFile,
  isHeicImageFile,
  optimisticImageAttachment,
  releaseAttachmentImagePreview,
  type Attachment,
  type ImageAttachment,
} from "./composer-attachments";
import { compressImageForOutbox, type CompressedOutboxImage } from "./pwa-image-compress";
import { isMacOffline, isRemotePwaMode } from "./pwa-transport";
import { randomUuid } from "./random-uuid";

export const PWA_ONLINE_COMPRESS_THRESHOLD_BYTES = 2 * 1024 * 1024;

const activeImageUploads = new Map<string, AbortController>();

export function cancelDraftImageUpload(attachmentId: string): boolean {
  const controller = activeImageUploads.get(attachmentId);
  if (!controller) return false;
  activeImageUploads.delete(attachmentId);
  controller.abort();
  return true;
}

function isUploadAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function draftStore(): Pick<Storage, "getItem" | "setItem"> | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function hasPendingDraftAttachment(draftId: string, attachmentId: string): boolean {
  return getDraftAttachments(draftStore(), draftId).some((attachment) => attachment.id === attachmentId);
}

// Yield past the next paint so placeholder chips and input focus render before heavy image decode/encode runs.
function yieldToPaintFrame(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let rafId: number | undefined;
    let innerTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      if (rafId !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      if (innerTimer !== undefined) clearTimeout(innerTimer);
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    if (typeof requestAnimationFrame === "function" && (typeof document === "undefined" || !document.hidden)) {
      rafId = requestAnimationFrame(() => {
        innerTimer = setTimeout(done, 0);
      });
      fallbackTimer = setTimeout(done, 32);
    } else {
      fallbackTimer = setTimeout(done, 0);
    }
  });
}

function shouldFallbackToOfflineQueue(error: unknown): boolean {
  if (error instanceof AttachError || isUploadAbortError(error)) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (isMacOffline()) return true;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }
  return error instanceof Error;
}

function toUploadFile(original: File, compressed: CompressedOutboxImage): File {
  if (compressed.blob === original) return original;
  if (
    compressed.blob instanceof File &&
    compressed.blob.name === compressed.name &&
    compressed.blob.type === compressed.mime
  ) {
    return compressed.blob;
  }
  return new File([compressed.blob], compressed.name, { type: compressed.mime });
}

function previewUrlForBlob(blob: Blob, fallback?: string): string | undefined {
  if (typeof URL?.createObjectURL !== "function") return fallback;
  return URL.createObjectURL(blob);
}

async function queueCompressedDraftImage(
  draftId: string,
  file: File,
  optimistic: ImageAttachment,
  precompressed?: CompressedOutboxImage,
  signal?: AbortSignal,
): Promise<null> {
  if (signal?.aborted) {
    releaseAttachmentImagePreview(optimistic);
    return null;
  }
  const compressed = precompressed ?? (await compressImageForOutbox(file));
  if (signal?.aborted || !hasPendingDraftAttachment(draftId, optimistic.id)) {
    releaseAttachmentImagePreview(optimistic);
    return null;
  }
  const previewUrl =
    precompressed && compressed.blob !== file && optimistic.previewUrl
      ? optimistic.previewUrl
      : compressed.blob === file && optimistic.previewUrl
        ? optimistic.previewUrl
        : previewUrlForBlob(compressed.blob, optimistic.previewUrl);
  if (previewUrl && optimistic.previewUrl && previewUrl !== optimistic.previewUrl) {
    releaseAttachmentImagePreview(optimistic);
  }
  const queued: ImageAttachment = {
    kind: "image",
    id: optimistic.id,
    path: "",
    name: compressed.name,
    size: compressed.size,
    mime: compressed.mime,
    uploadId: randomUuid(),
    compressedBlob: compressed.blob,
    ...(previewUrl ? { previewUrl } : {}),
  };
  if (!replaceDraftAttachment(draftId, optimistic.id, queued)) {
    releaseAttachmentImagePreview(queued);
  }
  return null;
}

export async function uploadDraftImage(
  draftId: string,
  file: File,
  options?: { offline?: boolean },
): Promise<Attachment | null> {
  const remotePwa = isRemotePwaMode();
  const optimistic = optimisticImageAttachment(file, { allowOversize: remotePwa });
  if (!optimistic) return null;
  const controller = new AbortController();
  const { signal } = controller;
  activeImageUploads.set(optimistic.id, controller);
  appendDraftAttachments(draftId, [optimistic]);
  const offline =
    remotePwa &&
    (Boolean(options?.offline) || isMacOffline() || (typeof navigator !== "undefined" && navigator.onLine === false));
  let activeOptimistic = optimistic;
  let compressed: CompressedOutboxImage | undefined;
  try {
    await yieldToPaintFrame(signal);
    if (signal.aborted || !hasPendingDraftAttachment(draftId, activeOptimistic.id)) {
      releaseAttachmentImagePreview(activeOptimistic);
      return null;
    }
    if (offline) {
      return await queueCompressedDraftImage(draftId, file, activeOptimistic, undefined, signal);
    }
    const needsCompress =
      isHeicImageFile(file) ||
      (remotePwa && (file.size > IMAGE_MAX_BYTES || file.size > PWA_ONLINE_COMPRESS_THRESHOLD_BYTES));
    let uploadFile = file;
    if (needsCompress) {
      compressed = await compressImageForOutbox(file);
      if (signal.aborted) {
        releaseAttachmentImagePreview(activeOptimistic);
        return null;
      }
      uploadFile = toUploadFile(file, compressed);
      if (compressed.blob !== file) {
        const nextPreview = previewUrlForBlob(compressed.blob, activeOptimistic.previewUrl);
        if (nextPreview && activeOptimistic.previewUrl && nextPreview !== activeOptimistic.previewUrl) {
          releaseAttachmentImagePreview(activeOptimistic);
        }
        const updatedOptimistic: ImageAttachment = {
          ...activeOptimistic,
          name: compressed.name,
          size: compressed.size,
          mime: compressed.mime,
          ...(nextPreview ? { previewUrl: nextPreview } : {}),
        };
        if (replaceDraftAttachment(draftId, activeOptimistic.id, updatedOptimistic)) {
          activeOptimistic = updatedOptimistic;
        } else {
          if (nextPreview && nextPreview !== activeOptimistic.previewUrl) {
            releaseAttachmentImagePreview(updatedOptimistic);
          }
          return null;
        }
      } else if (!hasPendingDraftAttachment(draftId, activeOptimistic.id)) {
        releaseAttachmentImagePreview(activeOptimistic);
        return null;
      }
    }
    try {
      const completed = await imageAttachmentFromFile(uploadFile, activeOptimistic, { signal });
      if (!completed) {
        cancelDraftSendRequest(draftId);
        replaceDraftAttachment(draftId, activeOptimistic.id, null);
        releaseAttachmentImagePreview(activeOptimistic);
        return null;
      }
      if (signal.aborted) {
        replaceDraftAttachment(draftId, activeOptimistic.id, null);
        releaseAttachmentImagePreview(completed);
        discardUnsentUpload(completed);
        return null;
      }
      handoffAttachmentImagePreview(completed.path, completed.previewUrl);
      if (!replaceDraftAttachment(draftId, activeOptimistic.id, completed)) {
        releaseAttachmentImagePreview(completed);
        discardUnsentUpload(completed);
      }
      return null;
    } catch (error) {
      if (isUploadAbortError(error, signal)) {
        replaceDraftAttachment(draftId, activeOptimistic.id, null);
        releaseAttachmentImagePreview(activeOptimistic);
        return null;
      }
      if (remotePwa && shouldFallbackToOfflineQueue(error)) {
        return await queueCompressedDraftImage(draftId, file, activeOptimistic, compressed, signal);
      }
      throw error;
    }
  } catch (error) {
    if (isUploadAbortError(error, signal)) {
      replaceDraftAttachment(draftId, activeOptimistic.id, null);
      releaseAttachmentImagePreview(activeOptimistic);
      return null;
    }
    cancelDraftSendRequest(draftId);
    replaceDraftAttachment(draftId, activeOptimistic.id, null);
    releaseAttachmentImagePreview(activeOptimistic);
    throw error;
  } finally {
    if (activeImageUploads.get(optimistic.id) === controller) {
      activeImageUploads.delete(optimistic.id);
    }
  }
}
