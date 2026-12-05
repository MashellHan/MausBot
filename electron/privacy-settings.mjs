// Native OS privacy permission helpers: asking for the microphone, and opening allowlisted privacy settings panes.

const APPLE_PANES = Object.freeze({
  mic: "Privacy_Microphone",
  screen: "Privacy_ScreenCapture",
  speech: "Privacy_SpeechRecognition",
  accessibility: "Privacy_Accessibility",
  automation: "Privacy_Automation",
});

const WINDOWS_PANES = Object.freeze({
  mic: "ms-settings:privacy-microphone",
  speech: "ms-settings:privacy-speech",
});

const WINDOWS_PRIVACY_FALLBACK = "ms-settings:privacy";

function privacySettingsUrl(pane, platform) {
  if (platform === "win32") {
    return Object.hasOwn(WINDOWS_PANES, pane) ? WINDOWS_PANES[pane] : WINDOWS_PRIVACY_FALLBACK;
  }
  if (platform === "darwin") {
    // Own-property lookup: "__proto__" or "constructor" must not resolve up the prototype chain.
    const anchor = Object.hasOwn(APPLE_PANES, pane) ? APPLE_PANES[pane] : "Privacy";
    return `x-apple.systempreferences:com.apple.preference.security?${anchor}`;
  }
  return null;
}

/** A permission's pane in native privacy settings (macOS System Settings or Windows Settings), or the section itself for
 * any other name. Only allowlisted protocol URIs are ever opened. False where there is none. */
export function openPrivacySettings(pane, { available, platform = "darwin", openExternal }) {
  if (!available) return false;
  const url = privacySettingsUrl(pane, platform);
  if (!url) return false;
  return openExternal(url);
}

/** macOS asks the person for the microphone; false where it can't be asked, or when they decline. */
export async function askForMicrophone({ available, systemPreferences }) {
  if (!available) return false;
  try {
    return await systemPreferences.askForMediaAccess("microphone");
  } catch {
    return false;
  }
}
