import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";

import { t } from "@/lib/i18n";
import { copyText, type CopyFeedback } from "@/lib/copy-text";
import { api } from "@/state/store";
import { isOwnerOrAdmin, type SessionState } from "../lib/session";
import { readSharedSessionState } from "../lib/shared-session";
import { readMembership } from "../lib/membership";
import { codeUntil, isComputerSession, lastSeen, serverDeviceTag } from "../lib/pairing-time";
import { revealPhonePairing, takePairOnOpen } from "../lib/phone-pairing";
import { SettingRow, SettingsGroup, SettingsRows, SettingsTag } from "./SettingsPrimitives";
import { Layer } from "./Layer";
import { DialogTitle, PairRow } from "./PhoneDevicesSection";
import { Monitor, Smartphone } from "lucide-react";
import { productName } from "@/lib/brand";
import { Select } from "./Select";
import { cn } from "@/lib/cn";
import { TeamPhoneCard } from "./TeamPhoneCard";
import { ComputerNameRow } from "./ComputerNameRow";
import { phonePairingLink } from "../../shared/pairing-link";
import type { TailscaleFunnelConnection } from "../lib/tailscale-funnel";
import { isPrivateHost, serverTransport } from "../../electron/server-address.mjs";
import { phoneAppAcceptsLink } from "../../packages/phone-protocol/src/pairing-code.ts";

export interface PairingOffer {
  id: string;
  code: string;
  expiresAt: number;
  url: string | null;
  /** The phone-app link; a MausBot Relay one (with `e2e`) when the server has no address of its own. Absent on older servers. */
  inviteUrl?: string | null;
  hint: string | null;
  credential?: string;
  serverName?: string;
  nativeUrl?: string;
  nativeOrigin?: string;
  /** False when this server has no phone key, so a paired phone cannot enter secrets here. Absent on older servers. */
  phoneSecrets?: boolean;
}

export interface PairedDevice {
  id: string;
  label: string;
  scopes: string[];
  lastSeenAt: number;
  expiresAt: number;
  email?: string;
  pwa?: boolean;
  browser?: boolean;
  /** The device's person, when the server knows it; the label then names the device. Absent on older servers. */
  person?: string;
}

/**
 * Security: only the owner on its own machine or an admin session may pair; a chat-only session must not even see the
 * offer.
 */
export function canPairDevices(state: SessionState | null): boolean {
  return isOwnerOrAdmin(state);
}

export function pairingBlockedReason(state: SessionState | null): "chat-only" | null {
  return state?.kind === "session" && !state.scopes.includes("admin") ? "chat-only" : null;
}

/** The line a pairing code shows when the phone will not be able to enter secrets on this server. */
export function phoneSecretNote(offer: Pick<PairingOffer, "phoneSecrets">): string | null {
  return offer.phoneSecrets === false ? t("remote.serverPairing.noPhoneSecrets") : null;
}

/** True when a pairing link is a plain http address on a home network: a phone away from that Wi-Fi cannot open it.
 * Tailscale addresses (100.64/10, fd7a:115c:a1e0::/48, `*.ts.net`) work from anywhere on the tailnet, so they get no note. */
export function sameWifiOnlyLink(url: string | null): boolean {
  if (!url) return false;
  try {
    const { hostname, protocol } = new URL(url);
    if (protocol !== "http:") return false;
    if (serverTransport(url) !== "private-http" || !isPrivateHost(hostname)) return false;
    const [a, b] = hostname.split(".").map(Number);
    return !(a === 100 && b >= 64 && b <= 127) && !hostname.startsWith("[fd7a:115c:a1e0:");
  } catch {
    return false;
  }
}

/** The address in a phone pairing link the phone app refuses (plain http to a Tailscale IP, a bare machine name or a
 * `.home.arpa` name), so no phone QR is shown for it; null when the app takes the link or there is none. */
export function phoneRefusedHost(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "openmausbot:") return null;
    if (phoneAppAcceptsLink(url)) return null;
    return parsed.host;
  } catch {
    return null;
  }
}


/** The MausBot Relay link a phone scans when the server has no address of its own to put in a link; null otherwise. */
export function relayInvite(offer: Pick<PairingOffer, "url" | "inviteUrl">): string | null {
  if (offer.url || !offer.inviteUrl) return null;
  try {
    return new URL(offer.inviteUrl).searchParams.has("e2e") ? offer.inviteUrl : null;
  } catch {
    return null;
  }
}

/** The link another computer pastes into Connect to a server, and the address it names: the server's own link, else one made from the shared address. */
export function computerLink(offer: Pick<PairingOffer, "url" | "code">, address: string | null): { link: string; address: string } | null {
  const link = offer.url ?? (address ? `${address}/pair#code=${offer.code}` : null);
  if (!link) return null;
  try {
    return { link, address: new URL(link).origin };
  } catch {
    return null;
  }
}

export function shownDevices(devices: PairedDevice[], cloudHome: boolean): PairedDevice[] {
  return cloudHome ? devices.filter((device) => device.scopes.includes("admin")) : devices;
}


export function ServerPairingCard({ initialSession = null, initialPairingCodes = true, cloudHome = false, focusRequest = 0, team, teamPhoneBlocked = null, simple = false, funnel = null, reveal = true, placeName = "", forComputer = false, address = null, hidePairedList = false, onSessionsChange }: { placeName?: string; funnel?: TailscaleFunnelConnection | null; /** True under "Your other computers": the code is for another computer, not a phone. */ forComputer?: boolean; /** Where another computer reaches this one, shown beside its code. */ address?: string | null; initialSession?: SessionState | null; initialPairingCodes?: boolean; cloudHome?: boolean; focusRequest?: number; team?: string; teamPhoneBlocked?: string | null; simple?: boolean; /** False where another pairing flow owns the page's focus. */ reveal?: boolean; /** True when PhonePage renders a single unified Paired section above. */ hidePairedList?: boolean; onSessionsChange?: () => void }) {
  const [session, setSession] = useState<SessionState | null>(initialSession);
  const [pairingCodes, setPairingCodes] = useState(initialPairingCodes);
  const [computerName, setComputerName] = useState<string | null>(null);
  const [scope, setScope] = useState<"admin" | "client">("admin");
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<CopyFeedback>("idle");
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  const revealed = useRef(0);
  const teamPairing = Boolean(team && session?.kind === "session" && session.team);
  const nativeReady = !cloudHome && funnel?.state?.status === "ready";
  const showFunnel = pairingCodes && !cloudHome && !forComputer && Boolean(funnel?.checking || nativeReady || funnel?.state?.status === "unavailable" && funnel.state.reason === "unverified");

  async function loadDevices() {
    try {
      const body = await api("/api/auth/sessions");
      setDevices(Array.isArray(body?.sessions) ? body.sessions : []);
      setCurrent(typeof body?.current === "string" ? body.current : null);
      onSessionsChange?.();
    } catch (e) {
      setError(t("remote.serverPairing.error", { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  useEffect(() => {
    void readSharedSessionState().then((state) => {
      setSession(state);
      if (canPairDevices(state)) void loadDevices();
      if (state.kind === "loopback" || state.kind === "session") {
        void api("/api/config").then((config) => {
          setPairingCodes(readMembership(config).pairingCodes);
          if (canPairDevices(state)) setComputerName(typeof config?.computerName === "string" ? config.computerName : "");
        }).catch(() => {});
      }
    });
  }, []);

  useEffect(() => {
    if (!reveal) return;
    if (!focusRequest) revealed.current = 0;
    else if (revealed.current !== focusRequest && revealPhonePairing(root.current)) {
      revealed.current = focusRequest;
      if (canPairDevices(session) && pairingCodes && !teamPairing && !showFunnel && takePairOnOpen()) void create();
    }
  }, [focusRequest, session, reveal, pairingCodes, teamPairing, showFunnel]);

  useEffect(() => {
    if (!offer) return;
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      if (offer.nativeUrl && offer.expiresAt > Date.now()) void loadDevices();
    };
    const timer = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [offer]);

  const pairLabel = t(forComputer ? "devices.computers.pairButton" : "phone.pair.button");
  if (team && session?.kind === "session" && session.team) {
    return (
      <div ref={root} tabIndex={-1} data-phone-pairing="server" className="scroll-mt-4 rounded-xl focus:outline-none">
        <TeamPhoneCard team={team} blocked={teamPhoneBlocked} />
      </div>
    );
  }
  if (!canPairDevices(session)) {
    if (pairingBlockedReason(session) !== "chat-only") return null;
    const reason = t(pairingCodes ? "remote.serverPairing.chatOnlyShort" : "remote.serverPairing.portalChatOnly");
    return (
      <div ref={root} tabIndex={-1} data-phone-pairing="server" className="flex scroll-mt-4 flex-col gap-6 focus:outline-none">
        <SettingsGroup block="pair">
          <SettingsRows>
            <PairRow reason={reason}>
              <button type="button" aria-disabled="true" data-phone-pairing-action={reveal ? "" : undefined} data-settings-drop="" title={reason} className="ui-button ui-button-primary opacity-40">{pairLabel}</button>
            </PairRow>
          </SettingsRows>
          <p data-server-pairing-chat-only className="px-4 text-[12px] leading-4 text-ink-secondary">{t(pairingCodes ? "remote.serverPairing.chatOnly" : "remote.serverPairing.portalChatOnly")}</p>
        </SettingsGroup>
      </div>
    );
  }
  const dialogTitle = forComputer ? t("devices.computers.pairTitle") : t("phone.pair.dialogTitle", { place: placeName });
  const expired = offer ? offer.expiresAt <= now : false;
  const listed = shownDevices(devices, cloudHome);

  async function create(native = false) {
    setBusy(true);
    setError(null);
    setCopied("idle");
    setOffer(null);
    try {
      const verified = native ? await funnel?.refresh() : null;
      if (native && verified?.status !== "ready") throw new Error(t("remote.serverPairing.funnel.unavailable"));
      const body: PairingOffer = await api("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes: native ? ["client"] : scope === "admin" || cloudHome ? ["admin", "client"] : ["client"] }) });
      if (native && verified?.status === "ready") {
        const nativeUrl = phonePairingLink({ address: verified.origin, token: body.credential ?? "", name: body.serverName });
        if (!nativeUrl) throw new Error(t("remote.serverPairing.funnel.invalid"));
        setOffer({ ...body, nativeUrl, nativeOrigin: verified.origin });
      } else setOffer(body);
      setNow(Date.now());
    } catch (e) {
      setError(t("remote.serverPairing.error", { error: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(false);
    }
  }

  async function signOut(id: string) {
    setError(null);
    try {
      await api(`/api/auth/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      await loadDevices();
    } catch (e) {
      setError(t("remote.serverPairing.error", { error: e instanceof Error ? e.message : String(e) }));
    }
  }

  const forOtherComputer = forComputer && offer ? computerLink(offer, address) : null;
  const relay = !forComputer && offer ? relayInvite(offer) : null;
  const link = forComputer ? forOtherComputer?.link ?? null : offer?.nativeUrl ?? offer?.url ?? relay;
  async function copyLink() {
    if (!link) return;
    const result = await copyText(link);
    if (result !== "empty") setCopied(result);
  }

  // A code for another computer is typed there, so the phone-only parts (QR, phone notes) stay out.
  const secretNote = offer && !forComputer ? phoneSecretNote(offer) : null;
  const rawPhoneUrl = offer?.nativeUrl ?? offer?.url ?? relay;
  const refusedHost = forComputer ? null : phoneRefusedHost(rawPhoneUrl);
  const phoneUrl = refusedHost ? null : rawPhoneUrl;
  const sameWifiOnly = !forComputer && !refusedHost && sameWifiOnlyLink(link);
  const offerPanel = pairingCodes && offer ? (
    <Layer modal>
      <div role="dialog" aria-modal="true" aria-label={dialogTitle} data-settings-look="simple" data-pair-dialog="code"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={(event) => event.target === event.currentTarget && setOffer(null)}>
        <div className="relative flex max-h-full w-full max-w-[440px] flex-col gap-4 overflow-y-auto rounded-2xl border-[0.5px] border-(--settings-edge) bg-app p-6 shadow-xl">
          <DialogTitle title={dialogTitle} onClose={() => setOffer(null)} />
          {expired ? (
            <p className="text-[13px] leading-[18px] text-ink-secondary">{t("remote.serverPairing.expired")}</p>
          ) : (
            <div className="flex flex-col items-start gap-4">
              {/* The code is the dialog's centre: the QR sits in the middle, and the words under it run the full width. */}
              {phoneUrl && !forComputer ? (
                <div data-pair-qr="" className="self-center rounded-[12px] bg-white p-3 shadow-[inset_0_0_0_0.5px_var(--settings-edge)]">
                  <QRCodeSVG value={phoneUrl} title={t(offer.nativeUrl ? "remote.serverPairing.funnel.scan" : "remote.serverPairing.title")} size={200} level="M" bgColor="#ffffff" fgColor="#111111" />
                </div>
              ) : null}
              {/* One 14/20 ink instruction, then 12/16 secondary notes. */}
              <div className="flex flex-col gap-1" data-pair-instructions="">
                {forComputer ? <p className="text-[14px] leading-5 text-ink">{t("devices.computers.typeCode", { app: productName() })}</p> : phoneUrl && offer.nativeUrl ? <p className="text-[14px] leading-5 text-ink">{t("remote.serverPairing.funnel.scan")}</p> : phoneUrl ? <>
                  <p className="text-[14px] leading-5 text-ink">{t("phone.code.installAndScan", { app: productName() })}</p>
                  <p className="text-[12px] leading-4 text-ink-secondary">{t("phone.code.notCamera", { app: productName() })}</p>
                </> : refusedHost ? <p data-pair-app-refuses="" className="text-[14px] leading-5 text-ink">{t("phone.code.appRefusesAddress", { app: productName(), host: refusedHost })}</p>
                : <p className="text-[14px] leading-5 text-ink">{t("phone.code.typeThis", { app: productName() })}</p>}
              </div>
              {forOtherComputer && (
                <div className="flex flex-col gap-1">
                  <div className="text-[12px] leading-4 text-ink-secondary">{t("devices.computers.address")}</div>
                  <div className="select-text break-all text-[14px] leading-5 text-ink" data-pairing-address="">{forOtherComputer.address}</div>
                </div>
              )}
              <div className="flex flex-col gap-1">
                {forOtherComputer && <div className="text-[12px] leading-4 text-ink-secondary">{t("connect.code")}</div>}
                <div className="text-[20px] font-medium leading-7 tracking-[0.08em] text-ink tabular-nums" data-pairing-code="">{offer.nativeUrl || relay ? null : offer.code}</div>
                {relay && !offer.nativeUrl ? <span data-pair-encrypted="" className="text-[13px] leading-[18px] text-ink-secondary">{t("phone.code.e2e.encrypted")}</span> : null}
                <div className="text-[12px] leading-4 text-ink-secondary">{codeUntil(offer.expiresAt)}</div>
                {offer.nativeOrigin && <code className="break-all text-[12px] text-ink-secondary">{offer.nativeOrigin}</code>}
              </div>
              {(forComputer && !cloudHome) || refusedHost ? null : <p className="text-[12px] leading-4 text-ink-secondary">{t(cloudHome ? "phone.pair.cloudPersonal" : "remote.serverPairing.subtitle", { app: productName() })}</p>}
              {secretNote ? <p data-pair-no-phone-secrets="" className="text-[12px] leading-4 text-ink-secondary">{secretNote}</p> : null}
              {sameWifiOnly ? <p data-pair-same-wifi="" className="text-[12px] leading-4 text-ink-secondary">{t("remote.serverPairing.sameWifiOnly", { app: productName() })}</p> : null}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            {!expired && link && !forOtherComputer && (
              <button type="button" onClick={() => void copyLink()} className="ui-button mr-auto">
                {t(copied === "copied" ? "remote.serverPairing.copied" : copied === "failed" ? "common.copyFailed" : "remote.serverPairing.copyLink")}
              </button>
            )}
            {expired && <button type="button" className="ui-button" onClick={() => void create(Boolean(offer.nativeUrl))}>{t("remote.serverPairing.create")}</button>}
            <button type="button" className={cn("ui-button", (expired || !forOtherComputer) && "ui-button-primary")} onClick={() => setOffer(null)}>{t("devices.pair.done")}</button>
            {!expired && forOtherComputer && (
              <button type="button" onClick={() => void copyLink()} className="ui-button ui-button-primary" data-copy-link="">
                {t(copied === "copied" ? "remote.serverPairing.copied" : copied === "failed" ? "common.copyFailed" : "remote.serverPairing.copyLink")}
              </button>
            )}
          </div>
        </div>
      </div>
    </Layer>
  ) : null;
  const scopeName = (device: PairedDevice) => t(device.scopes.includes("admin") ? "remote.serverPairing.scope.admin" : "remote.serverPairing.scope.client");
  const funnelRow = showFunnel && funnel ? (
    hidePairedList ? (
      <div data-settings-block="funnel" className="contents">
        <SettingsRows>
          <SettingRow title={t("remote.serverPairing.funnel.title")} subtitle={funnel.checking ? t("remote.serverPairing.funnel.checking") : nativeReady ? t("remote.serverPairing.funnel.detail") : t("remote.serverPairing.funnel.unavailable")}>
            <button type="button" data-phone-pairing-action={reveal ? "" : undefined} data-funnel-pairing-action disabled={busy || funnel.checking}
              onClick={() => nativeReady ? void create(true) : void funnel.refresh()} className="ui-button ui-button-primary">
              {busy ? t("remote.serverPairing.creating") : t(nativeReady ? "remote.serverPairing.funnel.create" : "remote.serverPairing.funnel.retry")}
            </button>
          </SettingRow>
        </SettingsRows>
      </div>
    ) : (
      <SettingsGroup block="funnel"><SettingsRows>
        <SettingRow title={t("remote.serverPairing.funnel.title")} subtitle={funnel.checking ? t("remote.serverPairing.funnel.checking") : nativeReady ? t("remote.serverPairing.funnel.detail") : t("remote.serverPairing.funnel.unavailable")}>
          <button type="button" data-phone-pairing-action={reveal ? "" : undefined} data-funnel-pairing-action disabled={busy || funnel.checking}
            onClick={() => nativeReady ? void create(true) : void funnel.refresh()} className="ui-button ui-button-primary">
            {busy ? t("remote.serverPairing.creating") : t(nativeReady ? "remote.serverPairing.funnel.create" : "remote.serverPairing.funnel.retry")}
          </button>
        </SettingRow>
      </SettingsRows></SettingsGroup>
    )
  ) : null;
  const pairButton = (
    <button type="button" data-phone-pairing-action={reveal && !showFunnel ? "" : undefined} data-settings-drop="" onClick={() => void create()} disabled={busy || !pairingCodes}
      className={cn("ui-button ui-button-primary", !pairingCodes && "opacity-40")}>
      {busy ? t("remote.serverPairing.creating") : pairLabel}
    </button>
  );
  const choices = !simple && pairingCodes && !cloudHome ? (
    <Select variant="ghost" value={scope} aria-label={t("remote.serverPairing.title")} onChange={(event) => setScope(event.target.value === "client" ? "client" : "admin")}>
      <option value="admin">{t("remote.serverPairing.scope.admin")}</option>
      <option value="client">{t("remote.serverPairing.scope.client")}</option>
    </Select>
  ) : null;
  const nameRow = !simple && pairingCodes && !cloudHome && computerName !== null
    ? <SettingsRows><ComputerNameRow saved={computerName} onSaved={setComputerName} className="px-4 py-3" /></SettingsRows> : null;
  const pairRow = forComputer ? (
    <SettingRow title={t("devices.computers.pairTitle")} subtitle={t("devices.computers.pairLine")} message={pairingCodes ? undefined : t("remote.serverPairing.portalShort")}>
      {choices}{pairButton}
    </SettingRow>
  ) : (
    <PairRow reason={pairingCodes ? null : t("remote.serverPairing.portalShort")}>
      {choices}{pairButton}
    </PairRow>
  );

  return (
    <div ref={root} tabIndex={-1} data-phone-pairing="server" className="flex scroll-mt-4 flex-col gap-6 focus:outline-none">
      {offerPanel}
      {funnelRow}
      {hidePairedList ? (
        forComputer ? (
          <SettingsGroup label={t("devices.computers.title")} block="computers-pair">
            <SettingsRows>{pairRow}</SettingsRows>
            {nameRow}
            {!pairingCodes && <p data-server-pairing-portal className="px-4 text-[12px] leading-4 text-ink-secondary">{t("remote.serverPairing.portal")}</p>}
          </SettingsGroup>
        ) : null
      ) : listed.length === 0 ? (
        <SettingsGroup block="pair">
          <SettingsRows>{pairRow}</SettingsRows>
          {nameRow}
          {!pairingCodes && <p data-server-pairing-portal className="px-4 text-[12px] leading-4 text-ink-secondary">{t("remote.serverPairing.portal")}</p>}
        </SettingsGroup>
      ) : (
        <SettingsGroup label={t(pairingCodes ? "devices.paired" : "remote.serverPairing.portalDevices")} block="paired" actions={pairingCodes ? <span className="flex items-center gap-2">{choices}{pairButton}</span> : undefined}>
            <SettingsRows icons>
              {listed.map((device) => (
                <div key={device.id} className="flex min-h-16 items-center gap-3 px-4 py-3" data-paired-device={device.id}>
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-ink/[0.05] text-ink-secondary">
                    {isComputerSession(device) ? <Monitor size={18} strokeWidth={1.75} aria-hidden="true" /> : <Smartphone size={18} strokeWidth={1.75} aria-hidden="true" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-[14px] leading-5 text-ink">{device.person ?? device.label}</span>
                      <SettingsTag>{serverDeviceTag(device)}</SettingsTag>
                    </span>
                    <span className="truncate text-[13px] leading-[18px] text-ink-secondary">
                      {[device.person ? device.label : null, device.email === device.person ? null : device.email, cloudHome ? null : scopeName(device), t("remote.serverPairing.seen", { when: lastSeen(device.lastSeenAt, now) }), device.id === current ? t("remote.serverPairing.thisBrowser") : null].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  {device.id === current ? null : (
                    <button type="button" onClick={() => void signOut(device.id)} data-danger="" className="settings-quiet shrink-0 cursor-pointer">{t("phone.devices.remove")}</button>
                  )}
                </div>
              ))}
            </SettingsRows>
            {nameRow}
            {!pairingCodes && <p data-server-pairing-portal className="px-4 text-[12px] leading-4 text-ink-secondary">{t("remote.serverPairing.portal")}</p>}
          </SettingsGroup>
      )}
      {error ? <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p> : null}
    </div>
  );
}
