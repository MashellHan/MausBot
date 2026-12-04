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
    platform: "win32",
    installing: false,
    installPhase: "idle",
    canAutoInstall: true,
    installer: "winget",
    canOpenApp: false,
    canCliLogin: false,
    downloadUrl: "https://tailscale.com/download/windows",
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
  it("guides Winget install, transitions to sign-in, and fires onReady once polling sees Tailscale ready", async () => {
    vi.useFakeTimers();
    let current = makeStatus({ state: "not-installed", canAutoInstall: true, installer: "winget" });
    const status = vi.fn(async () => current);
    const install = vi.fn(async () => {
      current = makeStatus({ state: "signed-out", canAutoInstall: true, installer: "winget", canOpenApp: true, canCliLogin: true });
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
    expect(installBtn.textContent).toContain("Install with Winget");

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

  it("ignores stale poll responses during/after an action and guards unmounted runAction completions", async () => {
    vi.useFakeTimers();
    let resolvePoll2: ((value: TailscaleSetupStatus) => void) | null = null;
    let pollCalls = 0;
    const status = vi.fn(() => {
      pollCalls += 1;
      if (pollCalls === 1) return Promise.resolve(makeStatus({ state: "not-installed" }));
      return new Promise<TailscaleSetupStatus>((resolve) => { resolvePoll2 = resolve; });
    });
    let resolveInstall: ((value: { outcome: "installed"; status: TailscaleSetupStatus }) => void) | null = null;
    const install = vi.fn(() => new Promise<{ outcome: "installed"; status: TailscaleSetupStatus }>((resolve) => {
      resolveInstall = resolve;
    }));
    const onReady = vi.fn();

    Object.assign(window, {
      ogb: {
        tailscaleSetup: { status, install, open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "client", onReady }));
      await Promise.resolve();
    });

    // Trigger second poll (in-flight), then start install action before poll 2 resolves.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(resolvePoll2).not.toBeNull();

    const installBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!;
    await act(async () => {
      installBtn.click();
      await Promise.resolve();
    });

    // Install finishes with ready status.
    await act(async () => {
      resolveInstall!({ outcome: "installed", status: makeStatus({ state: "ready", name: "win.tail1234.ts.net", https: true }) });
      await Promise.resolve();
    });
    expect(onReady).toHaveBeenCalledTimes(1);

    // Stale poll 2 finally resolves with not-installed: must be ignored and must not clear readyNotifiedRef or overwrite status.
    await act(async () => {
      resolvePoll2!(makeStatus({ state: "not-installed" }));
      await Promise.resolve();
    });
    expect(host.querySelector("[data-tailscale-setup]")).toBeNull();
    expect(onReady).toHaveBeenCalledTimes(1);

    // Unmount while sign-in action is in flight -> onReady must NOT fire after unmount.
    let resolveSignIn: ((value: { outcome: "opened-login"; status: TailscaleSetupStatus }) => void) | null = null;
    const onReadyUnmounted = vi.fn();
    Object.assign(window, {
      ogb: {
        tailscaleSetup: {
          status: vi.fn(async () => makeStatus({ state: "signed-out", canAutoInstall: false, installer: null })),
          install: vi.fn(),
          open: vi.fn(),
          signIn: vi.fn(() => new Promise((resolve) => { resolveSignIn = resolve; })),
          openDownload: vi.fn(),
          openAdmin: vi.fn(),
        },
      },
    });
    await act(async () => { root!.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "client", onReady: onReadyUnmounted }));
      await Promise.resolve();
    });
    const signInBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-signin]")!;
    await act(async () => {
      signInBtn.click();
      await Promise.resolve();
    });
    await act(async () => { root!.unmount(); });
    root = null;
    await act(async () => {
      resolveSignIn!({ outcome: "opened-login", status: makeStatus({ state: "ready", name: "late.tail1234.ts.net", https: true }) });
      await Promise.resolve();
    });
    expect(onReadyUnmounted).not.toHaveBeenCalled();
  });

  it("shows a generic action error (not installFailed) when a non-install action fails and hides stale install-failed once installed", async () => {
    const signedOut = makeStatus({
      state: "signed-out",
      platform: "darwin",
      canAutoInstall: false,
      installer: null,
      error: "install-failed",
    });
    const signIn = vi.fn(async () => ({ outcome: "unavailable" as const, status: signedOut }));
    Object.assign(window, {
      ogb: {
        tailscaleSetup: {
          status: vi.fn(async () => signedOut),
          install: vi.fn(),
          open: vi.fn(),
          signIn,
          openDownload: vi.fn(),
          openAdmin: vi.fn(),
        },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "client" }));
      await Promise.resolve();
    });

    // Stale install-failed error is not shown once state is no longer not-installed.
    expect(host.querySelector("[data-tailscale-setup-error]")).toBeNull();

    // Non-install failure shows actionFailed copy, never installFailed.
    const signInBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-signin]")!;
    await act(async () => {
      signInBtn.click();
      await Promise.resolve();
    });
    const alert = host.querySelector("[data-tailscale-setup-error]");
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Could not complete that Tailscale action");
    expect(alert!.textContent).not.toContain("Could not finish installing Tailscale");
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

  it("surfaces live downloading/launching phases while direct install is in flight", async () => {
    vi.useFakeTimers();
    let current = makeStatus({ state: "not-installed", platform: "darwin", installer: "direct", installPhase: "idle" });
    let resolveInstall: ((value: { outcome: "installed"; status: TailscaleSetupStatus }) => void) | null = null;
    const status = vi.fn(async () => current);
    const install = vi.fn(() => new Promise<{ outcome: "installed"; status: TailscaleSetupStatus }>((resolve) => {
      resolveInstall = resolve;
    }));
    Object.assign(window, {
      ogb: {
        tailscaleSetup: {
          status,
          install,
          open: vi.fn(),
          signIn: vi.fn(),
          openDownload: vi.fn(),
          openAdmin: vi.fn(),
        },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(TailscaleSetupCard, { mode: "client" }));
      await Promise.resolve();
    });

    const installBtn = host.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!;
    expect(installBtn.textContent).toContain("Install Tailscale");

    // Clicking Install immediately transitions direct installs into Downloading phase.
    await act(async () => {
      installBtn.click();
      await Promise.resolve();
    });
    expect(host.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!.textContent).toContain("Downloading Tailscale");

    // Live poll during in-flight install updates phase to Opening Tailscale…
    current = makeStatus({ state: "not-installed", platform: "darwin", installer: "direct", installing: true, installPhase: "launching" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(host.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!.textContent).toContain("Opening Tailscale");

    // Action resolves cleanly into not-running state.
    await act(async () => {
      resolveInstall!({ outcome: "installed", status: makeStatus({ state: "not-running", platform: "darwin", installer: "direct", canOpenApp: true }) });
      await Promise.resolve();
    });
    expect(host.querySelector('[data-tailscale-setup="not-running"]')).not.toBeNull();
  });
});
