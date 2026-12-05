// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { PwaBridgeInviteResponse, PwaBridgeSettingsResponse } from "../../../shared/pwa-bridge";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  copyText: vi.fn<(text: string) => Promise<"copied" | "failed" | "empty">>(async () => "copied"),
}));

vi.mock("@/lib/copy-text", () => ({
  copyText: (text: string) => mocks.copyText(text),
}));

const {
  PwaBridgeInviteDialog,
  SecretCopyRow,
  bridgeStatusText,
  errorMeta,
  localizedActionError,
  localizedRelayStatusError,
  relayHostLabel,
} = await import("./PwaBridgeViews");

function makeBridgeData(overrides: {
  config?: Partial<PwaBridgeSettingsResponse["config"]>;
  status?: Partial<PwaBridgeSettingsResponse["status"]>;
} = {}): PwaBridgeSettingsResponse {
  return {
    config: {
      enabled: true,
      relayUrl: "https://relay.mxhan.com/ws",
      hostId: "mac-mini",
      hasBridgeSecret: true,
      pwaOrigin: "https://mausbot.mxhan.com",
      defaultBotId: null,
      ...overrides.config,
    },
    status: {
      state: "connected",
      lastConnectedAt: 1_700_000_000_000,
      lastError: null,
      activeStreams: 0,
      ...overrides.status,
    },
  };
}

const sampleInvite: PwaBridgeInviteResponse = {
  id: "invite-1",
  inviteUrl: "https://mausbot.mxhan.com/#pair=token123",
  expiresAt: 1_900_000_000_000,
  relayUrl: "https://relay.mxhan.com",
  defaultBotId: null,
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  mocks.copyText.mockReset();
  mocks.copyText.mockResolvedValue("copied");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
});

describe("PwaBridgeViews helpers", () => {
  it("formats relay host labels from valid, blank, and malformed URLs", () => {
    expect(relayHostLabel("  ")).toBe("Not set");
    expect(relayHostLabel("https://relay.mxhan.com:8443/ws")).toBe("relay.mxhan.com:8443");
    expect(relayHostLabel("not a url")).toBe("not a url");
  });

  it("maps relay status errors and overall bridge status text", () => {
    expect(localizedRelayStatusError("auth failed (4401)")).toBe(
      "Relay rejected the relay secret. Rotate the secret and update HOST_TOKEN_HASHES on your relay.",
    );
    expect(localizedRelayStatusError("host forbidden (4403)")).toBe(
      "Relay rejected this host ID. Check Host ID and PINNED_HOST_ID on your relay.",
    );
    expect(localizedRelayStatusError("session replaced (4409)")).toBe(
      "Another computer took over this host ID. Check that only one computer uses it.",
    );
    expect(localizedRelayStatusError("missing relay url")).toBe(
      "Enter a relay URL, host ID, and relay secret in Relay settings.",
    );
    expect(localizedRelayStatusError("invalid relay url")).toBe("Check the relay URL in Relay settings.");
    expect(localizedRelayStatusError("heartbeat timeout")).toBe("Relay timed out. Check your internet connection and relay.");
    expect(localizedRelayStatusError("unexpected")).toBe("Could not reach the relay. Check the relay URL and try again.");

    expect(bridgeStatusText(makeBridgeData(), "Blocked by org")).toBe("Blocked by org");
    expect(bridgeStatusText(makeBridgeData({ config: { enabled: false } }), null)).toBe("Off");
    expect(bridgeStatusText(makeBridgeData({ status: { state: "connected" } }), null)).toBe("Connected to relay");
    expect(bridgeStatusText(makeBridgeData({ status: { state: "connecting" } }), null)).toBe("Connecting to relay…");
    expect(bridgeStatusText(makeBridgeData({ status: { state: "error", lastError: "bridge authentication rejected (4401)" } }), null))
      .toBe("Relay rejected the relay secret. Rotate the secret and update HOST_TOKEN_HASHES on your relay.");
  });

  it("extracts error metadata and localizes action errors", () => {
    expect(errorMeta("boom")).toEqual({ status: null, code: null, hasErrorKey: false, message: "boom" });
    expect(errorMeta({ status: 403, message: "Forbidden", body: { code: "managed_policy", errorKey: "custom.key" } })).toEqual({
      status: 403,
      code: "managed_policy",
      hasErrorKey: true,
      message: "Forbidden",
    });

    expect(localizedActionError({ message: "Server text", body: { errorKey: "k" } }, "save", null)).toBe("Server text");
    expect(localizedActionError({ body: { code: "managed_policy" } }, "save", "Disabled by policy")).toBe("Disabled by policy");
    expect(localizedActionError({ status: 401, message: "Unauthorized" }, "save", null)).toBe(
      "Your session ended. Sign in again and try again.",
    );
    expect(localizedActionError({ message: "relayUrl and hostId are required" }, "save", null)).toBe(
      "Enter a relay URL and host ID in Relay settings before turning this on.",
    );
    expect(localizedActionError({ message: "invalid relayUrl" }, "save", null)).toBe(
      "Relay URL must be a valid https:// origin without a path or query.",
    );
    expect(localizedActionError({ message: "invalid pwaOrigin" }, "save", null)).toBe(
      "Web app origin must be a valid https:// origin without a path or query.",
    );
    expect(localizedActionError({ message: "bad hostId" }, "save", null)).toBe(
      "Host ID must use 1 to 64 letters, numbers, dots, underscores, or hyphens.",
    );
    expect(localizedActionError({ message: "unknown defaultBotId" }, "save", null)).toBe("Choose a valid default bot.");
    expect(localizedActionError({ message: "configure before creating a pairing link" }, "invite", null)).toBe(
      "Turn on the relay and create a relay secret before pairing.",
    );
    expect(localizedActionError(new Error("unknown"), "rotate", null)).toBe("Could not rotate the relay secret. Try again.");
    expect(localizedActionError(new Error("unknown"), "invite", null)).toBe(
      "Could not create a pairing link. Check your relay settings and try again.",
    );
    expect(localizedActionError(new Error("unknown"), "save", null)).toBe(
      "Could not save relay settings. Check your values and try again.",
    );
  });
});

describe("PwaBridgeViews components", () => {
  it("copies secret values and resets copy feedback after the timeout", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(createElement(SecretCopyRow, {
        label: "Bridge secret",
        value: "secret-value-123",
        dataAttr: "data-pwa-secret-value",
      }));
    });

    expect(host.querySelector("[data-pwa-secret-value]")?.textContent).toBe("secret-value-123");
    const copyButton = host.querySelector<HTMLButtonElement>("button")!;
    expect(copyButton.textContent).toBe("Copy");

    await act(async () => {
      copyButton.click();
    });
    expect(mocks.copyText).toHaveBeenCalledWith("secret-value-123");
    expect(copyButton.textContent).toBe("Copied");

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(copyButton.textContent).toBe("Copy");
  });

  it("renders active and expired states in PwaBridgeInviteDialog and wires footer actions", async () => {
    const onCopyInviteLink = vi.fn();
    const onCreateInvite = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(createElement(PwaBridgeInviteDialog, {
        invite: sampleInvite,
        expired: false,
        busy: false,
        copied: "idle",
        onCopyInviteLink,
        onCreateInvite,
        onClose,
      }));
    });

    expect(document.querySelector("[data-pwa-pair-qr] svg")).not.toBeNull();
    expect(document.querySelector("[data-pwa-pair-url]")?.textContent).toBe(sampleInvite.inviteUrl);
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-pwa-pair-copy]")!.click();
    });
    expect(onCopyInviteLink).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(PwaBridgeInviteDialog, {
        invite: sampleInvite,
        expired: true,
        busy: false,
        copied: "idle",
        onCopyInviteLink,
        onCreateInvite,
        onClose,
      }));
    });

    expect(document.querySelector("[data-pwa-pair-qr]")).toBeNull();
    expect(document.querySelector("[data-pwa-pair-copy]")).toBeNull();
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'));
    const newLinkButton = buttons.find((button) => button.textContent === "Create new link");
    const doneButton = buttons.find((button) => button.textContent === "Done");
    expect(newLinkButton).toBeDefined();
    expect(doneButton).toBeDefined();
    await act(async () => {
      newLinkButton!.click();
      doneButton!.click();
    });
    expect(onCreateInvite).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
