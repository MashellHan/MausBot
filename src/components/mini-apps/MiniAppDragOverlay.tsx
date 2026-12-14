import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import type { MiniAppSummary } from "../../../shared/mini-apps";
import { MiniAppIcon, iconKindForApp } from "./MiniAppIcon";
import { miniAppDisplayName } from "./mini-app-display";
import type { MiniAppDragPreview } from "./mini-app-reorder";

export function MiniAppDropLine({ place }: { place: "before" | "after" | null | undefined }) {
  if (place !== "before" && place !== "after") return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mini-app-drop-line pointer-events-none absolute inset-y-1.5 z-10 w-[2.5px] rounded-full bg-accent",
        place === "before" ? "-start-[3px]" : "-end-[3px]",
      )}
    />
  );
}

export function MiniAppDragOverlay({
  preview,
  app,
  variant = "tile",
  subtitle,
}: {
  preview: MiniAppDragPreview | null | undefined;
  app: MiniAppSummary | null | undefined;
  variant?: "tab" | "tile" | "card";
  subtitle?: string;
}) {
  if (!preview || !app || typeof document === "undefined") return null;
  const name = miniAppDisplayName(app);
  return createPortal(
    <div
      aria-hidden="true"
      data-mini-app-drag-overlay=""
      style={{
        left: preview.clientX - preview.offsetX,
        top: preview.clientY - preview.offsetY,
        width: preview.width,
        minHeight: preview.height,
      }}
      className={cn(
        "pointer-events-none fixed z-[140] flex select-none border border-accent/45 bg-card/95 shadow-lg backdrop-blur-sm",
        "scale-[1.03] transition-none",
        variant === "card"
          ? "flex-col items-start gap-2.5 rounded-xl p-3.5 text-start"
          : variant === "tab"
            ? "flex-col items-center gap-1 rounded-xl px-1.5 py-2 text-[11px] font-medium text-ink"
            : "flex-col items-center gap-1 rounded-xl px-1.5 py-2 text-center",
      )}
    >
      <MiniAppIcon kind={iconKindForApp(app)} app={app} launcher />
      {variant === "card" ? (
        <>
          <span className="line-clamp-2 w-full text-[14px] font-medium leading-5 text-ink">{name}</span>
          {subtitle && <span className="w-full truncate text-[11px] font-normal text-ink-secondary">{subtitle}</span>}
        </>
      ) : (
        <span className={variant === "tab" ? "line-clamp-2 min-h-8 w-full text-center leading-4 text-ink" : "w-full text-[11px] leading-4 text-ink [overflow-wrap:anywhere]"}>
          {name}
        </span>
      )}
    </div>,
    document.body,
  );
}
