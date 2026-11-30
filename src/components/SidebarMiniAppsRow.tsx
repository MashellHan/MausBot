import { AppWindow } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isRemotePwaMode } from "@/lib/pwa-transport";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

export function SidebarMiniAppsRow({
  icons,
  rail = false,
  large,
  onOpened,
}: {
  icons: boolean;
  rail?: boolean;
  large: boolean;
  onOpened?: () => void;
}) {
  const dispatch = useStoreDispatch();
  const active = useStoreSelector((state) => state.activeView === "mini-apps");
  if (!isRemotePwaMode()) return null;

  const label = t("sidebar.nav.miniApps");
  const open = () => {
    dispatch({ type: "showMiniApps" });
    onOpened?.();
  };

  if (icons) {
    return (
      <button
        type="button"
        data-sidebar-mini-apps=""
        aria-label={label}
        title={label}
        aria-current={active ? "page" : undefined}
        onClick={open}
        className={cn(
          "relative mx-auto mb-1 flex shrink-0 items-center justify-center rounded-xl text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
          rail ? "size-9" : "size-[46px]",
          active && "bg-raised text-accent",
        )}
      >
        <AppWindow size={rail ? 18 : 20} strokeWidth={1.6} aria-hidden="true" />
      </button>
    );
  }

  return (
    <div className="px-3 pb-1">
      <button
        type="button"
        data-sidebar-mini-apps=""
        aria-current={active ? "page" : undefined}
        onClick={open}
        className={cn(
          "flex min-h-[44px] w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-raised/60 focus-visible:ring-2 focus-visible:ring-accent/60 md:min-h-0",
          active && "bg-raised/80",
        )}
      >
        <span
          className={cn(
            "relative grid shrink-0 place-items-center rounded-full",
            active ? "bg-accent/15 text-accent" : "bg-raised text-ink-secondary",
            large ? "size-9" : "size-8",
          )}
        >
          <AppWindow size={large ? 18 : 16} strokeWidth={1.75} aria-hidden="true" />
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-ink",
            large ? "text-[14px] font-medium leading-5" : "text-[15px] font-semibold leading-5",
          )}
        >
          {label}
        </span>
      </button>
    </div>
  );
}
