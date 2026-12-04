import { useEffect, useRef } from "react";
import { openCrossDeviceSetupPopup } from "@/lib/cross-device-setup";
import { t } from "@/lib/i18n";
import { productName } from "../lib/brand";
import type { TailnetShareState } from "../lib/companion-types";
import { usePhoneSetupController, type CompanionState, type PhoneSetupController } from "./PhoneSetupFlow";
import { deriveTailscalePairingStatus, type TailscalePairingStatus } from "../lib/phone-setup";
import { sameFields, useStoreSelector } from "@/state/store-select";
import { ServerPairingCard } from "./ServerPairingCard";
import { SettingRow, SettingsGroup, SettingsLinkRow, SettingsRows, Switch } from "./SettingsPrimitives";
import { TailscaleSetupCard } from "./TailscaleSetupCard";

/** What the row says about the share right now; null while it is off. */
export function tailnetShareLine(share: TailnetShareState | undefined): string | null {
  if (!share?.on) return null;
  if (!share.origin) return t("devices.computers.waiting", { app: productName() });
  return t(share.https ? "devices.computers.https" : "devices.computers.http", { address: share.origin });
}

/** Why Tailscale is not ready, in the Tailscale check's own words; null while it is off, or on and fine. */
function tailscaleTrouble(status: TailscalePairingStatus): string | null {
  if (status.kind !== "not-installed" && status.kind !== "signed-out" && status.kind !== "magicdns") return null;
  return status.detail ? `${status.title} ${status.detail}` : status.title;
}

/** Your other computers: lets them open this one over Tailscale, and makes them a pairing link. */
export function TailnetComputers({
  c,
  state,
  blocked,
  simple,
  status,
  mode = "full",
  onSessionsChange,
}: {
  c: PhoneSetupController;
  state: CompanionState;
  blocked: string | null;
  simple: boolean;
  status: TailscalePairingStatus;
  mode?: "full" | "panel" | "advanced-row";
  onSessionsChange?: () => void;
}) {
  const on = state.routes?.tailscale?.on === true && state.routes.tailscale.computers === true;
  const trouble = tailscaleTrouble(status);
  // On with nothing answering: Tailscale's own reason says what to fix; "isn't connected yet" is only for when it gives none.
  const line = on && !(trouble && !state.tailnetShare?.origin) ? tailnetShareLine(state.tailnetShare) : null;
  const address = on ? state.tailnetShare?.origin ?? null : null;

  const autoEnabledRef = useRef(false);
  useEffect(() => {
    if (
      mode !== "panel" ||
      autoEnabledRef.current ||
      on ||
      state.routes?.tailscale?.on !== true ||
      state.routes?.tailscale?.computersOptOut === true ||
      Boolean(blocked) ||
      c.busy ||
      c.accountBusy
    ) {
      return;
    }
    autoEnabledRef.current = true;
    void c.act((companion) => companion.setTailscaleComputers?.(true) ?? companion.state());
  }, [mode, on, state.routes?.tailscale?.on, blocked, c]);

  const toggleRow = (
    <SettingRow title={t("devices.computers.title")} subtitle={t("devices.computers.detail")}
      message={line || trouble || blocked ? <span data-tailnet-share={line ? "" : undefined} data-tailnet-trouble={!line && trouble ? status.kind : undefined} className="break-words" aria-live="polite">{line ?? trouble ?? blocked}</span> : undefined}>
      <span data-route-row="tailscale-computers" className="contents">
        {!on && status.kind === "not-installed" && <a href="https://tailscale.com/download" target="_blank" rel="noreferrer" className="ui-button">{t("remote.tailscale.getIt")}</a>}
        <Switch checked={on} aria-label={t("devices.computers.title")} disabled={c.busy || c.accountBusy || (Boolean(blocked) && !on)} title={blocked ?? undefined}
          onClick={() => void c.act((companion) => companion.setTailscaleComputers?.(!on) ?? companion.state())} />
      </span>
    </SettingRow>
  );

  const showSetupCard = !blocked && (status.kind === "not-installed" || status.kind === "signed-out");
  const handleTailscaleReady = () => {
    if (blocked || c.busy || c.accountBusy) return;
    void c.act((companion) => companion.setTailscaleComputers?.(true) ?? companion.refreshTailscale?.() ?? companion.state());
  };

  if (mode === "advanced-row") {
    return toggleRow;
  }

  const canOpenSetupPopup = typeof window !== "undefined" && Boolean(window.ogb?.tailscaleSetup) && window.ogb?.remoteClient?.active !== true;

  if (mode === "panel") {
    if (address) {
      return (
        <div className="flex flex-col gap-4">
          <ServerPairingCard simple={simple} reveal={false} forComputer address={address} hidePairedList onSessionsChange={onSessionsChange} />
          {canOpenSetupPopup && !blocked && (
            <SettingsGroup block="computers-sync">
              <SettingsRows>
                <SettingsLinkRow
                  title={t("crossDevicePopup.entryTitle")}
                  subtitle={t("crossDevicePopup.entrySubtitle")}
                  onClick={() => openCrossDeviceSetupPopup()}
                  data={{ "data-open-cross-device-sync": "" }}
                />
              </SettingsRows>
            </SettingsGroup>
          )}
        </div>
      );
    }
    return (
      <SettingsGroup label={t("devices.computers.title")} block="computers">
        <SettingsRows>
          <SettingRow
            title={t("devices.computers.pairTitle")}
            subtitle={trouble ?? (blocked ?? t("devices.computers.pairLine"))}
          >
            <span data-route-row="tailscale-computers" className="contents">
              {canOpenSetupPopup ? (
                <button
                  type="button"
                  data-pair-computer-setup=""
                  disabled={c.busy || c.accountBusy || Boolean(blocked)}
                  onClick={() => openCrossDeviceSetupPopup()}
                  className="ui-button ui-button-primary disabled:opacity-40"
                >
                  {t("devices.computers.pairButton")}
                </button>
              ) : !on && status.kind === "not-installed" ? (
                <a href="https://tailscale.com/download" target="_blank" rel="noreferrer" className="ui-button">{t("remote.tailscale.getIt")}</a>
              ) : (
                <button
                  type="button"
                  disabled={c.busy || c.accountBusy || Boolean(blocked) || on}
                  onClick={() => void c.act((companion) => companion.setTailscaleComputers?.(true) ?? companion.state())}
                  className="ui-button ui-button-primary disabled:opacity-40"
                >
                  {t("devices.computers.pairButton")}
                </button>
              )}
            </span>
          </SettingRow>
        </SettingsRows>
        {!canOpenSetupPopup && showSetupCard && <div className="mt-2"><TailscaleSetupCard mode="host" onReady={handleTailscaleReady} /></div>}
      </SettingsGroup>
    );
  }

  return (
    <>
      <SettingsGroup block="computers">
        <SettingsRows>{toggleRow}</SettingsRows>
        {showSetupCard && <div className="mt-2"><TailscaleSetupCard mode="host" onReady={handleTailscaleReady} /></div>}
      </SettingsGroup>
      {address && <ServerPairingCard simple={simple} reveal={false} forComputer address={address} />}
    </>
  );
}

/** The same row wherever it is shown outside its Settings page: its own link to the app, the organization's policy and Tailscale's state. */
export function OtherComputersSetting({ simple = true }: { simple?: boolean }) {
  const { email, policy } = useStoreSelector((s) => ({
    email: s.config?.profile?.email,
    policy: s.config?.managedPolicy,
  }), sameFields);
  const c = usePhoneSetupController(email);
  if (!c.state) return null;
  const blocked = policy?.remoteAccess === false ? t("policy.managedBy", { organization: policy.organizationName }) : null;
  return <TailnetComputers c={c} state={c.state} blocked={blocked} simple={simple} status={deriveTailscalePairingStatus(c.state)} />;
}
