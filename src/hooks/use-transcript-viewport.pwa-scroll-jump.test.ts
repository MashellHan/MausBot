// Regression suite for PWA / iOS Safari scroll-jump root causes across viewport anchoring,
// olderPending spinner lifecycle, touch/momentum gating, WebKit compositor clobber guard,
// topSentinel stability, followHeldTails, firstFrame fill, and above-viewport async growth.
import type { DependencyList } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const react = vi.hoisted(() => {
  type Committed = { deps?: DependencyList; cleanup?: void | (() => void) };
  type Pending = { slot: number; layout: boolean; deps?: DependencyList; run: () => void | (() => void) };
  const runtime = {
    slots: [] as unknown[],
    cursor: 0,
    dirty: false,
    pending: [] as Pending[],
    deferTransitions: false,
    transitions: [] as (() => void)[],
  };
  const same = (a?: DependencyList, b?: DependencyList) =>
    Boolean(a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index])));
  const effect = (layout: boolean) => (run: () => void | (() => void), deps?: DependencyList) => {
    const slot = runtime.cursor++;
    if (same((runtime.slots[slot] as Committed | undefined)?.deps, deps)) return;
    runtime.pending.push({ slot, layout, deps, run });
  };
  const memo = <T,>(factory: () => T, deps: DependencyList): T => {
    const slot = runtime.cursor++;
    const held = runtime.slots[slot] as { value: T; deps: DependencyList } | undefined;
    if (held && same(held.deps, deps)) return held.value;
    const value = factory();
    runtime.slots[slot] = { value, deps };
    return value;
  };
  const hooks = {
    useState<T>(initial: T | (() => T)) {
      const slot = runtime.cursor++;
      if (!runtime.slots[slot]) {
        const cell = {
          value: typeof initial === "function" ? (initial as () => T)() : initial,
          set: (next: T | ((current: T) => T)) => {
            const value = typeof next === "function" ? (next as (current: T) => T)(cell.value) : next;
            if (Object.is(value, cell.value)) return;
            cell.value = value;
            runtime.dirty = true;
          },
        };
        runtime.slots[slot] = cell;
      }
      const cell = runtime.slots[slot] as { value: T; set: (next: T | ((current: T) => T)) => void };
      return [cell.value, cell.set] as const;
    },
    useRef<T>(initial: T) {
      const slot = runtime.cursor++;
      return (runtime.slots[slot] ??= { current: initial }) as { current: T };
    },
    useMemo: memo,
    useCallback: <T,>(callback: T, deps: DependencyList) => memo(() => callback, deps),
    useEffect: effect(false),
    useLayoutEffect: effect(true),
    startTransition(callback: () => void) {
      if (runtime.deferTransitions) runtime.transitions.push(callback);
      else callback();
    },
  };
  function render(draw: () => void, commit: () => void) {
    for (let pass = 0; pass < 20; pass++) {
      runtime.cursor = 0;
      runtime.dirty = false;
      runtime.pending = [];
      draw();
      if (runtime.dirty) continue;
      commit();
      const pending = [...runtime.pending.filter((e) => e.layout), ...runtime.pending.filter((e) => !e.layout)];
      for (const { slot, deps, run } of pending) {
        (runtime.slots[slot] as Committed | undefined)?.cleanup?.();
        runtime.slots[slot] = { deps, cleanup: run() };
      }
      if (!runtime.dirty) return;
    }
    throw new Error("render did not settle");
  }
  return { runtime, hooks, render };
});
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), ...react.hooks }));

const store = vi.hoisted(() => ({
  state: {
    focusMessage: null as null | { threadId: string; messageId: string; nonce: number; consumed: boolean },
    loadingOlder: {} as Record<string, true>,
  },
  dispatch: (() => {}) as (action: unknown) => void,
}));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", () => ({ useStore: () => store }));
vi.mock("@/lib/focus-message", () => ({ useFocusMessage: () => {} }));

import { useTranscriptViewport } from "./use-transcript-viewport";
import { MOMENTUM_SETTLE_MS, PREPEND_PENDING_ARM_MS } from "./transcript-viewport-anchor";
import { forgetTranscriptPositions } from "@/lib/transcript-follow";
import { TRANSCRIPT_WINDOW_STEP } from "@/lib/transcript-window";

type Row = { id: string; role?: "user" | "bot" };
const makeRows = (count: number, from = 0): Row[] => Array.from({ length: count }, (_, i) => ({ id: `m${from + i}` }));

const ROW_HEIGHT = 60;
let heightOf = (_row: Row) => ROW_HEIGHT;
let topHeaderHeight = 0;

class MobileScroller {
  content = 0;
  scrollTop = 0;
  clientHeight = 844;
  clientWidth = 390;
  get scrollHeight() {
    return topHeaderHeight + this.content;
  }
  get bottom() {
    return Math.max(0, this.scrollHeight - this.clientHeight);
  }
  scrollTo(options: ScrollToOptions) {
    this.scrollTop = Math.max(0, Math.min(options.top ?? this.scrollTop, this.bottom));
  }
  getBoundingClientRect() {
    return { top: 0, bottom: this.clientHeight, height: this.clientHeight };
  }
}

let scroller: MobileScroller;
let frames: FrameRequestCallback[];
let resized: ((entries?: unknown[]) => void)[];
let dispatched: unknown[];
let intersections: { callback: (entries: { isIntersecting: boolean }[]) => void; options?: IntersectionObserverInit }[];
let observerInstantiations = 0;

const transcriptOf = (shown: readonly Row[], drawFrom?: string) => ({
  ownerDocument: { getSelection: () => null },
  querySelectorAll: () => {
    const startIdx = drawFrom ? Math.max(0, shown.findIndex((row) => row.id === drawFrom)) : 0;
    const mounted = shown.slice(startIdx);
    let below = topHeaderHeight;
    return mounted.map((row) => {
      const top = below - scroller.scrollTop;
      const height = heightOf(row);
      below += height;
      return {
        dataset: { mid: row.id },
        getBoundingClientRect: () => ({ top, bottom: top + height, height }),
      };
    });
  },
});

function rowViewportTop(view: ReturnType<typeof mount>, rowId: string): number {
  const nodes = (view.current.transcriptRef.current as unknown as ReturnType<typeof transcriptOf>).querySelectorAll();
  const node = nodes.find((candidate) => candidate.dataset.mid === rowId);
  if (!node) throw new Error(`row ${rowId} is not mounted`);
  return node.getBoundingClientRect().top;
}

type Props = Parameters<typeof useTranscriptViewport<Row>>[0];

function mount(initial: Partial<Props> = {}) {
  let props: Props = { ownerId: "bot", threadId: "thread", messages: makeRows(40, 100), pinOn: [false], ...initial };
  let result!: ReturnType<typeof useTranscriptViewport<Row>>;
  const draw = () => {
    result = useTranscriptViewport(props);
  };
  const commit = () => {
    // Model ChatView/GroupView top sentinel height: 44px spinner when olderPending, 8px otherwise.
    topHeaderHeight = result.olderPending ? 44 : 8;
    const startIdx = result.drawFrom ? Math.max(0, result.windowedMessages.findIndex((row) => row.id === result.drawFrom)) : 0;
    const mounted = result.windowedMessages.slice(startIdx);
    result.scrollRef.current = scroller as unknown as HTMLDivElement;
    result.transcriptRef.current = transcriptOf(result.windowedMessages, result.drawFrom) as unknown as HTMLDivElement;
    result.topSentinelRef.current = {} as HTMLDivElement;
    scroller.content = mounted.reduce((sum, row) => sum + heightOf(row), 0);
    scroller.scrollTop = Math.min(scroller.scrollTop, scroller.bottom);
  };
  const flushFrames = () => {
    const queued = frames;
    frames = [];
    for (const frame of queued) frame(0);
  };
  react.render(draw, commit);
  return {
    get current() {
      return result;
    },
    rerender(next: Partial<Props>) {
      props = { ...props, ...next };
      react.render(draw, commit);
    },
    act(handler: () => void) {
      handler();
      react.render(draw, commit);
    },
    flushFrames() {
      flushFrames();
      react.render(draw, commit);
    },
    unmount() {
      for (const slot of react.runtime.slots) {
        const cleanup = (slot as { cleanup?: unknown } | undefined)?.cleanup;
        if (typeof cleanup === "function") cleanup();
      }
      react.runtime.slots = [];
    },
  };
}

beforeEach(() => {
  react.runtime.slots = [];
  react.runtime.deferTransitions = false;
  react.runtime.transitions = [];
  scroller = new MobileScroller();
  heightOf = () => ROW_HEIGHT;
  topHeaderHeight = 8;
  frames = [];
  resized = [];
  dispatched = [];
  intersections = [];
  observerInstantiations = 0;
  forgetTranscriptPositions();
  store.state.focusMessage = null;
  store.state.loadingOlder = {};
  store.dispatch = (action) => dispatched.push(action);
  vi.stubGlobal("window", {
    innerWidth: 390,
    matchMedia: (query: string) => ({ matches: query === "(pointer: coarse)" }),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const requested: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.push(frame);
    return requested.push(frame);
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames = frames.filter((frame) => frame !== requested[id - 1]);
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: (entries: unknown[]) => void) {
      resized.push((entries: unknown[] = []) => callback(entries));
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options?: IntersectionObserverInit) {
      observerInstantiations += 1;
      intersections.push({ callback, options });
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("HTMLTextAreaElement", class {});
  vi.stubGlobal("HTMLInputElement", class {});
  return () => {
    vi.unstubAllGlobals();
  };
});

describe("PWA mobile scroll-jump root-cause regressions", () => {
  it("keeps reading anchor within 1px and blocks re-entrant loads across olderPending spinner mount -> unmount + 30-row prepend", () => {
    const initial = makeRows(40, 100);
    const view = mount({ messages: initial, hasMore: true });

    // Scroll up near top so an automatic loadOlderMessages triggers.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 300;
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);

    const anchorRowId = "m105";
    const beforeTop = rowViewportTop(view, anchorRowId);

    // Spinner mounts (+36px at top): anchor must stay within 1px AND expandingRef must stay locked.
    store.state.loadingOlder = { thread: true };
    view.rerender({});
    expect(view.current.olderPending).toBe(true);
    expect(Math.abs(rowViewportTop(view, anchorRowId) - beforeTop)).toBeLessThanOrEqual(1);

    // Observer firing again while spinner is visible must NOT dispatch a second load.
    view.act(() => intersections.at(-1)!.callback([{ isIntersecting: true }]));
    expect(dispatched).toHaveLength(1);

    // Spinner hides (-36px) and 30 older rows arrive simultaneously.
    store.state.loadingOlder = {};
    view.rerender({ messages: [...makeRows(30, 70), ...initial], hasMore: true });
    expect(view.current.olderPending).toBe(false);
    expect(Math.abs(rowViewportTop(view, anchorRowId) - beforeTop)).toBeLessThanOrEqual(1);

    // Observer stays connected once without remounting across olderPending transitions.
    expect(observerInstantiations).toBe(1);
    expect(intersections[0]!.options?.rootMargin).toBe("360px 0px 0px 0px");
  });

  it("defers DOM prepend during active touch drag and high-speed momentum, then guards against WebKit scrollTop clobber without chained loads", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const initial = makeRows(40, 100);
      const view = mount({ messages: initial, hasMore: true });

      // User places finger on screen and drags upward near top of transcript.
      view.act(() => {
        scroller.scrollTop = 300;
        view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 200 }] } as never);
        view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 260 }] } as never);
      });
      expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);

      const anchorRowId = "m105";
      const anchorTopDuringDrag = rowViewportTop(view, anchorRowId);

      // Older page arrives while finger is still down: DOM window must NOT prepend into the active gesture.
      const prepended = [...makeRows(30, 70), ...initial];
      view.rerender({ messages: prepended, hasMore: true });
      expect(view.current.windowedMessages[0]?.id).toBe("m100");
      expect(Math.abs(rowViewportTop(view, anchorRowId) - anchorTopDuringDrag)).toBeLessThanOrEqual(1);

      // Finger lifts: wait for the post-touchend settle window before flushing deferred prepends so an immediate flick is never blocked.
      view.act(() => view.current.scrollHandlers.onTouchEnd());
      expect(view.current.windowedMessages[0]?.id).toBe("m100");
      view.act(() => { vi.advanceTimersByTime(MOMENTUM_SETTLE_MS + 10); });
      expect(view.current.windowedMessages[0]?.id).toBe(`m${100 - TRANSCRIPT_WINDOW_STEP}`);
      const anchorTopAfterCommit = rowViewportTop(view, anchorRowId);
      expect(Math.abs(anchorTopAfterCommit - anchorTopDuringDrag)).toBeLessThanOrEqual(1);

      // Simulate WebKit compositor clobbering scrollTop back to 100px on the next frame (with NO new user touch).
      const expectedScrollTop = scroller.scrollTop;
      scroller.scrollTop = 100;
      view.act(() => view.current.scrollHandlers.onScroll());
      // The active compositor guard must restore scrollTop immediately and NEVER trigger a chained loadOlderMessages.
      expect(Math.abs(scroller.scrollTop - expectedScrollTop)).toBeLessThanOrEqual(2);
      expect(Math.abs(rowViewportTop(view, anchorRowId) - anchorTopDuringDrag)).toBeLessThanOrEqual(2);
      expect(dispatched).toHaveLength(1);

      // Even if WebKit clobbers again before rAF without firing scroll, the rAF guard pulls it back.
      scroller.scrollTop = 80;
      const queued = frames;
      frames = [];
      for (const frame of queued) frame(0);
      expect(Math.abs(scroller.scrollTop - expectedScrollTop)).toBeLessThanOrEqual(2);
      expect(dispatched).toHaveLength(1);

      // Momentum gating test: fast upward scroll after touchEnd defers window step until MOMENTUM_SETTLE_MS elapses.
      const hiddenBeforeMomentum = view.current.hiddenCount;
      expect(hiddenBeforeMomentum).toBeGreaterThan(0);
      vi.advanceTimersByTime(500);
      view.act(() => {
        view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 300 }] } as never);
        view.current.scrollHandlers.onTouchEnd();
      });
      scroller.scrollTop = 500;
      view.act(() => view.current.scrollHandlers.onScroll());
      vi.advanceTimersByTime(16);
      scroller.scrollTop = 200; // 300px / 16ms = 18.75 px/ms > MOMENTUM_VELOCITY_PX_PER_MS
      view.act(() => view.current.scrollHandlers.onScroll());
      expect(view.current.hiddenCount).toBe(hiddenBeforeMomentum);

      // Once momentum settles, the deferred earlier step runs with the reader's row anchored.
      const readingDuringMomentum = "m84";
      const momentumRowTop = rowViewportTop(view, readingDuringMomentum);
      view.act(() => {
        vi.advanceTimersByTime(MOMENTUM_SETTLE_MS + 10);
      });
      expect(view.current.hiddenCount).toBeLessThan(hiddenBeforeMomentum);
      expect(Math.abs(rowViewportTop(view, readingDuringMomentum) - momentumRowTop)).toBeLessThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds anchor without jumping when followHeldTails expands a 10-row tail to 30 rows after the user scrolled up", () => {
    const tail10 = makeRows(10, 20);
    // Use taller rows so 10 rows exceed the 844px viewport and allow scrolling up.
    heightOf = () => 140;
    const view = mount({ messages: tail10, hasMore: true });

    // User scrolls up before followHeldTails finishes loading rows 0..19.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 280;
    view.act(() => view.current.scrollHandlers.onScroll());
    const anchorRowId = "m22";
    const beforeTop = rowViewportTop(view, anchorRowId);

    // followHeldTails delivers 20 earlier rows (10 -> 30) without going through loadOlder().
    view.rerender({ messages: [...makeRows(20, 0), ...tail10], hasMore: true });
    expect(view.current.windowedMessages).toHaveLength(30);
    expect(Math.abs(rowViewportTop(view, anchorRowId) - beforeTop)).toBeLessThanOrEqual(1);
  });

  it("gates firstFrame (20 -> full window) expansion while user is touching and anchors by rowId once released", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("document", { addEventListener: () => {}, removeEventListener: () => {}, getSelection: () => null });
    try {
      const view = mount({ messages: makeRows(60, 0) });
      expect(view.current.drawFrom).toBe("m40");

      // User starts dragging up before firstFrame finishes expanding.
      view.act(() => {
        view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 300 }] } as never);
        view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 340 }] } as never);
      });
      scroller.scrollTop = 180;
      view.act(() => view.current.scrollHandlers.onScroll());
      const anchorRowId = "m43";
      const beforeTop = rowViewportTop(view, anchorRowId);

      // afterPaint fires while finger is still down: expansion must wait for touchEnd.
      view.flushFrames();
      vi.advanceTimersByTime(10);
      view.rerender({});
      expect(view.current.drawFrom).toBe("m40");
      expect(Math.abs(rowViewportTop(view, anchorRowId) - beforeTop)).toBeLessThanOrEqual(1);

      // Finger lifts: once the post-touch settle window elapses with no momentum flick, firstFrame expands and anchors m43 within 1px.
      view.act(() => view.current.scrollHandlers.onTouchEnd());
      expect(view.current.drawFrom).toBe("m40");
      view.act(() => { vi.advanceTimersByTime(MOMENTUM_SETTLE_MS + 10); });
      expect(view.current.drawFrom).toBeUndefined();
      expect(Math.abs(rowViewportTop(view, anchorRowId) - beforeTop)).toBeLessThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("compensates scrollTop within 1px when an above-viewport row grows asynchronously (+300px) under overflow-anchor:none", () => {
    const heights = new Map<string, number>();
    heightOf = (row) => heights.get(row.id) ?? ROW_HEIGHT;
    const view = mount({ messages: makeRows(50, 0) });

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 1_200; // m20 at top of viewport
    view.act(() => view.current.scrollHandlers.onScroll());

    const readingRowId = "m20";
    const beforeTop = rowViewportTop(view, readingRowId);
    const scrollBefore = scroller.scrollTop;

    // Row m5 (above the viewport) grows by +300px when an image or Mermaid diagram finishes rendering.
    heights.set("m5", ROW_HEIGHT + 300);
    scroller.content = view.current.windowedMessages.reduce((sum, row) => sum + heightOf(row), 0);
    view.act(() => {
      for (const callback of resized) callback([]);
    });

    expect(scroller.scrollTop).toBe(scrollBefore + 300);
    expect(Math.abs(rowViewportTop(view, readingRowId) - beforeTop)).toBeLessThanOrEqual(1);
    expect(dispatched).toEqual([]);
  });

  it("releases expanding lock when loadOlderMessages returns 0 rows or never flips olderPending to true", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const initial = makeRows(40, 100);
      const view = mount({ messages: initial, hasMore: true });

      view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
      scroller.scrollTop = 200;
      view.act(() => view.current.scrollHandlers.onScroll());
      expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);

      // Store never sets loadingOlder[thread] = true (e.g. sync no-op / empty return / hydrate cleared loadingOlder).
      vi.advanceTimersByTime(PREPEND_PENDING_ARM_MS + 20);

      // Subsequent upward scroll must NOT be deadlocked and must dispatch again.
      scroller.scrollTop = 260;
      view.act(() => view.current.scrollHandlers.onScroll());
      scroller.scrollTop = 120;
      view.act(() => view.current.scrollHandlers.onScroll());
      expect(dispatched).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not intercept a real upward momentum flick arriving right after touchEnd with compositorGuard", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const initial = makeRows(40, 100);
      const view = mount({ messages: initial, hasMore: true });

      // User drags upward near top; older rows arrive while finger is still down (deferred).
      view.act(() => {
        scroller.scrollTop = 320;
        view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 200 }] } as never);
        view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 260 }] } as never);
      });
      view.rerender({ messages: [...makeRows(30, 70), ...initial], hasMore: true });
      expect(view.current.windowedMessages[0]?.id).toBe("m100");

      // Finger lifts into a fast upward flick: momentum scroll arrives 16ms later.
      view.act(() => view.current.scrollHandlers.onTouchEnd());
      expect(view.current.windowedMessages[0]?.id).toBe("m100");
      vi.advanceTimersByTime(16);
      scroller.scrollTop = 180;
      view.act(() => view.current.scrollHandlers.onScroll());

      // The real flick must move freely (never snapped back to 320px by compositorGuard) and keep prepend deferred.
      expect(scroller.scrollTop).toBe(180);
      expect(view.current.windowedMessages[0]?.id).toBe("m100");

      // Once the momentum flick finishes and settles, the deferred prepend commits and preserves the flick's landing row.
      const landingRowId = "m103";
      const landingTop = rowViewportTop(view, landingRowId);
      view.act(() => { vi.advanceTimersByTime(MOMENTUM_SETTLE_MS + 10); });
      expect(view.current.windowedMessages[0]?.id).toBe(`m${100 - TRANSCRIPT_WINDOW_STEP}`);
      expect(Math.abs(rowViewportTop(view, landingRowId) - landingTop)).toBeLessThanOrEqual(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
