// @vitest-environment happy-dom
// A side panel's way out: the panel goes at once (focus and keys with it), then its own element, inert, slides out.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { holdSidePanelForHandoff, leaveSidePanel, sidePanelCls, useSidePanelLeave } from "./side-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let row: HTMLDivElement;
let finish: () => void;
const animate = vi.fn((_keyframes: Keyframe[], _options: KeyframeAnimationOptions) => ({ finished: new Promise<void>((resolve) => { finish = resolve; }) }));

function panel(): HTMLElement {
  const aside = document.createElement("aside");
  aside.id = "bot-panel";
  aside.setAttribute("role", "dialog");
  aside.tabIndex = -1;
  aside.innerHTML = '<h2 id="bot-settings-title">Scout</h2><button type="button">Close</button>'
    + '<svg><defs><linearGradient id="mascot-grad"></linearGradient></defs></svg><iframe src="about:blank"></iframe>';
  aside.getBoundingClientRect = () => ({ width: 320 }) as DOMRect;
  row.append(document.createElement("main"), aside);
  return aside;
}
const leaving = () => row.querySelectorAll<HTMLElement>("[data-side-panel-leaving]");

beforeEach(() => {
  delete document.documentElement.dataset.reducedMotion;
  row = document.createElement("div");
  document.body.append(row);
  Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
  animate.mockClear();
});
afterEach(() => {
  row.remove();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
  vi.restoreAllMocks();
});

describe("closing a side panel beside the chat", () => {
  it("puts its own element back, inert and unnamed, over the window's edge and slides it out on the compositor", async () => {
    const aside = panel();
    aside.style.position = "static";
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    const [left] = leaving();
    expect(left, "the panel itself, not a copy of it").toBe(aside);
    expect(left!.getAttribute("aria-hidden")).toBe("true");
    expect(left!.inert).toBe(true);
    expect(left!.hasAttribute("role")).toBe(false);
    expect(left!.hasAttribute("tabindex")).toBe(false);
    expect([...left!.querySelectorAll("[id]")].map((node) => node.id)).toEqual(["mascot-grad"]);
    expect(left!.querySelector("iframe")).toBeNull();
    expect(left!.id).toBe("");
    expect(left!.style.position, "out of the chat's way at once").toBe("absolute");
    expect(left!.style.width).toBe("320px");
    const [keyframes, options] = animate.mock.calls[0]!;
    expect(keyframes).toEqual([{ transform: "translateX(0)", opacity: 1 }, { transform: "translateX(320px)", opacity: 0 }]);
    expect(options).toEqual(expect.objectContaining({ duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }));
    expect(keyframes.flatMap(Object.keys), "nothing that lays the page out again").not.toContain("marginInlineEnd");
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
  });

  it("slides out over the left edge in right-to-left", async () => {
    row.style.direction = "rtl";
    const aside = panel();
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    expect(animate.mock.calls[0]![0].at(-1)).toEqual({ transform: "translateX(-320px)", opacity: 0 });
  });

  it("keeps the places the person scrolled to without reading every part of the panel", async () => {
    const aside = panel();
    for (let index = 0; index < 200; index++) aside.append(document.createElement("div"));
    const list = aside.appendChild(document.createElement("div"));
    list.scrollTop = 120;
    const reads = vi.spyOn(Element.prototype, "scrollTop", "get");
    leaveSidePanel(aside, [list]);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
    aside.remove();
    list.scrollTop = 0;
    await Promise.resolve();
    expect(list.scrollTop).toBe(120);
  });

  it("learns which parts were scrolled from the panel's own scrolling", async () => {
    function Panel() {
      const ref = useRef<HTMLElement>(null);
      useSidePanelLeave(ref);
      return createElement("aside", { ref }, createElement("div", { className: "list" }));
    }
    HTMLElement.prototype.getBoundingClientRect = function () { return { width: 320 } as DOMRect; };
    const root = createRoot(row);
    await act(async () => root.render(createElement(Panel)));
    const list = row.querySelector<HTMLElement>(".list")!;
    list.scrollTop = 90;
    list.dispatchEvent(new Event("scroll"));
    const restored: number[] = [];
    const set = vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
      if (this === list) restored.push(value);
    });
    await act(async () => root.render(null));
    expect(restored).toEqual([90]);
    set.mockRestore();
    delete (HTMLElement.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect;
  });

  it("leaves nothing with reduced motion (attribute or OS preference), or when another bot's panel takes its place", async () => {
    document.documentElement.dataset.reducedMotion = "true";
    const first = panel();
    first.style.position = "static";
    leaveSidePanel(first);
    first.remove();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);

    delete document.documentElement.dataset.reducedMotion;
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
    } as MediaQueryList));
    const mediaReduced = panel();
    mediaReduced.style.position = "static";
    leaveSidePanel(mediaReduced);
    mediaReduced.remove();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
    matchMedia.mockRestore();

    const second = panel();
    second.style.position = "static";
    leaveSidePanel(second);
    second.remove();
    row.append(document.createElement("aside"));
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
    expect(second.isConnected).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });

  it("leaves nothing for a floating overlay or narrow mobile sheet viewport", async () => {
    for (const position of ["absolute", "fixed"]) {
      const floating = panel();
      floating.style.position = position;
      leaveSidePanel(floating);
      floating.remove();
      await Promise.resolve();
      expect(leaving()).toHaveLength(0);
    }
    expect(animate).not.toHaveBeenCalled();
  });

  it("gives the room at once to a panel that arrives while the old one is still sliding out", async () => {
    const aside = panel();
    aside.style.position = "static";
    leaveSidePanel(aside);
    aside.remove();
    await Promise.resolve();
    expect(leaving()).toHaveLength(1);
    row.append(document.createElement("aside"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(leaving()).toHaveLength(0);
  });

  it("holds still for the panel it hands off to, and gives it the room the moment it arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      holdSidePanelForHandoff();
      const aside = panel();
      leaveSidePanel(aside);
      aside.remove();
      await Promise.resolve();
      expect(leaving()).toHaveLength(1);
      vi.advanceTimersByTime(1199);
      expect(animate).not.toHaveBeenCalled();
      row.append(document.createElement("aside"));
      await Promise.resolve();
      expect(leaving()).toHaveLength(0);
      vi.advanceTimersByTime(10);
      expect(animate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides out after 1.2s when the panel it held for never comes, and holds only the next close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      holdSidePanelForHandoff();
      const held = panel();
      leaveSidePanel(held);
      held.remove();
      await Promise.resolve();
      vi.advanceTimersByTime(1199);
      expect(animate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(animate).toHaveBeenCalledOnce();
      finish();
      await Promise.resolve();
      await Promise.resolve();
      expect(leaving()).toHaveLength(0);

      const next = panel();
      leaveSidePanel(next);
      next.remove();
      await Promise.resolve();
      expect(animate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a panel that is still in the page alone", async () => {
    const aside = panel();
    leaveSidePanel(aside);
    await Promise.resolve();
    expect(aside.id).toBe("bot-panel");
    expect(aside.hasAttribute("data-side-panel-leaving")).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });

  it("preserves focus return on unmount while leaving an inert copy that cleans up when finished", async () => {
    const opener = document.createElement("button");
    row.append(opener);
    opener.focus();

    function Panel() {
      const ref = useRef<HTMLElement | null>(null);
      useSidePanelLeave(ref);
      useEffect(() => {
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        ref.current?.focus();
        return () => { previous?.focus(); };
      }, []);
      return createElement("aside", { ref, tabIndex: -1, role: "dialog", style: { position: "static" } },
        createElement("button", { type: "button" }, "Close"));
    }

    const mountPoint = document.createElement("div");
    mountPoint.style.display = "contents";
    row.append(mountPoint);
    const root = createRoot(mountPoint);
    flushSync(() => root.render(createElement(Panel)));
    const aside = mountPoint.querySelector("aside")!;
    aside.getBoundingClientRect = () => ({ width: 320 }) as DOMRect;
    expect(document.activeElement).toBe(aside);

    flushSync(() => root.render(null));
    await Promise.resolve();
    expect(document.activeElement).toBe(opener);
    const [left] = leaving();
    expect(left).toBeDefined();
    expect(left!.inert).toBe(true);
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(leaving()).toHaveLength(0);
    flushSync(() => root.unmount());
  });
});

describe("the panel's way in", () => {
  it("slides in as a sheet below md and at its full width from md up, keeping panel widths and reduced-motion rules", () => {
    for (const overlay of [false, true]) {
      const cls = sidePanelCls(overlay, "bot");
      expect(cls).toContain("animate-sheet-in");
      expect(cls).toContain("md:animate-panel-beside-in");
      expect(cls).toContain("md:w-(--side-panel-w)");
      expect(cls).toContain("[--side-panel-w:370px]");
      expect(cls).toContain("motion-reduce:animate-none");
    }
    expect(sidePanelCls(true, "bot")).toContain("md:inset-auto");
    expect(sidePanelCls(false, "bot")).toContain("md:static");
    expect(sidePanelCls(false, "room")).toContain("[--side-panel-w:320px]");
    expect(sidePanelCls(false, "advanced")).toContain("[--side-panel-w:min(420px,42vw)]");
    expect(sidePanelCls(false, "bot"), "beside the chat it comes from the left in right-to-left").toContain("rtl:[--side-panel-toward:-1]");
    expect(sidePanelCls(true, "bot"), "a floating panel is pinned right in both directions").not.toContain("--side-panel-toward");
  });

  it("draws Simple's panels flat beside the chat, and Advanced's or a floating one raised", () => {
    for (const kind of ["bot", "room"] as const) {
      expect(sidePanelCls(false, kind)).toContain("bg-app");
      expect(sidePanelCls(false, kind)).not.toContain("bg-panel");
      expect(sidePanelCls(true, kind)).toContain("bg-panel");
    }
    expect(sidePanelCls(false, "advanced")).toContain("bg-panel");
    expect(sidePanelCls(true, "advanced")).toContain("bg-panel");
  });

  it("moves only on the compositor", () => {
    const css = readFileSync(join(process.cwd(), "src", "styles.css"), "utf8");
    const frames = css.match(/@keyframes panel-beside-in \{([^}]*\})*?\s*\}/)?.[0] ?? "";
    expect(frames).toContain("translateX(calc(var(--side-panel-toward, 1) * var(--side-panel-w)))");
    expect(frames).not.toMatch(/margin|width|inset/);
  });
});
