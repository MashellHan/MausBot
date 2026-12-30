// Pure motion math for the Expanding Pill Label bottom navigation bar,
// derived from the analytical damped-sine state machine in xiaxia-motion-library (MIT).
// Zero DOM dependencies so physics, interruptibility, and settle thresholds are unit-testable.

export interface BottomNavMotionConfig {
  readonly count: number;
  /** Slot rest width ratio for inactive tabs vs active tab expansion bonus. */
  readonly baseUnit?: number;
  readonly expandUnit?: number;
  /** Duration of primary cubic smoothstep travel in seconds. */
  readonly travelDurationSec?: number;
  /** Post-landing damped-sine settle duration in seconds; rAF stops once elapsed past this. */
  readonly settleDurationSec?: number;
}

export interface BottomNavMotionState {
  readonly fromIndex: number;
  readonly toIndex: number;
  readonly startWeights: readonly number[];
  readonly startTimeMs: number;
  readonly active: boolean;
}

export interface BottomNavMotionFrame {
  /** Per-tab weight in [0, 1], sum === 1. */
  readonly weights: readonly number[];
  /** Fractional tab index (continuous). */
  readonly index: number;
  /** Primary travel progress in [0, 1]. */
  readonly travel: number;
  /** Mid-flight peak in [0, 1] (`sin(pi * travel)`). */
  readonly flow: number;
  /** Damped-sine landing ring `sin(omega * h) * exp(-delta * h)`. */
  readonly ring: number;
  /** Short Gaussian landing press pulse. */
  readonly hit: number;
  /** Normalized slot geometry in [0, 1] of total bar width. */
  readonly slots: ReadonlyArray<{ left: number; width: number; center: number }>;
  /** Normalized pill rect in [0, 1] of total bar width. */
  readonly pill: { left: number; width: number; right: number; scaleX: number; scaleY: number };
  /** True while animation needs another rAF frame; false means rAF must stop (0 idle CPU/GPU). */
  readonly running: boolean;
}

const DEFAULT_BASE_UNIT = 1;
const DEFAULT_EXPAND_UNIT = 1.04;
const DEFAULT_TRAVEL_SEC = 0.28;
const DEFAULT_SETTLE_SEC = 0.52;
const RING_OMEGA = 13;
const RING_DECAY = 5.6;

export function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 1 : value;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (span <= 0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

export function dampedWave(h: number, omega = RING_OMEGA, decay = RING_DECAY): number {
  if (h <= 0 || !Number.isFinite(h)) return 0;
  return Math.sin(omega * h) * Math.exp(-decay * h);
}

export function gaussianBump(h: number, center = 0.08, width = 0.095): number {
  if (h < 0 || !Number.isFinite(h)) return 0;
  const d = (h - center) / width;
  return Math.exp(-(d * d));
}

export function restWeights(count: number, activeIndex: number): number[] {
  const weights = Array.from({ length: count }, () => 0);
  if (activeIndex >= 0 && activeIndex < count) weights[activeIndex] = 1;
  return weights;
}

export function createRestMotionState(count: number, activeIndex: number): BottomNavMotionState {
  const safeIndex = Math.max(0, Math.min(count - 1, activeIndex));
  return {
    fromIndex: safeIndex,
    toIndex: safeIndex,
    startWeights: restWeights(count, safeIndex),
    startTimeMs: 0,
    active: false,
  };
}

/**
 * Starts a new interruptible transition from the current interpolated frame snapshot,
 * preserving in-flight per-slot weights so rapid taps never snap back.
 */
export function startMotionTransition(
  currentFrame: BottomNavMotionFrame,
  nextIndex: number,
  nowMs: number,
  reducedMotion: boolean,
  count: number,
): BottomNavMotionState {
  const safeNext = Math.max(0, Math.min(count - 1, nextIndex));
  if (reducedMotion) {
    return createRestMotionState(count, safeNext);
  }
  return {
    fromIndex: currentFrame.index,
    toIndex: safeNext,
    startWeights: currentFrame.weights.slice(),
    startTimeMs: nowMs,
    active: true,
  };
}

export function computeSlotLayout(
  weights: readonly number[],
  baseUnit = DEFAULT_BASE_UNIT,
  expandUnit = DEFAULT_EXPAND_UNIT,
): Array<{ left: number; width: number; center: number }> {
  const total = weights.reduce((acc, w) => acc + baseUnit + expandUnit * w, 0);
  const safeTotal = total > 0 ? total : Math.max(1, weights.length);
  let cursor = 0;
  return weights.map((w) => {
    const width = (baseUnit + expandUnit * w) / safeTotal;
    const left = cursor;
    cursor += width;
    return { left, width, center: left + width / 2 };
  });
}

export function evaluateBottomNavMotion(
  state: BottomNavMotionState,
  nowMs: number,
  config: BottomNavMotionConfig,
  reducedMotion = false,
): BottomNavMotionFrame {
  const baseUnit = config.baseUnit ?? DEFAULT_BASE_UNIT;
  const expandUnit = config.expandUnit ?? DEFAULT_EXPAND_UNIT;
  const travelSec = config.travelDurationSec ?? DEFAULT_TRAVEL_SEC;
  const settleSec = config.settleDurationSec ?? DEFAULT_SETTLE_SEC;

  if (!state.active || reducedMotion) {
    const weights = restWeights(config.count, state.toIndex);
    const slots = computeSlotLayout(weights, baseUnit, expandUnit);
    const target = slots[state.toIndex] ?? { left: 0, width: 1 / Math.max(1, config.count), center: 0.5 };
    return {
      weights,
      index: state.toIndex,
      travel: 1,
      flow: 0,
      ring: 0,
      hit: 0,
      slots,
      pill: {
        left: target.left,
        width: target.width,
        right: target.left + target.width,
        scaleX: 1,
        scaleY: 1,
      },
      running: false,
    };
  }

  const elapsedSec = Math.max(0, (nowMs - state.startTimeMs) / 1000);
  const rawTravel = travelSec > 0 ? clamp01(elapsedSec / travelSec) : 1;
  const u = smoothstep(0, 1, rawTravel);
  const h = Math.max(0, elapsedSec - travelSec * 0.72);
  const ring = h > 0 ? dampedWave(h) : 0;
  const hit = elapsedSec >= travelSec * 0.65 ? gaussianBump(elapsedSec - travelSec * 0.65) : 0;
  const flow = Math.sin(Math.PI * u);

  const weights = Array.from({ length: config.count }, () => 0);
  let sum = 0;
  for (let i = 0; i < config.count; i += 1) {
    const fromW = state.startWeights[i] ?? 0;
    const toW = i === state.toIndex ? 1 : 0;
    const w = fromW + (toW - fromW) * u;
    weights[i] = w;
    sum += w;
  }
  if (sum > 0 && Math.abs(sum - 1) > 1e-6) {
    for (let i = 0; i < config.count; i += 1) weights[i] /= sum;
  }

  const slots = computeSlotLayout(weights, baseUnit, expandUnit);
  const activeSlot = slots[state.toIndex] ?? { left: 0, width: 0, center: 0 };

  // Compute pill horizontal span by blending current weighted centroid toward target slot,
  // with subtle elastic stretch during travel (`flow`) and gentle landing ring.
  let pillLeft = 0;
  let pillWidth = 0;
  for (let i = 0; i < config.count; i += 1) {
    pillLeft += slots[i]!.left * weights[i]!;
    pillWidth += slots[i]!.width * weights[i]!;
  }
  // Converge cleanly to target slot bounds once travel finishes.
  pillLeft = pillLeft + (activeSlot.left - pillLeft) * smoothstep(0.65, 1, u);
  pillWidth = pillWidth + (activeSlot.width - pillWidth) * smoothstep(0.65, 1, u);

  const scaleX = 1 + 0.032 * flow - 0.018 * hit + 0.01 * ring;
  const scaleY = 1 - 0.03 * flow + 0.022 * hit - 0.01 * ring;
  const index = state.fromIndex + (state.toIndex - state.fromIndex) * u;

  const running = elapsedSec < travelSec + settleSec && (rawTravel < 1 || Math.abs(ring) > 0.0025 || hit > 0.005);

  if (!running) {
    const settledWeights = restWeights(config.count, state.toIndex);
    const settledSlots = computeSlotLayout(settledWeights, baseUnit, expandUnit);
    const settledTarget = settledSlots[state.toIndex] ?? activeSlot;
    return {
      weights: settledWeights,
      index: state.toIndex,
      travel: 1,
      flow: 0,
      ring: 0,
      hit: 0,
      slots: settledSlots,
      pill: {
        left: settledTarget.left,
        width: settledTarget.width,
        right: settledTarget.left + settledTarget.width,
        scaleX: 1,
        scaleY: 1,
      },
      running: false,
    };
  }

  return {
    weights,
    index,
    travel: u,
    flow,
    ring,
    hit,
    slots,
    pill: {
      left: clamp01(pillLeft),
      width: clamp01(pillWidth),
      right: clamp01(pillLeft + pillWidth),
      scaleX,
      scaleY,
    },
    running: true,
  };
}

/**
 * Formats CSS `inset(...)` clip-path matching the normalized pill rect so the inverted
 * foreground layer transitions pixel-continuously as the pill sweeps across icons and labels.
 */
export function pillClipPath(pill: { left: number; right: number }, radiusPx = 9999): string {
  const leftPct = (clamp01(pill.left) * 100).toFixed(3);
  const rightPct = (clamp01(1 - pill.right) * 100).toFixed(3);
  return `inset(0% ${rightPct}% 0% ${leftPct}% round ${radiusPx}px)`;
}
