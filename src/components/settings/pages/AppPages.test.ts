// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import type { InterfaceMode } from "@/lib/interface-mode";
import type { SkinChoice } from "@/lib/skins";
import type { OtherPlace, SettingsPlace } from "../settings-context";
import type { SettingsContext, SettingsPageId } from "../settings-index";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  openExternalLink: vi.fn(async () => {}),
  setInterfaceMode: vi.fn(),
  interfaceMode: "simple" as InterfaceMode,
  skinChoice: "system" as SkinChoice,
  otherPlaces: [] as OtherPlace[],
  desktopVersion: "1.4.2",
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({ dispatch: mocks.dispatch }),
}));

vi.mock("@/lib/app-links", () => ({
  FEEDBACK_URL: "https://example.test/feedback",
  HELP_CENTER_URL: "https://example.test/help",
  desktopAppVersion: () => mocks.desktopVersion,
  openExternalLink: mocks.openExternalLink,
}));

vi.mock("@/lib/brand", () => ({
  productName: () => "MausBot",
}));

vi.mock("@/lib/interface-mode", () => ({
  useInterfaceMode: () => mocks.interfaceMode,
  setInterfaceMode: mocks.setInterfaceMode,
}));

vi.mock("../settings-context", () => ({
  versionLine: (version?: string) => `Version ${version ?? "0.0.0"}`,
  useOtherPlaces: () => mocks.otherPlaces,
}));

vi.mock("../../AboutDialog", () => ({
  AboutDialog: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? createElement("div", { "data-testid": "about-dialog" }, createElement("button", { type: "button", onClick: onClose }, "close-about")) : null,
}));

vi.mock("../../AnalyticsRow", () => ({
  AnalyticsRow: () => createElement("div", { "data-testid": "analytics-row" }),
}));

vi.mock("../../AppearanceSelectRows", () => ({
  ChatTextSizeRow: () => createElement("div", { "data-testid": "chat-text-size-row" }),
  ChatWidthRow: () => createElement("div", { "data-testid": "chat-width-row" }),
  FontRow: () => createElement("div", { "data-testid": "font-row" }),
  PhoneHomeLayoutRow: () => createElement("div", { "data-testid": "phone-home-layout-row" }),
  SidebarToolsLayoutRow: () => createElement("div", { "data-testid": "sidebar-tools-layout-row" }),
  UsageIndicatorRow: () => createElement("div", { "data-testid": "usage-indicator-row" }),
}));

vi.mock("../../AppSettingsRows", () => ({
  ColorUserBubblesRow: () => createElement("div", { "data-testid": "color-user-bubbles-row" }),
  FollowUpRow: () => createElement("div", { "data-testid": "follow-up-row" }),
  LanguageRow: () => createElement("div", { "data-testid": "language-row" }),
  PinnedCirclesRow: () => createElement("div", { "data-testid": "pinned-circles-row" }),
  ReplayTourRow: () => createElement("div", { "data-testid": "replay-tour-row" }),
  RunCardRow: () => createElement("div", { "data-testid": "run-card-row" }),
  SendKeyRow: () => createElement("div", { "data-testid": "send-key-row" }),
  ShowThreadsRow: () => createElement("div", { "data-testid": "show-threads-row" }),
  ToolCallsRow: () => createElement("div", { "data-testid": "tool-calls-row" }),
  UniversalPinsRow: () => createElement("div", { "data-testid": "universal-pins-row" }),
  UpdatesRow: ({ title }: { title: string }) => createElement("div", { "data-testid": "updates-row" }, title),
}));

vi.mock("../../ChromeRailToggle", () => ({
  ChromeRailRow: () => createElement("div", { "data-testid": "chrome-rail-row" }),
}));

vi.mock("../../ConnectedWorkspacesSettings", () => ({
  ConnectedWorkspacesSettings: ({ label }: { label: string }) =>
    createElement("div", { "data-testid": "connected-workspaces" }, label),
}));

vi.mock("../../CustomThemesSettings", () => ({
  CustomThemesSettings: () => createElement("div", { "data-testid": "custom-themes" }),
}));

vi.mock("../../DiagnosticsRow", () => ({
  DiagnosticsRow: () => createElement("div", { "data-testid": "diagnostics-row" }),
}));

vi.mock("../../NotificationSettingsRows", () => ({
  NotificationRows: ({ advanced }: { simple?: boolean; advanced?: boolean }) =>
    createElement("div", { "data-testid": "notification-rows", "data-advanced": String(Boolean(advanced)) }),
}));

vi.mock("../../OpenAtLoginRow", () => ({
  OpenAtLoginRow: () => createElement("div", { "data-testid": "open-at-login-row" }),
}));

vi.mock("../../PinnedPanelsSettings", () => ({
  PinnedPanelsSettings: () => createElement("div", { "data-testid": "pinned-panels" }),
}));

vi.mock("../../RemoteComputerSection", () => ({
  RemoteComputerSection: () => createElement("div", { "data-testid": "remote-computer-section" }),
}));

vi.mock("../../SkinPicker", () => ({
  SkinPicker: () => createElement("div", { "data-testid": "skin-picker" }),
}));

vi.mock("../../TalkShortcutRow", () => ({
  TalkShortcutRow: () => createElement("div", { "data-testid": "talk-shortcut-row" }),
}));

vi.mock("../../ThemeRow", () => ({
  useSkinChoice: () => mocks.skinChoice,
  ThemeRow: () => createElement("div", { "data-testid": "theme-row" }),
}));

vi.mock("../../WindowFrameRow", () => ({
  WindowFrameRow: () => createElement("div", { "data-testid": "window-frame-row" }),
}));

vi.mock("../../SystemPermissionsModal", () => ({
  SystemPermissionsSettingsRow: () => createElement("div", { "data-testid": "system-permissions-row" }),
}));

vi.mock("../../Select", () => ({
  Select: ({
    id,
    value,
    onChange,
    children,
    ...rest
  }: {
    id?: string;
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
    children?: ReactNode;
    [key: string]: unknown;
  }) => createElement("select", { id, value, onChange, "aria-label": rest["aria-label"] }, children),
}));

vi.mock("../SettingsNav", () => ({
  PlaceBadge: ({ place }: { place: { name: string } }) =>
    createElement("span", { "data-testid": "place-badge" }, place.name),
}));

const { AppPage, AppearancePage, GeneralPage } = await import("./AppPages");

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
    name: "My Cloud",
    kind: "cloud",
    color: null,
    named: true,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root | null = null;
const originalOgb = (window as unknown as { ogb?: unknown }).ogb;

async function renderWithShell(element: ReactNode, shellOverrides: Partial<SettingsShell> = {}) {
  const go = vi.fn();
  const shell: SettingsShell = {
    ctx: makeCtx(),
    place: makePlace(),
    page: "app" as SettingsPageId,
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

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes(text));
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  mocks.dispatch.mockReset();
  mocks.openExternalLink.mockReset().mockResolvedValue(undefined);
  mocks.setInterfaceMode.mockReset();
  mocks.interfaceMode = "simple";
  mocks.skinChoice = "system";
  mocks.otherPlaces = [];
  mocks.desktopVersion = "1.4.2";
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
  host.remove();
  (window as unknown as { ogb?: unknown }).ogb = originalOgb;
});

describe("AppPage", () => {
  it("renders desktop updater, simple language/notifications, permissions, diagnostics, and opens/closes AboutDialog", async () => {
    setOgb({ updater: {}, exportDiagnostics: vi.fn() });
    await renderWithShell(createElement(AppPage), {
      ctx: makeCtx({ desktop: true, home: true, client: false, advanced: false }),
    });

    expect(host.querySelector('[data-testid="updates-row"]')?.textContent).toBe("Version 1.4.2");
    expect(host.querySelector('[data-testid="language-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="notification-rows"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="system-permissions-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="diagnostics-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="connected-workspaces"]')).toBeNull();
    expect(host.querySelector('[data-testid="replay-tour-row"]')).toBeNull();

    await act(async () => {
      findButtonByText(t("sidebar.menu.help"))!.click();
    });
    expect(mocks.openExternalLink).toHaveBeenCalledWith("https://example.test/help");

    expect(host.querySelector('[data-testid="about-dialog"]')).toBeNull();
    await act(async () => {
      findButtonByText(t("settings.app.about", { app: "MausBot" }))!.click();
    });
    expect(host.querySelector('[data-testid="about-dialog"]')).not.toBeNull();

    await act(async () => {
      findButtonByText("close-about")!.click();
    });
    expect(host.querySelector('[data-testid="about-dialog"]')).toBeNull();
  });

  it("shows package-managed update note on home/client without updater and omits desktop-only cards in browser mode", async () => {
    await renderWithShell(createElement(AppPage), {
      ctx: makeCtx({ desktop: true, home: true, client: false, advanced: false }),
    });
    expect(host.textContent).toContain("Version 1.4.2");
    expect(host.textContent).toContain(t("settings.updates.fromPackage"));

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(AppPage), {
      ctx: makeCtx({ desktop: false, home: false, client: false, advanced: false }),
    });
    expect(host.querySelector('[data-settings-block="updates"]')).toBeNull();
    expect(host.querySelector('[data-settings-block="permissions"]')).toBeNull();
    expect(host.querySelector('[data-testid="diagnostics-row"]')).toBeNull();
  });

  it("renders inert rows, PlacesFromHere switches, and Advanced help callbacks on a non-home desktop cloud page", async () => {
    const openOther = vi.fn();
    const addWorkspace = vi.fn(async () => {});
    mocks.otherPlaces = [
      { key: "local-mac", name: "This computer", kind: "computer", color: null, open: openOther },
      { key: "team-cloud", name: "Acme Cloud", kind: "cloud", color: "teal", open: vi.fn() },
    ];
    setOgb({ workspaces: { add: addWorkspace } });

    await renderWithShell(createElement(AppPage), {
      ctx: makeCtx({ desktop: true, here: false, home: false, cloud: true, client: false, advanced: true }),
      place: makePlace({ name: "My Cloud", kind: "cloud" }),
    });

    // Without updater on a non-home cloud page, Updates shows an inert check button naming This computer.
    expect(host.textContent).toContain(t("settings.inert.checkFromHere", { place: "This computer" }));
    // Without exportDiagnostics on advanced desktop, Diagnostics shows an inert row.
    expect(host.textContent).toContain(t("settings.app.diagnostics"));
    expect(host.querySelector('[data-testid="language-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="replay-tour-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="remote-computer-section"]')).not.toBeNull();

    // PlacesFromHere renders current place, switch buttons, add-server link, and inert environments group.
    const switchBtn = host.querySelector<HTMLButtonElement>('[data-place-switch="local-mac"]')!;
    await act(async () => {
      switchBtn.click();
    });
    expect(openOther).toHaveBeenCalledTimes(1);

    const addBtn = host.querySelector<HTMLButtonElement>("[data-server-connect]")!;
    await act(async () => {
      addBtn.click();
    });
    expect(addWorkspace).toHaveBeenCalledWith("address");

    await act(async () => {
      findButtonByText(t("sidebar.menu.feedback"))!.click();
    });
    expect(mocks.openExternalLink).toHaveBeenCalledWith("https://example.test/feedback");

    await act(async () => {
      findButtonByText(t("sidebar.menu.shortcuts"))!.click();
    });
    expect(mocks.dispatch).toHaveBeenNthCalledWith(1, { type: "toggleAppSettings", open: false });
    expect(mocks.dispatch).toHaveBeenNthCalledWith(2, { type: "toggleShortcuts", open: true });
  });

  it("renders ConnectedWorkspacesSettings when environments bridge exists and hides ReplayTourRow/permissions in client mode", async () => {
    setOgb({ environments: {} });
    await renderWithShell(createElement(AppPage), {
      ctx: makeCtx({ desktop: true, client: true, advanced: true }),
    });

    expect(host.querySelector('[data-testid="connected-workspaces"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="system-permissions-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="replay-tour-row"]')).toBeNull();
  });
});

describe("GeneralPage", () => {
  it("renders live talkShortcut & openAtLogin rows when bridges exist and navigates via away-emails footnote", async () => {
    setOgb({ talkShortcut: {}, openAtLogin: {} });
    const { go } = await renderWithShell(createElement(GeneralPage), {
      ctx: makeCtx({ desktop: true, client: false, advanced: true }),
      place: makePlace({ name: "Studio Mac", kind: "computer" }),
      page: "general",
    });

    expect(host.querySelector('[data-testid="talk-shortcut-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="open-at-login-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="notification-rows"]')?.getAttribute("data-advanced")).toBe("true");
    expect(host.querySelector('[data-testid="analytics-row"]')).not.toBeNull();

    const awayBtn = findButtonByText(`Studio Mac › ${t("settings.page.bots")}`)!;
    await act(async () => {
      awayBtn.click();
    });
    expect(go).toHaveBeenCalledWith("bots", "about-you");
  });

  it("renders inert talkShortcut on non-home cloud desktop and inert openAtLogin without bridge; hides both in client mode", async () => {
    await renderWithShell(createElement(GeneralPage), {
      ctx: makeCtx({ desktop: true, here: false, home: false, cloud: true, client: false, advanced: true }),
      page: "general",
    });

    expect(host.querySelector('[data-testid="talk-shortcut-row"]')).toBeNull();
    expect(host.textContent).toContain(t("settings.search.talk"));
    expect(host.textContent).toContain(t("settings.general.talkOff"));
    expect(host.querySelector('[data-testid="open-at-login-row"]')).toBeNull();
    expect(host.querySelector('[role="switch"]')).not.toBeNull();

    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(GeneralPage), {
      ctx: makeCtx({ desktop: true, client: true, advanced: true }),
      page: "general",
    });
    expect(host.querySelector('[data-settings-block="startup"]')).toBeNull();
    expect(host.textContent).not.toContain(t("settings.general.awayEmails"));
  });
});

describe("AppearancePage", () => {
  it("toggles SkinPicker, routes sidebar color door, and dispatches interface mode changes via onMode or setInterfaceMode", async () => {
    const onMode = vi.fn();
    mocks.skinChoice = "midnight";
    const { go } = await renderWithShell(createElement(AppearancePage), {
      ctx: makeCtx({ advanced: false, client: false }),
      place: makePlace({ name: "My Cloud" }),
      page: "appearance",
      anchor: "themes",
      onMode,
    });

    expect(host.querySelector('[data-testid="skin-picker"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="custom-themes"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="tool-calls-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="run-card-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="chrome-rail-row"]')).toBeNull();

    const themesBtn = host.querySelector<HTMLButtonElement>("[data-settings-themes]")!;
    expect(themesBtn.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      themesBtn.click();
    });
    expect(themesBtn.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="skin-picker"]')).toBeNull();

    const sidebarDoor = host.querySelector<HTMLButtonElement>('[data-settings-door="sidebar-color"]')!;
    await act(async () => {
      sidebarDoor.click();
    });
    expect(go).toHaveBeenCalledWith("overview", "sidebar");

    const modeSelect = host.querySelector<HTMLSelectElement>("#settings-interface-mode")!;
    await act(async () => {
      modeSelect.value = "advanced";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onMode).toHaveBeenCalledWith("advanced");
    expect(mocks.setInterfaceMode).not.toHaveBeenCalled();

    // Without custom onMode, changing interface mode falls back to setInterfaceMode.
    await act(async () => {
      root!.unmount();
    });
    root = null;

    await renderWithShell(createElement(AppearancePage), {
      ctx: makeCtx({ advanced: true, client: true }),
      page: "appearance",
    });

    expect(host.querySelector('[data-settings-door="sidebar-color"]')).toBeNull();
    expect(host.querySelector('[data-testid="custom-themes"]')).toBeNull();
    expect(host.querySelector('[data-testid="tool-calls-row"]')).toBeNull();
    expect(host.querySelector('[data-testid="run-card-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="chat-width-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="font-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="usage-indicator-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="chrome-rail-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="pinned-panels"]')).not.toBeNull();

    const fallbackSelect = host.querySelector<HTMLSelectElement>("#settings-interface-mode")!;
    await act(async () => {
      fallbackSelect.value = "raw";
      fallbackSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(mocks.setInterfaceMode).toHaveBeenCalledWith("raw");
  });
});
