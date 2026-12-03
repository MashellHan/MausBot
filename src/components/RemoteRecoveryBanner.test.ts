// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { RemoteRecoveryBanner } from "./RemoteRecoveryBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  document.body.innerHTML = "";
});

it("shows outage duration, Tailscale ping command or Tailscale-off guidance, and triggers retry", async () => {
  const onRetry = vi.fn();
  const downSince = Date.now() - 125_000;
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(RemoteRecoveryBanner, {
      name: "Mac at home",
      reconnecting: true,
      downSince,
      reason: "unreachable",
      tailscaleHost: "mac.tail1234.ts.net",
      onRetry,
    }));
  });
  expect(host.querySelector("[data-recovery-down-for]")?.textContent).toBe("Down for 2 min");
  expect(host.querySelector("[data-recovery-tailscale-ping]")?.textContent).toContain("tailscale ping mac.tail1234.ts.net");
  expect(host.querySelector("[data-recovery-tailscale-off]")).toBeNull();
  const retryButton = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try now")!;
  await act(async () => { retryButton.click(); });
  expect(onRetry).toHaveBeenCalledTimes(1);

  await act(async () => {
    root!.render(createElement(RemoteRecoveryBanner, {
      name: "Mac at home",
      reconnecting: false,
      downSince: Date.now() - 12_000,
      reason: "tailscaleOff",
      tailscaleHost: "mac.tail1234.ts.net",
      onRetry,
    }));
  });
  expect(host.querySelector("[data-recovery-tailscale-off]")?.textContent).toContain("Tailscale is off on this computer");
  expect(host.querySelector("[data-recovery-tailscale-ping]")).toBeNull();
});
