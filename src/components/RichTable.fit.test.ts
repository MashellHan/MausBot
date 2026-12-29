// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { describe, expect, it, vi } from "vitest";
import { RichTable } from "./RichTable";
import { ChatMarkdown } from "./ChatMarkdown";
import { ReplyBlocks } from "./ReplyBlocks";
import {
  balancedColumnWidths,
  CHAR_PX,
  COLUMN_MAX_CHARS,
  COLUMN_MIN_CHARS,
  columnMinimums,
  displayWidth,
  fitsColumns,
  horizontalOverflow,
  overflowFadeMask,
} from "@/lib/table-fit";
import { formattedReplyWidth } from "@/lib/formatted-reply";

// Simple mode draws its own plain table; this pins the Advanced table's fitting.
vi.mock("@/lib/interface-mode", async (original) => ({ ...(await original<typeof import("@/lib/interface-mode")>()), useAdvancedMode: () => true, readAdvancedMode: () => true }));

const header = ["App", "Stars", "License", "Target user", "Strength", "Weakness", "Verdict"];
const row = ["OpenHands (ex-OpenDevin)", "~85k", "MIT", "Developers who want an autonomous coder",
  "Runs real software tasks end to end", "Needs a strong model and a sandbox", "Best open coding agent today"];
const markdown = [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...Array.from({ length: 10 }, () => `| ${row.join(" | ")} |`)].join("\n");

function parse(html: string): Document {
  return new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, "text/html");
}

describe("a table in a reply", () => {
  it("fits every column to the message: auto layout, wrapped cells, no fixed widths and no inner scroll box", () => {
    const doc = parse(renderToStaticMarkup(createElement(ChatMarkdown, { text: markdown })));
    const table = doc.querySelector("table")!;
    expect(table.className).toContain("table-auto");
    expect(table.className).toContain("w-full");
    expect(table.getAttribute("style")).toBeNull();
    expect(doc.querySelector("colgroup")).toBeNull();
    const viewport = doc.querySelector<HTMLElement>("[role=region]")!;
    expect(viewport.dataset.fit).toBe("true");
    expect(viewport.getAttribute("style") ?? "").not.toContain("max-height");
    expect(doc.querySelectorAll("th")).toHaveLength(7);
    const floors = [...doc.querySelectorAll<HTMLElement>("th > div")].map((cell) => Number.parseFloat(cell.style.minWidth));
    expect(floors).toEqual(columnMinimums(header, [row]));
    expect(floors.reduce((sum, width) => sum + width, 0) + 7 * 24).toBeLessThan(704);
    for (const cell of doc.querySelectorAll("td > div")) expect(cell.className).toContain("[overflow-wrap:anywhere]");
    const surface = doc.querySelector(".rich-table")!;
    expect(surface.className).toContain("w-fit");
    expect(surface.className).toContain("min-w-[min(100%,var(--chat-prose-max))]");
    expect(surface.parentElement!.className).toBe("chat-table");
  });

  it("keeps fixed columns and a scroll box for a very long table, whose rows are drawn as they scroll", () => {
    const doc = parse(renderToStaticMarkup(createElement(RichTable, {
      columns: header.map((text) => ({ text })), rows: Array.from({ length: 500 }, () => row.map((text) => ({ text }))),
    })));
    expect(doc.querySelector("table")!.className).toContain("table-fixed");
    expect(doc.querySelectorAll("col")).toHaveLength(7);
    expect(doc.querySelector<HTMLElement>("[role=region]")!.style.maxHeight).toBe("400px");
    expect(fitsColumns({ wrap: true, virtual: false })).toBe(true);
    expect(fitsColumns({ wrap: false, virtual: false })).toBe(false);
    expect(fitsColumns({ wrap: true, virtual: true })).toBe(false);
  });

  it("keeps roomy columns and scrolls sideways, with no inner scroll box, when even the narrowest columns cannot fit", () => {
    const minimums = columnMinimums(header, [row]);
    const needed = minimums.reduce((sum, width) => sum + width + 24, 0);
    expect(fitsColumns({ wrap: true, virtual: false, minimums, available: needed })).toBe(true);
    expect(fitsColumns({ wrap: true, virtual: false, minimums, available: needed - 1 })).toBe(false);
    const reports: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: (entries: ResizeObserverEntry[]) => void) { reports.push(callback); } observe() {} disconnect() {} });
    const width = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const rect = new DOMRect();
      if (this.getAttribute("role") === "region") rect.width = 300;
      return rect;
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(RichTable, { columns: header.map((text) => ({ text })), rows: Array.from({ length: 10 }, () => row.map((text) => ({ text }))) })));
      expect(host.querySelector("table")!.className).toContain("table-auto");
      flushSync(() => { for (const report of reports) report([]); });
      const viewport = host.querySelector<HTMLElement>("[role=region]")!;
      expect(host.querySelector("table")!.className).toContain("table-fixed");
      expect(host.querySelectorAll("col")).toHaveLength(7);
      expect(viewport.dataset.fit).toBeUndefined();
      expect(viewport.style.maxHeight).toBe("");
    } finally {
      root.unmount();
      width.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("measures a width a scrollbar cannot change, so a table near the fit boundary cannot oscillate", () => {
    const reports: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: (entries: ResizeObserverEntry[]) => void) { reports.push(callback); } observe() {} disconnect() {} });
    // A classic scrollbar shrinks clientWidth the moment `fit` goes false, and the old measurement read clientWidth,
    // so a table whose narrowest columns sat between the two widths flipped fit every pass and jittered the view.
    const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "region" ? 283 : 0;
    });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const box = new DOMRect();
      if (this.getAttribute("role") === "region") box.width = 300;
      return box;
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(RichTable, { columns: header.map((text) => ({ text })), rows: Array.from({ length: 10 }, () => row.map((text) => ({ text }))) })));
      const classes = () => host.querySelector("table")!.className;
      expect(classes()).toContain("table-auto");
      flushSync(() => { for (const report of reports) report([]); });
      expect(classes()).toContain("table-fixed");
      for (let pass = 0; pass < 5; pass++) {
        flushSync(() => { for (const report of reports) report([]); });
        expect(classes()).toContain("table-fixed");
        expect(host.querySelector<HTMLElement>("[role=region]")!.dataset.fit).toBeUndefined();
      }
      expect(clientWidth).not.toHaveBeenCalled();
    } finally {
      root.unmount();
      clientWidth.mockRestore();
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("floors a column at its longest word, within bounds", () => {
    expect(columnMinimums(["ID", "Notes"], [["7", "a"], ["12", "Extraordinarily-long-identifier here"]])).toEqual([
      COLUMN_MIN_CHARS * CHAR_PX, COLUMN_MAX_CHARS * CHAR_PX,
    ]);
    expect(columnMinimums(["Verdict"], [["Best open coding agent"]])).toEqual([Math.round(7 * CHAR_PX)]);
  });

  it("gives a reply with a table the message's full width and runs its prose to the same edge as the table", () => {
    expect(formattedReplyWidth(markdown)).toContain("max-w-[var(--chat-card-pct)]");
    expect(formattedReplyWidth(markdown)).toContain("chat-wide");
    expect(formattedReplyWidth("- one\n- two")).toBe("w-full max-w-[min(var(--chat-prose-max),var(--chat-card-pct))]");
    const css = readFileSync(join(process.cwd(), "src/styles.css"), "utf8");
    expect(css).toMatch(/\.chat-wide \.chat-md \{\s*width: fit-content;\s*min-width: min\(100%, var\(--chat-prose-max\)\);\s*max-width: 100%;/);
    expect(css).toMatch(/\.chat-wide \.chat-md > :not\(\.chat-table\) \{\s*max-width: var\(--chat-prose-max\);\s*min-width: 100%;/);
  });

  it("lets Simple mode's prose widen the bubble only to the reading width, then fill the width its tables gave it", () => {
    const doc = parse(renderToStaticMarkup(createElement(ReplyBlocks, {
      blocks: [{ kind: "prose", text: "Before", start: 0 }, { kind: "table", text: markdown, start: 8 }, { kind: "prose", text: "After", start: 10 + markdown.length }],
      citation: { messageId: "m1", ownerType: "bot", ownerId: "b1", threadId: "t1" },
      render: (text: string) => text,
    })));
    expect(doc.querySelector("[data-reply-bubble]")!.className).toContain("w-fit");
    const prose = [...doc.querySelectorAll("[data-reply-prose]")];
    expect(prose).toHaveLength(2);
    for (const block of prose) expect(block.className).toBe("min-w-full max-w-[var(--chat-bubble-max)]");
    expect(doc.querySelector("[data-reply-table]")!.className).toBe("min-w-0");
  });

  it("counts CJK, fullwidth and emoji at double display width and balances fixed column widths without bloating short columns", () => {
    expect(displayWidth("ID")).toBe(2);
    expect(displayWidth("状态")).toBe(4);
    expect(displayWidth("中文🚀A")).toBe(7);
    expect(columnMinimums(["状态", "模块说明"], [["正常", "核心任务调度"], ["异常", "日志收集"]])).toEqual([
      Math.round(4 * CHAR_PX),
      Math.round(12 * CHAR_PX),
    ]);

    const columns = [{ text: "#" }, { text: "状态" }, { text: "详细说明" }, { text: "固定列", width: 110 }];
    const sampleRows = [
      ["1", "正常", "在窄屏侧栏或移动端下对长文本描述列按显示宽度均衡分配空间", "v1"],
      ["2", "异常", "短编号和状态列不应被强制拉宽到一百四十像素浪费横向视口", "v2"],
    ];
    const unconstrained = balancedColumnWidths(columns, sampleRows, null);
    expect(unconstrained[3]).toBe(110);
    expect(unconstrained[0]).toBeLessThan(100);
    expect(unconstrained[1]).toBeLessThan(100);
    expect(unconstrained[2]).toBeGreaterThan(unconstrained[0]! * 2);

    const compressed = balancedColumnWidths(columns, sampleRows, 420);
    expect(compressed[3]).toBe(110);
    expect(compressed.reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(422);
    expect(compressed[2]).toBeGreaterThan(compressed[0]!);

    const tight = balancedColumnWidths(columns, sampleRows, 200);
    expect(tight[3]).toBe(110);
    expect(tight[0]).toBeLessThan(100);
    expect(tight[2]).toBeGreaterThan(tight[0]!);
  });

  it("tracks dynamic left/right edge-fade across horizontal scroll, RTL, and container widen reflow without reading clientWidth", () => {
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: false, right: true });
    expect(horizontalOverflow({ scrollLeft: 120, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: true });
    expect(horizontalOverflow({ scrollLeft: 500, scrollWidth: 800, viewportWidth: 300 })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 300, viewportWidth: 300 })).toEqual({ left: false, right: false });
    expect(horizontalOverflow({ scrollLeft: 0, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: false });
    expect(horizontalOverflow({ scrollLeft: -150, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: true, right: true });
    expect(horizontalOverflow({ scrollLeft: -500, scrollWidth: 800, viewportWidth: 300, direction: "rtl" })).toEqual({ left: false, right: true });

    const reports: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal("ResizeObserver", class { constructor(callback: (entries: ResizeObserverEntry[]) => void) { reports.push(callback); } observe() {} disconnect() {} });
    let boxWidth = 300;
    let fakeScrollWidth = 900;
    let fakeScrollLeft = 0;
    const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(280);
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const box = new DOMRect();
      if (this.getAttribute("role") === "region") box.width = boxWidth;
      return box;
    });
    const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "region" ? fakeScrollWidth : 0;
    });
    const scrollLeft = vi.spyOn(HTMLElement.prototype, "scrollLeft", "get").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "region" ? fakeScrollLeft : 0;
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      flushSync(() => root.render(createElement(RichTable, {
        columns: header.map((text) => ({ text })),
        rows: Array.from({ length: 10 }, () => row.map((text) => ({ text }))),
      })));
      const viewport = host.querySelector<HTMLElement>("[role=region]")!;
      const triggerResize = () => flushSync(() => { for (const report of reports) report([]); });

      // Narrow pane: initial scrollLeft=0 fades only right edge
      triggerResize();
      expect(viewport.dataset.fit).toBeUndefined();
      expect(viewport.dataset.overflowLeft).toBeUndefined();
      expect(viewport.dataset.overflowRight).toBe("true");
      expect(viewport.style.maskImage).toBe(overflowFadeMask({ left: false, right: true }));

      // Mid-scroll: fades both left and right edges
      fakeScrollLeft = 200;
      flushSync(() => { viewport.dispatchEvent(new Event("scroll")); });
      expect(viewport.dataset.overflowLeft).toBe("true");
      expect(viewport.dataset.overflowRight).toBe("true");
      expect(viewport.style.maskImage).toBe(overflowFadeMask({ left: true, right: true }));

      // Scrolled to far right: right edge fade clears so the last column is never obscured
      fakeScrollLeft = Math.max(fakeScrollWidth, Number.parseFloat(host.querySelector("table")!.style.minWidth || "0")) - boxWidth;
      flushSync(() => { viewport.dispatchEvent(new Event("scroll")); });
      expect(viewport.dataset.overflowLeft).toBe("true");
      expect(viewport.dataset.overflowRight).toBeUndefined();
      expect(viewport.style.maskImage).toBe(overflowFadeMask({ left: true, right: false }));

      // Widening container reflows back to fit mode and clears all edge fades
      boxWidth = 960;
      fakeScrollWidth = 960;
      fakeScrollLeft = 0;
      triggerResize();
      expect(viewport.dataset.fit).toBe("true");
      expect(viewport.dataset.overflowLeft).toBeUndefined();
      expect(viewport.dataset.overflowRight).toBeUndefined();
      expect(viewport.style.maskImage).toBe("");
      expect(clientWidth).not.toHaveBeenCalled();
    } finally {
      root.unmount();
      clientWidth.mockRestore();
      rect.mockRestore();
      scrollWidth.mockRestore();
      scrollLeft.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
