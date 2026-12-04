// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { suggestedLocalName } from "@/lib/places";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./cloud-buy/CloudMascotScene", () => ({ CloudMascotScene: () => null }));
const { NewLocalFromMenu, OwnServerLink, RailSheet } = await import("./PlaceAddSheet");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null, ask: (() => void) | null = null;
const create = vi.fn(async (_name: string, _color: unknown) => ({ outcome: "made" as const, id: "work" }));
beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  Object.assign(window, { ogb: { workspaces: { places: vi.fn(async () => ({ places: [], add: { cloud: false, link: false, address: false } })), onChanged: () => () => {},
    local: { create, edit: vi.fn(), remove: vi.fn() }, onNewLocal: (callback: () => void) => { ask = callback; return () => { ask = null; }; } } } });
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); document.body.innerHTML = ""; });

it("a new workspace's first names: Work, Personal, then Workspace 2, 3 and on, whichever no place has", () => {
  expect(suggestedLocalName([])).toBe("Work");
  expect(suggestedLocalName(["work"])).toBe("Personal");
  expect(suggestedLocalName(["Work", "Personal", "Workspace 2"])).toBe("Workspace 3");
});

it("the Server menu's New workspace on this computer opens the same step on this computer's own page, where no rail stands yet", async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(NewLocalFromMenu)); });
  expect(document.querySelector("[data-place-add-sheet]")).toBeNull();
  await act(async () => { ask!(); });
  const form = document.querySelector('[data-place-add="local"]')!;
  expect(form.querySelector<HTMLInputElement>("[data-local-name]")!.value).toBe("Work");
  await act(async () => { (form as HTMLFormElement).requestSubmit(); for (let i = 0; i < 4; i++) await Promise.resolve(); });
  expect(create.mock.calls).toEqual([["Work", "blue"]]);
  expect(document.querySelector("[data-place-add-sheet]"), "made: main opens it, and the rail appears with two places").toBeNull();
  await act(async () => { ask!(); });
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector("[data-place-add-sheet]"), "Escape: no dead end").toBeNull();
});

it("a parent re-render with a new onClose keeps focus inside the sheet instead of handing it back to the opener", async () => {
  const opener = document.createElement("button"); document.body.append(opener); opener.focus();
  const sheet = (onClose: () => void) => createElement(RailSheet, { focusKey: "server", onClose, children: [createElement("button", { key: "a" }, "A"), createElement("button", { key: "b", "data-second": "" }, "B")] });
  root = createRoot(host);
  await act(async () => { root!.render(sheet(() => {})); });
  const second = document.querySelector<HTMLButtonElement>("[data-second]")!;
  second.focus();
  await act(async () => { root!.render(sheet(() => {})); });
  expect(document.activeElement).toBe(second);
  await act(async () => { root!.render(createElement("div")); });
  expect(document.activeElement, "closing still returns focus to the opener").toBe(opener);
});

it("lists discovered Tailscale peers, prefills and probes on click, focuses the pairing code input, and supports refresh", async () => {
  vi.useFakeTimers();
  try {
    const probe = vi.fn(async (address: string) => ({
      outcome: "found" as const,
      origin: address,
      label: "Mac Studio",
      version: "0.1.169",
      transport: "tailscale" as const,
      code: null,
      credential: null,
    }));
    const tailnetPeers = vi.fn(async () => ({
      scannedAt: 1_000,
      tailnetReady: true,
      peers: [
        {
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
        },
        {
          status: "unshared" as const,
          environmentId: null,
          label: "Work Laptop",
          version: null,
          origin: "http://work-laptop.tail1234.ts.net:8799",
          https: false,
          dnsName: "work-laptop.tail1234.ts.net",
          hostName: "work-laptop",
          os: "macos",
          online: true,
        },
      ],
    }));
    Object.assign(window, { ogb: { workspaces: { probe, tailnetPeers, add: vi.fn() } } });
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(OwnServerLink, { onBack: null, onConnected: vi.fn() }));
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledWith(false);
    const list = document.querySelector("[data-tailnet-peers]");
    expect(list).not.toBeNull();
    const readyRow = document.querySelector<HTMLButtonElement>('[data-tailnet-peer="mac-studio.tail1234.ts.net"]')!;
    expect(readyRow.dataset.tailnetPeerStatus).toBe("ready");
    expect(readyRow.textContent).toContain("Mac Studio");
    const unsharedRow = document.querySelector<HTMLElement>('[data-tailnet-peer="work-laptop.tail1234.ts.net"]')!;
    expect(unsharedRow.dataset.tailnetPeerStatus).toBe("unshared");
    expect(unsharedRow.textContent).toContain("Turn on Your other computers");

    await act(async () => {
      readyRow.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(0);
    });
    const addressInput = document.querySelector<HTMLInputElement>("[data-own-server-link]")!;
    const codeInput = document.querySelector<HTMLInputElement>("[data-own-server-code]")!;
    expect(addressInput.value).toBe("https://mac-studio.tail1234.ts.net");
    expect(document.activeElement).toBe(codeInput);

    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(probe).toHaveBeenCalledWith("https://mac-studio.tail1234.ts.net", "");
    expect(document.querySelector("[data-connect-found]")?.textContent).toContain("Mac Studio");

    const refresh = document.querySelector<HTMLButtonElement>("[data-tailnet-peers-refresh]")!;
    await act(async () => {
      refresh.click();
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenLastCalledWith(true);
  } finally {
    vi.useRealTimers();
  }
});

it("shows TailscaleSetupCard when Tailscale is not ready and rescans peers automatically once ready", async () => {
  vi.useFakeTimers();
  try {
    let tailscaleReady = false;
    const tailnetPeers = vi.fn(async () => ({
      scannedAt: 2_000,
      tailnetReady: tailscaleReady,
      peers: tailscaleReady
        ? [{
            status: "ready" as const,
            environmentId: "env-mini",
            label: "Mac mini",
            version: "0.1.169",
            origin: "https://mac-mini.tail1234.ts.net",
            https: true,
            dnsName: "mac-mini.tail1234.ts.net",
            hostName: "mac-mini",
            os: "macos",
            online: true,
          }]
        : [],
    }));
    const setupStatus = vi.fn(async () => ({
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
    }));
    Object.assign(window, {
      ogb: {
        workspaces: { probe: vi.fn(), tailnetPeers, add: vi.fn() },
        tailscaleSetup: { status: setupStatus, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(OwnServerLink, { onBack: null, onConnected: vi.fn() }));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-tailscale-setup="not-installed"]')).not.toBeNull();
    expect(document.querySelector("[data-tailnet-peers]")).toBeNull();

    tailscaleReady = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('[data-tailnet-peer="mac-mini.tail1234.ts.net"]')).not.toBeNull();
    expect(document.querySelector("[data-tailscale-setup]")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("queues the onReady force rescan instead of dropping it when an earlier tailnet scan is still in flight, and guards unmount", async () => {
  vi.useFakeTimers();
  try {
    let tailscaleReady = false;
    let resolveInflightScan: ((value: { scannedAt: number; tailnetReady: boolean; peers: unknown[] }) => void) | null = null;
    let callCount = 0;
    const tailnetPeers = vi.fn((force?: boolean) => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          scannedAt: 1_000,
          tailnetReady: false,
          peers: [{
            status: "ready" as const,
            environmentId: "env-stale",
            label: "Stale Peer",
            version: "0.1.169",
            origin: "https://stale.tail1234.ts.net",
            https: true,
            dnsName: "stale.tail1234.ts.net",
            hostName: "stale",
            os: "macos",
            online: true,
          }],
        });
      }
      if (callCount === 2) {
        return new Promise((resolve) => { resolveInflightScan = resolve; });
      }
      return Promise.resolve({
        scannedAt: 5_000,
        tailnetReady: Boolean(force),
        peers: [{
          status: "ready" as const,
          environmentId: "env-fresh",
          label: "Fresh Mac",
          version: "0.1.169",
          origin: "https://fresh.tail1234.ts.net",
          https: true,
          dnsName: "fresh.tail1234.ts.net",
          hostName: "fresh",
          os: "macos",
          online: true,
        }],
      });
    });
    const setupStatus = vi.fn(async () => ({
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
      installCommand: null,
      permissionCommand: null,
      error: null,
    }));
    Object.assign(window, {
      ogb: {
        workspaces: { probe: vi.fn(), tailnetPeers, add: vi.fn() },
        tailscaleSetup: { status: setupStatus, install: vi.fn(), open: vi.fn(), signIn: vi.fn(), openDownload: vi.fn(), openAdmin: vi.fn() },
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(OwnServerLink, { onBack: null, onConnected: vi.fn() }));
      await Promise.resolve();
    });
    expect(document.querySelector('[data-tailscale-setup="not-installed"]')).not.toBeNull();

    // Start manual refresh (#2) so tailnetScanning is true.
    const refreshBtn = document.querySelector<HTMLButtonElement>("[data-tailnet-peers-refresh]")!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledTimes(2);
    expect(resolveInflightScan).not.toBeNull();

    // While scan #2 is still in flight, Tailscale transitions to ready and fires onReady -> queues scan #3.
    tailscaleReady = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledTimes(2);

    // Scan #2 finishes with stale tailnetReady: false -> queued force scan #3 runs immediately and discovers Fresh Mac.
    await act(async () => {
      resolveInflightScan!({ scannedAt: 2_000, tailnetReady: false, peers: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledTimes(3);
    expect(tailnetPeers).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('[data-tailnet-peer="fresh.tail1234.ts.net"]')).not.toBeNull();
    expect(document.querySelector("[data-tailscale-setup]")).toBeNull();

    // Unmount while a manual refresh is in flight -> resolving late does not throw or trigger another scan.
    let resolveAfterUnmount: ((value: { scannedAt: number; tailnetReady: boolean; peers: unknown[] }) => void) | null = null;
    tailnetPeers.mockImplementationOnce(() => new Promise((resolve) => { resolveAfterUnmount = resolve; }));
    const refreshAfter = document.querySelector<HTMLButtonElement>("[data-tailnet-peers-refresh]")!;
    await act(async () => {
      refreshAfter.click();
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledTimes(4);
    await act(async () => { root!.unmount(); });
    root = null;
    await act(async () => {
      resolveAfterUnmount!({ scannedAt: 6_000, tailnetReady: true, peers: [] });
      await Promise.resolve();
    });
    expect(tailnetPeers).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});
