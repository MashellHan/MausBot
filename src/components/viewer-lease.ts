/** Kept in sessionStorage, which a reload of the page keeps, so a viewer still gives back its own hold when a reload came
 * after its open or cut that open off. */
const viewerLeaseKey = (botId: string) => `openmausbot.viewer-lease.${botId}`;

export function recordViewerLease(botId: string, lease: string): void {
  try { sessionStorage.setItem(viewerLeaseKey(botId), lease); } catch { /* no storage: no record */ }
}

export function forgetViewerLease(botId: string, lease: string): void {
  try {
    if (sessionStorage.getItem(viewerLeaseKey(botId)) === lease) sessionStorage.removeItem(viewerLeaseKey(botId));
  } catch { /* no storage: no record */ }
}

export function viewerClosedRelease(botId: string): { action: "release"; controlLeaseId: string } | null {
  let lease: string | null = null;
  try {
    lease = sessionStorage.getItem(viewerLeaseKey(botId));
    sessionStorage.removeItem(viewerLeaseKey(botId));
  } catch { /* no storage: no record */ }
  return lease ? { action: "release", controlLeaseId: lease } : null;
}
