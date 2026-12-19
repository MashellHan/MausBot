import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";

export interface DrawerPlace {
  selectedId: string;
  botThread: string | undefined;
  groupThread: string | undefined;
  view: string;
  pluginsOpen: boolean;
  settingsOpen: boolean;
}

const KEEPS_LIST_OPEN = [
  "[data-team-side]",
  "[data-bot-menu]",
  "[data-room-menu]",
  "[data-section-picker]",
  '[role="alertdialog"]',
  "[data-sidebar-search-toggle]",
  "[data-sidebar-search-pill]",
  "[data-swipe-action]",
  "[data-swipe-row-open]",
  "[data-section]",
  "[data-bot-actions]",
  "[data-bot-threads-peek]",
  "input",
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(", ");

const ACTIVATABLE_CONTROL = 'button, a[href], [role="button"], [role="menuitem"], [role="option"], [role="link"], [role="treeitem"]';

function isNonNavDrawerAction(event: SyntheticEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return true;
  if (target.closest(KEEPS_LIST_OPEN)) return true;
  if (event.type === "keydown") {
    const key = (event as { key?: string }).key;
    if (key !== "Enter" && key !== " ") return true;
  }
  const control = target.closest(ACTIVATABLE_CONTROL);
  if (!control) return true;
  if (control.hasAttribute("aria-expanded") || control.getAttribute("aria-haspopup") === "menu") return true;
  return false;
}

/** Close the on-screen keyboard without taking focus off the menu button a keyboard user just activated. */
function blurEditableField() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return;
  if (active.isContentEditable || active.matches("input, textarea, select")) active.blur();
}

export interface BotListDrawerOptions {
  initialOpen?: boolean;
  /** While true, automatic selectedId changes (e.g. initial or live hydration) do not close an already-open drawer. */
  holdOpenOnSelectionChange?: boolean;
}

/**
 * The bot list that covers a narrow window. It closes when the person goes somewhere: another chat or page, or a
 * conversation they picked while it was open. A conversation that changes under it by itself (the one the app settles on
 * as it starts, a switch made on another device) leaves it open.
 */
export function useBotListDrawer(place: DrawerPlace, options?: BotListDrawerOptions) {
  const [open, setOpen] = useState(() => Boolean(options?.initialOpen));
  const acted = useRef(false);
  const prevRef = useRef({
    selectedId: place.selectedId,
    view: place.view,
    pluginsOpen: place.pluginsOpen,
    settingsOpen: place.settingsOpen,
  });
  const show = useCallback(() => {
    acted.current = false;
    blurEditableField();
    setOpen(true);
  }, []);
  const hide = useCallback(() => setOpen(false), []);
  const noteAction = useCallback((event: SyntheticEvent) => {
    acted.current = !isNonNavDrawerAction(event);
  }, []);
  useEffect(() => {
    if (!open) acted.current = false;
  }, [open]);
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = {
      selectedId: place.selectedId,
      view: place.view,
      pluginsOpen: place.pluginsOpen,
      settingsOpen: place.settingsOpen,
    };
    const viewChanged = prev.view !== place.view;
    const overlayChanged = prev.pluginsOpen !== place.pluginsOpen || prev.settingsOpen !== place.settingsOpen;
    const selectedChanged = prev.selectedId !== place.selectedId;
    if (!viewChanged && !overlayChanged && !selectedChanged) return;
    if (!viewChanged && !overlayChanged && selectedChanged && options?.holdOpenOnSelectionChange && !acted.current) {
      return;
    }
    setOpen(false);
  }, [place.selectedId, place.view, place.pluginsOpen, place.settingsOpen, options?.holdOpenOnSelectionChange]);
  useEffect(() => {
    if (acted.current) setOpen(false);
  }, [place.botThread, place.groupThread]);
  return { open, show, hide, noteAction };
}
