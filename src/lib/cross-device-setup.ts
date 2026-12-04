export const CROSS_DEVICE_SETUP_OPEN_EVENT = "omb:open-cross-device-setup";

/** Opens the guided Cross-Device Setup popup on demand from any entry point (Settings, Profile menu, or after sign-in). */
export function openCrossDeviceSetupPopup(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CROSS_DEVICE_SETUP_OPEN_EVENT));
}
