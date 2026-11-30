import { useEffect } from "react";

export const KEYBOARD_INSET_THRESHOLD_PX = 96;

export interface ViewportMetricInput {
  layoutHeight: number;
  visualHeight: number;
  offsetTop?: number;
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
  const keyboardInset = Math.max(0, layoutHeight - visualHeight - offsetTop);
  return {
    visualHeight,
    keyboardInset,
    keyboardOpen: keyboardInset > KEYBOARD_INSET_THRESHOLD_PX,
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

    const clearSettleTimers = () => {
      for (const id of settleTimers) clearTimeout(id);
      settleTimers = [];
    };

    const sync = () => {
      rafId = null;
      const metrics = computeViewportMetrics({
        layoutHeight: window.innerHeight || root.clientHeight,
        visualHeight: vv.height,
        offsetTop: vv.offsetTop,
      });
      applyViewportMetricsToRoot(root, metrics);
      if (metrics.keyboardOpen && window.scrollY > 0) {
        window.scrollTo(0, 0);
      }
      if (metrics.keyboardOpen) {
        const active = document.activeElement as HTMLElement | null;
        if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
          // Ensure iOS standalone PWA keeps the fixed visualViewport container aligned after WebKit scrolls.
          root.style.setProperty("--omb-vv-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
        }
      }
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
        setTimeout(sync, 120),
        setTimeout(sync, 320),
      ];
    };

    sync();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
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
