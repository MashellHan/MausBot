import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import { filePreviewKind, type MessageFilePreview as PreviewFile } from "@/lib/file-preview";
import { tableDelimiter } from "@/lib/table-helpers";
import { t } from "@/lib/i18n";
import { requestMessageFile, saveFailureText, useLocalFileSave } from "./AttachmentPreview";
import { ChatMarkdown } from "./ChatMarkdown";
import { SaveIconButton } from "./HtmlFilePreview";
import { OutsideWorkspacePreview, canOpenOutsideWorkspace, refusedAsOutsideWorkspace } from "./OutsideWorkspacePreview";
import { readTableResponse, TableFileContent } from "./TableFilePreview";

const WhatChangedContent = lazy(() => import("./WhatChangedView"));

export const MARKDOWN_PREVIEW_MAX_BYTES = 1024 * 1024;

export function MessageFilePreview({ file, onBack }: { file: PreviewFile; onBack?: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  const save = useLocalFileSave(file.path, file.name, file.message);
  useEffect(() => { back.current?.focus(); }, []);
  const changes = file.kind === "changes" && file.original ? file.original : null;
  const delimiter = tableDelimiter(file.name) ?? tableDelimiter(file.path);
  const title = changes ? t("changes.title", { name: file.name }) : file.name;
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel text-ink" aria-label={changes ? title : t("file.preview", { name: file.name })}
      onKeyDown={(event) => {
        if (event.key === "Escape" && onBack && !event.defaultPrevented) {
          event.preventDefault(); event.stopPropagation(); onBack();
        }
      }}>
      <header className="flex min-w-0 items-center gap-2 border-b border-hairline/40 px-4 py-2">
        {onBack && <button ref={back} type="button" className="table-action shrink-0" onClick={onBack}
          title={t("file.back")} aria-label={t("file.back")}><ArrowLeft size={16} aria-hidden="true" /></button>}
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink" title={title}>{title}</h2>
        <SaveIconButton name={file.name} save={save} retryable={save.state === "failed" && !save.outsideWorkspace} />
      </header>
      {save.state === "failed" && <p role="alert" className="px-4 pt-2 text-[12px] text-danger">{saveFailureText(save)}</p>}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto p-4">
        {changes
          ? <Suspense fallback={<div role="status" className="flex items-center justify-center gap-2 p-12 text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("changes.loading")}</div>}><WhatChangedContent edited={{ path: file.path, name: file.name, message: file.message }} original={{ path: changes.path, name: changes.name, message: { threadId: file.message.threadId, messageId: changes.messageId } }} fill /></Suspense>
          : filePreviewKind(file.name, file.path) === "markdown"
            ? <MarkdownFileContent file={file} />
            : delimiter && <TableFileContent {...file} delimiter={delimiter} />}
      </div>
    </section>
  );
}

function MarkdownFileContent({ file }: { file: PreviewFile }) {
  const fileKey = `${file.message.threadId}:${file.message.messageId}:${file.path}`;
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<"size" | "format" | "load" | "outside_workspace" | { reason: string } | null>(null);
  const [canOpenOutside, setCanOpenOutside] = useState(false);
  const [allowOutsideFor, setAllowOutsideFor] = useState<string | null>(null);
  const allowOutside = allowOutsideFor === fileKey;
  useEffect(() => {
    const controller = new AbortController();
    setSource(null);
    setError(null);
    setCanOpenOutside(false);
    void (async () => {
      let answered = false;
      try {
        const response = await requestMessageFile(file.path, file.message, controller.signal, allowOutside ? { allowOutsideWorkspace: true } : undefined);
        answered = true;
        const text = await readTableResponse(response, controller.signal, MARKDOWN_PREVIEW_MAX_BYTES);
        if (text.includes("\0")) throw new Error("format");
        if (!controller.signal.aborted) setSource(text);
      } catch (reason) {
        if (controller.signal.aborted) return;
        if (refusedAsOutsideWorkspace(reason)) {
          setCanOpenOutside(canOpenOutsideWorkspace(reason));
          setError("outside_workspace");
        } else if (!answered && reason instanceof Error && !(reason instanceof TypeError) && reason.message.trim() && reason.message.trim() !== t("attach.downloadFailed")) {
          setError({ reason: reason.message.trim() });
        } else {
          setError(reason instanceof Error && (reason.message === "size" || reason.message === "format") ? reason.message : "load");
        }
      }
    })();
    return () => controller.abort();
  }, [file.path, file.message.threadId, file.message.messageId, attempt, allowOutside]);
  if (error === "outside_workspace") return <OutsideWorkspacePreview filePath={file.path} displayPath={file.displayPath} onOpenOutside={canOpenOutside ? () => setAllowOutsideFor(fileKey) : undefined} />;
  if (error) return <div className="py-6 text-[13px] text-ink-secondary">
    <p role="alert">{typeof error === "object" ? t("markdown.refused", { reason: error.reason }) : t(error === "size" ? "file.tooLarge" : error === "format" ? "file.invalid" : "file.loadFailed")}</p>
    {(error === "load" || typeof error === "object") && <button type="button" className="ui-button ui-button-sm mt-3" onClick={() => setAttempt((value) => value + 1)}>{t("chat.retry")}</button>}
  </div>;
  if (source === null) return <div role="status" className="flex items-center gap-2 py-6 text-[13px] text-ink-secondary">
    <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />{t("file.loading")}
  </div>;
  if (!source.trim()) return <p className="py-6 text-[13px] text-ink-secondary">{t("file.empty")}</p>;
  return <article className="w-full min-w-0 md:px-2 text-[14px] leading-relaxed break-words"><ChatMarkdown text={source} /></article>;
}
