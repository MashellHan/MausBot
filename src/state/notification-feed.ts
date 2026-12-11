import type { NotificationLogEntry } from "../../shared/notification";

export const NOTIFICATION_FEED_LIMIT = 500;

export type NotificationFeedAction =
  | { type: "notificationsHydrated"; notifications: NotificationLogEntry[]; unreadCount?: number }
  | { type: "notificationReceived"; entry: NotificationLogEntry }
  | { type: "notificationRead"; id: string }
  | { type: "notificationsRead"; ids: string[] }
  | { type: "notificationsMarkAllRead" }
  | { type: "notificationsCleared"; before?: number };

const FEED_ACTIONS: ReadonlySet<string> = new Set<NotificationFeedAction["type"]>([
  "notificationsHydrated", "notificationReceived", "notificationRead", "notificationsRead", "notificationsMarkAllRead", "notificationsCleared",
]);

/** The feed's own actions, which the app's reducer hands straight to reduceNotificationFeed. */
export function isNotificationFeedAction(action: { type: string }): action is NotificationFeedAction {
  return FEED_ACTIONS.has(action.type);
}

/** Newest first. Hydration takes the server's copy of each entry it returns and keeps live entries it has not seen yet. */
export function reduceNotificationFeed(feed: NotificationLogEntry[], action: NotificationFeedAction): NotificationLogEntry[] {
  switch (action.type) {
    case "notificationsHydrated": {
      const served = new Set(action.notifications.map((entry) => entry.id));
      return [...feed.filter((entry) => !served.has(entry.id)), ...action.notifications]
        .sort((a, b) => b.at - a.at)
        .slice(0, NOTIFICATION_FEED_LIMIT);
    }
    case "notificationReceived":
      return [action.entry, ...feed.filter((entry) => entry.id !== action.entry.id)].slice(0, NOTIFICATION_FEED_LIMIT);
    case "notificationRead":
      return feed.map((entry) => (entry.id === action.id && !entry.read ? { ...entry, read: true } : entry));
    case "notificationsRead": {
      const ids = new Set(action.ids);
      return feed.map((entry) => (ids.has(entry.id) && !entry.read ? { ...entry, read: true } : entry));
    }
    case "notificationsMarkAllRead":
      return feed.map((entry) => (entry.read ? entry : { ...entry, read: true }));
    case "notificationsCleared": {
      const { before } = action;
      return before === undefined ? [] : feed.filter((entry) => entry.at >= before);
    }
  }
}

export function reduceNotificationUnreadCount(
  current: number | null,
  prevFeed: NotificationLogEntry[],
  nextFeed: NotificationLogEntry[],
  action: NotificationFeedAction,
): number {
  const nextLocalUnread = nextFeed.reduce((count, entry) => count + (entry.read ? 0 : 1), 0);
  switch (action.type) {
    case "notificationsHydrated": {
      if (typeof action.unreadCount === "number" && Number.isFinite(action.unreadCount)) {
        return Math.max(nextLocalUnread, Math.max(0, Math.floor(action.unreadCount)));
      }
      return nextLocalUnread;
    }
    case "notificationsMarkAllRead":
      return 0;
    case "notificationsCleared":
      return action.before === undefined ? 0 : nextLocalUnread;
    case "notificationReceived": {
      const base = current ?? prevFeed.reduce((count, entry) => count + (entry.read ? 0 : 1), 0);
      const existedUnread = prevFeed.some((entry) => entry.id === action.entry.id && !entry.read);
      if (action.entry.read || existedUnread) return Math.max(nextLocalUnread, base);
      return Math.max(nextLocalUnread, base + 1);
    }
    case "notificationRead": {
      const base = current ?? prevFeed.reduce((count, entry) => count + (entry.read ? 0 : 1), 0);
      const wasUnread = prevFeed.some((entry) => entry.id === action.id && !entry.read);
      return Math.max(nextLocalUnread, Math.max(0, base - (wasUnread ? 1 : 0)));
    }
    case "notificationsRead": {
      const base = current ?? prevFeed.reduce((count, entry) => count + (entry.read ? 0 : 1), 0);
      const ids = new Set(action.ids);
      const newlyRead = prevFeed.filter((entry) => ids.has(entry.id) && !entry.read).length;
      return Math.max(nextLocalUnread, Math.max(0, base - newlyRead));
    }
  }
}
