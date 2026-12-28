export interface PwaShellGateInput {
  remotePwa: boolean;
  remoteClient: boolean;
  calendarFocus?: boolean;
  interfaceMode?: string;
}

export type PwaSplitMode = "desktop" | "phone" | "tablet-two-pane" | "tablet-three-pane";

export interface PwaSplitModeInput {
  remotePwa: boolean;
  sidebarInline: boolean;
  wideTablet: boolean;
}

/** Resolve the responsive Remote PWA shell mode without altering desktop or `< 768px` phone behavior. */
export function resolvePwaSplitMode(input: PwaSplitModeInput): PwaSplitMode {
  if (!input.remotePwa) return "desktop";
  if (!input.sidebarInline) return "phone";
  return input.wideTablet ? "tablet-three-pane" : "tablet-two-pane";
}

/** Whether Remote PWA should mount the persistent/collapsible tablet sidebar split (`>= 768px`). */
export function isPwaTabletSplit(input: Pick<PwaSplitModeInput, "remotePwa" | "sidebarInline">): boolean {
  return input.remotePwa && input.sidebarInline;
}

/** Whether Remote PWA wide-tablet split preview (`>= 1024px`) can render side-by-side alongside ChatView. */
export function shouldMountPwaSplitPreview(input: PwaSplitModeInput & { activeView?: string }): boolean {
  if (!input.remotePwa || !input.sidebarInline || !input.wideTablet) return false;
  return (input.activeView ?? "chat") === "chat";
}

/** Whether desktop/cloud-only host chrome (MiniApps, Tours, Cloud onboarding, WindowFrameBar, PlacesRail) should mount. */
export function shouldMountDesktopCloudChrome(input: Pick<PwaShellGateInput, "remotePwa">): boolean {
  return !input.remotePwa;
}

export function shouldMountPlacesRail(input: PwaShellGateInput): boolean {
  return !input.remotePwa && !input.calendarFocus && input.interfaceMode !== "raw";
}

export function shouldMountDesktopRecoveryWrapper(input: Pick<PwaShellGateInput, "remotePwa">): boolean {
  return !input.remotePwa;
}

export function shouldMountAppPreviewPanel(input: Pick<PwaShellGateInput, "remoteClient" | "remotePwa">): boolean {
  return !input.remoteClient && !input.remotePwa;
}
