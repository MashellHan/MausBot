// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TailscaleSetupStatus } from "../../electron/tailscale-setup.mjs";
import { setLocale } from "@/lib/i18n";

const { TailscaleSetupCard } = await import("./TailscaleSetupCard");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<TailscaleSetupStatus> = {}): TailscaleSetupStatus {
  return {
    state: "not-installed",
    name: null,
    https: false,
    platform: "darwin",
    installing: false,
    canAutoInstall: true,
    installer: "brew",
    canOpenApp: false,
    canCliLogin: false,
    downloadUrl: "https://tailscale.com/download/mac",
    adminUrl: "https://login.tailscale.com/admin/dns",
    installCommand: null,
    permissionCommand: null,
    error: null,
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  document.body.innerHTML = "";
});

describe("TailscaleSetupCard", () => {
  it("guides Homebrew install, transitions to sign-in, and fires onReady once polling sees Tailscale ready", async () => {
    vi.useFakeTimers();
    let current = makeStatus({ state: "not-installed", canAutoInstall: true, installer: "brew" });
    const status = vi.fn(async () => current);
    const install = vi.fn(async () => {
      current = makeStatus({ state: "signed-out", canAutoInstall: true, installer: "brew", canOpenApp: true, canCliLogin: true });
      return { outcome: "installed" as const, status: current };
    });
    const signIn = vi.fn(async () => ({ outcome: "opened-login" as const, status: current }));
    const openDownload = vi.fn(async () => ({ outcome: "opened-download" as const, status: current }));
    const onReady = vi.fn();

    Object.assign(window, {
      ogb: {
        tailscaleSetup: { status, install, open: vi.fn(), signIn, openDownload, openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "client", onReady }));
      await Promise.resolve();
    });

    expect(host.querySelector('[data-tailscale-setup="not-installed"]')).not.toBeNull();
    const installBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!;
    expect(installBtn.textContent).toContain("Install with Homebrew");

    await act(async () => {
      installBtn.click();
      await Promise.resolve();
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-tailscale-setup="signed-out"]')).not.toBeNull();

    const signInBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-signin]")!;
    await act(async () => {
      signInBtn.click();
      await Promise.resolve();
    });
    expect(signIn).toHaveBeenCalledTimes(1);

    current = makeStatus({ state: "ready", name: "macbook.tail1234.ts.net", https: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ state: "ready", name: "macbook.tail1234.ts.net" }));
    expect(host.querySelector("[data-tailscale-setup]")).toBeNull();
  });

  it("shows copyable install command on Linux and surfaces install failure with download fallback", async () => {
    const failedStatus = makeStatus({
      state: "not-installed",
      platform: "linux",
      canAutoInstall: false,
      installer: null,
      installCommand: "curl -fsSL https://tailscale.com/install.sh | sh",
      error: "install-failed",
    });
    const openDownload = vi.fn(async () => ({ outcome: "opened-download" as const, status: failedStatus }));
    Object.assign(window, {
      ogb: {
        tailscaleSetup: {
          status: vi.fn(async () => failedStatus),
          install: vi.fn(),
          open: vi.fn(),
          signIn: vi.fn(),
          openDownload,
          openAdmin: vi.fn(),
        },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "host" }));
      await Promise.resolve();
    });

    expect(host.textContent).toContain("curl -fsSL https://tailscale.com/install.sh | sh");
    expect(host.querySelector("[data-tailscale-setup-error]")).not.toBeNull();
    const downloadBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-download]")!;
    await act(async () => {
      downloadBtn.click();
      await Promise.resolve();
    });
    expect(openDownload).toHaveBeenCalledTimes(1);
  });
});
