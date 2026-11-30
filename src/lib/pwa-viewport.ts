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
}

export interface ViewportMetrics {
  visualHeight: number;
  keyboardInset: number;
  keyboardOpen: boolean;
  offsetTop: number;
}

export function computeViewportMetrics(input: ViewportMetricInput): ViewportMetrics {
  const layoutHeight = Math.max(0, Math.round(input.layoutHeight));
  const visualHeight = Math.max(0, Math.round(input.visualHeight));
  const offsetTop = Math.max(0, Math.round(input.offsetTop ?? 0));
  const baselineHeight = Math.max(layoutHeight, Math.round(input.baselineHeight ?? 0));
  const layoutInset = Math.max(0, layoutHeight - visualHeight - offsetTop);
  const baselineInset = Math.max(0, baselineHeight - visualHeight - offsetTop);
  const keyboardInset = Math.max(layoutInset, baselineInset);
  const shrinkFromLayout = layoutInset > KEYBOARD_INSET_THRESHOLD_PX;
  const shrinkFromBaseline = Boolean(input.inputFocused) && baselineInset > KEYBOARD_INSET_THRESHOLD_PX;
  return {
    visualHeight,
    keyboardInset,
    keyboardOpen: shrinkFromLayout || shrinkFromBaseline,
    offsetTop,
  };
}

export function applyViewportMetricsToRoot(root: HTMLElement, metrics: ViewportMetrics): void {
  if (metrics.visualHeight > 0) {
    root.style.setProperty("--omb-vvh", `${metrics.visualHeight}px`);
  }
  root.style.setProperty("--omb-vv-top", `${metrics.offsetTop}px`);
  root.style.setProperty("--omb-kb-inset", `${metrics.keyboardInset}px`);
  if (metrics.keyboardOpen) {
    root.dataset.kbOpen = "true";
  } else {
    delete root.dataset.kbOpen;
  }
}

function isEditableFocused(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  const tag = active.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT") return true;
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
    let settleTimers: Array<ReturnType<typeof setTimeout>> = [];
    let lastOrientationWidth = Math.round(vv.width || window.innerWidth);
    let baselineHeight = Math.max(
      Math.round(window.innerHeight || 0),
      Math.round(root.clientHeight || 0),
      Math.round(vv.height || 0),
    );

    const clearSettleTimers = () => {
      for (const id of settleTimers) clearTimeout(id);
      settleTimers = [];
    };

    const sync = () => {
      rafId = null;
      const currentWidth = Math.round(vv.width || window.innerWidth);
      const layoutHeight = Math.round(window.innerHeight || root.clientHeight);
      const visualHeight = Math.round(vv.height);
      const focused = isEditableFocused();

      if (Math.abs(currentWidth - lastOrientationWidth) > 80) {
        lastOrientationWidth = currentWidth;
        baselineHeight = Math.max(layoutHeight, visualHeight);
      } else if (!focused) {
        baselineHeight = Math.max(baselineHeight, layoutHeight, visualHeight);
      }

      // iOS standalone WebKit can scroll the layout viewport up by the keyboard height
      // (`window.scrollY > 0`) while also shifting `visualViewport.offsetTop`. Resetting
      // `scrollTo(0, 0)` BEFORE reading `vv.offsetTop` prevents pinning `#root` to a stale
      // non-zero offset (which leaves a huge blank band between the composer and the keyboard).
      const preMetrics = computeViewportMetrics({
        layoutHeight,
        visualHeight,
        offsetTop: vv.offsetTop,
        baselineHeight,
        inputFocused: focused,
      });
      if (preMetrics.keyboardOpen && (window.scrollY > 0 || root.scrollTop > 0)) {
        window.scrollTo(0, 0);
        root.scrollTop = 0;
      }
      const effectiveOffsetTop = Math.max(0, Math.round(vv.offsetTop));

      const metrics = computeViewportMetrics({
        layoutHeight,
        visualHeight: vv.height,
        offsetTop: effectiveOffsetTop,
        baselineHeight,
        inputFocused: focused,
      });
      applyViewportMetricsToRoot(root, metrics);
    };

    const schedule = () => {
      if (rafId !== null) return;
      rafId = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(sync)
        : (setTimeout(sync, 0) as unknown as number);
    };

    // iOS Safari animates the keyboard and predictive/accessory bar in stages after focus/blur,
    // sometimes settling visualViewport.height without a final resize event.
    const scheduleSettle = () => {
      schedule();
      clearSettleTimers();
      settleTimers = [
        setTimeout(sync, 60),
        setTimeout(sync, 180),
        setTimeout(sync, 380),
        setTimeout(sync, 650),
      ];
    };

    sync();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("orientationchange", scheduleSettle);
    document.addEventListener("focusin", scheduleSettle);
    document.addEventListener("focusout", scheduleSettle);

    return () => {
      clearSettleTimers();
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("orientationchange", scheduleSettle);
      document.removeEventListener("focusin", scheduleSettle);
      document.removeEventListener("focusout", scheduleSettle);
      root.style.removeProperty("--omb-vvh");
      root.style.removeProperty("--omb-vv-top");
      root.style.removeProperty("--omb-kb-inset");
      delete root.dataset.kbOpen;
    };
  }, []);
}
