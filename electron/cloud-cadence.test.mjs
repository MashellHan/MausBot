import { describe, expect, it } from "vitest";
import {
  ASK_RETRY_MS,
  ATTENDED_RETRY_MS,
  REFRESH_MS,
  SESSION_RETRY_AFTER_MAX_MS,
  SESSION_RETRY_MS,
  WAKE_RETRY_MS,
  createBackoff,
  jittered,
  jitteredAbove,
  jitteredBelow,
  retryWait,
  sessionRetryWait,
} from "./cloud-cadence.mjs";

const exact = () => 0.5;
const low = () => 0;
const high = () => 1;

describe("cloud-cadence", () => {
  it("jittered spreads symmetrically by ±20%, clamps out-of-range/non-finite draws, and floors at 1ms", () => {
    expect(jittered(10_000, exact)).toBe(10_000);
    expect(jittered(10_000, low)).toBe(8_000);
    expect(jittered(10_000, high)).toBe(12_000);
    expect(jittered(10_000, () => -5)).toBe(8_000);
    expect(jittered(10_000, () => 99)).toBe(12_000);
    expect(jittered(10_000, () => Number.NaN)).toBe(10_000);
    expect(jittered(0, low)).toBe(1);
  });

  it("jitteredBelow spreads only downward by up to 20% and keeps 0.5 exact", () => {
    expect(jitteredBelow(10_000, exact)).toBe(10_000);
    expect(jitteredBelow(10_000, low)).toBe(8_000);
    expect(jitteredBelow(10_000, high)).toBe(8_000);
    expect(jitteredBelow(10_000, () => 0.75)).toBe(9_000);
    expect(jitteredBelow(10_000, () => Number.NaN)).toBe(10_000);
    expect(jitteredBelow(0, low)).toBe(1);
  });

  it("jitteredAbove spreads only upward by up to 20% and keeps 0 exact", () => {
    expect(jitteredAbove(10_000, low)).toBe(10_000);
    expect(jitteredAbove(10_000, exact)).toBe(11_000);
    expect(jitteredAbove(10_000, high)).toBe(12_000);
    expect(jitteredAbove(10_000, () => -2)).toBe(10_000);
    expect(jitteredAbove(10_000, () => 5)).toBe(12_000);
    expect(jitteredAbove(10_000, () => Number.POSITIVE_INFINITY)).toBe(10_000);
    expect(jitteredAbove(0, high)).toBe(1);
  });

  it("retryWait steps through backoff schedule, respects Retry-After cap, and guards empty steps", () => {
    expect(retryWait(1, { steps: [10_000, 20_000], random: exact })).toBe(10_000);
    expect(retryWait(2, { steps: [10_000, 20_000], random: exact })).toBe(20_000);
    expect(retryWait(9, { steps: [10_000, 20_000], random: exact })).toBe(20_000);
    expect(retryWait(0, { steps: [10_000, 20_000], random: exact })).toBe(10_000);
    expect(retryWait(1, { steps: [10_000], below: true, random: high })).toBe(8_000);

    // Retry-After overrides shorter step and is jittered upward, capped at retryAfterMax.
    expect(retryWait(1, { steps: [10_000], retryAfter: 30, random: high })).toBe(36_000);
    expect(retryWait(1, { steps: [10_000], retryAfter: 500, retryAfterMax: 60_000, random: low })).toBe(60_000);
    expect(retryWait(1, { steps: [10_000], retryAfter: -10, random: exact })).toBe(10_000);

    // Empty or non-array steps fall back to ASK_RETRY_MS instead of returning NaN.
    expect(retryWait(1, { steps: [], random: exact })).toBe(ASK_RETRY_MS[0]);
    expect(retryWait(2, { steps: /** @type {any} */ (null), random: exact })).toBe(ASK_RETRY_MS[1]);
  });

  it("sessionRetryWait honors unattended, attended, waking, Retry-After, verifiedIn, and clamps non-positive expiresIn", () => {
    expect(sessionRetryWait(1, { random: exact })).toBe(SESSION_RETRY_MS[0]);
    expect(sessionRetryWait(10, { random: exact })).toBe(SESSION_RETRY_MS[SESSION_RETRY_MS.length - 1]);

    // Attended uses ATTENDED_RETRY_MS (spread downward) and caps at REFRESH_MS even with large Retry-After.
    expect(sessionRetryWait(3, { attended: true, random: exact })).toBe(ATTENDED_RETRY_MS[2]);
    expect(sessionRetryWait(1, { attended: true, retryAfter: 600, random: low })).toBe(REFRESH_MS);

    // Unattended caps Retry-After at SESSION_RETRY_AFTER_MAX_MS.
    expect(sessionRetryWait(1, { retryAfter: 600, random: low })).toBe(SESSION_RETRY_AFTER_MAX_MS);

    // Waking stays at WAKE_RETRY_MS.
    expect(sessionRetryWait(4, { waking: true, random: exact })).toBe(WAKE_RETRY_MS[0]);

    // verifiedIn schedules a last try 20s before expiry when > 20s remain.
    expect(sessionRetryWait(2, { verifiedIn: 25_000, random: exact })).toBe(5_000);
    expect(sessionRetryWait(2, { verifiedIn: 15_000, random: exact })).toBe(SESSION_RETRY_MS[1]);

    // Positive expiresIn caps the wait; zero or negative expiresIn clamps to >= 1ms.
    expect(sessionRetryWait(2, { expiresIn: 4_000, random: exact })).toBe(4_000);
    expect(sessionRetryWait(1, { expiresIn: 0, random: exact })).toBe(1);
    expect(sessionRetryWait(1, { expiresIn: -5_000, random: exact })).toBe(1);
    expect(sessionRetryWait(1, { expiresIn: Number.NaN, random: exact })).toBe(SESSION_RETRY_MS[0]);
  });

  it("createBackoff escalates on failure, honors error.retryAfter, tracks waiting(), and resets on ok()", () => {
    let clock = 1_000;
    const backoff = createBackoff({ steps: [10_000, 30_000], now: () => clock, random: exact });

    expect(backoff.waiting()).toBe(false);
    expect(backoff.until()).toBe(0);

    expect(backoff.failed()).toBe(11_000);
    expect(backoff.waiting()).toBe(true);
    expect(backoff.until()).toBe(11_000);

    clock = 11_000;
    expect(backoff.waiting()).toBe(false);

    expect(backoff.failed({ retryAfter: 45 })).toBe(11_000 + 49_500);
    expect(backoff.waiting()).toBe(true);

    backoff.ok();
    expect(backoff.waiting()).toBe(false);
    expect(backoff.until()).toBe(0);

    expect(backoff.failed()).toBe(11_000 + 10_000);
  });
});
