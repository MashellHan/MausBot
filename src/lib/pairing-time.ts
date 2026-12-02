import { formatTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";

/** "Works once, until 11:14": a code's end as a clock time, never a countdown. */
export function codeUntil(expiresAt: number): string {
  return t("pairing.worksOnceUntil", { time: formatTime(expiresAt) });
}

export function lastSeen(lastSeenAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - lastSeenAt) / 60_000));
  if (minutes < 1) return t("remote.serverPairing.justNow");
  if (minutes < 60) return t("remote.serverPairing.minutesAgo", { minutes });
  // Compare the rounded hours, so 23.5 h and up reads "1 d ago", never "24 h ago".
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("remote.serverPairing.hoursAgo", { hours });
  return t("remote.serverPairing.daysAgo", { days: Math.round(minutes / 1440) });
}

export function isComputerSession(device: { pwa?: boolean; browser?: boolean; scopes?: readonly string[] }): boolean {
  return !device.pwa && !device.browser && Boolean(device.scopes?.includes("admin"));
}

export function serverDeviceTag(device: { pwa?: boolean; browser?: boolean; scopes?: readonly string[] }): string {
  if (device.pwa) return "PWA";
  if (device.browser) return t("place.browser");
  if (device.scopes?.includes("admin")) return t("activity.app.computer");
  return "Native";
}
