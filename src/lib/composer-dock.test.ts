// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { messageBoxHeight, TRANSCRIPT_GAP, transcriptEndPad, useComposerDockPad } from "./composer-dock";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("transcriptEndPad", () => {
  it("adds fixed gap-5 clearance above the measured composer", () => {
    expect(TRANSCRIPT_GAP).toBe("1.25rem");
    expect(transcriptEndPad(72)).toBe("calc(72px + 1.25rem)");
  });

  it("ceils fractional heights so a subpixel composer cannot eat the gap", () => {
    expect(transcriptEndPad(71.2)).toBe("calc(72px + 1.25rem)");
  });

  it("does not go negative", () => {
    expect(transcriptEndPad(-4)).toBe("calc(0px + 1.25rem)");
  });

  it("uses a one-line empty-composer fallback, not the old two-row slot", () => {
    expect(transcriptEndPad(Number.NaN)).toBe("calc(64px + 1.25rem)");
  });
});

describe("messageBoxHeight", () => {
  it("leaves out what is stacked above the message box, so an open page is not squeezed by attachments", () => {
    expect(messageBoxHeight({ bottom: 900 }, { top: 840 })).toBe(60);
  });

  it("is zero without a message box, and never negative", () => {
    expect(messageBoxHeight({ bottom: 900 }, undefined)).toBe(0);
    expect(messageBoxHeight({ bottom: 900 }, { top: 910 })).toBe(0);
  });
});

describe("useComposerDockPad", () => {
  it("quantizes fractional dock heights with Math.ceil and skips redundant state updates", () => {
    let resizeCb: (() => void) | null = null;
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { resizeCb = cb; }
      observe() {}
      disconnect() {}
    });

    let dockHeight = 71.2;
    let boxTop = 10.1;
    let renders = 0;
    let latestPad = "";
    let boxValue = 0;
    function Host() {
      const ref = useRef<HTMLDivElement>(null);
      const result = useComposerDockPad(ref);
      renders += 1;
      latestPad = result.pad;
      boxValue = result.box;
      return createElement("div", { ref }, createElement("div", { "data-look": "composer" }));
    }

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute("data-look") === "composer") {
        return { top: boxTop, bottom: dockHeight, height: dockHeight - boxTop } as DOMRect;
      }
      return { top: 0, bottom: dockHeight, height: dockHeight } as DOMRect;
    });

    const root = createRoot(hostEl);
    act(() => root.render(createElement(Host)));
    expect(latestPad).toBe("calc(72px + 1.25rem)");
    expect(boxValue).toBe(62);
    const baselineRenders = renders;

    // Fractional jitter keeping Math.ceil(dockHeight)=72 and Math.ceil(dockHeight - boxTop)=62 must NOT re-render
    dockHeight = 71.8;
    boxTop = 10.6;
    act(() => { resizeCb?.(); });
    expect(renders).toBe(baselineRenders);

    // Crossing to next integer height updates cleanly
    dockHeight = 95.3;
    boxTop = 10.2;
    act(() => { resizeCb?.(); });
    expect(renders).toBe(baselineRenders + 1);
    expect(latestPad).toBe("calc(96px + 1.25rem)");

    act(() => root.unmount());
  });
});
