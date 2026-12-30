import { useState } from "react";
import { FolderOpen } from "lucide-react";

import { canRevealHostPath, normalizeHostFilePath, REVEALABLE_PATH, revealBridge, revealHostPath, revealProblemText } from "@/lib/reveal-host-path";
import { t } from "@/lib/i18n";
import type { useLocalFileSave } from "./AttachmentPreview";

export function OutsideWorkspaceFile({
  filePath,
  standalone = false,
  onOpenOutside,
  openOutsideLabel,
}: {
  filePath: string;
  standalone?: boolean;
  onOpenOutside?: () => void;
  openOutsideLabel?: string;
}) {
  const [problem, setProblem] = useState("");
  const reveal = revealBridge();
  const openButton = onOpenOutside ? (
    <button
      type="button"
      onClick={onOpenOutside}
      className={standalone ? "ui-button touch:min-h-10" : "inline-flex max-w-full min-w-0 items-center gap-1 text-accent underline decoration-accent/40 hover:decoration-accent"}
    >
      {openOutsideLabel ?? t("attach.openOutsideFile")}
    </button>
  ) : null;
  if (!reveal || !canRevealHostPath(filePath)) {
    const pathCode = (
      <code title={t("attach.outsideWorkspacePath")} className="select-all whitespace-pre-wrap break-all text-ink">
        {filePath}
      </code>
    );
    if (!openButton) return pathCode;
    return (
      <>
        {openButton}
        {pathCode}
      </>
    );
  }
  const show = async () => {
    setProblem("");
    const result = await revealHostPath(filePath);
    const text = revealProblemText(result);
    if (text) setProblem(text);
  };
  return (
    <>
      {openButton}
      <button
        type="button"
        onClick={() => void show()}
        title={filePath}
        className={standalone ? "ui-button touch:min-h-10" : "inline-flex max-w-full min-w-0 items-center gap-1 text-accent underline decoration-accent/40 hover:decoration-accent"}
      >
        <FolderOpen size={standalone ? 14 : 12} className="shrink-0" aria-hidden="true" />
        {t("attach.showInFolder")}
      </button>
      {problem && <span role="alert" className="text-danger">{problem}</span>}
    </>
  );
}

/** Beside a desktop link that shows the folder, the server's explicit one-file action for a file with no preview. */
export function OutsideFileSaveButton({ save }: { save: ReturnType<typeof useLocalFileSave> }) {
  if (save.state === "failed" && save.outsideWorkspace && save.canOpenOutside) return null;
  return (
    <button
      type="button"
      onClick={() => void save.save({ allowOutsideWorkspace: true })}
      disabled={save.state === "saving"}
      className="inline-flex max-w-full min-w-0 items-center gap-1 text-[12px] text-accent underline decoration-accent/40 hover:decoration-accent disabled:cursor-wait"
    >
      {t("attach.saveOutsideFile")}
    </button>
  );
}

export const refusedAsOutsideWorkspace = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "outside_workspace";

export const canOpenOutsideWorkspace = (error: unknown): boolean =>
  refusedAsOutsideWorkspace(error) && (error as { canOpenOutside?: unknown } | null)?.canOpenOutside === true;

export function OutsideWorkspacePreview({
  filePath,
  displayPath,
  onOpenOutside,
}: {
  filePath: string;
  displayPath?: string;
  onOpenOutside?: () => void;
}) {
  const resolvedPath = displayPath ?? normalizeHostFilePath(filePath);
  const absolute = !resolvedPath.includes("\0") && (REVEALABLE_PATH.test(resolvedPath) || /^(?:\\\\|\/\/)/.test(resolvedPath));
  const revealable = Boolean(revealBridge()) && canRevealHostPath(resolvedPath);
  return (
    <div className="p-8 text-center text-sm">
      <p role="alert" className="mb-3 text-ink-secondary">{t("attach.previewOutsideWorkspace")}</p>
      {onOpenOutside && !absolute && (
        <div className="mb-2 flex justify-center">
          <button type="button" onClick={onOpenOutside} className="ui-button touch:min-h-10">{t("attach.openOutsideFile")}</button>
        </div>
      )}
      {absolute && <>
        {!revealable && <p className="mb-1 text-[12px] text-ink-secondary">{t("attach.outsideWorkspacePath")}</p>}
        <div className="flex flex-col items-center gap-2 text-[12px]">
          <OutsideWorkspaceFile filePath={resolvedPath} standalone onOpenOutside={onOpenOutside} />
          {revealable && <code className="select-all whitespace-pre-wrap break-all text-ink-secondary">{resolvedPath}</code>}
        </div>
      </>}
    </div>
  );
}
