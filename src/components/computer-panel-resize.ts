import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { holdResizeCursor, tryReleasePointerCapture, trySetPointerCapture, useResizeDragGuard } from "./PanelLeftResizeHandle";

export const PANEL_MIN_WIDTH = 360;
export const PANEL_DEFAULT_WIDTH = 960;
export const COMPUTER_PANEL_DEFAULT_WIDTH = 1152;
export const PANEL_MAX_WIDTH = 1440;
export const CHAT_MIN_WIDTH = 360;
const PANEL_INLINE_BREAKPOINT = 1536;
const PANEL_INLINE_GUTTER = PANEL_INLINE_BREAKPOINT - PANEL_DEFAULT_WIDTH;
const PANEL_RESIZE_STEP = 40;

export function computerPanelMaxWidth(viewportWidth: number): number {
  return Math.min(PANEL_MAX_WIDTH, Math.max(0,
    viewportWidth >= PANEL_INLINE_BREAKPOINT ? viewportWidth - PANEL_INLINE_GUTTER : viewportWidth));
}

type ComputerPanelResizeOptions = {
  defaultWidth?: number;
  width?: number;
  onWidthChange?: (width: number) => void;
};

export function useComputerPanelResize(options: ComputerPanelResizeOptions = {}) {
  const defaultWidth = options.defaultWidth ?? PANEL_DEFAULT_WIDTH;
  const [uncontrolledWidth, setUncontrolledWidth] = useState(defaultWidth);
  const controlled = options.width !== undefined;
  const chosenWidth = controlled ? options.width! : uncontrolledWidth;
  const [viewportWidth, setViewportWidth] = useState(() => typeof window === "undefined" ? PANEL_INLINE_BREAKPOINT : window.innerWidth);
  const [rowMaxWidth, setRowMaxWidth] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const panelMaxWidth = Math.min(computerPanelMaxWidth(viewportWidth), rowMaxWidth ?? Infinity);
  const panelWidth = Math.min(chosenWidth, panelMaxWidth);
  const setPanelWidth = (next: number | ((current: number) => number)) => {
    if (controlled) {
      const resolved = typeof next === "function" ? next(panelWidth) : next;
      options.onWidthChange?.(resolved);
      return;
    }
    setUncontrolledWidth((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      options.onWidthChange?.(resolved);
      return resolved;
    });
  };
  const separatorRef = useRef<HTMLDivElement>(null);
  const [separatorWidth, setSeparatorWidth] = useState<number | null>(null);
  const resizeFrom = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const finishDrag = (target?: HTMLDivElement | null, pointerId?: number) => {
    const active = resizeFrom.current;
    if (!active) return;
    if (pointerId !== undefined && pointerId !== active.pointerId) return;
    resizeFrom.current = null;
    setResizing(false);
    holdResizeCursor(false);
    tryReleasePointerCapture(target ?? separatorRef.current, active.pointerId);
  };
  useResizeDragGuard(resizing, () => finishDrag(), () => resizeFrom.current?.pointerId ?? null);
  const onResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || resizeFrom.current) return;
    event.preventDefault();
    resizeFrom.current = { pointerId: event.pointerId, x: event.clientX, width: separatorWidth && separatorWidth > 0 ? separatorWidth : Math.min(panelWidth, panelMaxWidth) };
    trySetPointerCapture(event.currentTarget, event.pointerId);
    setResizing(true);
    holdResizeCursor(true);
  };
  const onResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = resizeFrom.current;
    if (!active || event.pointerId !== active.pointerId) return;
    if (event.pointerType === "mouse" && event.buttons === 0) {
      finishDrag(event.currentTarget, event.pointerId);
      return;
    }
    const next = Math.min(panelMaxWidth, Math.max(PANEL_MIN_WIDTH, active.width + (active.x - event.clientX)));
    setPanelWidth(next);
  };
  const onResizeEnd = (event: PointerEvent<HTMLDivElement>) => {
    finishDrag(event.currentTarget, event.pointerId);
  };
  useEffect(() => () => {
    if (resizeFrom.current) {
      resizeFrom.current = null;
      holdResizeCursor(false);
    }
  }, []);
  const onResizeBy = (delta: number) => {
    setPanelWidth((current) => Math.min(panelMaxWidth, Math.max(PANEL_MIN_WIDTH, Math.min(current, panelMaxWidth) + delta)));
  };
  useEffect(() => {
    const update = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  useLayoutEffect(() => {
    const panel = separatorRef.current?.closest("aside");
    const row = panel?.parentElement;
    if (!panel || !row) return;
    let chat: HTMLElement | null = null;
    const read = () => {
      const current = row.querySelector<HTMLElement>(":scope > main");
      if (current !== chat) {
        if (chat) resizes.unobserve(chat);
        if (current) resizes.observe(current);
        chat = current;
      }
      const width = panel.offsetWidth;
      setSeparatorWidth(width);
      setRowMaxWidth(chat && width > 0
        ? Math.max(PANEL_MIN_WIDTH, width + chat.offsetWidth - CHAT_MIN_WIDTH)
        : null);
    };
    const resizes = new ResizeObserver(read);
    resizes.observe(panel);
    const swaps = new MutationObserver(read);
    swaps.observe(row, { childList: true });
    read();
    return () => {
      resizes.disconnect();
      swaps.disconnect();
    };
  }, []);
  const onSeparatorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const widen = event.key === "ArrowLeft" ? PANEL_RESIZE_STEP : event.key === "ArrowRight" ? -PANEL_RESIZE_STEP : null;
    if (widen === null || separatorWidth === null) return;
    event.preventDefault();
    onResizeBy(widen);
  };
  return { panelWidth, panelMaxWidth, maxWidth: panelMaxWidth, resizing, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd };
}
