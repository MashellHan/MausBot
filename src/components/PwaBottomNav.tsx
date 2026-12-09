import { AppWindow, Bell, Home, UserRound, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export type PwaBottomTab = "home" | "mini-apps" | "notifications" | "profile";

export interface PwaTabShellState {
  remotePwa: boolean;
  phoneLayout: boolean;
  activeView: string;
  requestedMiniAppId?: string | null;
  drawerOpen: boolean;
  notificationsOpen: boolean;
  profileOpen: boolean;
  calendarFocus?: boolean;
}

export function resolvePwaBottomTab(state: PwaTabShellState): {
  visible: boolean;
  activeTab: PwaBottomTab;
} {
  if (!state.remotePwa || !state.phoneLayout || state.calendarFocus) {
    return { visible: false, activeTab: "home" };
  }
  if (state.activeView === "mini-apps" && Boolean(state.requestedMiniAppId)) {
    return { visible: false, activeTab: "mini-apps" };
  }
  if (state.profileOpen) {
    return { visible: true, activeTab: "profile" };
  }
  if (state.notificationsOpen) {
    return { visible: true, activeTab: "notifications" };
  }
  if (state.activeView === "mini-apps") {
    return { visible: true, activeTab: state.drawerOpen ? "home" : "mini-apps" };
  }
  if (state.activeView === "chat") {
    return { visible: state.drawerOpen, activeTab: "home" };
  }
  return { visible: true, activeTab: "home" };
}

export function unreadNotificationCount(notifications: ReadonlyArray<{ read?: boolean }>): number {
  let count = 0;
  for (const entry of notifications) {
    if (!entry.read) count += 1;
  }
  return count;
}

interface NavTabItem {
  id: PwaBottomTab;
  Icon: LucideIcon;
  label: () => string;
}

const TABS: readonly NavTabItem[] = [
  { id: "home", Icon: Home, label: () => t("pwa.nav.home") },
  { id: "mini-apps", Icon: AppWindow, label: () => t("sidebar.nav.miniApps") },
  { id: "notifications", Icon: Bell, label: () => t("notifications.title") },
  { id: "profile", Icon: UserRound, label: () => t("pwa.nav.profile") },
];

export function PwaBottomNav({
  activeTab,
  unreadNotifications,
  onSelectTab,
}: {
  activeTab: PwaBottomTab;
  unreadNotifications: number;
  onSelectTab: (tab: PwaBottomTab) => void;
}) {
  return (
    <nav
      aria-label={t("pwa.nav.aria")}
      data-pwa-bottom-nav=""
      className="relative z-30 shrink-0 border-t border-hairline/70 bg-app/95 backdrop-blur pb-[env(safe-area-inset-bottom,0px)]"
    >
      <div className="mx-auto grid h-[54px] max-w-md grid-cols-4 items-stretch px-2">
        {TABS.map(({ id, Icon, label }) => {
          const active = activeTab === id;
          const text = label();
          const showBadge = id === "notifications" && unreadNotifications > 0;
          const ariaLabel = showBadge
            ? t("notifications.railUnread", { count: unreadNotifications })
            : text;
          return (
            <button
              key={id}
              type="button"
              data-pwa-tab={id}
              aria-current={active ? "page" : undefined}
              aria-label={ariaLabel}
              onClick={() => onSelectTab(id)}
              className={cn(
                "relative flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-1 transition-colors duration-100 motion-reduce:transition-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
                active
                  ? "font-medium text-accent-text"
                  : "text-ink-secondary hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08]",
              )}
            >
              <span className="relative flex size-6 items-center justify-center">
                <Icon size={20} aria-hidden="true" />
                {showBadge && (
                  <span
                    data-pwa-tab-badge=""
                    aria-hidden="true"
                    className="absolute -end-2.5 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[11px] font-medium leading-none tabular-nums text-accent-ink ring-2 ring-app"
                  >
                    {unreadNotifications > 99 ? "99+" : unreadNotifications}
                  </span>
                )}
              </span>
              <span className="max-w-full truncate text-[11px] leading-4">{text}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
