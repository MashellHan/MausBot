import { describe, expect, it } from "vitest";
import {
  CALM_STATUS_HEALTHY_HOLD_MS,
  CALM_STATUS_IDLE,
  CALM_STATUS_MIN_VISIBLE_MS,
  CALM_STATUS_REVEAL_DELAY_MS,
  formatDownDuration,
  stepCalmStatusReveal,
  tailscaleHostOfOrigin,
  tailscalePingCommand,
} from "./calm-status-reveal";

describe("stepCalmStatusReveal", () => {
  it("hides transient drops shorter than the 5 s reveal delay and shows once elapsed", () => {
    const first = stepCalmStatusReveal(CALM_STATUS_IDLE, { down: true, immediate: false, now: 1_000 });
    expect(first.visible).toBe(false);
    expect(first.next.downSince).toBe(1_000);
    expect(first.recheckInMs).toBe(CALM_STATUS_REVEAL_DELAY_MS);

    const beforeReveal = stepCalmStatusReveal(first.next, { down: true, immediate: false, now: 5_999 });
    expect(beforeReveal.visible).toBe(false);
    expect(beforeReveal.recheckInMs).toBe(1);

    const atReveal = stepCalmStatusReveal(beforeReveal.next, { down: true, immediate: false, now: 6_000 });
    expect(atReveal.visible).toBe(true);
    expect(atReveal.next.shownAt).toBe(6_000);
    expect(atReveal.recheckInMs).toBeNull();
  });

  it("keeps a revealed notice visible for at least 2 s and honors the 1 s healthy hold", () => {
    const shown = stepCalmStatusReveal(CALM_STATUS_IDLE, { down: true, immediate: true, now: 10_000 });
    expect(shown.visible).toBe(true);

    // Recovering 200 ms after reveal still waits until minVisibleMs (12_000) rather than healthyHoldMs (11_200).
    const recoveredEarly = stepCalmStatusReveal(shown.next, { down: false, immediate: false, now: 10_200 });
    expect(recoveredEarly.visible).toBe(true);
    expect(recoveredEarly.recheckInMs).toBe(CALM_STATUS_MIN_VISIBLE_MS - 200);

    const clearedAtMin = stepCalmStatusReveal(recoveredEarly.next, { down: false, immediate: false, now: 12_000 });
    expect(clearedAtMin.visible).toBe(false);
    expect(clearedAtMin.next).toEqual(CALM_STATUS_IDLE);

    // Recovering after minVisibleMs still holds for healthyHoldMs (1 s).
    const recoveredLater = stepCalmStatusReveal(shown.next, { down: false, immediate: false, now: 15_000 });
    expect(recoveredLater.visible).toBe(true);
    expect(recoveredLater.recheckInMs).toBe(CALM_STATUS_HEALTHY_HOLD_MS);

    const clearedAfterHold = stepCalmStatusReveal(recoveredLater.next, { down: false, immediate: false, now: 16_000 });
    expect(clearedAfterHold.visible).toBe(false);
    expect(clearedAfterHold.next).toEqual(CALM_STATUS_IDLE);
  });

  it("treats a rapid redrop within the healthy hold as the same outage", () => {
    const first = stepCalmStatusReveal(CALM_STATUS_IDLE, { down: true, immediate: false, now: 1_000 });
    const blip = stepCalmStatusReveal(first.next, { down: false, immediate: false, now: 4_000 });
    expect(blip.visible).toBe(false);
    expect(blip.recheckInMs).toBe(CALM_STATUS_HEALTHY_HOLD_MS);

    const redrop = stepCalmStatusReveal(blip.next, { down: true, immediate: false, now: 4_500 });
    expect(redrop.next.downSince).toBe(1_000);
    expect(redrop.visible).toBe(false);
    expect(redrop.recheckInMs).toBe(1_500);

    const revealed = stepCalmStatusReveal(redrop.next, { down: true, immediate: false, now: 6_000 });
    expect(revealed.visible).toBe(true);
    expect(revealed.next.downSince).toBe(1_000);
  });

  it("continues the reveal clock from an earlier observed outage start", () => {
    const step = stepCalmStatusReveal(CALM_STATUS_IDLE, { down: true, immediate: false, now: 10_000, since: 4_000 });
    expect(step.visible).toBe(true);
    expect(step.next.downSince).toBe(4_000);
    expect(step.next.shownAt).toBe(10_000);
  });
});

describe("Tailscale diagnostics and duration helpers", () => {
  it("extracts validated Tailscale hosts and rejects non-Tailscale or unsafe endpoints", () => {
    expect(tailscaleHostOfOrigin("https://mac.tail1234.ts.net")).toBe("mac.tail1234.ts.net");
    expect(tailscaleHostOfOrigin("http://mac.tail1234.ts.net.:8799/pair")).toBe("mac.tail1234.ts.net");
    expect(tailscaleHostOfOrigin("http://100.100.10.2:8799")).toBe("100.100.10.2");
    expect(tailscaleHostOfOrigin("http://[fd7a:115c:a1e0::1]:8799")).toBe("fd7a:115c:a1e0::1");
    expect(tailscaleHostOfOrigin("https://maus.example.com")).toBeNull();
    expect(tailscaleHostOfOrigin("http://192.168.1.20:8799")).toBeNull();
    expect(tailscaleHostOfOrigin("http://100.63.0.1:8799")).toBeNull();
    expect(tailscaleHostOfOrigin("https://mac.tail1234.ts.net;rm -rf /")).toBeNull();
    expect(tailscaleHostOfOrigin(null)).toBeNull();
    expect(tailscalePingCommand("mac.tail1234.ts.net")).toBe("tailscale ping mac.tail1234.ts.net");
  });

  it("formats outage durations in seconds below a minute and minutes from 60 s", () => {
    expect(formatDownDuration(12_000, "en")).toBe("12 sec");
    expect(formatDownDuration(59_900, "en")).toBe("59 sec");
    expect(formatDownDuration(60_000, "en")).toBe("1 min");
    expect(formatDownDuration(185_000, "en")).toBe("3 min");
  });
});
