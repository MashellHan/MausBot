// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import type { TailscaleSetupStatus } from "../../electron/tailscale-setup.mjs";
import { setLocale } from "@/lib/i18n";
import { launchDialogShown } from "@/lib/launch-dialogs";
import { LOCAL_VIEWER, markWelcomeFinished, WELCOME_VERSION } from "@/lib/onboarding";

let mockState = {
  config: {
    profile: { email: "" },
    onboarding: { completedAt: "2026-12-01T00:00:00.000Z", version: WELCOME_VERSION, reelSeen: true, hintsSeen: [] as string[] },
  },
  welcomeOpen: false,
  tourOpen: false,
  appSettingsOpen: false,
  pluginsOpen: false,
  cloudAdd: null as unknown,
};

const apiMock = vi.fn(async () => mockState.config);
const dispatchMock = vi.fn();

vi.mock("@/state/store", () => ({
  api: (...args: unknown[]) => apiMock(...(args as [])),
}));

vi.mock("@/state/store-select", () => ({
  sameFields: () => false,
  useStoreSelector: (selector: (s: typeof mockState) => unknown) => selector(mockState),
  useStoreDispatch: () => dispatchMock,
}));

let mockMausBotDue = false;

vi.mock("./MausBotWelcome", () => ({
  useMausBotWelcomeDue: () => ({ bot: undefined, due: mockMausBotDue }),
}));

const { CROSS_DEVICE_SETUP_DISMISSED, CrossDeviceSetupPopup, openCrossDeviceSetupPopup } = await import("./CrossDeviceSetupPopup");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeStatus(overrides: Partial<TailscaleSetupStatus> = {}): TailscaleSetupStatus {
  return {
    state: "not-installed",
    name: null,
    https: false,
    platform: "darwin",
    installing: false,
    installPhase: "idle",
    canAutoInstall: true,
    installer: "direct",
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

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
  };
}

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  mockMausBotDue = false;
  Object.defineProperty(window, "localStorage", { value: createMemoryStorage(), configurable: true });
  Object.defineProperty(window, "sessionStorage", { value: createMemoryStorage(), configurable: true });
  mockState = {
    config: {
      profile: { email: "" },
      onboarding: { completedAt: "2026-12-01T00:00:00.000Z", version: WELCOME_VERSION, reelSeen: true, hintsSeen: [] },
    },
    welcomeOpen: false,
    tourOpen: false,
    appSettingsOpen: false,
    pluginsOpen: false,
    cloudAdd: null,
  };
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  document.body.innerHTML = "";
});

async function flush() {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
  }
}

describe("CrossDeviceSetupPopup", () => {
  it("opens after sign-in on a fresh computer, installs without Homebrew, and advances to peer discovery and sharing", async () => {
    vi.useFakeTimers();
    let onAccountState: ((next: CloudAccountState) => void) | null = null;
    let currentTailscale = makeStatus({ state: "not-installed", installer: "direct" });
    const status = vi.fn(async () => currentTailscale);
    const install = vi.fn(async () => {
      currentTailscale = makeStatus({ state: "not-running", canOpenApp: true });
      return { outcome: "installed" as const, status: currentTailscale };
    });
    const open = vi.fn(async () => {
      currentTailscale = makeStatus({ state: "ready", name: "macbook.tail1234.ts.net", https: true });
      return { outcome: "opened-app" as const, status: currentTailscale };
    });
    const tailnetPeers = vi.fn(async () => ({
      tailnetReady: true,
      scannedAt: Date.now(),
      peers: [
        {
          dnsName: "studio.tail1234.ts.net",
          hostName: "studio",
          os: "macOS",
          label: "Mac Studio",
          origin: "https://studio.tail1234.ts.net",
          https: true,
          status: "ready" as const,
          environmentId: "env-studio",
          version: "0.1.170",
        },
      ],
    }));
    const add = vi.fn(async () => ({ outcome: "connected" as const }));
    const setTailscaleComputers = vi.fn(async (enabled: boolean) => ({
      routes: { tailscale: { on: true, computers: enabled } },
    }));

    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "signed-out" } as CloudAccountState)),
          onState: vi.fn((cb: (next: CloudAccountState) => void) => {
            onAccountState = cb;
            return () => { onAccountState = null; };
          }),
        },
        tailscaleSetup: { status, install, open, signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
        workspaces: { tailnetPeers, add },
        companion: {
          state: vi.fn(async () => ({ routes: { tailscale: { on: true, computers: false } } })),
          setTailscaleComputers,
        },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });

    // Signed out: no popup yet.
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    // User signs in -> popup opens automatically on Step 1.
    await act(async () => {
      onAccountState?.({ status: "connected" } as CloudAccountState);
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="1"]')).not.toBeNull();
    const installBtn = document.body.querySelector<HTMLButtonElement>("[data-tailscale-setup-install]")!;
    expect(installBtn.textContent).toContain("Install Tailscale");

    // 1-click direct install advances to Step 2 (Open Tailscale).
    await act(async () => {
      installBtn.click();
      await flush();
    });
    expect(install).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-cross-device-popup="2"]')).not.toBeNull();

    // Opening & connecting Tailscale advances to Step 3 with live peer discovery + share toggle.
    const openBtn = document.body.querySelector<HTMLButtonElement>("[data-tailscale-setup-open]")!;
    await act(async () => {
      openBtn.click();
      await flush();
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-cross-device-popup="3"]')).not.toBeNull();
    expect(tailnetPeers).toHaveBeenCalledWith(true);
    expect(document.body.querySelector('[data-cross-device-peer="studio.tail1234.ts.net"]')).not.toBeNull();

    // Toggle share this computer.
    const shareSwitch = document.body.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => {
      shareSwitch.click();
      await flush();
    });
    expect(setTailscaleComputers).toHaveBeenCalledWith(true);

    // Pair with discovered Mac Studio.
    const peerBtn = document.body.querySelector<HTMLButtonElement>('[data-cross-device-peer="studio.tail1234.ts.net"]')!;
    await act(async () => {
      peerBtn.click();
      await flush();
    });
    const codeInput = document.body.querySelector<HTMLInputElement>("[data-cross-device-pair-code]")!;
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(codeInput, "7KQ2-M9XD-H4TP");
      codeInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flush();
    });
    const connectBtn = document.body.querySelector<HTMLButtonElement>("[data-cross-device-connect]")!;
    await act(async () => {
      connectBtn.click();
      await flush();
    });
    expect(add).toHaveBeenCalledWith("link", "https://studio.tail1234.ts.net", "7KQ2-M9XD-H4TP");
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();
  });

  it("opens on reload when already signed in and respects permanent dismissal", async () => {
    const status = vi.fn(async () => makeStatus({ state: "not-installed" }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="1"]')).not.toBeNull();

    const dismissBtn = document.body.querySelector<HTMLButtonElement>("[data-cross-device-dismiss]")!;
    await act(async () => {
      dismissBtn.click();
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();
    expect(apiMock).toHaveBeenCalledWith(
      "/api/config",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ onboarding: { hintsSeen: [CROSS_DEVICE_SETUP_DISMISSED] } }),
      }),
    );
  });

  it("does not open when Tailscale is already ready", async () => {
    const status = vi.fn(async () => makeStatus({ state: "ready", name: "mac.tail1234.ts.net" }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(status).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();
  });

  it("stays quiet while first-run WelcomeFlow is still due", async () => {
    mockState.config.onboarding = { completedAt: "", version: 0, reelSeen: false, hintsSeen: [] };
    const status = vi.fn(async () => makeStatus({ state: "not-installed" }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(status).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();
  });

  it("defers when tourOpen is active or another launch dialog owns this launch, and retries after transient suppression", async () => {
    mockState.tourOpen = true;
    const status = vi.fn(async () => makeStatus({ state: "not-installed" }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(status).not.toHaveBeenCalled();
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    // Closing the tour allows the popup to check status, appear, and claim the launch-dialog slot.
    mockState.tourOpen = false;
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(status).toHaveBeenCalled();
    expect(document.body.querySelector('[data-cross-device-popup="1"]')).not.toBeNull();
    expect(launchDialogShown()).toBe("notices");
  });

  it("yields to MausBotWelcome while due, and still opens on explicit sign-in even after welcomeFinishedThisLaunch", async () => {
    let onAccountState: ((next: CloudAccountState) => void) | null = null;
    const status = vi.fn(async () => makeStatus({ state: "not-installed" }));
    mockMausBotDue = true;
    markWelcomeFinished();
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "signed-out" } as CloudAccountState)),
          onState: vi.fn((cb: (next: CloudAccountState) => void) => {
            onAccountState = cb;
            return () => { onAccountState = null; };
          }),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });

    // User signs in while MausBotWelcome is due -> waits for MausBotWelcome to finish.
    await act(async () => {
      onAccountState?.({ status: "connected" } as CloudAccountState);
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    // Once MausBotWelcome clears, explicit sign-in in this launch opens the setup popup despite welcomeFinishedThisLaunch().
    mockMausBotDue = false;
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="1"]')).not.toBeNull();
  });

  it("opens on demand via openCrossDeviceSetupPopup even when previously dismissed or inside Settings", async () => {
    mockState.appSettingsOpen = true;
    mockState.config.onboarding.hintsSeen = [CROSS_DEVICE_SETUP_DISMISSED];
    const status = vi.fn(async () => makeStatus({ state: "ready", name: "mac.tail1234.ts.net" }));
    const tailnetPeers = vi.fn(async () => ({ tailnetReady: true, scannedAt: Date.now(), peers: [] }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
        workspaces: { tailnetPeers },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    await act(async () => {
      openCrossDeviceSetupPopup();
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="3"]')).not.toBeNull();
    expect(tailnetPeers).toHaveBeenCalledWith(true);
  });

  it("stays open when opened manually while signed out", async () => {
    const status = vi.fn(async () => makeStatus({ state: "not-installed" }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "signed-out" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    await act(async () => {
      openCrossDeviceSetupPopup();
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="1"]')).not.toBeNull();
  });

  it("respects permanent dismissal and Tailscale readiness when triggered with onlyIfNeeded", async () => {
    let current = makeStatus({ state: "ready", name: "mac.tail1234.ts.net" });
    const status = vi.fn(async () => current);
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });

    // Tailscale already ready -> onlyIfNeeded stays closed.
    await act(async () => {
      openCrossDeviceSetupPopup({ onlyIfNeeded: true });
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();

    // Permanently dismissed -> onlyIfNeeded stays closed even when not installed.
    current = makeStatus({ state: "not-installed" });
    mockState.config.onboarding.hintsSeen = [CROSS_DEVICE_SETUP_DISMISSED];
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    await act(async () => {
      openCrossDeviceSetupPopup({ onlyIfNeeded: true });
      await flush();
    });
    expect(document.body.querySelector("[data-cross-device-popup]")).toBeNull();
  });

  it("does not silently re-enable Share this computer when the user previously opted out", async () => {
    const status = vi.fn(async () => makeStatus({ state: "ready", name: "mac.tail1234.ts.net", https: true }));
    const tailnetPeers = vi.fn(async () => ({ tailnetReady: true, scannedAt: Date.now(), peers: [] }));
    const setTailscaleComputers = vi.fn(async (enabled: boolean) => ({
      routes: { tailscale: { on: enabled, computers: enabled, computersOptOut: !enabled } },
    }));
    Object.assign(window, {
      ogb: {
        remoteClient: { active: false },
        cloudAccount: {
          state: vi.fn(async () => ({ status: "connected" } as CloudAccountState)),
          onState: vi.fn(() => () => {}),
        },
        tailscaleSetup: { status, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
        workspaces: { tailnetPeers },
        companion: {
          state: vi.fn(async () => ({ routes: { tailscale: { on: false, computers: false, computersOptOut: true } } })),
          setTailscaleComputers,
        },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(CrossDeviceSetupPopup, { viewer: LOCAL_VIEWER }));
      await flush();
    });
    await act(async () => {
      openCrossDeviceSetupPopup();
      await flush();
    });
    expect(document.body.querySelector('[data-cross-device-popup="3"]')).not.toBeNull();
    expect(setTailscaleComputers).not.toHaveBeenCalled();
    const shareSwitch = document.body.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(shareSwitch.getAttribute("aria-checked")).toBe("false");
  });
});
