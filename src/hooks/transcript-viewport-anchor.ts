import { isRemotePwaMode } from "@/lib/pwa-transport";
import { rowContentTop, rowsInView } from "@/lib/transcript-follow";
import type { TranscriptWindowBounds } from "@/lib/transcript-window";

export const AUTO_EXPAND_TOP_THRESHOLD = 250;
/** Desktop look-ahead in view heights so older rows land before the reader reaches the top edge. */
const DESKTOP_STEP_AHEAD_VIEWS = 1.5;
/** Mobile/narrow look-ahead cap: prevents half-screen swipes from firing chained page fetches. */
const MOBILE_STEP_AHEAD_MAX_PX = 360;
const MOBILE_STEP_AHEAD_VIEWS = 0.5;
const MOBILE_VIEWPORT_MAX_WIDTH = 768;

/** Pixel tolerance when distinguishing our own `scrollTop` writes from user scrolling on Retina displays. */
export const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 2;
/** Anchor drift tolerance before issuing a corrective write after commit or resize. */
export const ANCHOR_DRIFT_TOLERANCE_PX = 1;
/** Drift threshold for WebKit compositor clobber checks across post-commit animation frames. */
export const COMPOSITOR_GUARD_DRIFT_PX = 2;
/** How many post-commit animation frames the anchor guard verifies against iOS compositor clobber. */
export const COMPOSITOR_GUARD_FRAMES = 4;
/** Idle window after scroll events stop before high-speed momentum scroll is treated as settled. */
export const MOMENTUM_SETTLE_MS = 140;
/** Scroll speed (px/ms) above which upward scrolling is treated as active momentum on touch devices. */
export const MOMENTUM_VELOCITY_PX_PER_MS = 0.45;
/** Minimum cooldown between consecutive automatic top-edge loads when the user has not scrolled further up. */
export const AUTO_EARLIER_COOLDOWN_MS = 260;
/** Grace window for `olderPending` to flip true after dispatching `loadOlderMessages` before releasing a stale lock. */
export const PREPEND_PENDING_ARM_MS = 180;

export interface AnchoredRow {
  rowId: string;
  /** Row top relative to the scroller's top viewport edge (`box.top - scrollerTop`). */
  viewportTop: number;
  /** Row top in scrolling content coordinates (`scrollTop + viewportTop`). */
  contentTop: number;
}

export interface ViewportAnchorSnapshot {
  key: string;
  rows: AnchoredRow[];
  /** Adjacent surviving row ids captured from the transcript around the viewport for truncation fallback. */
  neighbors: AnchoredRow[];
  scrollTop: number;
  scrollHeight: number;
  /** Bounds when the anchor was recorded, for detecting whether a window edge moved. */
  bounds: TranscriptWindowBounds;
  /** Optional transition step identifier when an async `startTransition` window step owns this anchor. */
  stepId?: number;
  /** True while waiting for an asynchronous server page prepend (`loadOlderMessages`). */
  awaitingPrepend?: boolean;
}

export const maxScrollTopOf = (el: HTMLElement): number => Math.max(0, el.scrollHeight - el.clientHeight);
export const clampScrollTop = (el: HTMLElement): number => Math.max(0, Math.min(el.scrollTop, maxScrollTopOf(el)));

export function isCompactScrollViewport(): boolean {
  if (isRemotePwaMode()) return true;
  if (typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth > 0) {
    return window.innerWidth <= MOBILE_VIEWPORT_MAX_WIDTH;
  }
  return false;
}

export function isTouchScrollPlatform(): boolean {
  if (isCompactScrollViewport()) return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return Boolean(window.matchMedia("(pointer: coarse)")?.matches);
  }
  return false;
}

export function stepAheadDistance(el: HTMLElement, compact: boolean): number {
  if (compact) {
    return Math.min(MOBILE_STEP_AHEAD_MAX_PX, Math.max(120, Math.round(el.clientHeight * MOBILE_STEP_AHEAD_VIEWS)));
  }
  return Math.max(AUTO_EXPAND_TOP_THRESHOLD, el.clientHeight * DESKTOP_STEP_AHEAD_VIEWS);
}

export function topObserverRootMargin(el: HTMLElement, compact: boolean): string {
  if (compact) return `${Math.round(stepAheadDistance(el, true))}px 0px 0px 0px`;
  return `${DESKTOP_STEP_AHEAD_VIEWS * 100}% 0px 0px 0px`;
}

/** Captures every visible row in the viewport plus up to 3 adjacent rows above/below for truncation fallback. */
export function captureViewportAnchor(
  key: string,
  scroller: HTMLElement | null,
  transcript: HTMLElement | null,
  bounds: TranscriptWindowBounds,
  options: { skipRowId?: string; stepId?: number; awaitingPrepend?: boolean } = {},
): ViewportAnchorSnapshot | null {
  if (!scroller) return null;
  const scrollTop = clampScrollTop(scroller);
  const rows: AnchoredRow[] = transcript
    ? rowsInView(scroller, transcript, options.skipRowId).map((row) => ({
      rowId: row.rowId,
      viewportTop: -row.offsetWithinRow,
      contentTop: scrollTop - row.offsetWithinRow,
    }))
    : [];

  const neighbors: AnchoredRow[] = [];
  if (transcript && typeof transcript.querySelectorAll === "function") {
    const visibleIds = new Set(rows.map((row) => row.rowId));
    const all = Array.from(transcript.querySelectorAll<HTMLElement>("[data-mid]"));
    const firstVisibleIndex = all.findIndex((node) => node.dataset.mid && visibleIds.has(node.dataset.mid));
    const center = firstVisibleIndex >= 0 ? firstVisibleIndex : 0;
    const start = Math.max(0, center - 3);
    const end = Math.min(all.length, center + Math.max(rows.length, 1) + 3);
    for (let i = start; i < end; i++) {
      const node = all[i]!;
      const rowId = node.dataset.mid;
      if (!rowId || rowId.startsWith("live:") || rowId === options.skipRowId || visibleIds.has(rowId)) continue;
      const top = rowContentTop(scroller, transcript, rowId);
      if (top === undefined) continue;
      const boxTop = top - scrollTop;
      if (Number.isFinite(boxTop)) {
        neighbors.push({ rowId, viewportTop: boxTop, contentTop: top });
      }
    }
  }

  return {
    key,
    rows,
    neighbors,
    scrollTop,
    scrollHeight: scroller.scrollHeight,
    bounds: { start: bounds.start, end: bounds.end },
    stepId: options.stepId,
    awaitingPrepend: options.awaitingPrepend,
  };
}

/**
 * Resolves the `scrollTop` that compensates for content shifting above the first surviving anchored row.
 * Measures content-coordinate delta (`currentContentTop - anchor.contentTop`) so any reader scroll that occurred
 * between capture and commit is preserved rather than undone.
 */
export function resolveAnchorTargetScrollTop(
  scroller: HTMLElement,
  transcript: HTMLElement | null,
  anchor: ViewportAnchorSnapshot,
  lastTop: number,
  options: { allowHeightFallback?: boolean; preserveBottomEdgeOnly?: boolean; currentBounds?: TranscriptWindowBounds } = {},
): { target: number; shift: number; matchedRowId?: string } | null {
  const maxTop = maxScrollTopOf(scroller);
  const clamped = scroller.scrollHeight < anchor.scrollHeight
    && scroller.scrollTop >= maxTop - 1
    && lastTop > scroller.scrollTop;
  const baseTop = clamped ? lastTop : scroller.scrollTop;

  if (transcript) {
    for (const candidate of [...anchor.rows, ...anchor.neighbors]) {
      const currentContentTop = rowContentTop(scroller, transcript, candidate.rowId);
      if (currentContentTop === undefined) continue;
      const shift = currentContentTop - candidate.contentTop;
      const rawTarget = baseTop + shift;
      return {
        target: Math.max(0, Math.min(rawTarget, maxTop)),
        shift,
        matchedRowId: candidate.rowId,
      };
    }
  }

  if (options.preserveBottomEdgeOnly && options.currentBounds && anchor.bounds.start === options.currentBounds.start) {
    return null;
  }

  if (options.allowHeightFallback === false) return null;

  const shift = scroller.scrollHeight - anchor.scrollHeight;
  const rawTarget = baseTop + shift;
  return { target: Math.max(0, Math.min(rawTarget, maxTop)), shift };
}

/** Measures how far the first surviving anchored row has moved in content coordinates (e.g. above-viewport image load). */
export function anchorContentShift(
  scroller: HTMLElement,
  transcript: HTMLElement | null,
  anchor: ViewportAnchorSnapshot,
): { shift: number; target: number; rowId: string } | null {
  if (!transcript) return null;
  const maxTop = maxScrollTopOf(scroller);
  const baseTop = clampScrollTop(scroller);
  for (const candidate of [...anchor.rows, ...anchor.neighbors]) {
    const currentContentTop = rowContentTop(scroller, transcript, candidate.rowId);
    if (currentContentTop === undefined) continue;
    const shift = currentContentTop - candidate.contentTop;
    const target = Math.max(0, Math.min(baseTop + shift, maxTop));
    return { shift, target, rowId: candidate.rowId };
  }
  return null;
}

/** Measures how far the first surviving anchored row has drifted from its post-commit viewport offset (WebKit clobber). */
export function anchorViewportDrift(
  scroller: HTMLElement,
  transcript: HTMLElement | null,
  anchor: ViewportAnchorSnapshot,
): { drift: number; target: number; rowId: string } | null {
  if (!transcript) return null;
  const maxTop = maxScrollTopOf(scroller);
  for (const candidate of [...anchor.rows, ...anchor.neighbors]) {
    const currentContentTop = rowContentTop(scroller, transcript, candidate.rowId);
    if (currentContentTop === undefined) continue;
    const currentViewportTop = currentContentTop - clampScrollTop(scroller);
    const drift = currentViewportTop - candidate.viewportTop;
    const target = Math.max(0, Math.min(currentContentTop - candidate.viewportTop, maxTop));
    return { drift, target, rowId: candidate.rowId };
  }
  return null;
}

export interface CompositorGuardHandle {
  readonly anchor: ViewportAnchorSnapshot;
  isActive(): boolean;
  cancel(): void;
}

/** Verifies the anchored row across several animation frames so an iOS WebKit compositor rollback cannot pull the reader into newly prepended rows. */
export function startCompositorAnchorGuard(
  scroller: HTMLElement,
  transcript: () => HTMLElement | null,
  anchor: ViewportAnchorSnapshot,
  isCancelled: () => boolean,
  applyWrite: (target: number) => void,
  maxFrames = COMPOSITOR_GUARD_FRAMES,
): CompositorGuardHandle {
  if (typeof requestAnimationFrame !== "function" || (!anchor.rows.length && !anchor.neighbors.length)) {
    return { anchor, isActive: () => false, cancel() {} };
  }
  let active = true;
  let rafId = 0;
  let remaining = maxFrames;
  const check = () => {
    rafId = 0;
    if (!active || isCancelled()) {
      active = false;
      return;
    }
    const measured = anchorViewportDrift(scroller, transcript(), anchor);
    if (measured && Math.abs(measured.drift) > COMPOSITOR_GUARD_DRIFT_PX) {
      applyWrite(measured.target);
    }
    remaining -= 1;
    if (remaining > 0 && active) {
      rafId = requestAnimationFrame(check);
    } else {
      active = false;
    }
  };
  rafId = requestAnimationFrame(check);
  return {
    anchor,
    isActive: () => active,
    cancel() {
      active = false;
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      rafId = 0;
    },
  };
}

export interface CommitMeta {
  key: string;
  firstId: string | undefined;
  start: number;
  end: number | null;
  olderPending: boolean;
  length: number;
}

export interface AnchorReconcileState {
  committedAnchor: ViewportAnchorSnapshot | null;
  pendingPrependAnchor: ViewportAnchorSnapshot | null;
  pendingStepAnchor: ViewportAnchorSnapshot | null;
  pendingStepId: number | null;
  expanding: boolean;
  autoEarlierCooldownUntil: number;
}

export interface AnchorReconcilePlan {
  activeAnchor: ViewportAnchorSnapshot | null;
  shouldArmGuard: boolean;
  preserveBottomEdgeOnly: boolean;
  settledStep: boolean;
}

export function resetAnchorLocks(state: AnchorReconcileState, clearCommitted = false): void {
  if (clearCommitted) state.committedAnchor = null;
  state.pendingStepId = null;
  state.pendingStepAnchor = null;
  state.pendingPrependAnchor = null;
  state.expanding = false;
}

export function computeNextWindow<T extends { id: string; role?: string }>(
  window: { first: string | undefined } & TranscriptWindowBounds,
  messages: readonly T[],
  following: boolean,
  readingBottom: () => boolean,
  helpers: {
    windowAfterPrepend: (w: TranscriptWindowBounds, added: number, rows: readonly T[], vis?: (row: T) => boolean) => TranscriptWindowBounds;
    followWindowStart: (rows: readonly T[], start: number, vis?: (row: T) => boolean) => number;
    tailWindowStart: (rows: readonly T[], size: number, vis?: (row: T) => boolean) => number;
    capWindowEnd: (w: TranscriptWindowBounds, rows: readonly T[], vis?: (row: T) => boolean) => TranscriptWindowBounds;
    capWindowStart: (start: number, end: number, rows: readonly T[], vis?: (row: T) => boolean) => number;
    windowSize: number;
  },
  isRowVisible?: (row: T) => boolean,
  deferTopPrepend = false,
): TranscriptWindowBounds & { added: number; deferredPrepend: boolean } {
  const added = window.first !== undefined && window.first !== messages[0]?.id
    ? messages.findIndex((message) => message.id === window.first)
    : -1;
  const deferring = added > 0 && deferTopPrepend && !following && window.start === 0;
  const bounds = added > 0
    ? (deferring
      ? helpers.capWindowEnd({ start: added, end: window.end === null ? null : window.end + added }, messages, isRowVisible)
      : helpers.windowAfterPrepend(window, added, messages, isRowVisible))
    : { start: window.start, end: window.end };
  if (following) {
    const start = bounds.end === null
      ? helpers.followWindowStart(messages, bounds.start, isRowVisible)
      : helpers.tailWindowStart(messages, helpers.windowSize, isRowVisible);
    return { start, end: null, added, deferredPrepend: false };
  }
  if (bounds.end !== null) return { ...bounds, added, deferredPrepend: deferring };
  const capped = helpers.capWindowEnd(bounds, messages, isRowVisible);
  if (capped.end === null || !readingBottom()) return { ...capped, added, deferredPrepend: deferring };
  return { start: helpers.capWindowStart(bounds.start, messages.length, messages, isRowVisible), end: null, added, deferredPrepend: deferring };
}

/**
 * Resolves which committed anchor governs a post-commit DOM reconciliation and updates transition/prepend locks.
 * Keeps `pendingPrependAnchor` and `expanding` alive while `olderPending` is true so spinner mount never drops the anchor.
 */
export function planPostCommitAnchorReconcile(
  state: AnchorReconcileState,
  input: {
    transcriptKey: string;
    olderPending: boolean;
    windowStepId: number | undefined;
    firstChanged: boolean;
    boundsChanged: boolean;
    pendingChanged: boolean;
    lengthChanged: boolean;
    now: number;
  },
): AnchorReconcilePlan {
  const { transcriptKey, olderPending, windowStepId, firstChanged, boundsChanged, pendingChanged, lengthChanged, now } = input;
  const pendingId = state.pendingStepId;
  const stepAnchor = state.pendingStepAnchor;
  const settledStep = pendingId !== null && windowStepId === pendingId;
  if (stepAnchor && stepAnchor.key !== transcriptKey) {
    state.pendingStepAnchor = null;
    if (pendingId === stepAnchor.stepId) state.pendingStepId = null;
    state.expanding = false;
  }

  const prependAnchor = state.pendingPrependAnchor?.key === transcriptKey ? state.pendingPrependAnchor : null;
  if (state.pendingPrependAnchor && !prependAnchor) state.pendingPrependAnchor = null;

  let activeAnchor: ViewportAnchorSnapshot | null = null;
  let shouldArmGuard = false;
  let preserveBottomEdgeOnly = false;

  if (settledStep) {
    activeAnchor = stepAnchor ?? state.committedAnchor;
    state.pendingStepId = null;
    state.pendingStepAnchor = null;
    if (!olderPending) state.expanding = false;
    shouldArmGuard = true;
    preserveBottomEdgeOnly = true;
  } else if (stepAnchor && stepAnchor.stepId === pendingId && windowStepId !== pendingId) {
    if (firstChanged || boundsChanged || pendingChanged) {
      activeAnchor = state.committedAnchor ?? stepAnchor;
      shouldArmGuard = firstChanged || boundsChanged;
    }
  } else if (prependAnchor) {
    if (firstChanged || boundsChanged) {
      activeAnchor = state.committedAnchor ?? prependAnchor;
      if (!olderPending) {
        state.pendingPrependAnchor = null;
        if (state.pendingStepId === null) state.expanding = false;
        state.autoEarlierCooldownUntil = now + AUTO_EARLIER_COOLDOWN_MS;
      }
      shouldArmGuard = true;
    } else if (pendingChanged) {
      activeAnchor = state.committedAnchor ?? prependAnchor;
      if (!olderPending) {
        state.pendingPrependAnchor = null;
        if (state.pendingStepId === null) state.expanding = false;
      }
    }
  } else if (firstChanged || boundsChanged || pendingChanged || lengthChanged) {
    activeAnchor = state.committedAnchor;
    shouldArmGuard = firstChanged || boundsChanged;
    preserveBottomEdgeOnly = (boundsChanged || lengthChanged) && !firstChanged && !pendingChanged;
  }

  return { activeAnchor, shouldArmGuard, preserveBottomEdgeOnly, settledStep };
}
