export function localizedRelativeTime(at: number, locale: string, now = Date.now()): string {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  let safeLocale = locale;
  let formatter: Intl.RelativeTimeFormat;
  try {
    formatter = new Intl.RelativeTimeFormat(safeLocale, { numeric: "auto" });
  } catch {
    safeLocale = "en";
    formatter = new Intl.RelativeTimeFormat(safeLocale, { numeric: "auto" });
  }
  if (seconds < 45) return formatter.format(0, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return formatter.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return formatter.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return formatter.format(-days, "day");
  return new Date(at).toLocaleDateString(safeLocale, { month: "short", day: "numeric" });
}
