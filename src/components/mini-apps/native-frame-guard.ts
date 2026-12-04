import { isRemotePwaMode } from "@/lib/pwa-transport";

export function miniAppNativeFrameGuard(): boolean {
  return typeof window !== "undefined" && window.ogb?.app?.blocksOpaqueFrameNavigation === true;
}

export function isTrustedDesktopMiniAppPage(win: Pick<Window, "ogb"> | undefined = typeof window !== "undefined" ? window : undefined): boolean {
  return Boolean(win && win.ogb?.remoteClient?.active !== true && (win.ogb?.app?.ownPage === true || win.ogb?.tailnetSync));
}

export function isLocalDesktopMiniAppOwner(win: Pick<Window, "ogb"> | undefined = typeof window !== "undefined" ? window : undefined): boolean {
  return Boolean(win && win.ogb?.app?.ownPage === true && win.ogb?.remoteClient?.active !== true);
}

export function canRunMiniAppFrame(): boolean {
  return miniAppNativeFrameGuard() || isRemotePwaMode();
}
