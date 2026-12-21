// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { SYSTEM_PERMISSIONS, type ResolvedSystemPermission, type SystemPermissionId } from "../../shared/permissions";
import {
  SystemPermissionCard,
  canShowPermissionRequestButton,
  iconStatusClass,
  permissionRequestLabel,
  primaryPermissionActionId,
  sortResolvedPermissions,
  statusLabel,
  statusPillClasses,
} from "./SystemPermissionCard";

function makeEntry(
  id: SystemPermissionId,
  status: ResolvedSystemPermission["status"],
  highlighted = false,
): ResolvedSystemPermission {
  const definition = SYSTEM_PERMISSIONS.find((item) => item.id === id)!;
  return { definition, status, highlighted };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("SystemPermissionCard helpers", () => {
  it("maps status labels, pill classes, icon classes, and request labels", () => {
    expect(statusLabel("granted")).toBe(t("systemPermissions.status.granted"));
    expect(statusLabel("missing")).toBe(t("systemPermissions.status.missing"));
    expect(statusLabel("pending")).toBe(t("systemPermissions.status.pending"));
    expect(statusLabel("unavailable")).toBe(t("systemPermissions.status.unavailable"));
    expect(statusLabel("not-applicable")).toBe(t("systemPermissions.status.notApplicable"));

    expect(statusPillClasses("granted")).toBe("bg-success/15 text-success");
    expect(statusPillClasses("missing")).toBe("bg-warning/15 text-warning");
    expect(statusPillClasses("pending")).toBe("bg-raised text-ink-secondary");
    expect(statusPillClasses("unavailable")).toBe("bg-danger/15 text-danger");
    expect(statusPillClasses("not-applicable")).toBe("bg-raised text-ink-tertiary");

    expect(iconStatusClass("granted")).toBe("text-success");
    expect(iconStatusClass("missing")).toBe("text-warning");
    expect(iconStatusClass("pending")).toBe("text-ink-secondary");
    expect(iconStatusClass("unavailable")).toBe("text-danger");
    expect(iconStatusClass("not-applicable")).toBe("text-ink-tertiary");

    expect(permissionRequestLabel("browserUse")).toBe(t("systemPermissions.action.enableBrowser"));
    expect(permissionRequestLabel("localComputer")).toBe(t("systemPermissions.action.checkControl"));
    expect(permissionRequestLabel("microphone")).toBe(t("systemPermissions.action.grant"));
  });

  it("sorts highlighted actionable, missing, pending, unavailable, highlighted granted, then remaining granted entries", () => {
    const items = [
      makeEntry("microphone", "granted", false),
      makeEntry("screen", "granted", true),
      makeEntry("browserUse", "unavailable", false),
      makeEntry("automation", "pending", false),
      makeEntry("localComputer", "missing", false),
      makeEntry("accessibility", "missing", true),
    ];

    expect(sortResolvedPermissions(items).map((entry) => entry.definition.id)).toEqual([
      "accessibility",
      "localComputer",
      "automation",
      "browserUse",
      "screen",
      "microphone",
    ]);
  });

  it("determines request button visibility and primary actionable entry across owner/admin and bridge states", () => {
    expect(canShowPermissionRequestButton(makeEntry("microphone", "missing"), false)).toBe(true);
    expect(canShowPermissionRequestButton(makeEntry("microphone", "granted"), true)).toBe(false);
    expect(canShowPermissionRequestButton(makeEntry("browserUse", "missing"), false)).toBe(false);
    expect(canShowPermissionRequestButton(makeEntry("browserUse", "missing"), true)).toBe(true);
    expect(canShowPermissionRequestButton(makeEntry("accessibility", "missing"), true)).toBe(false);

    const list = [
      makeEntry("accessibility", "missing"),
      makeEntry("browserUse", "missing"),
      makeEntry("microphone", "missing"),
    ];
    expect(primaryPermissionActionId(list, true, true)).toBe("accessibility");
    expect(primaryPermissionActionId(list, false, false)).toBe("microphone");
    expect(
      primaryPermissionActionId([makeEntry("automation", "pending"), makeEntry("accessibility", "missing")], true, true),
    ).toBe("accessibility");
    expect(primaryPermissionActionId([makeEntry("automation", "pending")], true, true)).toBeNull();
    expect(primaryPermissionActionId([makeEntry("microphone", "granted")], true, true)).toBeNull();
  });
});

describe("SystemPermissionCard component", () => {
  it("renders request and settings actions for actionable cards and fires callbacks", async () => {
    const onRequest = vi.fn();
    const onOpenSettings = vi.fn();
    const entry = makeEntry("microphone", "missing", true);

    await act(async () => {
      root.render(createElement(SystemPermissionCard, {
        entry,
        isBusy: false,
        isPrimaryCard: true,
        ownerOrAdmin: true,
        canOpenSettingsBridge: true,
        onRequest,
        onOpenSettings,
      }));
    });

    const card = host.querySelector('[data-permission-id="microphone"]')!;
    expect(card.getAttribute("data-permission-status")).toBe("missing");
    expect(card.className).toContain("border-warning/40");

    const buttons = Array.from(card.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.className).toContain("ui-button-primary");
    expect(buttons[1]!.className).not.toContain("ui-button-primary");

    await act(async () => {
      buttons[0]!.click();
      buttons[1]!.click();
    });
    expect(onRequest).toHaveBeenCalledWith(entry);
    expect(onOpenSettings).toHaveBeenCalledWith(entry);
  });

  it("promotes Open System Settings to primary when no request button is shown, and hides actions when granted", async () => {
    const onRequest = vi.fn();
    const onOpenSettings = vi.fn();
    const entry = makeEntry("accessibility", "missing", false);

    await act(async () => {
      root.render(createElement(SystemPermissionCard, {
        entry,
        isBusy: true,
        isPrimaryCard: true,
        ownerOrAdmin: true,
        canOpenSettingsBridge: true,
        onRequest,
        onOpenSettings,
      }));
    });

    const settingsBtn = host.querySelector<HTMLButtonElement>("button")!;
    expect(settingsBtn.textContent).toContain(t("systemPermissions.action.openSettings"));
    expect(settingsBtn.className).toContain("ui-button-primary");
    expect(settingsBtn.disabled).toBe(true);

    await act(async () => {
      root.render(createElement(SystemPermissionCard, {
        entry: makeEntry("accessibility", "granted", false),
        isBusy: false,
        isPrimaryCard: false,
        ownerOrAdmin: true,
        canOpenSettingsBridge: true,
        onRequest,
        onOpenSettings,
      }));
    });

    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect(host.textContent).toContain(t("systemPermissions.status.granted"));
  });

  it("renders pending macOS automation neutrally with re-check guidance and keeps Open System Settings available", async () => {
    const onRequest = vi.fn();
    const onOpenSettings = vi.fn();
    const entry = makeEntry("automation", "pending", false);

    await act(async () => {
      root.render(createElement(SystemPermissionCard, {
        entry,
        isBusy: false,
        isPrimaryCard: false,
        ownerOrAdmin: true,
        canOpenSettingsBridge: true,
        onRequest,
        onOpenSettings,
      }));
    });

    const card = host.querySelector('[data-permission-id="automation"]')!;
    expect(card.getAttribute("data-permission-status")).toBe("pending");
    expect(card.innerHTML).not.toContain("text-danger");
    expect(card.innerHTML).not.toContain("bg-danger");
    expect(card.textContent).toContain(t("systemPermissions.status.pending"));
    expect(card.textContent).toContain(t("systemPermissions.item.automation.pendingDescription"));

    const settingsBtn = card.querySelector<HTMLButtonElement>("button")!;
    expect(settingsBtn.textContent).toContain(t("systemPermissions.action.openSettings"));
    expect(settingsBtn.className).not.toContain("ui-button-primary");
    await act(async () => {
      settingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledWith(entry);
  });
});
