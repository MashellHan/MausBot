import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettingsSection } from "@/state/store";
import { SettingsModal } from "./SettingsModal";
import { preloadSettingsPage } from "./settings/pages/SettingsPageBody";
import type { TailscaleFunnelConnection } from "../lib/tailscale-funnel";

beforeAll(() => preloadSettingsPage("phone"));

// These pin the card as always offered; the server decides who may act.
const fixture = vi.hoisted(() => ({ section: "companion" as AppSettingsSection, config: undefined as { cloudHome?: boolean } | undefined, phonePairing: 0, funnel: null as TailscaleFunnelConnection | null }));
vi.mock("@/lib/tailscale-funnel", () => ({ useTailscaleFunnel: () => fixture.funnel }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {}, useInterfaceMode: () => "advanced", setInterfaceMode: vi.fn() }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {} }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(),
  useStore: () => ({ state: { appSettingsSection: fixture.section, config: fixture.config, appSettingsPhonePairing: fixture.phonePairing, instances: [], bots: [] }, dispatch: vi.fn() }),
}));
vi.mock("./RemoteComputerSection", () => ({ RemoteComputerSection: () => null }));
vi.mock("./CustomDomainSettings", () => ({ CustomDomainSettings: () => null }));
vi.mock("./PhoneDevicesSection", () => ({
  PhoneDevicesSection: ({ focusRequest, pairSectionExtra }: { focusRequest?: number; pairSectionExtra?: ReactNode }) =>
    createElement("div", null, `COMPANION_SECTION focus=${focusRequest ?? 0}`, pairSectionExtra),
}));
vi.mock("./ServerPairingCard", () => ({ ServerPairingCard: ({ cloudHome, focusRequest }: { cloudHome?: boolean; focusRequest?: number }) => `SERVER_PAIRING_CARD_MARKER${cloudHome ? " cloud" : ""} focus=${focusRequest ?? 0}` }));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.section = "companion";
  fixture.config = undefined;
  fixture.phonePairing = 0;
  fixture.funnel = null;
  vi.stubGlobal("document", { documentElement: { dataset: {} } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const render = () => renderToStaticMarkup(createElement(SettingsModal));

describe("Settings → Phone & devices: server pairing card visibility", () => {
  it("is offered on a hosted server reached from a browser (no window.ogb)", () => {
    vi.stubGlobal("window", {});
    expect(render()).toContain("SERVER_PAIRING_CARD_MARKER");
  });

  it("is offered inside the desktop app when it owns the server being paired against", () => {
    vi.stubGlobal("window", { ogb: {} });
    expect(render()).toContain("SERVER_PAIRING_CARD_MARKER");
  });

  it("is not a page for a desktop that drives another computer: it opens This app's place of that connection instead", () => {
    vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
    const html = render();
    expect(html).not.toContain("SERVER_PAIRING_CARD_MARKER");
    expect(html).not.toContain('data-settings-page="phone"');
  });

  it("on an OMB Cloud home, which is personal, tells the card so and offers no People section to invite anyone", () => {
    vi.stubGlobal("window", {});
    expect(render()).toContain(">People<");
    fixture.config = { cloudHome: true };
    const html = render();
    expect(html).toContain("SERVER_PAIRING_CARD_MARKER cloud");
    expect(html).not.toContain(">People<");
  });
});

describe("Settings → Remote access opened by Connect your phone", () => {
  it("waits for Funnel detection and reveals the native action when its HTTPS origin is verified", () => {
    fixture.phonePairing = 3;
    vi.stubGlobal("window", { ogb: { companion: {} } });
    fixture.funnel = { checking: true, state: null, refresh: vi.fn() };
    const pending = render();
    expect(pending).toContain("COMPANION_SECTION focus=0");
    expect(pending).toContain("SERVER_PAIRING_CARD_MARKER focus=0");
    fixture.funnel = { ...fixture.funnel, checking: false, state: { status: "ready", origin: "https://computer.tail123.ts.net" } };
    const ready = render();
    expect(ready).toContain("SERVER_PAIRING_CARD_MARKER focus=3");
    expect(ready).toContain("COMPANION_SECTION focus=0");
    fixture.funnel = { ...fixture.funnel, state: { status: "unavailable", reason: "unverified" } };
    const failed = render();
    expect(failed).toContain("SERVER_PAIRING_CARD_MARKER focus=3");
    expect(failed).toContain("COMPANION_SECTION focus=0");
    fixture.funnel = { ...fixture.funnel, state: { status: "unavailable", reason: "not-configured" } };
    expect(render()).toContain("COMPANION_SECTION focus=3");
  });
  it("on this computer, reveals the phone flow, not the server's pairing code", () => {
    fixture.phonePairing = 3;
    vi.stubGlobal("window", { ogb: { companion: {} } });
    const html = render();
    expect(html).toContain("COMPANION_SECTION focus=3");
    expect(html).not.toContain("SERVER_PAIRING_CARD_MARKER");
  });

  it("on the person's own Cloud in this window, reveals the Cloud's own pairing code", () => {
    fixture.phonePairing = 2;
    fixture.config = { cloudHome: true };
    vi.stubGlobal("window", { ogb: { cloudPlan: {} } });
    const html = render();
    expect(html).toContain("SERVER_PAIRING_CARD_MARKER cloud focus=2");
    expect(html).not.toContain("COMPANION_SECTION");
  });

  it("on another server in a browser, reveals that server's pairing code", () => {
    fixture.phonePairing = 1;
    vi.stubGlobal("window", {});
    const html = render();
    expect(html).toContain("SERVER_PAIRING_CARD_MARKER focus=1");
    expect(html).not.toContain("COMPANION_SECTION");
  });

  it("a plain visit reveals nothing", () => {
    vi.stubGlobal("window", { ogb: { companion: {} } });
    const html = render();
    expect(html).toContain("COMPANION_SECTION focus=0");
    expect(html).not.toContain("SERVER_PAIRING_CARD_MARKER");
  });

  it("is Phone & devices on this computer and on a server's own page alike", () => {
    vi.stubGlobal("window", { ogb: { companion: {} } });
    expect(render()).toContain(">Phone &amp; devices<");
    vi.stubGlobal("window", {});
    const html = render();
    expect(html).toContain(">Phone &amp; devices<");
    expect(html).not.toContain("This server");
  });
});
