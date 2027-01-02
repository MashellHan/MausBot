import { lazy, Suspense, useEffect, useState } from "react";
import { productName } from "../lib/brand";
import { canUseClipboardPaste, extractPairCandidateFromClipboard } from "./pair-clipboard";

const LazyDesktopWorkspaceSwitcher = lazy(() =>
  import("../components/DesktopWorkspaceSwitcher").then((mod) => ({ default: mod.DesktopWorkspaceSwitcher })),
);

function ClipboardPasteIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 14h10" />
      <path d="M16 4h2a2 2 0 0 1 2 2v1.344" />
      <path d="m17 18 4-4-4-4" />
      <path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 1.793-1.113" />
      <rect x="8" y="2" width="8" height="4" rx="1" />
    </svg>
  );
}

import {
  defaultDeviceLabel,
  isConnected,
  newAttemptId,
  pairWithCode,
  readSessionState,
  reasonWorthShowing,
  rememberedTeamSignIn,
  startEmailSignIn,
  verifyEmailSignIn,
  type EnvironmentDescriptor,
  type SessionState,
} from "../lib/session";
import { pairedDestination } from "../lib/paired-destination";
import { activatePwaPairing, clearPendingPwaPairHash, initPwaAuth, parsePwaPairHash, remoteFetch, type PwaAuthRecord } from "../lib/pwa-config";
import { requestWebPushPermissionOnGesture } from "../lib/web-push-gesture";
import { tryTailnetPeerReauth } from "../lib/session-ended";
import type { PwaPairingPayload } from "../../shared/pwa-bridge";
import { t } from "../lib/i18n";
import { formatPairingCode, PAIRING_INPUT_PROBLEM_KEY, readPairingInput } from "../../shared/pairing-code";
import { isLoopbackHost, isPrivateHost } from "../../shared/private-host";

const input = "mt-1 min-h-11 md:min-h-9 w-full rounded-lg border border-hairline/50 bg-inset px-3.5 py-2.5 md:px-3 md:py-2 text-[16px] md:text-[14px] text-ink outline-none focus:border-accent-border";
const button = "mt-5 min-h-11 md:min-h-10 w-full rounded-lg bg-accent px-4 py-2.5 md:py-2 text-[15px] md:text-[14px] font-medium text-accent-ink disabled:opacity-50";
const fieldLabel = "mt-4 block text-[12px] font-medium text-ink-secondary";

/** Only the desktop app pairs from a link at once; a browser asks, so a sent link cannot sign it in unseen. */
export function pairsAutomatically(initialCode: string | null, desktop = typeof window !== "undefined" && Boolean(window.ogb?.workspaces)): boolean {
  return Boolean(initialCode) && desktop;
}

export function pairIntro({ mode, sent, refused = false, email, cloudHome, codeInTerminal = false }: { mode: "email" | "code" | null; sent: boolean; refused?: boolean; email: string; cloudHome: boolean; codeInTerminal?: boolean }): string {
  if (mode === "email" && refused) return t("phone.signIn.newestCode");
  if (mode === "email") return sent ? t("pair.intro.emailSent", { email }) : t("pair.intro.email");
  if (cloudHome) return t("pair.intro.cloud", { app: productName(), open: t("cloudHome.connect"), section: t("settings.section.cloudAccount") });
  return codeInTerminal ? t("pair.intro.terminal", { app: productName() }) : t("pair.intro.code");
}

export function parsePwaLinkInput(raw: string): ReturnType<typeof parsePwaPairHash> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("pair=")) {
    const normalized = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
    return /[#&]pair=/.test(normalized) ? parsePwaPairHash(normalized) : null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (/[#&]pair=/.test(parsed.hash)) return parsePwaPairHash(parsed.hash);
    } catch {
    }
  }
  return null;
}

/** The sentence for a wrong kind of code (an email's sign-in code, an old six-digit code, a script key), else null. */
export function codeProblem(code: string): string | null {
  const pwa = parsePwaLinkInput(code);
  if (pwa) return pwa.ok ? null : pwa.error;
  const read = readPairingInput(code);
  return read.kind === "wrong" && read.problem !== "notACode" ? t(PAIRING_INPUT_PROBLEM_KEY[read.problem]) : null;
}

export function codeReady(code: string): boolean {
  const pwa = parsePwaLinkInput(code);
  if (pwa) return pwa.ok;
  const kind = readPairingInput(code).kind;
  return kind === "code" || kind === "credential";
}

/** The phone app opens this server with the code already filled in. */
export function openInAppLink(origin: string, code: string): string {
  const read = readPairingInput(code);
  const filled = read.kind === "code" ? `&code=${encodeURIComponent(formatPairingCode(read.code))}` : "";
  return `openmausbot://pair?address=${encodeURIComponent(origin)}${filled}`;
}

/** What to do without a code: the command on a server the CLI runs; on one the desktop app runs, which refuses that command
 * (cli-pairing.ts desktopOwnedRefusal), a code from the app's Settings, or in the app's own window, whose Settings is the
 * page that won't open, quitting and reopening the app. Nothing on a Cloud, whose intro says where its codes come from. */
export function noCodeHint(environment: EnvironmentDescriptor | null, ownPage = typeof window !== "undefined" && window.ogb?.app?.ownPage === true): "command" | "app" | "reopen" | null {
  if (environment?.capabilities.cloudHome === true || environment?.capabilities.cloudTeam === true) return null;
  if (environment?.capabilities.selfUpdate !== "desktop-managed") return "command";
  return ownPage ? "reopen" : "app";
}

/** The command that makes a code on this server, as its own terminal takes it. Docker and Podman run it where the port is
 * known; elsewhere the page's port is likely the server's own on a private address. Behind a forward it is not, and
 * `pair` then finds the server its data folder names. */
export function makeCodeCommand(environment: EnvironmentDescriptor | null, where: { protocol: string; hostname: string; port?: string } | null): string {
  const install = environment?.capabilities.install as string | undefined;
  if (install === "docker") return "docker compose exec omb openmausbot pair";
  if (install === "podman-service") return "podman exec -it openmausbot openmausbot pair";
  const port = where?.protocol === "http:" && isPrivateHost(where.hostname) && where.port && where.port !== "8799" ? ` --port ${where.port}` : "";
  return `${install === "source" ? "pnpm omb" : "npx openmausbot"} pair${port}`;
}

/** The link opens the phone app, so only a phone or tablet is offered it. A tablet asking for desktop sites says
 * Macintosh (iPad) or Linux (Android) and is told apart by its touch screen. */
export function phoneBrowser(userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent, touchPoints = typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints ?? 0): boolean {
  return /iPhone|iPad|iPod|Android/.test(userAgent) || (/Macintosh|Linux/.test(userAgent) && touchPoints > 0);
}

/** Plain http to the open internet: the session cookie and every chat would cross it readable. */
export function unencryptedPublic(where: { protocol: string; hostname: string }): boolean {
  return where.protocol === "http:" && !isPrivateHost(where.hostname);
}

/** A team's Cloud: the person's team page on MausBot Cloud, as their signed-in session told this browser (never before
 * sign-in), where they open it again. Only an https page (or a loopback fixture's). */
export function teamPage(environment: EnvironmentDescriptor | null, remembered: string | null = rememberedTeamSignIn()): string | null {
  if (!environment?.capabilities.cloudTeam || typeof remembered !== "string") return null;
  try {
    const url = new URL(remembered);
    const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || loopback) && !url.username && !url.password && !url.hash ? url.href : null;
  } catch { return null; }
}

export function pairTitle(environment: EnvironmentDescriptor | null, mode: "email" | "code" | null): string {
  if (environment?.capabilities.cloudTeam) return environment.label;
  if (environment?.capabilities.cloudHome) return t("pair.myCloud");
  return t(mode === "email" ? "pair.signInTo" : "pair.connectTo", { name: environment?.label || t("pair.thisOpenMausBot", { app: productName() }) });
}

/** In the app, on a saved server's page (never this computer's own): the way back to This computer, else null. */
export function backToComputer(ogb: Window["ogb"] = typeof window === "undefined" ? undefined : window.ogb): (() => Promise<unknown>) | null {
  const back = ogb?.workspaces?.thisComputer;
  return ogb?.app?.ownPage === false && typeof back === "function" ? back : null;
}

/** A team's page whose session ended because its person is no longer in the team: one sentence, nothing that can't work. */
export function TeamLeftPage({ team }: { team: string | null }) {
  return <main data-team-left className="flex min-h-screen items-center justify-center bg-app px-6 text-ink">
    <p role="status" className="max-w-[420px] text-[16px]">{t("homeLine.left", { name: team ?? t("pair.thisOpenMausBot", { app: productName() }) })}</p>
  </main>;
}

export interface PendingPwaReplace {
  existing: PwaAuthRecord;
  payload: PwaPairingPayload;
}

const soon = <T,>(answer: Promise<T>): Promise<T | null> =>
  Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500))]);

export function PairPage({
  initialCode,
  initialEmail = null,
  reason,
  reasonKey,
  pendingPwaReplace,
  storageRetry = false,
}: {
  initialCode: string | null;
  initialEmail?: string | null;
  reason?: string;
  reasonKey?: string;
  pendingPwaReplace?: PendingPwaReplace;
  storageRetry?: boolean;
}) {
  const [code, setCode] = useState(initialCode ?? "");
  const [label, setLabel] = useState(defaultDeviceLabel());
  const [environment, setEnvironment] = useState<EnvironmentDescriptor | null>(null);
  // False until the server has said what it is, or has not answered in time: until then the title and the form are kept
  // out of sight, so the form that opens is the one that stays.
  const [placeKnown, setPlaceKnown] = useState(false);
  const [session, setSession] = useState<SessionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState(() => newAttemptId());
  // The form the person chose, once they have; else the one the place offers first.
  const [picked, setPicked] = useState<"email" | "code" | null>(initialEmail && !initialCode ? "email" : null);
  const [email, setEmail] = useState(initialEmail ?? "");
  const [otp, setOtp] = useState("");
  const [codeStep, setCodeStep] = useState(false);
  const [asked, setAsked] = useState<"sent" | "refused" | null>(null);
  const [opening, setOpening] = useState(() => !pendingPwaReplace && pairsAutomatically(initialCode));
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const clipboardAvailable = canUseClipboardPaste();

  useEffect(() => {
    if (!opening || !initialCode) return;
    let active = true;
    void pairWithCode({ code: initialCode, label, attemptId }).then((result) => {
      if (!active) return;
      if (result.ok) { location.replace(pairedDestination(location.search)); return; }
      setOpening(false);
      setError(result.error);
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (pendingPwaReplace || opening || initialCode || initialEmail) return;
    let active = true;
    void (async () => {
      if (!await tryTailnetPeerReauth()) return;
      if (!active) return;
      const state = await readSessionState();
      if (!active || state.kind !== "session") return;
      location.replace(pairedDestination(location.search));
    })();
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!storageRetry || pendingPwaReplace || opening || initialCode || initialEmail) return;
    let active = true;
    let checking = false;
    let rerunRequested = false;
    const recheck = () => {
      if (!active) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (checking) {
        rerunRequested = true;
        return;
      }
      checking = true;
      rerunRequested = false;
      void initPwaAuth()
        .then((auth) => {
          if (!active || !auth) return;
          location.replace(pairedDestination(location.search));
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false;
          if (active && rerunRequested) {
            rerunRequested = false;
            recheck();
          }
        });
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") recheck();
    };
    const onPageShow = () => { recheck(); };
    const onFocus = () => { recheck(); };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("focus", onFocus);
    }
    return () => {
      active = false;
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("focus", onFocus);
      }
    };
  }, [storageRetry, pendingPwaReplace, opening, initialCode, initialEmail]);

  useEffect(() => {
    if (pendingPwaReplace) return;
    let active = true;
    void soon(remoteFetch("/.well-known/openmausbot/environment")
      .then((r) => (r.ok ? r.json() as Promise<EnvironmentDescriptor> : null))
      .catch(() => null))
      .then((description) => {
        if (!active) return;
        setEnvironment(description);
        setPlaceKnown(true);
      });
    void readSessionState().then((value) => { if (active) setSession(value); });
    return () => { active = false; };
  }, [pendingPwaReplace]);

  const connected = isConnected(session);
  const ownPage = typeof window !== "undefined" && window.ogb?.app?.ownPage === true;
  const emailOffered = environment?.capabilities.emailSignIn === true;
  // A server that lets people in by email opens on that, and offers no code form beside it: a visitor can hold no pairing
  // code, which only the server's own command makes, and that command's link still opens the code form. The app's own
  // page, and a link that carries a code, open on the code.
  const emailFirst = emailOffered && !ownPage;
  const mode = picked ?? (initialCode || !emailFirst ? "code" : "email");
  const cloudHome = environment?.capabilities.cloudHome === true;
  const hint = noCodeHint(environment, ownPage);
  const problem = codeProblem(code);
  const where = typeof location !== "undefined" && typeof location.protocol === "string" ? location : null;
  const back = backToComputer();

  async function confirmPwaReplace(e: React.FormEvent) {
    e.preventDefault();
    if (!pendingPwaReplace) return;
    requestWebPushPermissionOnGesture();
    setBusy(true);
    setError(null);
    const result = await activatePwaPairing(pendingPwaReplace.payload, { deviceName: label });
    setBusy(false);
    if (result.ok) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setError(result.error);
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    clearPendingPwaPairHash();
    const pwa = parsePwaLinkInput(code);
    if (pwa?.ok) requestWebPushPermissionOnGesture();
    setBusy(true);
    setError(null);
    const result = pwa?.ok
      ? await activatePwaPairing(pwa.payload, { deviceName: label })
      : await pairWithCode({ code, label, attemptId });
    setBusy(false);
    if (result.ok) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setError(result.error);
  }

  async function submitEmail(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const result = codeStep ? await verifyEmailSignIn({ email, code: otp, label }) : await startEmailSignIn(email);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      if (!codeStep) setAsked(result.limited ? asked ?? "refused" : null);
      if (result.limited) setCodeStep(true);
      return;
    }
    if (codeStep) {
      location.replace(pairedDestination(location.search));
      return;
    }
    setAsked("sent");
    setCodeStep(true);
  }

  function switchMode(next: "email" | "code") {
    setPicked(next);
    setError(null);
    setPasteNotice(null);
  }

  async function pasteFromClipboard() {
    setPasteNotice(null);
    setError(null);
    try {
      const text = await navigator.clipboard.readText();
      const match = extractPairCandidateFromClipboard(text);
      if (match) {
        setCode(match.value);
        setAttemptId(newAttemptId());
        return;
      }
      if (text.trim()) {
        setCode(text.trim());
        setAttemptId(newAttemptId());
      } else {
        setPasteNotice(t("pair.intro.code"));
      }
    } catch {
      setPasteNotice(t("common.tryAgain"));
    }
  }

  const showDesktopSwitcher = typeof window !== "undefined" && Boolean(window.ogb?.workspaces);

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-app px-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-ink">
      {showDesktopSwitcher ? (
        <div className="absolute left-3 top-[max(1rem,env(safe-area-inset-top))] max-w-[280px]">
          <Suspense fallback={null}><LazyDesktopWorkspaceSwitcher /></Suspense>
        </div>
      ) : null}
      <div className="w-full max-w-[420px] rounded-2xl border border-hairline/50 bg-card p-6 max-md:p-5 shadow-sm">
        {where && unencryptedPublic(where) ? <p role="alert" className="mb-4 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-[13px] text-warning">{t("pair.notEncrypted")}</p> : null}
        {pendingPwaReplace ? (
          <form onSubmit={confirmPwaReplace}>
            <h1 className="text-[20px] font-semibold">{t("pair.replacePwa.title")}</h1>
            <p className="mt-1.5 text-[14px] leading-relaxed text-ink-secondary">
              {t("pair.replacePwa.body", { name: pendingPwaReplace.existing.serverName || pendingPwaReplace.existing.relayUrl })}
            </p>
            <label className={fieldLabel} htmlFor="pair-replace-label">
              {t("pair.deviceLabel")}
            </label>
            <input id="pair-replace-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy} className={button}>
              {t(busy ? "pair.connecting" : "pair.replacePwa.confirm")}
            </button>
            <a href="/" onClick={() => clearPendingPwaPairHash()} className="mt-3 block w-full text-center text-[13px] text-ink-secondary underline">
              {t("common.cancel")}
            </a>
          </form>
        ) : <>
        {opening ? (
          <p role="status" className="text-[20px] font-semibold">{cloudHome ? t("pair.openingCloud") : t("pair.connectingTo", { name: environment?.label || t("pair.thisOpenMausBot", { app: productName() }) })}</p>
        ) : <div className={placeKnown ? undefined : "invisible"}>
        <h1 className="text-[20px] font-semibold">{pairTitle(environment, mode)}</h1>
        <p className="mt-1.5 text-[14px] leading-relaxed text-ink-secondary">
          {environment?.platform && !cloudHome ? `${t("pair.version", { version: environment.version, platform: environment.platform })} ` : ""}
          {pairIntro({ mode, sent: codeStep, refused: codeStep && asked === "refused", email, cloudHome, codeInTerminal: environment?.capabilities.terminalStart === true && where !== null && isLoopbackHost(where.hostname) })}
        </p>
        {reasonWorthShowing(reason, reasonKey) && !connected ? <p className="mt-3 text-[13px] text-ink-secondary">{reasonWorthShowing(reason, reasonKey)}</p> : null}
        {storageRetry && !connected ? (
          <button
            type="button"
            data-pair-storage-retry
            onClick={() => location.reload()}
            className="mt-3 inline-flex min-h-9 items-center justify-center rounded-lg border border-hairline/60 bg-control px-3.5 py-2 text-[13px] font-medium text-ink hover:bg-raised active:bg-raised"
          >
            {t("common.tryAgain")}
          </button>
        ) : null}
        {error && cloudHome && initialCode ? <p className="mt-3 text-[13px] text-ink-secondary">{t("pair.expired", { app: productName(), open: t("cloudHome.connect"), section: t("settings.section.cloudAccount") })}</p> : null}
        {!connected && teamPage(environment) ? <div data-team-sign-in className="mt-4 flex flex-col items-start gap-1.5">
          <a href={teamPage(environment)!} className="rounded-md bg-accent px-4 py-2 text-[14px] font-medium text-accent-ink">{t("pair.team.open", { team: environment!.label })}</a>
          <p className="text-[13px] text-ink-secondary">{t("pair.team.openHint")}</p>
        </div> : null}
        </div>}
        {opening ? null : connected ? (
          <p className="mt-4 text-[14px]">
            {t("pair.alreadyConnected")}{" "}
            <a href="/" className="text-accent underline">
              {t("pair.openApp")}
            </a>
          </p>
        ) : <div className={placeKnown ? undefined : "invisible"}>{mode === "email" ? (
          <form onSubmit={submitEmail}>
            <label className={fieldLabel} htmlFor="signin-email">
              {t("cloudBuy.signIn.email")}
            </label>
            <input
              id="signin-email"
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setCodeStep(false);
                setAsked(null);
                setOtp("");
              }}
              autoComplete="email"
              inputMode="email"
              spellCheck={false}
              className={input}
            />
            {codeStep ? (
              <>
                <label className={fieldLabel} htmlFor="signin-code">
                  {t("pair.emailCode")}
                </label>
                <input
                  id="signin-code"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  placeholder="12345678"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  spellCheck={false}
                  className={`${input} font-mono text-[16px] md:text-[15px] tabular-nums tracking-[0.12em]`}
                />
                <label className={fieldLabel} htmlFor="signin-label">
                  {t("pair.deviceLabel")}
                </label>
                <input id="signin-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
              </>
            ) : null}
            {error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !email.includes("@") || (codeStep && otp.replace(/\D/g, "").length < 8)} className={button}>
              {t(busy ? (codeStep ? "pair.signingIn" : "pair.sending") : codeStep ? "pair.signIn" : "cloudBuy.signIn.send")}
            </button>
            {codeStep ? (
              <button type="button" onClick={() => setCodeStep(false)} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                {t("pair.resend")}
              </button>
            ) : null}
            {ownPage || initialCode ? (
              <button type="button" onClick={() => switchMode("code")} className="mt-3 w-full text-[13px] text-ink-secondary underline">
                {t("pair.useCode")}
              </button>
            ) : null}
          </form>
        ) : (
          <form onSubmit={submitCode}>
            <div className="mt-4 flex items-center justify-between gap-2">
              <label className="block text-[12px] font-medium text-ink-secondary" htmlFor="pair-code">
                {t("pair.code")}
              </label>
              {clipboardAvailable ? (
                <button
                  type="button"
                  data-pair-paste
                  onClick={() => { void pasteFromClipboard(); }}
                  className="inline-flex min-h-8 touch:min-h-10 items-center gap-1.5 rounded-full border border-hairline/60 bg-control px-3 text-[12px] font-medium text-ink hover:bg-raised active:bg-raised"
                >
                  <ClipboardPasteIcon size={13} />
                  <span>{t("accounts.claude.codePlaceholder")}</span>
                </button>
              ) : null}
            </div>
            <input
              id="pair-code"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setPasteNotice(null);
                setAttemptId(newAttemptId());
              }}
              placeholder="XXXX-XXXX-XXXX"
              aria-describedby={initialCode && code === initialCode ? "pair-code-from-link" : undefined}
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              className={`${input} font-mono text-[16px] md:text-[15px] tracking-[0.12em]`}
            />
            {pasteNotice ? <p role="status" className="mt-1.5 text-[12px] text-ink-secondary">{pasteNotice}</p> : null}
            {initialCode && code === initialCode ? <p id="pair-code-from-link" className="mt-1 text-[12px] text-ink-secondary">{t("pair.fromLink")}</p> : null}
            <label className={fieldLabel} htmlFor="pair-label">
              {t("pair.deviceLabel")}
            </label>
            <input id="pair-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} className={input} />
            {problem ? <p role="alert" className="mt-3 text-[13px] text-danger">{problem}</p> : error ? <p className="mt-3 text-[13px] text-danger">{error}</p> : null}
            <button type="submit" disabled={busy || !codeReady(code)} className={button}>
              {t(busy ? "pair.connecting" : "pair.connect")}
            </button>
            {where?.origin && phoneBrowser() ? (
              <p className="mt-3 text-[13px] text-ink-secondary">
                {t("pair.onPhone")}{" "}
                <a href={openInAppLink(where.origin, code)} className="text-accent underline">{t("pair.openInApp", { app: productName() })}</a>
              </p>
            ) : null}
            {hint === "command" ? (
              <p className="mt-3 text-[13px] text-ink-secondary">
                {t("pair.noCode")} <code className="select-all rounded bg-inset px-1.5 py-0.5 text-[12px] text-ink">{makeCodeCommand(environment, where)}</code>
              </p>
            ) : hint ? (
              <p className="mt-3 text-[13px] text-ink-secondary">{t(hint === "app" ? "pair.noCode.app" : "pair.noCode.reopen", { app: productName() })}</p>
            ) : null}
            {emailOffered ? (
              <p className="mt-5 border-t border-hairline/40 pt-4 text-[13px] text-ink-secondary">
                {t("pair.invitedByEmail")}{" "}
                <button type="button" onClick={() => switchMode("email")} className="text-accent underline">
                  {t("pair.useEmail")}
                </button>
              </p>
            ) : null}
          </form>
        )}</div>}
        </>}
        {back && !opening ? (
          <button type="button" data-pair-this-computer onClick={() => void back().catch(() => {})} className="ui-button ui-button-md mt-5 w-full">
            {t("pair.backTo", { place: t("place.local") })}
          </button>
        ) : null}
      </div>
    </main>
  );
}
