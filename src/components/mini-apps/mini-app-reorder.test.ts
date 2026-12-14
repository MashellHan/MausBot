// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MINI_APP_LONG_PRESS_MS,
  MINI_APP_MOUSE_DRAG_PX,
  applyMiniAppOrder,
  horizontalEdgeScrollDelta,
  miniAppDropTargetAtPoint,
  miniAppDropTargetAtPoint2D,
  reorderMiniAppByOffset,
  reorderMiniAppIds,
  useMiniAppLongPressReorder,
  withMiniAppMove,
} from "./mini-app-reorder";

describe("mini-app-reorder helpers", () => {
  it("reorders ids before or after a target and ignores no-op moves", () => {
    expect(reorderMiniAppIds(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(reorderMiniAppIds(["a", "b", "c"], "a", "c", "after")).toEqual(["b", "c", "a"]);
    expect(reorderMiniAppIds(["a", "b", "c"], "a", "b", "before")).toBeNull();
    expect(reorderMiniAppIds(["a", "b", "c"], "a", "a", "before")).toBeNull();
    expect(reorderMiniAppIds(["a", "b", "c"], "x", "a", "before")).toBeNull();
  });

  it("reorders by keyboard offset and applies saved order stably", () => {
    expect(reorderMiniAppByOffset(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(reorderMiniAppByOffset(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(reorderMiniAppByOffset(["a", "b", "c"], "a", -1)).toBeNull();
    expect(reorderMiniAppByOffset(["a", "b", "c"], "c", 1)).toBeNull();
    expect(applyMiniAppOrder([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], ["c", "a"]).map((x) => x.id))
      .toEqual(["c", "a", "b", "d"]);
  });

  it("computes nearest horizontal drop target in LTR and RTL", () => {
    const items = [
      { id: "a", left: 0, right: 100 },
      { id: "b", left: 104, right: 204 },
      { id: "c", left: 208, right: 308 },
    ];
    expect(miniAppDropTargetAtPoint(120, "a", items, false)).toEqual({ id: "b", place: "before" });
    expect(miniAppDropTargetAtPoint(290, "a", items, false)).toEqual({ id: "c", place: "after" });
    expect(miniAppDropTargetAtPoint(120, "a", items, true)).toEqual({ id: "b", place: "after" });
  });

  it("computes horizontal edge auto-scroll deltas near left/right bounds and stops when not overflowing", () => {
    expect(horizontalEdgeScrollDelta(5, { left: 0, right: 200 }, 20, 400, 200)).toBeLessThan(0);
    expect(horizontalEdgeScrollDelta(195, { left: 0, right: 200 }, 20, 400, 200)).toBeGreaterThan(0);
    expect(horizontalEdgeScrollDelta(100, { left: 0, right: 200 }, 20, 400, 200)).toBe(0);
    expect(horizontalEdgeScrollDelta(5, { left: 0, right: 200 }, 0, 200, 200)).toBe(0);
  });

  it("runs withMiniAppMove synchronously when View Transitions API is unavailable", () => {
    const update = vi.fn();
    withMiniAppMove(update);
    expect(update).toHaveBeenCalledTimes(1);
  });
});

describe("useMiniAppLongPressReorder", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function Harness({ onReorder, onSelect }: { onReorder: (ids: string[]) => void; onSelect: (id: string) => void }) {
    const tabListRef = useRef<HTMLDivElement>(null);
    const ids = ["a", "b", "c"];
    const { draggingId, dropTarget, dragPreview, startPress, consumeSuppressedClick } = useMiniAppLongPressReorder({
      appIds: ids,
      enabled: true,
      tabListRef,
      onReorder,
    });
    return createElement(
      "div",
      {
        ref: tabListRef,
        "data-preview-id": dragPreview?.appId ?? "",
        "data-preview-x": dragPreview ? String(dragPreview.clientX) : "",
      },
      ids.map((id, index) =>
        createElement(
          "div",
          {
            key: id,
            "data-mini-app-item": id,
            "data-dragging": draggingId === id ? "true" : "false",
            "data-drop": dropTarget?.id === id ? dropTarget.place : "",
            ref: (node: HTMLDivElement | null) => {
              if (!node) return;
              node.getBoundingClientRect = () => ({
                left: index * 100,
                right: index * 100 + 96,
                top: 0,
                bottom: 80,
                width: 96,
                height: 80,
                x: index * 100,
                y: 0,
                toJSON: () => ({}),
              });
            },
          },
          createElement("button", {
            type: "button",
            "data-btn": id,
            onPointerDown: (event: React.PointerEvent<HTMLButtonElement>) => startPress(id, event),
            onClick: () => { if (!consumeSuppressedClick()) onSelect(id); },
          }, id),
        ),
      ),
    );
  }

  it("activates drag after long press, commits reorder on release, and suppresses accidental click", () => {
    const onReorder = vi.fn();
    const onSelect = vi.fn();
    act(() => root.render(createElement(Harness, { onReorder, onSelect })));

    const btnC = container.querySelector<HTMLButtonElement>('[data-btn="c"]')!;
    act(() => {
      btnC.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 240, clientY: 40 }));
    });
    expect(container.querySelector('[data-mini-app-item="c"]')?.getAttribute("data-dragging")).toBe("false");

    act(() => { vi.advanceTimersByTime(MINI_APP_LONG_PRESS_MS + 10); });
    expect(container.querySelector('[data-mini-app-item="c"]')?.getAttribute("data-dragging")).toBe("true");

    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 15, clientY: 40 }));
    });
    expect(container.querySelector('[data-mini-app-item="a"]')?.getAttribute("data-drop")).toBe("before");

    act(() => {
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: 15, clientY: 40 }));
    });
    expect(onReorder).toHaveBeenCalledWith(["c", "a", "b"]);

    act(() => { btnC.click(); });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("exposes dragPreview during drag and clears it on Escape or window blur", () => {
    const onReorder = vi.fn();
    const onSelect = vi.fn();
    act(() => root.render(createElement(Harness, { onReorder, onSelect })));

    const btnC = container.querySelector<HTMLButtonElement>('[data-btn="c"]')!;
    act(() => {
      btnC.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", pointerId: 9, clientX: 240, clientY: 40 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 9, clientX: 180, clientY: 42 }));
    });
    expect(container.firstElementChild?.getAttribute("data-preview-id")).toBe("c");
    expect(container.firstElementChild?.getAttribute("data-preview-x")).toBe("180");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.firstElementChild?.getAttribute("data-preview-id")).toBe("");
    expect(container.querySelector('[data-mini-app-item="c"]')?.getAttribute("data-dragging")).toBe("false");
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("starts dragging immediately on mouse pointer move past threshold without waiting for long-press", () => {
    const onReorder = vi.fn();
    const onSelect = vi.fn();
    act(() => root.render(createElement(Harness, { onReorder, onSelect })));

    const btnC = container.querySelector<HTMLButtonElement>('[data-btn="c"]')!;
    act(() => {
      btnC.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", pointerId: 3, clientX: 240, clientY: 40 }));
    });
    expect(container.querySelector('[data-mini-app-item="c"]')?.getAttribute("data-dragging")).toBe("false");

    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 3, clientX: 240 - MINI_APP_MOUSE_DRAG_PX - 2, clientY: 40 }));
    });
    expect(container.querySelector('[data-mini-app-item="c"]')?.getAttribute("data-dragging")).toBe("true");

    act(() => {
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 3, clientX: 15, clientY: 40 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", pointerId: 3, clientX: 15, clientY: 40 }));
    });
    expect(onReorder).toHaveBeenCalledWith(["c", "a", "b"]);
  });

  it("cancels touch press if finger scrolls before long-press threshold and supports 2D grid drop targeting", () => {
    const onReorder = vi.fn();
    const onSelect = vi.fn();
    act(() => root.render(createElement(Harness, { onReorder, onSelect })));

    const btnB = container.querySelector<HTMLButtonElement>('[data-btn="b"]')!;
    act(() => {
      btnB.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "touch", pointerId: 4, clientX: 120, clientY: 40 }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", pointerId: 4, clientX: 145, clientY: 40 }));
      vi.advanceTimersByTime(MINI_APP_LONG_PRESS_MS + 10);
    });
    expect(container.querySelector('[data-mini-app-item="b"]')?.getAttribute("data-dragging")).toBe("false");

    const gridItems = [
      { id: "a", left: 0, right: 80, top: 0, bottom: 80 },
      { id: "b", left: 90, right: 170, top: 0, bottom: 80 },
      { id: "c", left: 0, right: 80, top: 90, bottom: 170 },
      { id: "d", left: 90, right: 170, top: 90, bottom: 170 },
    ];
    expect(miniAppDropTargetAtPoint2D(150, 130, "a", gridItems, false)).toEqual({ id: "d", place: "after" });
  });

  it("does not trigger drag on a quick click or when moved before long-press threshold", () => {
    const onReorder = vi.fn();
    const onSelect = vi.fn();
    act(() => root.render(createElement(Harness, { onReorder, onSelect })));

    const btnB = container.querySelector<HTMLButtonElement>('[data-btn="b"]')!;
    act(() => {
      btnB.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 120, clientY: 40 }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 2, clientX: 120, clientY: 40 }));
      btnB.click();
    });
    expect(onReorder).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("ignores nested withMiniAppMove calls so startViewTransition is not re-entered", () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished: Promise.resolve() } as unknown as ViewTransition;
    });
    Object.defineProperty(document, "startViewTransition", { value: startViewTransition, configurable: true });
    try {
      const inner = vi.fn();
      withMiniAppMove(() => {
        withMiniAppMove(inner);
      });
      expect(startViewTransition).toHaveBeenCalledTimes(1);
      expect(inner).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, "startViewTransition");
    }
  });
});
