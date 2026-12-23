import { isAiDailyMiniApp, matchesMiniAppReleasePackage } from "../../../shared/mini-app-release-packages";
import type { MiniAppDocument } from "../../../shared/mini-apps";
import { DAILY_X_FRAME_NAME, DAILY_X_URL } from "./daily-x-host";
import { GITHUB_ACTIVITY_FRAME_NAME, GITHUB_ACTIVITY_URL, githubWebUrlForSelection, type GithubActivitySelection } from "./github-activity-host";

export const MOJO_POETRY_SITE = "mojo-poetry";
export const MINI_APP_REPORT_SITES = {
  "daily-x": { channel: "xreport", name: DAILY_X_FRAME_NAME, title: "computer.miniApps.report.xTitle", url: DAILY_X_URL },
  "github-activity": { channel: "githubDeepDive", name: GITHUB_ACTIVITY_FRAME_NAME, title: "computer.miniApps.report.githubTitle", url: GITHUB_ACTIVITY_URL },
} as const;
export type MiniAppReportSite = keyof typeof MINI_APP_REPORT_SITES;
export type MiniAppSite = typeof MOJO_POETRY_SITE | MiniAppReportSite;

const AI_DAILY_SITES: readonly MiniAppSite[] = ["daily-x", "github-activity"];
const EMPTY_SITES: readonly MiniAppSite[] = [];

export function miniAppReleaseSite(release: { packageId: string; requires: readonly string[] } | null | undefined): MiniAppSite | undefined {
  if (matchesMiniAppReleasePackage("mojo", release)) return MOJO_POETRY_SITE;
  if (matchesMiniAppReleasePackage("x_ai_digest", release)) return "daily-x";
  if (matchesMiniAppReleasePackage("github_activity", release)) return "github-activity";
  return undefined;
}

export function managedMiniAppSite(document: MiniAppDocument | null): MiniAppSite | undefined {
  const app = document?.app;
  if (!app || app.status !== "active" || app.dashboardIdentity || app.dashboard || app.nativeIdentity || app.nativeKind) return undefined;
  const site = miniAppReleaseSite(app.release);
  if (site === MOJO_POETRY_SITE && app.shippedTemplateKind === "mojo" && !document.bindings.length) return site;
  if (site === "daily-x" && app.shippedTemplateKind === "x_ai_digest" && document.bindings.length) return site;
  if (site === "github-activity" && app.shippedTemplateKind === "github_activity" && document.bindings.length) return site;
  return undefined;
}

export function managedMiniAppSites(document: MiniAppDocument | null): readonly MiniAppSite[] {
  if (!document) return EMPTY_SITES;
  if (isAiDailyMiniApp(document.app)) return AI_DAILY_SITES;
  const site = managedMiniAppSite(document);
  return site ? [site] : EMPTY_SITES;
}

export function normalizeManagedMiniAppSites(
  input: { site?: MiniAppSite; sites?: readonly MiniAppSite[] },
): readonly MiniAppSite[] {
  const list = input.sites?.length ? input.sites : input.site ? [input.site] : EMPTY_SITES;
  if (list.length <= 1) return list;
  const seen = new Set<MiniAppSite>();
  const unique: MiniAppSite[] = [];
  for (const entry of list) {
    if (!seen.has(entry)) {
      seen.add(entry);
      unique.push(entry);
    }
  }
  return unique;
}

export function sameManagedMiniAppSites(a: readonly MiniAppSite[], b: readonly MiniAppSite[]): boolean {
  return a.length === b.length && a.every((site, index) => site === b[index]);
}

export function resolveAllowedMiniAppSites(
  trusted: boolean,
  document: MiniAppDocument | null,
  input: { site?: MiniAppSite; sites?: readonly MiniAppSite[] },
): readonly MiniAppSite[] {
  if (!trusted) return EMPTY_SITES;
  const requested = normalizeManagedMiniAppSites(input);
  return requested.length > 0 && sameManagedMiniAppSites(requested, managedMiniAppSites(document)) ? requested : EMPTY_SITES;
}

export type MiniAppSiteViewport = { x: number; y: number; width: number; height: number };
export type MiniAppReportSitePhase = "loading" | "ready" | "failed";
export type MiniAppReportSiteView = {
  site: MiniAppReportSite;
  viewport: MiniAppSiteViewport | null;
  phase: MiniAppReportSitePhase;
  opening: number;
  attempt: number;
  url: string;
  signal(phase: MiniAppReportSitePhase, selection?: GithubActivitySelection): void;
};
export type MiniAppSiteView = { site: typeof MOJO_POETRY_SITE; viewport: MiniAppSiteViewport | null } | MiniAppReportSiteView | undefined;

function sameSelection(a: GithubActivitySelection | null, b: GithubActivitySelection | null): boolean {
  return a?.editionKey === b?.editionKey && a?.repo === b?.repo;
}

const MAX_VIEWPORT_PX = 32_768;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
  && Math.abs(value) <= MAX_VIEWPORT_PX;
const record = (value: unknown): value is Record<string, unknown> => value !== null
  && typeof value === "object" && !Array.isArray(value);

function parseViewport(value: unknown): MiniAppSiteViewport | null | undefined {
  if (value === null) return null;
  if (!record(value) || Object.keys(value).length !== 4
    || !["x", "y", "width", "height"].every((key) => Object.hasOwn(value, key))) return undefined;
  const { x, y, width, height } = value;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

export function clipMiniAppSiteViewport(viewport: MiniAppSiteViewport, frame: { width: number; height: number }) {
  const left = Math.max(0, viewport.x);
  const top = Math.max(0, viewport.y);
  const width = Math.min(frame.width, viewport.x + viewport.width) - left;
  const height = Math.min(frame.height, viewport.y + viewport.height) - top;
  return width > 0 && height > 0 ? { left, top, width, height } : null;
}

type SiteHistory = { opening: number; attempt: number };

export function createMiniAppSitePresentation(options: {
  site?: MiniAppSite;
  sites?: readonly MiniAppSite[];
  isCurrent(): boolean;
  onView(view: MiniAppSiteView): void;
  onGithubSelection?(selection: GithubActivitySelection): void;
}) {
  const allowedSites = normalizeManagedMiniAppSites(options);
  let retired = false;
  let view: MiniAppSiteView;
  const history = new Map<MiniAppReportSite, SiteHistory>();
  let githubSelection: GithubActivitySelection | null = null;
  let webGithubSelection: GithubActivitySelection | null = null;
  const setView = (next: MiniAppSiteView) => { view = next; options.onView(next); };
  const retire = () => {
    retired = true;
    if (view) setView(undefined);
  };
  const checkCurrent = () => {
    if (!retired && !options.isCurrent()) retire();
    return !retired;
  };
  return {
    checkCurrent,
    retire,
    setGithubSelection(selection: GithubActivitySelection) {
      if (!allowedSites.includes("github-activity") || !checkCurrent()
        || (view?.site === "github-activity" && view.viewport)) return false;
      githubSelection = selection;
      return true;
    },
    receive(event: MessageEvent, iframe: HTMLIFrameElement | null, initialized: boolean) {
      const { data } = event;
      if (!record(data) || data.mausMiniApp !== 1 || data.type !== "site-show") return false;
      const frame = iframe?.contentWindow;
      if (!iframe || !frame || event.source !== frame || event.origin !== "null") return true;
      const current = checkCurrent();
      const { id } = data;
      if (typeof id !== "string" || !id || id.length > 100) return true;
      const viewport = parseViewport(data.viewport);
      const targetSite = typeof data.site === "string" && allowedSites.includes(data.site as MiniAppSite)
        ? data.site as MiniAppSite
        : undefined;
      const keys = ["mausMiniApp", "type", "id", "site", "viewport"];
      if (targetSite && targetSite !== MOJO_POETRY_SITE) {
        keys.push("opening");
        if (data.retry === true) keys.push("retry");
      }
      const deny = () => {
        frame.postMessage({ mausMiniApp: 1, type: "site-result", id, error: "This site is unavailable." }, "*");
        return true;
      };
      if (!current || !initialized || !targetSite
        || Object.keys(data).length !== keys.length || !keys.every((key) => Object.hasOwn(data, key))
        || viewport === undefined) {
        return deny();
      }
      const { clientWidth: width, clientHeight: height } = iframe;
      if (viewport && (iframe.ownerDocument.visibilityState === "hidden" || width <= 0 || height <= 0)) {
        if (!view?.viewport || view.site !== targetSite
          || (view.site !== MOJO_POETRY_SITE && (data.opening !== view.opening || data.retry))) return deny();
        setView({ ...view, viewport });
        frame.postMessage({ mausMiniApp: 1, type: "site-result", id }, "*");
        return true;
      }
      if (viewport && !clipMiniAppSiteViewport(viewport, { width, height })) return deny();
      if (targetSite === MOJO_POETRY_SITE) {
        if (viewport || view?.site === targetSite) setView({ site: targetSite, viewport });
      } else {
        const { opening, retry } = data;
        if (typeof opening !== "number" || !Number.isSafeInteger(opening) || opening <= 0) return deny();
        const previous = view?.site === targetSite ? view : undefined;
        const remembered = history.get(targetSite);
        if (previous?.opening === opening) {
          if (retry || (viewport && !previous.viewport)) return deny();
          setView({ ...previous, viewport });
        } else {
          const minOpening = Math.max(previous?.opening ?? 0, remembered?.opening ?? 0);
          if (!viewport || opening <= minOpening) return deny();
          const selectionChanged = targetSite === "github-activity" && !sameSelection(githubSelection, webGithubSelection);
          const reload = !previous || retry === true || previous.phase === "failed" || selectionChanged;
          const attempt = Math.max(previous?.attempt ?? 0, remembered?.attempt ?? 0) + Number(reload);
          const url = reload
            ? targetSite === "github-activity" ? githubWebUrlForSelection(githubSelection) : DAILY_X_URL
            : previous.url;
          const signal: MiniAppReportSiteView["signal"] = (phase, selection) => {
            if (iframe.contentWindow !== frame || !checkCurrent() || view?.site !== targetSite || view.opening !== opening
              || !view.viewport || view.phase === "failed") return;
            if (view.phase !== phase) {
              setView({ ...view, phase });
              frame.postMessage({ mausMiniApp: 1, type: "site-status", site: targetSite, opening, phase }, "*");
            }
            if (targetSite === "github-activity" && phase === "ready" && selection) {
              const changed = !sameSelection(githubSelection, selection);
              githubSelection = webGithubSelection = selection;
              if (changed) options.onGithubSelection?.(selection);
            }
          };
          history.set(targetSite, { opening, attempt });
          setView({ site: targetSite, opening, attempt, url, viewport, phase: "loading", signal });
        }
      }
      frame.postMessage({ mausMiniApp: 1, type: "site-result", id }, "*");
      return true;
    },
  };
}
