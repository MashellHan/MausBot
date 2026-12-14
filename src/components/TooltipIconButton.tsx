import { useId, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { anchoredMenuPosition } from "./SidebarPopoverMenu";

export interface TooltipIconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  tooltip: string;
  children: ReactNode;
  "data-panel-action"?: string;
}

export function TooltipIconButton({
  tooltip,
  disabled,
  children,
  onMouseEnter,
  onMouseLeave,
  onFocus,
  onBlur,
  ...rest
}: TooltipIconButtonProps) {
  const tooltipId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const shown = open && !disabled && Boolean(tooltip);

  useLayoutEffect(() => {
    if (!shown) return;
    const place = () => {
      if (!buttonRef.current || !tooltipRef.current) return;
      setPosition(anchoredMenuPosition(
        buttonRef.current.getBoundingClientRect(),
        tooltipRef.current.getBoundingClientRect(),
        { width: window.innerWidth, height: window.innerHeight },
        getComputedStyle(buttonRef.current).direction === "rtl",
        "end",
      ));
    };
    const hide = () => setOpen(false);
    place();
    window.addEventListener("blur", hide);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [shown, tooltip]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-describedby={shown ? tooltipId : undefined}
        title={tooltip}
        onMouseEnter={(event) => {
          setOpen(true);
          onMouseEnter?.(event);
        }}
        onMouseLeave={(event) => {
          setOpen(false);
          onMouseLeave?.(event);
        }}
        onFocus={(event) => {
          setOpen(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setOpen(false);
          onBlur?.(event);
        }}
        {...rest}
      >
        {children}
      </button>
      {shown && typeof document !== "undefined" && createPortal(
        <div
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          data-action-tooltip=""
          className="pointer-events-none fixed z-[110] max-w-[min(280px,calc(100vw-1rem))] whitespace-nowrap rounded-lg border border-hairline/70 bg-menu px-2.5 py-1 text-[12px] font-medium leading-4 text-ink shadow-lg"
          style={position}
        >
          {tooltip}
        </div>,
        document.body,
      )}
    </>
  );
}
