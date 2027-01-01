// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composerActionSizeClass, composerDockClass } from "./pwa-composer-dock";
import {
  applyViewportMetricsToRoot,
  computeViewportMetrics,
  isEditableFocused,
  KEYBOARD_INSET_THRESHOLD_PX,
  usePwaViewportVars,
} from "./pwa-viewport";

const ROOT = resolve(__dirname, "../..");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (typeof document !== "undefined") {
    document.body.innerHTML = "";
    document.documentElement.style.removeProperty("--omb-vvh");
    document.documentElement.style.removeProperty("--omb-vv-top");
    document.documentElement.style.removeProperty("--omb-kb-inset");
    delete document.documentElement.dataset.kbOpen;
  }
});

describe("pwa-viewport keyboard tracking & composer dock ergonomics", () => {
  it("distinguishes Safari URL bar collapse from an open virtual keyboard on iPhone", () => {
    // URL bar change (~54px) must not flag keyboardOpen
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 798, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 798,
      keyboardInset: 54,
      keyboardOpen: false,
      offsetTop: 0,
    });

    // Virtual keyboard open (~336px)
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 516, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 336,
      keyboardOpen: true,
      offsetTop: 0,
    });
  });

  it("accounts for Safari visualViewport.offsetTop and iOS standalone pan without dropping keyboardOpen", () => {
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 500, offsetTop: 24 }),
    ).toEqual({
      visualHeight: 500,
      keyboardInset: 352,
      keyboardOpen: true,
      offsetTop: 24,
    });

    // iOS standalone PWA: WebKit pans visualViewport upward so offsetTop ≈ keyboardHeight
    // (`layoutHeight - visualHeight - offsetTop === 0`). Must STILL report keyboardOpen: true.
    expect(
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 492, offsetTop: 360 }),
    ).toEqual({
      visualHeight: 492,
      keyboardInset: 360,
      keyboardOpen: true,
      offsetTop: 360,
    });

    // Android interactive-widget=resizes-content resizes layoutHeight alongside visualHeight without focus baseline
    expect(
      computeViewportMetrics({ layoutHeight: 516, visualHeight: 516, offsetTop: 0 }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 0,
      keyboardOpen: false,
      offsetTop: 0,
    });
    // iOS standalone PWA: innerHeight shrinks together with visualViewport.height while textarea is focused
    expect(
      computeViewportMetrics({ layoutHeight: 516, visualHeight: 516, offsetTop: 0, baselineHeight: 852, inputFocused: true }),
    ).toEqual({
      visualHeight: 516,
      keyboardInset: 336,
      keyboardOpen: true,
      offsetTop: 0,
    });
    // iPhone 430x873 & 390x844 standalone: transient 0px visualHeight or resting overscroll offsetTop must never clip the composer dock
    expect(
      computeViewportMetrics({ layoutHeight: 873, visualHeight: 0, offsetTop: 48 }),
    ).toEqual({
      visualHeight: 873,
      keyboardInset: 0,
      keyboardOpen: false,
      offsetTop: 0,
    });
    expect(
      computeViewportMetrics({ layoutHeight: 844, visualHeight: 844, offsetTop: 34 }),
    ).toEqual({
      visualHeight: 844,
      keyboardInset: 0,
      keyboardOpen: false,
      offsetTop: 0,
    });
    expect(KEYBOARD_INSET_THRESHOLD_PX).toBe(96);
  });

  it("provides touch-sized composer action classes and safe-area dock classes", () => {
    expect(composerDockClass({ simpleDock: true })).toContain("pwa-composer-dock");
    expect(composerDockClass({ simpleDock: false })).toContain("pb-3");
    expect(composerActionSizeClass(true)).toContain("touch:size-10");
    expect(composerActionSizeClass(false)).toContain("touch:size-10");
  });

  it("publishes --omb-vvh and --omb-vv-top and pins #root to visualViewport when keyboard is open", () => {
    const props = new Map<string, string>();
    const dataset: Record<string, string | undefined> = {};
    const fakeRoot = {
      style: {
        setProperty: (k: string, v: string) => { props.set(k, v); },
      },
      dataset,
    } as unknown as HTMLElement;

    applyViewportMetricsToRoot(
      fakeRoot,
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 492, offsetTop: 18 }),
    );
    expect(props.get("--omb-vvh")).toBe("492px");
    expect(props.get("--omb-vv-top")).toBe("18px");
    expect(props.get("--omb-kb-inset")).toBe("360px");
    expect(dataset.kbOpen).toBe("true");

    applyViewportMetricsToRoot(
      fakeRoot,
      computeViewportMetrics({ layoutHeight: 852, visualHeight: 852, offsetTop: 0 }),
    );
    expect(props.get("--omb-vvh")).toBe("852px");
    expect(props.get("--omb-vv-top")).toBe("0px");
    expect(dataset.kbOpen).toBeUndefined();

    const styles = readFileSync(resolve(ROOT, "src/styles.css"), "utf8");
    expect(styles).toContain(':root[data-kb-open="true"] #root');
    expect(styles).toContain("height: var(--omb-vvh, 100%)");
    expect(styles).toContain("top: var(--omb-vv-top, 0px)");
    expect(styles).toContain("padding-bottom: 0px");
    expect(styles).toMatch(/:root\s*\{\s*--omb-safe-bottom:\s*env\(safe-area-inset-bottom,\s*0px\);/);
    expect(styles).toMatch(/:root\[data-kb-open="true"\]\s*\{\s*--omb-safe-bottom:\s*0px;/);
    expect(styles).toMatch(/#root\s*\{\s*padding:\s*env\(safe-area-inset-top,\s*0px\)\s+env\(safe-area-inset-right,\s*0px\)\s+0px\s+env\(safe-area-inset-left,\s*0px\);/);
    expect(styles).toMatch(/\.pwa-composer-dock\s*\{\s*padding-bottom:\s*max\(0\.5rem,\s*calc\(var\(--omb-safe-bottom,\s*0px\)\s*\*\s*0\.55\s*\+\s*0\.25rem\)\);/);
    expect(styles).toMatch(/\.pwa-composer-dock\s+\[data-composer-backdrop\]\s*\{\s*bottom:\s*calc\(-1\s*\*\s*max\(0\.5rem,\s*calc\(var\(--omb-safe-bottom,\s*0px\)\s*\*\s*0\.55\s*\+\s*0\.25rem\)\)\);/);
  });

  it("skips redundant style and dataset writes when viewport metrics do not change", () => {
    const props = new Map<string, string>();
    const setCalls: string[] = [];
    const dataset: Record<string, string | undefined> = {};
    const fakeRoot = {
      style: {
        getPropertyValue: (k: string) => props.get(k) ?? "",
        setProperty: (k: string, v: string) => {
          setCalls.push(k);
          props.set(k, v);
        },
      },
      dataset,
    } as unknown as HTMLElement;

    const openMetrics = computeViewportMetrics({ layoutHeight: 852, visualHeight: 500, offsetTop: 0 });
    applyViewportMetricsToRoot(fakeRoot, openMetrics);
    expect(setCalls).toEqual(["--omb-vvh", "--omb-vv-top", "--omb-kb-inset"]);

    setCalls.length = 0;
    applyViewportMetricsToRoot(fakeRoot, openMetrics);
    expect(setCalls).toEqual([]);
  });

  it("ignores sub-threshold offsetTop typing jitter while keyboard stays open in usePwaViewportVars", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const vv = {
      width: 390,
      height: 500,
      offsetTop: 0,
      addEventListener: (name: string, cb: () => void) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(cb);
      },
      removeEventListener: (name: string, cb: () => void) => {
        listeners.get(name)?.delete(cb);
      },
    };
    const scrollToSpy = vi.fn();
    vi.stubGlobal("window", Object.assign(window, { visualViewport: vv, innerWidth: 390, innerHeight: 852, scrollY: 0, scrollTo: scrollToSpy }));
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();

    function Host() {
      usePwaViewportVars();
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() => root.render(createElement(Host)));

    expect(document.documentElement.dataset.kbOpen).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--omb-vv-top")).toBe("0px");

    // Simulate tiny WebKit caret pan jitter (<= 4px) on vv.scroll while typing
    vv.offsetTop = 2;
    scrollToSpy.mockClear();
    for (const cb of listeners.get("scroll") ?? []) cb();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(document.documentElement.style.getPropertyValue("--omb-vv-top")).toBe("0px");

    flushSync(() => root.unmount());
  });

  it("clears finished settle timers and always re-settles on orientationchange after 650ms while focused", () => {
    vi.useFakeTimers();
    const vvListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const docListeners = new Map<string, Set<() => void>>();
    const vv = {
      width: 390,
      height: 500,
      offsetTop: 0,
      addEventListener: (name: string, cb: () => void) => {
        if (!vvListeners.has(name)) vvListeners.set(name, new Set());
        vvListeners.get(name)!.add(cb);
      },
      removeEventListener: (name: string, cb: () => void) => {
        vvListeners.get(name)?.delete(cb);
      },
    };
    const origWinAdd = window.addEventListener.bind(window);
    const origWinRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (typeof cb === "function" && (name === "orientationchange" || name === "resize" || name === "scroll")) {
        if (!winListeners.has(name)) winListeners.set(name, new Set());
        winListeners.get(name)!.add(cb as () => void);
      }
      return origWinAdd(name, cb, opts);
    }) as typeof window.addEventListener);
    vi.spyOn(window, "removeEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject) => {
      if (typeof cb === "function") winListeners.get(name)?.delete(cb as () => void);
      return origWinRemove(name, cb);
    }) as typeof window.removeEventListener);
    const origDocAdd = document.addEventListener.bind(document);
    const origDocRemove = document.removeEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (typeof cb === "function" && (name === "focusin" || name === "focusout")) {
        if (!docListeners.has(name)) docListeners.set(name, new Set());
        docListeners.get(name)!.add(cb as () => void);
      }
      return origDocAdd(name, cb, opts);
    }) as typeof document.addEventListener);
    vi.spyOn(document, "removeEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject) => {
      if (typeof cb === "function") docListeners.get(name)?.delete(cb as () => void);
      return origDocRemove(name, cb);
    }) as typeof document.removeEventListener);

    vi.stubGlobal("window", Object.assign(window, { visualViewport: vv, innerWidth: 390, innerHeight: 852, scrollY: 0, scrollTo: vi.fn() }));
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();

    function Host() {
      usePwaViewportVars();
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() => root.render(createElement(Host)));

    // First focus settles through 650ms without leaving stale active timer entries
    for (const cb of docListeners.get("focusin") ?? []) cb();
    vi.advanceTimersByTime(700);
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("500px");

    // Subsequent focusin after >650ms settles again (not stuck permanently returned)
    vv.height = 470;
    for (const cb of docListeners.get("focusin") ?? []) cb();
    vi.advanceTimersByTime(60);
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("470px");

    // Even immediately while settle timers are active, orientationchange forces a fresh settle
    vv.width = 852;
    vv.height = 240;
    vi.stubGlobal("window", Object.assign(window, { innerWidth: 852, innerHeight: 390 }));
    for (const cb of winListeners.get("orientationchange") ?? []) cb();
    vi.advanceTimersByTime(60);
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("240px");

    flushSync(() => root.unmount());
  });

  it("excludes non-text inputs (file/checkbox/hidden/etc.) and hidden elements from isEditableFocused", () => {
    for (const type of ["file", "button", "submit", "reset", "checkbox", "radio", "range", "color", "image", "hidden"]) {
      const input = document.createElement("input");
      input.type = type;
      document.body.append(input);
      input.focus();
      expect(isEditableFocused(), `input[type=${type}]`).toBe(false);
      input.remove();
    }

    const hiddenTextarea = document.createElement("textarea");
    hiddenTextarea.className = "hidden";
    document.body.append(hiddenTextarea);
    hiddenTextarea.focus();
    expect(isEditableFocused()).toBe(false);
    hiddenTextarea.remove();

    const visibleText = document.createElement("input");
    visibleText.type = "text";
    document.body.append(visibleText);
    visibleText.focus();
    expect(isEditableFocused()).toBe(true);
    visibleText.remove();

    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();
    expect(isEditableFocused()).toBe(true);
    textarea.remove();
  });

  it("resets document scroll and clears data-kb-open on keyboard open -> closed and re-syncs on window focus/pageshow", () => {
    vi.useFakeTimers();
    const vvListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const vv = {
      width: 390,
      height: 500,
      offsetTop: 24,
      addEventListener: (name: string, cb: () => void) => {
        if (!vvListeners.has(name)) vvListeners.set(name, new Set());
        vvListeners.get(name)!.add(cb);
      },
      removeEventListener: (name: string, cb: () => void) => {
        vvListeners.get(name)?.delete(cb);
      },
    };
    const origWinAdd = window.addEventListener.bind(window);
    const origWinRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (typeof cb === "function" && (name === "focus" || name === "pageshow" || name === "resize")) {
        if (!winListeners.has(name)) winListeners.set(name, new Set());
        winListeners.get(name)!.add(cb as () => void);
      }
      return origWinAdd(name, cb, opts);
    }) as typeof window.addEventListener);
    vi.spyOn(window, "removeEventListener").mockImplementation(((name: string, cb: EventListenerOrEventListenerObject) => {
      if (typeof cb === "function") winListeners.get(name)?.delete(cb as () => void);
      return origWinRemove(name, cb);
    }) as typeof window.removeEventListener);

    let scrollY = 0;
    const scrollToSpy = vi.fn((_x: number, y: number) => {
      scrollY = y;
    });
    Object.defineProperty(window, "scrollY", { get: () => scrollY, configurable: true });
    vi.stubGlobal("window", Object.assign(window, { visualViewport: vv, innerWidth: 390, innerHeight: 852, scrollTo: scrollToSpy }));

    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();

    function Host() {
      usePwaViewportVars();
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() => root.render(createElement(Host)));

    expect(document.documentElement.dataset.kbOpen).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("500px");

    // Simulate keyboard dismissing after native picker with leftover document scroll offset.
    textarea.blur();
    vv.height = 852;
    vv.offsetTop = 18;
    scrollY = 44;
    document.documentElement.scrollTop = 44;
    scrollToSpy.mockClear();
    for (const cb of vvListeners.get("resize") ?? []) cb();
    vi.advanceTimersByTime(32);

    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(document.documentElement.scrollTop).toBe(0);
    expect(document.documentElement.dataset.kbOpen).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("852px");
    expect(document.documentElement.style.getPropertyValue("--omb-vv-top")).toBe("0px");

    // Returning from an OS sheet fires window focus/pageshow; viewport vars and scroll must re-sync cleanly.
    vv.height = 844;
    vv.offsetTop = 12;
    scrollY = 30;
    document.documentElement.scrollTop = 30;
    scrollToSpy.mockClear();
    for (const cb of winListeners.get("focus") ?? []) cb();
    vi.advanceTimersByTime(80);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(document.documentElement.scrollTop).toBe(0);
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("844px");
    expect(document.documentElement.style.getPropertyValue("--omb-vv-top")).toBe("0px");

    vv.height = 852;
    for (const cb of winListeners.get("pageshow") ?? []) cb();
    vi.advanceTimersByTime(80);
    expect(document.documentElement.style.getPropertyValue("--omb-vvh")).toBe("852px");

    flushSync(() => root.unmount());
  });
});
