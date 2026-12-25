import { useEffect, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export const PANEL_LEFT_RESIZE_HANDLE_CLASS = cn(
  "group absolute inset-y-0 -left-1.5 z-30 w-3 cursor-col-resize touch-none outline-none max-md:hidden",
  "after:pointer-events-none after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 after:transition-colors",
  "hover:after:bg-accent/50 focus-visible:after:bg-accent/70 data-[panel-resize=dragging]:after:bg-accent/70",
);

export function holdResizeCursor(held: boolean): void {
  if (typeof document === "undefined" || !document.body) return;
  document.body.style.cursor = held ? "col-resize" : "";
  document.body.style.userSelect = held ? "none" : "";
}

export function trySetPointerCapture(target: Element, pointerId: number): boolean {
  try {
    target.setPointerCapture?.(pointerId);
    return true;
  } catch {
    return false;
  }
}

export function tryReleasePointerCapture(target: Element | null | undefined, pointerId: number | undefined): void {
  if (!target || pointerId === undefined) return;
  try {
    if (target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture(pointerId);
    }
  } catch {}
}

export function useResizeDragGuard(active: boolean, onEnd: () => void, activePointerId?: () => number | null): void {
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;
  const pointerIdRef = useRef(activePointerId);
  pointerIdRef.current = activePointerId;
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const end = () => onEndRef.current();
    const matchesPointer = (event: globalThis.PointerEvent) => {
      const id = pointerIdRef.current?.();
      return id == null || event.pointerId === id;
    };
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Element && event.target.hasAttribute("data-panel-resize-shield")) end();
    };
    const onPointerEnd = (event: globalThis.PointerEvent) => {
      if (matchesPointer(event)) end();
    };
    const onPointerMove = (event: globalThis.PointerEvent) => {
      if (matchesPointer(event) && event.pointerType === "mouse" && event.buttons === 0) end();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") end();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") end();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [active]);
}

export interface PanelLeftResizeHandleProps {
  separatorRef?: RefObject<HTMLDivElement | null>;
  label?: string;
  minWidth: number;
  maxWidth: number;
  valueNow?: number;
  resizing: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLDivElement>) => void;
  onPointerCancel?: (event: PointerEvent<HTMLDivElement>) => void;
  onLostPointerCapture?: (event: PointerEvent<HTMLDivElement>) => void;
  onDoubleClick?: () => void;
  dataAttr?: "inbox" | "notifications";
}

export function PanelLeftResizeHandle({
  separatorRef,
  label,
  minWidth,
  maxWidth,
  valueNow,
  resizing,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onLostPointerCapture,
  onDoubleClick,
  dataAttr,
}: PanelLeftResizeHandleProps) {
  const endHandler = onLostPointerCapture ?? onPointerCancel ?? onPointerUp;
  const forceEnd = (event: PointerEvent<HTMLDivElement>) => {
    endHandler?.(event);
  };
  return (
    <>
      <div
        ref={separatorRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={label ?? t("computer.resizeAria")}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        aria-valuenow={valueNow}
        tabIndex={0}
        data-panel-resize={resizing ? "dragging" : ""}
        data-inbox-resize={dataAttr === "inbox" ? "" : undefined}
        data-notifications-resize={dataAttr === "notifications" ? "" : undefined}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={endHandler}
        onDoubleClick={onDoubleClick}
        className={PANEL_LEFT_RESIZE_HANDLE_CLASS}
      />
      {resizing && typeof document !== "undefined" && createPortal(
        <div
          aria-hidden="true"
          data-panel-resize-shield=""
          onPointerMove={(event) => {
            if (event.pointerType === "mouse" && event.buttons === 0) {
              forceEnd(event);
              return;
            }
            onPointerMove?.(event);
          }}
          onPointerUp={onPointerUp ?? forceEnd}
          onPointerCancel={onPointerCancel ?? forceEnd}
          onPointerDown={forceEnd}
          className="fixed inset-0 z-[200] cursor-col-resize select-none"
        />,
        document.body,
      )}
    </>
  );
}
