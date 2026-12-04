export const CROSS_DEVICE_SETUP_OPEN_EVENT = "omb:open-cross-device-setup";

export interface OpenCrossDeviceSetupOptions {
  /** When true (automatic post-sign-in handoff), respect permanent dismissal and stay closed if Tailscale is already ready. */
  onlyIfNeeded?: boolean;
}

/** Opens the guided Cross-Device Setup popup on demand from Devices settings or after sign-in. */
export function openCrossDeviceSetupPopup(options?: OpenCrossDeviceSetupOptions): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenCrossDeviceSetupOptions>(CROSS_DEVICE_SETUP_OPEN_EVENT, { detail: options ?? {} }));
}
