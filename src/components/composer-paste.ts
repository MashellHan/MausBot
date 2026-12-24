import type { ClipboardEvent as ReactClipboardEvent, RefObject, SetStateAction } from "react";

import {
  clipboardFilesToAttach,
  clipboardHasImages,
  clipboardImageFiles,
  imageBytesLeft,
  imageSlotsLeft,
  imagesThatFit,
  isLongPaste,
  pasteAttachment,
  type Attachment,
} from "@/lib/composer-attachments";
import { changeDraftAttachmentPending } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { pasteLinkOverSelection } from "@/lib/paste-link";
import { threadTokenFromPaste, threadTokenSpacing, type ThreadRefCandidate } from "@/lib/thread-refs";
import type { Action } from "@/state/store";

export function handleComposerPaste(
  e: ReactClipboardEvent<HTMLTextAreaElement>,
  {
    draftId,
    text,
    attachments,
    engineSupportsImages,
    threads,
    currentBotId,
    inputRef,
    pickFiles,
    uploadImage,
    editText,
    editAttachments,
    setCaret,
    setAttachmentNotice,
    dispatch,
  }: {
    draftId: string;
    text: string;
    attachments: readonly Attachment[];
    engineSupportsImages: boolean;
    threads: ThreadRefCandidate[];
    currentBotId: string | undefined;
    inputRef: RefObject<HTMLTextAreaElement | null>;
    pickFiles: (picked: FileList | readonly File[] | null) => Promise<void | Attachment[]>;
    uploadImage: (file: File) => Promise<unknown>;
    editText: (next: string) => void;
    editAttachments: (next: SetStateAction<Attachment[]>) => void;
    setCaret: (at: number) => void;
    setAttachmentNotice: (notice: string | null) => void;
    dispatch: (action: Action) => void;
  },
) {
  const pastedFiles = clipboardFilesToAttach(e.clipboardData);
  if (pastedFiles.length > 0) {
    e.preventDefault();
    void pickFiles(pastedFiles);
    return;
  }
  const imageFiles = clipboardImageFiles(e.clipboardData);
  if (imageFiles.length > 0 || clipboardHasImages(e.clipboardData)) {
    e.preventDefault();
    if (!engineSupportsImages) {
      dispatch({
        type: "error",
        message: t("composer.error.noImages"),
      });
      return;
    }
    if (!imageFiles.length) {
      dispatch({ type: "error", message: t("composer.error.clipboardImage") });
      return;
    }
    const kept = imagesThatFit(
      imageFiles,
      imageSlotsLeft(attachments),
      setAttachmentNotice,
      isRemotePwaMode() ? Infinity : imageBytesLeft(attachments),
    );
    changeDraftAttachmentPending(draftId, true);
    void (async () => {
      try {
        const results = await Promise.allSettled(kept.map(uploadImage));
        for (const result of results) {
          if (result.status === "rejected") {
            dispatch({
              type: "error",
              message: result.reason instanceof Error ? result.reason.message : "image upload failed",
            });
          }
        }
      } finally {
        changeDraftAttachmentPending(draftId, false);
      }
    })();
    return;
  }
  const pasted = e.clipboardData.getData("text/plain");
  const writeAt = (next: string, at: number) => {
    editText(next);
    setCaret(at);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(at, at);
    });
  };
  const reference = threadTokenFromPaste(pasted, threads, currentBotId);
  if (reference) {
    e.preventDefault();
    const start = e.currentTarget.selectionStart ?? text.length;
    const end = e.currentTarget.selectionEnd ?? start;
    const { lead, trail } = threadTokenSpacing(text, start, end);
    const token = lead + reference.token + trail;
    writeAt(text.slice(0, start) + token + text.slice(end), start + token.length);
    return;
  }
  if (pasteLinkOverSelection(e.currentTarget, pasted, writeAt)) {
    e.preventDefault();
    return;
  }
  if (!isLongPaste(pasted)) return;
  e.preventDefault();
  const start = e.currentTarget.selectionStart;
  const end = e.currentTarget.selectionEnd;
  if (start !== end) {
    editText(`${text.slice(0, start)}${text.slice(end)}`);
    setCaret(start);
  }
  editAttachments((prev) => [...prev, pasteAttachment(pasted)]);
}
