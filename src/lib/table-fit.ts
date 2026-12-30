/** Bounds for a column's narrowest width, in characters of the table's 14px text, and the width of one. */
export const COLUMN_MIN_CHARS = 4;
export const COLUMN_MAX_CHARS = 12;
export const CHAR_PX = 7.5;
const SAMPLE_ROWS = 100;
const FIXED_MIN_PX = 72;
const FIXED_MAX_PX = 360;
const FIXED_PADDING_PX = 40;
const FIXED_SAMPLE_UNITS = 48;
const EDGE_FADE_PX = 32;

function isWideCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  );
}

function isZeroWidthCodePoint(code: number): boolean {
  return (
    code === 0x200d ||
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

/** Approximate display width in 14px ASCII-character units: CJK, fullwidth forms and emoji count as 2. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (isZeroWidthCodePoint(code)) continue;
    width += isWideCodePoint(code) ? 2 : 1;
  }
  return width;
}

/** How narrow each column may get before its words break: its longest word, kept within bounds, in px. The browser
 * gives every column at least this and shares the rest of the row by how much each column has to say. */
export function columnMinimums(header: readonly string[], rows: readonly (readonly string[])[]): number[] {
  return header.map((title, index) => {
    let longest = 0;
    for (const text of [title, ...rows.slice(0, SAMPLE_ROWS).map((row) => row[index] ?? "")]) {
      for (const word of text.split(/\s+/)) longest = Math.max(longest, displayWidth(word));
    }
    return Math.round(Math.min(COLUMN_MAX_CHARS, Math.max(COLUMN_MIN_CHARS, longest)) * CHAR_PX);
  });
}

/** A cell's left and right padding (px-3). */
export const CELL_PADDING_PX = 24;

/** A table that wraps and is short enough to draw whole fits its columns to the message when their narrowest widths
 * fit the room it has (`available`, unknown before the first measure). Otherwise it keeps roomy fixed columns and
 * scrolls sideways, which on a phone beats rows squeezed tall; a very long one keeps fixed columns so rows keep their
 * widths as they scroll in and out. */
export function fitsColumns({ wrap, virtual, minimums = [], available = null }: {
  wrap: boolean; virtual: boolean; minimums?: readonly number[]; available?: number | null;
}): boolean {
  if (!wrap || virtual) return false;
  return available === null || minimums.reduce((sum, width) => sum + width + CELL_PADDING_PX, 0) <= available;
}

export interface BalancedColumnInput {
  text: string;
  width?: number;
}

/** Balanced fixed-layout column widths in px: compact columns (IDs, status codes) stay tight while wide prose columns
 * take proportionally more room, explicit `column.width` values stay untouched, and narrow viewports compress only the
 * flexible surplus down to each column's readable floor before horizontal scroll takes over. */
export function balancedColumnWidths(
  columns: readonly BalancedColumnInput[],
  rows: readonly (readonly string[])[],
  available: number | null = null,
): number[] {
  const sample = rows.slice(0, SAMPLE_ROWS);
  const metrics = columns.map((column, index) => {
    if (typeof column.width === "number" && Number.isFinite(column.width) && column.width > 0) {
      const explicit = Math.round(column.width);
      return { explicit: true, min: explicit, natural: explicit };
    }
    const titleUnits = displayWidth(column.text.trim());
    let longestWord = 0;
    let maxUnits = titleUnits;
    let totalUnits = 0;
    let nonempty = 0;
    for (const word of column.text.split(/\s+/)) longestWord = Math.max(longestWord, displayWidth(word));
    for (const row of sample) {
      const raw = (row[index] ?? "").trim();
      if (!raw) continue;
      nonempty += 1;
      const units = Math.min(FIXED_SAMPLE_UNITS, displayWidth(raw));
      maxUnits = Math.max(maxUnits, units);
      totalUnits += units;
      for (const word of raw.split(/\s+/)) longestWord = Math.max(longestWord, displayWidth(word));
    }
    const avgUnits = nonempty > 0 ? totalUnits / nonempty : titleUnits;
    const weightedUnits = Math.max(titleUnits, Math.round(avgUnits * 0.65 + maxUnits * 0.35));
    const minUnits = Math.min(COLUMN_MAX_CHARS, Math.max(COLUMN_MIN_CHARS, titleUnits, longestWord));
    const min = Math.round(Math.max(FIXED_MIN_PX, minUnits * CHAR_PX + FIXED_PADDING_PX));
    const natural = Math.round(Math.min(FIXED_MAX_PX, Math.max(min, weightedUnits * CHAR_PX + FIXED_PADDING_PX)));
    return { explicit: false, min, natural };
  });

  const widths = metrics.map((metric) => metric.natural);
  if (available === null || !Number.isFinite(available) || available <= 0) return widths;

  const totalNatural = widths.reduce((sum, width) => sum + width, 0);
  if (totalNatural <= available) return widths;

  const totalMin = metrics.reduce((sum, metric) => sum + metric.min, 0);
  if (totalMin >= available) return metrics.map((metric) => metric.min);

  const surplusTotal = metrics.reduce((sum, metric) => sum + (metric.explicit ? 0 : metric.natural - metric.min), 0);
  if (surplusTotal <= 0) return widths;
  const retain = Math.max(0, available - totalMin) / surplusTotal;
  return metrics.map((metric) =>
    metric.explicit ? metric.min : Math.round(metric.min + (metric.natural - metric.min) * retain),
  );
}

export interface HorizontalOverflow {
  left: boolean;
  right: boolean;
}

/** Computes which physical edges still have horizontally scrollable content, handling LTR and RTL scrollLeft conventions. */
export function horizontalOverflow({
  scrollLeft,
  scrollWidth,
  viewportWidth,
  direction = "ltr",
  epsilon = 1,
}: {
  scrollLeft: number;
  scrollWidth: number;
  viewportWidth: number;
  direction?: "ltr" | "rtl";
  epsilon?: number;
}): HorizontalOverflow {
  if (!Number.isFinite(scrollWidth) || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return { left: false, right: false };
  }
  const tolerance = Number.isFinite(epsilon) && epsilon >= 0 ? epsilon : 1;
  const maxScroll = scrollWidth - viewportWidth;
  if (maxScroll <= tolerance) return { left: false, right: false };
  const offset = Number.isFinite(scrollLeft) ? scrollLeft : 0;
  if (direction === "rtl") {
    // Modern browsers use negative scrollLeft in RTL (0 at the right edge down to -maxScroll at the left edge);
    // positive scrollLeft covers implementations that report offset from the physical left edge.
    const offsetFromRight = offset <= 0 ? Math.min(maxScroll, Math.max(0, -offset)) : Math.min(maxScroll, Math.max(0, maxScroll - offset));
    return {
      left: maxScroll - offsetFromRight > tolerance,
      right: offsetFromRight > tolerance,
    };
  }
  const clamped = Math.min(maxScroll, Math.max(0, offset));
  return {
    left: clamped > tolerance,
    right: maxScroll - clamped > tolerance,
  };
}

/** CSS mask-image gradient that fades only the edges where more columns remain off-screen. */
export function overflowFadeMask({ left, right }: HorizontalOverflow): string | undefined {
  if (left && right) {
    return `linear-gradient(90deg,transparent,#000 ${EDGE_FADE_PX}px,#000 calc(100% - ${EDGE_FADE_PX}px),transparent)`;
  }
  if (left) return `linear-gradient(90deg,transparent,#000 ${EDGE_FADE_PX}px,#000)`;
  if (right) return `linear-gradient(90deg,#000 calc(100% - ${EDGE_FADE_PX}px),transparent)`;
  return undefined;
}
