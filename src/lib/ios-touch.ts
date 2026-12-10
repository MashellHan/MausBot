export interface IosTouchNavigator {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
}

export function isIosTouchDevice(
  nav: IosTouchNavigator | undefined = typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  if (!nav) return false;
  const ua = typeof nav.userAgent === "string" ? nav.userAgent : "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return (nav.platform === "MacIntel" || /Macintosh/i.test(ua)) && typeof nav.maxTouchPoints === "number" && nav.maxTouchPoints > 1;
}
