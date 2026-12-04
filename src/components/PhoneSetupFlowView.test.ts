// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { CompanionState, PhoneSetupController } from "./PhoneSetupFlow";
import { PhoneSetupFlowView } from "./PhoneSetupFlowView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseState: CompanionState = {
  enabled: true,
  keepAwake: false,
  port: 8810,
  devices: [],
  pairing: { code: "654321", token: `omb_pair_${"a".repeat(43)}`, expiresAt: Date.now() + 120_000 },
  lan: "192.168.1.40",
};

function makeController(overrides: Partial<PhoneSetupController> = {}): PhoneSetupController {
  return {
    state: baseState,
    account: { available: true, status: "signed-out", email: null, message: null },
    phase: "intro",
    email: "",
    code: "",
    codeSent: false,
    busy: false,
    accountBusy: false,
    error: null,
    accountError: null,
    pairingLink: "openmausbot://pair?address=192.168.1.40%3A8810",
    address: "192.168.1.40",
    pairingPort: 8810,
    addressText: "192.168.1.40:8810",
    hostedReady: false,
    localFallback: false,
    tailscaleFallback: false,
    tailscaleAvailable: false,
    pairingExpired: false,
    setupTimedOut: false,
    setEmail: vi.fn(),
    setCode: vi.fn(),
    changeEmail: vi.fn(),
    start: vi.fn(),
    useLocal: vi.fn(),
    useTailscale: vi.fn(),
    refreshTailscale: vi.fn(),
    requestCode: vi.fn(),
    verifyCode: vi.fn(),
    retryAccount: vi.fn(),
    cancel: vi.fn(),
    refreshCode: vi.fn(),
    renewPairing: vi.fn(async () => {}),
    finish: vi.fn(),
    act: vi.fn(async () => null),
    accountAct: vi.fn(async () => {}),
    ...overrides,
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(controller: PhoneSetupController) {
  act(() => root.render(createElement(PhoneSetupFlowView, { controller })));
}

describe("PhoneSetupFlowView", () => {
  it("renders intro value points, triggers start, and shows error alerts", () => {
    const controller = makeController({ error: "Could not start pairing." });
    render(controller);
    expect(host.textContent).toContain(t("phone.value.chats"));
    expect(host.textContent).toContain(t("phone.value.approvals"));
    expect(host.textContent).toContain(t("phone.value.private"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Could not start pairing.");
    const action = host.querySelector<HTMLButtonElement>("[data-phone-pairing-action]")!;
    expect(action.textContent).toBe(t("phone.intro.pair"));
    act(() => action.click());
    expect(controller.start).toHaveBeenCalledOnce();
  });

  it("renders verifying phase variants and invokes cancel", () => {
    const controller = makeController({
      phase: "verifying",
      tailscaleFallback: true,
      accountError: "Checking Tailscale route...",
    });
    render(controller);
    expect(host.textContent).toContain(t("phone.verifying.tailscale"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Checking Tailscale route...");
    const cancel = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === t("common.cancel"))!;
    act(() => cancel.click());
    expect(controller.cancel).toHaveBeenCalledOnce();
  });

  it("renders sign-in phase and surfaces failure checks when timed out", () => {
    const controller = makeController({
      phase: "sign-in",
      setupTimedOut: true,
      account: { available: false, status: "error", email: null, message: "Offline" },
    });
    render(controller);
    expect(host.textContent).toContain(t("phone.signIn.attention"));
    expect(host.textContent).toContain(t("phone.signIn.retry"));
  });

  it("renders success phase and invokes finish", () => {
    const controller = makeController({ phase: "success" });
    render(controller);
    expect(host.textContent).toContain(t("phone.success.title"));
    const done = host.querySelector<HTMLButtonElement>("button")!;
    act(() => done.click());
    expect(controller.finish).toHaveBeenCalledOnce();
  });

  it("renders QR phase with manual code fallback and expired-code refresh action", () => {
    const expired = makeController({ phase: "qr", pairingExpired: true });
    render(expired);
    expect(host.textContent).toContain(t("phone.code.expired"));
    const refresh = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent === t("phone.code.createNew"))!;
    act(() => refresh.click());
    expect(expired.refreshCode).toHaveBeenCalledOnce();

    const direct = makeController({ phase: "qr", pairingLink: null });
    render(direct);
    expect(host.textContent).toContain("654321");
  });
});
