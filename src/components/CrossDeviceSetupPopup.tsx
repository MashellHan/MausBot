import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Laptop, Loader2, RefreshCw, X } from "lucide-react";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { DiscoveredTailnetPeer } from "../../electron/tailnet-peers.mjs";
import type { TailscaleSetupStatus } from "../../electron/tailscale-setup.mjs";
import type { CompanionBridge } from "@/lib/companion-types";
import { emailGateDone } from "@/lib/analytics";
import { productName } from "@/lib/brand";
import { cn } from "@/lib/cn";
import { CROSS_DEVICE_SETUP_OPEN_EVENT, openCrossDeviceSetupPopup, type OpenCrossDeviceSetupOptions } from "@/lib/cross-device-setup";
import { t } from "@/lib/i18n";
import { launchDialogShown, markLaunchDialog } from "@/lib/launch-dialogs";
import { welcomeDue, welcomeFinishedThisLaunch, type WelcomeViewer } from "@/lib/onboarding";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { api } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { useMausBotWelcomeDue } from "./MausBotWelcome";
import { useOtherDialogOpen } from "./notice-dialogs";
import { localDesktopPage } from "./onboarding/welcome-viewer";
import { Switch } from "./SettingsPrimitives";
import { TailscaleSetupCard } from "./TailscaleSetupCard";

export const CROSS_DEVICE_SETUP_DISMISSED = "cross-device-setup-dismissed-v1";
const DISMISS_STORAGE_KEY = "omb.crossDeviceSetup.dismissed.v1";
const SNOOZE_STORAGE_KEY = "omb.crossDeviceSetup.snoozed.v1";

export { openCrossDeviceSetupPopup };

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(): void {
  try {
    window.localStorage.setItem(DISMISS_STORAGE_KEY, "1");
  } catch {}
}

function readSnoozed(): boolean {
  try {
    return window.sessionStorage.getItem(SNOOZE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSnoozed(): void {
  try {
    window.sessionStorage.setItem(SNOOZE_STORAGE_KEY, "1");
  } catch {}
}

function clearSnoozed(): void {
  try {
    window.sessionStorage.removeItem(SNOOZE_STORAGE_KEY);
  } catch {}
}

function isCloudSignedIn(account: CloudAccountState | null): boolean {
  return Boolean(account && (account.status === "connected" || account.status === "unavailable"));
}

type SetupStep = 1 | 2 | 3;

function stepForStatus(status: TailscaleSetupStatus | null): SetupStep {
  if (!status || status.state === "not-installed") return 1;
  if (status.state === "ready") return 3;
  return 2;
}

/**
 * Post-sign-in cross-device setup popup for local desktop installs.
 * Appears automatically after sign-in (or on reload while already signed in) when Tailscale is not yet ready,
 * guiding one-click installation, sign-in, peer discovery, and sharing this computer.
 */
export function CrossDeviceSetupPopup({ viewer }: { viewer: WelcomeViewer | null }) {
  const { config, welcomeOpen, tourOpen, appSettingsOpen, pluginsOpen, cloudAdd } = useStoreSelector(
    (s) => ({
      config: s.config,
      welcomeOpen: s.welcomeOpen,
      tourOpen: s.tourOpen,
      appSettingsOpen: s.appSettingsOpen,
      pluginsOpen: s.pluginsOpen,
      cloudAdd: Boolean(s.cloudAdd),
    }),
    sameFields,
  );
  const dispatch = useStoreDispatch();

  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const local = typeof window !== "undefined" && localDesktopPage();
  const setupBridge = typeof window !== "undefined" ? window.ogb?.tailscaleSetup : undefined;
  const cloudAccount = typeof window !== "undefined" ? window.ogb?.cloudAccount : undefined;
  const companionAccount = typeof window !== "undefined" ? window.ogb?.companionAccount : undefined;

  const eligible = local && !remoteClient && Boolean(setupBridge);

  const [cloudSignedIn, setCloudSignedIn] = useState(false);
  const [companionSignedIn, setCompanionSignedIn] = useState(false);
  const [accountLoaded, setAccountLoaded] = useState(() => !cloudAccount && !companionAccount);
  const [open, setOpen] = useState(false);
  const [tailscaleStatus, setTailscaleStatus] = useState<TailscaleSetupStatus | null>(null);
  const [snoozed, setSnoozed] = useState(() => readSnoozed());
  const [dismissedLocal, setDismissedLocal] = useState(() => readDismissed());
  const [signedInThisLaunch, setSignedInThisLaunch] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);

  const wasSignedInRef = useRef<boolean | null>(null);
  const checkedSessionRef = useRef(false);

  const profileSignedIn = Boolean(config?.profile?.email?.trim());
  const signedIn = cloudSignedIn || companionSignedIn || profileSignedIn;
  const permanentlyDismissed =
    dismissedLocal || Boolean(config?.onboarding?.hintsSeen?.includes(CROSS_DEVICE_SETUP_DISMISSED));

  const firstRunDue =
    Boolean(viewer) &&
    welcomeDue(config, {
      remoteClient,
      legacyDone: emailGateDone(),
      hosted: viewer?.hosted,
      canSave: viewer?.canSave,
      cloudHome: viewer?.cloudHome,
    });
  const mausBotDue = useMausBotWelcomeDue(viewer).due;
  const watchOtherDialog = eligible && signedIn && !permanentlyDismissed && !snoozed && !open;
  const otherDialogBlocked = useOtherDialogOpen(watchOtherDialog, true);
  // Auto-on-reload yields to MausBot's first-launch card, launch notices, and a launch whose welcome just finished.
  // An explicit sign-in transition during this session still surfaces setup as soon as blocking dialogs close.
  const launchBlocked =
    !open &&
    (otherDialogBlocked ||
      mausBotDue ||
      (!signedInThisLaunch && (welcomeFinishedThisLaunch() || launchDialogShown() !== null)));
  const suppressed =
    !eligible ||
    !config ||
    (!manualOpen &&
      (welcomeOpen ||
        tourOpen ||
        firstRunDue ||
        appSettingsOpen ||
        pluginsOpen ||
        cloudAdd ||
        launchBlocked));

  const permanentlyDismissedRef = useRef(permanentlyDismissed);
  permanentlyDismissedRef.current = permanentlyDismissed;

  useEffect(() => {
    if (!eligible) return;
    let alive = true;
    const onManualOpen = (event: Event) => {
      const onlyIfNeeded = (event as CustomEvent<OpenCrossDeviceSetupOptions | undefined>).detail?.onlyIfNeeded === true;
      if (onlyIfNeeded) {
        if (permanentlyDismissedRef.current) return;
        clearSnoozed();
        setSnoozed(false);
        void setupBridge?.status().then((next) => {
          if (!alive) return;
          setTailscaleStatus(next);
          if (next.state !== "ready") {
            markLaunchDialog("notices");
            setManualOpen(true);
            setOpen(true);
          }
        }).catch(() => {});
        return;
      }
      clearSnoozed();
      setSnoozed(false);
      setManualOpen(true);
      setOpen(true);
      void setupBridge?.status().then((next) => {
        if (alive) setTailscaleStatus(next);
      }).catch(() => {});
    };
    window.addEventListener(CROSS_DEVICE_SETUP_OPEN_EVENT, onManualOpen);
    return () => {
      alive = false;
      window.removeEventListener(CROSS_DEVICE_SETUP_OPEN_EVENT, onManualOpen);
    };
  }, [eligible, setupBridge]);

  useEffect(() => {
    if (!eligible) return;
    let alive = true;
    let pending = Number(Boolean(cloudAccount)) + Number(Boolean(companionAccount));
    if (pending === 0) {
      setAccountLoaded(true);
      return;
    }
    const markDone = () => {
      pending -= 1;
      if (alive && pending <= 0) setAccountLoaded(true);
    };
    let unsubscribeCloud: (() => void) | undefined;
    if (cloudAccount) {
      unsubscribeCloud = cloudAccount.onState?.((next) => {
        if (alive) setCloudSignedIn(isCloudSignedIn(next));
      });
      void cloudAccount.state().then((next) => {
        if (alive) setCloudSignedIn(isCloudSignedIn(next));
      }).catch(() => {}).finally(markDone);
    }
    if (companionAccount) {
      void companionAccount.state().then((next) => {
        if (alive) setCompanionSignedIn(next?.status === "ready");
      }).catch(() => {}).finally(markDone);
    }
    return () => {
      alive = false;
      unsubscribeCloud?.();
    };
  }, [eligible, cloudAccount, companionAccount]);

  useEffect(() => {
    if (!eligible || !accountLoaded || !config) return;
    const previous = wasSignedInRef.current;
    wasSignedInRef.current = signedIn;
    if (!signedIn) {
      checkedSessionRef.current = false;
      setSignedInThisLaunch(false);
      if (!manualOpen) setOpen(false);
      return;
    }
    const justSignedIn = previous === false;
    if (justSignedIn) {
      clearSnoozed();
      setSnoozed(false);
      setSignedInThisLaunch(true);
      checkedSessionRef.current = false;
    }
    const postSignIn = justSignedIn || signedInThisLaunch;
    const blockedNow = postSignIn
      ? !eligible || !config || welcomeOpen || tourOpen || firstRunDue || mausBotDue || otherDialogBlocked
      : suppressed;
    if (permanentlyDismissed || (snoozed && !justSignedIn) || blockedNow || open || checkedSessionRef.current) {
      return;
    }
    let alive = true;
    void setupBridge?.status().then((next) => {
      if (!alive) return;
      checkedSessionRef.current = true;
      setTailscaleStatus(next);
      if (next.state !== "ready") {
        // Claim the launch-dialog slot so MausBotWelcome / AppNotices cannot stack over an open setup modal.
        markLaunchDialog("notices");
        if (postSignIn && appSettingsOpen) setManualOpen(true);
        setOpen(true);
      }
    }).catch(() => {
      // Transient IPC/status error: leave checkedSessionRef false so a later state transition can retry.
    });
    return () => {
      alive = false;
    };
  }, [eligible, accountLoaded, config, signedIn, signedInThisLaunch, manualOpen, permanentlyDismissed, snoozed, suppressed, open, setupBridge, welcomeOpen, tourOpen, firstRunDue, mausBotDue, otherDialogBlocked, appSettingsOpen]);

  const handleSnooze = useCallback(() => {
    writeSnoozed();
    setSnoozed(true);
    setManualOpen(false);
    setOpen(false);
  }, []);

  const handleDismissForever = useCallback(() => {
    writeDismissed();
    setDismissedLocal(true);
    setManualOpen(false);
    setOpen(false);
    const existing = config?.onboarding?.hintsSeen ?? [];
    if (!existing.includes(CROSS_DEVICE_SETUP_DISMISSED)) {
      const hintsSeen = [...existing, CROSS_DEVICE_SETUP_DISMISSED];
      void api("/api/config", { method: "PUT", body: JSON.stringify({ onboarding: { hintsSeen } }) })
        .then((updated) => dispatch({ type: "configStatus", config: updated }))
        .catch(() => {});
    }
  }, [config?.onboarding?.hintsSeen, dispatch]);

  if (!open || suppressed) return null;

  return (
    <CrossDeviceSetupDialog
      initialStatus={tailscaleStatus}
      onClose={handleSnooze}
      onDismissForever={handleDismissForever}
    />
  );
}

function CrossDeviceSetupDialog({
  initialStatus,
  onClose,
  onDismissForever,
}: {
  initialStatus: TailscaleSetupStatus | null;
  onClose: () => void;
  onDismissForever: () => void;
}) {
  const workspaces = typeof window !== "undefined" ? window.ogb?.workspaces : undefined;
  const companion = typeof window !== "undefined"
    ? (window.ogb as { companion?: CompanionBridge } | undefined)?.companion
    : undefined;

  const [status, setStatus] = useState<TailscaleSetupStatus | null>(initialStatus);
  useEffect(() => {
    if (initialStatus) setStatus(initialStatus);
  }, [initialStatus]);
  const [peers, setPeers] = useState<DiscoveredTailnetPeer[]>([]);
  const [scanning, setScanning] = useState(false);
  const [selectedPeer, setSelectedPeer] = useState<DiscoveredTailnetPeer | null>(null);
  const [pairCode, setPairCode] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [shareOn, setShareOn] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const pairInputRef = useRef<HTMLInputElement>(null);
  const scanGenerationRef = useRef(0);

  useModalDialog(dialogRef, onClose);

  const currentStep = stepForStatus(status);
  const ready = currentStep === 3;

  const scanPeers = useCallback((force: boolean) => {
    const ws = typeof window !== "undefined" ? window.ogb?.workspaces : undefined;
    if (typeof ws?.tailnetPeers !== "function") {
      setPeers([]);
      return;
    }
    const gen = ++scanGenerationRef.current;
    setScanning(true);
    void ws.tailnetPeers(force)
      .then((snapshot) => {
        if (scanGenerationRef.current !== gen) return;
        setPeers(Array.isArray(snapshot?.peers) ? snapshot.peers : []);
      })
      .catch(() => {
        if (scanGenerationRef.current !== gen) return;
        setPeers([]);
      })
      .finally(() => {
        if (scanGenerationRef.current === gen) setScanning(false);
      });
  }, []);

  useEffect(() => {
    if (!ready) return;
    scanPeers(true);
    void window.ogb?.tailnetSync?.refresh?.().catch(() => {});
    if (typeof companion?.state !== "function") return;
    let alive = true;
    void companion.state().then((state) => {
      if (!alive) return;
      const tailscaleRoute = state?.routes?.tailscale;
      const alreadyOn = tailscaleRoute?.computers === true;
      const optedOut = tailscaleRoute?.computersOptOut === true;
      setShareOn(alreadyOn);
      if (!alreadyOn && !optedOut && typeof companion?.setTailscaleComputers === "function") {
        void companion.setTailscaleComputers(true).then((updated) => {
          if (alive) setShareOn(updated?.routes?.tailscale?.computers === true);
        }).catch(() => {});
      }
    }).catch(() => {});
    return () => {
      alive = false;
    };
  }, [ready, scanPeers, companion]);

  const handleToggleShare = async () => {
    if (shareBusy || typeof companion?.setTailscaleComputers !== "function") return;
    setShareBusy(true);
    try {
      const updated = await companion.setTailscaleComputers(!shareOn);
      setShareOn(updated?.routes?.tailscale?.computers === true);
    } catch {
      // Leave switch unchanged if share could not toggle yet.
    } finally {
      setShareBusy(false);
    }
  };

  const handleConnectPeer = async () => {
    if (!selectedPeer || !pairCode.trim() || connectBusy || typeof workspaces?.add !== "function") return;
    setConnectBusy(true);
    setConnectError(null);
    try {
      const result = await workspaces.add("link", selectedPeer.origin, pairCode.trim());
      if (result && typeof result === "object" && result.outcome === "problem") {
        setConnectError(t("crossDevicePopup.connectFailed"));
        return;
      }
      if (result !== false) {
        onClose();
      }
    } catch {
      setConnectError(t("crossDevicePopup.connectFailed"));
    } finally {
      setConnectBusy(false);
    }
  };

  const steps: Array<{ step: SetupStep; label: string }> = [
    { step: 1, label: t("crossDevicePopup.stepInstall") },
    { step: 2, label: t("crossDevicePopup.stepSignIn") },
    { step: 3, label: t("crossDevicePopup.stepSync") },
  ];

  return createPortal(
    <div
      data-cross-device-popup-backdrop=""
      className="ui-scrim fixed inset-0 z-[70] flex items-center justify-center p-4 motion-reduce:animate-none"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="cross-device-setup-title"
        aria-describedby="cross-device-setup-desc"
        data-cross-device-popup={String(currentStep)}
        className="ui-modal animate-pop-in relative flex max-h-[calc(100vh-32px)] w-[min(520px,calc(100vw-32px))] flex-col overflow-hidden text-ink motion-reduce:animate-none"
      >
        <div className="flex items-start justify-between gap-3 px-6 pt-5">
          <div className="min-w-0">
            <h2
              id="cross-device-setup-title"
              className="text-[17px] font-semibold leading-6 tracking-[-0.01em] text-ink"
            >
              {t("crossDevicePopup.title")}
            </h2>
            <p id="cross-device-setup-desc" className="mt-1 text-[13px] leading-[18px] text-ink-secondary">
              {t("crossDevicePopup.subtitle", { app: productName() })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="ui-icon-button shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        <ol
          aria-label={t("crossDevicePopup.stepsLabel")}
          className="mt-4 grid grid-cols-3 gap-2 px-6"
        >
          {steps.map(({ step, label }) => {
            const done = step < currentStep;
            const active = step === currentStep;
            return (
              <li
                key={step}
                data-cross-device-step={String(step)}
                data-step-state={done ? "done" : active ? "active" : "upcoming"}
                className={cn(
                  "flex items-center gap-2 rounded-xl border px-2.5 py-2 text-[12px]",
                  active
                    ? "border-accent/50 bg-raised text-ink"
                    : done
                      ? "border-hairline/70 bg-card text-ink-secondary"
                      : "border-hairline/40 bg-card/50 text-ink-tertiary",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold",
                    done
                      ? "bg-success/15 text-success"
                      : active
                        ? "bg-accent text-on-accent"
                        : "bg-inset text-ink-tertiary",
                  )}
                >
                  {done ? <Check size={12} strokeWidth={2.5} /> : step}
                </span>
                <span className="min-w-0 truncate font-medium">{label}</span>
              </li>
            );
          })}
        </ol>

        <div className="mt-4 flex flex-1 flex-col gap-3 overflow-y-auto px-6 pb-2">
          {!ready ? (
            <TailscaleSetupCard
              mode="client"
              onStatusChange={setStatus}
              onReady={(readyStatus) => setStatus(readyStatus)}
            />
          ) : (
            <>
              <div
                data-cross-device-ready=""
                role="status"
                className="flex items-center gap-2 rounded-xl border border-hairline/70 bg-card px-3.5 py-2.5 text-[13px] text-ink"
              >
                <span
                  aria-hidden="true"
                  className="grid size-5 shrink-0 place-items-center rounded-full bg-success/15 text-success"
                >
                  <Check size={12} strokeWidth={2.5} />
                </span>
                <span className="min-w-0 truncate">
                  {status?.name
                    ? t("crossDevicePopup.tailscaleReadyAs", { name: status.name })
                    : t("crossDevicePopup.tailscaleReady")}
                </span>
              </div>

              <div data-cross-device-peers="" className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-ink-tertiary">
                    {t("crossDevicePopup.foundHeading")}
                  </span>
                  <button
                    type="button"
                    data-cross-device-refresh=""
                    disabled={scanning || connectBusy}
                    onClick={() => scanPeers(true)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-ink-secondary transition-colors motion-reduce:transition-none hover:bg-ink/[0.06] hover:text-ink disabled:opacity-50"
                  >
                    <RefreshCw
                      size={12}
                      className={cn(scanning && "animate-spin motion-reduce:animate-none")}
                      aria-hidden="true"
                    />
                    {t("connect.tailnet.refresh")}
                  </button>
                </div>

                {scanning && peers.length === 0 ? (
                  <p className="inline-flex items-center gap-2 rounded-xl border border-hairline/70 bg-card px-3.5 py-3 text-[13px] text-ink-secondary">
                    <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    {t("connect.tailnet.scanning")}
                  </p>
                ) : peers.length === 0 ? (
                  <p data-cross-device-empty="" className="rounded-xl border border-hairline/70 bg-card px-3.5 py-3 text-[13px] leading-[18px] text-ink-secondary">
                    {t("crossDevicePopup.noneFound", { app: productName() })}
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {peers.map((peer) => {
                      const selected = selectedPeer?.dnsName === peer.dnsName;
                      if (peer.status === "unshared") {
                        return (
                          <div
                            key={peer.dnsName}
                            data-cross-device-peer={peer.dnsName}
                            data-peer-status="unshared"
                            className="flex items-center gap-2.5 rounded-xl border border-hairline/70 bg-card/60 px-3 py-2"
                          >
                            <Laptop size={15} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-medium text-ink" title={peer.label}>{peer.label}</p>
                              <p className="truncate text-[12px] text-ink-tertiary">{t("connect.tailnet.unshared")}</p>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <button
                          key={peer.dnsName}
                          type="button"
                          data-cross-device-peer={peer.dnsName}
                          data-peer-status="ready"
                          disabled={connectBusy}
                          onClick={() => {
                            setSelectedPeer(peer);
                            setConnectError(null);
                            window.setTimeout(() => pairInputRef.current?.focus(), 0);
                          }}
                          className={cn(
                            "flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-start transition-colors motion-reduce:transition-none disabled:opacity-50",
                            selected
                              ? "border-accent/60 bg-raised"
                              : "border-hairline bg-card hover:bg-ink/[0.06] active:bg-ink/[0.08]",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <Laptop size={15} className="shrink-0 text-ink-secondary" aria-hidden="true" />
                            <span className="min-w-0">
                              <span className="block truncate text-[13px] font-medium text-ink" title={peer.label}>{peer.label}</span>
                              <span className="block truncate font-mono text-[12px] text-ink-tertiary" title={peer.origin}>{peer.dnsName}</span>
                            </span>
                          </span>
                          <span className="shrink-0 text-[11px] text-ink-secondary">
                            {peer.https ? t("connect.found.https") : t("connect.found.tailscale")}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {selectedPeer && (
                  <div data-cross-device-pair-form="" className="mt-1 flex flex-col gap-2 rounded-xl border border-hairline bg-panel p-3">
                    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">
                      {t("crossDevicePopup.pairLabel", { name: selectedPeer.label })}
                      <input
                        ref={pairInputRef}
                        data-cross-device-pair-code=""
                        value={pairCode}
                        disabled={connectBusy}
                        onChange={(event) => {
                          setPairCode(event.target.value);
                          setConnectError(null);
                        }}
                        placeholder="7KQ2-M9XD-H4TP"
                        autoCapitalize="characters"
                        autoCorrect="off"
                        autoComplete="off"
                        spellCheck={false}
                        className="w-full rounded-lg border border-hairline bg-inset px-3 py-2 font-mono text-[13px] text-ink focus:border-focus focus:outline-none"
                      />
                    </label>
                    {connectError && (
                      <p role="alert" data-cross-device-connect-error="" className="text-[12px] text-danger">
                        {connectError}
                      </p>
                    )}
                    <button
                      type="button"
                      data-cross-device-connect=""
                      disabled={connectBusy || !pairCode.trim()}
                      onClick={() => void handleConnectPeer()}
                      className="ui-button ui-button-primary inline-flex w-full items-center justify-center gap-1.5"
                    >
                      {connectBusy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                      {t("connect.to", { name: selectedPeer.label })}
                    </button>
                  </div>
                )}
              </div>

              {typeof companion?.setTailscaleComputers === "function" && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline/70 bg-card px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-ink">{t("crossDevicePopup.shareThisTitle")}</p>
                    <p className="text-[12px] leading-4 text-ink-secondary">{t("crossDevicePopup.shareThisDetail")}</p>
                  </div>
                  <Switch
                    checked={shareOn}
                    disabled={shareBusy}
                    aria-label={t("crossDevicePopup.shareThisTitle")}
                    onClick={() => void handleToggleShare()}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between gap-3 border-t border-hairline/60 px-6 py-3.5">
          {!ready ? (
            <>
              <button
                type="button"
                data-cross-device-dismiss=""
                onClick={onDismissForever}
                className="text-[12px] text-ink-tertiary transition-colors hover:text-ink"
              >
                {t("crossDevicePopup.dontShowAgain")}
              </button>
              <button
                type="button"
                data-cross-device-not-now=""
                onClick={onClose}
                className="ui-button ui-button-sm"
              >
                {t("crossDevicePopup.notNow")}
              </button>
            </>
          ) : (
            <div className="flex w-full justify-end">
              <button
                type="button"
                data-cross-device-done=""
                onClick={onClose}
                className="ui-button ui-button-sm ui-button-primary"
              >
                {t("crossDevicePopup.done")}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
