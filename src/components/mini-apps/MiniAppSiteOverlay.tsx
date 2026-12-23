import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { t } from "@/lib/i18n";
import { usePageVisible } from "@/lib/page-visible";
import { randomUuid } from "@/lib/random-uuid";
import { REPORT_SITE_FRAME_ALLOW, SITE_THUMB_SANDBOX } from "@/lib/published-apps";
import { SiteFrame } from "../published-apps/SiteFrame";
import { dailyXPageAllowed } from "./daily-x-host";
import { selectionFromGithubPath } from "./github-activity-host";
import { clipMiniAppSiteViewport, MINI_APP_REPORT_SITES, MOJO_POETRY_SITE, type MiniAppReportSiteView,
  type MiniAppSiteView } from "./mini-app-site";
import { MOJO_POETRY_FRAME_NAME, MOJO_POETRY_URL } from "./mojo-host";

const READY_TIMEOUT_MS = 10_000;

function ReportSiteFrame({ view, visible, onSiteUrlChange, onInAppBackChange }: { view: MiniAppReportSiteView; visible: boolean; onSiteUrlChange?(url: string): void; onInAppBackChange?(goBack: (() => void) | null): void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const onSiteUrlChangeRef = useRef(onSiteUrlChange);
  onSiteUrlChangeRef.current = onSiteUrlChange;
  const { site, opening, attempt, url, signal } = view;
  const [navOverride, setNavOverride] = useState<{ baseUrl: string; attempt: number; url: string; nonce: number } | null>(null);
  const navUrl = navOverride && navOverride.baseUrl === url && navOverride.attempt === attempt ? navOverride.url : url;
  const backStepNonce = navOverride && navOverride.baseUrl === url && navOverride.attempt === attempt ? navOverride.nonce : 0;
  const baseRef = useRef({ url, attempt });
  const visitedRef = useRef<string[]>([url]);
  const steppingBackRef = useRef(false);
  const onInAppBackChangeRef = useRef(onInAppBackChange);
  onInAppBackChangeRef.current = onInAppBackChange;
  if (baseRef.current.url !== url || baseRef.current.attempt !== attempt) {
    baseRef.current = { url, attempt };
    visitedRef.current = [url];
    steppingBackRef.current = false;
  }
  useEffect(() => {
    onInAppBackChangeRef.current?.(null);
  }, [url, attempt]);
  const publishBack = useRef(() => {});
  publishBack.current = () => {
    if (visitedRef.current.length <= 1) {
      onInAppBackChangeRef.current?.(null);
      return;
    }
    onInAppBackChangeRef.current?.(() => {
      if (visitedRef.current.length <= 1) return;
      visitedRef.current.pop();
      const prevUrl = visitedRef.current[visitedRef.current.length - 1]!;
      steppingBackRef.current = true;
      setNavOverride((prev) => ({
        baseUrl: url,
        attempt,
        url: prevUrl,
        nonce: (prev && prev.baseUrl === url && prev.attempt === attempt ? prev.nonce : 0) + 1,
      }));
      publishBack.current();
    });
  };
  const { channel, name, title } = MINI_APP_REPORT_SITES[site];
  const origin = new URL(MINI_APP_REPORT_SITES[site].url).origin;
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element || !visible) return;
    let nonce: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failed = false;
    const fail = () => {
      nonce = null;
      clearTimeout(timer);
      failed = true;
      signal("failed");
    };
    const loading = () => {
      clearTimeout(timer);
      timer = setTimeout(fail, READY_TIMEOUT_MS);
      signal("loading");
    };
    const challenge = () => {
      if (failed) return;
      nonce = randomUuid();
      loading();
      element.contentWindow?.postMessage({ [channel]: 1, type: "challenge", nonce }, origin);
    };
    const handle = (event: MessageEvent) => {
      const source = element.contentWindow;
      if (failed || !source || event.source !== source || event.origin !== origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data[channel] !== 1 || typeof data.path !== "string"
        || data.path.length > 2048 || !data.path.startsWith("/")) return;
      const type = data.type;
      if (type !== "ready" && type !== "shown" && type !== "leaving") return;
      if (type === "ready" && (!nonce || data.nonce !== nonce)) return;
      const github = site === "github-activity"
        ? selectionFromGithubPath(data.path, data.editionKey, data.repo, type)
        : null;
      if (github ? !github.ok : !dailyXPageAllowed(origin + data.path)) return fail();
      const nextUrl = origin + data.path;
      const recordVisited = () => {
        if (steppingBackRef.current) {
          steppingBackRef.current = false;
          return;
        }
        const stack = visitedRef.current;
        if (stack[stack.length - 1] !== nextUrl) {
          stack.push(nextUrl);
          if (stack.length > 30) stack.shift();
        }
        publishBack.current();
      };
      if (type === "shown") {
        if (site === "daily-x") onSiteUrlChangeRef.current?.(nextUrl);
        recordVisited();
        challenge();
      } else if (type === "leaving") {
        nonce = null;
        loading();
      } else {
        nonce = null;
        clearTimeout(timer);
        if (site === "daily-x") onSiteUrlChangeRef.current?.(nextUrl);
        recordVisited();
        signal("ready", github?.ok ? github.selection : undefined);
      }
    };
    element.addEventListener("load", challenge);
    element.addEventListener("error", fail);
    window.addEventListener("message", handle);
    challenge();
    return () => {
      clearTimeout(timer);
      element.removeEventListener("load", challenge);
      element.removeEventListener("error", fail);
      window.removeEventListener("message", handle);
    };
  }, [site, opening, attempt, signal, visible, origin, channel]);

  return <iframe key={`${site}:${attempt}:${backStepNonce}`} ref={frame} data-mini-app-report-frame={site} src={navUrl} name={name} title={t(title)}
    sandbox="allow-scripts allow-same-origin allow-popups" allow={REPORT_SITE_FRAME_ALLOW} allowFullScreen referrerPolicy="no-referrer"
    className="min-h-0 w-full flex-1 border-0" />;
}

const FULLSCREEN_EXIT_GRACE_MS = 1_500;

export function MiniAppSiteOverlay({
  frameBox,
  view,
  onSiteUrlChange,
  onInAppBackChange,
}: {
  frameBox: RefObject<HTMLDivElement | null>;
  view: MiniAppSiteView;
  onSiteUrlChange?(url: string): void;
  onInAppBackChange?(goBack: (() => void) | null): void;
}) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const pageVisible = usePageVisible();
  const [fullscreenActive, setFullscreenActive] = useState(() => Boolean(typeof document !== "undefined" && document.fullscreenElement));
  const [exitGraceActive, setExitGraceActive] = useState(false);
  const wasFullscreenRef = useRef(fullscreenActive);
  const sawExitHiddenRef = useRef(false);
  const exitGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const doc = frameBox.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const clearExitGrace = () => {
      if (exitGraceTimerRef.current !== null) {
        clearTimeout(exitGraceTimerRef.current);
        exitGraceTimerRef.current = null;
      }
      sawExitHiddenRef.current = false;
      setExitGraceActive(false);
    };
    const onFullscreenChange = () => {
      const nowFs = Boolean(doc.fullscreenElement);
      setFullscreenActive(nowFs);
      if (wasFullscreenRef.current && !nowFs) {
        clearExitGrace();
        // macOS Space transition briefly hides the window after fullscreenchange clears fullscreenElement.
        setExitGraceActive(true);
        exitGraceTimerRef.current = setTimeout(() => {
          exitGraceTimerRef.current = null;
          sawExitHiddenRef.current = false;
          setExitGraceActive(false);
        }, FULLSCREEN_EXIT_GRACE_MS);
      } else if (nowFs) {
        clearExitGrace();
      }
      wasFullscreenRef.current = nowFs;
    };
    const onVisibilityChange = () => {
      if (exitGraceTimerRef.current === null) return;
      if (doc.visibilityState === "hidden") {
        sawExitHiddenRef.current = true;
      } else if (sawExitHiddenRef.current && doc.visibilityState === "visible") {
        clearExitGrace();
      }
    };
    doc.addEventListener("fullscreenchange", onFullscreenChange);
    doc.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      doc.removeEventListener("fullscreenchange", onFullscreenChange);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      if (exitGraceTimerRef.current !== null) {
        clearTimeout(exitGraceTimerRef.current);
        exitGraceTimerRef.current = null;
      }
    };
  }, [frameBox]);

  useLayoutEffect(() => {
    const box = frameBox.current;
    if (!box) return;
    const measure = () => {
      const width = box.clientWidth;
      const height = box.clientHeight;
      setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height });
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(box);
    measure();
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [frameBox]);

  if (!view) return null;
  const effectiveVisible = pageVisible || fullscreenActive || exitGraceActive;
  const bounds = effectiveVisible && view.viewport ? clipMiniAppSiteViewport(view.viewport, size) : null;
  const mojo = view.site === MOJO_POETRY_SITE;
  const visible = Boolean(bounds) && (mojo || view.phase === "ready");
  return <div hidden={!bounds} inert={!visible} aria-hidden={!visible}
    className={bounds ? `absolute z-10 flex min-h-0 min-w-0 flex-col overflow-hidden bg-panel${visible ? "" : " pointer-events-none invisible"}` : "hidden"}
    style={bounds ?? undefined} data-mini-app-site={view.site}>
    {mojo
      ? <SiteFrame url={MOJO_POETRY_URL} title={t("computer.miniApps.mojo.poetry")} attempt={0}
        sandbox={SITE_THUMB_SANDBOX} frameName={MOJO_POETRY_FRAME_NAME} />
      : <ReportSiteFrame key={view.site} view={view} visible={Boolean(bounds)} onSiteUrlChange={onSiteUrlChange} onInAppBackChange={onInAppBackChange} />}
  </div>;
}
