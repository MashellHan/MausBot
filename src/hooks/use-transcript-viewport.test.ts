// Runs against a small stand-in for React's hooks (no DOM) and a scroller whose height is its mounted row count.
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
    strictDoubleRender: false,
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
  /** A render-phase update re-renders before committing, as React does; layout effects run before passive ones. */
  function render(draw: () => void, commit: () => void) {
    for (let pass = 0; pass < 20; pass++) {
      runtime.cursor = 0;
      runtime.dirty = false;
      runtime.pending = [];
      if (runtime.strictDoubleRender) {
        // React StrictMode invokes render twice with the same committed state before applying queued render-phase updates.
        const snapshot = runtime.slots.map((slot) =>
          slot && typeof slot === "object" && "set" in slot && "value" in slot
            ? { cell: slot as { value: unknown }, value: (slot as { value: unknown }).value }
            : null,
        );
        draw();
        for (const entry of snapshot) {
          if (entry) entry.cell.value = entry.value;
        }
        runtime.cursor = 0;
        runtime.dirty = false;
        runtime.pending = [];
      }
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
  function flushTransitions(draw: () => void, commit: () => void) {
    const queued = runtime.transitions;
    runtime.transitions = [];
    for (const run of queued) run();
    if (runtime.dirty) render(draw, commit);
  }
  return { runtime, hooks, render, flushTransitions };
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
// Scrolling a hit into view needs the real DOM; this suite checks the window around it.
vi.mock("@/lib/focus-message", () => ({ useFocusMessage: () => {} }));

import { useTranscriptViewport } from "./use-transcript-viewport";
import { TRANSCRIPT_WINDOW_MAX, TRANSCRIPT_WINDOW_STEP } from "@/lib/transcript-window";
import { forgetTranscriptPositions, rememberTranscriptPosition } from "@/lib/transcript-follow";
import { noteLiveReplyEvent, resetLiveReplies } from "@/state/live-reply";
import { keepReadingPlaceFor } from "@/lib/drafts";
import type { RuntimeEvent } from "../../shared/runtime-events";

type Row = { id: string; role?: "user" | "bot"; liveSendNonce?: number; outboxRestored?: boolean };
const rows = (count: number, from = 0): Row[] => Array.from({ length: count }, (_, index) => ({ id: `m${from + index}` }));

const ROW = 50;
let heightOf = (_row: Row) => ROW;
class Scroller {
  rows = 0;
  content = 0;
  extra = 0;
  scrollTop = 0;
  clientHeight = 400;
  clientWidth = 400;
  calls: ScrollToOptions[] = [];
  get scrollHeight() {
    return this.content + this.extra;
  }
  get bottom() {
    return Math.max(0, this.scrollHeight - this.clientHeight);
  }
  scrollTo(options: ScrollToOptions) {
    this.calls.push(options);
    this.scrollTop = Math.max(0, Math.min(options.top ?? this.scrollTop, this.bottom));
  }
  getBoundingClientRect() {
    return { top: 0, bottom: this.clientHeight, height: this.clientHeight };
  }
}

/** The mounted rows, each `heightOf` tall (ROW unless a test says otherwise), laid out from the scroller's top. */
const transcriptOf = (shown: readonly Row[]) => ({
  ownerDocument: { getSelection: () => null },
  querySelectorAll: () => {
    let below = 0;
    return shown.map((row) => {
      const top = below - scroller.scrollTop, height = heightOf(row);
      below += height;
      return { dataset: { mid: row.id }, getBoundingClientRect: () => ({ top, bottom: top + height, height }) };
    });
  },
});

type Props = Parameters<typeof useTranscriptViewport<Row>>[0];
let scroller: Scroller;
let frames: FrameRequestCallback[];
let keyListeners: Set<(event: Partial<KeyboardEvent>) => void>;
let observers: number;
let resized: ((entries?: unknown[]) => void)[];
let observed: unknown[];
let dispatched: unknown[];
let intersections: ((entries: { isIntersecting: boolean }[]) => void)[];

function mount(initial: Partial<Props> = {}) {
  let props: Props = { ownerId: "bot", threadId: "thread", messages: rows(10), pinOn: [false], ...initial };
  let result!: ReturnType<typeof useTranscriptViewport<Row>>;
  const draw = () => {
    result = useTranscriptViewport(props);
  };
  // React's commit before layout effects; a browser clamps scrollTop when content gets shorter.
  const commit = () => {
    result.scrollRef.current = scroller as unknown as HTMLDivElement;
    result.transcriptRef.current = transcriptOf(result.windowedMessages) as unknown as HTMLDivElement;
    result.topSentinelRef.current = {} as HTMLDivElement;
    scroller.rows = result.windowedMessages.length;
    scroller.content = result.windowedMessages.reduce((sum, row) => sum + heightOf(row), 0);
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
      flushFrames();
    },
    flushTransitions() {
      react.flushTransitions(draw, commit);
      flushFrames();
    },
    unmount,
  };
}

/** Runs every committed effect's cleanup, as an unmount does. */
function unmount() {
  for (const slot of react.runtime.slots) {
    const cleanup = (slot as { cleanup?: unknown } | undefined)?.cleanup;
    if (typeof cleanup === "function") cleanup();
  }
  react.runtime.slots = [];
}

beforeEach(() => {
  react.runtime.slots = [];
  react.runtime.deferTransitions = false;
  react.runtime.transitions = [];
  react.runtime.strictDoubleRender = false;
  scroller = new Scroller();
  heightOf = () => ROW;
  frames = [];
  keyListeners = new Set();
  observers = 0;
  resized = [];
  observed = [];
  dispatched = [];
  intersections = [];
  forgetTranscriptPositions();
  resetLiveReplies();
  store.state.focusMessage = null;
  store.state.loadingOlder = {};
  store.dispatch = (action) => dispatched.push(action);
  vi.stubGlobal("window", {
    addEventListener: (_: string, listener: (event: Partial<KeyboardEvent>) => void) => keyListeners.add(listener),
    removeEventListener: (_: string, listener: (event: Partial<KeyboardEvent>) => void) => keyListeners.delete(listener),
  });
  const requested: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => { frames.push(frame); return requested.push(frame); });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames = frames.filter((frame) => frame !== requested[id - 1]); });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: (entries: unknown[]) => void) {
      observers++;
      resized.push((entries: unknown[] = []) => callback(entries));
    }
    observe(target: unknown) {
      observed.push(target);
    }
    disconnect() {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersections.push(callback);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("HTMLTextAreaElement", class {});
  vi.stubGlobal("HTMLInputElement", class {});
  return () => {
    unmount();
    vi.unstubAllGlobals();
  };
});

const press = (key: string, target: unknown = {}) => {
  for (const listener of keyListeners) listener({ key, target } as unknown as KeyboardEvent);
};

describe("transcript viewport", () => {
  it("follows new rows to the bottom until the reader scrolls up", () => {
    const view = mount({ messages: rows(10) });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    view.rerender({ messages: rows(11) });
    expect(scroller.scrollTop).toBe(11 * ROW - 400);

    scroller.extra = 80;
    view.rerender({ pinOn: [true] });
    expect(scroller.scrollTop).toBe(11 * ROW + 80 - 400);

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(view.current.following).toBe(false);
    const reading = scroller.scrollTop;
    view.rerender({ messages: rows(12) });
    expect(scroller.scrollTop).toBe(reading);
  });

  it("treats scrollbar grabs, scroll keys and a dragging finger as leaving the bottom", () => {
    const view = mount({ messages: rows(30) });
    view.act(() =>
      view.current.scrollHandlers.onPointerDown({ target: scroller, nativeEvent: { offsetX: 404 } } as never),
    );
    expect(view.current.following).toBe(false);

    view.act(() => {
      scroller.scrollTop = 200;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(false);
    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(true);

    view.act(() => press("ArrowUp", new HTMLTextAreaElement()));
    expect(view.current.following).toBe(true);
    view.act(() => press("PageUp"));
    expect(view.current.following).toBe(false);

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: 30 } as never));
    expect(view.current.following).toBe(true);
    view.act(() => view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never));
    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 110 }] } as never));
    expect(view.current.following).toBe(false);
  });

  it("mounts only the last window of a long thread and re-tails it when another thread opens", () => {
    const view = mount({ messages: rows(300) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.hiddenCount).toBe(180);

    view.act(() => view.current.showEarlier());
    expect(view.current.hiddenCount).toBe(180 - TRANSCRIPT_WINDOW_STEP);

    view.rerender({ threadId: "other", messages: [{ id: "ask", role: "user" }, ...rows(299, 1_001)] });
    expect(view.current.transcriptKey).toBe("bot:other");
    expect(view.current.hiddenCount).toBe(180);
    expect(view.current.windowedMessages[0]?.id).toBe("m1180");
  });

  it("keeps the open card work rests on drawn however many rows follow it", () => {
    const rests = (row: Row) => row.id === "card";
    const thread = [...rows(5), { id: "card" }, ...rows(200, 5)];
    const view = mount({ messages: thread, rests });
    expect(view.current.hiddenCount).toBe(thread.length - 120);
    expect(view.current.windowedMessages[0]?.id).toBe("card");
    expect(view.current.windowedMessages.slice(1)).toEqual(thread.slice(-120));

    view.rerender({ messages: thread, rests: () => false });
    expect(view.current.windowedMessages).toEqual(thread.slice(-120));
  });

  it("keeps the window bounded while the reader follows new rows", () => {
    const view = mount({ messages: rows(300) });
    for (let total = 301; total <= 900; total++) {
      view.rerender({ messages: rows(total) });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(120);
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages[0]?.id).toBe("m780");
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m899");
    expect(view.current.hiddenCount).toBe(780);
  });

  it("keeps the person's newest message mounted while a long turn follows it", () => {
    let thread: Row[] = [...rows(30), { id: "ask", role: "user" }];
    const view = mount({ messages: thread });
    for (let step = 0; step < 150; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.map((row) => row.id)).toContain("ask");
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages[0]?.id).toBe("ask");
    expect(view.current.windowedMessages).toHaveLength(151);

    view.rerender({ messages: [...thread, { id: "ask2", role: "user" }] });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("ask2");
  });

  it("keeps the person's newest message mounted when many steps arrive at once", () => {
    const asked: Row[] = [...rows(30), { id: "ask", role: "user" }];
    const view = mount({ messages: asked });
    view.rerender({ messages: [...asked, ...rows(150, 100)] });
    expect(view.current.windowedMessages[0]?.id).toBe("ask");
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps the window to two windows while one long stretch follows a single message", () => {
    let thread: Row[] = [{ id: "ask", role: "user" }];
    const view = mount({ messages: thread });
    for (let step = 0; step < 600; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(2 * 120);
      expect(view.current.following).toBe(true);
      expect(scroller.scrollTop).toBe(scroller.bottom);
      if (thread.length <= 2 * 120) expect(view.current.windowedMessages[0]?.id).toBe("ask");
    }
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("step599");
  });

  it("does not hold for a message that is already above the window", () => {
    let thread: Row[] = [...rows(30), { id: "ask", role: "user" }, ...rows(200, 1_000)];
    const view = mount({ messages: thread });
    expect(view.current.hiddenCount).toBe(111);
    for (let step = 0; step < 300; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(120);
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages.at(-1)?.id).toBe("step299");
  });

  it("holds the reader's rows once they have scrolled away, drawing new rows only up to the window's cap", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 2_000;
    for (let total = 301; total <= 900; total++) view.rerender({ messages: rows(total) });
    expect(view.current.hiddenCount).toBe(180);
    expect(view.current.windowedMessages).toHaveLength(TRANSCRIPT_WINDOW_MAX);
    expect(view.current.laterCount).toBe(900 - 180 - TRANSCRIPT_WINDOW_MAX);
    expect(scroller.scrollTop).toBe(2_000);
  });

  it("slides back to the latest window when the reader returns to the bottom", () => {
    const view = mount({ messages: rows(300) });
    while (view.current.windowedMessages.length < TRANSCRIPT_WINDOW_MAX) view.act(() => view.current.showEarlier());
    view.act(() => {
      scroller.scrollTop = 1_000;
      view.current.scrollHandlers.onScroll();
    });
    view.rerender({ messages: rows(301) });
    expect(view.current.hiddenCount).toBe(60);
    expect(view.current.laterCount, "the row past the cap waits below a reader up the page").toBe(1);

    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
      view.current.scrollHandlers.onWheel({ deltaY: 40 } as never);
    });
    expect(view.current.following, "the bottom of a window short of the newest row is not the end").toBe(false);
    expect(view.current.laterCount).toBe(0);
    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(true);
    expect(view.current.hiddenCount).toBe(181);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("lets the oldest rows go instead when rows arrive under a reader near the bottom", () => {
    let thread = rows(300);
    const view = mount({ messages: thread });
    view.act(() => view.current.showEarlier());
    view.act(() => {
      scroller.scrollTop = scroller.bottom - 200;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(false);
    for (let step = 0; step < 300; step++) {
      scroller.scrollTop = Math.max(0, scroller.bottom - 200);
      const reading = view.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id;
      thread = [...thread, { id: `new${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX);
      expect(view.current.laterCount).toBe(0);
      expect(view.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id).toBe(reading);
    }
    expect(view.current.windowedMessages.at(-1)?.id).toBe("new299");
  });

  it("shows the tail of a thread that shrinks under the window, following or not", () => {
    const view = mount({ messages: rows(300) });
    view.rerender({ messages: rows(400) });
    view.rerender({ messages: rows(150) });
    expect(view.current.hiddenCount).toBe(30);
    expect(view.current.windowedMessages).toHaveLength(120);

    view.act(() => press("PageUp"));
    view.rerender({ messages: rows(20) });
    expect(view.current.hiddenCount).toBe(0);
    expect(view.current.windowedMessages).toHaveLength(20);
  });

  it("re-tails a following window when the thread shrinks but still reaches past its start", () => {
    const view = mount({ messages: rows(300) });
    view.rerender({ messages: rows(620) });
    expect(view.current.hiddenCount).toBe(500);

    const branch: Row[] = [...rows(450), { id: "ask", role: "user" }, ...rows(109, 2_000)];
    view.rerender({ messages: branch });
    expect(view.current.hiddenCount).toBe(440);
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("ask");
    expect(scroller.scrollTop).toBe(scroller.bottom);

    view.act(() => press("PageUp"));
    view.rerender({ messages: rows(500) });
    expect(view.current.hiddenCount).toBe(440);
  });

  it("shows earlier rows without moving the row under the reader", () => {
    const view = mount({ messages: rows(300) });
    scroller.scrollTop = 1_000;
    view.act(() => view.current.showEarlier());
    expect(view.current.windowedMessages[0]?.id).toBe(`m${180 - TRANSCRIPT_WINDOW_STEP}`);
    expect(scroller.scrollTop).toBe(1_000 + TRANSCRIPT_WINDOW_STEP * ROW);
    expect(view.current.following).toBe(false);
  });

  it("keeps the reader's row in place when an older page arrives from the server", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);
    expect(view.current.following).toBe(false);

    store.state.loadingOlder = { thread: true };
    view.rerender({});
    expect(view.current.olderPending).toBe(true);

    store.state.loadingOlder = {};
    view.rerender({ messages: [...rows(50, 50), ...rows(50, 100)] });
    expect(view.current.olderPending).toBe(false);
    expect(scroller.scrollTop).toBe(300 + TRANSCRIPT_WINDOW_STEP * ROW);
  });

  it("drops a height capture taken in the thread the reader left", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    view.rerender({ threadId: "other", messages: rows(80, 500) });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(scroller.scrollTop).not.toBe(300);
  });

  it("drops the capture on a switch even when the next thread opens on the same first row", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    view.rerender({ threadId: "other" });
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(view.current.following).toBe(true);
    view.rerender({ threadId: "thread", messages: [...rows(50, 50), ...rows(50, 100)] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("opens a bounded window around a search result and pages forward from it", () => {
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 1, consumed: false };
    const view = mount({ messages: rows(300) });
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("m10");
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.laterCount).toBe(180);
    expect(view.current.following).toBe(false);

    view.act(() => view.current.showLater());
    expect(view.current.laterCount).toBe(180 - TRANSCRIPT_WINDOW_STEP);
  });

  it("keeps the reader's row in place when the rows let go above them leave the content shorter than where they were", () => {
    heightOf = (row) => Number(row.id.slice(1)) < 1_000 ? 8 * ROW : ROW;
    store.state.focusMessage = { threadId: "thread", messageId: "m1000", nonce: 1, consumed: false };
    const view = mount({ messages: rows(3_000) });
    const reading = () => {
      const top = (view.current.transcriptRef.current as unknown as ReturnType<typeof transcriptOf>).querySelectorAll()
        .find((row) => row.getBoundingClientRect().bottom > 0)!;
      return { id: top.dataset.mid, offset: top.getBoundingClientRect().top };
    };
    const scrollTo = (top: number) => view.act(() => {
      scroller.scrollTop = top;
      view.current.scrollHandlers.onScroll();
    });
    while (view.current.windowedMessages.length < TRANSCRIPT_WINDOW_MAX) {
      scrollTo(scroller.bottom - 2_000);
      scrollTo(scroller.bottom - 100);
    }
    scrollTo(scroller.bottom - 2_000);
    scroller.scrollTop = scroller.bottom - 500;
    const before = reading();
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(view.current.windowedMessages[0]?.id, "the step let tall rows go above the reader").toBe(`m${940 + TRANSCRIPT_WINDOW_STEP}`);
    expect(reading()).toEqual(before);
  });

  it("pages on past a search result as the reader scrolls down, and follows only from the newest row", () => {
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 1, consumed: false };
    const view = mount({ messages: rows(300) });
    while (view.current.windowedMessages.length < TRANSCRIPT_WINDOW_MAX) {
      view.act(() => view.current.scrollHandlers.onWheel({ deltaY: 40 } as never));
      view.act(() => {
        scroller.scrollTop = scroller.bottom;
        view.current.scrollHandlers.onScroll();
      });
    }
    expect(view.current.following).toBe(false);
    expect(view.current.windowedMessages[0]?.id).toBe("m0");
    expect(view.current.laterCount).toBe(60);
    view.rerender({ messages: rows(301) });
    expect(view.current.laterCount).toBe(61);
    expect(view.current.showJumpToLatest || view.current.following).toBe(false);
  });

  it("jumps back to the latest rows and resumes following", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.showEarlier());
    expect(view.current.following).toBe(false);

    view.act(() => view.current.jumpToLatest());
    expect(view.current.following).toBe(true);
    expect(view.current.hiddenCount).toBe(180);
    expect(scroller.calls.at(-1)).toEqual({ top: 120 * ROW, behavior: "smooth" });
  });

  it("jumps without the smooth animation when motion is reduced", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.showEarlier());
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }),
    });
    view.act(() => view.current.jumpToLatest());
    expect(view.current.following).toBe(true);
    expect(scroller.calls.at(-1)).toEqual({ top: 120 * ROW, behavior: "auto" });
  });

  it("keeps following a transcript too short to scroll, so Jump to latest never shows over nothing", () => {
    const view = mount({ messages: rows(4) });
    expect(scroller.scrollHeight).toBeLessThan(scroller.clientHeight);
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    view.act(() => press("PageUp"));
    view.act(() => press("ArrowUp"));
    view.act(() => view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never));
    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 200 }] } as never));
    expect(view.current.following).toBe(true);
  });

  it("reveals earlier rows on an upward scroll when the shown rows are too short to scroll (#4365)", () => {
    // Hidden tool steps can leave a whole window shorter than the screen: no scrollbar, so no scroll events.
    scroller.clientHeight = 20_000;
    const view = mount({ messages: rows(300) });
    expect(view.current.hiddenCount).toBe(180);
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(view.current.hiddenCount).toBe(180 - TRANSCRIPT_WINDOW_STEP);
    view.act(() => view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never));
    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 200 }] } as never));
    expect(view.current.hiddenCount).toBe(180 - 2 * TRANSCRIPT_WINDOW_STEP);
  });

  it("loads an older page on an upward scroll when the whole thread so far is too short to scroll (#4365)", () => {
    scroller.clientHeight = 10_000;
    const view = mount({ messages: rows(50), hasMore: true });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);
  });

  it("keeps following when arrow keys move through a menu or list", () => {
    const view = mount({ messages: rows(30) });
    const inMenu = { closest: (selector: string) => (selector.includes('[role="menu"]') ? {} : null) };
    view.act(() => press("ArrowUp", inMenu));
    view.act(() => press("Home", inMenu));
    view.act(() => press("PageUp", inMenu));
    expect(view.current.following).toBe(true);
    view.act(() => press("ArrowUp", { closest: () => null }));
    expect(view.current.following).toBe(false);
  });

  it("re-arms following when another bot or room opens", () => {
    const view = mount({ messages: rows(30) });
    view.act(() => press("PageUp"));
    expect(view.current.following).toBe(false);
    view.rerender({ ownerId: "other-bot", threadId: "other", messages: rows(30, 100) });
    expect(view.current.following).toBe(true);
  });

  it("re-arms following when the same bot opens another thread", () => {
    const view = mount({ messages: rows(30) });
    view.act(() => press("PageUp"));
    scroller.scrollTop = 200;
    scroller.calls = [];
    expect(view.current.following).toBe(false);
    view.rerender({ threadId: "other", messages: rows(30, 100) });
    expect(view.current.transcriptKey).toBe("bot:other");
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(scroller.calls).toHaveLength(1);
  });

  it("still stops following when a search jump lands in the thread just opened", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => press("PageUp"));
    scroller.calls = [];
    store.state.focusMessage = { threadId: "other", messageId: "m10", nonce: 1, consumed: false };
    view.rerender({ threadId: "other", messages: rows(300) });
    expect(view.current.following).toBe(false);
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("m10");
    expect(scroller.calls).toHaveLength(0);
  });

  it("watches the transcript for growth only while it is on screen", () => {
    const view = mount({ messages: rows(10), transcriptShown: false });
    expect(observers).toBe(0);
    view.rerender({ transcriptShown: true });
    expect(observers).toBe(1);
  });

  it("automatically expands earlier windowed messages when user scrolls near the top", () => {
    const view = mount({ messages: rows(300) });
    expect(view.current.hiddenCount).toBe(180);

    view.act(() => {
      scroller.scrollTop = 200;
      view.current.scrollHandlers.onWheel({ deltaY: -40 } as never);
      view.current.scrollHandlers.onScroll();
    });

    expect(view.current.hiddenCount).toBe(180 - TRANSCRIPT_WINDOW_STEP);
  });

  it("automatically loads older messages from server when at top of window and hasMore is true", () => {
    const view = mount({ messages: rows(50), hasMore: true });
    expect(view.current.hiddenCount).toBe(0);

    view.act(() => {
      scroller.scrollTop = 150;
      view.current.scrollHandlers.onWheel({ deltaY: -40 } as never);
      view.current.scrollHandlers.onScroll();
    });

    expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);
  });
});

describe("a long conversation read from its end to its start and back", () => {
  const topId = (view: ReturnType<typeof mount>) => view.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id;
  const scrollTo = (view: ReturnType<typeof mount>, top: number) => view.act(() => {
    scroller.scrollTop = top;
    view.current.scrollHandlers.onScroll();
  });
  /** Scrolls to `top` and returns the row the reader sees there, read before the window steps. */
  const readAt = (view: ReturnType<typeof mount>, top: number) => {
    scroller.scrollTop = top;
    const reading = topId(view);
    view.act(() => view.current.scrollHandlers.onScroll());
    return reading;
  };

  it("draws a bounded window all the way up and down, with the row under the reader held in place at each step", () => {
    const view = mount({ messages: rows(3_000) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    let steps = 0;
    while (view.current.hiddenCount > 0 && steps++ < 200) {
      scrollTo(view, 900);
      const reading = readAt(view, 200);
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX);
      expect(topId(view), "the row at the top stays the row at the top").toBe(reading);
    }
    expect(view.current.windowedMessages[0]?.id).toBe("m0");
    expect(view.current.windowedMessages).toHaveLength(TRANSCRIPT_WINDOW_MAX);
    expect(view.current.laterCount).toBe(3_000 - TRANSCRIPT_WINDOW_MAX);
    expect(view.current.following).toBe(false);

    steps = 0;
    while (view.current.laterCount > 0 && steps++ < 200) {
      scrollTo(view, scroller.bottom - 900);
      const reading = readAt(view, scroller.bottom - 100);
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX);
      expect(topId(view), "the row at the top stays the row at the top").toBe(reading);
      expect(view.current.following, "no follow before the newest row").toBe(false);
    }
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m2999");
    scrollTo(view, scroller.bottom);
    expect(view.current.following).toBe(true);
    expect(view.current.windowedMessages).toHaveLength(120);
  });

  it("does not undo Show later when the top sentinel is still nearby", () => {
    heightOf = () => 4;
    store.state.focusMessage = { threadId: "thread", messageId: "m300", nonce: 1, consumed: false };
    const view = mount({ messages: rows(600) });
    for (let drawn = view.current.windowedMessages.length; drawn < TRANSCRIPT_WINDOW_MAX; drawn += TRANSCRIPT_WINDOW_STEP) {
      view.act(() => view.current.showEarlier());
    }
    scroller.scrollTop = scroller.bottom;
    const before = view.current.laterCount;
    view.act(() => view.current.showLater());
    view.act(() => intersections.at(-1)!([{ isIntersecting: true }]));
    expect(view.current.laterCount).toBe(before - TRANSCRIPT_WINDOW_STEP);
  });

  it("keeps stepping up when the top sentinel reports between a step's commit and the observer's next subscription", () => {
    const view = mount({ messages: rows(600) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    const observedBeforeStep = intersections.at(-1)!;
    scrollTo(view, 100);
    expect(view.current.hiddenCount).toBe(480 - TRANSCRIPT_WINDOW_STEP);

    view.act(() => observedBeforeStep([{ isIntersecting: true }]));
    const afterReport = view.current.hiddenCount;
    scrollTo(view, scroller.scrollTop + 100);
    scrollTo(view, 50);
    expect(view.current.hiddenCount).toBeLessThan(afterReport);
  });

  it("never lets go of a row on screen when rows that draw nothing make the whole window shorter than the view", () => {
    // Turns of a question, 110 folded tool steps and a short answer; the newest answer is five views tall.
    heightOf = (row) => {
      const index = Number(row.id.slice(1));
      return index === 599 ? 2_000 : index % 112 === 0 || index % 112 === 111 ? 50 : 0;
    };
    const view = mount({ messages: rows(600) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    const onScreen = () => {
      let below = 0;
      return view.current.windowedMessages.filter((row) => {
        const top = below;
        below += heightOf(row);
        return heightOf(row) > 0 && top < scroller.scrollTop + scroller.clientHeight && below > scroller.scrollTop;
      }).map((row) => row.id);
    };
    /** Moves the view by `by` and checks the window step that follows keeps every row on screen at that moment. */
    const wheel = (by: number) => {
      scroller.scrollTop = Math.max(0, Math.min(scroller.bottom, scroller.scrollTop + by));
      const shown = onScreen();
      view.act(() => {
        view.current.scrollHandlers.onWheel({ deltaY: by } as never);
        view.current.scrollHandlers.onScroll();
      });
      expect(view.current.windowedMessages.map((row) => row.id)).toEqual(expect.arrayContaining(shown));
    };
    for (let step = 0; step < 200 && view.current.hiddenCount > 0; step++) wheel(-100);
    expect(view.current.hiddenCount).toBe(0);
    for (let step = 0; step < 200 && view.current.laterCount > 0; step++) wheel(100);
    expect(view.current.laterCount).toBe(0);
  });

  it("keeps a window of held pages bounded as older pages arrive from the server", () => {
    let held = rows(200, 2_800);
    const view = mount({ messages: held, hasMore: true });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    for (let page = 13; page >= 0; page--) {
      while (view.current.hiddenCount > 0) {
        scrollTo(view, 900);
        scrollTo(view, 100);
      }
      dispatched = [];
      scrollTo(view, 900);
      scrollTo(view, 100);
      expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);
      const reading = topId(view);
      held = [...rows(200, page * 200), ...held];
      view.rerender({ messages: held, hasMore: page > 0 });
      expect(topId(view), "the row at the top stays the row at the top").toBe(reading);
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX);
    }
    expect(held).toHaveLength(3_000);
  });

  it("lets go of the rows paged in above the window when the reader leaves", () => {
    const view = mount({ messages: rows(3_000) });
    view.act(() => view.current.showEarlier());
    const windowFirst = view.current.windowedMessages[0]!.id;
    dispatched = [];
    view.rerender({ threadId: "other", messages: rows(10, 9_000) });
    expect(dispatched).toEqual([{ type: "trimHeldMessages", threadId: "thread", keepFromId: windowFirst }]);
  });
});

describe("following a reply and coming back to a conversation", () => {
  /** What a ResizeObserver reports: the transcript's or the scroller's new box. */
  const relayout = (entries: { target: unknown; contentRect: { width: number; height: number } }[]) => {
    for (const callback of resized) callback(entries);
  };
  const readUpTo = (view: ReturnType<typeof mount>, scrollTop: number) => {
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    view.act(() => {
      scroller.scrollTop = scrollTop;
      view.current.scrollHandlers.onScroll();
    });
  };

  it("opens every switched conversation at its latest message even if previously scrolled up", () => {
    const view = mount({ messages: rows(300) });
    readUpTo(view, 1_000);
    expect(view.current.following).toBe(false);

    view.rerender({ threadId: "other", messages: rows(50, 5_000) });
    expect(view.current.following, "a conversation never read opens at its end").toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    view.rerender({ threadId: "thread", messages: rows(300) });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(view.current.showJumpToLatest).toBe(false);
  });

  it("opens at the end a conversation the reader left following, even after it grew", () => {
    const view = mount({ messages: rows(40) });
    view.rerender({ threadId: "other", messages: rows(40, 5_000) });
    readUpTo(view, 200);
    view.rerender({ threadId: "thread", messages: rows(60) });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("follows the end again when the person sends a message, wherever they were reading", () => {
    const view = mount({ messages: rows(60) });
    readUpTo(view, 300);
    expect(view.current.following).toBe(false);
    view.rerender({ messages: [...rows(60), { id: "optimistic-1", role: "user", liveSendNonce: 1 }] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("does not jump to the bottom when a persisted outbox row is restored without a live send nonce", () => {
    const view = mount({ messages: rows(60) });
    readUpTo(view, 300);
    expect(view.current.following).toBe(false);
    view.rerender({ messages: [...rows(60), { id: "optimistic-restored", role: "user", outboxRestored: true }] });
    expect(view.current.following).toBe(false);
  });

  it("keeps the reader's place when they send from the Cite card", () => {
    const view = mount({ messages: rows(60) });
    readUpTo(view, 300);
    keepReadingPlaceFor("cited");
    view.rerender({ messages: [...rows(60), { id: "optimistic-cited", role: "user", liveSendNonce: 1 }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(300);
  });

  it("lets go of the end for a Cite-card send from a reader still following but scrolled off it", () => {
    const view = mount({ messages: rows(60) });
    expect(view.current.following).toBe(true);
    view.act(() => {
      scroller.scrollTop = 300;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following, "a scroll alone does not let go of the end").toBe(true);
    keepReadingPlaceFor("cited-off-end");
    view.rerender({ messages: [...rows(60), { id: "optimistic-cited-off-end", role: "user", liveSendNonce: 2 }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(300);
  });

  it("does not follow a message someone else sent while the reader is up the page", () => {
    const view = mount({ messages: rows(60) });
    readUpTo(view, 300);
    view.rerender({ messages: [...rows(60), { id: "from-a-teammate", role: "user" }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(300);
  });

  it("glides after a growing reply while following, lands at once otherwise, and never pulls a reader down", () => {
    const view = mount({ messages: rows(20) });
    const grow = () => {
      scroller.extra += 30;
      for (const callback of resized) callback();
    };
    grow();
    expect(scroller.calls.at(-1)).toEqual({ top: scroller.scrollHeight });

    noteLiveReplyEvent({ eventId: "d1", provider: "claudeAgent", threadId: "thread", createdAt: "", turnId: "t", type: "content.delta", streamKind: "assistant_text", delta: "Streaming words " } as RuntimeEvent);
    const from = scroller.scrollTop;
    grow();
    expect(scroller.scrollTop, "the glide starts on the next frame").toBe(from);
    const seen: number[] = [];
    const start = performance.now();
    for (let frame = 1; frame <= 60 && frames.length; frame++) {
      const queued = frames;
      frames = [];
      for (const run of queued) run(start + frame * 16);
      seen.push(scroller.scrollTop);
      view.current.scrollHandlers.onScroll();
    }
    for (const run of frames.splice(0)) run(start + 61 * 16);
    expect(frames, "the glide stops once it arrives").toEqual([]);
    expect(seen.indexOf(scroller.bottom), "it took several frames").toBeGreaterThan(3);
    expect(seen, "only ever down").toEqual([...seen].sort((a, b) => a - b));
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(view.current.following, "its own scroll events do not let go of the end").toBe(true);

    readUpTo(view, 100);
    const calls = scroller.calls.length;
    grow();
    grow();
    expect(scroller.calls.length - calls, "the reader scrolled up: growth leaves them where they are").toBe(0);
    expect(scroller.scrollTop).toBe(100);
  });

  it("keeps a reader at the end there when a pane opening beside the chat narrows and lengthens the transcript", () => {
    const view = mount({ messages: rows(30) });
    const transcript = {};
    relayout([{ target: transcript, contentRect: { width: 720, height: 1500 } }, { target: scroller, contentRect: { width: 960, height: 400 } }]);
    // A grab of the scrollbar already at the bottom lets go of following but leaves the reader at the end.
    view.act(() => view.current.scrollHandlers.onPointerDown({ target: scroller, nativeEvent: { offsetX: 404 } } as never));
    expect(view.current.following).toBe(false);
    expect(view.current.atLatest).toBe(true);

    scroller.extra = 300;
    view.act(() => relayout([{ target: transcript, contentRect: { width: 560, height: 1800 } }]));
    expect(scroller.scrollTop, "the rewrapped rows stay pinned to the end").toBe(scroller.bottom);
    expect(view.current.atLatest).toBe(true);

    readUpTo(view, 100);
    scroller.extra = 360;
    view.act(() => relayout([{ target: transcript, contentRect: { width: 500, height: 1860 } }]));
    expect(scroller.scrollTop, "a reader up the page stays where they are").toBe(100);
  });

  it("leaves a reader who stopped a chase short of the end where they are when the layout changes", () => {
    const view = mount({ messages: rows(30) });
    const transcript = {};
    relayout([{ target: transcript, contentRect: { width: 720, height: 1500 } }, { target: scroller, contentRect: { width: 960, height: 400 } }]);
    // Still chasing a reply up from below the end, the reader flicks up before any scroll event lands.
    scroller.scrollTop = scroller.bottom - 200;
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(view.current.following).toBe(false);

    scroller.extra = 300;
    view.act(() => relayout([{ target: transcript, contentRect: { width: 560, height: 1800 } }]));
    expect(scroller.scrollTop).toBe(scroller.bottom - 300 - 200);
  });

  it("keeps a following transcript at its end when only the scroller around it changes size", () => {
    const view = mount({ messages: rows(30) });
    expect(observed, "the scroller is watched, not only the rows in it").toContain(scroller);
    relayout([{ target: scroller, contentRect: { width: 960, height: 400 } }]);
    expect(view.current.following).toBe(true);
    scroller.clientHeight = 340;
    view.act(() => relayout([{ target: scroller, contentRect: { width: 720, height: 340 } }]));
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  const takeovers: Array<[string, (view: ReturnType<typeof mount>) => void]> = [
    ["a wheel or trackpad flick up", (view) => view.current.scrollHandlers.onWheel({ deltaY: -4 } as never)],
    ["a scroll key", () => press("PageUp")],
    ["a grab of the scrollbar", (view) => view.current.scrollHandlers.onPointerDown({ target: scroller, nativeEvent: { offsetX: 404 } } as never)],
    ["a finger dragging down", (view) => {
      view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never);
      view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 110 }] } as never);
    }],
  ];
  for (const [input, takeOver] of takeovers) {
    it(`stops gliding after a streaming reply on the instant of ${input}`, () => {
      const view = mount({ messages: rows(20) });
      noteLiveReplyEvent({ eventId: "d1", provider: "claudeAgent", threadId: "thread", createdAt: "", turnId: "t", type: "content.delta", streamKind: "assistant_text", delta: "Streaming words " } as RuntimeEvent);
      scroller.extra += 120;
      for (const callback of resized) callback();
      const start = performance.now();
      for (const run of frames.splice(0)) run(start + 16);
      const at = scroller.scrollTop;
      expect(at, "the glide had begun").toBeGreaterThan(scroller.bottom - 120);
      view.act(() => takeOver(view));
      for (let frame = 2; frame < 30; frame++) for (const run of frames.splice(0)) run(start + frame * 16);
      expect(view.current.following).toBe(false);
      expect(scroller.scrollTop, "no write after the reader took over").toBe(at);
    });
  }

  it("offers Jump to latest only a moment after the reader leaves the end, and hides it at once on return", () => {
    vi.useFakeTimers();
    try {
      const view = mount({ messages: rows(60) });
      readUpTo(view, 300);
      expect(view.current.showJumpToLatest, "not on the first frame away").toBe(false);
      view.act(() => void vi.advanceTimersByTime(150));
      expect(view.current.showJumpToLatest).toBe(true);
      view.act(() => {
        scroller.scrollTop = scroller.bottom;
        view.current.scrollHandlers.onScroll();
      });
      expect(view.current.following).toBe(true);
      expect(view.current.showJumpToLatest).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a switch draws the newest rows first", () => {
  it("draws from the twentieth newest row, holds auto-expand, and fills the rest once painted", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const view = mount({ messages: rows(80) });
      view.rerender({ threadId: "other", messages: rows(80, 500) });
      expect(view.current.drawFrom).toBe("m560");
      scroller.scrollTop = 0;
      view.act(() => view.current.scrollHandlers.onScroll());
      expect(view.current.windowedMessages).toHaveLength(80);
      view.act(() => {});
      expect(view.current.drawFrom, "the frame callback only queues the fill").toBe("m560");
      vi.advanceTimersByTime(0);
      view.rerender({});
      expect(view.current.drawFrom).toBeUndefined();
      expect(scroller.scrollTop, "still at the end").toBeGreaterThanOrEqual(scroller.bottom);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels and keys the deferred fill across rapid switches and unmount", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const view = mount({ messages: rows(80) });
      view.rerender({ threadId: "other", messages: rows(80, 500) });
      expect(view.current.drawFrom).toBe("m560");
      // Switching to a third thread with the same 20th-newest id cancels the old frame/timer and schedules its own.
      view.rerender({ threadId: "third", messages: rows(80, 500) });
      expect(view.current.drawFrom).toBe("m560");
      expect(frames).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(frames).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws a short chat or a jump to an older message at once, and opens other chats at the latest rows", () => {
    const view = mount({ messages: rows(80) });
    view.rerender({ threadId: "other", messages: rows(15, 500) });
    expect(view.current.drawFrom).toBeUndefined();
    rememberTranscriptPosition("bot:saved", { atEnd: false, rowId: "m720", offsetWithinRow: 12, windowStart: 700, windowEnd: null });
    view.rerender({ threadId: "saved", messages: rows(80, 700) });
    expect(view.current.following).toBe(true);
    expect(view.current.drawFrom).toBe("m760");
    store.state.focusMessage = { threadId: "third", messageId: "m900", nonce: 7, consumed: false };
    view.rerender({ threadId: "third", messages: rows(80, 900) });
    expect(view.current.drawFrom).toBeUndefined();
  });

  it("caps a fresh mount to FIRST_FRAME_ROWS and expands after paint, while skipping capping on focus jumps", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("document", { addEventListener: () => {}, removeEventListener: () => {}, getSelection: () => null });
    try {
      const fresh = mount({ messages: rows(80) });
      expect(fresh.current.drawFrom).toBe("m60");
      fresh.act(() => {});
      vi.advanceTimersByTime(0);
      fresh.rerender({});
      expect(fresh.current.drawFrom).toBeUndefined();

      fresh.unmount();
      react.runtime.slots = [];
      scroller = new Scroller();
      store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 9, consumed: false };
      const jumped = mount({ messages: rows(80) });
      expect(jumped.current.drawFrom).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PWA touch scrolling, settle cancellation, and iOS overscroll stability", () => {
  it("tracks incremental touch direction and ignores downward reversal after an initial upward drag", () => {
    const view = mount({ messages: rows(300) });
    // Release from bottom first and move to top-of-window range where stepAhead applies.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 900;
    view.act(() => view.current.scrollHandlers.onScroll());
    scroller.scrollTop = 200;
    const baselineHidden = view.current.hiddenCount;

    // Swipe up slightly (clientY 200 -> 230, dy = +30) then drag down significantly (230 -> 215, dy = -15).
    // Even though 215 > 200 + 4 relative to touchStart, incremental tracking sees dy < 0 (scrolling down).
    view.act(() => view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 200 }] } as never));
    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 230 }] } as never));
    const afterUpStep = view.current.hiddenCount;
    expect(afterUpStep).toBeLessThanOrEqual(baselineHidden);

    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 215 }] } as never));
    // Reversing downward must not step earlier again or block follow when returning to end later.
    expect(view.current.hiddenCount).toBe(afterUpStep);
    // Sending a top sentinel intersection while movingDown is true must also stay ignored.
    const observerCallback = intersections.at(-1)!;
    view.act(() => observerCallback([{ isIntersecting: true }]));
    expect(view.current.hiddenCount).toBe(afterUpStep);

    view.act(() => view.current.scrollHandlers.onTouchEnd());
  });

  it("accumulates small touch deltas past deadzone without prematurely losing direction", () => {
    const view = mount({ messages: rows(300) });
    const initialHidden = view.current.hiddenCount;
    scroller.scrollTop = 200;
    view.act(() => {
      view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never);
      view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 102 }] } as never);
    });
    expect(view.current.following).toBe(true);

    view.act(() => {
      view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 105 }] } as never);
    });
    expect(view.current.following).toBe(false);
    expect(view.current.hiddenCount).toBe(initialHidden - TRANSCRIPT_WINDOW_STEP);
  });

  it("keeps bottom pinned without treating ResizeObserver bottom-follow writes as user scroll", () => {
    heightOf = (row) => (row.id === "m120" ? 2_500 : ROW);
    const view = mount({ threadId: "saved", messages: rows(200) });
    expect(view.current.following).toBe(true);
    scroller.extra = 400;
    for (const callback of resized) callback();
    expect(scroller.scrollTop).toBe(scroller.bottom);
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(view.current.following).toBe(true);
  });

  it("ignores iOS rubber-band overscroll bounce past top or bottom when checking step triggers and clamping", () => {
    const view = mount({ messages: rows(300), hasMore: true });
    // Release from bottom first, step earlier so laterCount > 0, then simulate bottom overscroll past bottom.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    for (let steps = 0; view.current.windowedMessages.length < TRANSCRIPT_WINDOW_MAX && steps < 30; steps++) {
      scroller.scrollTop = 900;
      view.act(() => view.current.scrollHandlers.onScroll());
      scroller.scrollTop = 200;
      view.act(() => view.current.scrollHandlers.onScroll());
    }
    scroller.scrollTop = scroller.bottom - 1_500;
    view.act(() => view.current.scrollHandlers.onScroll());
    scroller.scrollTop = 200;
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(view.current.laterCount).toBeGreaterThan(0);

    // Simulate bottom overscroll past scroller.bottom and bounce back: must not trigger auto-earlier.
    scroller.scrollTop = scroller.bottom - 500;
    view.act(() => view.current.scrollHandlers.onScroll());
    scroller.scrollTop = scroller.bottom + 90;
    view.act(() => view.current.scrollHandlers.onScroll());
    const hiddenBeforeSnap = view.current.hiddenCount;
    scroller.scrollTop = scroller.bottom;
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(view.current.hiddenCount).toBe(hiddenBeforeSnap);

    // Also test top negative rubber-band overscroll (-45) and snap-back to 0 without spurious loadOlderMessages.
    view.unmount();
    react.runtime.slots = [];
    scroller = new Scroller();
    const viewShort = mount({ messages: rows(50), hasMore: true });
    viewShort.act(() => viewShort.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 0;
    viewShort.act(() => viewShort.current.scrollHandlers.onScroll());
    dispatched = [];

    scroller.scrollTop = -45;
    viewShort.act(() => viewShort.current.scrollHandlers.onScroll());
    scroller.scrollTop = 0;
    viewShort.act(() => viewShort.current.scrollHandlers.onScroll());
    expect(dispatched).toEqual([]);
  });

  it("preserves reading offset inside a single ultra-tall message across window steps without clamped jump", () => {
    heightOf = (row) => (row.id === "m180" ? 4_000 : 120);
    const view = mount({ messages: rows(400) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));

    // Scroll into the middle of tall message m180 (m280..m399 mounted, or step up near m180).
    while (view.current.hiddenCount > 180) {
      scroller.scrollTop = 900;
      view.act(() => view.current.scrollHandlers.onScroll());
      scroller.scrollTop = 100;
      view.act(() => view.current.scrollHandlers.onScroll());
    }

    // Position viewport halfway through m180 and step earlier.
    const idx180 = view.current.windowedMessages.findIndex((r) => r.id === "m180");
    expect(idx180).toBeGreaterThanOrEqual(0);
    const m180Top = view.current.windowedMessages.slice(0, idx180).reduce((s, r) => s + heightOf(r), 0);
    // Simulate a prior scroll up inside m180 without triggering another step yet.
    scroller.scrollTop = m180Top + 2_200;
    view.act(() => view.current.scrollHandlers.onScroll());
    scroller.scrollTop = m180Top + 1_600;
    view.act(() => view.current.scrollHandlers.onScroll());

    view.act(() => view.current.showEarlier());
    const idx180After = view.current.windowedMessages.findIndex((r) => r.id === "m180");
    const m180TopAfter = view.current.windowedMessages.slice(0, idx180After).reduce((s, r) => s + heightOf(r), 0);
    expect(scroller.scrollTop - m180TopAfter).toBe(1_600);
  });
});

describe("Simple mode long hidden tool-step runs and transition anchoring", () => {
  type VisibilityRow = Row & { hidden?: boolean };
  const isVisible = (row: Row) => !(row as VisibilityRow).hidden;

  it("keeps visible messages in the tail window and reports zero laterCount when 150 hidden tool steps sit at the end", () => {
    heightOf = (row) => (isVisible(row) ? ROW : 0);
    const history: VisibilityRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `v${i}`,
      role: i % 2 === 0 ? "user" : "bot",
    }));
    const hiddenTail: VisibilityRow[] = Array.from({ length: 150 }, (_, i) => ({
      id: `step${i}`,
      role: "bot",
      hidden: true,
    }));
    const messages = [...history, ...hiddenTail];
    const view = mount({ messages, isRowVisible: isVisible });

    expect(view.current.windowedMessages.filter(isVisible)).toHaveLength(40);
    expect(view.current.hiddenCount).toBe(0);
    expect(view.current.laterCount).toBe(0);
    expect(scroller.scrollHeight).toBe(40 * ROW);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    // Scrolling up and down while hidden steps keep appending never manufactures a bogus laterCount or jumps.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -80 } as never));
    scroller.scrollTop = 600;
    view.act(() => view.current.scrollHandlers.onScroll());
    const beforeScroll = scroller.scrollTop;
    for (let i = 150; i < 231; i++) {
      messages.push({ id: `step${i}`, role: "bot", hidden: true });
      view.rerender({ messages: [...messages], isRowVisible: isVisible });
    }
    expect(view.current.laterCount).toBe(0);
    expect(scroller.scrollTop).toBe(beforeScroll);
  });

  it("preserves the reading anchor across a stepped window expansion even while hidden tool steps append mid-turn", () => {
    heightOf = (row) => (isVisible(row) ? ROW : 0);
    const buildThread = (visibleCount: number, trailingHidden: number): VisibilityRow[] => [
      ...Array.from({ length: visibleCount }, (_, i) => ({ id: `v${i}`, role: i % 2 === 0 ? "user" as const : "bot" as const })),
      ...Array.from({ length: trailingHidden }, (_, i) => ({ id: `h${i}`, role: "bot" as const, hidden: true })),
    ];
    let thread = buildThread(280, 90);
    const view = mount({ messages: thread, isRowVisible: isVisible });
    expect(view.current.windowedMessages.filter(isVisible)).toHaveLength(120);
    expect(view.current.hiddenCount).toBe(160);
    expect(view.current.laterCount).toBe(0);

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 1_200;
    view.act(() => view.current.scrollHandlers.onScroll());
    const visibleBefore = view.current.windowedMessages.filter(isVisible);
    const readingId = visibleBefore[Math.floor(scroller.scrollTop / ROW)]!.id;

    // Trigger upward window step while streaming hidden tool steps keep appending.
    scroller.scrollTop = 150;
    const readingNearTop = view.current.windowedMessages.filter(isVisible)[Math.floor(scroller.scrollTop / ROW)]!.id;
    view.act(() => view.current.scrollHandlers.onScroll());
    const visibleAfterStep = view.current.windowedMessages.filter(isVisible);
    expect(visibleAfterStep[Math.floor(scroller.scrollTop / ROW)]!.id).toBe(readingNearTop);
    expect(view.current.laterCount).toBe(0);
    expect(readingId).toBeTruthy();

    // More hidden tool steps arrive while reading up the page: scrollTop stays anchored and laterCount remains 0.
    const anchoredTop = scroller.scrollTop;
    for (let extra = 90; extra < 160; extra++) {
      thread = [...thread, { id: `h${extra}`, role: "bot", hidden: true }];
      view.rerender({ messages: thread, isRowVisible: isVisible });
    }
    expect(scroller.scrollTop).toBe(anchoredTop);
    expect(view.current.laterCount).toBe(0);
  });

  it("does not oscillate on short non-scrollable transcripts when scroll fires without scroll room", () => {
    heightOf = (row) => (isVisible(row) ? 20 : 0);
    const thread: VisibilityRow[] = [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `v${i}`, role: "bot" as const })),
      ...Array.from({ length: 85 }, (_, i) => ({ id: `h${i}`, role: "bot" as const, hidden: true })),
    ];
    const view = mount({ messages: thread, isRowVisible: isVisible });
    expect(scroller.scrollHeight).toBeLessThan(scroller.clientHeight);
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    view.act(() => view.current.scrollHandlers.onScroll());
    expect(view.current.laterCount).toBe(0);
    expect(view.current.hiddenCount).toBe(0);
  });

  it("keeps the anchor and fresh indices when messages append or prepend before a deferred transition step commits", () => {
    heightOf = () => ROW;
    // Case A: urgent append caps the tail while an auto-earlier transition is still pending.
    const viewAppend = mount({ messages: rows(400) });
    viewAppend.act(() => viewAppend.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    // Widen to TRANSCRIPT_WINDOW_MAX first so a new appended message triggers capWindowEnd in render.
    for (let steps = 0; viewAppend.current.windowedMessages.length < TRANSCRIPT_WINDOW_MAX && steps < 10; steps++) {
      scroller.scrollTop = 900;
      viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
      scroller.scrollTop = 100;
      viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
    }
    expect(viewAppend.current.windowedMessages).toHaveLength(TRANSCRIPT_WINDOW_MAX);
    expect(viewAppend.current.laterCount).toBe(0);

    // Move near top edge with deferred transitions so stepWindow(windowEarlier, true) stays uncommitted.
    scroller.scrollTop = 900;
    viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
    react.runtime.deferTransitions = true;
    scroller.scrollTop = 150;
    const readingBeforeAppend = viewAppend.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id;
    viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
    expect(react.runtime.transitions).toHaveLength(1);

    // Concurrent streaming append arrives before the transition flushes, changing `end` synchronously via capWindowEnd.
    viewAppend.rerender({ messages: [...rows(400), { id: "live-1" }, { id: "live-2" }] });
    expect(viewAppend.current.laterCount).toBe(2);

    // Flush the deferred transition: the reader's row must remain anchored (no full-page jump) and later steps stay unlocked.
    viewAppend.flushTransitions();
    expect(viewAppend.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id).toBe(readingBeforeAppend);
    const hiddenAfterFirstStep = viewAppend.current.hiddenCount;
    react.runtime.deferTransitions = false;
    scroller.scrollTop = 900;
    viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
    scroller.scrollTop = 100;
    viewAppend.act(() => viewAppend.current.scrollHandlers.onScroll());
    expect(viewAppend.current.hiddenCount).toBeLessThan(hiddenAfterFirstStep);

    // Case B: older history prepends before a deferred auto-earlier transition flushes.
    viewAppend.unmount();
    react.runtime.slots = [];
    scroller = new Scroller();
    const base = rows(300, 100);
    const viewPrepend = mount({ messages: base });
    viewPrepend.act(() => viewPrepend.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 900;
    viewPrepend.act(() => viewPrepend.current.scrollHandlers.onScroll());

    react.runtime.deferTransitions = true;
    scroller.scrollTop = 150;
    const readingBeforePrepend = viewPrepend.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id;
    const startIdBeforePrepend = viewPrepend.current.windowedMessages[0]!.id;
    viewPrepend.act(() => viewPrepend.current.scrollHandlers.onScroll());
    expect(react.runtime.transitions).toHaveLength(1);

    // Prepend 50 older rows (m50..m99) before the deferred transition runs.
    const prepended = [...rows(50, 50), ...base];
    viewPrepend.rerender({ messages: prepended });
    expect(viewPrepend.current.windowedMessages[0]!.id).toBe(startIdBeforePrepend);
    expect(viewPrepend.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id).toBe(readingBeforePrepend);

    // Flushing the transition must step relative to post-prepend indices (not regress to stale pre-prepend indices).
    viewPrepend.flushTransitions();
    expect(viewPrepend.current.windowedMessages[Math.floor(scroller.scrollTop / ROW)]!.id).toBe(readingBeforePrepend);
    const startIndexAfter = prepended.findIndex((r) => r.id === viewPrepend.current.windowedMessages[0]!.id);
    const startIndexBefore = prepended.findIndex((r) => r.id === startIdBeforePrepend);
    expect(startIndexAfter).toBe(startIndexBefore - TRANSCRIPT_WINDOW_STEP);
  });

  it("converges finite window bounds when toggling Simple and Advanced mode under StrictMode double-render", () => {
    const showAll = () => true;
    const thread: VisibilityRow[] = [
      ...Array.from({ length: 260 }, (_, i) => ({ id: `v${i}`, role: i % 2 === 0 ? "user" as const : "bot" as const })),
      ...Array.from({ length: 100 }, (_, i) => ({ id: `h${i}`, role: "bot" as const, hidden: true })),
    ];
    react.runtime.strictDoubleRender = true;
    heightOf = () => ROW;
    const view = mount({ messages: thread, isRowVisible: showAll });

    // Scroll up in Advanced mode until `end !== null` cuts off only the trailing tool-step rows.
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    for (let steps = 0; view.current.laterCount === 0 && steps < 10; steps++) {
      scroller.scrollTop = 900;
      view.act(() => view.current.scrollHandlers.onScroll());
      scroller.scrollTop = 100;
      view.act(() => view.current.scrollHandlers.onScroll());
    }
    expect(view.current.laterCount).toBeGreaterThan(0);

    // Toggle to Simple mode under StrictMode double-render: trailing hidden rows must re-open to laterCount = 0.
    heightOf = (row) => (isVisible(row) ? ROW : 0);
    view.rerender({ messages: thread, isRowVisible: isVisible });
    expect(view.current.laterCount).toBe(0);

    // Toggle back to Advanced mode under StrictMode double-render: exposed trailing rows must cap cleanly again.
    heightOf = () => ROW;
    view.rerender({ messages: thread, isRowVisible: showAll });
    expect(view.current.windowedMessages.length).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_MAX);
    expect(view.current.laterCount).toBeGreaterThan(0);
  });
});
