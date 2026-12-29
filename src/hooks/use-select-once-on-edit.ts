import { useEffect, useRef, type RefObject } from "react";

/**
 * Focuses an inline rename input and selects its text once per editing session (keyed by `active`),
 * instead of re-selecting on every `onFocus` event (which would wipe a mid-string caret after
 * window blur/refocus or programmatic focus).
 */
export function useSelectOnceOnEdit(active: boolean | string | null = true): RefObject<HTMLInputElement | null> {
  const inputRef = useRef<HTMLInputElement>(null);
  const selectedFor = useRef<boolean | string | null>(null);

  useEffect(() => {
    if (!active) {
      selectedFor.current = null;
      return;
    }
    if (selectedFor.current === active) return;
    const input = inputRef.current;
    if (!input) return;
    selectedFor.current = active;
    input.focus();
    input.select();
  }, [active]);

  return inputRef;
}
