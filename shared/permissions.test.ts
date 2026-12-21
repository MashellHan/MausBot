import { describe, expect, it } from "vitest";
import {
  SYSTEM_PERMISSIONS,
  detectMissingPermissions,
  resolveSystemPermissions,
  systemPermissionById,
} from "./permissions";

describe("SYSTEM_PERMISSIONS registry", () => {
  it("enumerates all expected first-class permissions with unique ids and metadata", () => {
    const ids = SYSTEM_PERMISSIONS.map((item) => item.id);
    expect(ids).toEqual([
      "accessibility",
      "screen",
      "automation",
      "localComputer",
      "browserUse",
      "microphone",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(systemPermissionById("automation").settingsPane).toBe("automation");
    expect(systemPermissionById("accessibility").requiresRelaunch).toBe(true);
    expect(systemPermissionById("screen").requiresRelaunch).toBe(true);
    expect(systemPermissionById("microphone").requestable).toBe(true);
  });

  it("resolves macOS missing accessibility & screen permissions from localComputer diagnostics", () => {
    const resolved = resolveSystemPermissions({
      platform: "darwin",
      desktopBridge: true,
      localComputer: {
        available: false,
        reasonCode: "permissions-required",
        message: "Accessibility and Screen Recording required; grant access in System Settings",
      },
      permStatus: { mic: "granted", pageMic: "allowed" },
      browserEnabled: true,
      browserAvailable: true,
    });
    const byId = Object.fromEntries(resolved.map((entry) => [entry.definition.id, entry.status]));
    expect(byId.accessibility).toBe("missing");
    expect(byId.screen).toBe("missing");
    expect(byId.automation).toBe("pending");
    expect(byId.localComputer).toBe("missing");
    expect(byId.browserUse).toBe("granted");
    expect(byId.microphone).toBe("granted");
  });

  it("distinguishes macOS automation pending, missing (-1743 or hint), unavailable, and granted states", () => {
    const statusOf = (context: Parameters<typeof resolveSystemPermissions>[0]) =>
      resolveSystemPermissions(context).find((entry) => entry.definition.id === "automation")?.status;

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: {
          available: false,
          reasonCode: "permissions-required",
          message: "Accessibility and Screen Recording required",
        },
      }),
    ).toBe("pending");

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: {
          available: false,
          reasonCode: "permissions-required",
          message: "Not authorized to send Apple events to System Events (-1743)",
        },
      }),
    ).toBe("missing");

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: { available: false, reasonCode: "permissions-required" },
        missingHints: new Set(["automation"]),
      }),
    ).toBe("missing");

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: { available: false, reasonCode: "macos-version-unsupported", message: "macOS 15+ required" },
      }),
    ).toBe("unavailable");

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: { available: false, reasonCode: "driver-crash", message: "CUA backend failed to start" },
      }),
    ).toBe("unavailable");

    expect(
      statusOf({
        platform: "darwin",
        desktopBridge: true,
        localComputer: { available: true },
      }),
    ).toBe("granted");
  });

  it("marks macOS-only permissions as not-applicable on Windows and remote clients", () => {
    const windows = resolveSystemPermissions({
      platform: "win32",
      desktopBridge: true,
      localComputer: { available: true },
      permStatus: { mic: "not-determined" },
      browserEnabled: false,
      browserAvailable: true,
    });
    const winMap = Object.fromEntries(windows.map((entry) => [entry.definition.id, entry.status]));
    expect(winMap.accessibility).toBe("not-applicable");
    expect(winMap.screen).toBe("not-applicable");
    expect(winMap.automation).toBe("not-applicable");
    expect(winMap.localComputer).toBe("granted");
    expect(winMap.browserUse).toBe("missing");
    expect(winMap.microphone).toBe("missing");

    const remote = resolveSystemPermissions({
      platform: "darwin",
      remote: true,
      localComputer: { available: false, reasonCode: "remote-server" },
    });
    expect(remote.every((entry) => entry.status === "not-applicable")).toBe(true);
  });

  it("detects missing permissions from turn failures and place states", () => {
    expect(
      detectMissingPermissions({
        platform: "darwin",
        message: "Not authorized to send Apple events to System Events (-1743)",
      }),
    ).toEqual(["automation"]);

    expect(
      detectMissingPermissions({
        platform: "darwin",
        placeState: "local-unavailable",
        localComputer: { available: false, message: "Screen Recording required" },
      }),
    ).toEqual(["screen", "localComputer"]);

    expect(
      detectMissingPermissions({
        platform: "darwin",
        placeState: "browser-off",
        browserEnabled: false,
      }),
    ).toEqual(["browserUse"]);
  });
});
