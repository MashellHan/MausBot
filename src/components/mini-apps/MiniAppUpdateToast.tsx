import { useEffect, useRef } from "react";
import { ArrowUpCircle, Loader2, X } from "lucide-react";
import { t } from "@/lib/i18n";

export function MiniAppUpdateToast({
  appName,
  version,
  updating,
  error,
  restoreFocusOnError = true,
  onUpdate,
  onDismiss,
}: {
  appName: string;
  version: string;
  updating: boolean;
  error: string;
  restoreFocusOnError?: boolean;
  onUpdate(): void;
  onDismiss(): void;
}) {
  const updateButtonRef = useRef<HTMLButtonElement>(null);
  const wasUpdatingRef = useRef(false);

  useEffect(() => {
    if (restoreFocusOnError && wasUpdatingRef.current && !updating && error) {
      updateButtonRef.current?.focus();
    }
    wasUpdatingRef.current = updating;
  }, [updating, error, restoreFocusOnError]);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="mini-app-update-toast"
      className="mx-4 my-2.5 flex flex-col gap-1.5 rounded-lg border border-accent/25 bg-accent/8 px-3 py-2 text-[13px] leading-[18px] text-ink shadow-xs animate-fade-in motion-reduce:animate-none"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex min-w-0 flex-1 items-center gap-2 text-[13px] leading-[18px] text-ink">
          <ArrowUpCircle size={14} className="shrink-0 text-accent" aria-hidden="true" />
          <span className="min-w-0 truncate">{t("computer.miniApps.update.available", { name: appName, version })}</span>
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            ref={updateButtonRef}
            type="button"
            data-mini-app-update-action
            disabled={updating}
            aria-busy={updating || undefined}
            onClick={onUpdate}
            className="ui-button ui-button-sm ui-button-primary focus-visible:outline-2 focus-visible:outline-accent"
          >
            {updating && <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
            {t(updating ? "computer.miniApps.update.updating" : "computer.miniApps.update.action")}
          </button>
          <button
            type="button"
            data-mini-app-update-dismiss
            disabled={updating}
            aria-label={t("computer.miniApps.update.dismiss")}
            onClick={onDismiss}
            className="ui-button ui-button-sm focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X size={13} aria-hidden="true" />
            <span>{t("computer.miniApps.update.dismiss")}</span>
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" data-mini-app-update-error className="pl-[22px] text-[12px] leading-4 text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
