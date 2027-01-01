import { useEffect } from "react";

export const KEYBOARD_INSET_THRESHOLD_PX = 96;

export interface ViewportMetricInput {
  layoutHeight: number;
  visualHeight: number;
  offsetTop?: number;
  /** Baseline resting viewport height (captured before keyboard opens) so iOS standalone PWAs whose
   *  `window.innerHeight` shrinks alongside `visualViewport.height` still detect the keyboard reliably. */
  baselineHeight?: number;
  /** Whether a text input/textarea/contenteditable currently holds focus. */
  inputFocused?: boolean;
  /** Optional `visualViewport.pageTop` used to detect iOS WebKit document pan without subtracting it from inset. */
  pageTop?: number;
}

export interface ViewportMetrics {
  visualHeight: number;
  keyboardInset: number;
  keyboardOpen: boolean;
  offsetTop: number;
}

export function computeViewportMetrics(input: ViewportMetricInput): ViewportMetrics {
  const layoutHeight = Math.max(0, Math.round(input.layoutHeight));
  const rawVisualHeight = Math.max(0, Math.round(input.visualHeight));
  const offsetTop = Math.max(0, Math.round(input.offsetTop ?? 0));
  const baselineHeight = Math.max(layoutHeight, Math.round(input.baselineHeight ?? 0));
  // Guard against transient iOS standalone WebKit visualViewport.height === 0 or <160px frames on cold launch/resume.
  const visualHeight = rawVisualHeight >= 160 ? rawVisualHeight : layoutHeight;
  const layoutShrink = Math.max(0, layoutHeight - visualHeight);
  const baselineShrink = Math.max(0, baselineHeight - visualHeight);
  const shrinkFromLayout = layoutShrink > KEYBOARD_INSET_THRESHOLD_PX;
  const shrinkFromBaseline = Boolean(input.inputFocused) && baselineShrink > KEYBOARD_INSET_THRESHOLD_PX;
  const keyboardOpen = shrinkFromLayout || shrinkFromBaseline;
  // When the OS keyboard is closed, ignore transient non-zero offsetTop (overscroll rubber-band / standalone resume)
  // so `#root` is never shifted downward and clipping the bottom composer dock off-screen.
  const effectiveOffsetTop = keyboardOpen ? offsetTop : 0;
  const keyboardInset = keyboardOpen
    ? Math.max(layoutShrink, baselineShrink)
    : Math.max(0, layoutHeight - visualHeight - offsetTop);
  return {
    visualHeight,
    keyboardInset,
    keyboardOpen,
    offsetTop: effectiveOffsetTop,
  };
}

export function applyViewportMetricsToRoot(root: HTMLElement, metrics: ViewportMetrics): void {
  if (metrics.visualHeight > 0) {
    const nextVvh = `${metrics.visualHeight}px`;
    if (root.style.getPropertyValue?.("--omb-vvh") !== nextVvh) {
      root.style.setProperty("--omb-vvh", nextVvh);
    }
  }
  const nextVvTop = `${metrics.offsetTop}px`;
  if (root.style.getPropertyValue?.("--omb-vv-top") !== nextVvTop) {
    root.style.setProperty("--omb-vv-top", nextVvTop);
  }
  const nextInset = `${metrics.keyboardInset}px`;
  if (root.style.getPropertyValue?.("--omb-kb-inset") !== nextInset) {
    root.style.setProperty("--omb-kb-inset", nextInset);
  }
  if (metrics.keyboardOpen) {
    if (root.dataset.kbOpen !== "true") {
      root.dataset.kbOpen = "true";
    }
  } else if (root.dataset.kbOpen !== undefined) {
    delete root.dataset.kbOpen;
  }
}

const NON_TEXT_INPUT_TYPES = new Set([
  "file",
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "range",
  "color",
  "image",
  "hidden",
]);

function isElementHiddenForFocus(element: HTMLElement): boolean {
  if (element.hidden || element.getAttribute("aria-hidden") === "true") return true;
  if (element.style.display === "none" || element.style.visibility === "hidden") return true;
  if (element.classList?.contains("hidden")) return true;
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") return true;
  }
  return false;
}

export function isEditableFocused(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active || isElementHiddenForFocus(active)) return false;
  const tag = active.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((active as HTMLInputElement).type || active.getAttribute("type") || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return active.isContentEditable === true;
}

/**
 * Publishes `--omb-vvh`, `--omb-vv-top`, `--omb-kb-inset`, and `data-kb-open` on `<html>` so
 * standalone iOS/Android PWAs pin `#root` to the exact `visualViewport` rect while the virtual
 * keyboard is open—eliminating the blank gap between the composer and iOS keyboard accessory bar
 * and preventing Safari from scrolling the header under the status bar.
 */
export function usePwaViewportVars(): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let rafId: number | null = null;
    const settleTimers = new Set<ReturnType<typeof setTimeout>>();
    let lastOrientationWidth = Math.round(vv.width || window.innerWidth);
    let baselineHeight = Math.max(
      Math.round(window.innerHeight || 0),
      Math.round(root.clientHeight || 0),
      Math.round(vv.height || 0),
    );
    let lastMetrics: ViewportMetrics | null = null;
    let lastFocused = isEditableFocused();

    const clearSettleTimers = () => {
      for (const id of settleTimers) clearTimeout(id);
      settleTimers.clear();
    };

    const sync = (options?: { allowScrollReset?: boolean }) => {
      rafId = null;
      const currentWidth = Math.round(vv.width || window.innerWidth);
      const layoutHeight = Math.round(window.innerHeight || root.clientHeight);
      const visualHeight = Math.round(vv.height);
      const focused = isEditableFocused();
      const focusChanged = focused !== lastFocused;
      lastFocused = focused;

      if (Math.abs(currentWidth - lastOrientationWidth) > 80) {
        lastOrientationWidth = currentWidth;
        baselineHeight = Math.max(layoutHeight, visualHeight);
      } else if (!focused) {
        baselineHeight = Math.max(baselineHeight, layoutHeight, visualHeight);
      }

      const rawMetrics = computeViewportMetrics({
        layoutHeight,
        visualHeight,
        offsetTop: vv.offsetTop,
        baselineHeight,
        inputFocused: focused,
      });
      const keyboardJustClosed = Boolean(lastMetrics?.keyboardOpen && !rawMetrics.keyboardOpen);
      const shouldResetScroll =
        (window.scrollY > 0 || root.scrollTop > 0) &&
        (
          keyboardJustClosed ||
          options?.allowScrollReset === true ||
          (rawMetrics.keyboardOpen && (options?.allowScrollReset !== false || focusChanged || !lastMetrics?.keyboardOpen))
        );
      if (shouldResetScroll) {
        window.scrollTo(0, 0);
        root.scrollTop = 0;
      }
      // Re-read after resetting document scroll; while an input is already open and settled, ignore tiny 1-2px
      // WebKit caret-pan jitter on offsetTop/visualHeight so typing in a multiline field cannot bounce `#root`.
      const rawOffsetTop = Math.max(0, Math.round(vv.offsetTop));
      const sameStableOpenKeyboard =
        lastMetrics !== null &&
        lastMetrics.keyboardOpen &&
        rawMetrics.keyboardOpen &&
        focused &&
        !focusChanged;
      const effectiveOffsetTop =
        sameStableOpenKeyboard && Math.abs(rawOffsetTop - lastMetrics!.offsetTop) <= 4
          ? lastMetrics!.offsetTop
          : rawOffsetTop;

      const metrics = computeViewportMetrics({
        layoutHeight: Math.round(window.innerHeight || root.clientHeight),
        visualHeight: vv.height,
        offsetTop: effectiveOffsetTop,
        baselineHeight,
        inputFocused: focused,
      });
      lastMetrics = metrics;
      applyViewportMetricsToRoot(root, metrics);
    };

    const schedule = (allowScrollReset = false) => {
      if (rafId !== null) return;
      const run = () => sync({ allowScrollReset });
      rafId = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(run)
        : (setTimeout(run, 0) as unknown as number);
    };

    const onViewportChange = () => schedule(false);
    const onViewportScroll = () => schedule(true);

    // iOS Safari animates the keyboard and predictive/accessory bar in stages after focus/blur,
    // sometimes settling visualViewport.height without a final resize event.
    const scheduleSettle = (force = false) => {
      const focused = isEditableFocused();
      // Ignore focusin churn when focus simply stays or moves within editable fields with no keyboard state change.
      if (!force && focused && lastFocused && settleTimers.size > 0) return;
      schedule(true);
      clearSettleTimers();
      for (const delay of [60, 180, 380, 650]) {
        const id = setTimeout(() => {
          settleTimers.delete(id);
          sync({ allowScrollReset: true });
        }, delay);
        settleTimers.add(id);
      }
    };
    const onOrientationChange = () => scheduleSettle(true);
    const onWindowFocus = () => scheduleSettle(true);
    const onFocusChange = () => scheduleSettle(false);
    const onResume = () => {
      if (document.visibilityState === "visible") scheduleSettle(true);
    };

    sync({ allowScrollReset: true });
    vv.addEventListener("resize", onViewportChange);
    vv.addEventListener("scroll", onViewportScroll);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportScroll, { passive: true });
    window.addEventListener("orientationchange", onOrientationChange);
    window.addEventListener("pageshow", onOrientationChange);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onResume);
    document.addEventListener("focusin", onFocusChange);
    document.addEventListener("focusout", onFocusChange);

    return () => {
      clearSettleTimers();
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      vv.removeEventListener("resize", onViewportChange);
      vv.removeEventListener("scroll", onViewportScroll);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportScroll);
      window.removeEventListener("orientationchange", onOrientationChange);
      window.removeEventListener("pageshow", onOrientationChange);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onResume);
      document.removeEventListener("focusin", onFocusChange);
      document.removeEventListener("focusout", onFocusChange);
      root.style.removeProperty("--omb-vvh");
      root.style.removeProperty("--omb-vv-top");
      root.style.removeProperty("--omb-kb-inset");
      delete root.dataset.kbOpen;
    };
  }, []);
}
