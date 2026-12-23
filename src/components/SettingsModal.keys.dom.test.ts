// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { AppSettingsSection } from "@/state/store";

const fx = vi.hoisted(() => ({
  section: "engines" as AppSettingsSection,
  advanced: false,
  config: {} as Record<string, unknown>,
  listeners: new Set<() => void>(),
  dispatch: vi.fn(),
  api: vi.fn(),
}));
const { marker } = vi.hoisted(() => ({ marker: (name: string) => () => `MARKER:${name};` }));

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => { fx.listeners.add(listener); return () => { fx.listeners.delete(listener); }; };
  let snapshot = { section: fx.section, config: fx.config };
  const read = () => snapshot.section === fx.section && snapshot.config === fx.config ? snapshot : (snapshot = { section: fx.section, config: fx.config });
  return {
    ...actual,
    api: async (...args: unknown[]) => fx.api(...args),
    useStore: () => {
      const { section, config } = useSyncExternalStore(subscribe, read);
      return { state: { ...actual.initialState, appSettingsSection: section, config, instances: [], bots: [] }, dispatch: fx.dispatch };
    },
  };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fx.advanced, useInterfaceMode: () => fx.advanced ? "advanced" : "simple", setInterfaceMode: vi.fn(), setAdvancedMode: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ analyticsEnabled: () => false, setAnalyticsEnabled: vi.fn(), track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("./EnginesSettings", () => ({ EnginesSettings: marker("engines") }));
vi.mock("./DecisionModelSettings", () => ({ DecisionModelSettings: marker("decisionModel") }));
vi.mock("./RemoteComputerSection", () => ({ RemoteComputerSection: marker("companion") }));
vi.mock("./CustomDomainSettings", () => ({ CustomDomainSettings: () => null }));
vi.mock("./PhoneDevicesSection", () => ({ PhoneDevicesSection: () => null }));
vi.mock("./ServerPairingCard", () => ({ ServerPairingCard: () => null }));
vi.mock("./ConnectedWorkspacesSettings", () => ({ ConnectedWorkspacesSettings: marker("desktopWorkspaces") }));
vi.mock("./LocalComputerSection", () => ({ LocalComputerSection: marker("computer") }));
vi.mock("./CloudAccountSettings", () => ({ CloudAccountSettings: marker("cloudAccount") }));
vi.mock("./OrganizationSettings", () => ({ OrganizationSettings: marker("organization") }));
vi.mock("./PeopleSection", () => ({ PeopleSection: marker("people") }));
vi.mock("./ActivitySection", () => ({ ActivitySection: marker("activity") }));
vi.mock("./UsageSection", () => ({ UsageSection: marker("usage") }));
vi.mock("./ImportSettings", () => ({ ImportSettings: marker("import") }));
vi.mock("./VaultSettings", () => ({ VaultSettings: marker("logins") }));
vi.mock("./BrowserSettingsRows", () => ({ BuiltInBrowserRow: marker("browser"), BrowserIdleTimeoutRow: () => null, ServerSitesRow: () => null, BrowserProxyRow: () => null }));
vi.mock("./WindowPlaceTitle", () => ({ useWindowPlace: () => null, windowPlaceName: () => "This computer" }));

const { SettingsModal } = await import("./SettingsModal");
const { preloadSettingsPages } = await import("./settings/pages/SettingsPageBody");
beforeAll(() => preloadSettingsPages());

let host: HTMLDivElement;
let root: Root;

function publish() {
  for (const listener of Array.from(fx.listeners)) listener();
}

const search = () => document.querySelector<HTMLInputElement>("[data-settings-search]")!;
const result = (id: string) => document.querySelector<HTMLButtonElement>(`[data-settings-key-result="${id}"]`);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-key-row="${id}"]`)!;

function type(value: string) {
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
    search().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  setLocale("en");
  fx.section = "engines";
  fx.config = { composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" } };
  fx.dispatch.mockReset();
  fx.dispatch.mockImplementation((action: { type: string; section?: AppSettingsSection; config?: Record<string, unknown> }) => {
    if (action.type === "toggleAppSettings" && action.section) fx.section = action.section;
    if (action.type === "configStatus") fx.config = action.config!;
    publish();
  });
  vi.stubGlobal("ogb", undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("searching Settings for a key", () => {
  it.each([false, true])("lists it by name and section and lands on its row, focused (Advanced: %s)", async (advanced) => {
    fx.advanced = advanced;
    flushSync(() => root.render(createElement(SettingsModal)));
    type("fish");
    const found = result("fishAudio")!;
    expect(found.textContent).toContain("Fish Audio API key");
    expect(found.textContent).toContain("AI › Voice and calls");
    flushSync(() => found.click());
    expect(search().value).toBe("");
    expect(fx.section).toBe("connections");
    const input = () => row("fishAudio").querySelector<HTMLInputElement>("[data-key-input]");
    await vi.waitFor(() => expect(document.activeElement).toBe(input()));
    expect(row("fishAudio").hasAttribute("data-key-highlight")).toBe(true);
    expect(row("fishAudio").closest("[hidden]")).toBeNull();
  });

  it("names the OpenAI key twice: once for models, once for live calls", () => {
    flushSync(() => root.render(createElement(SettingsModal)));
    type("openai");
    expect(result("openai")!.textContent).toMatch(/^OpenAI API key.*AI › AI providers$/);
    expect(result("liveCalls")!.textContent).toMatch(/^OpenAI key.*AI › Voice and calls$/);
  });

  it("says plainly when nothing matches", () => {
    flushSync(() => root.render(createElement(SettingsModal)));
    type("zzzz");
    expect(document.body.textContent).toContain("Nothing matches “zzzz”");
    expect(document.querySelector("[data-settings-key-result]")).toBeNull();
  });
});

describe("Escape with a question open over Settings", () => {
  it("answers the question, and leaves Settings open; with no question it closes Settings", async () => {
    const { ConfirmDialog } = await import("./ConfirmDialog");
    flushSync(() => root.render(createElement(SettingsModal)));
    const asked = document.createElement("div");
    document.body.append(asked);
    const askRoot = createRoot(asked);
    const onCancel = vi.fn();
    flushSync(() => askRoot.render(createElement(ConfirmDialog, { open: true, title: "Uninstall?", body: "It stops.", confirmLabel: "Uninstall", onCancel, onConfirm: vi.fn() })));
    const closesSettings = () => fx.dispatch.mock.calls.some(([action]) => action.type === "toggleAppSettings" && action.open === false);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(closesSettings()).toBe(false);
    flushSync(() => askRoot.unmount());
    asked.remove();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(closesSettings()).toBe(true);
  });

  it("clears the search query on first Escape before closing Settings, and ignores IME composing Escape", () => {
    flushSync(() => root.render(createElement(SettingsModal)));
    const closesSettings = () => fx.dispatch.mock.calls.some(([action]) => action.type === "toggleAppSettings" && action.open === false);
    const dispatchKey = (target: EventTarget, init: KeyboardEventInit & { keyCode?: number }) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      if (init.keyCode !== undefined) {
        Object.defineProperty(event, "keyCode", { value: init.keyCode });
      }
      flushSync(() => { target.dispatchEvent(event); });
      return event;
    };

    type("openai");
    expect(search().value).toBe("openai");

    // IME composing Escape (both isComposing and WebKit keyCode 229) must not clear query or close Settings.
    dispatchKey(search(), { key: "Escape", isComposing: true });
    dispatchKey(search(), { key: "Escape", keyCode: 229 });
    expect(search().value).toBe("openai");
    expect(closesSettings()).toBe(false);

    // First real Escape clears search query and prevents the window listener from closing Settings.
    const firstEscape = dispatchKey(search(), { key: "Escape" });
    expect(firstEscape.defaultPrevented).toBe(true);
    expect(search().value).toBe("");
    expect(closesSettings()).toBe(false);

    // IME composing Escape on empty search input or another Settings input must still not close Settings.
    dispatchKey(search(), { key: "Escape", isComposing: true });
    dispatchKey(search(), { key: "Escape", keyCode: 229 });
    const otherInput = document.createElement("input");
    document.querySelector('[role="dialog"]')!.append(otherInput);
    otherInput.focus();
    dispatchKey(otherInput, { key: "Escape", isComposing: true });
    dispatchKey(otherInput, { key: "Escape", keyCode: 229 });
    expect(closesSettings()).toBe(false);

    // Second real Escape with empty search closes Settings.
    dispatchKey(search(), { key: "Escape" });
    expect(closesSettings()).toBe(true);
  });
});
