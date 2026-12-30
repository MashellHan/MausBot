import { describe, expect, it } from "vitest";
import {
  balancedColumnWidths,
  CELL_PADDING_PX,
  CHAR_PX,
  COLUMN_MAX_CHARS,
  COLUMN_MIN_CHARS,
  columnMinimums,
  displayWidth,
  fitsColumns,
  horizontalOverflow,
  overflowFadeMask,
} from "./table-fit";

describe("displayWidth", () => {
  it("counts ASCII as 1 unit and empty strings as 0", () => {
    expect(displayWidth("")).toBe(0);
    expect(displayWidth("ID")).toBe(2);
    expect(displayWidth("Status 200!")).toBe(11);
  });

  it("counts CJK, Hangul, fullwidth forms, CJK Ext-B and emoji surrogate pairs as 2 units", () => {
    expect(displayWidth("状态")).toBe(4);
    expect(displayWidth("한글")).toBe(4);
    expect(displayWidth("ＡＢ１")).toBe(6);
    expect(displayWidth("𠀀")).toBe(2);
    expect(displayWidth("🚀")).toBe(2);
    expect(displayWidth("中文🚀A")).toBe(7);
  });

  it("ignores combining diacritics, ZWJ, and variation selectors", () => {
    expect(displayWidth("e\u0301")).toBe(1);
    expect(displayWidth("🚀\uFE0F")).toBe(2);
    expect(displayWidth("👩\u200D💻")).toBe(4);
    expect(displayWidth("A\u{E0100}B")).toBe(2);
  });
});

describe("columnMinimums", () => {
  it("clamps column floors between COLUMN_MIN_CHARS and COLUMN_MAX_CHARS using display width", () => {
    expect(columnMinimums(
      ["#", "状态", "Notes"],
      [["1", "正常", "supercalifragilisticexpialidocious"]],
    )).toEqual([
      Math.round(COLUMN_MIN_CHARS * CHAR_PX),
      Math.round(4 * CHAR_PX),
      Math.round(COLUMN_MAX_CHARS * CHAR_PX),
    ]);
  });

  it("measures CJK tokens at double width and splits across whitespace", () => {
    expect(columnMinimums(["标题"], [["短词 较长中文词组"]])).toEqual([
      Math.round(COLUMN_MAX_CHARS * CHAR_PX),
    ]);
    expect(columnMinimums(["Col"], [["   alpha\t\nbeta   "]])).toEqual([
      Math.round(5 * CHAR_PX),
    ]);
  });

  it("handles empty tables, ragged rows, and caps row sampling at 100 rows", () => {
    expect(columnMinimums([], [])).toEqual([]);
    expect(columnMinimums(["A", "B"], [["short"]])).toEqual([
      Math.round(5 * CHAR_PX),
      Math.round(COLUMN_MIN_CHARS * CHAR_PX),
    ]);

    const rows = Array.from({ length: 105 }, (_, index) => [
      index < 100 ? "ok" : "extraordinarily-long-word-after-sample-cap",
    ]);
    expect(columnMinimums(["ID"], rows)).toEqual([Math.round(COLUMN_MIN_CHARS * CHAR_PX)]);
  });
});

describe("fitsColumns", () => {
  it("requires wrap=true and virtual=false", () => {
    expect(fitsColumns({ wrap: false, virtual: false, minimums: [30], available: 500 })).toBe(false);
    expect(fitsColumns({ wrap: true, virtual: true, minimums: [30], available: 500 })).toBe(false);
    expect(fitsColumns({ wrap: true, virtual: false, minimums: [30], available: null })).toBe(true);
  });

  it("compares total minimum widths plus per-column CELL_PADDING_PX against available width", () => {
    const minimums = [30, 60, 45];
    const exact = minimums.reduce((sum, width) => sum + width + CELL_PADDING_PX, 0);
    expect(fitsColumns({ wrap: true, virtual: false, minimums, available: exact })).toBe(true);
    expect(fitsColumns({ wrap: true, virtual: false, minimums, available: exact - 1 })).toBe(false);
    expect(fitsColumns({ wrap: true, virtual: false, minimums: [], available: 0 })).toBe(true);
  });
});

describe("balancedColumnWidths", () => {
  it("keeps compact columns tight while allocating proportionally more room to wide prose columns", () => {
    const columns = [{ text: "#" }, { text: "状态" }, { text: "详细说明" }];
    const rows = [
      ["1", "正常", "在窄屏侧栏或移动端下按显示宽度对长文本描述列做均衡分配"],
      ["2", "异常", "短编号和状态列不应占用一百四十像素浪费视口"],
    ];
    const widths = balancedColumnWidths(columns, rows, null);
    expect(widths[0]).toBeLessThan(100);
    expect(widths[1]).toBeLessThan(100);
    expect(widths[2]).toBeGreaterThan(widths[0]! * 2);
    expect(widths[2]).toBeLessThanOrEqual(360);
  });

  it("preserves positive finite explicit column widths and falls back on invalid width values", () => {
    const columns = [
      { text: "Fixed", width: 115.6 },
      { text: "Zero", width: 0 },
      { text: "Negative", width: -40 },
      { text: "NaN", width: Number.NaN },
      { text: "Inf", width: Number.POSITIVE_INFINITY },
    ];
    const rows = [["x", "a", "b", "c", "d"]];
    const widths = balancedColumnWidths(columns, rows, null);
    expect(widths[0]).toBe(116);
    for (const width of widths.slice(1)) {
      expect(Number.isFinite(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(72);
    }
  });

  it("compresses only flexible surplus on narrow viewports and clamps to column floors when available <= totalMin", () => {
    const columns = [
      { text: "ID" },
      { text: "Summary" },
      { text: "Pinned", width: 120 },
    ];
    const rows = [
      ["1", "Long detailed operational description that needs plenty of horizontal space to stay readable", "v1"],
      ["2", "Another lengthy description column entry with sustained prose length", "v2"],
    ];
    const natural = balancedColumnWidths(columns, rows, null);
    const totalNatural = natural.reduce((sum, width) => sum + width, 0);

    expect(balancedColumnWidths(columns, rows, totalNatural + 50)).toEqual(natural);

    const midAvailable = totalNatural - 100;
    const compressed = balancedColumnWidths(columns, rows, midAvailable);
    expect(compressed[2]).toBe(120);
    expect(compressed[1]).toBeLessThan(natural[1]!);
    expect(compressed.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(midAvailable + 2);

    const floored = balancedColumnWidths(columns, rows, 120);
    expect(floored[2]).toBe(120);
    expect(floored[0]).toBeLessThanOrEqual(compressed[0]!);
    expect(floored[1]).toBeLessThanOrEqual(compressed[1]!);
    expect(balancedColumnWidths(columns, rows, 0)).toEqual(natural);
    expect(balancedColumnWidths(columns, rows, Number.NaN)).toEqual(natural);
  });

  it("handles empty inputs, ragged rows, and caps sampling at 100 rows", () => {
    expect(balancedColumnWidths([], [], 400)).toEqual([]);
    expect(balancedColumnWidths([{ text: "A" }, { text: "B" }], [], null)).toEqual([72, 72]);

    const ragged = balancedColumnWidths([{ text: "A" }, { text: "B" }], [["only-first"]]);
    expect(ragged).toHaveLength(2);
    expect(ragged[1]).toBe(72);

    const rows = Array.from({ length: 120 }, (_, index) => [
      index < 100 ? "ok" : "x".repeat(80),
    ]);
    expect(balancedColumnWidths([{ text: "Tag" }], rows, null)).toEqual([72]);
  });
});

describe("horizontalOverflow", () => {
  it("reports left/right scroll availability across LTR positions and epsilon boundaries", () => {
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: 1, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: 2, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: true });
    expect(horizontalOverflow({ scrollLeft: 499, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: 500, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: 600, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 301, viewportWidth: 300 })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 301, viewportWidth: 300, epsilon: 0 })).toEqual({ left: false, right: true });
  });

  it("handles both negative and positive RTL scrollLeft conventions", () => {
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: -200, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: true });
    expect(horizontalOverflow({ scrollLeft: -500, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: 200, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: true });
    expect(horizontalOverflow({ scrollLeft: 500, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: false });
  });

  it("safely handles non-positive viewports and non-finite inputs", () => {
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 0 })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: -10 })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: Number.NaN, viewportWidth: 300 })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: Number.POSITIVE_INFINITY })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: Number.NaN, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: Number.POSITIVE_INFINITY, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300, epsilon: Number.NaN })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300, epsilon: -5 })).toEqual({ left: false, right: true });
  });
});

describe("overflowFadeMask", () => {
  it("returns matching edge gradients for all four overflow states", () => {
    expect(overflowFadeMask({ left: false, right: false })).toBeUndefined();
    expect(overflowFadeMask({ left: true, right: false })).toBe("linear-gradient(90deg,transparent,#000 32px,#000)");
    expect(overflowFadeMask({ left: false, right: true })).toBe("linear-gradient(90deg,#000 calc(100% - 32px),transparent)");
    expect(overflowFadeMask({ left: true, right: true })).toBe(
      "linear-gradient(90deg,transparent,#000 32px,#000 calc(100% - 32px),transparent)",
    );
  });
});
