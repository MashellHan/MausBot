// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { MiniAppDocument, MiniAppSummary } from "../../../shared/mini-apps";
import { isAiDailyMiniApp, publishedCustomMiniAppReleasePackage } from "../../../shared/mini-app-release-packages";
import { isEligibleGithubActivityDocument } from "./github-activity-host";
import { MiniAppSiteOverlay } from "./MiniAppSiteOverlay";
import {
  createMiniAppSitePresentation,
  managedMiniAppSite,
  managedMiniAppSites,
  MINI_APP_REPORT_SITES,
  sameManagedMiniAppSites,
  type MiniAppReportSite,
  type MiniAppSiteView,
} from "./mini-app-site";

function makeSummary(overrides: Partial<MiniAppSummary> = {}): MiniAppSummary {
  return {
    id: "app-ai-daily",
    slug: "ai-daily",
    title: "AI 日报",
    description: "Merged X + GitHub digest",
    status: "active",
    revision: 2,
    templateVersion: 1,
    publisherBotIds: ["bot-1"],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function makeDoc(appOverrides: Partial<MiniAppSummary> = {}, bindings: MiniAppDocument["bindings"] = []): MiniAppDocument {
  return { app: makeSummary(appOverrides), html: "<p>AI Daily</p>", bindings, versions: [] };
}

const aiDailyRelease = {
  packageId: "mashellhan.ai-daily",
  appVersion: "1.0.0",
  sourceCommit: "a".repeat(40),
  tag: "mini-app/ai-daily/v1.0.0",
  requires: [] as string[],
  htmlSha256: "b".repeat(64),
  htmlBytes: 128,
  queriesSha256: "c".repeat(64),
  queriesBytes: 64,
};

describe("ai-daily dual-site resolution and presentation", () => {
  const viewport = { x: 0, y: 36, width: 360, height: 204 };
  let host: HTMLDivElement;
  let frameBox: HTMLDivElement;
  let iframe: HTMLIFrameElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setLocale("en");
    host = document.createElement("div");
    frameBox = document.createElement("div");
    iframe = document.createElement("iframe");
    iframe.srcdoc = "<!doctype html><p>AI Daily</p>";
    root = createRoot(host);
    document.body.append(frameBox, host);
    frameBox.append(iframe);
    for (const element of [frameBox, iframe]) {
      Object.defineProperties(element, {
        clientWidth: { configurable: true, value: 360 },
        clientHeight: { configurable: true, value: 240 },
      });
    }
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    frameBox.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const message = (data: unknown, source = iframe.contentWindow!, origin = "null") =>
    new MessageEvent("message", { data, source: source as unknown as MessageEventSource, origin });

  it("resolves dual report sites for active ai-daily apps and rejects spoofed or privileged apps", () => {
    expect(publishedCustomMiniAppReleasePackage("ai-daily")).toEqual({
      packageId: "mashellhan.ai-daily",
      releaseSlug: "ai-daily",
    });
    expect(managedMiniAppSites(makeDoc())).toEqual(["daily-x", "github-activity"]);
    expect(managedMiniAppSites(makeDoc({ slug: "renamed-daily", release: aiDailyRelease }))).toEqual(["daily-x", "github-activity"]);
    expect(isEligibleGithubActivityDocument(makeDoc())).toBe(true);
    expect(isEligibleGithubActivityDocument(makeDoc({ slug: "renamed-daily", release: aiDailyRelease }))).toBe(true);

    // Rejects archived, dashboard, native, shipped template, non-ai-daily slug, or spoofed release.
    for (const bad of [
      { status: "archived" as const },
      { slug: "other-custom" },
      { dashboardIdentity: "usage" as const },
      { nativeKind: "hongguo" as const },
      { shippedTemplateKind: "x_ai_digest" as const },
      { release: { ...aiDailyRelease, packageId: "mashellhan.other" } },
      { release: { ...aiDailyRelease, requires: ["daily-x-site-v1"] } },
    ]) {
      expect(isAiDailyMiniApp(makeSummary(bad))).toBe(false);
      expect(managedMiniAppSites(makeDoc(bad))).toEqual([]);
      expect(isEligibleGithubActivityDocument(makeDoc(bad))).toBe(false);
    }

    // Legacy single-site helper remains intact.
    const xDoc = makeDoc(
      {
        slug: "x-ai-digest",
        shippedTemplateKind: "x_ai_digest",
        release: { ...aiDailyRelease, packageId: "mashellhan.x-ai-digest", requires: ["daily-x-site-v1"] },
      },
      [{ id: "b1", datasetId: "ds1", source: { schema: "main", table: "editions" }, fields: {}, queries: {} }],
    );
    expect(managedMiniAppSite(xDoc)).toBe("daily-x");
    expect(managedMiniAppSites(xDoc)).toEqual(["daily-x"]);
    expect(sameManagedMiniAppSites(["daily-x", "github-activity"], ["daily-x", "github-activity"])).toBe(true);
    expect(sameManagedMiniAppSites(["daily-x"], ["daily-x", "github-activity"])).toBe(false);
  });

  it("switches cleanly between daily-x and github-activity without iframe reuse or cross-site status leaks", () => {
    const ref = { current: frameBox };
    const onGithubSelection = vi.fn();
    let currentView: MiniAppSiteView;
    const presentation = createMiniAppSitePresentation({
      sites: ["daily-x", "github-activity"],
      isCurrent: () => true,
      onGithubSelection,
      onView(view) {
        currentView = view;
        root.render(createElement(MiniAppSiteOverlay, { frameBox: ref, view }));
      },
    });
    const received = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => {});
    const send = (target: string, opening: number, patch: Record<string, unknown> = {}) => act(() => {
      presentation.receive(
        message({ mausMiniApp: 1, type: "site-show", id: `req:${target}:${opening}`, site: target, viewport, opening, ...patch }),
        iframe,
        true,
      );
    });
    const watch = (target: MiniAppReportSite) => {
      const element = host.querySelector<HTMLIFrameElement>(`[data-mini-app-report-frame="${target}"]`)!;
      expect(element).not.toBeNull();
      const postMessage = vi.fn<(data: { nonce: string }, origin: string) => void>();
      const source = { postMessage } as unknown as Window;
      Object.defineProperty(element, "contentWindow", { configurable: true, value: source });
      const load = () => {
        act(() => element.dispatchEvent(new Event("load")));
        return postMessage.mock.calls.at(-1)![0].nonce;
      };
      const notify = (data: Record<string, unknown>) => act(() => {
        window.dispatchEvent(message({ [MINI_APP_REPORT_SITES[target].channel]: 1, ...data }, source, "https://mxhan.com"));
      });
      return { element, load, notify };
    };

    // Unauthorized site is denied.
    send("mojo-poetry", 1);
    expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ error: "This site is unavailable." }), "*");
    expect(host.querySelector("iframe")).toBeNull();

    // 1. Open daily-x (opening 1) and verify ready status.
    send("daily-x", 1);
    const dailyX1 = watch("daily-x");
    const dailyXView1 = currentView!;
    const dailyXNonce = dailyX1.load();
    dailyX1.notify({ type: "ready", path: "/x/20261223/", nonce: dailyXNonce });
    expect(received).toHaveBeenLastCalledWith({ mausMiniApp: 1, type: "site-status", site: "daily-x", opening: 1, phase: "ready" }, "*");

    // While daily-x is active, background githubSelection update is allowed.
    expect(presentation.setGithubSelection({ editionKey: "2026-12-23", repo: "example/repo" })).toBe(true);

    // 2. Switch directly to github-activity (independent opening 1) -> fresh iframe, uses updated selection URL.
    send("github-activity", 1);
    const github1 = watch("github-activity");
    expect(github1.element).not.toBe(dailyX1.element);
    expect(github1.element.getAttribute("src")).toBe("https://mxhan.com/github/20261223/example/repo/");
    expect(github1.element.getAttribute("name")).toBe(MINI_APP_REPORT_SITES["github-activity"].name);

    // Stale signal from old daily-x view must be dropped and never leak site-status.
    const callsBeforeStale = received.mock.calls.length;
    if ("signal" in dailyXView1) dailyXView1.signal("failed");
    expect(received.mock.calls).toHaveLength(callsBeforeStale);

    // Hiding daily-x while github-activity is active must not hide github-activity.
    send("daily-x", 1, { viewport: null });
    expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ error: "This site is unavailable." }), "*");
    expect(host.querySelector<HTMLElement>('[data-mini-app-site="github-activity"]')?.hidden).toBe(false);

    // Complete github-activity handshake; setGithubSelection is blocked while github-activity is visible.
    const ghNonce = github1.load();
    github1.notify({ type: "ready", path: "/github/20261223/example/repo/", editionKey: "2026-12-23", repo: "example/repo", nonce: ghNonce });
    expect(received).toHaveBeenLastCalledWith({ mausMiniApp: 1, type: "site-status", site: "github-activity", opening: 1, phase: "ready" }, "*");
    expect(presentation.setGithubSelection({ editionKey: "2026-12-22", repo: "example/other" })).toBe(false);

    // 3. Switch back to daily-x with monotonic opening 2 (stale opening 1 rejected).
    send("daily-x", 1);
    expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ error: "This site is unavailable." }), "*");
    send("daily-x", 2);
    const dailyX2 = watch("daily-x");
    expect(dailyX2.element).not.toBe(github1.element);
    expect(dailyX2.element).not.toBe(dailyX1.element);
    const dailyXNonce2 = dailyX2.load();
    dailyX2.notify({ type: "ready", path: "/x/", nonce: dailyXNonce2 });
    expect(received).toHaveBeenLastCalledWith({ mausMiniApp: 1, type: "site-status", site: "daily-x", opening: 2, phase: "ready" }, "*");
  });
});
