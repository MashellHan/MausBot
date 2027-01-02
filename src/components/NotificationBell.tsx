import { Bell } from "lucide-react";
import { api, useStore, type Action } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isRemotePwaMode } from "@/lib/pwa-transport";

/** `bar` is the top bar's button class, which also selects the top-bar layout. */
export function NotificationBell({ bar, badgeClassName, iconSize }: { bar?: string; badgeClassName?: string; iconSize?: number }) {
  const { state, dispatch } = useStore();
  const localUnread = state.notifications.reduce((count, n) => count + (n.read ? 0 : 1), 0);
  const unread = state.notificationUnreadCount ?? localUnread;
  return (
    <button
      type="button"
      data-notification-bell
      onClick={() => dispatch({ type: "toggleNotifications" })}
      aria-label={unread > 0 ? t("notifications.railUnread", { count: unread }) : t("notifications.title")}
      title={t("notifications.title")}
      aria-pressed={state.notificationsOpen}
      className={cn("relative", bar ?? "flex size-8 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink", bar && state.notificationsOpen && "text-accent hover:text-accent")}
    >
      <Bell size={iconSize ?? (bar ? 15 : 17)} strokeWidth={bar ? 1.75 : undefined} aria-hidden="true" />
      {unread > 0 && (
        <span className={cn("absolute flex items-center justify-center whitespace-nowrap rounded-full bg-accent font-semibold tabular-nums text-accent-ink", badgeClassName ?? (bar ? "-right-1 -top-0.5 h-[13px] min-w-[13px] px-0.5 text-[9px]" : "-right-0.5 -top-0.5 h-[15px] min-w-[15px] px-1 text-[10px]"))}>
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </button>
  );
}

export function MobilePwaNotificationBell({ show = true, bar, iconSize }: { show?: boolean; bar: string; iconSize: number }) {
  if (!show || !isRemotePwaMode()) return null;
  return (
    <NotificationBell
      bar={bar}
      iconSize={iconSize}
      badgeClassName="-right-1 -top-1 min-w-4 h-4 px-1 text-[10px] font-semibold tabular-nums ring-2 ring-app"
    />
  );
}

/** The bell on the window's right edge, for windows without the top bar (a browser, or the frame turned off). */
export function NotificationRail() {
  const { state } = useStore();
  if (state.notificationsOpen) return null;
  return (
    <aside aria-label={t("notifications.title")} className="max-md:hidden absolute right-0 top-1/2 z-20 -translate-y-1/2 rounded-l-lg border border-r-0 border-hairline/40 bg-panel p-1 shadow-sm">
      <NotificationBell />
    </aside>
  );
}

/** Marks entries read on the server; if that fails, reloads the feed so the UI shows what the server has. */
export async function postNotificationRead(path: string, dispatch: (action: Action) => void): Promise<void> {
  try {
    await api(path, { method: "POST" });
    return;
  } catch {
    // The resync below shows what the server kept.
  }
  try {
    const { notifications } = await api<{ notifications?: unknown }>("/api/notifications");
    if (Array.isArray(notifications)) dispatch({ type: "notificationsHydrated", notifications });
  } catch {
    // Offline: the next hydration corrects the badge.
  }
}
