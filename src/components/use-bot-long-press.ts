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

/** Touch long-press for sidebar bot rows, tiles, and phone hero: opens the bot context menu without firing row
 * selection on release, while cancelling immediately on scroll or horizontal swipe. */
export function useBotLongPress(
  enabled: boolean,
  onLongPress: (point: { x: number; y: number }) => void,
) {
  const pressRef = useRef<ActiveTouchPress | null>(null);
  const suppressClickUntilRef = useRef(0);
  const suppressContextUntilRef = useRef(0);
  const latestOpen = useRef(onLongPress);
  latestOpen.current = onLongPress;

  const cancel = () => {
    if (!pressRef.current) return;
    clearTimeout(pressRef.current.timer);
    pressRef.current = null;
  };

  useEffect(() => {
    if (!enabled) cancel();
    return cancel;
  }, [enabled]);

  return {
    onTouchStart(event: TouchEvent<HTMLElement>) {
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
          const now = Date.now();
          suppressClickUntilRef.current = now + CLICK_SUPPRESS_MS;
          suppressContextUntilRef.current = now + CONTEXT_GUARD_MS;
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
    onTouchEnd() {
      cancel();
    },
    onTouchCancel() {
      cancel();
    },
    consumeClick(event: MouseEvent<HTMLElement>): boolean {
      if (Date.now() < suppressClickUntilRef.current) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    },
    consumeContextMenu(event: MouseEvent<HTMLElement>): boolean {
      if (Date.now() < suppressContextUntilRef.current) {
        event.preventDefault();
        return true;
      }
      return false;
    },
  };
}
