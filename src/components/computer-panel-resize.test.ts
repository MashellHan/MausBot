// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAT_MIN_WIDTH, PANEL_DEFAULT_WIDTH, PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, computerPanelMaxWidth, useComputerPanelResize } from "./computer-panel-resize";
import { PanelLeftResizeHandle } from "./PanelLeftResizeHandle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let width = 0;

function Panel() {
  const { panelWidth, separatorRef, onSeparatorKeyDown } = useComputerPanelResize();
  width = panelWidth;
  return createElement("aside", null, createElement("div", { ref: separatorRef, role: "separator", tabIndex: 0, onKeyDown: onSeparatorKeyDown }));
}

const press = (key: string) => act(() => {
  host.querySelector("[role=separator]")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
});

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("innerWidth", 2560);
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the computer panel's resize edge", () => {
  it("opens at the unchanged default despite an older narrow width and reaches the new maximum", () => {
    localStorage.setItem("omb-computer-panel-width", "400");
    act(() => root.render(createElement(Panel)));
    expect(width).toBe(PANEL_DEFAULT_WIDTH);
    for (let step = PANEL_DEFAULT_WIDTH; step < PANEL_MAX_WIDTH; step += 40) press("ArrowLeft");
    expect(width).toBe(PANEL_MAX_WIDTH);
    press("ArrowRight");
    expect(width).toBe(PANEL_MAX_WIDTH - 40);
    press("ArrowLeft");
    expect(width).toBe(PANEL_MAX_WIDTH);
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(Panel)));
    expect(width).toBe(PANEL_DEFAULT_WIDTH);
    expect(localStorage.getItem("omb-computer-panel-width")).toBe("400");
  });

  it("opens at the same default with no saved width and keeps an inline chat edge", () => {
    act(() => root.render(createElement(Panel)));
    expect(width).toBe(PANEL_DEFAULT_WIDTH);
    expect(computerPanelMaxWidth(1536)).toBe(PANEL_DEFAULT_WIDTH);
    expect(computerPanelMaxWidth(1920)).toBe(1344);
    expect(computerPanelMaxWidth(2560)).toBe(PANEL_MAX_WIDTH);
    expect(computerPanelMaxWidth(320)).toBe(320);
  });

  it("uses the measured chat row to clamp a controlled panel and recover the original choice", async () => {
    let room = 1800;
    let measure: (() => void) | null = null;
    vi.stubGlobal("ResizeObserver", class {
      constructor(read: () => void) { measure = read; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      const panel = this.tagName === "ASIDE" ? this : this.parentElement?.querySelector<HTMLElement>(":scope > aside");
      const size = Number.parseFloat(panel?.style.width ?? "") || 0;
      return this.tagName === "MAIN" ? Math.max(0, room - size) : size;
    });
    function Row() {
      const { panelWidth, separatorRef } = useComputerPanelResize({ defaultWidth: 1152, width: 1152 });
      width = panelWidth;
      return createElement("div", null, createElement("main"), createElement("aside", { style: { width: panelWidth } },
        createElement("div", { ref: separatorRef, role: "separator" })));
    }
    await act(async () => root.render(createElement(Row)));
    expect(width).toBe(1152);
    room = 1000;
    // The browser reports both the row change and the resulting panel size change.
    act(() => measure?.());
    act(() => measure?.());
    expect(width).toBe(1000 - CHAT_MIN_WIDTH);
    room = 1800;
    act(() => measure?.());
    expect(width).toBe(1152);
    vi.restoreAllMocks();
  });

  it("supports a 1152px default while preserving pointer and keyboard resize", () => {
    function ControlledPanel({ initialWidth }: { initialWidth: number }) {
      const { panelWidth, separatorRef, onSeparatorKeyDown } = useComputerPanelResize({ defaultWidth: initialWidth });
      width = panelWidth;
      return createElement("aside", null, createElement("div", { ref: separatorRef, role: "separator", tabIndex: 0, onKeyDown: onSeparatorKeyDown }));
    }
    act(() => root.render(createElement(ControlledPanel, { initialWidth: 1152 })));
    expect(width).toBe(1152);
    press("ArrowLeft");
    expect(width).toBe(1192);
    press("ArrowRight");
    expect(width).toBe(1152);
  });

  it("renders a full-height cross-edge separator above sub-layers and shields iframes during pointer drag", () => {
    function DraggablePanel() {
      const { panelWidth, panelMaxWidth, resizing, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd } = useComputerPanelResize({ defaultWidth: 960 });
      width = panelWidth;
      return createElement(
        "aside",
        { style: { width: panelWidth } },
        createElement(PanelLeftResizeHandle, {
          separatorRef,
          minWidth: PANEL_MIN_WIDTH,
          maxWidth: panelMaxWidth,
          valueNow: separatorWidth ?? undefined,
          resizing,
          onKeyDown: onSeparatorKeyDown,
          onPointerDown: onResizeStart,
          onPointerMove: onResizeMove,
          onPointerUp: onResizeEnd,
          onPointerCancel: onResizeEnd,
        }),
      );
    }

    act(() => root.render(createElement(DraggablePanel)));
    const sep = host.querySelector<HTMLElement>('[role="separator"]')!;
    const classes = sep.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["inset-y-0", "-left-1.5", "z-30", "w-3", "touch-none", "cursor-col-resize", "max-md:hidden"]));
    expect(sep.getAttribute("data-panel-resize")).toBe("");
    expect(document.querySelector("[data-panel-resize-shield]")).toBeNull();

    // Non-primary button does not start a drag.
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2, pointerId: 1, clientX: 600 }));
    });
    expect(sep.getAttribute("data-panel-resize")).toBe("");
    expect(document.body.style.cursor).toBe("");

    // Primary button drag locks cursor/selection, mounts full-screen shield, and resizes width.
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 600 }));
    });
    expect(sep.getAttribute("data-panel-resize")).toBe("dragging");
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");
    expect(document.querySelector("[data-panel-resize-shield]")).not.toBeNull();

    act(() => {
      sep.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 520 }));
    });
    expect(width).toBe(1040);

    // pointerup restores global cursor/selection and removes shield.
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 520 }));
    });
    expect(sep.getAttribute("data-panel-resize")).toBe("");
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    expect(document.querySelector("[data-panel-resize-shield]")).toBeNull();

    // pointercancel restores cleanly.
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 520 }));
    });
    expect(document.querySelector("[data-panel-resize-shield]")).not.toBeNull();
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 2, clientX: 520 }));
    });
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    expect(document.querySelector("[data-panel-resize-shield]")).toBeNull();

    // Unmount mid-drag restores document.body cursor and userSelect.
    act(() => {
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 3, clientX: 520 }));
    });
    expect(document.body.style.cursor).toBe("col-resize");
    act(() => root.unmount());
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    root = createRoot(host);
  });

  it("releases the resize shield and cursor on lostpointercapture, window blur, Escape, released mouse move, shield click, or setPointerCapture failure", () => {
    function DraggablePanel() {
      const { panelWidth, panelMaxWidth, resizing, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd } = useComputerPanelResize({ defaultWidth: 960 });
      width = panelWidth;
      return createElement(
        "aside",
        { style: { width: panelWidth } },
        createElement(PanelLeftResizeHandle, {
          separatorRef,
          minWidth: PANEL_MIN_WIDTH,
          maxWidth: panelMaxWidth,
          valueNow: separatorWidth ?? undefined,
          resizing,
          onKeyDown: onSeparatorKeyDown,
          onPointerDown: onResizeStart,
          onPointerMove: onResizeMove,
          onPointerUp: onResizeEnd,
          onPointerCancel: onResizeEnd,
        }),
      );
    }

    act(() => root.render(createElement(DraggablePanel)));
    const sep = host.querySelector<HTMLElement>('[role="separator"]')!;
    const shield = () => document.querySelector<HTMLElement>("[data-panel-resize-shield]");
    const startDrag = (pointerId: number, clientX = 600) => {
      act(() => {
        sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", pointerId, clientX }));
      });
      expect(sep.getAttribute("data-panel-resize")).toBe("dragging");
      expect(shield()).not.toBeNull();
    };
    const expectIdle = () => {
      expect(sep.getAttribute("data-panel-resize")).toBe("");
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
      expect(shield()).toBeNull();
    };

    // lostpointercapture ends the drag even when pointerup never arrives.
    startDrag(10);
    act(() => {
      sep.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 10 }));
    });
    expectIdle();

    // Window blur ends the drag so switching apps never leaves the shield stuck.
    startDrag(11);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expectIdle();

    // Escape key aborts an active drag.
    startDrag(12);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expectIdle();

    // Mouse move with buttons === 0 (button released outside the window) ends the drag.
    startDrag(13);
    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", buttons: 0, pointerId: 13, clientX: 500 }));
    });
    expectIdle();

    // A stray pointerdown directly on the shield immediately clears it.
    startDrag(14);
    act(() => {
      shield()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", pointerId: 99, clientX: 100 }));
    });
    expectIdle();

    // Throwing setPointerCapture still allows the drag to recover cleanly via window pointerup.
    const spy = vi.spyOn(sep, "setPointerCapture").mockImplementation(() => {
      throw new DOMException("No active pointer", "NotFoundError");
    });
    startDrag(15);
    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", pointerId: 15, clientX: 540 }));
    });
    expectIdle();
    spy.mockRestore();
  });
});
