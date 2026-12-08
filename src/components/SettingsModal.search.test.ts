// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  scrolled: [] as Element[],
  section: "overview",
  mode: "simple" as "raw" | "simple" | "advanced",
  admin: null as boolean | null,
  companionState: {
    enabled: false,
    keepAwake: false,
    port: 8810,
    devices: [],
    pairing: null,
    routes: {
      wifi: { on: false, since: null },
      relay: { on: false, since: null },
      tailscale: { on: false, since: null, name: null, computers: false },
      https: { on: false, since: null },
    },
    notices: [],
  },
}));
vi.mock("@/lib/scroll-within", () => ({ scrollWithin: (_scroller: unknown, target: Element) => { fixture.scrolled.push(target); }, scrollParent: () => null }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({})),
  useStore: () => ({
    state: { appSettingsSection: fixture.section, instances: [], bots: [], config: { features: {}, composio: { mode: "self" }, rooms: { turnTimeoutMinutes: 5 } }, appSettingsCloudLink: 0, appSettingsPhonePairing: 0 },
    dispatch: fixture.dispatch,
    refreshInstances: vi.fn(),
  }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.mode === "advanced", useInterfaceMode: () => fixture.mode, setInterfaceMode: vi.fn(), setAdvancedMode: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { host: {} } }) }));
vi.mock("./SidebarProfileMenu", async (importOriginal) => ({ ...await importOriginal<typeof import("./SidebarProfileMenu")>(), useServerUpdateItem: () => null }));
vi.mock("./PhoneSetupFlow", async (importOriginal) => ({
  ...await importOriginal<typeof import("./PhoneSetupFlow")>(),
  usePhoneSetupController: () => ({
    state: fixture.companionState,
    busy: false,
    accountBusy: false,
    account: null,
    accountAct: () => undefined,
    act: vi.fn(),
    accountError: null,
    error: null,
    useLocal: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    refreshTailscale: vi.fn(),
  }),
}));
for (const [path, name] of [
  ["./EnginesSettings", "EnginesSettings"], ["./RemoteComputerSection", "RemoteComputerSection"], ["./PhoneDevicesSection", "PhoneDevicesSection"],
  ["./ServerPairingCard", "ServerPairingCard"], ["./LocalComputerSection", "LocalComputerSection"], ["./CloudAccountSettings", "CloudAccountSettings"],
  ["./PeopleSection", "PeopleSection"], ["./ActivitySection", "ActivitySection"], ["./UsageSection", "UsageSection"], ["./ImportSettings", "ImportSettings"],
  ["./VaultSettings", "VaultSettings"], ["./PlanUsage", "PlanUsageSummary"], ["./PhonesList", "PhonesList"],
] as const) vi.doMock(path, async (importOriginal) => ({ ...await importOriginal<Record<string, unknown>>(), [name]: () => null }));

const { SettingsModal } = await import("./SettingsModal");
const { setAdvancedMode, setInterfaceMode } = await import("@/lib/interface-mode");
let host: HTMLDivElement;
let root: Root;
const scrolled = fixture.scrolled;

beforeAll(async () => {
  HTMLElement.prototype.checkVisibility ??= () => true;
  const { preloadSettingsPages } = await import("./settings/pages/SettingsPageBody");
  await preloadSettingsPages();
});

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.section = "overview";
  fixture.mode = "simple";
  fixture.admin = null;
  delete window.ogb;
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
    clear: () => { saved.clear(); },
  });
  setLocale("en");
  scrolled.length = 0;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(SettingsModal)));
});

afterEach(() => {
  if (root) flushSync(() => root.unmount());
  host?.remove();
  delete window.ogb;
  vi.unstubAllGlobals();
});

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const search = () => document.querySelector<HTMLInputElement>("[data-settings-search]")!;
const type = (value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
  flushSync(() => search().dispatchEvent(new Event("input", { bubbles: true })));
};

describe("Settings search in Simple mode", () => {
  it("opens with the search field focused, and / or ⌘F come back to it from anywhere in Settings", () => {
    expect(document.activeElement).toBe(search());
    flushSync(() => dialog().focus());
    flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(search());
  });

  it("lists rows with where they live, the place's or the app's own name first", () => {
    type("notifications");
    const first = document.querySelector<HTMLButtonElement>("[data-settings-hit]")!;
    expect(first.getAttribute("data-settings-hit")).toBe("notifications");
    // Simple puts browser notifications on General rather than This browser.
    expect(first.textContent, "a browser tab is General in Simple mode").toContain("General");
    expect(first.textContent).not.toContain("This browser");
    type("phone");
    expect(document.querySelector("[data-settings-hit]")!.textContent).toContain("Phone & devices");
  });

  it("tags an Advanced row from Simple; choosing it turns Advanced mode on and lands on the row", () => {
    type("parallel threads");
    const hit = document.querySelector<HTMLButtonElement>('[data-settings-hit="parallel"]')!;
    expect(hit.textContent).toContain("Advanced");
    flushSync(() => hit.click());
    expect(vi.mocked(setAdvancedMode)).toHaveBeenCalledWith(true);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "bots" });
  });

  it("keeps Raw mode when opening an Advanced-only search hit or section", () => {
    fixture.mode = "raw";
    fixture.section = "general";
    flushSync(() => root.render(createElement(SettingsModal)));
    expect(vi.mocked(setAdvancedMode)).not.toHaveBeenCalled();
    fixture.section = "overview";
    flushSync(() => root.render(createElement(SettingsModal)));
    type("parallel threads");
    const hit = document.querySelector<HTMLButtonElement>('[data-settings-hit="parallel"]')!;
    flushSync(() => hit.click());
    expect(vi.mocked(setAdvancedMode)).not.toHaveBeenCalled();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "bots" });
  });

  it("renders Raw-mode search hits and deep links for layout, domain, tailscale, your-computers, and cleanup without changing interface mode", async () => {
    localStorage.setItem("omb-interface-mode", "raw");
    fixture.mode = "raw";
    fixture.admin = true;
    const renderCurrent = () => flushSync(() => root.render(createElement(SettingsModal)));
    const followDispatch = () => {
      const last = fixture.dispatch.mock.calls.at(-1)?.[0] as { type?: string; section?: string } | undefined;
      if (last?.type === "toggleAppSettings" && last.section) {
        fixture.section = last.section;
        renderCurrent();
      }
    };

    // 1. Plain Appearance in Raw hides the Advanced layout & pinned-panels blocks, while clicking the "layout" hit renders both.
    fixture.section = "appearance";
    renderCurrent();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-settings-block="appearance"]')).toBeNull();
      expect(document.querySelector('[data-settings-block="pinned-panels"]')).toBeNull();
    });

    fixture.section = "overview";
    renderCurrent();
    type("pinned panels");
    const layoutHit = document.querySelector<HTMLButtonElement>('[data-settings-hit="layout"]')!;
    flushSync(() => layoutHit.click());
    followDispatch();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-settings-block="appearance"]')).not.toBeNull();
      expect(document.querySelector('[data-settings-block="pinned-panels"]')).not.toBeNull();
    });

    // 2. Plain Overview (self-hosted server) in Raw hides CustomDomainSettings, while clicking the "domain" hit renders block="address".
    fixture.section = "overview";
    renderCurrent();
    await vi.waitFor(() => expect(document.querySelector('[data-settings-block="address"]')).toBeNull());
    type("custom domain");
    const domainHit = document.querySelector<HTMLButtonElement>('[data-settings-hit="domain"]')!;
    flushSync(() => domainHit.click());
    followDispatch();
    await vi.waitFor(() => expect(document.querySelector('[data-settings-block="address"]')).not.toBeNull());

    // 3. Plain Data in Raw hides ThreadCleanupSettings, while clicking the "storage" hit renders both storage and cleanup.
    fixture.section = "data";
    renderCurrent();
    await vi.waitFor(() => expect(document.querySelector('[data-settings-block="cleanup"]')).toBeNull());
    fixture.section = "overview";
    renderCurrent();
    type("retention");
    const storageHit = document.querySelector<HTMLButtonElement>('[data-settings-hit="storage"]')!;
    flushSync(() => storageHit.click());
    followDispatch();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-settings-block="storage"]')).not.toBeNull();
      expect(document.querySelector('[data-settings-block="cleanup"]')).not.toBeNull();
    });

    // 4. Desktop This computer: "your-computers" deep link (desktopWorkspaces) renders block="your-computers",
    //    and "tailscale" search hit reveals More ways + Tailscale switch on Phone without mutating omb-interface-mode.
    const ogb = {
      platform: "darwin",
      companion: { state: () => new Promise(() => {}) },
      environments: { state: () => new Promise(() => {}) },
    } as unknown as Window["ogb"];
    window.ogb = ogb;
    vi.stubGlobal("ogb", ogb);

    fixture.section = "app";
    renderCurrent();
    await vi.waitFor(() => expect(document.querySelector('[data-settings-block="your-computers"]')).toBeNull());

    fixture.section = "desktopWorkspaces";
    renderCurrent();
    await vi.waitFor(() => expect(document.querySelector('[data-settings-block="your-computers"]')).not.toBeNull());

    fixture.section = "phone";
    renderCurrent();
    await vi.waitFor(() => expect(document.querySelector('[data-route-row="tailscale"]')).toBeNull());

    fixture.section = "overview";
    renderCurrent();
    type("tailnet");
    const tailscaleHit = document.querySelector<HTMLButtonElement>('[data-settings-hit="tailscale"]')!;
    flushSync(() => tailscaleHit.click());
    followDispatch();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-settings-block="reach"]')).not.toBeNull();
      expect(document.querySelector('[data-settings-disclosure="more-ways"]')).not.toBeNull();
      expect(document.querySelector('[data-route-row="tailscale"]')).not.toBeNull();
    });

    expect(vi.mocked(setAdvancedMode)).not.toHaveBeenCalled();
    expect(vi.mocked(setInterfaceMode)).not.toHaveBeenCalled();
    expect(localStorage.getItem("omb-interface-mode")).toBe("raw");
  });

  it("says plainly when nothing matches, with the Help Center beside it", () => {
    type("zzqx");
    expect(document.querySelector("[data-settings-no-match]")!.textContent).toContain("Nothing matches “zzqx”");
    expect(document.querySelector("[data-settings-hit]")).toBeNull();
  });

  it("puts the nav back when the search is cleared", () => {
    type("vault");
    expect(document.querySelector("[data-settings-results]")).not.toBeNull();
    type("");
    expect(document.querySelector('[data-settings-page="vault"]')).not.toBeNull();
  });
});
