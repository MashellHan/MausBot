import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import {
  COMPUTER_PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
} from "@/components/computer-panel-resize";

export const COMPUTER_PANEL_WIDTH_STORAGE_KEY = "openmausbot.computerPanelWidth";
export const COMPUTER_PANEL_SCREEN_EXPANDED_KEY = "openmausbot.computerPanel.screenExpanded";
export const COMPUTER_PANEL_WORKS_EXPANDED_KEY = "openmausbot.computerPanel.worksExpanded";

export type ComputerPanelSection = "screen" | "works";

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem">;

function defaultStorage(): Storage | undefined {
  return typeof localStorage === "undefined" ? undefined : localStorage;
}

function clampPanelWidth(width: number): number {
  return Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, Math.round(width)));
}

function sectionStorageKey(section: ComputerPanelSection): string {
  return section === "screen" ? COMPUTER_PANEL_SCREEN_EXPANDED_KEY : COMPUTER_PANEL_WORKS_EXPANDED_KEY;
}

export function readComputerPanelWidth(storage: ReadableStorage | undefined = defaultStorage()): number {
  if (!storage) return COMPUTER_PANEL_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(COMPUTER_PANEL_WIDTH_STORAGE_KEY);
    if (!raw) return COMPUTER_PANEL_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampPanelWidth(parsed) : COMPUTER_PANEL_DEFAULT_WIDTH;
  } catch {
    return COMPUTER_PANEL_DEFAULT_WIDTH;
  }
}

export function writeComputerPanelWidth(width: number, storage: WritableStorage | undefined = defaultStorage()): void {
  if (!storage || !Number.isFinite(width)) return;
  try {
    storage.setItem(COMPUTER_PANEL_WIDTH_STORAGE_KEY, String(clampPanelWidth(width)));
  } catch {
    // Storage may be unavailable or full.
  }
}

export function readComputerPanelSectionExpanded(
  section: ComputerPanelSection,
  storage: ReadableStorage | undefined = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(sectionStorageKey(section)) === "true";
  } catch {
    return false;
  }
}

export function writeComputerPanelSectionExpanded(
  section: ComputerPanelSection,
  expanded: boolean,
  storage: WritableStorage | undefined = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(sectionStorageKey(section), expanded ? "true" : "false");
  } catch {
    // Storage may be unavailable or full.
  }
}

export function useComputerPanelSectionExpanded(
  section: ComputerPanelSection,
): [boolean, Dispatch<SetStateAction<boolean>>] {
  const [expanded, setExpandedState] = useState(() => readComputerPanelSectionExpanded(section));
  const setExpanded = useCallback<Dispatch<SetStateAction<boolean>>>((next) => {
    setExpandedState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      writeComputerPanelSectionExpanded(section, resolved);
      return resolved;
    });
  }, [section]);
  return [expanded, setExpanded];
}
