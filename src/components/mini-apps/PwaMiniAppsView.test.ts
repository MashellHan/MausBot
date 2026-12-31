// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../shared/mini-apps";
import { setLocale } from "@/lib/i18n";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { clearMiniAppClientCache } from "./mini-app-client-cache";
import { clearAllMiniAppPwaCache } from "./mini-app-pwa-idb";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  requestedMiniAppId: null as string | null,
  visible: true,
  liveHandler: null as null | {
    onAppChanged: (e: { appId: string; revision: number; templateVersion: number; status: "active" | "archived" }) => void;
    onDataChanged: (e: { datasetId: string; revision: number }) => void;
    onMissed: () => void;
  },
}));

vi.mock("@/state/store", () => ({
  api: fixture.api,
  ApiError: class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) {
      super(message);
    }
  },
  useStore: () => ({
    state: { requestedMiniAppId: fixture.requestedMiniAppId },
    dispatch: fixture.dispatch,
  }),
}));

vi.mock("@/lib/page-visible", () => ({ usePageVisible: () => fixture.visible }));

vi.mock("./mini-app-live-sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./mini-app-live-sync")>()),
  useMiniAppLiveSync: (options: typeof fixture.liveHandler & { enabled: boolean }) => {
    fixture.liveHandler = options.enabled ? options : null;
  },
}));

vi.mock("./HongguoView", () => ({
  HongguoView: ({ document }: { document: MiniAppDocument }) =>
    createElement("div", { "data-testid": "hongguo-view", "data-app-id": document.app.id }),
}));

vi.mock("./MiniAppDashboard", () => ({
  MiniAppDashboard: ({ document, onChanged }: { document: MiniAppDocument; onChanged?: () => void }) =>
    createElement("div", { "data-testid": "mini-app-dashboard", "data-kind": document.app.dashboard?.kind ?? "" },
      createElement("button", { type: "button", "data-trigger-changed": "", onClick: onChanged }, "Changed")),
}));

import { PwaMiniAppsView } from "./PwaMiniAppsView";

const appOne: MiniAppSummary = {
  id: "ashare-paper-portfolio",
  slug: "ashare-paper-portfolio",
  title: "Paper Portfolio",
  description: "Track A-share positions and very long description that should not appear on the grid card",
  status: "active",
  revision: 4,
  templateVersion: 1,
  publisherBotIds: ["finance-bot"],
  createdAt: 1,
  updatedAt: 2,
};

const appTwo: MiniAppSummary = {
  id: "bookkeeping",
  slug: "bookkeeping",
  title: "Bookkeeping",
  description: "Personal ledger",
  status: "active",
  revision: 2,
  templateVersion: 1,
  publisherBotIds: [],
  createdAt: 1,
  updatedAt: 2,
};

const usageSummary: MiniAppSummary = {
  id: "usage-app",
  slug: "usage",
  title: "Activities",
  description: "Local PR, commit and token activity.",
  status: "active",
  revision: 5,
  templateVersion: 1,
  dashboardIdentity: "usage",
  dashboard: {
    kind: "usage",
    renderer: "native",
    htmlRole: "fallback-only",
    editableFields: ["title", "description"],
    resources: ["usage"],
  },
  publisherBotIds: [],
  createdAt: 1,
  updatedAt: 2,
};

const hongguoSummary: MiniAppSummary = {
  id: "hongguo-app",
  slug: "hongguo",
  title: "Hongguo",
  description: "Short dramas",
  status: "active",
  revision: 1,
  templateVersion: 1,
  nativeIdentity: "hongguo",
  nativeKind: "hongguo",
  publisherBotIds: [],
  createdAt: 1,
  updatedAt: 2,
};

const docOne: MiniAppDocument = {
  app: appOne,
  html: "<!DOCTYPE html><html><body><p>Portfolio</p></body></html>",
  versions: [{ version: 1, createdAt: 1, title: "Paper Portfolio" }],
  bindings: [],
};

const docTwo: MiniAppDocument = {
  app: appTwo,
  html: "<!DOCTYPE html><html><body><p>Ledger</p></body></html>",
  versions: [{ version: 1, createdAt: 1, title: "Bookkeeping" }],
  bindings: [],
};

const stateOne: MiniAppState = {
  appId: appOne.id,
  revision: appOne.revision,
  templateVersion: appOne.templateVersion,
  status: "active",
  data: [{ datasetId: "ds_1", revision: 3 }],
};

const stateTwo: MiniAppState = {
  appId: appTwo.id,
  revision: appTwo.revision,
  templateVersion: appTwo.templateVersion,
  status: "active",
  data: [],
};

let container: HTMLDivElement;
let root: Root;

const renderView = async () => {
  await act(async () => root.render(createElement(PwaMiniAppsView)));
};

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearMiniAppClientCache();
  setActivePwaAuth({
    ownerKey: "https://relay.mxhan.com::env::s1",
    relayUrl: "https://relay.mxhan.com",
    token: "omb_sess_1",
    deviceId: "d1",
    environmentId: "env",
    sessionId: "s1",
    serverName: "Mac",
    scopes: ["client"],
    pairedAt: 1,
  });
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.requestedMiniAppId = null;
  fixture.visible = true;
  fixture.liveHandler = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  clearMiniAppClientCache();
  await clearAllMiniAppPwaCache().catch(() => undefined);
  setActivePwaAuth(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PwaMiniAppsView", () => {
  it("renders a flat 2-column grid (<=3 data points, no shadows) and fullscreen runner with SidebarPopoverMenu switcher", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne, appTwo] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appTwo.id}/bootstrap` && init?.method === "POST") return { state: stateTwo, document: docTwo, notModified: false, etag: '"e2"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      if (path === `/api/mini-apps/${appTwo.id}/state`) return stateTwo;
      if (path === `/api/mini-apps/${appTwo.id}`) return docTwo;
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();

    const main = container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')!;
    expect(main.dataset.view).toBe("grid");
    const gridHeader = main.querySelector("header")!;
    expect(gridHeader.className).toContain("ps-14");
    expect(gridHeader.className).toContain("md:ps-4");
    expect(gridHeader.className).toContain("pe-4");
    expect(gridHeader.className).not.toContain("pl-14");
    expect(gridHeader.className).not.toContain("pr-4");
    expect(gridHeader.className).not.toContain("env(safe-area-inset-top");

    const openOne = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appOne.id}"]`)!;
    expect(openOne.textContent).toContain("Paper Portfolio");
    expect(openOne.textContent).toContain("Data app");
    expect(openOne.textContent).not.toContain("Track A-share positions");
    expect(openOne.className).toContain("min-h-[44px]");
    expect(openOne.className).toContain("text-start");
    expect(openOne.className).not.toContain("text-left");
    expect(openOne.className).toContain("motion-reduce:transition-none");
    expect(openOne.className).toContain("focus-visible:outline-focus");
    expect(openOne.className).not.toContain("focus-visible:outline-accent");

    const openTwo = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appTwo.id}"]`)!;
    expect(openTwo.className).toContain("pe-10");
    expect(openTwo.className).toContain("touch:pe-12");
    expect(openTwo.className).not.toContain("pr-10");

    const pinTwo = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-pin="${appTwo.id}"]`)!;
    expect(pinTwo.className).toContain("end-1.5");
    expect(pinTwo.className).not.toContain("right-1.5");
    expect(pinTwo.className).toContain("motion-reduce:transition-none");
    expect(pinTwo.className).toContain("focus-visible:outline-focus");

    const cardOne = container.querySelector<HTMLElement>(`[data-pwa-mini-app-card="${appOne.id}"]`)!;
    expect(cardOne.closest("[data-pwa-scroll-container]")).not.toBeNull();
    expect(cardOne.className).not.toContain("shadow-");
    expect(cardOne.className).toContain("motion-reduce:transition-none");
    expect(cardOne.innerHTML).not.toContain("font-bold");

    await act(async () => openOne.click());

    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps", appId: appOne.id });
    expect(container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')!.dataset.view).toBe("runner");
    const runnerHeader = container.querySelector("header")!;
    expect(runnerHeader.className).toContain("px-3");
    expect(runnerHeader.className).not.toContain("ps-14");
    expect(runnerHeader.className).not.toContain("pl-14");
    expect(runnerHeader.className).not.toContain("env(safe-area-inset-top");
    expect(container.innerHTML).not.toContain("env(safe-area-inset-bottom");
    expect(runnerHeader.textContent).toContain("Paper Portfolio");
    expect(runnerHeader.innerHTML).not.toContain("text-[15px]");
    expect(runnerHeader.innerHTML).not.toContain("focus-visible:outline-accent");
    expect(runnerHeader.innerHTML).toContain("focus-visible:outline-focus");
    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
    expect(runnerHeader.querySelector("select")).toBeNull();

    // Open SidebarPopoverMenu app switcher and switch directly to appTwo
    const switcherTrigger = runnerHeader.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
    await act(async () => switcherTrigger.click());
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    const switchToTwo = menu.querySelector<HTMLButtonElement>(`[data-menu-key="${appTwo.id}"]`)!;
    await act(async () => switchToTwo.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps", appId: appTwo.id });
    expect(container.querySelector("header")!.textContent).toContain("Bookkeeping");

    // Back via SidebarPopoverMenu item ("All Mini Apps") returns to grid and clears appId
    await act(async () => container.querySelector<HTMLButtonElement>('header button[aria-haspopup="menu"]')!.click());
    const backMenuItem = document.body.querySelector<HTMLButtonElement>('[data-menu-key="__back_to_grid__"]')!;
    await act(async () => backMenuItem.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps", appId: null });
    expect(container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')!.dataset.view).toBe("grid");
  });

  it("opens requestedMiniAppId directly in runner view and returns via back button", async () => {
    fixture.requestedMiniAppId = appOne.id;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    expect(container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')!.dataset.view).toBe("runner");
    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();

    const back = container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-back]")!;
    expect(back.className).toContain("size-11");
    await act(async () => back.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps", appId: null });
    expect(container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')!.dataset.view).toBe("grid");
  });

  it("pins an app to top, supports explicit Sort mode with move-up/down, and rolls back on failure", async () => {
    let failOrder = false;
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne, appTwo] };
      if (path === "/api/mini-apps/order" && init?.method === "PUT") {
        if (failOrder) throw new Error("Network error");
        const parsed = JSON.parse(String(init.body)) as { appIds: string[] };
        const byId = new Map([[appOne.id, appOne], [appTwo.id, appTwo]]);
        return { apps: parsed.appIds.map((id) => byId.get(id)!) };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    const cardIds = () => [...container.querySelectorAll<HTMLElement>("[data-pwa-mini-app-card]")].map((el) => el.dataset.pwaMiniAppCard);
    expect(cardIds()).toEqual([appOne.id, appTwo.id]);

    const pinBtn = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-pin="${appTwo.id}"]`)!;
    await act(async () => pinBtn.click());
    expect(cardIds()).toEqual([appTwo.id, appOne.id]);

    // Enter explicit Sort mode and move appOne back up
    const sortBtn = container.querySelector<HTMLButtonElement>("[data-pwa-mini-apps-sort]")!;
    await act(async () => sortBtn.click());
    expect(sortBtn.getAttribute("aria-pressed")).toBe("true");
    const moveUp = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-move-up="${appOne.id}"]`)!;
    expect(moveUp.parentElement?.className).toContain("end-1.5");
    expect(moveUp.parentElement?.className).not.toContain("right-1.5");
    expect(moveUp.className).toContain("focus-visible:outline-focus");
    await act(async () => moveUp.click());
    expect(cardIds()).toEqual([appOne.id, appTwo.id]);

    // Exit Sort mode back to normal pin buttons and test rollback on order error
    await act(async () => sortBtn.click());
    failOrder = true;
    const pinTwoBtn = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-pin="${appTwo.id}"]`)!;
    await act(async () => pinTwoBtn.click());
    expect(cardIds()).toEqual([appOne.id, appTwo.id]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not update Mini App order.");
  });

  it("renders empty state, retryable errors, and runs hongguo & native usage apps without desktopRequired block in Remote PWA", async () => {
    let phase: "error" | "empty" | "apps" = "error";
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") {
        if (phase === "error") throw new Error("Gateway unreachable");
        if (phase === "empty") return { apps: [] };
        return { apps: [hongguoSummary, usageSummary] };
      }
      if (path === `/api/mini-apps/${hongguoSummary.id}/bootstrap` && init?.method === "POST") {
        return {
          state: { appId: hongguoSummary.id, revision: 1, templateVersion: 1, status: "active", data: [] },
          document: { app: hongguoSummary, html: "<html></html>", versions: [], bindings: [] },
          notModified: false,
          etag: '"eh"',
        };
      }
      if (path === `/api/mini-apps/${usageSummary.id}/bootstrap` && init?.method === "POST") {
        return {
          state: { appId: usageSummary.id, revision: 5, templateVersion: 1, status: "active", data: [] },
          document: { app: usageSummary, html: "<html></html>", versions: [], bindings: [] },
          notModified: false,
          etag: '"eu"',
        };
      }
      if (path === `/api/mini-apps/${hongguoSummary.id}/state`) {
        return { appId: hongguoSummary.id, revision: 1, templateVersion: 1, status: "active", data: [] };
      }
      if (path === `/api/mini-apps/${hongguoSummary.id}`) {
        return { app: hongguoSummary, html: "<html></html>", versions: [], bindings: [] };
      }
      if (path === `/api/mini-apps/${usageSummary.id}/state`) {
        return { appId: usageSummary.id, revision: 5, templateVersion: 1, status: "active", data: [] };
      }
      if (path === `/api/mini-apps/${usageSummary.id}`) {
        return { app: usageSummary, html: "<html></html>", versions: [], bindings: [] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Gateway unreachable");

    phase = "empty";
    const retryBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    await act(async () => retryBtn.click());
    expect(container.querySelector("[data-pwa-mini-apps-empty]")).not.toBeNull();
    expect(container.textContent).toContain("No Mini Apps yet");

    phase = "apps";
    await act(async () => container.querySelector<HTMLButtonElement>("[data-pwa-mini-apps-refresh]")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${hongguoSummary.id}"]`)!.click());
    expect(container.querySelector('[data-testid="hongguo-view"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Open the desktop app to view or install Mini Apps.");

    await act(async () => container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-back]")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${usageSummary.id}"]`)!.click());
    expect(container.querySelector('[data-testid="mini-app-dashboard"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Open the desktop app to view or install Mini Apps.");
  });

  it("preserves fetched document and state when requestedMiniAppId syncs after openApp", async () => {
    let docCalls = 0;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne, appTwo] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        const body = JSON.parse(init.body ?? "{}") as { knownEtag?: string };
        if (body.knownEtag === '"e1"') return { state: stateOne, document: null, notModified: true, etag: '"e1"' };
        docCalls += 1;
        return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      }
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) {
        docCalls += 1;
        return docOne;
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    const openOne = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appOne.id}"]`)!;
    await act(async () => openOne.click());

    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
    const callsAfterOpen = docCalls;

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
    expect(container.textContent).not.toContain("Opening app…");
    expect(docCalls).toBe(callsAfterOpen);
  });

  it("responds to live data-changed events while viewing a Mini App", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    const iframe = container.querySelector("iframe")!;
    const view = iframe.contentWindow ?? ({ postMessage: vi.fn() } as unknown as Window);
    if (!iframe.contentWindow) Object.defineProperty(iframe, "contentWindow", { value: view, configurable: true });
    const posted = vi.spyOn(view, "postMessage");

    act(() => {
      fixture.liveHandler?.onDataChanged({ datasetId: "ds_1", revision: 9 });
    });

    expect(posted).toHaveBeenCalledWith({ mausMiniApp: 1, type: "data-changed" }, "*");
  });

  it("remounts only the active Mini App iframe when the runner Refresh button is clicked", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    const firstIframe = container.querySelector("iframe");
    expect(firstIframe).not.toBeNull();

    const refreshBtn = container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-refresh]")!;
    await act(async () => refreshBtn.click());

    const secondIframe = container.querySelector("iframe");
    expect(secondIframe).not.toBeNull();
    expect(secondIframe).not.toBe(firstIframe);
    expect(container.querySelector<HTMLElement>('[data-testid="pwa-mini-apps-view"]')?.dataset.view).toBe("runner");
  });

  it("reloads the active Mini App only when the view is visible in runner mode and mounted", async () => {
    const listeners = new Set<() => void>();
    const prevOgb = window.ogb;
    vi.stubGlobal("ogb", {
      platform: "darwin",
      app: { version: "fixture", ownPage: true, blocksOpaqueFrameNavigation: true },
      onMiniAppReload: (cb: () => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
    });
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    try {
      await renderView();
      expect(container.querySelector('[data-testid="pwa-mini-apps-view"]')?.getAttribute("data-mini-app-surface")).toBe("true");
      const appsCallsBefore = fixture.api.mock.calls.filter(([path]) => path === "/api/mini-apps").length;
      for (const cb of listeners) await act(async () => cb());
      expect(container.querySelector("iframe")).toBeNull();
      expect(fixture.api.mock.calls.filter(([path]) => path === "/api/mini-apps").length).toBeGreaterThan(appsCallsBefore);

      await act(async () => container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appOne.id}"]`)!.click());
      const firstIframe = container.querySelector("iframe");
      expect(firstIframe?.getAttribute("name")).toBe(`maus-mini-app:${appOne.id}`);

      container.setAttribute("hidden", "");
      for (const cb of listeners) await act(async () => cb());
      expect(container.querySelector("iframe")).toBe(firstIframe);

      container.removeAttribute("hidden");
      for (const cb of listeners) await act(async () => cb());
      const secondIframe = container.querySelector("iframe");
      expect(secondIframe).not.toBeNull();
      expect(secondIframe).not.toBe(firstIframe);
    } finally {
      container.removeAttribute("hidden");
      vi.stubGlobal("ogb", prevOgb);
    }
  });

  it("pairs loading spinners with motion-reduce:animate-none", async () => {
    let releaseInventory: () => void = () => {};
    const pendingInventory = new Promise<void>((resolve) => { releaseInventory = resolve; });
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") {
        await pendingInventory;
        return { apps: [appOne] };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await act(async () => {
      root.render(createElement(PwaMiniAppsView));
      await Promise.resolve();
      await Promise.resolve();
    });

    const spinners = [...container.querySelectorAll("svg.animate-spin")];
    expect(spinners.length).toBeGreaterThanOrEqual(1);
    for (const spinner of spinners) {
      expect(spinner.getAttribute("class")).toContain("motion-reduce:animate-none");
    }

    await act(async () => {
      releaseInventory();
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  it("hides Dev Mode and Ask Bot controls in Remote PWA runner", async () => {
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    expect(container.querySelector('[data-testid="pwa-mini-apps-view"]')?.getAttribute("data-view")).toBe("runner");
    expect(container.querySelector("[data-mini-app-dev-toggle]")).toBeNull();
    expect(container.querySelector("[data-mini-app-dev-drawer]")).toBeNull();
  });

  it("checks for Mini App package updates, applies an available update, and refreshes the document", async () => {
    let updated = false;
    const postBodies: Array<Record<string, unknown>> = [];
    const updatedApp: MiniAppSummary = { ...appOne, revision: 5, templateVersion: 2 };
    const updatedState: MiniAppState = { ...stateOne, revision: 5, templateVersion: 2 };
    const updatedDoc: MiniAppDocument = {
      ...docOne,
      app: updatedApp,
      html: "<!DOCTYPE html><html><body><p>Portfolio v2</p></body></html>",
    };

    fixture.api.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [updated ? updatedApp : appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && options?.method === "POST") {
        return {
          state: updated ? updatedState : stateOne,
          document: updated ? updatedDoc : docOne,
          notModified: false,
          etag: updated ? '"e5"' : '"e4"',
        };
      }
      if (path === `/api/mini-apps/${appOne.id}/state`) return updated ? updatedState : stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return updated ? updatedDoc : docOne;
      if (path === `/api/mini-apps/${appOne.id}/update` && options?.method === "POST") {
        postBodies.push(JSON.parse(options.body ?? "{}") as Record<string, unknown>);
        updated = true;
        return { app: updatedApp };
      }
      if (path === `/api/mini-apps/${appOne.id}/update`) {
        return {
          installedVersion: "1.0.0",
          status: "available",
          available: { appVersion: "1.1.0", sourceCommit: "abc1234" },
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    const checkBtn = container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-check-update]")!;
    expect(checkBtn).not.toBeNull();
    await act(async () => checkBtn.click());

    const toast = container.querySelector('[data-testid="mini-app-update-toast"]');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain("1.1.0");
    expect(container.querySelector("[data-pwa-mini-app-update-dot]")).not.toBeNull();

    const firstIframe = container.querySelector("iframe");
    const applyBtn = container.querySelector<HTMLButtonElement>("[data-mini-app-update-action]")!;
    await act(async () => applyBtn.click());

    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toMatchObject({
      appVersion: "1.1.0",
      sourceCommit: "abc1234",
      expectedRevision: 4,
    });
    expect(typeof postBodies[0]?.requestKey).toBe("string");
    expect(container.querySelector('[data-testid="mini-app-update-toast"]')).toBeNull();
    const status = container.querySelector("[data-pwa-mini-app-update-status]");
    expect(status?.textContent).toContain("1.1.0");
    const secondIframe = container.querySelector("iframe");
    expect(secondIframe).not.toBeNull();
    expect(secondIframe).not.toBe(firstIframe);
  });

  it("shows non-destructive status notices when already current, custom, incompatible, unavailable, or 403", async () => {
    let nextUpdateReply: () => unknown = () => ({ installedVersion: "1.0.0", status: "current", available: null });
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") return { environmentId: "env-1" };
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      if (path === `/api/mini-apps/${appOne.id}/update`) return nextUpdateReply();
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    const checkBtn = () => container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-check-update]")!;

    for (const status of ["current", "custom", "incompatible", "unavailable"] as const) {
      nextUpdateReply = () => ({ installedVersion: "1.0.0", status, available: null });
      await act(async () => checkBtn().click());
      const banner = container.querySelector("[data-pwa-mini-app-update-status]");
      expect(banner, `expected status banner for ${status}`).not.toBeNull();
      expect(banner?.getAttribute("data-tone")).toBe("neutral");
      expect(container.querySelector("iframe")).not.toBeNull();
    }

    nextUpdateReply = () => {
      throw new Error("Forbidden");
    };
    await act(async () => checkBtn().click());
    const errBanner = container.querySelector("[data-pwa-mini-app-update-status]");
    expect(errBanner?.getAttribute("data-tone")).toBe("error");
    expect(errBanner?.textContent).toContain("Forbidden");
    expect(container.querySelector("iframe")).not.toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-update-status-dismiss]")!.click());
    expect(container.querySelector("[data-pwa-mini-app-update-status]")).toBeNull();
  });

  it("initializes storageKey synchronously from PWA auth, calls POST /bootstrap without waiting for /api/mini-apps, and reuses shared cache across remounts", async () => {
    let releaseInventory!: () => void;
    const inventoryHold = new Promise<void>((resolve) => { releaseInventory = resolve; });
    const bootstrapBodies: Array<Record<string, unknown>> = [];

    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/.well-known/openmausbot/environment") {
        throw new Error("Should not fetch environment when getPwaAuth().environmentId is synchronously present");
      }
      if (path === "/api/mini-apps") {
        await inventoryHold;
        return { apps: [appOne, appTwo] };
      }
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        const parsed = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
        bootstrapBodies.push(parsed);
        if (parsed.knownEtag === '"etag-v4"') {
          return { state: stateOne, document: null, notModified: true, etag: '"etag-v4"' };
        }
        return { state: stateOne, document: docOne, notModified: false, etag: '"etag-v4"' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    // Open appOne directly while /api/mini-apps is still pending: iframe mounts immediately from POST /bootstrap.
    fixture.requestedMiniAppId = appOne.id;
    await act(async () => {
      root.render(createElement(PwaMiniAppsView));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
    expect(bootstrapBodies).toEqual([{ includeInitialData: true, includeKv: true, includeDashboard: true }]);
    expect(fixture.api.mock.calls.some(([p]) => p === "/.well-known/openmausbot/environment")).toBe(false);

    releaseInventory();
    await act(async () => { await Promise.resolve(); });

    // Unmount and remount (simulating bottom-tab switch Chats <-> Mini Apps): shared cache mounts iframe immediately and sends knownEtag.
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderView();

    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
    expect(bootstrapBodies).toHaveLength(2);
    expect(bootstrapBodies[1]).toEqual({
      knownEtag: '"etag-v4"',
      knownRevision: appOne.revision,
      knownTemplateVersion: appOne.templateVersion,
      includeInitialData: true,
      includeKv: true,
      includeDashboard: true,
    });
  });

  it("clears shared memory and IDB caches on 401/403 during bootstrap", async () => {
    const { ApiError } = await import("@/state/store");
    const { miniAppClientCache } = await import("./mini-app-client-cache");
    const scopeKey = "omb-mini-app:env";
    miniAppClientCache(scopeKey).setDocument(docOne, '"etag-v4"');
    miniAppClientCache(scopeKey).setState(stateOne);

    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        throw new ApiError("Unauthorized", 401);
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    expect(miniAppClientCache(scopeKey).docCount).toBe(0);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });

  it("falls back to parallel /state + /:id when an older host returns 404 for POST /bootstrap", async () => {
    const { ApiError } = await import("@/state/store");
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/api/mini-apps") return { apps: [appOne] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        throw new ApiError("Not Found", 404);
      }
      if (path === `/api/mini-apps/${appOne.id}/state`) return stateOne;
      if (path === `/api/mini-apps/${appOne.id}`) return docOne;
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();
    expect(container.querySelector('[data-testid="mini-app-frame"] iframe')).not.toBeNull();
  });

  it("invalidates memory and IDB caches when onChanged fires before reloading bootstrap", async () => {
    const { miniAppClientCache } = await import("./mini-app-client-cache");
    const idbMod = await import("./mini-app-pwa-idb");
    const invalidateSpy = vi.spyOn(idbMod, "invalidateCachedMiniAppInIdb");
    const bootstrapBodies: Array<Record<string, unknown>> = [];
    const usageDoc: MiniAppDocument = { app: usageSummary, html: "<html></html>", versions: [], bindings: [] };
    const usageState: MiniAppState = { appId: usageSummary.id, revision: 5, templateVersion: 1, status: "active", data: [] };

    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/mini-apps") return { apps: [usageSummary] };
      if (path === `/api/mini-apps/${usageSummary.id}/bootstrap` && init?.method === "POST") {
        bootstrapBodies.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
        return { state: usageState, document: usageDoc, notModified: false, etag: '"eu5"' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = usageSummary.id;
    await renderView();

    const scopeKey = "omb-mini-app:env";
    expect(miniAppClientCache(scopeKey).getLatestDocument(usageSummary.id)).not.toBeNull();

    const triggerBtn = container.querySelector<HTMLButtonElement>("[data-trigger-changed]")!;
    await act(async () => triggerBtn.click());

    expect(invalidateSpy).toHaveBeenCalledWith(scopeKey, usageSummary.id);
    expect(bootstrapBodies).toHaveLength(2);
    expect(bootstrapBodies[1]).toEqual({ includeInitialData: true, includeKv: true, includeDashboard: true });
  });

  it("aborts in-flight hover prefetch on 401 revocation or app update so stale responses never repopulate cache or IDB", async () => {
    const { ApiError } = await import("@/state/store");
    const { miniAppClientCache } = await import("./mini-app-client-cache");
    const idbMod = await import("./mini-app-pwa-idb");
    const writeDocSpy = vi.spyOn(idbMod, "writeCachedMiniAppDocument");
    const writeStateSpy = vi.spyOn(idbMod, "writeCachedMiniAppState");
    const scopeKey = "omb-mini-app:env";

    // Case 1: 401 revocation cancels in-flight hover prefetch before it resolves.
    let resolveHover1!: (value: unknown) => void;
    let hoverSignal1: AbortSignal | undefined;
    let failInventory = false;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; signal?: AbortSignal }) => {
      if (path === "/api/mini-apps") {
        if (failInventory) throw new ApiError("Unauthorized", 401);
        return { apps: [appOne, appTwo] };
      }
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        hoverSignal1 = init.signal;
        return new Promise((resolve) => { resolveHover1 = resolve; });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    const openOne = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appOne.id}"]`)!;
    await act(async () => {
      openOne.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      await Promise.resolve();
    });
    expect(hoverSignal1).toBeDefined();
    expect(hoverSignal1?.aborted).toBe(false);

    writeDocSpy.mockClear();
    writeStateSpy.mockClear();
    failInventory = true;
    await act(async () => {
      fixture.liveHandler?.onAppChanged({ appId: appOne.id, revision: 4, templateVersion: 1, status: "active" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hoverSignal1?.aborted).toBe(true);

    resolveHover1({ state: stateOne, document: docOne, notModified: false, etag: '"stale-1"' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(miniAppClientCache(scopeKey).getLatestDocument(appOne.id)).toBeNull();
    expect(miniAppClientCache(scopeKey).getState(appOne.id)).toBeNull();
    expect(writeDocSpy).not.toHaveBeenCalled();
    expect(writeStateSpy).not.toHaveBeenCalled();

    // Case 2: applyAppUpdate cancels an in-flight prefetch for that app so its stale doc/state never overwrites cache.
    await act(async () => root.unmount());
    root = createRoot(container);
    clearMiniAppClientCache();
    writeDocSpy.mockClear();
    writeStateSpy.mockClear();

    const updatedApp: MiniAppSummary = { ...appOne, revision: 5, templateVersion: 2 };
    const updatedState: MiniAppState = { ...stateOne, revision: 5, templateVersion: 2 };
    const updatedDoc: MiniAppDocument = {
      ...docOne,
      app: updatedApp,
      html: "<!DOCTYPE html><html><body><p>Portfolio v2</p></body></html>",
    };
    let updated = false;
    let resolveHover2!: (value: unknown) => void;
    let hoverSignal2: AbortSignal | undefined;
    let bootstrapCall = 0;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; signal?: AbortSignal }) => {
      if (path === "/api/mini-apps") return { apps: [updated ? updatedApp : appOne, appTwo] };
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        bootstrapCall += 1;
        if (bootstrapCall === 1) {
          hoverSignal2 = init.signal;
          return new Promise((resolve) => { resolveHover2 = resolve; });
        }
        return {
          state: updated ? updatedState : stateOne,
          document: updated ? updatedDoc : docOne,
          notModified: false,
          etag: updated ? '"e5"' : '"e4"',
        };
      }
      if (path === `/api/mini-apps/${appOne.id}/update` && init?.method === "POST") {
        updated = true;
        return { app: updatedApp };
      }
      if (path === `/api/mini-apps/${appOne.id}/update`) {
        return {
          installedVersion: "1.0.0",
          status: "available",
          available: { appVersion: "1.1.0", sourceCommit: "abc1234" },
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    await renderView();
    // Start hover prefetch on appOne, then open appOne and apply an update while the hover prefetch is still pending.
    const cardOneBtn = container.querySelector<HTMLButtonElement>(`[data-pwa-mini-app-open="${appOne.id}"]`)!;
    await act(async () => {
      cardOneBtn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      await Promise.resolve();
    });
    expect(hoverSignal2).toBeDefined();
    expect(hoverSignal2?.aborted).toBe(false);

    await act(async () => cardOneBtn.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-check-update]")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[data-mini-app-update-action]")!.click());

    expect(hoverSignal2?.aborted).toBe(true);
    expect(miniAppClientCache(scopeKey).getLatestDocument(appOne.id)?.doc.app.revision).toBe(5);

    writeDocSpy.mockClear();
    writeStateSpy.mockClear();
    resolveHover2({ state: stateOne, document: docOne, notModified: false, etag: '"e4-stale"' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(miniAppClientCache(scopeKey).getLatestDocument(appOne.id)?.doc.app.revision).toBe(5);
    expect(miniAppClientCache(scopeKey).getState(appOne.id)?.revision).toBe(5);
    expect(writeDocSpy).not.toHaveBeenCalled();
    expect(writeStateSpy).not.toHaveBeenCalled();
  });

  it("re-runs sync under the resolved environment scopeKey after late resolution and clears __default__ on revocation", async () => {
    const { ApiError } = await import("@/state/store");
    const { miniAppClientCache } = await import("./mini-app-client-cache");
    const idbMod = await import("./mini-app-pwa-idb");
    const writeDocSpy = vi.spyOn(idbMod, "writeCachedMiniAppDocument");
    const writeStateSpy = vi.spyOn(idbMod, "writeCachedMiniAppState");
    const readBundleSpy = vi.spyOn(idbMod, "readCachedMiniAppBundle");

    setActivePwaAuth(null);
    let resolveEnv!: (value: { environmentId: string }) => void;
    let failAuth = false;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string }) => {
      if (path === "/.well-known/openmausbot/environment") {
        return new Promise((resolve) => { resolveEnv = resolve; });
      }
      if (path === "/api/mini-apps") {
        if (failAuth) throw new ApiError("Unauthorized", 401);
        return { apps: [appOne] };
      }
      if (path === `/api/mini-apps/${appOne.id}/bootstrap` && init?.method === "POST") {
        if (failAuth) throw new ApiError("Unauthorized", 401);
        return { state: stateOne, document: docOne, notModified: false, etag: '"e1"' };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    fixture.requestedMiniAppId = appOne.id;
    await renderView();

    // Before environment resolves, sync wrote to the fallback "__default__" scope.
    expect(miniAppClientCache(null).getLatestDocument(appOne.id)?.doc.app.id).toBe(appOne.id);
    expect(miniAppClientCache("omb-mini-app:late-env").getLatestDocument(appOne.id)).toBeNull();
    expect(writeDocSpy).not.toHaveBeenCalled();

    // Resolving /.well-known/openmausbot/environment immediately re-triggers sync under "omb-mini-app:late-env".
    await act(async () => {
      resolveEnv({ environmentId: "late-env" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const resolvedKey = "omb-mini-app:late-env";
    expect(readBundleSpy).toHaveBeenCalledWith(resolvedKey, appOne.id);
    expect(miniAppClientCache(resolvedKey).getLatestDocument(appOne.id)?.doc.app.id).toBe(appOne.id);
    expect(miniAppClientCache(resolvedKey).getState(appOne.id)?.revision).toBe(stateOne.revision);
    expect(writeDocSpy).toHaveBeenCalledWith(resolvedKey, docOne, '"e1"');
    expect(writeStateSpy).toHaveBeenCalledWith(resolvedKey, stateOne);

    // Revocation clears both the resolved scope and any early "__default__" entries.
    failAuth = true;
    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-pwa-mini-app-refresh]")!.click();
    });
    expect(miniAppClientCache(resolvedKey).docCount).toBe(0);
    expect(miniAppClientCache(null).docCount).toBe(0);
  });
});
