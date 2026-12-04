import { useEffect, useRef, useState } from "react";
import { Check, Copy, Download, ExternalLink, Loader2, Play, RefreshCw } from "lucide-react";
import type { TailscaleSetupStatus } from "../../electron/tailscale-setup.mjs";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";

const POLL_INTERVAL_MS = 2_500;

function CommandChip({ command }: { command: string }) {
  const { state, copy } = useCopyFeedback(command);
  return (
    <div className="flex items-center gap-2 rounded-lg border border-hairline/60 bg-inset px-2.5 py-1.5">
      <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={command}>
        {command}
      </code>
      <button
        type="button"
        onClick={copy}
        data-tailscale-setup-copy
        className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-accent-text hover:underline"
      >
        {state === "copied" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
        {t(state === "copied" ? "connect.copied" : "connect.copy")}
      </button>
    </div>
  );
}

/**
 * Inline, user-initiated Tailscale setup assistant.
 * Detects whether Tailscale is missing, stopped, signed out, or awaiting approval/permission,
 * offers a one-click install / open / sign-in action, and polls every 2.5s until ready.
 */
export function TailscaleSetupCard({
  mode,
  active = true,
  onReady,
  onStatusChange,
}: {
  mode: "client" | "host";
  active?: boolean;
  onReady?: (status: TailscaleSetupStatus) => void;
  onStatusChange?: (status: TailscaleSetupStatus) => void;
}) {
  const bridge = typeof window !== "undefined" ? window.ogb?.tailscaleSetup : undefined;
  const [status, setStatus] = useState<TailscaleSetupStatus | null>(null);
  const [busyAction, setBusyAction] = useState<"install" | "open" | "sign-in" | "download" | "admin" | "refresh" | null>(null);
  const [failedAction, setFailedAction] = useState<"install" | "other" | null>(null);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const epochRef = useRef(0);
  const actionInflightRef = useRef(false);
  const installActionActiveRef = useRef(false);
  const readyNotifiedRef = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      actionInflightRef.current = false;
      installActionActiveRef.current = false;
    };
  }, []);

  const applyStatus = (next: TailscaleSetupStatus) => {
    setStatus(next);
    onStatusChangeRef.current?.(next);
    if (next.state === "ready") {
      if (!readyNotifiedRef.current) {
        readyNotifiedRef.current = true;
        onReadyRef.current?.(next);
      }
      return true;
    }
    readyNotifiedRef.current = false;
    return false;
  };

  useEffect(() => {
    if (!active) {
      epochRef.current += 1;
      actionInflightRef.current = false;
      installActionActiveRef.current = false;
      setBusyAction(null);
      return;
    }
    if (typeof bridge?.status !== "function") return;
    let cancelled = false;
    let timer: number | null = null;
    const schedule = () => {
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };
    const poll = async () => {
      const duringInstall = installActionActiveRef.current;
      if (actionInflightRef.current && !duringInstall) {
        schedule();
        return;
      }
      const startedEpoch = epochRef.current;
      try {
        const next = await bridge.status();
        if (cancelled || !mountedRef.current || !activeRef.current) return;
        if (duringInstall) {
          // While an install action is in flight, surface live installPhase updates without clobbering the action epoch.
          if (startedEpoch === epochRef.current && installActionActiveRef.current && next.installing) {
            setStatus((prev) => (prev ? { ...prev, installing: true, installPhase: next.installPhase } : next));
          }
          schedule();
          return;
        }
        if (startedEpoch !== epochRef.current || actionInflightRef.current) {
          schedule();
          return;
        }
        if (applyStatus(next)) return;
      } catch {
        // Keep last known state; retry on next poll tick.
      }
      schedule();
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [active, bridge]);

  if (!active || !bridge || !status || status.state === "ready") return null;

  const installing = status.installing || busyAction === "install";
  const busy = busyAction !== null || status.installing;

  const runAction = async (
    kind: "install" | "open" | "sign-in" | "download" | "admin" | "refresh",
    call: () => Promise<{ outcome?: string; status?: TailscaleSetupStatus } | TailscaleSetupStatus>,
  ) => {
    if (busy || actionInflightRef.current) return;
    actionInflightRef.current = true;
    installActionActiveRef.current = kind === "install";
    const actionEpoch = ++epochRef.current;
    setBusyAction(kind);
    setFailedAction(null);
    if (kind === "install" && status.installer === "direct") {
      setStatus((prev) => (prev ? { ...prev, installing: true, installPhase: "downloading" } : prev));
    }
    try {
      const result = await call();
      if (!mountedRef.current || !activeRef.current || actionEpoch !== epochRef.current) return;
      const next = "status" in result && result.status ? result.status : (result as TailscaleSetupStatus);
      if (next && typeof next.state === "string") {
        applyStatus(next);
      }
      const outcome = "outcome" in result ? result.outcome : undefined;
      if (outcome === "failed" || outcome === "unavailable") {
        setFailedAction(kind === "install" ? "install" : "other");
      }
    } catch {
      if (!mountedRef.current || !activeRef.current || actionEpoch !== epochRef.current) return;
      setFailedAction(kind === "install" ? "install" : "other");
    } finally {
      if (actionEpoch === epochRef.current) {
        actionInflightRef.current = false;
        installActionActiveRef.current = false;
        if (mountedRef.current) {
          setBusyAction(null);
        }
      }
    }
  };

  const titleKey =
    status.state === "not-installed"
      ? "tailscaleSetup.notInstalledTitle"
      : status.state === "not-running"
        ? "tailscaleSetup.notRunningTitle"
        : status.state === "signed-out"
          ? "tailscaleSetup.signedOutTitle"
          : status.state === "needs-approval"
            ? "tailscaleSetup.needsApprovalTitle"
            : status.state === "needs-permission"
              ? "tailscaleSetup.needsPermissionTitle"
              : "tailscaleSetup.noCliTitle";

  const detailKey =
    status.state === "not-installed"
      ? mode === "client"
        ? "tailscaleSetup.notInstalledClientDetail"
        : "tailscaleSetup.notInstalledHostDetail"
      : status.state === "not-running"
        ? "tailscaleSetup.notRunningDetail"
        : status.state === "signed-out"
          ? "tailscaleSetup.signedOutDetail"
          : status.state === "needs-approval"
            ? "tailscaleSetup.needsApprovalDetail"
            : status.state === "needs-permission"
              ? "tailscaleSetup.needsPermissionDetail"
              : "tailscaleSetup.noCliDetail";

  const installLabel =
    status.installer === "winget"
      ? t("tailscaleSetup.installWithWinget")
      : status.installer === "direct"
        ? t("tailscaleSetup.installDirect")
        : t("tailscaleSetup.downloadButton");

  const installingLabel =
    status.installPhase === "downloading"
      ? t("tailscaleSetup.downloading")
      : status.installPhase === "launching"
        ? t("tailscaleSetup.launching")
        : t("tailscaleSetup.installing");

  const showInstallCommand = status.state === "not-installed" && Boolean(status.installCommand);
  const showPermissionCommand = status.state === "needs-permission" && Boolean(status.permissionCommand);
  const installError = failedAction === "install" || (status.state === "not-installed" && status.error === "install-failed");
  const errorKey = installError
    ? "tailscaleSetup.installFailed"
    : failedAction === "other"
      ? "tailscaleSetup.actionFailed"
      : null;

  return (
    <div
      data-tailscale-setup={status.state}
      className="flex flex-col gap-2.5 rounded-xl border border-hairline bg-card px-3.5 py-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium text-ink">{t(titleKey)}</p>
          <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{t(detailKey)}</p>
        </div>
        <button
          type="button"
          data-tailscale-setup-refresh
          disabled={busy}
          onClick={() => void runAction("refresh", () => bridge.status())}
          aria-label={t("connect.tailnet.refresh")}
          className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-ink-secondary transition-colors motion-reduce:transition-none hover:bg-ink/[0.06] hover:text-ink disabled:opacity-50"
        >
          <RefreshCw
            size={12}
            className={cn(busyAction === "refresh" && "animate-spin motion-reduce:animate-none")}
            aria-hidden="true"
          />
          {t("tailscaleSetup.checkAgain")}
        </button>
      </div>

      {showInstallCommand && status.installCommand && <CommandChip command={status.installCommand} />}
      {showPermissionCommand && status.permissionCommand && <CommandChip command={status.permissionCommand} />}

      {errorKey && (
        <p role="alert" data-tailscale-setup-error className="text-[12px] leading-4 text-danger">
          {t(errorKey)}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {status.state === "not-installed" && (
          <>
            {status.canAutoInstall ? (
              <button
                type="button"
                data-tailscale-setup-install
                disabled={busy}
                onClick={() => void runAction("install", () => bridge.install())}
                className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
              >
                {installing ? (
                  <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : (
                  <Download size={13} aria-hidden="true" />
                )}
                {installing ? installingLabel : installLabel}
              </button>
            ) : (
              <button
                type="button"
                data-tailscale-setup-download
                disabled={busy}
                onClick={() => void runAction("download", () => bridge.openDownload())}
                className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
              >
                <ExternalLink size={13} aria-hidden="true" />
                {t("tailscaleSetup.downloadButton")}
              </button>
            )}
            {status.canAutoInstall && (
              <button
                type="button"
                data-tailscale-setup-download
                disabled={busy}
                onClick={() => void runAction("download", () => bridge.openDownload())}
                className="ui-button ui-button-sm inline-flex items-center gap-1.5"
              >
                <ExternalLink size={13} aria-hidden="true" />
                {t("tailscaleSetup.downloadPage")}
              </button>
            )}
          </>
        )}

        {status.state === "not-running" && (
          <button
            type="button"
            data-tailscale-setup-open
            disabled={busy}
            onClick={() => void runAction("open", () => bridge.open())}
            className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
          >
            {busyAction === "open" ? (
              <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <Play size={13} aria-hidden="true" />
            )}
            {t("tailscaleSetup.openApp")}
          </button>
        )}

        {status.state === "signed-out" && (
          <button
            type="button"
            data-tailscale-setup-signin
            disabled={busy}
            onClick={() => void runAction("sign-in", () => bridge.signIn())}
            className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
          >
            {busyAction === "sign-in" ? (
              <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            ) : (
              <ExternalLink size={13} aria-hidden="true" />
            )}
            {t("tailscaleSetup.signIn")}
          </button>
        )}

        {status.state === "needs-approval" && (
          <button
            type="button"
            data-tailscale-setup-admin
            disabled={busy}
            onClick={() => void runAction("admin", () => bridge.openAdmin("machines"))}
            className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
          >
            <ExternalLink size={13} aria-hidden="true" />
            {t("tailscaleSetup.openAdmin")}
          </button>
        )}

        {status.state === "no-cli" && status.canOpenApp && (
          <button
            type="button"
            data-tailscale-setup-open
            disabled={busy}
            onClick={() => void runAction("open", () => bridge.open())}
            className="ui-button ui-button-sm ui-button-primary inline-flex items-center gap-1.5"
          >
            <Play size={13} aria-hidden="true" />
            {t("tailscaleSetup.openApp")}
          </button>
        )}

        <span className="text-[11px] text-ink-tertiary" aria-live="polite">
          {installing ? t("tailscaleSetup.installingHint") : t("tailscaleSetup.autoDetectHint")}
        </span>
      </div>
    </div>
  );
}
