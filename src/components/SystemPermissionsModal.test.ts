import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import {
  closeSystemPermissionsModal,
  openSystemPermissionsModal,
  promptSystemPermissionsModal,
  resetSystemPermissionsModalForTest,
} from "@/lib/system-permissions-modal";

const fixture = vi.hoisted(() => ({
  platform: "darwin" as "darwin" | "win32" | "linux" | "other",
  remote: false,
  localComputer: {
    available: false,
    support: "supported",
    enabled: true,
    status: "error",
    reasonCode: "permissions-required",
    message: "Accessibility and Screen Recording required",
  } as DesktopCapabilities["localComputer"],
  browserEnabled: false,
  browserAvailable: true,
}));

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({
    state: {
      config: {
        features: { browser: fixture.browserEnabled },
        browserEngine: { kind: fixture.browserAvailable ? "engine" : "unavailable", installable: !fixture.browserAvailable },
      },
    },
    dispatch: vi.fn(),
  }),
}));

vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({
    capabilities: {
      host: { platform: fixture.platform },
      localComputer: fixture.localComputer,
    },
    ready: true,
  }),
}));

vi.mock("@/lib/use-owner-or-admin", () => ({
  useOwnerOrAdmin: () => true,
}));

import { SystemPermissionsModal, SystemPermissionsSettingsRow } from "./SystemPermissionsModal";
import { detectMissingPermissions } from "../../shared/permissions";

beforeEach(() => {
  setLocale("en");
  resetSystemPermissionsModalForTest();
  fixture.platform = "darwin";
  fixture.remote = false;
  fixture.localComputer = {
    available: false,
    support: "supported",
    enabled: true,
    status: "error",
    reasonCode: "permissions-required",
    message: "Accessibility and Screen Recording required",
  };
  fixture.browserEnabled = false;
  fixture.browserAvailable = true;
  vi.stubGlobal("window", {
    ogb: {
      platform: "darwin",
      remoteClient: { active: fixture.remote },
      permOpenSettings: vi.fn(),
      permRequestMic: vi.fn(),
      permStatus: vi.fn(async () => ({ mic: "not-determined" })),
      getCapabilities: vi.fn(),
      relaunch: vi.fn(),
      localControl: { retry: vi.fn() },
    },
  });
});

afterEach(() => {
  resetSystemPermissionsModalForTest();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("SystemPermissionsModal & store controller", () => {
  it("renders all applicable permission cards when opened and puts missing/focused items first", () => {
    openSystemPermissionsModal({
      focusPermissions: ["browserUse", "accessibility"],
      reason: "Browser and macOS permissions are required.",
    });
    const html = renderToStaticMarkup(createElement(SystemPermissionsModal));
    expect(html).toContain('role="dialog"');
    expect(html).toContain("System permissions");
    expect(html).toContain("Browser and macOS permissions are required.");
    expect(html).toContain('data-permission-id="accessibility"');
    expect(html).toContain('data-permission-id="screen"');
    expect(html).toContain('data-permission-id="automation"');
    expect(html).toContain('data-permission-id="localComputer"');
    expect(html).toContain('data-permission-id="browserUse"');
    expect(html).toContain('data-permission-id="microphone"');
    expect(html).toContain("Enable built-in browser");
    expect(html).toContain("Open System Settings");
    expect(html).toContain("Re-check");
    expect(html).toContain("Relaunch");
    expect(html).toContain("Not now");
    expect(html.match(/ui-button-primary/g)?.length).toBe(1);
    expect(html).not.toMatch(/space-y-2\.5|gap-2\.5|p-3\.5|border-hairline\/40|bg-accent\/15|bg-success\/15 text-success"><svg|text-\[16px\]/);
  });

  it("deduplicates automatic prompts dismissed during the same session while allowing manual opens", () => {
    const first = promptSystemPermissionsModal({
      trigger: "startup",
      focusPermissions: ["accessibility", "screen"],
      reason: "Needs permissions",
    });
    expect(first).toBe(true);
    closeSystemPermissionsModal({ dismissForSession: true });

    const duplicate = promptSystemPermissionsModal({
      trigger: "startup",
      focusPermissions: ["screen", "accessibility"],
      reason: "Needs permissions",
    });
    expect(duplicate).toBe(false);

    openSystemPermissionsModal({ focusPermissions: ["accessibility"] });
    expect(renderToStaticMarkup(createElement(SystemPermissionsModal))).toContain('data-system-permissions-modal=""');
  });

  it("renders a settings row that surfaces missing permission count without counting pending automation", () => {
    const html = renderToStaticMarkup(createElement(SystemPermissionsSettingsRow));
    expect(html).toContain("System permissions");
    expect(html).toContain("Manage permissions");
    // accessibility + screen + localComputer + browserUse = 4 missing (automation is pending, microphone is unavailable without permSnapshot).
    expect(html).toContain("4 permission(s) still need attention.");
  });

  it("shows Automation as neutral Pending check (never red Unavailable) when only Accessibility/Screen are missing", () => {
    openSystemPermissionsModal({
      focusPermissions: ["accessibility", "screen"],
      reason: "Needs macOS permissions",
    });
    const html = renderToStaticMarkup(createElement(SystemPermissionsModal));
    const automationIdx = html.indexOf('data-permission-id="automation"');
    const accessibilityIdx = html.indexOf('data-permission-id="accessibility"');
    const screenIdx = html.indexOf('data-permission-id="screen"');
    expect(automationIdx).toBeGreaterThan(accessibilityIdx);
    expect(automationIdx).toBeGreaterThan(screenIdx);
    const automationCardEnd = html.indexOf('data-permission-id="', automationIdx + 1);
    const automationCard = automationCardEnd === -1 ? html.slice(automationIdx) : html.slice(automationIdx, automationCardEnd);
    expect(automationCard).toContain('data-permission-status="pending"');
    expect(automationCard).toContain("Pending check");
    expect(automationCard).toContain("Automatically re-checked once Accessibility and Screen Recording are granted");
    expect(automationCard).toContain("Open System Settings");
    expect(automationCard).not.toContain("bg-danger");
    expect(automationCard).not.toContain("text-danger");
    expect(automationCard).not.toContain("ui-button-primary");
  });

  it("supports browser/local/automation failure detection for proactive modal prompting", () => {
    const missing = detectMissingPermissions({
      platform: "darwin",
      message: "Turn on browser use or grant Automation permission",
      placeState: "browser-off",
      browserEnabled: false,
    });
    expect(missing).toEqual(["automation", "browserUse"]);
    expect(promptSystemPermissionsModal({ trigger: "task", focusPermissions: missing, reason: "Needs permissions" })).toBe(true);
    const html = renderToStaticMarkup(createElement(SystemPermissionsModal));
    expect(html).toContain('data-permission-id="browserUse"');
    expect(html).toContain("Needs permissions");
  });
});
