/** Lightweight event dispatchers to open global overlays without importing their full implementations. */
export const OPEN_COMMAND_PALETTE_EVENT = "omb:open-command-palette";

export function openCommandPalette(): void {
  window.dispatchEvent(new Event(OPEN_COMMAND_PALETTE_EVENT));
}
