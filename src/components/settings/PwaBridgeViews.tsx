import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";

import { copyText, type CopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { codeUntil } from "@/lib/pairing-time";
import type {
  PwaBridgeInviteResponse,
  PwaBridgeSettingsResponse,
} from "../../../shared/pwa-bridge";
import { SettingsDialog } from "./SettingsDialog";

export function relayHostLabel(relayUrl: string): string {
  const trimmed = relayUrl.trim();
  if (!trimmed) return t("pwaBridge.settings.notSet");
  try {
    return new URL(trimmed).host || trimmed;
  } catch {
    return trimmed;
  }
}

export function localizedRelayStatusError(lastError: string): string {
  if (lastError.includes("(4401)") || /authentication rejected/i.test(lastError)) {
    return t("pwaBridge.status.authRejected");
  }
  if (lastError.includes("(4403)") || /host forbidden/i.test(lastError)) {
    return t("pwaBridge.status.hostForbidden");
  }
  if (lastError.includes("(4409)") || /replaced/i.test(lastError)) {
    return t("pwaBridge.status.replaced");
  }
  if (/missing relay/i.test(lastError)) {
    return t("pwaBridge.status.missingConfig");
  }
  if (/invalid relay/i.test(lastError)) {
    return t("pwaBridge.status.invalidRelayUrl");
  }
  if (/heartbeat timeout/i.test(lastError)) {
    return t("pwaBridge.status.timeout");
  }
  return t("pwaBridge.status.error");
}

export function bridgeStatusText(data: PwaBridgeSettingsResponse, remoteBlocked: string | null): string {
  if (remoteBlocked) return remoteBlocked;
  if (!data.config.enabled || data.status.state === "off") return t("pwaBridge.status.off");
  if (data.status.state === "connected") return t("pwaBridge.status.connected");
  if (data.status.state === "connecting") return t("pwaBridge.status.connecting");
  if (data.status.lastError) return localizedRelayStatusError(data.status.lastError);
  return t("pwaBridge.status.error");
}

export function errorMeta(cause: unknown): {
  status: number | null;
  code: string | null;
  hasErrorKey: boolean;
  message: string;
} {
  if (typeof cause !== "object" || cause === null) {
    return { status: null, code: null, hasErrorKey: false, message: String(cause) };
  }
  const obj = cause as {
    status?: unknown;
    message?: unknown;
    body?: { code?: unknown; errorKey?: unknown };
  };
  return {
    status: typeof obj.status === "number" ? obj.status : null,
    code: typeof obj.body?.code === "string" ? obj.body.code : null,
    hasErrorKey: typeof obj.body?.errorKey === "string",
    message: typeof obj.message === "string" ? obj.message : "",
  };
}

export function localizedActionError(
  cause: unknown,
  action: "save" | "rotate" | "invite",
  remoteBlocked: string | null,
): string {
  const { status, code, hasErrorKey, message } = errorMeta(cause);
  if (hasErrorKey && message) return message;
  if (code === "managed_policy") return remoteBlocked ?? t("pwaBridge.error.managedPolicy");
  if (status === 401) return t("pwaBridge.error.sessionEnded");
  if (/\brelayUrl and hostId are required\b/i.test(message)) return t("pwaBridge.error.missingConfig");
  if (/\brelayUrl\b/i.test(message)) return t("pwaBridge.error.invalidRelayUrl");
  if (/\bpwaOrigin\b/i.test(message)) return t("pwaBridge.error.invalidPwaOrigin");
  if (/\bhostId\b/i.test(message)) return t("pwaBridge.error.invalidHostId");
  if (/\bdefaultBotId\b/i.test(message)) return t("pwaBridge.error.invalidDefaultBot");
  if (/before creating a pairing link/i.test(message)) return t("pwaBridge.error.pairNotReady");
  if (action === "rotate") return t("pwaBridge.error.rotateFailed");
  if (action === "invite") return t("pwaBridge.error.inviteFailed");
  return t("pwaBridge.error.saveFailed");
}

export function SecretCopyRow({
  label,
  value,
  dataAttr,
}: {
  label: string;
  value: string;
  dataAttr: string;
}) {
  const [copied, setCopied] = useState<CopyFeedback>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function onCopy() {
    const result = await copyText(value);
    if (result === "empty") return;
    setCopied(result);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied("idle"), 2_000);
  }

  const copyLabel = copied === "copied"
    ? t("pwaBridge.secret.copied")
    : copied === "failed"
      ? t("common.copyFailed")
      : t("pwaBridge.secret.copy");

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-medium leading-4 text-ink-secondary">{label}</span>
        <button type="button" onClick={() => void onCopy()} className="settings-quiet inline-flex items-center gap-1 cursor-pointer">
          {copied === "copied" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copyLabel}
        </button>
      </div>
      <code {...{ [dataAttr]: "" }} className="select-all break-all rounded-lg border-[0.5px] border-(--settings-edge) bg-app px-3 py-2 text-[12px] leading-4 text-ink">
        {value}
      </code>
    </div>
  );
}

export function PwaBridgeInviteDialog({
  invite,
  expired,
  busy,
  copied,
  onCopyInviteLink,
  onCreateInvite,
  onClose,
}: {
  invite: PwaBridgeInviteResponse;
  expired: boolean;
  busy: boolean;
  copied: CopyFeedback;
  onCopyInviteLink: () => void;
  onCreateInvite: () => void;
  onClose: () => void;
}) {
  return (
    <SettingsDialog
      title={t("pwaBridge.modal.title")}
      onClose={onClose}
      footer={(
        <>
          {!expired && (
            <button
              type="button"
              data-autofocus=""
              data-pwa-pair-copy=""
              onClick={onCopyInviteLink}
              className="ui-button mr-auto"
            >
              {copied === "copied" ? t("pwaBridge.modal.copied") : copied === "failed" ? t("common.copyFailed") : t("pwaBridge.modal.copyLink")}
            </button>
          )}
          {expired && (
            <button
              type="button"
              data-autofocus=""
              onClick={onCreateInvite}
              disabled={busy}
              className="ui-button"
            >
              {t("pwaBridge.modal.newLink")}
            </button>
          )}
          <button type="button" className="ui-button ui-button-primary" onClick={onClose}>
            {t("devices.pair.done")}
          </button>
        </>
      )}
    >
      {expired ? (
        <p className="text-[13px] leading-[18px] text-ink-secondary">{t("pwaBridge.modal.expired")}</p>
      ) : (
        <div data-pwa-pair-dialog="" className="flex flex-col items-start gap-4">
          <div data-pwa-pair-qr="" className="self-center rounded-[12px] bg-white p-3 shadow-[inset_0_0_0_0.5px_var(--settings-edge)]">
            <QRCodeSVG
              value={invite.inviteUrl}
              title={t("pwaBridge.modal.title")}
              size={200}
              marginSize={4}
              level="M"
              bgColor="#ffffff"
              fgColor="#111111"
            />
          </div>
          <p className="text-[14px] leading-5 text-ink">{t("pwaBridge.modal.scan")}</p>
          <code data-pwa-pair-url="" className="w-full select-all break-all rounded-lg border-[0.5px] border-(--settings-edge) bg-ink/[0.04] p-3 text-[12px] leading-4 text-ink-secondary">
            {invite.inviteUrl}
          </code>
          <div className="text-[12px] leading-4 text-ink-secondary">{codeUntil(invite.expiresAt)}</div>
        </div>
      )}
    </SettingsDialog>
  );
}
