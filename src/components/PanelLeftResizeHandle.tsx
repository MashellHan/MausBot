import { type KeyboardEvent, type PointerEvent, type RefObject } from "react";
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
  onDoubleClick,
  dataAttr,
}: PanelLeftResizeHandleProps) {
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
        onDoubleClick={onDoubleClick}
        className={PANEL_LEFT_RESIZE_HANDLE_CLASS}
      />
      {resizing && typeof document !== "undefined" && createPortal(
        <div
          aria-hidden="true"
          data-panel-resize-shield=""
          className="fixed inset-0 z-[200] cursor-col-resize select-none"
        />,
        document.body,
      )}
    </>
  );
}
