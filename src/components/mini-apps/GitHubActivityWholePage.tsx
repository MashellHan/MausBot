import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { REPORT_SITE_FRAME_ALLOW } from "@/lib/published-apps";
import type { MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";
import { MiniAppFrame } from "./MiniAppFrame";
import { GITHUB_ACTIVITY_FRAME_NAME, GITHUB_ACTIVITY_URL, githubWebUrlForSelection,
  selectionFromGithubPath, type GithubActivitySelection } from "./github-activity-host";

const READY_TIMEOUT_MS = 10_000;
const GITHUB_ACTIVITY_ORIGIN = new URL(GITHUB_ACTIVITY_URL).origin;
const GITHUB_ACTIVITY_SANDBOX = "allow-scripts allow-same-origin allow-popups";
type Phase = "loading" | "ready" | "failed";
const views = ["videos", "web", "saved"] as const;
type View = typeof views[number];

export function GitHubActivityWholePage({ document, state, onRevoked, onInAppBackChange }: {
  document: MiniAppDocument;
  state: MiniAppState;
  onRevoked(): void;
  onInAppBackChange?(goBack: (() => void) | null): void;
}) {
  const tabId = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>("videos");
  const [selection, setSelection] = useState<GithubActivitySelection | null>(null);
  const [webUrl, setWebUrl] = useState(GITHUB_ACTIVITY_URL);
  const frame = useRef<HTMLIFrameElement>(null);
  const challenge = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [navigation, setNavigation] = useState(0);
  const [phase, setPhase] = useState<Phase>("loading");
  const [navVersion, setNavVersion] = useState(0);
  const [backStepNonce, setBackStepNonce] = useState(0);
  const visitedUrlsRef = useRef<string[]>([GITHUB_ACTIVITY_URL]);
  const steppingBackUrlRef = useRef(false);
  const viewHistoryRef = useRef<View[]>([]);
  const [frameGoBack, setFrameGoBack] = useState<(() => void) | null>(null);
  const onInAppBackChangeRef = useRef(onInAppBackChange);
  onInAppBackChangeRef.current = onInAppBackChange;

  const beginHandshake = useCallback(() => {
    const nonce = randomUuid();
    challenge.current = nonce;
    setNavigation((value) => value + 1);
    setPhase("loading");
    frame.current?.contentWindow?.postMessage({ githubDeepDive: 1, type: "challenge", nonce }, GITHUB_ACTIVITY_ORIGIN);
  }, []);

  useEffect(() => {
    if (view !== "web" || phase !== "loading") return;
    const timer = setTimeout(() => setPhase("failed"), READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [view, phase, attempt, navigation]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== GITHUB_ACTIVITY_ORIGIN || event.source !== frame.current?.contentWindow) return;
      const message = event.data;
      if (!message || typeof message !== "object" || message.githubDeepDive !== 1
        || !["ready", "leaving", "shown"].includes(message.type) || typeof message.path !== "string") return;
      const parsed = selectionFromGithubPath(message.path, message.editionKey, message.repo, message.type);
      if (!parsed.ok) {
        challenge.current = null;
        return setPhase("failed");
      }
      const nextUrl = `${GITHUB_ACTIVITY_ORIGIN}${message.path}`;
      const recordVisited = () => {
        if (steppingBackUrlRef.current) {
          steppingBackUrlRef.current = false;
          return;
        }
        const stack = visitedUrlsRef.current;
        if (stack[stack.length - 1] !== nextUrl) {
          stack.push(nextUrl);
          if (stack.length > 30) stack.shift();
          setNavVersion((v) => v + 1);
        }
      };
      if (message.type === "ready") {
        if (challenge.current === null || message.nonce !== challenge.current) return;
        challenge.current = null;
        setSelection(parsed.selection);
        recordVisited();
        setPhase("ready");
      } else if (message.type === "shown") {
        setSelection(parsed.selection);
        recordVisited();
        beginHandshake();
      } else {
        challenge.current = null;
        setNavigation((value) => value + 1);
        setPhase("loading");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [beginHandshake]);

  const retry = () => {
    challenge.current = null;
    setWebUrl(githubWebUrlForSelection(selection));
    setAttempt((value) => value + 1);
    setPhase("loading");
  };
  const choose = useCallback((next: View, pushHistory = true) => {
    if (next !== view && pushHistory) {
      viewHistoryRef.current.push(view);
      if (viewHistoryRef.current.length > 30) viewHistoryRef.current.shift();
    }
    if (next !== "web") {
      challenge.current = null;
      if (phase === "ready") setPhase("loading");
    } else if (view !== "web") {
      const targetUrl = githubWebUrlForSelection(selection);
      visitedUrlsRef.current = [targetUrl];
      setWebUrl(targetUrl);
      if (phase !== "failed") setPhase("loading");
    }
    setView(next);
    tabs.current?.querySelector<HTMLButtonElement>(`[data-github-activity-tab="${next}"]`)?.focus();
  }, [view, phase, selection]);

  useEffect(() => {
    const canStepWeb = view === "web" && visitedUrlsRef.current.length > 1;
    const canStepFrame = view !== "web" && frameGoBack !== null;
    const canStepView = viewHistoryRef.current.length > 0;
    if (!canStepWeb && !canStepFrame && !canStepView) {
      onInAppBackChangeRef.current?.(null);
      return;
    }
    onInAppBackChangeRef.current?.(() => {
      if (view === "web" && visitedUrlsRef.current.length > 1) {
        visitedUrlsRef.current.pop();
        const prevUrl = visitedUrlsRef.current[visitedUrlsRef.current.length - 1]!;
        steppingBackUrlRef.current = true;
        setNavVersion((v) => v + 1);
        setWebUrl(prevUrl);
        setBackStepNonce((v) => v + 1);
        return;
      }
      if (view !== "web" && frameGoBack) {
        frameGoBack();
        return;
      }
      const prevView = viewHistoryRef.current.pop();
      if (prevView) choose(prevView, false);
    });
    return () => onInAppBackChangeRef.current?.(null);
  }, [view, phase, webUrl, navVersion, frameGoBack, choose]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = views.indexOf(view);
    const next = event.key === "ArrowRight" ? views[(index + 1) % views.length]
      : event.key === "ArrowLeft" ? views[(index - 1 + views.length) % views.length]
      : event.key === "Home" ? views[0]
      : event.key === "End" ? views[views.length - 1]
      : null;
    if (!next) return;
    event.preventDefault();
    choose(next);
  };
  const tabLabel = (name: View) => (
    name === "videos" ? t("computer.miniApps.report.githubTopVideos")
      : name === "web" ? t("computer.miniApps.report.githubWeb")
      : t("computer.miniApps.report.githubNative")
  );
  const hosted = phase === "failed" ? <div role="alert" className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="github-activity-failed">
    <p className="text-[14px] font-medium text-ink">{t("webPanels.page.pageGone")}</p>
    <div className="flex flex-wrap justify-center gap-2">
      <button type="button" className="ui-button ui-button-primary" onClick={retry}>{t("webPanels.page.reload")}</button>
      <button type="button" className="ui-button" onClick={() => choose("saved")}>{t("computer.miniApps.report.githubOpenNative")}</button>
    </div>
  </div> : <div className="relative min-h-0 min-w-0 flex-1 bg-panel" data-testid="github-activity-web">
    <iframe key={`${attempt}:${backStepNonce}`} ref={frame} data-github-activity-frame="" src={webUrl} name={GITHUB_ACTIVITY_FRAME_NAME}
      title={t("computer.miniApps.report.githubTitle")} sandbox={GITHUB_ACTIVITY_SANDBOX} allow={REPORT_SITE_FRAME_ALLOW} allowFullScreen
      referrerPolicy="no-referrer" onLoad={beginHandshake} onError={() => { challenge.current = null; setPhase("failed"); }}
      className="absolute inset-0 h-full w-full border-0 bg-white" />
    {phase === "loading" && <div role="status" className="absolute inset-0 flex items-center justify-center bg-panel p-6 text-[13px] text-ink-secondary">
      {t("computer.miniApps.opening")}
    </div>}
  </div>;
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="github-activity-whole-page">
    <div ref={tabs} role="tablist" aria-label={t("computer.miniApps.report.githubTitle")} onKeyDown={onKeyDown}
      className="flex shrink-0 gap-1 border-b border-hairline px-4">
      {views.map((name) => <button key={name} id={`${tabId}-tab-${name}`} type="button"
        role="tab" data-github-activity-tab={name} aria-selected={view === name} aria-controls={`${tabId}-panel-${name}`}
        tabIndex={view === name ? 0 : -1} onClick={() => choose(name)}
        className={`min-h-10 border-b-2 px-3 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-accent ${view === name
          ? "border-accent text-ink" : "border-transparent text-ink-secondary hover:bg-ink/[0.06] hover:text-ink"}`}>
        {tabLabel(name)}
      </button>)}
    </div>
    {views.map((name) => <section key={name} id={`${tabId}-panel-${name}`} role="tabpanel" aria-labelledby={`${tabId}-tab-${name}`} tabIndex={0}
      hidden={view !== name} inert={view !== name}
      className={`${view === name ? "flex" : "hidden"} min-h-0 min-w-0 flex-1 flex-col focus-visible:outline-2 focus-visible:outline-accent`}>
      {view === name && (name === "web" ? hosted : <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid={name === "videos" ? "github-activity-videos" : "github-activity-saved"}>
        <MiniAppFrame document={document} state={state} onRevoked={onRevoked}
          githubView={name === "videos" ? "videos" : "saved"}
          githubSelection={selection} onGithubSelectionChange={setSelection} onInAppBackChange={(fn) => setFrameGoBack(() => fn)} />
      </div>)}
    </section>)}
  </div>;
}
