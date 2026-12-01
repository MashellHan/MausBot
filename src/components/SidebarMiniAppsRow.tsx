import { AppWindow } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { PHONE_TOP_BUTTON, SIMPLE_CORNER_BUTTON, SIMPLE_TOP_BUTTON } from "./SidebarSimpleTop";

export function SidebarMiniAppsRow({
  phone = false,
  corner = false,
  simple = false,
  rail = false,
  icons = false,
  onOpened,
}: {
  phone?: boolean;
  corner?: boolean;
  simple?: boolean;
  rail?: boolean;
  icons?: boolean;
  onOpened?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const active = useStoreSelector((state) => state.activeView === "mini-apps");
  if (!isRemotePwaMode()) return null;

  const label = t("sidebar.nav.miniApps");
  const baseClass = phone
    ? PHONE_TOP_BUTTON
    : corner
      ? SIMPLE_CORNER_BUTTON
      : rail || simple
        ? SIMPLE_TOP_BUTTON
        : cn(
            "flex items-center justify-center text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
            icons ? "size-[46px] shrink-0 rounded-xl" : "size-8 rounded-full",
          );
  const iconSize = phone || rail || simple ? 18 : corner ? 17 : icons ? 20 : 18;

  return (
    <button
      type="button"
      data-sidebar-mini-apps=""
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={() => {
        dispatch({ type: "showMiniApps" });
        onOpened?.();
      }}
      className={cn(baseClass, active && "bg-raised text-ink")}
    >
      <AppWindow size={iconSize} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}
