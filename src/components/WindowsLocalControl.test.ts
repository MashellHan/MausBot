// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { resetSystemPermissionsModalForTest } from "@/lib/system-permissions-modal";

const fixture = vi.hoisted(() => ({
  platform: "win32" as DesktopCapabilities["host"]["platform"],
  localComputer: {
    available: false,
    support: "unsupported",
    enabled: false,
    status: "unavailable",
    reasonCode: "cua-driver-blocked",
    message: "Access is denied (os error 5)",
  } as DesktopCapabilities["localComputer"],
  openPermissionsModal: vi.fn(),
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

vi.mock("@/lib/system-permissions-modal", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/system-permissions-modal")>(),
  openSystemPermissionsModal: fixture.openPermissionsModal,
}));

const { WindowsLocalControl } = await import("./WindowsLocalControl");

let host: HTMLDivElement;
let root: Root;

const render = (element: ReturnType<typeof createElement>) => flushSync(() => root.render(element));
const settle = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  setLocale("en");
  resetSystemPermissionsModalForTest();
  fixture.platform = "win32";
  fixture.localComputer = {
    available: false,
    support: "unsupported",
    enabled: false,
    status: "unavailable",
    reasonCode: "cua-driver-blocked",
    message: "Access is denied (os error 5)",
  } as DesktopCapabilities["localComputer"];
  fixture.openPermissionsModal.mockReset();
  (window as unknown as { ogb?: unknown }).ogb = {
    platform: "win32",
    localControl: { retry: vi.fn(async () => ({})) },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as unknown as { ogb?: unknown }).ogb;
  resetSystemPermissionsModalForTest();
  setLocale("en");
});

describe("WindowsLocalControl", () => {
  it("renders blocked driver guidance with token-safe accent contrast and opens SystemPermissionsModal", () => {
    render(createElement(WindowsLocalControl));

    const section = host.querySelector('[data-windows-local-control="cua-driver-blocked"]');
    expect(section).not.toBeNull();
    expect(host.textContent).toContain("Screen control isn't running on this PC");
    expect(host.textContent).toContain("Windows Security may have stopped it");
    expect(host.textContent).toContain("Access is denied (os error 5)");

    const buttons = [...host.querySelectorAll("button")] as HTMLButtonElement[];
    const startButton = buttons.find((button) => button.textContent?.includes("Start screen control"))!;
    expect(startButton.className).toContain("bg-accent");
    expect(startButton.className).toContain("text-accent-ink");
    expect(startButton.className).not.toContain("text-white");

    const permissionsButton = buttons.find((button) => button.textContent?.includes("Manage permissions"))!;
    flushSync(() => permissionsButton.click());
    expect(fixture.openPermissionsModal).toHaveBeenCalledWith({
      focusPermissions: ["localComputer"],
      reason: "Access is denied (os error 5)",
    });
  });

  it("retries Windows local control and surfaces an alert if retry fails", async () => {
    const retry = vi.fn().mockRejectedValueOnce(new Error("Driver spawn blocked"));
    (window as unknown as { ogb?: unknown }).ogb = { platform: "win32", localControl: { retry } };

    render(createElement(WindowsLocalControl));

    const startButton = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Start screen control"),
    ) as HTMLButtonElement;
    flushSync(() => startButton.click());
    await settle();

    expect(retry).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Driver spawn blocked");
    expect(startButton.disabled).toBe(false);
  });

  it("renders nothing on non-Windows hosts, remote clients, or when local control is already available", () => {
    fixture.platform = "darwin";
    render(createElement(WindowsLocalControl));
    expect(host.innerHTML).toBe("");

    fixture.platform = "win32";
    fixture.localComputer = { ...fixture.localComputer, reasonCode: "remote-server" };
    render(createElement(WindowsLocalControl));
    expect(host.innerHTML).toBe("");

    fixture.localComputer = { ...fixture.localComputer, available: true, reasonCode: undefined };
    render(createElement(WindowsLocalControl));
    expect(host.innerHTML).toBe("");
  });
});
