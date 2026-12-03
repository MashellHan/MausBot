// Non-blocking recovery banner for a disconnected saved/Tailscale server, with outage duration,
// Tailscale diagnostics (`tailscale ping <host>`), and an immediate retry button.
import { useEffect, useState } from "react";
import { Check, Copy, Loader2, WifiOff } from "lucide-react";
import { formatDownDuration, tailscalePingCommand } from "@/lib/calm-status-reveal";
import { useCopyFeedback } from "@/lib/copy-text";
import { activeLocale, t } from "@/lib/i18n";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function RemoteRecoveryBanner({
  name,
  reconnecting,
  downSince = null,
  reason = null,
  tailscaleHost = null,
  onRetry,
}: {
  name: string;
  reconnecting: boolean;
  downSince?: number | null;
  reason?: string | null;
  tailscaleHost?: string | null;
  onRetry: () => void;
}) {
  const now = useNow(downSince !== null);
  const ping = tailscaleHost ? tailscalePingCommand(tailscaleHost) : null;
  const { state: copyState, copy } = useCopyFeedback(ping ?? "");
  const duration = downSince !== null ? formatDownDuration(now - downSince, activeLocale()) : null;
  const tailscaleOff = reason === "tailscaleOff";

  return (
    <div
      role="status"
      aria-live="polite"
      data-remote-recovery-banner
      className="flex items-start gap-3 rounded-xl border border-hairline bg-card px-3 py-2.5 text-[13px] text-ink"
    >
      <span aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary">
        {reconnecting ? <Loader2 size={15} className="animate-spin motion-reduce:animate-none" /> : <WifiOff size={15} className="text-danger" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate font-medium text-ink">
            {name} · {t(reconnecting ? "servers.state.reconnecting" : "native.server.notAnswering", { name })}
          </span>
          {duration && (
            <span aria-hidden="true" data-recovery-down-for className="ms-auto shrink-0 text-[12px] tabular-nums text-ink-tertiary">
              {t("servers.state.downFor", { duration })}
            </span>
          )}
        </div>
        {tailscaleOff && (
          <p data-recovery-tailscale-off className="mt-0.5 text-[12px] leading-4 text-danger">
            {t("servers.state.tailscaleOff")}
          </p>
        )}
        {!tailscaleOff && ping && (
          <div data-recovery-tailscale-ping className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-ink-secondary">
            <span className="shrink-0">{t("servers.state.tailscaleCheck")}</span>
            <code className="min-w-0 truncate rounded-md bg-inset px-1.5 py-0.5 font-mono text-[11px] text-ink select-text">{ping}</code>
            <button
              type="button"
              onClick={copy}
              aria-label={t("servers.copyCommand")}
              title={t(copyState === "copied" ? "servers.copied" : "servers.copyCommand")}
              className="shrink-0 rounded-md p-1 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"
            >
              {copyState === "copied" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            </button>
          </div>
        )}
      </div>
      <button type="button" onClick={onRetry} className="ui-button ui-button-sm shrink-0">
        {t("servers.tryNow")}
      </button>
    </div>
  );
}
