import { useEffect, useRef, type MouseEvent, type TouchEvent } from "react";

const LONG_PRESS_MS = 450;
const MOVE_CANCEL_PX = 10;
const CLICK_SUPPRESS_MS = 600;
const CONTEXT_GUARD_MS = 800;

interface ActiveTouchPress {
  startX: number;
  startY: number;
  timer: ReturnType<typeof setTimeout>;
}

function triggerHaptic(): void {
  try {
    navigator.vibrate?.(10);
  } catch {
  }
}

let swallowMouseDownUntil = 0;
let swallowListenerAttached = false;

function handleSyntheticMouseDown(event: globalThis.MouseEvent): void {
  if (Date.now() < swallowMouseDownUntil) {
    if (event.target instanceof Element && event.target.closest("[data-bot-menu]")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    return;
  }
  swallowListenerAttached = false;
  window.removeEventListener("mousedown", handleSyntheticMouseDown, true);
}

// iOS Safari emits synthetic mousedown/click on the underlying row after touchend even when the context menu already opened.
function armSyntheticMouseDownSwallow(until: number): void {
  if (typeof window === "undefined") return;
  swallowMouseDownUntil = Math.max(swallowMouseDownUntil, until);
  if (swallowListenerAttached) return;
  swallowListenerAttached = true;
  window.addEventListener("mousedown", handleSyntheticMouseDown, true);
}

/** Touch long-press for sidebar bot rows, tiles, cards, and phone hero: opens the bot context menu without firing row
 * selection or auto-dismissing the menu on release, while cancelling immediately on scroll or horizontal swipe. */
export function useBotLongPress(
  enabled: boolean,
  onLongPress: (point: { x: number; y: number }) => void,
) {
  const pressRef = useRef<ActiveTouchPress | null>(null);
  const firedRef = useRef(false);
  const suppressClickUntilRef = useRef(0);
  const suppressContextUntilRef = useRef(0);
  const latestOpen = useRef(onLongPress);
  latestOpen.current = onLongPress;

  const cancel = () => {
    if (!pressRef.current) return;
    clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };

  const finishFiredTouch = (event: TouchEvent<HTMLElement>) => {
    cancel();
    if (!firedRef.current) return;
    firedRef.current = false;
    if (event.cancelable) event.preventDefault();
    const now = Date.now();
    suppressClickUntilRef.current = Math.max(suppressClickUntilRef.current, now + CLICK_SUPPRESS_MS);
    suppressContextUntilRef.current = Math.max(suppressContextUntilRef.current, now + CONTEXT_GUARD_MS);
    armSyntheticMouseDownSwallow(now + CLICK_SUPPRESS_MS);
  };

  useEffect(() => {
    if (!enabled) {
      cancel();
      firedRef.current = false;
    }
    return () => {
      cancel();
      firedRef.current = false;
    };
  }, [enabled]);

  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      firedRef.current = false;
      if (!enabled || event.touches.length !== 1) { cancel(); return; }
      if (event.target instanceof Element && event.target.closest("input, textarea, select")) { cancel(); return; }
      const touch = event.touches[0]!;
      const startX = touch.clientX;
      const startY = touch.clientY;
      cancel();
      const next: ActiveTouchPress = {
        startX,
        startY,
        timer: setTimeout(() => {
          if (pressRef.current !== next) return;
          pressRef.current = null;
          firedRef.current = true;
          const now = Date.now();
          suppressClickUntilRef.current = now + CLICK_SUPPRESS_MS;
          suppressContextUntilRef.current = now + CONTEXT_GUARD_MS;
          armSyntheticMouseDownSwallow(now + CLICK_SUPPRESS_MS);
          triggerHaptic();
          latestOpen.current({ x: startX, y: startY });
        }, LONG_PRESS_MS),
      };
      pressRef.current = next;
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const press = pressRef.current;
      if (!press) return;
      if (event.touches.length !== 1) { cancel(); return; }
      const touch = event.touches[0]!;
      if (Math.hypot(touch.clientX - press.startX, touch.clientY - press.startY) > MOVE_CANCEL_PX) {
        cancel();
      }
    },
    onTouchEnd(event: TouchEvent<HTMLElement>) {
      finishFiredTouch(event);
    },
    onTouchCancel(event: TouchEvent<HTMLElement>) {
      finishFiredTouch(event);
    },
    consumeClick(event: MouseEvent<HTMLElement>): boolean {
      if (firedRef.current || Date.now() < suppressClickUntilRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    },
    consumeContextMenu(event: MouseEvent<HTMLElement>): boolean {
      if (firedRef.current || Date.now() < suppressContextUntilRef.current) {
        event.preventDefault();
        return true;
      }
      return false;
    },
  };
}
