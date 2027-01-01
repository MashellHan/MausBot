// Security: model text never turns an arbitrary local path into a browser request; transcript paths resolve through
// attachmentImageUrl.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Check,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  ImageOff,
  LoaderCircle,
  Maximize2,
  RotateCcw,
} from "lucide-react";

import {
  attachmentBasename,
  attachmentImageUrl,
  type TranscriptFileAttachment,
  type TranscriptImageAttachment,
} from "@/lib/composer-attachments";
import { FileTypeIcon } from "./FileTypeIcon";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { downloadRemoteUrl, isRelayMediaPath, isRemotePwaMode, remoteFetch } from "@/lib/pwa-config";
import { useRemoteMediaUrl } from "@/lib/use-remote-media";
import { canRevealHostPath, normalizeHostFilePath, revealBridge, revealHostPath, revealProblemText } from "@/lib/reveal-host-path";
import { serverErrorText } from "@/lib/server-error";
import { chipNameAction, useFilePreview } from "./FilePreviewButton";
import { SaveIconButton } from "./HtmlFilePreview";
import { ImageLoading } from "./ImageLoading";
import { OutsideWorkspaceFile } from "./OutsideWorkspacePreview";
import { openLinkedFolder } from "./RevealOriginalMenu";
import { lazyScreen } from "./lazy-screens";
import { resolvePreviewQueue, useTranscriptImageQueue } from "./image-preview-queue-context";

export { OutsideWorkspaceFile };

export interface PreviewImage {
  src: string;
  name: string;
  downloadUrl?: string;
  downloadName?: string;
  openUrl?: string;
}

export interface MessageAttachmentContext { threadId: string; messageId: string }

export function previewImage(path: string, name = attachmentBasename(path)): PreviewImage | null {
  const src = attachmentImageUrl(path);
  if (!src) return null;
  return {
    src,
    name,
    downloadUrl: src,
    downloadName: canonicalDownloadFilename({ fallback: name, source: path }),
  };
}

export function wrappedImageIndex(index: number, step: -1 | 1, count: number): number {
  if (count <= 0) return 0;
  return (index + step + count) % count;
}

export type PreviewKeyAction = "close" | "previous" | "next" | "zoom-in" | "zoom-out" | "zoom-reset" | null;

export function previewKeyAction(key: string, count: number): PreviewKeyAction {
  if (key === "Escape") return "close";
  if (key === "+" || key === "=") return "zoom-in";
  if (key === "-") return "zoom-out";
  if (key === "0") return "zoom-reset";
  if (count > 1 && key === "ArrowLeft") return "previous";
  if (count > 1 && key === "ArrowRight") return "next";
  return null;
}

export function imageGalleryLayout(count: number): string {
  if (count <= 1) return "w-[min(32rem,70vw)] max-md:w-full max-md:max-w-[22rem] grid-cols-1";
  if (count === 2) return "w-[min(36rem,70vw)] max-md:w-full max-md:max-w-[22rem] grid-cols-2";
  return "w-[min(38rem,70vw)] max-md:w-full max-md:max-w-[22rem] grid-cols-2 sm:grid-cols-3";
}

import { canonicalDownloadFilename, contentDispositionFilename, safeDownloadFilename } from "@/lib/attachment-filename";
export { canonicalDownloadFilename, contentDispositionFilename, safeDownloadFilename };

export function isExternalImageSource(src: string): boolean {
  const value = src.trim();
  // The URL parser drops embedded ASCII tab/LF/CR and treats backslashes as slashes for special schemes.
  const networkSpelling = value.replace(/[\t\n\r]/g, "").replace(/\\/g, "/");
  // Chromium canonicalizes special-scheme variants (`https:host/x`, `https:/host/x`, backslashes) into network
  // requests.
  return networkSpelling.startsWith("//") || /^https?:/i.test(networkSpelling);
}

/** The host a blocked image would come from, with no path or query: those can carry a token, and the host is what the
 * person needs to decide whether to load it. */
export function externalImageHost(src: string): string | null {
  if (!isExternalImageSource(src)) return null;
  try {
    // A network-path reference inherits the scheme, and only its host is wanted here; giving it one keeps this working
    // where there is no document to resolve against.
    const value = src.trim();
    return new URL(value.startsWith("//") ? `http:${value}` : value).host || null;
  } catch {
    return null;
  }
}

/**
 * Security: the host path never enters the browser URL; the server proves this message rendered an image at this source
 * offset.
 */
export function messageImagePreviewUrl(
  message: MessageAttachmentContext,
  sourceOffset: number,
): string {
  return `/api/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.messageId)}/file?preview=1&ref=${sourceOffset}`;
}

export async function messageImageOutsideWorkspace(src: string): Promise<boolean> {
  try {
    const response = await remoteFetch(src, { cache: "no-store" });
    if (response.ok) {
      await response.body?.cancel();
      return false;
    }
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    return body?.code === "outside_workspace";
  } catch {
    return false;
  }
}

function revokeObjectUrlLater(url: string): void {
  // iOS Safari shows an async download confirmation sheet before reading a blob: link.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Security: never request a transcript path directly, even when it looks like a URL. */
export async function requestMessageFile(
  filePath: string,
  message: MessageAttachmentContext,
  signal: AbortSignal,
  options?: { entry?: string; list?: boolean; mediaLink?: boolean; allowOutsideWorkspace?: boolean },
): Promise<Response> {
  const response = await remoteFetch(`/api/threads/${encodeURIComponent(message.threadId)}/messages/${encodeURIComponent(message.messageId)}/file`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      path: filePath,
      ...(options?.allowOutsideWorkspace ? { allowOutsideWorkspace: true } : {}),
      ...(options?.entry !== undefined ? { entry: options.entry } : options?.allowOutsideWorkspace ? {} : options?.list ? { listFolder: true } : options?.mediaLink ? { media: true } : {}),
    }),
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string; code?: string; canOpenOutside?: unknown } | null;
    throw Object.assign(new Error(serverErrorText(body, body?.error ?? t("attach.downloadFailed"))), {
      code: body?.code,
      status: response.status,
      ...(body?.canOpenOutside === true ? { canOpenOutside: true } : {}),
    });
  }
  return response;
}

export interface MessageFolderListing {
  name: string;
  entries: { name: string; bytes: number; mime: string }[];
  truncated: boolean;
}

export function useLocalFileSave(filePath: string, name?: string, message?: MessageAttachmentContext, entry?: string) {
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [folder, setFolder] = useState<MessageFolderListing | null>(null);
  const [reason, setReason] = useState("");
  const [savedTo, setSavedTo] = useState("");
  const [failureCode, setFailureCode] = useState<unknown>(undefined);
  const [canOpenOutside, setCanOpenOutside] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const request = useRef<AbortController | null>(null);
  const saving = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current?.abort();
      if (resetTimer.current) clearTimeout(resetTimer.current);
    };
  }, []);

  useEffect(() => {
    request.current?.abort();
    request.current = null;
    saving.current = false;
    setReason("");
    setSavedTo("");
    setFailureCode(undefined);
    setCanOpenOutside(false);
    setFolder(null);
    setState("idle");
  }, [filePath, entry, message?.messageId, message?.threadId]);

  const save = useCallback(async (options?: { allowOutsideWorkspace?: boolean }) => {
    if (saving.current) return;
    if (!message) {
      setReason(t("attach.unavailableOld"));
      setState("failed");
      return;
    }
    saving.current = true;
    if (resetTimer.current) {
      clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    setReason("");
    setFailureCode(undefined);
    setCanOpenOutside(false);
    setState("saving");
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const requestOptions = entry !== undefined
        ? { entry }
        : options?.allowOutsideWorkspace
          ? { allowOutsideWorkspace: true }
          : { list: true };
      const response = await requestMessageFile(filePath, message, controller.signal, requestOptions);
      if (response.headers.get("x-openmausbot-folder") === "1") {
        const listing = await response.json() as MessageFolderListing;
        if (!mounted.current || controller.signal.aborted) return;
        setState("idle");
        if (!(await openLinkedFolder(filePath)) && !controller.signal.aborted) setFolder(listing); // Security: only a path this message's route just authorized reaches the desktop bridge.
        return;
      }
      const blob = await response.blob();
      if (!mounted.current || controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const saved = canonicalDownloadFilename({
        contentDisposition: response.headers.get("content-disposition"),
        fallback: name || entry || attachmentBasename(filePath),
        source: filePath,
        mime: blob.type || response.headers.get("content-type"),
      });
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = saved;
        link.style.display = "none";
        document.body.append(link);
        try {
          link.click();
        } finally {
          link.remove();
        }
      } finally {
        // Chromium may not consume a blob URL until after the click task ends.
        revokeObjectUrlLater(url);
      }
      if (!mounted.current || controller.signal.aborted) return;
      setSavedTo(saved);
      setState("saved");
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => {
        if (mounted.current) setState("idle");
      }, 4000);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setReason(error instanceof Error ? error.message : t("attach.saveFailed"));
      setFailureCode((error as { code?: unknown } | null)?.code);
      setCanOpenOutside((error as { canOpenOutside?: unknown } | null)?.canOpenOutside === true);
      setState("failed");
    } finally {
      if (request.current === controller) {
        request.current = null;
        saving.current = false;
      }
    }
  }, [filePath, entry, message?.messageId, message?.threadId, name]);

  const outsideWorkspace = failureCode === "outside_workspace"; // Retrying can't move a file into the folder or make it smaller.
  return { state, reason, savedTo, outsideWorkspace, canOpenOutside, retryable: state === "failed" && !outsideWorkspace && failureCode !== "file_too_large", folder, save };
}

export function saveFailureText(save: { reason: string; outsideWorkspace: boolean }): string {
  return save.outsideWorkspace ? t("attach.outsideWorkspace") : save.reason;
}

function folderFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

function MessageFolderFile({ folderPath, name, bytes, message }: {
  folderPath: string;
  name: string;
  bytes: number;
  message: MessageAttachmentContext;
}) {
  const save = useLocalFileSave(folderPath, name, message, name);
  return (
    <li className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5">
      <button
        type="button"
        onClick={() => void save.save()}
        disabled={save.state === "saving"}
        aria-label={t("attach.saveAria", { name })}
        className="inline-flex min-h-8 min-w-0 max-w-full items-center gap-1 break-all text-start text-accent underline decoration-accent/40 hover:decoration-accent disabled:cursor-wait"
      >
        {save.state === "saving" ? (
          <LoaderCircle size={12} className="shrink-0 animate-spin" aria-hidden="true" />
        ) : save.state === "saved" ? (
          <Check size={12} className="shrink-0 text-success" aria-hidden="true" />
        ) : (
          <FileTypeIcon name={name} size={12} />
        )}
        {name}
      </button>
      <span className="shrink-0 text-ink-secondary">{folderFileSize(bytes)}</span>
      {save.state === "failed" && <span role="alert" className="text-danger">{save.reason}</span>}
    </li>
  );
}

export function MessageFolderFiles({ folderPath, listing, message }: {
  folderPath: string;
  listing: MessageFolderListing;
  message: MessageAttachmentContext;
}) {
  return (
    <span dir="ltr" className="block w-full text-[12px] [unicode-bidi:isolate]">
      {listing.entries.length === 0 ? (
        <span className="text-ink-secondary">{t("attach.folderEmpty")}</span>
      ) : (
        <ul aria-label={t("attach.folderFilesAria", { name: listing.name })} className="flex flex-col gap-0.5 ps-1">
          {listing.entries.map((entry) => (
            <MessageFolderFile key={entry.name} folderPath={folderPath} name={entry.name} bytes={entry.bytes} message={message} />
          ))}
        </ul>
      )}
      {listing.truncated && <span className="text-ink-secondary">{t("attach.folderTruncated")}</span>}
    </span>
  );
}

export { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";

export const LazyAttachmentPreviewDialog = lazyScreen(
  "AttachmentPreviewDialog",
  async () => (await import("./AttachmentPreviewDialog")).AttachmentPreviewDialog,
);

export function AttachmentThumbnail({
  image,
  onPreview,
  className,
  eager = false,
  explainRefusal = false,
  whole = false,
  shrinkWrap = false,
}: {
  image: PreviewImage;
  onPreview: () => void;
  className?: string;
  eager?: boolean;
  explainRefusal?: boolean;
  /** The box takes the picture's own shape, so none of it is cropped. */
  whole?: boolean;
  /** Size the frame to the image's rendered width (with a non-zero loading placeholder) instead of stretching to its parent. */
  shrinkWrap?: boolean;
}) {
  // Callers key this by src: resetting in an effect races a cached image's onLoad, which can fire before the effect
  // runs.
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [outsideWorkspace, setOutsideWorkspace] = useState(false);
  const [ratio, setRatio] = useState<number | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const containerRef = useRef<HTMLSpanElement>(null);
  const [inViewport, setInViewport] = useState(
    () => eager || typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (eager || inViewport) return;
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setInViewport(true);
      observer.disconnect();
    }, { rootMargin: "300px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [eager, inViewport]);

  const remoteImage = useRemoteMediaUrl(image.src, attempt, {
    enabled: eager || inViewport,
    kind: "image",
    priority: eager ? "high" : "normal",
    autoRecover: !outsideWorkspace,
  });
  const shrinkWrapRem = ratio ? Number(Math.min(18 * ratio, 34).toFixed(4)) : null;
  const sized: CSSProperties | undefined = ratio
    ? {
        aspectRatio: String(ratio),
        ...(shrinkWrap && shrinkWrapRem !== null ? { "--thumb-w": `${shrinkWrapRem}rem` } : {}),
        ...(size ? { "--image-w": `${size.width}px`, "--image-h": `${size.height}px` } : {}),
      }
    : undefined;

  useEffect(() => {
    if (remoteImage.failed) {
      setState("failed");
      if (explainRefusal) void messageImageOutsideWorkspace(image.src).then(setOutsideWorkspace);
    } else if (remoteImage.loading) {
      setState((prev) => (prev === "failed" ? "loading" : prev));
    }
  }, [remoteImage.failed, remoteImage.loading, explainRefusal, image.src]);

  return (
    <span
      ref={containerRef}
      style={sized}
      className={cn(
        "group/image relative block aspect-[4/3] min-w-0 overflow-hidden rounded-xl border border-hairline/40 bg-inset",
        shrinkWrap && !ratio && "w-[min(14rem,56vw)] max-w-full",
        shrinkWrap && ratio && (whole ? "w-[min(var(--image-w,34rem),var(--thumb-w),70vw)] max-w-full" : "w-[min(var(--thumb-w),70vw)] max-w-full"),
        className,
      )}
    >
      {state === "loading" && <ImageLoading name={image.name} className="absolute inset-0 bg-raised/65" />}
      {state === "failed" ? (
        <span className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-3 text-center text-ink-secondary" role="alert">
          <ImageOff size={22} />
          {outsideWorkspace ? (
            <span className="max-w-full text-[12px]">{t("attach.imageOutsideWorkspace")}</span>
          ) : (
            <span className="max-w-full truncate text-[12px]">{t("attach.imageUnavailable")}</span>
          )}
          {!outsideWorkspace && <span
            role="button"
            tabIndex={0}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setState("loading");
              setAttempt((value) => value + 1);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              setState("loading");
              setAttempt((value) => value + 1);
            }}
            className="flex items-center gap-1 rounded-md border border-hairline/50 bg-panel px-2 py-1 text-[11px] text-ink hover:bg-raised"
            aria-label={t("attach.retryAria", { name: image.name })}
          >
            <RotateCcw size={11} /> {t("chat.retry")}
          </span>}
        </span>
      ) : (
        <span
          role="button"
          tabIndex={state === "ready" ? 0 : -1}
          aria-disabled={state !== "ready"}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (state === "ready") onPreview();
          }}
          onKeyDown={(event) => {
            if (state === "ready" && (event.key === "Enter" || event.key === " ")) {
              event.preventDefault();
              onPreview();
            }
          }}
          className="absolute inset-0 block size-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60 aria-disabled:cursor-default"
          aria-label={t("attach.previewImageAria", { name: image.name })}
          title={t("attach.previewAria", { name: image.name })}
        >
          {remoteImage.url && <img
            key={`${remoteImage.url}:${attempt}`}
            src={remoteImage.url}
            alt={image.name}
            decoding="async"
            loading={eager ? "eager" : "lazy"}
            fetchPriority={eager ? "high" : undefined}
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) {
                setRatio(whole ? naturalWidth / naturalHeight : Math.min(Math.max(naturalWidth / naturalHeight, 0.6), 2.4));
                setSize({ width: naturalWidth, height: naturalHeight });
              }
              setState("ready");
            }}
            onError={() => {
              if (remoteImage.url?.startsWith("blob:") && remoteImage.recoverBrokenBlob()) {
                setState("loading");
                return;
              }
              setState("failed");
              if (explainRefusal) void messageImageOutsideWorkspace(image.src).then(setOutsideWorkspace);
            }}
            className={cn(
              "block size-full object-cover transition duration-200 group-hover/image:scale-[1.015]",
              state === "ready" ? "opacity-100" : "opacity-0",
            )}
          />}
          <span className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/55 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-within/image:opacity-100">
            <Maximize2 size={13} />
          </span>
        </span>
      )}
    </span>
  );
}

export function AttachedImageGallery({
  paths,
  className,
  eager = false,
}: {
  paths: Array<string | TranscriptImageAttachment>;
  className?: string;
  eager?: boolean;
}) {
  const images = useMemo(() => paths.flatMap((reference) => {
    if (typeof reference !== "string" && !reference.private) return [];
    const path = typeof reference === "string" ? reference : reference.path;
    const name = typeof reference === "string" ? undefined : reference.name;
    const image = previewImage(path, name);
    return image ? [image] : [];
  }), [paths]);
  const [dialogQueue, setDialogQueue] = useState<{ images: PreviewImage[]; initialIndex: number } | null>(null);
  const transcriptQueue = useTranscriptImageQueue();
  if (images.length === 0) return null;
  const queueFor = (index: number) => {
    const target = images[index]!;
    return resolvePreviewQueue(transcriptQueue, {
      kind: "attach",
      matchKey: target.src,
      image: target,
      fallbackImages: images,
    });
  };
  return (
    <>
      <div className={cn("mb-2 grid max-w-full gap-2", imageGalleryLayout(images.length), className)}>
        {images.map((image, index) => (
          <AttachmentThumbnail key={`${image.src}:${index}`} image={image} onPreview={() => setDialogQueue(queueFor(index))} eager={eager} />
        ))}
      </div>
      {dialogQueue && dialogQueue.images.length > 0 && (
        <LazyAttachmentPreviewDialog
          image={dialogQueue.images[dialogQueue.initialIndex] ?? dialogQueue.images[0]!}
          images={dialogQueue.images}
          initialIndex={dialogQueue.initialIndex}
          onClose={() => setDialogQueue(null)}
        />
      )}
    </>
  );
}

export function MarkdownImagePreview({
  src,
  name,
  openUrl,
  message,
  queueMessageId,
  filePath,
  sourceOffset,
}: {
  src: string;
  name: string;
  openUrl?: string;
  message?: MessageAttachmentContext;
  queueMessageId?: string;
  filePath?: string;
  sourceOffset?: number;
}) {
  const [dialogQueue, setDialogQueue] = useState<{ images: PreviewImage[]; initialIndex: number } | null>(null);
  const transcriptQueue = useTranscriptImageQueue();
  const containerRef = useRef<HTMLSpanElement>(null);
  const threadId = message?.threadId;
  const messageId = message?.messageId;
  const effectiveMessageId = messageId ?? queueMessageId;
  const localSourceOffset = typeof sourceOffset === "number" && Number.isSafeInteger(sourceOffset) && sourceOffset >= 0
    ? sourceOffset
    : null;
  const localMessageImage = Boolean(
    filePath && threadId && messageId && localSourceOffset !== null,
  );
  const localImageKey = localMessageImage ? `${threadId}\u0000${messageId}\u0000${localSourceOffset}` : null;
  const [visibleLocalImageKey, setVisibleLocalImageKey] = useState<string | null>(null);
  const external = !filePath && isExternalImageSource(src);
  const [prevThreadId, setPrevThreadId] = useState(threadId);
  const [approvedExternalSource, setApprovedExternalSource] = useState<string | null>(null);
  if (prevThreadId !== threadId) {
    setPrevThreadId(threadId);
    if (approvedExternalSource !== null) setApprovedExternalSource(null);
  }

  useEffect(() => {
    if (!localImageKey) return;
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setVisibleLocalImageKey(localImageKey);
      return;
    }
    setVisibleLocalImageKey(null);
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setVisibleLocalImageKey(localImageKey);
      observer.disconnect();
    }, { rootMargin: "320px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [localImageKey]);

  const shouldLoadLocalImage = localMessageImage && (visibleLocalImageKey === localImageKey || Boolean(dialogQueue));
  const externalAllowed = !external || approvedExternalSource === src || Boolean(transcriptQueue?.isExternalApproved(src, effectiveMessageId));
  const externalHost = external && !externalAllowed ? externalImageHost(src) : null;
  const visibleSource = externalAllowed
    ? localMessageImage
      ? shouldLoadLocalImage && filePath && threadId && messageId && localSourceOffset !== null
        ? messageImagePreviewUrl({ threadId, messageId }, localSourceOffset)
        : null
      : src
    : null;
  const image: PreviewImage = {
    src: visibleSource ?? "",
    name,
    openUrl,
    downloadUrl: localMessageImage ? visibleSource ?? undefined : undefined,
    downloadName: localMessageImage
      ? canonicalDownloadFilename({ fallback: name, source: filePath })
      : undefined,
  };
  const queue = () =>
    resolvePreviewQueue(transcriptQueue, {
      messageId: effectiveMessageId,
      kind: "md",
      matchKey: localSourceOffset !== null ? String(localSourceOffset) : "",
      sourceUrl: src,
      image,
    });
  return (
    <>
      <span ref={containerRef} className="my-2 block w-[min(36rem,70vw)] max-w-full">
        {external && !externalAllowed ? (
          <span className="flex aspect-[4/3] max-h-96 flex-col items-center justify-center gap-2 rounded-xl border border-hairline/40 bg-inset px-4 text-center text-[12px] text-ink-secondary">
            <ImageOff size={20} />
            <span>{t("attach.externalHidden")}</span>
            {externalHost && <span className="max-w-full break-all text-ink-tertiary">{externalHost}</span>}
            <button type="button" className="rounded-md border border-hairline/50 bg-panel px-2.5 py-1 text-ink hover:bg-raised" onClick={(event) => { event.preventDefault(); event.stopPropagation(); setApprovedExternalSource(src); transcriptQueue?.approveExternal(src, effectiveMessageId); }}>{t("attach.loadImage")}</button>
          </span>
        ) : filePath && (!threadId || !messageId || localSourceOffset === null) ? (
          <span className="flex aspect-[4/3] max-h-96 items-center justify-center gap-2 rounded-xl border border-hairline/40 bg-inset text-[12px] text-ink-secondary" role="alert">
            <ImageOff size={17} /> {t("attach.oldImage")}
          </span>
        ) : visibleSource ? (
          <AttachmentThumbnail key={image.src} image={image} onPreview={() => setDialogQueue(queue())} className="max-h-96" eager explainRefusal={localMessageImage} />
        ) : (
          <ImageLoading name={name} className="aspect-[4/3] max-h-96 rounded-xl border border-hairline/40 bg-inset" />
        )}
        {openUrl && (
          <a
            href={openUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              if (isRemotePwaMode() && isRelayMediaPath(openUrl)) {
                event.preventDefault();
                const openName = canonicalDownloadFilename({ fallback: name, source: openUrl });
                void downloadRemoteUrl(openUrl, openName).catch(() => undefined);
              }
            }}
            className="mt-1 inline-flex text-[11px] text-accent hover:underline"
          >
            {t("attach.openOriginal")}
          </a>
        )}
      </span>
      {dialogQueue && visibleSource && (
        <LazyAttachmentPreviewDialog
          image={dialogQueue.images[dialogQueue.initialIndex] ?? image}
          images={dialogQueue.images}
          initialIndex={dialogQueue.initialIndex}
          onClose={() => setDialogQueue(null)}
        />
      )}
    </>
  );
}

function useLocalHostReveal(filePath: string) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    setBusy(false);
    setProblem("");
  }, [filePath]);
  const reveal = async () => {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await revealHostPath(filePath);
      const text = revealProblemText(result);
      if (text) setProblem(text);
    } finally {
      setBusy(false);
    }
  };
  return { busy, problem, reveal };
}

export function AttachedFileChip({ file, message, linked = false, compact = false, className, note, icon }: {
  file: TranscriptFileAttachment;
  message?: MessageAttachmentContext;
  linked?: boolean;
  compact?: boolean;
  className?: string; note?: string; // note: a quiet word after the name, such as the conversation it came from
  icon?: ReactNode; // in place of the file-type icon, such as a picture's thumbnail
}) {
  // Linked markdown hrefs may be percent-encoded or file:// URLs; in-place <attached-file> tags store raw host paths.
  const hostPath = linked && !file.private ? normalizeHostFilePath(file.path) : file.path;
  const localRevealable = Boolean(message && !file.private && !linked && revealBridge() && canRevealHostPath(hostPath));
  const localReveal = useLocalHostReveal(hostPath);
  const save = useLocalFileSave(file.path, file.name, message);
  const preview = useFilePreview(file.path, file.name, message, hostPath);
  const failed = save.state === "failed";
  if (compact) return <CompactFileChip file={file} hostPath={hostPath} message={message} linked={linked} localRevealable={localRevealable} localReveal={localReveal} save={save} preview={preview} className={className} />;
  if (localRevealable) {
    const label = `${t("attach.showInFolder")}: ${file.name}`;
    return (
      <div
        title={hostPath}
        className={cn("max-w-full sm:max-w-[280px] overflow-hidden rounded-lg border border-hairline/40 bg-inset/70 text-[12px] text-ink-secondary", className)}
      >
        <div className="flex items-center">
          <button
            type="button"
            disabled={localReveal.busy}
            aria-label={label}
            title={hostPath}
            onClick={() => void localReveal.reveal()}
            className="flex min-h-10 min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-raised/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60 disabled:cursor-wait disabled:hover:bg-transparent"
          >
            {icon ?? <FileTypeIcon name={file.name} size={14} />}
            <span className="min-w-0 flex-1 truncate text-ink">{file.name}</span>
            {note && <span className="min-w-0 max-w-[45%] shrink truncate text-[11px] text-ink-tertiary">{note}</span>}
            {localReveal.busy
              ? <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />
              : <FolderOpen size={13} className="shrink-0" aria-hidden="true" />}
          </button>
        </div>
        {localReveal.problem && (
          <div role="alert" className="border-t border-hairline/30 px-2.5 py-1.5 text-[11px] text-danger">
            {localReveal.problem}
          </div>
        )}
      </div>
    );
  }
  if (!message || (!file.private && !linked)) {
    return (
      <div title={t("attach.legacyFile", { name: file.name })} className={cn("flex max-w-[280px] items-center gap-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset/70 px-2.5 py-2 text-[12px] text-ink-secondary", className)}>
        <FileTypeIcon name={file.name} size={14} />
        <span className="min-w-0 flex-1 truncate text-ink">{file.name}</span>
        <span className="text-[11px]">{t("attach.unavailable")}</span>
      </div>
    );
  }
  return (
    <div
      title={save.state === "saved" && save.savedTo ? t("attach.savedTo", { path: save.savedTo }) : file.name}
      className={cn("max-w-full sm:max-w-[280px] overflow-hidden rounded-lg border border-hairline/40 bg-inset/70 text-[12px] text-ink-secondary", className)}
    >
      <div className="flex items-center pe-1">
        <button
          type="button"
          {...chipNameAction(preview, save, file.name, save.retryable)}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-raised/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60 disabled:cursor-wait disabled:hover:bg-transparent"
        >
          {icon ?? <FileTypeIcon name={file.name} size={14} />}
          <span className="min-w-0 flex-1 truncate text-ink">{file.name}</span>{note && <span className="min-w-0 max-w-[45%] shrink truncate text-[11px] text-ink-tertiary">{note}</span>}
          {preview.available ? (preview.busy ? <LoaderCircle size={13} className="shrink-0 animate-spin" /> : preview.external ? <ExternalLink size={13} className="shrink-0" /> : <Eye size={13} className="shrink-0" />) : save.state === "saving" ? (
            <LoaderCircle size={13} className="shrink-0 animate-spin" />
          ) : save.state === "saved" ? (
            <Check size={13} className="shrink-0 text-success" />
          ) : failed ? (
            save.retryable && <RotateCcw size={13} className="shrink-0 text-danger" />
          ) : (
            <Download size={13} className="shrink-0" />
          )}
        </button>
        {preview.available && <SaveIconButton name={file.name} save={save} retryable={save.retryable} />}
        {preview.dialog}
      </div>
      {save.state !== "idle" && (
        <div
          role={failed ? "alert" : "status"}
          className={cn(
            "border-t border-hairline/30 px-2.5 py-1.5 text-[11px]",
            failed ? "text-danger" : save.state === "saved" ? "text-success" : "text-ink-secondary",
          )}
        >
          {save.state === "saving"
            ? t("attach.downloading")
            : save.state === "saved"
              ? t("attach.downloaded")
              : saveFailureText(save)}
          {failed && save.outsideWorkspace && (
            <div className="mt-1 flex flex-wrap items-center gap-x-1.5">
              <OutsideWorkspaceFile
                filePath={hostPath}
                onOpenOutside={save.canOpenOutside ? () => void save.save({ allowOutsideWorkspace: true }) : undefined}
                openOutsideLabel={t("attach.saveOutsideFile")}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const FILE_CHIP = "inline-flex h-7 max-w-full sm:max-w-[16rem] items-center rounded-full bg-ink/[0.06] text-[13px] leading-none text-ink-secondary";

function CompactFileChip({ file, hostPath, message, linked, localRevealable, localReveal, save, preview, className }: {
  file: TranscriptFileAttachment;
  hostPath: string;
  message?: MessageAttachmentContext;
  linked: boolean;
  localRevealable: boolean;
  localReveal: ReturnType<typeof useLocalHostReveal>;
  save: ReturnType<typeof useLocalFileSave>;
  preview: ReturnType<typeof useFilePreview>;
  className?: string;
}) {
  const failed = save.state === "failed";
  const name = <span dir="auto" className="min-w-0 truncate text-ink [unicode-bidi:isolate]">{file.name}</span>;
  if (localRevealable) {
    const label = `${t("attach.showInFolder")}: ${file.name}`;
    return (
      <span className="inline-flex max-w-full flex-col items-start gap-1">
        <span title={hostPath} className={cn(FILE_CHIP, "file-chip", className)}>
          <button
            type="button"
            disabled={localReveal.busy}
            aria-label={label}
            title={hostPath}
            onClick={() => void localReveal.reveal()}
            className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-2.5 pe-2 transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-wait"
          >
            <FileTypeIcon name={file.name} size={14} />
            {name}
            {localReveal.busy
              ? <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />
              : <FolderOpen size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />}
          </button>
        </span>
        {localReveal.problem && (
          <span role="alert" className="px-2.5 text-[12px] text-danger">{localReveal.problem}</span>
        )}
      </span>
    );
  }
  if (!message || (!file.private && !linked)) {
    return (
      <span title={t("attach.legacyFile", { name: file.name })} className={cn(FILE_CHIP, "gap-1.5 px-2.5", className)}>
        <FileTypeIcon name={file.name} size={14} />
        {name}
        <span className="shrink-0 text-[12px]">{t("attach.unavailable")}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex max-w-full flex-col items-start gap-1">
      <span
        title={save.state === "saved" && save.savedTo ? t("attach.savedTo", { path: save.savedTo }) : file.name}
        className={cn(FILE_CHIP, "file-chip pe-0.5", className)}
      >
        <button
          type="button"
          {...chipNameAction(preview, save, file.name, save.retryable)}
          className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full ps-2.5 pe-2 transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-wait"
        >
          <FileTypeIcon name={file.name} size={14} />
          {name}
          {preview.available ? (preview.busy ? <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" /> : preview.external ? <ExternalLink size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" /> : <Eye size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />) : save.state === "saving" ? (
            <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />
          ) : save.state === "saved" ? (
            <Check size={13} className="shrink-0 text-success" aria-hidden="true" />
          ) : failed ? (
            save.retryable && <RotateCcw size={13} className="shrink-0 text-danger" aria-hidden="true" />
          ) : (
            <Download size={13} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
          )}
        </button>
        {preview.available && <SaveIconButton name={file.name} save={save} retryable={save.retryable} />}
        {preview.dialog}
      </span>
      {save.state !== "idle" && save.state !== "saved" && (
        <span role={failed ? "alert" : "status"} className={cn("px-2.5 text-[12px]", failed ? "text-danger" : "text-ink-secondary")}>
          {save.state === "saving" ? t("attach.downloading") : saveFailureText(save)}
          {failed && save.outsideWorkspace && (
            <span className="ms-1.5 inline-flex flex-wrap items-center gap-x-1.5">
              <OutsideWorkspaceFile
                filePath={hostPath}
                onOpenOutside={save.canOpenOutside ? () => void save.save({ allowOutsideWorkspace: true }) : undefined}
                openOutsideLabel={t("attach.saveOutsideFile")}
              />
            </span>
          )}
        </span>
      )}
      {save.state === "saved" && <span role="status" className="sr-only">{t("attach.downloaded")}</span>}
    </span>
  );
}

/** Security: transcript paths stay inert until the person asks the desktop shell to validate and save a copy. */
export function AttachedFileChips({ files, className, message }: { files: TranscriptFileAttachment[]; className?: string; message?: MessageAttachmentContext }) {
  if (files.length === 0) return null;
  return (
    <div className={cn("mb-2 flex max-w-full flex-wrap justify-end gap-1.5", className)}>
      {files.map((file, index) => (
        <AttachedFileChip key={`${file.path}:${index}`} file={file} message={message} />
      ))}
    </div>
  );
}
