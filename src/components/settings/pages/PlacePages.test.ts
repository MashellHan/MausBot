// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { PhonePlaceState } from "../phone-status";
import type { SettingsPlace } from "../settings-context";
import type { SettingsContext, SettingsPageId } from "../settings-index";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockState {
  config?: {
    team?: { id: string; name: string; cloudPage?: string };
    botSandbox?: Record<string, unknown>;
    pausedBots?: string[];
  };
  instances: Array<{ snapshot: { state: string } }>;
}

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  state: { config: {}, instances: [] } as MockState,
  phone: { kind: "none" } as PhonePlaceState,
  teamPeople: null as { me?: { role?: string } } | null,
  skillsEnabled: false,
  preloadConnectedApps: vi.fn(async () => ({
    services: {} as Record<string, { connected: boolean }>,
  })),
  adminAllowed: true,
  lastTeamPeopleCardProps: null as { team: unknown; admin: boolean; owner: boolean } | null,
  lastKeysPageProps: null as { bare?: boolean; exclude?: string[] } | null,
  lastEnginesMore: null as { id: string; open: boolean; onToggle: () => void } | null,
  lastCloudKeepHereBridge: null as unknown,
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: mocks.state, dispatch: mocks.dispatch }),
}));

vi.mock("@/state/team-people", () => ({
  useTeamPeople: () => mocks.teamPeople,
}));

vi.mock("@/lib/brand", () => ({
  productName: () => "MausBot",
}));

vi.mock("@/lib/feature-flags", () => ({
  skillsLibraryEnabled: () => mocks.skillsEnabled,
}));

vi.mock("@/lib/connected-apps", () => ({
  preloadConnectedApps: mocks.preloadConnectedApps,
}));

vi.mock("../phone-status", () => ({
  usePhonePlaceState: () => mocks.phone,
}));

vi.mock("../settings-context", () => ({
  versionLine: () => "Version 2.0.0",
}));

vi.mock("../../AdminOnly", () => ({
  AdminOnly: ({ children }: { children: ReactNode }) =>
    mocks.adminAllowed ? createElement("div", { "data-testid": "admin-only" }, children) : createElement("p", { "data-admin-only": "" }, "admin-only"),
}));

vi.mock("../../AutomaticRecoverySettings", () => ({
  AutomaticRecoverySettings: () => createElement("div", { "data-testid": "automatic-recovery" }),
}));

vi.mock("../../ContinueAfterLimitSetting", () => ({
  ContinueAfterLimitSetting: () => createElement("div", { "data-testid": "continue-after-limit" }),
}));

vi.mock("../../AwayEmailsSetting", () => ({
  AwayEmailsSetting: () => createElement("div", { "data-testid": "away-emails" }),
}));

vi.mock("../../AwakeBotsPicker", () => ({
  PausedBotsButton: () => createElement("div", { "data-testid": "paused-bots-button" }),
}));

vi.mock("../../BrowserSettingsRows", () => ({
  BrowserIdleTimeoutRow: () => createElement("div", { "data-testid": "browser-idle-timeout" }),
  BrowserProxyRow: () => createElement("div", { "data-testid": "browser-proxy" }),
  BuiltInBrowserRow: () => createElement("div", { "data-testid": "built-in-browser" }),
  NewBrowserSettings: () => createElement("div", { "data-testid": "new-browser" }),
  ServerSitesRow: () => createElement("div", { "data-testid": "server-sites" }),
}));

vi.mock("../../CacheKeepWarmSettings", () => ({
  CacheKeepWarmSettings: () => createElement("div", { "data-testid": "cache-keep-warm" }),
}));

vi.mock("../../CloudAccountSettings", () => ({
  TeamPeopleCard: (props: { team: unknown; admin: boolean; owner: boolean }) => {
    mocks.lastTeamPeopleCardProps = props;
    return createElement("div", { "data-testid": "team-people-card" });
  },
}));

vi.mock("../../CloudKeepHere", () => ({
  CloudKeepHere: ({ bridge }: { bridge: unknown }) => {
    mocks.lastCloudKeepHereBridge = bridge;
    return createElement("div", { "data-testid": "cloud-keep-here" });
  },
}));

vi.mock("../../CustomDomainSettings", () => ({
  CustomDomainSettings: () => createElement("div", { "data-testid": "custom-domain" }),
}));

vi.mock("../../DecisionModelSettings", () => ({
  DecisionModelSettings: () => createElement("div", { "data-testid": "decision-model" }),
}));

vi.mock("../../DisplayNameSetting", () => ({
  DisplayNameSetting: () => createElement("div", { "data-testid": "display-name" }),
}));

vi.mock("../../DefaultBotControls", () => ({
  DefaultBotSidebarRow: () => createElement("div", { "data-testid": "default-bot-sidebar" }),
}));

vi.mock("../../EnginesSettings", () => ({
  EnginesSettings: ({ more }: { simple?: boolean; more: { id: string; open: boolean; onToggle: () => void } }) => {
    mocks.lastEnginesMore = more;
    return createElement(
      "button",
      { type: "button", "data-testid": "engines-more-toggle", "aria-expanded": more.open, onClick: more.onToggle },
      more.id,
    );
  },
  OwnSignInSettings: () => createElement("div", { "data-testid": "own-sign-in" }),
}));

vi.mock("../../ImageGenerationSettings", () => ({
  ImageGenerationSettings: () => createElement("div", { "data-testid": "image-generation" }),
}));

vi.mock("../../VideoGenerationSettings", () => ({
  VideoGenerationSettings: () => createElement("div", { "data-testid": "video-generation" }),
}));

vi.mock("../../LocalComputerSection", () => ({
  LocalComputerSection: () => createElement("div", { "data-testid": "local-computer" }),
}));

vi.mock("../../GrokConnector", () => ({
  GrokConnectorPart: () => createElement("div", { "data-testid": "grok-connector" }),
}));

vi.mock("../../McpCallTimeoutSettings", () => ({
  McpCallTimeoutSettings: () => createElement("div", { "data-testid": "mcp-call-timeout" }),
}));

vi.mock("../../NewBotDialog", () => ({
  DefaultBotSettings: () => createElement("div", { "data-testid": "default-bot-settings" }),
}));

vi.mock("../../PlaceLookCard", () => ({
  PlaceLookRows: () => createElement("div", { "data-testid": "place-look-rows" }),
}));

vi.mock("../../ProfileSettings", () => ({
  ProfileFields: () => createElement("div", { "data-testid": "profile-fields" }),
}));

vi.mock("../../RoomTurnTimeoutSettings", () => ({
  RoomTurnTimeoutSettings: () => createElement("div", { "data-testid": "room-turn-timeout" }),
}));

vi.mock("../../SavedStepsRow", () => ({
  SavedStepsRow: () => createElement("div", { "data-testid": "saved-steps" }),
}));

vi.mock("../DesktopKinds", () => ({
  DesktopKinds: () => createElement("div", { "data-testid": "desktop-kinds" }),
}));

vi.mock("../../SkillsSection", () => ({
  SkillsSection: () => createElement("div", { "data-testid": "skills-section" }),
}));

vi.mock("../../TeammateSkillsSettings", () => ({
  TeammateSkillsSettings: () => createElement("div", { "data-testid": "teammate-skills" }),
}));

vi.mock("../../ThreadConcurrencySettings", () => ({
  ThreadConcurrencySettings: () => createElement("div", { "data-testid": "thread-concurrency" }),
}));

vi.mock("../../keys/KeysPage", () => ({
  KeysPage: (props: { bare?: boolean; exclude?: string[] }) => {
    mocks.lastKeysPageProps = props;
    return createElement("div", { "data-testid": "keys-page" }, JSON.stringify(props.exclude ?? []));
  },
}));

vi.mock("../../AppSettingsRows", () => ({
  BrowserProfilesRow: () => createElement("div", { "data-testid": "browser-profiles" }),
  ExperimentalFeaturesRow: () => createElement("div", { "data-testid": "experimental-features" }),
  NewBotEffortRow: () => createElement("div", { "data-testid": "new-bot-effort" }),
}));

vi.mock("../../ServerUpdateRow", () => ({
  ServerUpdateRow: ({ title }: { title: string }) => createElement("div", { "data-testid": "server-update-row" }, title),
}));

vi.mock("../../BotSandboxRow", () => ({
  BotSandboxRow: () => createElement("div", { "data-testid": "bot-sandbox-row" }),
}));

const [{ AiPage }, { BotsPage }, { DesktopsPage }, { MoveSection }, { OverviewPage }] = await Promise.all([
  import("./AiPage"),
  import("./BotsPage"),
  import("./DesktopsPage"),
  import("./ImportExportPage"),
  import("./OverviewPage"),
]);

function makeCtx(overrides: Partial<SettingsContext> = {}): SettingsContext {
  return {
    desktop: true,
    here: true,
    home: true,
    cloud: false,
    team: false,
    client: false,
    admin: true,
    places: false,
    plan: false,
    organization: false,
    environments: false,
    installations: false,
    skills: false,
    advanced: false,
    ...overrides,
  };
}

function makePlace(overrides: Partial<SettingsPlace> = {}): SettingsPlace {
  return {
    name: "This computer",
    kind: "computer",
    color: null,
    named: false,
    ...overrides,
  };
}

let host!: HTMLDivElement;
let root: Root | null = null;
let storageMap: Map<string, string>;
const originalOgb = (window as unknown as { ogb?: unknown }).ogb;

function createMemoryStorage(backing: Map<string, string>): Storage {
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (key: string) => backing.get(key) ?? null,
    key: (index: number) => [...backing.keys()][index] ?? null,
    removeItem: (key: string) => {
      backing.delete(key);
    },
    setItem: (key: string, value: string) => {
      backing.set(key, String(value));
    },
  };
}

async function renderWithShell(element: ReactNode, shellOverrides: Partial<SettingsShell> = {}) {
  const go = vi.fn();
  const shell: SettingsShell = {
    ctx: makeCtx(),
    place: makePlace(),
    page: "overview" as SettingsPageId,
    anchor: null,
    go,
    ...shellOverrides,
  };
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(SettingsShellContext.Provider, { value: shell }, element));
  });
  return { shell, go };
}

function setOgb(value: Record<string, unknown> | undefined) {
  (window as unknown as { ogb?: unknown }).ogb = value;
}

beforeEach(() => {
  setLocale("en");
  storageMap = new Map<string, string>();
  vi.stubGlobal("localStorage", createMemoryStorage(storageMap));
  host = document.createElement("div");
  document.body.appendChild(host);
  mocks.dispatch.mockReset();
  mocks.state = { config: {}, instances: [] };
  mocks.phone = { kind: "none" };
  mocks.teamPeople = null;
  mocks.skillsEnabled = false;
  mocks.preloadConnectedApps.mockReset().mockResolvedValue({ services: {} });
  mocks.adminAllowed = true;
  mocks.lastTeamPeopleCardProps = null;
  mocks.lastKeysPageProps = null;
  mocks.lastEnginesMore = null;
  mocks.lastCloudKeepHereBridge = null;
  setOgb(undefined);
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => {
      current.unmount();
    });
  }
  host?.remove();
  vi.unstubAllGlobals();
  (window as unknown as { ogb?: unknown }).ogb = originalOgb;
});

describe("OverviewPage", () => {
  it("shows grouped note for returning users and persists dismissal, while suppressing it on fresh installs", async () => {
    await renderWithShell(createElement(OverviewPage));
    expect(host.querySelector("[data-settings-grouped-note]")).toBeNull();
    expect(localStorage.getItem("omb-settings-grouped-note")).toBe("dismissed");

    await act(async () => {
      root!.unmount();
    });
    root = null;

    localStorage.clear();
    localStorage.setItem("omb-skin", "midnight");
    await renderWithShell(createElement(OverviewPage), {
      ctx: makeCtx({ desktop: true }),
      place: makePlace({ name: "Studio Mac" }),
    });
    const note = host.querySelector("[data-settings-grouped-note]");
    expect(note).not.toBeNull();
    expect(note?.textContent).toContain("Studio Mac");

    const dismissBtn = note!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      dismissBtn.click();
    });
    expect(host.querySelector("[data-settings-grouped-note]")).toBeNull();
    expect(localStorage.getItem("omb-settings-grouped-note")).toBe("dismissed");
  });

  it("renders server update/sandbox rows, glance navigation & connected app count, TeamPeopleCard, and CustomDomainSettings", async () => {
    mocks.phone = { kind: "paired", count: 2, connected: true };
    mocks.teamPeople = { me: { role: "owner" } };
    mocks.state = {
      config: {
        team: { id: "team-1", name: "Acme", cloudPage: "https://cloud.example.test" },
        botSandbox: { enabled: true },
      },
      instances: [{ snapshot: { state: "available" } }, { snapshot: { state: "unavailable" } }],
    };
    mocks.preloadConnectedApps.mockResolvedValue({
      services: {
        gmail: { connected: true },
        slack: { connected: false },
        github: { connected: true },
      },
    });

    const { go } = await renderWithShell(createElement(OverviewPage), {
      ctx: makeCtx({ desktop: true, cloud: true, client: false, admin: true, advanced: true }),
      place: makePlace({ name: "Self-Hosted", kind: "server" }),
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.querySelector('[data-testid="server-update-row"]')?.textContent).toBe("Version 2.0.0");
    expect(host.querySelector('[data-testid="bot-sandbox-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="custom-domain"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="team-people-card"]')).not.toBeNull();
    expect(mocks.lastTeamPeopleCardProps).toMatchObject({ admin: true, owner: true });

    const phoneBtn = host.querySelector<HTMLButtonElement>('[data-glance="phone"]')!;
    expect(phoneBtn.textContent).toContain(t("settings.glance.phonePaired", { count: 2 }));
    await act(async () => {
      phoneBtn.click();
    });
    expect(go).toHaveBeenCalledWith("phone");

    const aiBtn = host.querySelector<HTMLButtonElement>('[data-glance="ai"]')!;
    expect(aiBtn.textContent).toContain(t("settings.glance.aiReady", { count: 1 }));
    await act(async () => {
      aiBtn.click();
    });
    expect(go).toHaveBeenCalledWith("ai", "providers");

    const appsBtn = host.querySelector<HTMLButtonElement>('[data-glance="apps"]')!;
    expect(appsBtn.textContent).toContain(t("settings.glance.appsConnected", { count: 2 }));
    await act(async () => {
      appsBtn.click();
    });
    expect(mocks.dispatch).toHaveBeenNthCalledWith(1, { type: "toggleAppSettings", open: false });
    expect(mocks.dispatch).toHaveBeenNthCalledWith(2, { type: "togglePlugins", open: true });
  });

  it("handles updater-present server sandbox fallback, non-admin AI glance text, and client-mode omissions", async () => {
    setOgb({ updater: {} });
    mocks.state = { config: { botSandbox: { enabled: true } }, instances: [] };
    await renderWithShell(createElement(OverviewPage), {
      ctx: makeCtx({ desktop: true, client: false, admin: true, advanced: false }),
      place: makePlace({ kind: "server" }),
    });
    expect(host.querySelector('[data-testid="server-update-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="bot-sandbox-row"]')).not.toBeNull();
    expect(host.querySelector('[data-glance="apps"]')).toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(OverviewPage), {
      ctx: makeCtx({ desktop: true, client: false, admin: false, advanced: false }),
      place: makePlace({ kind: "computer" }),
    });
    expect(host.querySelector('[data-glance="ai"]')?.textContent).toContain(t("settings.glance.aiAdmin"));

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(OverviewPage), {
      ctx: makeCtx({ desktop: true, client: true, admin: true, advanced: true }),
      place: makePlace({ kind: "server" }),
    });
    expect(host.querySelector('[data-glance="phone"]')).toBeNull();
    expect(host.querySelector('[data-glance="ai"]')).toBeNull();
    expect(host.querySelector('[data-testid="custom-domain"]')).toBeNull();
  });
});

describe("AiPage", () => {
  it("toggles EnginesSettings more state and Other services fold in Simple mode, and auto-opens keys on anchor", async () => {
    await renderWithShell(createElement(AiPage), {
      ctx: makeCtx({ advanced: false }),
      page: "ai",
    });

    expect(host.querySelector('[data-testid="keys-page"]')).toBeNull();
    expect(host.querySelector('[data-testid="automatic-recovery"]')).toBeNull();

    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="engines-more-toggle"]')!;
    expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      moreBtn.click();
    });
    expect(moreBtn.getAttribute("aria-expanded")).toBe("true");

    const foldBtn = host.querySelector<HTMLButtonElement>('[data-settings-disclosure="ai-other-services"] button')!;
    expect(foldBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      foldBtn.click();
    });
    expect(foldBtn.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[data-testid="keys-page"]')).not.toBeNull();
    expect(mocks.lastKeysPageProps).toEqual({ bare: true, exclude: ["ai"] });

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(AiPage), {
      ctx: makeCtx({ advanced: false }),
      page: "ai",
      anchor: "ai-keys",
    });
    expect(host.querySelector('[data-testid="keys-page"]')).not.toBeNull();
    expect(mocks.lastKeysPageProps).toEqual({ bare: true, exclude: [] });

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(AiPage), {
      ctx: makeCtx({ advanced: true }),
      page: "ai",
    });
    expect(host.querySelector('[data-settings-disclosure="ai-other-services"]')).toBeNull();
    expect(host.querySelector('[data-testid="keys-page"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="automatic-recovery"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="continue-after-limit"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="decision-model"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="image-generation"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="video-generation"]')).not.toBeNull();
  });
});

describe("BotsPage", () => {
  it("renders paused bots, about-you footnote, limits for admins, skills, and experimental features, while hiding limits for non-admin team members", async () => {
    mocks.state = { config: { pausedBots: ["bot-1"] }, instances: [] };
    mocks.skillsEnabled = true;

    await renderWithShell(createElement(BotsPage), {
      ctx: makeCtx({ desktop: true, here: true, team: true, admin: true, advanced: true }),
      page: "bots",
    });

    expect(host.querySelector('[data-testid="paused-bots-button"]')).not.toBeNull();
    expect(host.textContent).toContain(t("settings.bots.aboutYouHome", { app: "MausBot" }));
    expect(host.querySelector('[data-testid="room-turn-timeout"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="teammate-skills"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="skills-section"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="experimental-features"]')).not.toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    mocks.state = { config: { pausedBots: [] }, instances: [] };
    mocks.skillsEnabled = false;
    await renderWithShell(createElement(BotsPage), {
      ctx: makeCtx({ desktop: true, here: false, team: true, admin: false, advanced: true }),
      page: "bots",
    });

    expect(host.querySelector('[data-testid="paused-bots-button"]')).toBeNull();
    expect(host.textContent).not.toContain(t("settings.bots.aboutYouHome", { app: "MausBot" }));
    expect(host.querySelector('[data-settings-block="limits"]')).toBeNull();
    expect(host.querySelector('[data-testid="skills-section"]')).toBeNull();
    expect(host.querySelector('[data-testid="experimental-features"]')).not.toBeNull();
  });
});

describe("DesktopsPage and MoveSection", () => {
  it("gates advanced browser/details/automation sections and toggles desktop-details disclosure", async () => {
    await renderWithShell(createElement(DesktopsPage), {
      ctx: makeCtx({ advanced: false }),
      page: "desktops",
    });
    expect(host.querySelector('[data-testid="built-in-browser"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="desktop-kinds"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="browser-profiles"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="new-browser"]')).toBeNull();
    expect(host.querySelector('[data-testid="local-computer"]')).toBeNull();
    expect(host.querySelector('[data-testid="saved-steps"]')).toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(DesktopsPage), {
      ctx: makeCtx({ advanced: true }),
      page: "desktops",
    });
    expect(host.querySelector('[data-testid="new-browser"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="saved-steps"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="local-computer"]')).toBeNull();

    const detailsBtn = host.querySelector<HTMLButtonElement>('[data-settings-disclosure="desktop-details"] button')!;
    await act(async () => {
      detailsBtn.click();
    });
    expect(host.querySelector('[data-testid="local-computer"]')).not.toBeNull();
  });

  it("renders MoveSection only when ctx.here and window.ogb.cloudSendPage are both present", async () => {
    await renderWithShell(createElement(MoveSection), { ctx: makeCtx({ here: true }) });
    expect(host.querySelector('[data-testid="cloud-keep-here"]')).toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    const bridge = { send: vi.fn() };
    setOgb({ cloudSendPage: bridge });
    await renderWithShell(createElement(MoveSection), { ctx: makeCtx({ here: false }) });
    expect(host.querySelector('[data-testid="cloud-keep-here"]')).toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(MoveSection), { ctx: makeCtx({ here: true }) });
    expect(host.querySelector('[data-testid="cloud-keep-here"]')).not.toBeNull();
    expect(mocks.lastCloudKeepHereBridge).toBe(bridge);
  });
});
