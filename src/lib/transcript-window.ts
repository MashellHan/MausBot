export const TRANSCRIPT_WINDOW_SIZE = 120;
/** The most rows drawn at once while the reader is away from the end: one step past it unloads rows at the far edge. */
export const TRANSCRIPT_WINDOW_MAX = 2 * TRANSCRIPT_WINDOW_SIZE;
/** Rows one scroll step draws at a window edge: small enough to mount without a long frame. */
export const TRANSCRIPT_WINDOW_STEP = 20;
/** The most rows drawn while a text selection holds rows the reader has scrolled away from; past it the selection is set aside. */
export const SELECTION_HOLD_MAX = 2 * TRANSCRIPT_WINDOW_MAX;
/** Hard safety bound on raw rows held in one window when hidden tool-step runs are very long. */
export const TRANSCRIPT_RAW_WINDOW_MAX = 2_000;

export interface TranscriptWindow<T> {
  visible: T[];
  hiddenCount: number;
  laterCount: number;
  startIndex: number;
  endIndex: number;
}

export interface TranscriptWindowRange {
  start: number;
  end: number;
}

export type RowVisibility<T> = (row: T) => boolean;

function countVisible<T>(messages: readonly T[], from: number, to: number, isRowVisible?: RowVisibility<T>): number {
  const start = Math.max(0, from);
  const end = Math.min(messages.length, to);
  if (end <= start) return 0;
  if (!isRowVisible) return end - start;
  let count = 0;
  for (let i = start; i < end; i++) {
    if (isRowVisible(messages[i]!)) count += 1;
  }
  return count;
}

/** Walks backward from `end` (exclusive) until `budget` visible rows are included or the raw cap is hit. */
function stepStartBack<T>(
  messages: readonly T[],
  end: number,
  budget: number,
  isRowVisible?: RowVisibility<T>,
  rawLimit = TRANSCRIPT_RAW_WINDOW_MAX,
): number {
  const clampedEnd = Math.max(0, Math.min(messages.length, end));
  if (!isRowVisible) return Math.max(0, clampedEnd - budget);
  const floor = Math.max(0, clampedEnd - rawLimit);
  let seen = 0;
  let index = clampedEnd;
  while (index > floor && seen < budget) {
    index -= 1;
    if (isRowVisible(messages[index]!)) seen += 1;
  }
  return index;
}

/** Walks forward from `start` (inclusive) until `budget` visible rows are included or the raw cap is hit. */
function stepEndForward<T>(
  messages: readonly T[],
  start: number,
  budget: number,
  isRowVisible?: RowVisibility<T>,
  rawLimit = TRANSCRIPT_RAW_WINDOW_MAX,
): number {
  const clampedStart = Math.max(0, Math.min(messages.length, start));
  if (!isRowVisible) return Math.min(messages.length, clampedStart + budget);
  const ceiling = Math.min(messages.length, clampedStart + rawLimit);
  let seen = 0;
  let index = clampedStart;
  while (index < ceiling && seen < budget) {
    if (isRowVisible(messages[index]!)) seen += 1;
    index += 1;
  }
  return index;
}

export function tailWindowStart(total: number, size?: number): number;
export function tailWindowStart<T>(messages: readonly T[], size?: number, isRowVisible?: RowVisibility<T>): number;
export function tailWindowStart<T>(
  totalOrMessages: number | readonly T[],
  size: number = TRANSCRIPT_WINDOW_SIZE,
  isRowVisible?: RowVisibility<T>,
): number {
  if (typeof totalOrMessages === "number") return Math.max(0, totalOrMessages - size);
  return stepStartBack(totalOrMessages, totalOrMessages.length, size, isRowVisible);
}

/** The newest rows a switch draws in its first frame; the rest of the window follows once that frame is on screen. */
export const FIRST_FRAME_ROWS = 20;

/** The first row a switch draws, when the window holds more than the first frame does. */
export function firstFrameRow<T extends { id: string }>(visible: readonly T[], isRowVisible?: RowVisibility<T>): string | undefined {
  if (!isRowVisible) {
    return visible.length > FIRST_FRAME_ROWS ? visible[visible.length - FIRST_FRAME_ROWS]!.id : undefined;
  }
  let seen = 0;
  for (let i = visible.length - 1; i >= 0; i--) {
    if (isRowVisible(visible[i]!)) {
      seen += 1;
      if (seen === FIRST_FRAME_ROWS) {
        for (let earlier = i - 1; earlier >= 0; earlier--) {
          if (isRowVisible(visible[earlier]!)) return visible[i]!.id;
        }
        return undefined;
      }
    }
  }
  return undefined;
}

export function followWindowStart<T extends { role?: string }>(
  messages: readonly T[],
  start: number,
  isRowVisible?: RowVisibility<T>,
): number {
  const tail = tailWindowStart(messages, TRANSCRIPT_WINDOW_SIZE, isRowVisible);
  const oldest = Math.max(start, stepStartBack(messages, tail, TRANSCRIPT_WINDOW_SIZE, isRowVisible));
  for (let index = messages.length - 1; index >= oldest; index--) {
    const message = messages[index]!;
    if (message.role === "user" && (!isRowVisible || isRowVisible(message))) return Math.min(tail, index);
  }
  return tail;
}

export function expandWindowStart(startIndex: number, size: number = TRANSCRIPT_WINDOW_SIZE): number {
  return Math.max(0, startIndex - size);
}

/** A window over a transcript; a null `end` reaches the newest row and grows with it. */
export interface TranscriptWindowBounds {
  start: number;
  end: number | null;
}

/** Holds a window to `TRANSCRIPT_WINDOW_MAX` visible rows (and `TRANSCRIPT_RAW_WINDOW_MAX` raw rows) by dropping rows at its bottom; an end at the newest row is null. */
export function capWindowEnd(bounds: TranscriptWindowBounds, total: number): TranscriptWindowBounds;
export function capWindowEnd<T>(bounds: TranscriptWindowBounds, messages: readonly T[], isRowVisible?: RowVisibility<T>): TranscriptWindowBounds;
export function capWindowEnd<T>(
  { start, end }: TranscriptWindowBounds,
  totalOrMessages: number | readonly T[],
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds {
  const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
  const last = Math.min(total, end ?? total);
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    if (last - start > TRANSCRIPT_WINDOW_MAX) return { start, end: start + TRANSCRIPT_WINDOW_MAX };
    return { start, end: last >= total ? null : last };
  }
  const visibleInWindow = countVisible(totalOrMessages, start, last, isRowVisible);
  if (visibleInWindow > TRANSCRIPT_WINDOW_MAX || last - start > TRANSCRIPT_RAW_WINDOW_MAX) {
    const cappedEnd = Math.min(last, stepEndForward(totalOrMessages, start, TRANSCRIPT_WINDOW_MAX, isRowVisible));
    const hasVisibleAfter = countVisible(totalOrMessages, cappedEnd, total, isRowVisible) > 0;
    return { start, end: !hasVisibleAfter && total - start <= TRANSCRIPT_RAW_WINDOW_MAX ? null : cappedEnd >= total ? null : cappedEnd };
  }
  if (last >= total || (countVisible(totalOrMessages, last, total, isRowVisible) === 0 && total - start <= TRANSCRIPT_RAW_WINDOW_MAX)) {
    return { start, end: null };
  }
  return { start, end: last };
}

/** Drops rows from the top so a bottom-anchored window holds at most `TRANSCRIPT_WINDOW_MAX` visible rows. */
export function capWindowStart<T>(
  start: number,
  end: number,
  messages: readonly T[],
  isRowVisible?: RowVisibility<T>,
): number {
  const clampedEnd = Math.max(0, Math.min(messages.length, end));
  if (!isRowVisible) return Math.max(start, clampedEnd - TRANSCRIPT_WINDOW_MAX);
  const visibleInWindow = countVisible(messages, start, clampedEnd, isRowVisible);
  if (visibleInWindow <= TRANSCRIPT_WINDOW_MAX && clampedEnd - start <= TRANSCRIPT_RAW_WINDOW_MAX) return start;
  return Math.max(start, stepStartBack(messages, clampedEnd, TRANSCRIPT_WINDOW_MAX, isRowVisible));
}

export function windowEarlier(window: TranscriptWindowBounds, total: number): TranscriptWindowBounds;
export function windowEarlier<T>(window: TranscriptWindowBounds, messages: readonly T[], isRowVisible?: RowVisibility<T>): TranscriptWindowBounds;
export function windowEarlier<T>(
  window: TranscriptWindowBounds,
  totalOrMessages: number | readonly T[],
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds {
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
    return capWindowEnd({ start: expandWindowStart(window.start, TRANSCRIPT_WINDOW_STEP), end: window.end }, total);
  }
  const nextStart = stepStartBack(totalOrMessages, window.start, TRANSCRIPT_WINDOW_STEP, isRowVisible);
  return capWindowEnd({ start: nextStart, end: window.end }, totalOrMessages, isRowVisible);
}

/** One step down: rows below join and, past the cap, rows at the top leave. */
export function windowLater(window: TranscriptWindowBounds, total: number): TranscriptWindowBounds;
export function windowLater<T>(window: TranscriptWindowBounds, messages: readonly T[], isRowVisible?: RowVisibility<T>): TranscriptWindowBounds;
export function windowLater<T>(
  { start, end }: TranscriptWindowBounds,
  totalOrMessages: number | readonly T[],
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds {
  if (end === null) return { start, end };
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
    const nextEnd = Math.min(total, end + TRANSCRIPT_WINDOW_STEP);
    return { start: Math.max(start, nextEnd - TRANSCRIPT_WINDOW_MAX), end: nextEnd >= total ? null : nextEnd };
  }
  const total = totalOrMessages.length;
  const nextEnd = stepEndForward(totalOrMessages, end, TRANSCRIPT_WINDOW_STEP, isRowVisible);
  const reachesVisibleTail = nextEnd >= total || countVisible(totalOrMessages, nextEnd, total, isRowVisible) === 0;
  const finalEnd = reachesVisibleTail ? total : nextEnd;
  const nextStart = capWindowStart(start, finalEnd, totalOrMessages, isRowVisible);
  return { start: nextStart, end: finalEnd >= total ? null : finalEnd };
}

/** The window after `added` older rows were put in front of the transcript: a window at the top shows one step of them. */
export function windowAfterPrepend(window: TranscriptWindowBounds, added: number, total: number): TranscriptWindowBounds;
export function windowAfterPrepend<T>(window: TranscriptWindowBounds, added: number, messages: readonly T[], isRowVisible?: RowVisibility<T>): TranscriptWindowBounds;
export function windowAfterPrepend<T>(
  { start, end }: TranscriptWindowBounds,
  added: number,
  totalOrMessages: number | readonly T[],
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds {
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
    const moved = { start: start === 0 ? Math.max(0, added - TRANSCRIPT_WINDOW_STEP) : start + added, end: end === null ? null : end + added };
    return capWindowEnd(moved, total);
  }
  const movedStart = start === 0 ? stepStartBack(totalOrMessages, added, TRANSCRIPT_WINDOW_STEP, isRowVisible) : start + added;
  const moved = { start: movedStart, end: end === null ? null : end + added };
  return capWindowEnd(moved, totalOrMessages, isRowVisible);
}

/** `window` widened to draw rows `first` to `last`, or null when that would draw more than `max` rows. */
export function holdRows(
  bounds: TranscriptWindowBounds,
  total: number,
  span: { first: number; last: number },
  max?: number,
): TranscriptWindowBounds | null;
export function holdRows<T>(
  bounds: TranscriptWindowBounds,
  messages: readonly T[],
  span: { first: number; last: number },
  max?: number,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds | null;
export function holdRows<T>(
  { start, end }: TranscriptWindowBounds,
  totalOrMessages: number | readonly T[],
  { first, last }: { first: number; last: number },
  max = SELECTION_HOLD_MAX,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds | null {
  const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
  const from = Math.max(0, Math.min(start, first));
  const to = Math.min(total, Math.max(end ?? total, last + 1));
  if (typeof totalOrMessages !== "number" && isRowVisible) {
    const visibleSpan = countVisible(totalOrMessages, from, to, isRowVisible);
    const rawLimit = Number.isFinite(max) ? Math.max(TRANSCRIPT_RAW_WINDOW_MAX * 2, max) : Infinity;
    if (visibleSpan > max || to - from > rawLimit) return null;
  } else if (to - from > max) {
    return null;
  }
  return { start: from, end: end === null || to >= total ? null : to };
}

/** The window that puts a remembered row back inside a capped window. */
export function restoreWindow(total: number, rowIndex: number, rememberedStart: number | undefined): TranscriptWindowBounds;
export function restoreWindow<T>(messages: readonly T[], rowIndex: number, rememberedStart: number | undefined, isRowVisible?: RowVisibility<T>): TranscriptWindowBounds;
export function restoreWindow<T>(
  totalOrMessages: number | readonly T[],
  rowIndex: number,
  rememberedStart: number | undefined,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowBounds {
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    const total = typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length;
    const start = Math.max(0, rowIndex - TRANSCRIPT_WINDOW_SIZE, Math.min(rowIndex, rememberedStart ?? rowIndex, tailWindowStart(total)));
    return capWindowEnd({ start, end: null }, total);
  }
  const minStart = stepStartBack(totalOrMessages, rowIndex, TRANSCRIPT_WINDOW_SIZE, isRowVisible);
  const tail = tailWindowStart(totalOrMessages, TRANSCRIPT_WINDOW_SIZE, isRowVisible);
  const start = Math.max(0, minStart, Math.min(rowIndex, rememberedStart ?? rowIndex, tail));
  return capWindowEnd({ start, end: null }, totalOrMessages, isRowVisible);
}

export function focusWindowRange(total: number, targetIndex: number, size?: number): TranscriptWindowRange;
export function focusWindowRange<T>(messages: readonly T[], targetIndex: number, size?: number, isRowVisible?: RowVisibility<T>): TranscriptWindowRange;
export function focusWindowRange<T>(
  totalOrMessages: number | readonly T[],
  targetIndex: number,
  size: number = TRANSCRIPT_WINDOW_SIZE,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindowRange {
  const safeTotal = Math.max(0, typeof totalOrMessages === "number" ? totalOrMessages : totalOrMessages.length);
  const safeSize = Math.max(1, size);
  const target = Math.max(0, Math.min(targetIndex, Math.max(0, safeTotal - 1)));
  if (typeof totalOrMessages === "number" || !isRowVisible) {
    const start = Math.max(0, Math.min(target - Math.floor(safeSize / 2), Math.max(0, safeTotal - safeSize)));
    return { start, end: Math.min(safeTotal, start + safeSize) };
  }
  if (safeTotal === 0) return { start: 0, end: 0 };
  const half = Math.floor(safeSize / 2);
  let start = stepStartBack(totalOrMessages, target, half, isRowVisible);
  let end = stepEndForward(totalOrMessages, start, safeSize, isRowVisible);
  if (end <= target) end = Math.min(safeTotal, target + 1);
  if (end === safeTotal) {
    start = Math.min(start, stepStartBack(totalOrMessages, safeTotal, safeSize, isRowVisible));
  }
  return { start, end };
}

export function resolveTranscriptWindow<T>(
  messages: readonly T[],
  startIndex: number,
  size: number = TRANSCRIPT_WINDOW_SIZE,
  endIndex: number | null = null,
  isRowVisible?: RowVisibility<T>,
): TranscriptWindow<T> {
  const requestedEnd = endIndex === null ? messages.length : Math.max(0, Math.min(messages.length, endIndex));
  const invalidFiniteWindow = endIndex !== null && startIndex >= requestedEnd;
  const start =
    startIndex >= messages.length || invalidFiniteWindow
      ? tailWindowStart(messages, size, isRowVisible)
      : Math.max(0, startIndex);
  const end = invalidFiniteWindow ? messages.length : Math.max(start, requestedEnd);
  return {
    visible: messages.slice(start, end),
    hiddenCount: countVisible(messages, 0, start, isRowVisible),
    laterCount: countVisible(messages, end, messages.length, isRowVisible),
    startIndex: start,
    endIndex: end,
  };
}

/** The window's rows, with the newest card that `rests` on put back on top when the window has left it behind: work rests
 * on that card until the person answers it, so its answer and its Not now stay on screen however long the chat grows. */
export function withRestingCard<T>(messages: readonly T[], visible: T[], startIndex: number, rests?: (row: T) => boolean): T[] {
  const index = rests ? messages.findLastIndex(rests) : -1;
  return index >= 0 && index < startIndex ? [messages[index]!, ...visible] : visible;
}
