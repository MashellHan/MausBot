import { useEffect, useState } from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

const TABLET_SIDEBAR_COLLAPSED_KEY = "openmausbot.pwaTabletSidebarCollapsed.v1";

function readTabletSidebarCollapsed(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(TABLET_SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeTabletSidebarCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) globalThis.sessionStorage?.setItem(TABLET_SIDEBAR_COLLAPSED_KEY, "1");
    else globalThis.sessionStorage?.removeItem(TABLET_SIDEBAR_COLLAPSED_KEY);
  } catch {}
}

/** Persistent/collapsible left list state for Remote PWA tablet split-view (`>= 768px`). */
export function usePwaTabletSidebarCollapsed(enabled: boolean): [boolean, () => void, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => (enabled ? readTabletSidebarCollapsed() : false));
  useEffect(() => {
    if (!enabled) return;
    setCollapsed(readTabletSidebarCollapsed());
  }, [enabled]);
  const toggle = () => {
    setCollapsed((prev) => {
      const next = !prev;
      writeTabletSidebarCollapsed(next);
      return next;
    });
  };
  const expand = () => {
    setCollapsed(false);
    writeTabletSidebarCollapsed(false);
  };
  return [enabled && collapsed, toggle, expand];
}

/** Floating/corner sidebar collapse toggle shown in Remote PWA tablet split-view (`>= 768px`). */
export function PwaTabletSidebarToggle({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const label = t(collapsed ? "pwa.tablet.showSidebar" : "pwa.tablet.hideSidebar");
  return (
    <button
      type="button"
      data-pwa-tablet-sidebar-toggle
      aria-label={label}
      aria-expanded={!collapsed}
      title={label}
      onClick={onToggle}
      className={cn(
        "hidden md:inline-flex size-9 shrink-0 items-center justify-center rounded-full border border-hairline/70 bg-card/90 text-ink-secondary shadow-xs backdrop-blur-sm transition-colors hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus",
        collapsed ? "absolute left-3 top-3 z-30" : "size-8 border-transparent bg-transparent shadow-none",
      )}
    >
      {collapsed ? <PanelLeftOpen size={17} aria-hidden="true" /> : <PanelLeftClose size={17} aria-hidden="true" />}
    </button>
  );
}
