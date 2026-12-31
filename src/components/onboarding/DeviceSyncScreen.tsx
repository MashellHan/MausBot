import { useEffect, useRef, useState } from "react";
import { Check, Laptop, Loader2, RefreshCw } from "lucide-react";
import type { CloudAccountState } from "../../../electron/cloud-account.mjs";
import type { DiscoveredTailnetPeer } from "../../../electron/tailnet-peers.mjs";
import type { TailscaleSetupStatus } from "../../../electron/tailscale-setup.mjs";
import type { CompanionBridge } from "@/lib/companion-types";
import { cn } from "@/lib/cn";
import { blockedProblem, startProblem, type CloudSignInPhase } from "@/lib/cloud-plan";
import { t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import { BackLink, FIELD, PRIMARY, PRIMARY_WIDE, QUIET, SCREEN, SHEET } from "../cloud-buy/parts";
import { codeDigits, SignInScreen } from "../cloud-buy/SignInScreen";
import { TailscaleSetupCard } from "../TailscaleSetupCard";
import { Switch } from "../SettingsPrimitives";

const EMAIL_STEP: CloudSignInPhase = { step: "email", intent: false, problem: null };

function isSignedIn(account: CloudAccountState | null): boolean {
  return Boolean(account && (account.status === "connected" || account.status === "unavailable"));
}

/**
 * First-run multi-device onboarding screen for returning users:
 * 1. Optional MausBot account sign-in (auto-advances to device sync immediately once signed in).
 * 2. Tailscale readiness (inline TailscaleSetupCard with 1-click install / open / sign-in)
 *    + live peer discovery + 1-click pairing code connect + optional share-this-computer toggle.
 */
export function DeviceSyncScreen({
  onBack,
  onContinueLocal,
  onConnected,
}: {
  onBack: () => void;
  onContinueLocal: () => void;
  onConnected: () => void;
}) {
  const cloudAccount = typeof window !== "undefined" ? window.ogb?.cloudAccount : undefined;
  const workspaces = typeof window !== "undefined" ? window.ogb?.workspaces : undefined;
  const companion = typeof window !== "undefined"
    ? (window.ogb as { companion?: CompanionBridge } | undefined)?.companion
    : undefined;

  const [account, setAccount] = useState<CloudAccountState | null>(null);
  const [accountReady, setAccountReady] = useState(() => !cloudAccount);
  const [phase, setPhase] = useState<CloudSignInPhase>(EMAIL_STEP);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [signInBusy, setSignInBusy] = useState(false);
  const [skippedAccount, setSkippedAccount] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const [tailnetPeers, setTailnetPeers] = useState<DiscoveredTailnetPeer[]>([]);
  const [tailnetReady, setTailnetReady] = useState<boolean | null>(null);
  const [tailnetScanning, setTailnetScanning] = useState(false);
  const [selectedPeer, setSelectedPeer] = useState<DiscoveredTailnetPeer | null>(null);
  const [pairCode, setPairCode] = useState("");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [shareThisDevice, setShareThisDevice] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const pairInputRef = useRef<HTMLInputElement>(null);
  const scanGenerationRef = useRef(0);

  const signedIn = isSignedIn(account);
  const showSyncStep = !cloudAccount || signedIn || skippedAccount;

  useEffect(() => {
    if (!cloudAccount) return;
    let alive = true;
    const accept = (next: CloudAccountState) => {
      if (!alive) return;
      setAccount(next);
      setAccountReady(true);
    };
    const unsubscribe = cloudAccount.onState?.(accept);
    void cloudAccount.state().then(accept).catch(() => {
      if (alive) setAccountReady(true);
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [cloudAccount]);

  const resendAt = phase.step === "code" ? phase.resendAt : 0;
  useEffect(() => {
    if (!resendAt) return;
    const current = Date.now();
    setNow(current);
    if (current >= resendAt) return;
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= resendAt) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendAt]);

  useEffect(() => {
    if (!showSyncStep || typeof companion?.state !== "function") return;
    let alive = true;
    void companion.state().then((state) => {
      if (alive) setShareThisDevice(state?.routes?.tailscale?.computers === true);
    }).catch(() => {});
    return () => { alive = false; };
  }, [showSyncStep, companion]);

  const scanPeers = (force: boolean) => {
    const ws = typeof window !== "undefined" ? window.ogb?.workspaces : undefined;
    if (typeof ws?.tailnetPeers !== "function") {
      setTailnetReady(false);
      setTailnetPeers([]);
      return;
    }
    const gen = ++scanGenerationRef.current;
    setTailnetScanning(true);
    void ws.tailnetPeers(force)
      .then((snapshot) => {
        if (scanGenerationRef.current !== gen) return;
        setTailnetPeers(Array.isArray(snapshot?.peers) ? snapshot.peers : []);
        setTailnetReady(snapshot?.tailnetReady === true);
      })
      .catch(() => {
        if (scanGenerationRef.current !== gen) return;
        setTailnetPeers([]);
        setTailnetReady(false);
      })
      .finally(() => {
        if (scanGenerationRef.current === gen) setTailnetScanning(false);
      });
  };

  useEffect(() => {
    if (!showSyncStep) return;
    scanPeers(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSyncStep]);

  const sendCode = (target = email) => {
    if (signInBusy || !cloudAccount?.signInStart) return;
    setSignInBusy(true);
    void cloudAccount.signInStart(target)
      .then((result) => {
        if (result.outcome === "sent") {
          setPhase({
            step: "code",
            intent: false,
            email: result.email,
            resendAt: result.resendAt,
            problem: null,
            triesLeft: null,
            ...(result.signupOpen === false ? { signupOpen: false } : {}),
          });
          setCode("");
        } else {
          setPhase({
            step: "email",
            intent: false,
            ...startProblem(result),
          });
        }
      }, () => setPhase({ step: "email", intent: false, problem: "failed" }))
      .finally(() => setSignInBusy(false));
  };

  const verifyCode = (digits: string) => {
    if (!cloudAccount?.signInVerify || phase.step !== "code") return;
    const at = phase;
    setSignInBusy(true);
    void cloudAccount.signInVerify(digits)
      .then((result) => {
        if (result.outcome === "signed-in") {
          setPhase({ step: "done", intent: false });
          void cloudAccount.state().then(setAccount).catch(() => {});
        } else {
          setCode("");
          setPhase({
            ...at,
            problem: result.outcome === "blocked" ? blockedProblem(result) : result.outcome,
            triesLeft: result.outcome === "wrong-code" ? result.triesLeft : null,
          });
        }
      }, () => setPhase({ ...at, problem: "failed", triesLeft: null }))
      .finally(() => setSignInBusy(false));
  };

  const handleBrowserSignIn = () => {
    if (!cloudAccount?.begin || signInBusy) return;
    setSignInBusy(true);
    void cloudAccount.begin().then(setAccount).catch(() => {
      setPhase({ step: "email", intent: false, problem: "failed" });
    }).finally(() => setSignInBusy(false));
  };

    // Once Tailscale becomes ready, keep the sync list visible while re-scanning peers.
  const handleTailscaleReady = (_status: TailscaleSetupStatus) => {
    setTailnetReady(true);
    scanPeers(true);
  };

  const handleToggleShare = async () => {
    if (shareBusy || typeof companion?.setTailscaleComputers !== "function") return;
    const next = !shareThisDevice;
    setShareBusy(true);
    try {
      const updated = await companion.setTailscaleComputers(next);
      setShareThisDevice(updated?.routes?.tailscale?.computers === true);
    } catch {
      // Leave switch unchanged if host share cannot toggle yet.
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
        setConnectError(t("onboarding.devices.connectFailed"));
        return;
      }
      if (result !== false) {
        onConnected();
      }
    } catch {
      setConnectError(t("onboarding.devices.connectFailed"));
    } finally {
      setConnectBusy(false);
    }
  };

  const signedInEmail = account && "account" in account ? account.account?.email ?? null : null;

  return (
    <div
      data-welcome-devices={showSyncStep ? "sync" : "sign-in"}
      className="flex min-h-full w-full items-center justify-center p-6"
    >
      <div className={cn(SHEET, "animate-pop-in w-full max-w-[520px] shadow-2xl")}>
        {!accountReady ? (
          <div className={cn(SCREEN, "items-center py-10")}>
            <Loader2 size={18} className="animate-spin text-ink-secondary motion-reduce:animate-none" aria-hidden="true" />
          </div>
        ) : !showSyncStep ? (
          <div>
            <SignInScreen
              phase={phase}
              email={email}
              code={code}
              profileEmail={null}
              busy={signInBusy}
              now={now}
              onBack={onBack}
              onEmail={(value) => {
                setEmail(value);
                if (phase.step === "email" && phase.problem === "check-email") setPhase(EMAIL_STEP);
              }}
              onSend={() => void sendCode()}
              onSuggestion={(suggested) => {
                setEmail(suggested);
                void sendCode(suggested);
              }}
              onChangeEmail={() => {
                setPhase(EMAIL_STEP);
                void cloudAccount?.signInCancel?.().catch(() => {});
              }}
              onCode={(value) => {
                const digits = codeDigits(value);
                setCode(digits);
                if (digits.length === 8 && !signInBusy) verifyCode(digits);
              }}
              onResend={() => void sendCode()}
              onBrowser={handleBrowserSignIn}
            />
            <div className="flex items-center justify-between gap-3 border-t border-hairline/60 px-6 py-3.5">
              <button
                type="button"
                data-devices-skip-signin
                onClick={() => setSkippedAccount(true)}
                className="text-[13px] font-medium text-ink-secondary transition-colors hover:text-ink"
              >
                {t("onboarding.devices.skipSignIn")}
              </button>
              <button
                type="button"
                data-devices-local-instead
                onClick={onContinueLocal}
                className="text-[13px] text-ink-tertiary transition-colors hover:text-ink"
              >
                {t("onboarding.devices.startFresh")}
              </button>
            </div>
          </div>
        ) : (
          <div className={SCREEN}>
            <div className="flex flex-col gap-3">
              <BackLink label={t("onboarding.back")} onClick={onBack} />
              <div className="flex flex-col gap-1">
                <h2
                  id="welcome-title"
                  className="text-[17px] font-semibold leading-6 tracking-[-0.01em] text-ink"
                >
                  {t("onboarding.devices.title")}
                </h2>
                <p className="text-[13px] leading-[18px] text-ink-secondary">
                  {t("onboarding.devices.subtitle", { app: productName() })}
                </p>
              </div>
            </div>

            {signedIn && (
              <div
                data-devices-signed-in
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
                  {signedInEmail
                    ? t("onboarding.devices.signedInAs", { email: signedInEmail })
                    : t("onboarding.devices.signedIn")}
                </span>
              </div>
            )}

            {tailnetReady === false && (
              <TailscaleSetupCard mode="client" onReady={handleTailscaleReady} />
            )}

            {tailnetReady !== false && (
              <div data-devices-peers className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-medium text-ink-tertiary">
                    {t("onboarding.devices.foundHeading")}
                  </span>
                  <button
                    type="button"
                    data-devices-refresh
                    disabled={tailnetScanning || connectBusy}
                    onClick={() => scanPeers(true)}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-medium text-ink-secondary transition-colors motion-reduce:transition-none hover:bg-ink/[0.06] hover:text-ink disabled:opacity-50"
                  >
                    <RefreshCw
                      size={12}
                      className={cn(tailnetScanning && "animate-spin motion-reduce:animate-none")}
                      aria-hidden="true"
                    />
                    {t("connect.tailnet.refresh")}
                  </button>
                </div>

                {tailnetScanning && tailnetPeers.length === 0 ? (
                  <p className="inline-flex items-center gap-2 rounded-xl border border-hairline/70 bg-card px-3.5 py-3 text-[13px] text-ink-secondary">
                    <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    {t("connect.tailnet.scanning")}
                  </p>
                ) : tailnetPeers.length === 0 ? (
                  <p data-devices-empty className="rounded-xl border border-hairline/70 bg-card px-3.5 py-3 text-[13px] leading-[18px] text-ink-secondary">
                    {t("onboarding.devices.noneFound", { app: productName() })}
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {tailnetPeers.map((peer) => {
                      const selected = selectedPeer?.dnsName === peer.dnsName;
                      if (peer.status === "unshared") {
                        return (
                          <div
                            key={peer.dnsName}
                            data-devices-peer={peer.dnsName}
                            data-devices-peer-status="unshared"
                            className="flex items-center justify-between gap-3 rounded-xl border border-hairline/70 bg-card/60 px-3 py-2"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <Laptop size={15} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
                              <div className="min-w-0">
                                <p className="truncate text-[13px] font-medium text-ink" title={peer.label}>{peer.label}</p>
                                <p className="truncate text-[12px] text-ink-tertiary">{t("connect.tailnet.unshared")}</p>
                              </div>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <button
                          key={peer.dnsName}
                          type="button"
                          data-devices-peer={peer.dnsName}
                          data-devices-peer-status="ready"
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
                  <div data-devices-pair-form className="mt-1 flex flex-col gap-2 rounded-xl border border-hairline bg-panel p-3">
                    <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">
                      {t("onboarding.devices.pairLabel", { name: selectedPeer.label })}
                      <input
                        ref={pairInputRef}
                        data-devices-pair-code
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
                        className={cn(FIELD, "font-mono")}
                      />
                    </label>
                    {connectError && (
                      <p role="alert" data-devices-connect-error className="text-[12px] text-danger">
                        {connectError}
                      </p>
                    )}
                    <button
                      type="button"
                      data-devices-connect
                      disabled={connectBusy || !pairCode.trim()}
                      onClick={() => void handleConnectPeer()}
                      className={cn(PRIMARY_WIDE, "inline-flex items-center justify-center gap-1.5")}
                    >
                      {connectBusy && <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                      {t("connect.to", { name: selectedPeer.label })}
                    </button>
                  </div>
                )}
              </div>
            )}

            {tailnetReady === true && typeof companion?.setTailscaleComputers === "function" && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline/70 bg-card px-3.5 py-2.5">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium text-ink">{t("onboarding.devices.shareThisTitle")}</p>
                  <p className="text-[12px] leading-4 text-ink-secondary">{t("onboarding.devices.shareThisDetail")}</p>
                </div>
                <Switch
                  checked={shareThisDevice}
                  disabled={shareBusy}
                  aria-label={t("onboarding.devices.shareThisTitle")}
                  onClick={() => void handleToggleShare()}
                />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-devices-continue-local
                onClick={onContinueLocal}
                className={QUIET}
              >
                {t("onboarding.devices.continueLocal")}
              </button>
              {!signedIn && cloudAccount && (
                <button
                  type="button"
                  data-devices-sign-in-link
                  onClick={() => setSkippedAccount(false)}
                  className={PRIMARY}
                >
                  {t("settings.account.signIn")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
