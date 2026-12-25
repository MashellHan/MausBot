// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INBOX_DEFAULT_WIDTH, INBOX_MAX_WIDTH, INBOX_MIN_WIDTH, INBOX_WIDE_WIDTH, clampInboxPanelWidth, inboxPanelMaxWidth, useSidePanelResize } from "./inbox-panel-resize";
import { PanelLeftResizeHandle } from "../PanelLeftResizeHandle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let latestWidth = 0;
let wideState = false;

function ResizablePanel({ storageKey = "test-inbox-width", defaultWidth = INBOX_DEFAULT_WIDTH }: { storageKey?: string; defaultWidth?: number }) {
  const { panelWidth, panelMinWidth, panelMaxWidth, resizing, separatorRef, separatorWidth, onSeparatorKeyDown, onResizeStart, onResizeMove, onResizeEnd, onDoubleClick, resetToPreset } = useSidePanelResize({
    defaultWidth,
    wideWidth: INBOX_WIDE_WIDTH,
    wide: wideState,
    onWideChange: (next) => { wideState = next; },
    storageKey,
  });
  latestWidth = panelWidth;
  return createElement(
    "aside",
    { style: { width: panelWidth } },
    createElement(PanelLeftResizeHandle, {
      separatorRef,
      minWidth: panelMinWidth,
      maxWidth: panelMaxWidth,
      valueNow: separatorWidth,
      resizing,
      dataAttr: "inbox",
      onKeyDown: onSeparatorKeyDown,
      onPointerDown: onResizeStart,
      onPointerMove: onResizeMove,
      onPointerUp: onResizeEnd,
      onPointerCancel: onResizeEnd,
      onDoubleClick,
    }),
    createElement("button", { type: "button", "data-toggle-wide": "", onClick: () => resetToPreset(!wideState) }, "Toggle"),
  );
}

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  wideState = false;
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("side panel drag and keyboard resize", () => {
  it("clamps width between minimum and viewport-bounded maximum", () => {
    expect(inboxPanelMaxWidth(1440)).toBe(INBOX_MAX_WIDTH);
    expect(inboxPanelMaxWidth(800)).toBe(480);
    expect(clampInboxPanelWidth(100, 1440)).toBe(INBOX_MIN_WIDTH);
    expect(clampInboxPanelWidth(1200, 1440)).toBe(INBOX_MAX_WIDTH);
  });

  it("resizes with keyboard arrows, persists width, and resets on double-click or preset toggle", () => {
    act(() => root.render(createElement(ResizablePanel)));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH);

    const sep = () => host.querySelector<HTMLElement>("[role=separator]")!;
    act(() => sep().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH + 32);
    expect(stored.get("test-inbox-width")).toBe(String(INBOX_DEFAULT_WIDTH + 32));

    act(() => sep().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH);

    // Dragging past the wide midpoint marks wide = true and persists across remount.
    for (let i = 0; i < 8; i++) {
      act(() => sep().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    }
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH + 256);
    expect(wideState).toBe(true);

    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(ResizablePanel)));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH + 256);

    // Double-clicking separator resets back to default and clears stored custom width.
    act(() => sep().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH);
    expect(stored.has("test-inbox-width")).toBe(false);
    expect(wideState).toBe(false);
  });

  it("holds col-resize cursor during pointer drag and cleans up on cancel and unmount", () => {
    act(() => root.render(createElement(ResizablePanel)));
    const sep = host.querySelector<HTMLElement>("[role=separator]")!;

    act(() => sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: 500 })));
    expect(document.body.style.cursor).toBe("col-resize");
    expect(document.body.style.userSelect).toBe("none");

    act(() => sep.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 440 })));
    expect(latestWidth).toBe(INBOX_DEFAULT_WIDTH + 60);

    act(() => sep.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1, clientX: 440 })));
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");

    act(() => sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 2, clientX: 440 })));
    expect(document.body.style.cursor).toBe("col-resize");
    act(() => root.unmount());
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    root = createRoot(host);
  });

  it("recovers from lostpointercapture, window blur, and shield pointerdown without leaving the shield stuck", () => {
    act(() => root.render(createElement(ResizablePanel)));
    const sep = host.querySelector<HTMLElement>("[role=separator]")!;
    const shield = () => document.querySelector<HTMLElement>("[data-panel-resize-shield]");

    act(() => sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", pointerId: 5, clientX: 500 })));
    expect(shield()).not.toBeNull();
    act(() => sep.dispatchEvent(new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 5 })));
    expect(shield()).toBeNull();
    expect(document.body.style.cursor).toBe("");

    act(() => sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", pointerId: 6, clientX: 500 })));
    expect(shield()).not.toBeNull();
    act(() => window.dispatchEvent(new Event("blur")));
    expect(shield()).toBeNull();
    expect(document.body.style.cursor).toBe("");

    act(() => sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, pointerType: "mouse", pointerId: 7, clientX: 500 })));
    expect(shield()).not.toBeNull();
    act(() => shield()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse", pointerId: 88, clientX: 200 })));
    expect(shield()).toBeNull();
    expect(document.body.style.cursor).toBe("");
  });
});
