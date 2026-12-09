import { ArrowDownToLine, Loader2, X } from "lucide-react";
import { t } from "@/lib/i18n";
import type { MiniAppSummary } from "../../../shared/mini-apps";
import { miniAppDisplayName } from "./mini-app-display";
import { MiniAppUpdateToast } from "./MiniAppUpdateToast";
import type { MiniAppUpdateCheckResult } from "./mini-app-update";

export type PwaMiniAppUpdateNotice = {
  appId: string;
  tone: "neutral" | "error";
  message: string;
};

export function PwaMiniAppUpdateButton({
  checking,
  updating,
  hasUpdate,
  onCheck,
}: {
  checking: boolean;
  updating: boolean;
  hasUpdate: boolean;
  onCheck(): void;
}) {
  const busy = checking || updating;
  const label = t(checking ? "computer.miniApps.checking" : "computer.miniApps.refresh");
  return (
    <button
      type="button"
      data-pwa-mini-app-check-update=""
      disabled={busy}
      aria-busy={busy || undefined}
      aria-label={label}
      title={label}
      onClick={onCheck}
      className="relative flex size-11 shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
    >
      {checking
        ? <Loader2 size={17} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
        : <ArrowDownToLine size={17} aria-hidden="true" />}
      {hasUpdate && !checking && (
        <span
          aria-hidden="true"
          data-pwa-mini-app-update-dot=""
          className="absolute end-2.5 top-2.5 size-2 rounded-full bg-accent"
        />
      )}
    </button>
  );
}

export function PwaMiniAppUpdateBanner({
  app,
  updateInfo,
  updating,
  applyError,
  notice,
  onApply,
  onDismissToast,
  onDismissNotice,
}: {
  app: MiniAppSummary;
  updateInfo: MiniAppUpdateCheckResult | null;
  updating: boolean;
  applyError: string;
  notice: PwaMiniAppUpdateNotice | null;
  onApply(): void;
  onDismissToast(): void;
  onDismissNotice(): void;
}) {
  if (updateInfo?.status === "available" && updateInfo.available) {
    return (
      <MiniAppUpdateToast
        appName={miniAppDisplayName(app)}
        version={updateInfo.available.appVersion}
        updating={updating}
        error={applyError}
        onUpdate={onApply}
        onDismiss={onDismissToast}
      />
    );
  }

  if (!notice || notice.appId !== app.id) return null;

  return (
    <div
      role={notice.tone === "error" ? "alert" : "status"}
      aria-live="polite"
      data-pwa-mini-app-update-status=""
      data-tone={notice.tone}
      className={`mx-4 mt-3 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-[12px] leading-4 ${
        notice.tone === "error"
          ? "bg-danger/10 text-danger"
          : "border border-hairline bg-card text-ink-secondary"
      }`}
    >
      <span className="min-w-0 flex-1">{notice.message}</span>
      <button
        type="button"
        data-pwa-mini-app-update-status-dismiss=""
        aria-label={t("computer.miniApps.update.dismiss")}
        onClick={onDismissNotice}
        className="shrink-0 rounded-md p-1 text-current opacity-80 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
