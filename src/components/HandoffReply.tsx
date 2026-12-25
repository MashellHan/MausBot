import { ChevronRight, Paperclip } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import type { Bot, Message } from "@/state/store";
import { handoffResult } from "@/lib/handoff-result";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { BotAvatar } from "./Avatar";
import { MessageAttachmentGallery } from "./AttachmentGallery";

function nonAudioAttachments(message: Message) {
  return (message.attachments ?? []).filter((attachment) => attachment.kind !== "audio");
}

/** The files a hand-off passed to a teammate, or a teammate returned with its result. */
function HandoffFiles({ message, threadId, inline = false }: { message: Message; threadId?: string; inline?: boolean }) {
  if (!threadId || !nonAudioAttachments(message).length) return null;
  return (
    <div data-handoff-files className={cn("max-w-[min(38rem,100%)]", inline && "border-t border-hairline/35 px-3 py-2")}>
      <MessageAttachmentGallery text="" attachments={message.attachments} message={{ threadId, messageId: message.id }} beneath className="mt-0" />
    </div>
  );
}

/** Compact single-line request strip: keeps the hand-off pill, status, file badge and done-when on one line.
 * Expanding the badge/done-when reveals the full file chips and criteria without vertically bloating the transcript. */
function HandoffRequestRow({ message, threadId, children }: { message: Message; threadId?: string; children: ReactNode }) {
  const attached = threadId ? nonAudioAttachments(message) : [];
  const doneWhen = message.doneWhen?.trim();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  if (!attached.length && !doneWhen) return <div className="flex justify-start">{children}</div>;
  const fileLabel = attached.length === 1
    ? (attached[0]!.name || t("attach.gallerySingle"))
    : t("attach.galleryCount", { count: attached.length });
  const doneWhenText = doneWhen ? t("chat.handoffDoneWhen", { criteria: doneWhen }) : null;
  return (
    <div data-handoff-compact className="flex max-w-full flex-col items-start gap-1">
      <div className="flex min-w-0 max-w-full items-center gap-2">
        <span className="shrink-0">{children}</span>
        {attached.length > 0 && (
          <button
            type="button"
            data-handoff-files-badge
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded((open) => !open)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-tertiary transition-colors motion-reduce:transition-none hover:bg-ink/[0.04] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus"
          >
            <Paperclip size={11} aria-hidden="true" />
            <span className="max-w-[160px] truncate">{fileLabel}</span>
            <ChevronRight size={11} className={cn("shrink-0 transition-transform motion-reduce:transition-none", expanded && "rotate-90")} aria-hidden="true" />
          </button>
        )}
        {doneWhenText && (
          <button
            type="button"
            data-handoff-done-when
            title={doneWhen}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded((open) => !open)}
            className="min-w-0 max-w-[min(24rem,42vw)] truncate rounded text-left text-[12px] text-ink-tertiary hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus"
          >
            {doneWhenText}
          </button>
        )}
      </div>
      <div id={detailsId} hidden={!expanded} className="flex max-w-full flex-col items-start gap-1 pl-1">
        {attached.length > 0 && <HandoffFiles message={message} threadId={threadId} />}
        {doneWhenText && expanded && (
          <p className="max-w-[min(38rem,100%)] text-[12px] leading-5 text-ink-secondary break-words">
            {doneWhenText}
          </p>
        )}
      </div>
    </div>
  );
}

export function HandoffReply({ message, threadId, children }: { message: Message; threadId?: string; children: ReactNode }) {
  const result = handoffResult(message);
  if (!result) return <HandoffRequestRow message={message} threadId={threadId}>{children}</HandoffRequestRow>;
  const hasFiles = Boolean(threadId && nonAudioAttachments(message).length > 0);
  const inlineFiles = hasFiles ? <HandoffFiles message={message} threadId={threadId} inline /> : null;
  return (
    <div className="flex flex-col items-start gap-1" data-handoff-reply={message.roomRequest?.id}>
      {children}
      {result.more === null
        ? (
          <div data-handoff-reply-card className="max-w-[min(38rem,100%)] rounded-xl border border-hairline/40 bg-panel text-[13px] text-ink-secondary">
            <p className="px-3 py-1.5 break-words">{result.preview}</p>
            {inlineFiles}
          </div>
        ) : (
          <div data-handoff-reply-card className="w-fit max-w-full rounded-xl border border-hairline/40 bg-panel text-[13px] has-[>details[open]]:w-[min(38rem,100%)]">
            <details className="group/reply w-full">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-1.5 text-ink-secondary hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 max-w-[34rem] truncate">{result.preview}</span>
                <ChevronRight size={13} className="ml-auto shrink-0 group-open/reply:rotate-90" aria-hidden="true" />
              </summary>
              <p className="max-h-80 overflow-auto border-t border-hairline/40 px-3 py-2 whitespace-pre-wrap break-words text-ink">{result.more}</p>
            </details>
            {inlineFiles}
          </div>
        )}
    </div>
  );
}

/** A row about a teammate's work elsewhere (a chat or a room): a pill with their avatar and the row's name, and their reply under it. */
export function HandoffChip({ message, bots, title, onClick, threadId }: { message: Message; bots: readonly Bot[]; title: string; onClick: () => void; threadId?: string }) {
  const comm = message.comm;
  if (!comm || !message.tool) return null;
  const withBot = bots.find((bot) => bot.id === comm.withBotId);
  return (
    <HandoffReply message={message} threadId={threadId}>
      <button
        type="button"
        onClick={onClick}
        title={title}
        className={cn(
          "group/hint inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-[12px] leading-5 text-ink-tertiary transition-colors motion-reduce:transition-none hover:bg-ink/[0.04] hover:text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus",
          message.tool.ok === false && "text-danger hover:text-danger",
        )}
      >
        <BotAvatar bot={withBot ?? { name: comm.withName, color: comm.withColor }} state="happy" size={14} animated={false} />
        <span className="max-w-[480px] truncate">{message.tool.name}</span>
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 opacity-60 transition-opacity motion-reduce:transition-none group-hover/hint:opacity-100 group-focus-within/hint:opacity-100 touch:opacity-100" />
      </button>
    </HandoffReply>
  );
}
