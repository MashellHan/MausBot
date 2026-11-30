import { isRemotePwaMode } from "@/lib/pwa-transport";

export function miniAppNativeFrameGuard(): boolean {
  return typeof window !== "undefined" && window.ogb?.app?.blocksOpaqueFrameNavigation === true;
}

export function canRunMiniAppFrame(): boolean {
  return miniAppNativeFrameGuard() || isRemotePwaMode();
}
