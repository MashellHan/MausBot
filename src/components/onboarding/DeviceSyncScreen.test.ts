// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const { DeviceSyncScreen } = await import("./DeviceSyncScreen");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("DeviceSyncScreen", () => {
  it("starts on sign-in when signed out, advances directly to Tailscale sync once signed in, and connects a discovered device", async () => {
    vi.useFakeTimers();
    let accountListener: ((state: unknown) => void) | null = null;
    const cloudAccount = {
      state: vi.fn(async () => ({ status: "signed-out" })),
      onState: vi.fn((cb: (state: unknown) => void) => {
        accountListener = cb;
        return () => { accountListener = null; };
      }),
      signInStart: vi.fn(),
      signInVerify: vi.fn(),
      signInCancel: vi.fn(),
      begin: vi.fn(),
    };
    let tailscaleReady = false;
    const tailnetPeers = vi.fn(async () => ({
      scannedAt: 1000,
      tailnetReady: tailscaleReady,
      peers: tailscaleReady
        ? [{
            status: "ready" as const,
            environmentId: "env-studio",
            label: "Mac Studio",
            version: "0.1.169",
            origin: "https://mac-studio.tail1234.ts.net",
            https: true,
            dnsName: "mac-studio.tail1234.ts.net",
            hostName: "mac-studio",
            os: "macos",
            online: true,
          }]
        : [],
    }));
    const add = vi.fn(async () => ({ outcome: "connected" }));
    const setTailscaleComputers = vi.fn(async (on: boolean) => ({ routes: { tailscale: { on, computers: on } } }));
    const tailscaleSetup = {
      status: vi.fn(async () => ({
        state: tailscaleReady ? ("ready" as const) : ("not-installed" as const),
        name: tailscaleReady ? "laptop.tail1234.ts.net" : null,
        https: tailscaleReady,
        platform: "darwin",
        installing: false,
        canAutoInstall: false,
        installer: null,
        canOpenApp: false,
        canCliLogin: false,
        downloadUrl: "https://tailscale.com/download/mac",
        adminUrl: "https://login.tailscale.com/admin/dns",
        installCommand: "brew install --cask tailscale-app",
        permissionCommand: null,
        error: null,
      })),
      install: vi.fn(),
      open: vi.fn(),
      signIn: vi.fn(),
      openDownload: vi.fn(),
      openAdmin: vi.fn(),
    };
    Object.assign(window, {
      ogb: {
        cloudAccount,
        workspaces: { tailnetPeers, add },
        companion: { state: vi.fn(async () => ({ routes: { tailscale: { on: false, computers: false } } })), setTailscaleComputers },
        tailscaleSetup,
      },
    });

    const onBack = vi.fn();
    const onContinueLocal = vi.fn();
    const onConnected = vi.fn();

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(DeviceSyncScreen, { onBack, onContinueLocal, onConnected }));
      await Promise.resolve();
    });

    expect(host.querySelector('[data-welcome-devices="sign-in"]')).not.toBeNull();
    expect(tailnetPeers).not.toHaveBeenCalled();

    // Once user signs in, screen automatically moves straight to device sync + Tailscale setup.
    await act(async () => {
      accountListener?.({ status: "connected", account: { email: "alice@example.com" } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.querySelector('[data-welcome-devices="sync"]')).not.toBeNull();
    expect(host.querySelector("[data-devices-signed-in]")?.textContent).toContain("alice@example.com");
    expect(host.querySelector('[data-tailscale-setup="not-installed"]')).not.toBeNull();

    // Once Tailscale becomes ready, peers auto-scan and appear for 1-click pairing.
    tailscaleReady = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(tailnetPeers).toHaveBeenLastCalledWith(true);
    expect(tailnetPeers.mock.results.length).toBe(2);
    await act(async () => {
      await tailnetPeers.mock.results.at(-1)?.value;
    });
    const peerBtn = host.querySelector<HTMLButtonElement>('[data-devices-peer="mac-studio.tail1234.ts.net"]');
    expect(peerBtn).not.toBeNull();
    await act(async () => {
      peerBtn!.click();
    });

    const codeInput = host.querySelector<HTMLInputElement>("[data-devices-pair-code]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(codeInput, "7KQ2-M9XD-H4TP");
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Also test toggling bidirectional sharing on this computer.
    const shareSwitch = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => {
      shareSwitch.click();
      await Promise.resolve();
    });
    expect(setTailscaleComputers).toHaveBeenCalledWith(true);

    const connectBtn = host.querySelector<HTMLButtonElement>("[data-devices-connect]")!;
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
    });
    expect(add).toHaveBeenCalledWith("link", "https://mac-studio.tail1234.ts.net", "7KQ2-M9XD-H4TP");
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("allows skipping account sign-in to sync directly over Tailscale without a cloud account", async () => {
    Object.assign(window, {
      ogb: {
        cloudAccount: {
          state: vi.fn(async () => ({ status: "signed-out" })),
          onState: vi.fn(() => () => {}),
        },
        workspaces: {
          tailnetPeers: vi.fn(async () => ({ scannedAt: 1000, tailnetReady: true, peers: [] })),
        },
      },
    });
    const onContinueLocal = vi.fn();
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(DeviceSyncScreen, { onBack: vi.fn(), onContinueLocal, onConnected: vi.fn() }));
      await Promise.resolve();
    });

    expect(host.querySelector('[data-welcome-devices="sign-in"]')).not.toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-devices-skip-signin]")!.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-welcome-devices="sync"]')).not.toBeNull();
    expect(host.querySelector("[data-devices-empty]")).not.toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-devices-continue-local]")!.click();
    });
    expect(onContinueLocal).toHaveBeenCalledTimes(1);
  });
});
