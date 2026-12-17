// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSwipeReadRow } from "./MobileSwipeReadRow";
import { PhoneBotCardGrid } from "./PhoneBotCardGrid";
import { useBotLongPress } from "./use-bot-long-press";
import type { Bot } from "@/state/store";
import type { BotRowProps } from "./Sidebar";

function makeTouchList(points: Array<{ identifier?: number; clientX: number; clientY: number }>) {
  const list = points.map((p, i) => ({
    identifier: p.identifier ?? i,
    clientX: p.clientX,
    clientY: p.clientY,
  }));
  return Object.assign(list, { item: (index: number) => list[index] ?? null });
}

function dispatchTouch(
  target: EventTarget,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: Array<{ identifier?: number; clientX: number; clientY: number }>,
  changedTouches = touches,
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: makeTouchList(touches) });
  Object.defineProperty(event, "changedTouches", { value: makeTouchList(changedTouches) });
  target.dispatchEvent(event);
}

function Harness({
  enabled = true,
  onLongPress,
  onSelect,
  onContext,
  onSwipe,
}: {
  enabled?: boolean;
  onLongPress: (pt: { x: number; y: number }) => void;
  onSelect: () => void;
  onContext: () => void;
  onSwipe: () => void;
}) {
  const lp = useBotLongPress(enabled, onLongPress);
  return h(
    MobileSwipeReadRow,
    {
      enabled: true,
      unread: false,
      onToggleUnread: onSwipe,
      children: h(
        "div",
        {
          role: "button",
          "data-row": "",
          onTouchStart: lp.onTouchStart,
          onTouchMove: lp.onTouchMove,
          onTouchEnd: lp.onTouchEnd,
          onTouchCancel: lp.onTouchCancel,
          onClick: (event: React.MouseEvent<HTMLElement>) => {
            if (lp.consumeClick(event)) return;
            onSelect();
          },
          onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
            if (lp.consumeContextMenu(event)) return;
            event.preventDefault();
            onContext();
          },
        },
        h("span", { "data-label": "" }, "Pepper"),
        h("input", { "data-rename": "" }),
      ),
    },
  );
}

describe("useBotLongPress", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T07:00:00Z"));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("opens the bot menu on sustained touch and suppresses trailing click and synthetic contextmenu", async () => {
    const onLongPress = vi.fn();
    const onSelect = vi.fn();
    const onContext = vi.fn();
    const onSwipe = vi.fn();
    await act(async () => {
      root.render(h(Harness, { onLongPress, onSelect, onContext, onSwipe }));
    });
    const label = container.querySelector<HTMLElement>("[data-label]")!;

    await act(async () => {
      dispatchTouch(label, "touchstart", [{ identifier: 1, clientX: 64, clientY: 140 }]);
      vi.advanceTimersByTime(450);
    });
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(onLongPress).toHaveBeenCalledWith({ x: 64, y: 140 });

    await act(async () => {
      dispatchTouch(label, "touchend", [], [{ identifier: 1, clientX: 64, clientY: 140 }]);
      label.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      label.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onContext).not.toHaveBeenCalled();
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("cancels long-press on vertical scroll or horizontal swipe without interfering with MobileSwipeReadRow", async () => {
    const onLongPress = vi.fn();
    const onSelect = vi.fn();
    const onContext = vi.fn();
    const onSwipe = vi.fn();
    await act(async () => {
      root.render(h(Harness, { onLongPress, onSelect, onContext, onSwipe }));
    });
    const label = container.querySelector<HTMLElement>("[data-label]")!;

    // Vertical scroll cancels long-press.
    await act(async () => {
      dispatchTouch(label, "touchstart", [{ identifier: 1, clientX: 50, clientY: 100 }]);
      dispatchTouch(label, "touchmove", [{ identifier: 1, clientX: 52, clientY: 120 }]);
      vi.advanceTimersByTime(600);
      dispatchTouch(label, "touchend", [], [{ identifier: 1, clientX: 52, clientY: 120 }]);
    });
    expect(onLongPress).not.toHaveBeenCalled();

    // Right swipe triggers MobileSwipeReadRow unread toggle and never opens long-press menu.
    await act(async () => {
      dispatchTouch(label, "touchstart", [{ identifier: 2, clientX: 20, clientY: 100 }]);
      dispatchTouch(label, "touchmove", [{ identifier: 2, clientX: 110, clientY: 102 }]);
      vi.advanceTimersByTime(600);
      dispatchTouch(label, "touchend", [], [{ identifier: 2, clientX: 110, clientY: 102 }]);
    });
    expect(onLongPress).not.toHaveBeenCalled();
    expect(onSwipe).toHaveBeenCalledTimes(1);
  });

  it("allows normal short taps to open the chat and ignores touches inside rename inputs", async () => {
    const onLongPress = vi.fn();
    const onSelect = vi.fn();
    const onContext = vi.fn();
    const onSwipe = vi.fn();
    await act(async () => {
      root.render(h(Harness, { onLongPress, onSelect, onContext, onSwipe }));
    });
    const label = container.querySelector<HTMLElement>("[data-label]")!;
    const input = container.querySelector<HTMLElement>("[data-rename]")!;

    await act(async () => {
      dispatchTouch(label, "touchstart", [{ identifier: 1, clientX: 40, clientY: 80 }]);
      vi.advanceTimersByTime(150);
      dispatchTouch(label, "touchend", [], [{ identifier: 1, clientX: 40, clientY: 80 }]);
      label.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(onLongPress).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);

    await act(async () => {
      dispatchTouch(input, "touchstart", [{ identifier: 2, clientX: 40, clientY: 80 }]);
      vi.advanceTimersByTime(600);
      dispatchTouch(input, "touchend", [], [{ identifier: 2, clientX: 40, clientY: 80 }]);
    });
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it("keeps click suppressed when the finger stays down past 600ms after trigger and prevents synthetic touchend mouse events", async () => {
    const onLongPress = vi.fn();
    const onSelect = vi.fn();
    const onContext = vi.fn();
    const onSwipe = vi.fn();
    const outsideMouseDown = vi.fn();
    window.addEventListener("mousedown", outsideMouseDown);
    try {
      await act(async () => {
        root.render(h(Harness, { onLongPress, onSelect, onContext, onSwipe }));
      });
      const label = container.querySelector<HTMLElement>("[data-label]")!;

      await act(async () => {
        dispatchTouch(label, "touchstart", [{ identifier: 3, clientX: 80, clientY: 160 }]);
        vi.advanceTimersByTime(450);
      });
      expect(onLongPress).toHaveBeenCalledTimes(1);

      // User holds finger an extra 900ms after the menu appears before lifting (iPhone Safari case).
      let endEvent!: Event;
      await act(async () => {
        vi.advanceTimersByTime(900);
        endEvent = new Event("touchend", { bubbles: true, cancelable: true });
        Object.defineProperty(endEvent, "touches", { value: makeTouchList([]) });
        Object.defineProperty(endEvent, "changedTouches", { value: makeTouchList([{ identifier: 3, clientX: 80, clientY: 160 }]) });
        label.dispatchEvent(endEvent);
        // iOS Safari may still emit synthetic mousedown + click on the underlying row right after touchend.
        label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        label.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });

      expect(endEvent.defaultPrevented).toBe(true);
      expect(outsideMouseDown).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("mousedown", outsideMouseDown);
    }
  });

  it("opens the bot menu on PhoneBotCardGrid touch long-press without opening the chat on release", async () => {
    const onMenu = vi.fn();
    const dispatch = vi.fn();
    const cardBot: Bot = {
      id: "card-bot",
      name: "Card Bot",
      title: "",
      description: "",
      color: "green",
      notifications: true,
      unread: false,
      busy: false,
      threadId: "t-card",
      messages: [],
      modelSelection: { instanceId: "test", model: "m" },
      tasks: [{ threadId: "t-card", title: "Main", createdAt: 1, busy: false, activity: "idle" }],
    };
    const rowProps = (bot: Bot): BotRowProps => ({
      bot,
      selected: false,
      drafting: false,
      deleting: false,
      mascotMotion: null,
      reveal: null,
      pendingQueued: {},
      routineRuns: [],
      instances: [],
      liveCall: null,
      density: "comfortable",
      query: "",
      locale: "en",
      dispatch,
      onMenu,
    });
    await act(async () => {
      root.render(h(PhoneBotCardGrid, { bots: [cardBot], row: rowProps }));
    });
    const card = container.querySelector<HTMLElement>('[data-phone-bot-card="card-bot"]')!;
    expect(card).not.toBeNull();
    await act(async () => {
      dispatchTouch(card, "touchstart", [{ identifier: 4, clientX: 90, clientY: 180 }]);
      vi.advanceTimersByTime(450);
    });
    expect(onMenu).toHaveBeenCalledWith({ botId: "card-bot", x: 90, y: 180 });
    await act(async () => {
      dispatchTouch(card, "touchend", [], [{ identifier: 4, clientX: 90, clientY: 180 }]);
      card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
