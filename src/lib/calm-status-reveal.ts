// Clock-driven outage reveal schedule: transient drops stay quiet until they outlast a clean reconnect,
// and once shown, a notice stays readable without flashing.

export const CALM_STATUS_REVEAL_DELAY_MS = 5_000;
export const CALM_STATUS_MIN_VISIBLE_MS = 2_000;
export const CALM_STATUS_HEALTHY_HOLD_MS = 1_000;

export interface CalmStatusSchedule {
  revealDelayMs: number;
  minVisibleMs: number;
  healthyHoldMs: number;
}

const CALM_STATUS_SCHEDULE: CalmStatusSchedule = {
  revealDelayMs: CALM_STATUS_REVEAL_DELAY_MS,
  minVisibleMs: CALM_STATUS_MIN_VISIBLE_MS,
  healthyHoldMs: CALM_STATUS_HEALTHY_HOLD_MS,
};

export interface CalmStatusReveal {
  downSince: number | null;
  shownAt: number | null;
  healthySince: number | null;
}

export const CALM_STATUS_IDLE: CalmStatusReveal = {
  downSince: null,
  shownAt: null,
  healthySince: null,
};

export interface CalmStatusStep {
  next: CalmStatusReveal;
  visible: boolean;
  /** Milliseconds until the visibility state can change on its own, or null when only new input can change it. */
  recheckInMs: number | null;
}

export function stepCalmStatusReveal(
  previous: CalmStatusReveal,
  input: {
    down: boolean;
    immediate: boolean;
    now: number;
    /** Outage start observed earlier (for example by the main process), so the reveal clock continues from it. */
    since?: number | null;
  },
  schedule: CalmStatusSchedule = CALM_STATUS_SCHEDULE,
): CalmStatusStep {
  const { now } = input;
  if (input.down) {
    const downSince = previous.downSince ?? Math.min(input.since ?? now, now);
    const shownAt =
      previous.shownAt ??
      (input.immediate || now - downSince >= schedule.revealDelayMs ? now : null);
    return {
      next: { downSince, shownAt, healthySince: null },
      visible: shownAt !== null,
      recheckInMs: shownAt === null ? downSince + schedule.revealDelayMs - now : null,
    };
  }
  if (previous.downSince === null) {
    return { next: CALM_STATUS_IDLE, visible: false, recheckInMs: null };
  }
  const healthySince = previous.healthySince ?? now;
  const hideAt = Math.max(
    healthySince + schedule.healthyHoldMs,
    previous.shownAt === null ? 0 : previous.shownAt + schedule.minVisibleMs,
  );
  if (now >= hideAt) {
    return { next: CALM_STATUS_IDLE, visible: false, recheckInMs: null };
  }
  return {
    next: { ...previous, healthySince },
    visible: previous.shownAt !== null,
    recheckInMs: hideAt - now,
  };
}

/** Validated Tailscale host (MagicDNS name, 100.64/10 IPv4, or fd7a:115c:a1e0::/48 IPv6) safe for shell commands. */
const SAFE_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|[0-9a-f:]+)$/i;
const TAILSCALE_MAGIC_DNS_RE = /(?:^|\.)ts\.net$/i;
const IPV4_LITERAL_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const TAILSCALE_CGNAT_RE = /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const TAILSCALE_IPV6_RE = /^fd7a:115c:a1e0:/i;

function extractHost(endpoint: string): string | null {
  let host: string | null;
  try {
    host = new URL(endpoint).hostname || null;
  } catch {
    host = endpoint.replace(/^[a-z]+:\/\//i, "").split(/[/:?#]/, 1)[0] || null;
  }
  if (!host) return null;
  return host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase() || null;
}

/** Returns the Tailscale host for `tailscale ping <host>` when the endpoint is a Tailscale address, else null. */
export function tailscaleHostOfOrigin(endpoint: string | null | undefined): string | null {
  const host = endpoint ? extractHost(endpoint) : null;
  if (!host || !SAFE_HOST_RE.test(host)) return null;
  return TAILSCALE_MAGIC_DNS_RE.test(host) ||
    (IPV4_LITERAL_RE.test(host) && TAILSCALE_CGNAT_RE.test(host)) ||
    TAILSCALE_IPV6_RE.test(host)
    ? host
    : null;
}

/** Shell command for verifying Tailscale reachability; never translated. */
export function tailscalePingCommand(host: string): string {
  return `tailscale ping ${host}`;
}

/** Formats an outage duration in compact seconds or minutes (e.g. `12 sec`, `3 min`). */
export function formatDownDuration(downForMs: number, locale = "en"): string {
  const seconds = Math.max(0, Math.floor(downForMs / 1_000));
  const [value, unit] = seconds < 60 ? [seconds, "second" as const] : [Math.floor(seconds / 60), "minute" as const];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(value);
}
