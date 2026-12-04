// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { CompanionBridge, CompanionState } from "@/lib/companion-types";
import type { PhoneSetupController } from "../PhoneSetupFlow";
import type { CompanionAccountState } from "@/types/ogb";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ManagedPolicy = { remoteAccess?: boolean; organizationName?: string };

const mocks = vi.hoisted(() => ({
  bridge: null as CompanionBridge | null,
  controller: null as Partial<PhoneSetupController> | null,
  managedPolicy: undefined as ManagedPolicy | undefined,
  tailnetCalls: [] as Array<{ mode: string; blocked: string | null; simple?: boolean }>,
  remoteCheckCalls: [] as Array<{ state: CompanionState; account: CompanionAccountState | null }>,
  phonesListCount: 0,
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({
    state: {
      config: mocks.managedPolicy ? { managedPolicy: mocks.managedPolicy } : {},
    },
  }),
}));

vi.mock("../PhoneSetupFlow", () => ({
  companionBridge: () => mocks.bridge,
  usePhoneSetupController: () => mocks.controller,
  companionAccountActionError: (account: CompanionAccountState | null, actionError: string | null) => {
    if (actionError) return actionError;
    return account?.status === "signed-out" ? account.message ?? null : null;
  },
}));

vi.mock("../TailnetComputers", () => ({
  TailnetComputers: (props: { mode: string; blocked: string | null; simple?: boolean }) => {
    mocks.tailnetCalls.push({ mode: props.mode, blocked: props.blocked, simple: props.simple });
    return createElement("div", { "data-testid": `tailnet-${props.mode}` }, `tailnet:${props.mode}`);
  },
}));

vi.mock("../RemoteAccessCheck", () => ({
  RemoteAccessCheckRow: (props: { state: CompanionState; account: CompanionAccountState | null }) => {
    mocks.remoteCheckCalls.push({ state: props.state, account: props.account });
    return createElement("div", { "data-testid": "remote-access-check" });
  },
}));

vi.mock("../PhonesList", () => ({
  PhonesList: () => {
    mocks.phonesListCount += 1;
    return createElement("div", { "data-testid": "phones-list" });
  },
}));

const { PhoneComputerAndAdvanced } = await import("./PhoneComputerAndAdvanced");

function makeState(overrides: Partial<CompanionState> = {}): CompanionState {
  return {
    enabled: true,
    keepAwake: false,
    port: 8810,
    devices: [
      {
        id: "dev-1",
        name: "Phone 1",
        createdAt: 1,
        lastSeenAt: 2,
        cloudDesktopAccess: false,
      },
    ],
    pairing: null,
    routes: {
      wifi: { on: true, since: Date.UTC(2026, 10, 5) },
      relay: { on: false, since: null },
      tailscale: { on: false, since: null, name: null, computers: false },
      https: { on: false, since: null },
    },
    ...overrides,
  };
}

function makeBridge(overrides: Partial<CompanionBridge> = {}): CompanionBridge {
  const baseState = makeState();
  return {
    state: vi.fn(async () => baseState),
    start: vi.fn(async () => baseState),
    stop: vi.fn(async () => baseState),
    keepAwake: vi.fn(async () => baseState),
    refreshTailscale: vi.fn(async () => baseState),
    setTailscale: vi.fn(async () => baseState),
    setRoute: vi.fn(async () => baseState),
    pairing: vi.fn(async () => baseState),
    cloudDesktop: vi.fn(async () => baseState),
    browserControl: vi.fn(async () => baseState),
    revoke: vi.fn(async () => baseState),
    renewPairing: vi.fn(async () => baseState),
    ...overrides,
  };
}

function makeController(
  state: CompanionState | null,
  overrides: Partial<PhoneSetupController> = {},
): Partial<PhoneSetupController> {
  return {
    state,
    account: { available: true, status: "ready", email: "user@example.test" },
    busy: false,
    accountBusy: false,
    error: null,
    accountError: null,
    start: vi.fn(),
    refreshTailscale: vi.fn(),
    act: vi.fn(async (call) => (mocks.bridge ? call(mocks.bridge) : null)),
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

async function renderComponent(props: {
  profileEmail?: string;
  simple?: boolean;
  openReach?: boolean;
  onSessionsChange?: () => void;
} = {}) {
  await act(async () => {
    root.render(createElement(PhoneComputerAndAdvanced, props));
  });
}

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mocks.bridge = makeBridge();
  mocks.controller = makeController(makeState());
  mocks.managedPolicy = undefined;
  mocks.tailnetCalls = [];
  mocks.remoteCheckCalls = [];
  mocks.phonesListCount = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("PhoneComputerAndAdvanced", () => {
  it("returns null when companion bridge or companion state is unavailable", async () => {
    mocks.bridge = null;
    await renderComponent();
    expect(host.innerHTML).toBe("");

    mocks.bridge = makeBridge();
    mocks.controller = makeController(null);
    await renderComponent();
    expect(host.innerHTML).toBe("");
  });

  it("toggles Wi-Fi, Relay, and Keep Awake routes via controller.act and disables Keep Awake when no route is on", async () => {
    const bridge = makeBridge();
    mocks.bridge = bridge;
    const state = makeState({
      keepAwake: false,
      devices: [],
      routes: {
        wifi: { on: true, since: null },
        relay: { on: false, since: null },
        tailscale: { on: false, since: null },
        https: { on: false, since: null },
      },
    });
    const controller = makeController(state);
    mocks.controller = controller;

    await renderComponent({ openReach: true });

    const wifiSwitch = host.querySelector<HTMLButtonElement>('[data-route-row="wifi"] button[role="switch"]')!;
    const relaySwitch = host.querySelector<HTMLButtonElement>('[data-route-row="relay"] button[role="switch"]')!;
    const keepAwakeSwitch = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label*="awake" i]')!;

    expect(wifiSwitch.getAttribute("aria-checked")).toBe("true");
    expect(relaySwitch.getAttribute("aria-checked")).toBe("false");
    expect(keepAwakeSwitch.disabled).toBe(false);

    await act(async () => wifiSwitch.click());
    expect(bridge.setRoute).toHaveBeenCalledWith("wifi", false);

    await act(async () => relaySwitch.click());
    expect(bridge.setRoute).toHaveBeenCalledWith("relay", true);

    await act(async () => keepAwakeSwitch.click());
    expect(bridge.keepAwake).toHaveBeenCalledWith(true);

    // When all routes are off, Keep Awake becomes disabled.
    mocks.controller = makeController(
      makeState({
        enabled: false,
        routes: {
          wifi: { on: false, since: null },
          relay: { on: false, since: null },
          tailscale: { on: false, since: null },
          https: { on: false, since: null },
        },
      }),
    );
    await renderComponent({ openReach: true });
    const disabledKeepAwake = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label*="awake" i]')!;
    expect(disabledKeepAwake.disabled).toBe(true);
  });

  it("falls back to bridge.start/state when setRoute is absent and renders inert relay row when sign-in is required", async () => {
    const bridge = makeBridge({ setRoute: undefined, setTailscale: undefined });
    mocks.bridge = bridge;
    mocks.controller = makeController(
      makeState({
        routes: {
          wifi: { on: false, since: null },
          relay: { on: false, since: null },
          tailscale: { on: false, since: null },
          https: { on: false, since: null },
        },
      }),
      { account: { available: true, status: "signed-out", message: "Sign in expired" } },
    );

    await renderComponent({ openReach: true });

    const wifiSwitch = host.querySelector<HTMLButtonElement>('[data-route-row="wifi"] button[role="switch"]')!;
    await act(async () => wifiSwitch.click());
    expect(bridge.start).toHaveBeenCalledWith(["wifi"]);

    const relaySwitch = host.querySelector<HTMLButtonElement>('[data-route-row="relay"] button[role="switch"]')!;
    expect(relaySwitch.tabIndex).toBe(-1);

    const tailscaleSwitch = host.querySelector<HTMLButtonElement>('[data-route-row="tailscale"] button[role="switch"]')!;
    await act(async () => tailscaleSwitch.click());
    expect(bridge.refreshTailscale).toHaveBeenCalledTimes(1);
  });

  it("hides More Ways in simple mode unless Tailscale or HTTPS is active, and handles Tailscale and HTTPS controls", async () => {
    const bridge = makeBridge();
    mocks.bridge = bridge;
    mocks.controller = makeController(makeState());

    await renderComponent({ simple: true, openReach: true });
    expect(host.querySelector('[data-route-row="tailscale"]')).toBeNull();

    const startSpy = vi.fn();
    const refreshTailscaleSpy = vi.fn();
    mocks.controller = makeController(
      makeState({
        tailscale: "mac.tail123.ts.net",
        endpoints: [{ kind: "hosted", url: "https://remote.example.test:8443/app", priority: 1 }],
        routes: {
          wifi: { on: true, since: null },
          relay: { on: false, since: null },
          tailscale: { on: true, since: null, name: "mac.tail123.ts.net", computers: true },
          https: { on: true, since: null },
        },
      }),
      {
        start: startSpy,
        refreshTailscale: refreshTailscaleSpy,
        account: { available: true, status: "ready", endpoint: "https://remote.example.test:8443" },
        accountError: "Certificate renewal pending",
      },
    );

    await renderComponent({ simple: true, openReach: true });

    const tailscaleRow = host.querySelector<HTMLElement>('[data-route-row="tailscale"]')!;
    expect(tailscaleRow).not.toBeNull();
    const checkAgainBtn = [...tailscaleRow.querySelectorAll("button")].find((b) => b.getAttribute("role") !== "switch")!;
    await act(async () => checkAgainBtn.click());
    expect(refreshTailscaleSpy).toHaveBeenCalledTimes(1);

    const tailscaleSwitch = tailscaleRow.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    await act(async () => tailscaleSwitch.click());
    expect(bridge.setTailscale).toHaveBeenCalledWith(false);

    const httpsRow = host.querySelector<HTMLElement>('[data-route-row="https"]')!;
    expect(host.textContent).toContain("remote.example.test:8443");
    expect(host.textContent).toContain("Certificate renewal pending");
    const turnOffBtn = httpsRow.querySelector<HTMLButtonElement>("button")!;
    await act(async () => turnOffBtn.click());
    expect(bridge.setRoute).toHaveBeenCalledWith("https", false);

    // When HTTPS is off on a legacy bridge without renewPairing, show Set up button and call c.start().
    mocks.bridge = makeBridge({ renewPairing: undefined });
    mocks.controller = makeController(
      makeState({
        tailscaleProblem: "not-installed",
        routes: {
          wifi: { on: true, since: null },
          relay: { on: false, since: null },
          tailscale: { on: true, since: null },
          https: { on: false, since: null },
        },
      }),
      { start: startSpy },
    );

    await renderComponent({ simple: false, openReach: true });
    expect(host.querySelector('a[href="https://tailscale.com/download"]')).not.toBeNull();
    const setUpBtn = host.querySelector<HTMLButtonElement>('[data-route-row="https"] button')!;
    await act(async () => setUpBtn.click());
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it("enforces managed remoteAccess policy, toggles disclosure state, and renders controller/state errors", async () => {
    mocks.managedPolicy = { remoteAccess: false, organizationName: "Acme Corp" };
    mocks.controller = makeController(
      makeState({
        error: "Sidecar offline",
        routes: {
          wifi: { on: false, since: null },
          relay: { on: true, since: null },
          tailscale: { on: false, since: null },
          https: { on: false, since: null },
        },
      }),
      {
        error: "Action failed",
        account: { available: true, status: "ready", endpoint: "https://hosted.example.test" },
      },
    );

    await renderComponent({ openReach: true });

    expect(mocks.tailnetCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: "panel", blocked: expect.stringContaining("Acme Corp") }),
        expect.objectContaining({ mode: "advanced-row", blocked: expect.stringContaining("Acme Corp") }),
      ]),
    );

    // Off routes are disabled under managed policy, while already-on routes remain clickable so users can turn them off.
    const wifiSwitch = host.querySelector<HTMLButtonElement>('[data-route-row="wifi"] button[role="switch"]')!;
    const relaySwitch = host.querySelector<HTMLButtonElement>('[data-route-row="relay"] button[role="switch"]')!;
    const tailscaleSwitch = host.querySelector<HTMLButtonElement>('[data-route-row="tailscale"] button[role="switch"]')!;
    const httpsSetUpBtn = host.querySelector<HTMLButtonElement>('[data-route-row="https"] button')!;

    expect(wifiSwitch.disabled).toBe(true);
    expect(relaySwitch.disabled).toBe(false);
    expect(tailscaleSwitch.disabled).toBe(true);
    expect(httpsSetUpBtn.disabled).toBe(true);

    expect(host.textContent).toContain("Action failed");
    expect(host.querySelector('[data-testid="phones-list"]')).not.toBeNull();

    // Controller error falls back to state.error when controller.error is null.
    mocks.controller = makeController(makeState({ error: "Sidecar offline" }), { error: null });
    await renderComponent({ openReach: false });
    expect(host.textContent).toContain("Sidecar offline");

    // Disclosure starts closed when openReach=false and opens on toggle click.
    const advancedBtn = host.querySelector<HTMLButtonElement>("#phone-advanced button[aria-expanded]")
      ?? host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!;
    expect(advancedBtn.getAttribute("aria-expanded")).toBe("false");
    await act(async () => advancedBtn.click());
    expect(advancedBtn.getAttribute("aria-expanded")).toBe("true");
  });
});
