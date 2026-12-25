// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BotEditorStore, initialState } from "@/state/store";
import { MESSAGE_ROW, MessageActions, menuViewFloor, SELECTING_TEXT_ATTR } from "./MessageActions";

let host: HTMLDivElement;
let root: Root;

const row = () => host.querySelector<HTMLElement>(`[${MESSAGE_ROW}]`)!;
const body = () => host.querySelector<HTMLElement>("p")!;
const bubble = () => host.querySelector<HTMLElement>("[data-chat-bubble]")!;
const tray = () => host.querySelector<HTMLElement>('[data-testid="message-actions"]')!;
const shown = () => tray().dataset.shown === "true";
const more = () => tray().querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
const menu = () => document.body.querySelector<HTMLElement>('[role="menu"]');
const items = () => [...document.body.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
const selectBar = () => document.body.querySelector<HTMLElement>('[data-testid="select-text-toolbar"]');

const box = (top: number, height: number): DOMRect =>
  ({ top, bottom: top + height, height, left: 8, right: 48, width: 40, x: 8, y: top, toJSON() { return {}; } }) as DOMRect;

const pointer = (type: string, target: Element, pointerType: string, coords?: { clientX?: number; clientY?: number; relatedTarget?: EventTarget | null }) =>
  act(async () => {
    target.dispatchEvent(new PointerEvent(type, {
      bubbles: type !== "pointerenter" && type !== "pointerleave",
      pointerType,
      ...coords,
    }));
  });

let picked: string[] = [];
const dispatch = vi.fn();

async function render(forceOpen = false, withReactions = false, historicalRow = false) {
  await act(async () => {
    const content = createElement("div", { [MESSAGE_ROW]: "", className: historicalRow ? "chat-row-cv" : undefined },
      createElement("div", { "data-chat-bubble": "" }, createElement("p", null, "an answer"), createElement("video", { "data-media": "" })),
      createElement("span", { "data-outside": "" }, "gap"),
      createElement(MessageActions, {
        side: "bot",
        forceOpen,
        contextItems: [
          { key: "reply", icon: null, label: "Reply", onSelect: () => picked.push("reply") },
          { key: "copy", icon: null, label: "Copy message", onSelect: () => picked.push("copy") },
        ],
        menu: [
          { key: "pin", icon: null, label: "Pin message", onSelect: () => picked.push("pin") },
          { key: "raw", icon: null, label: "Show raw markdown", onSelect: () => picked.push("raw") },
        ],
        reactionTarget: withReactions
          ? { threadId: "t1", message: { id: "m1", at: 1, role: "bot", kind: "text", text: "an answer" } }
          : undefined,
        children: createElement("button", { type: "button" }, "copy"),
      }),
    );
    root.render(
      withReactions
        ? createElement(BotEditorStore, {
            value: { state: initialState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
            children: content,
          })
        : content,
    );
  });
}

beforeEach(() => {
  setLocale("en");
  picked = [];
  dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  window.getSelection()?.removeAllRanges();
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("message actions row", () => {
  it("shows while the pointer is over the message bubble and ignores blank row whitespace", async () => {
    await render();
    expect(shown()).toBe(false);
    // Hovering empty row space beside the bubble must not open the action tray.
    await pointer("pointerenter", row(), "mouse");
    expect(shown()).toBe(false);
    await pointer("pointerenter", host.querySelector("[data-outside]")!, "mouse");
    expect(shown()).toBe(false);

    // Hovering the actual bubble reveals the tray; moving onto the tray keeps it open; leaving into row whitespace hides it.
    await pointer("pointerenter", bubble(), "mouse");
    expect(shown()).toBe(true);
    await pointer("pointerleave", bubble(), "mouse", { relatedTarget: tray() });
    await pointer("pointerenter", tray(), "mouse", { relatedTarget: bubble() });
    expect(shown()).toBe(true);
    await pointer("pointerleave", tray(), "mouse", { relatedTarget: row() });
    expect(shown()).toBe(false);
  });

  it("keeps hover active when MessageActions sits inside [data-chat-bubble] and pointer moves from bubble to tray", async () => {
    await act(async () => {
      root.render(
        createElement("div", { [MESSAGE_ROW]: "" },
          createElement("div", { "data-bubble-row": "" },
            createElement("div", { "data-chat-bubble": "simple" },
              createElement(MessageActions, {
                side: "bot",
                menu: [{ key: "pin", icon: null, label: "Pin message", onSelect: () => {} }],
                children: createElement("button", { type: "button" }, "reply"),
              }),
              createElement("p", null, "short reply"),
            ),
          ),
        ),
      );
    });
    expect(shown()).toBe(false);
    await pointer("pointerenter", row(), "mouse");
    expect(shown()).toBe(false);
    await pointer("pointerenter", host.querySelector("[data-bubble-row]")!, "mouse");
    expect(shown()).toBe(false);
    await pointer("pointerenter", bubble(), "mouse");
    expect(shown()).toBe(true);
    await pointer("pointerleave", bubble(), "mouse", { relatedTarget: row() });
    expect(shown()).toBe(false);
  });

  it("does not treat a touch passing over as a hover", async () => {
    await render();
    await pointer("pointerenter", bubble(), "touch");
    expect(shown()).toBe(false);
  });

  it("shows on a tap of the message and hides on the next", async () => {
    await render();
    await pointer("pointerdown", body(), "touch");
    await pointer("pointerup", body(), "touch");
    expect(shown()).toBe(true);
    await pointer("pointerdown", body(), "touch");
    await pointer("pointerup", body(), "touch");
    expect(shown()).toBe(false);
  });

  it("opens the full menu with haptic feedback on a touch long press", async () => {
    vi.useFakeTimers();
    const vibrate = vi.fn(() => true);
    Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
    await render(false, true);
    await pointer("pointerdown", body(), "touch", { clientX: 60, clientY: 80 });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(vibrate).toHaveBeenCalledWith(10);
    expect(shown()).toBe(true);
    expect(menu()).not.toBeNull();
    expect(menu()!.parentElement).toBe(document.body);
    expect(menu()!.closest(".chat-row-cv")).toBeNull();
    expect(menu()!.querySelectorAll('[role="group"][aria-label="Reactions"] button').length).toBeGreaterThanOrEqual(6);
    expect(items().map((item) => item.textContent)).toEqual([
      "Reply",
      "Copy message",
      "Pin message",
      "Show raw markdown",
      "Select text",
    ]);
  });

  it("triggers a reaction from the touch long-press menu and closes it", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: { id: "m1", at: 1, role: "bot", kind: "text", text: "an answer", reactions: [{ emoji: "👍", by: "user", at: 2 }] } }))));
    await render(false, true);
    await pointer("pointerdown", body(), "touch", { clientX: 60, clientY: 80 });
    await act(async () => { vi.advanceTimersByTime(500); });
    const like = menu()!.querySelector<HTMLButtonElement>('button[aria-label="Thumbs up: yes, go ahead"]')!;
    await act(async () => { like.click(); });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "messagePatched", threadId: "t1" }));
    expect(menu()).toBeNull();
  });

  it("clamps the touch long-press menu inside narrow mobile viewports", async () => {
    vi.useFakeTimers();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 667 });
    await render();
    await pointer("pointerdown", body(), "touch", { clientX: 360, clientY: 640 });
    await act(async () => { vi.advanceTimersByTime(500); });
    const left = Number.parseFloat(menu()!.style.left);
    const top = Number.parseFloat(menu()!.style.top);
    expect(left).toBeLessThanOrEqual(375 - 220);
    expect(top).toBeLessThanOrEqual(667 - 240);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(top).toBeGreaterThanOrEqual(8);
  });

  it("cancels touch long press when scrolling or moving past 10px", async () => {
    vi.useFakeTimers();
    await render();
    await pointer("pointerdown", body(), "touch", { clientX: 20, clientY: 20 });
    await pointer("pointermove", body(), "touch", { clientX: 20, clientY: 36 });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(menu()).toBeNull();
    expect(shown()).toBe(false);
  });

  it("enters Select Text mode from the menu, suppresses custom menu on long press while active, and exits cleanly", async () => {
    vi.useFakeTimers();
    await render(false, false, true);
    await pointer("pointerdown", body(), "touch", { clientX: 40, clientY: 40 });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(menu()!.closest(".chat-row-cv")).toBeNull();
    const selectItem = items().find((item) => item.textContent === "Select text")!;
    await act(async () => { selectItem.click(); });

    expect(menu()).toBeNull();
    expect(shown()).toBe(false);
    expect(tray().className).toContain("pointer-events-none");
    expect(tray().className).toContain("opacity-0");
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");
    expect(selectBar()).not.toBeNull();
    expect(selectBar()!.parentElement).toBe(document.body);
    expect(selectBar()!.closest('[data-testid="message-actions"]')).toBeNull();
    expect(selectBar()!.closest(".chat-row-cv")).toBeNull();
    expect(selectBar()!.closest(".opacity-0, .max-md\\:hidden, .pointer-events-none")).toBeNull();

    // Long pressing inside Select Text mode lets native selection handle it without reopening custom menu.
    await pointer("pointerdown", body(), "touch", { clientX: 50, clientY: 50 });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(menu()).toBeNull();
    await pointer("pointerup", body(), "touch", { clientX: 50, clientY: 50 });
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");

    // Select all highlights the bubble's text.
    const selectAll = [...selectBar()!.querySelectorAll("button")].find((button) => button.textContent === "Select all")!;
    await act(async () => { selectAll.click(); });
    expect(window.getSelection()?.toString()).toContain("an answer");

    // Clicking Done exits Select Text mode back to normal state.
    const done = [...selectBar()!.querySelectorAll("button")].find((button) => button.textContent === "Done")!;
    await act(async () => { done.click(); });
    expect(row().hasAttribute(SELECTING_TEXT_ATTR)).toBe(false);
    expect(selectBar()).toBeNull();
    expect(window.getSelection()?.toString()).toBe("");
  });

  it("exits Select Text mode on Escape or tapping outside the row", async () => {
    vi.useFakeTimers();
    await render();
    await pointer("pointerdown", body(), "touch", { clientX: 40, clientY: 40 });
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => { items().find((item) => item.textContent === "Select text")!.click(); });
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");

    // Clicking inside the portaled toolbar keeps Select Text mode active; clicking outside exits it.
    await pointer("pointerdown", selectBar()!.querySelector("span")!, "touch");
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");
    expect(selectBar()).not.toBeNull();

    await pointer("pointerdown", host, "touch");
    expect(row().hasAttribute(SELECTING_TEXT_ATTR)).toBe(false);
    expect(selectBar()).toBeNull();

    await pointer("pointerdown", body(), "touch", { clientX: 40, clientY: 40 });
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => { items().find((item) => item.textContent === "Select text")!.click(); });
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(row().hasAttribute(SELECTING_TEXT_ATTR)).toBe(false);

    await pointer("pointerdown", body(), "touch", { clientX: 40, clientY: 40 });
    await act(async () => { vi.advanceTimersByTime(500); });
    await act(async () => { items().find((item) => item.textContent === "Select text")!.click(); });
    expect(row().getAttribute(SELECTING_TEXT_ATTR)).toBe("true");

    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(row().hasAttribute(SELECTING_TEXT_ATTR)).toBe(false);
  });

  it("does not reveal actions after a canceled touch at the same position", async () => {
    vi.useFakeTimers();
    await render();
    await pointer("pointerdown", body(), "touch");
    await pointer("pointercancel", body(), "touch");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(shown()).toBe(false);
    await pointer("pointerup", body(), "touch");
    expect(shown()).toBe(false);
  });

  it("opens the more menu with the moved actions and closes it on a pick", async () => {
    await render();
    await pointer("pointerenter", bubble(), "mouse");
    expect(items()).toHaveLength(0);
    await act(async () => more().click());
    expect(more().getAttribute("aria-expanded")).toBe("true");
    expect(items().map((item) => item.textContent)).toEqual(["Pin message", "Show raw markdown"]);
    await pointer("pointerleave", bubble(), "mouse");
    expect(shown()).toBe(true);
    await act(async () => items()[0]!.click());
    expect(picked).toEqual(["pin"]);
    expect(items()).toHaveLength(0);
  });

  it("closes the menu on Escape", async () => {
    await render();
    await act(async () => more().click());
    expect(items()).toHaveLength(2);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(items()).toHaveLength(0);
  });

  const rightClick = async (target: Element) => {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 20 });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  it("opens the menu with the inline actions first and Select text on a right-click of the bubble", async () => {
    await render();
    expect(await rightClick(body())).toBe(true);
    expect(items().map((item) => item.textContent)).toEqual(["Reply", "Copy message", "Pin message", "Show raw markdown", "Select text"]);
    await act(async () => items()[0]!.click());
    expect(picked).toEqual(["reply"]);
    await act(async () => more().click());
    expect(items().map((item) => item.textContent)).toEqual(["Pin message", "Show raw markdown"]);
  });

  it("leaves the native menu for a selection or a right-click beside the bubble", async () => {
    await render();
    expect(await rightClick(host.querySelector("[data-outside]")!)).toBe(false);
    window.getSelection()!.selectAllChildren(body());
    expect(await rightClick(body())).toBe(false);
    window.getSelection()!.removeAllRanges();
    expect(items()).toHaveLength(0);
  });

  it("leaves the native menu for a video in the bubble, which offers Save and Open", async () => {
    await render();
    expect(await rightClick(host.querySelector("[data-media]")!)).toBe(false);
    expect(items()).toHaveLength(0);
    expect(bubble().textContent).toContain("an answer");
  });

  it("opens the menu leftward when the chat column that clips sideways ends before the window", async () => {
    await render();
    host.style.overflowX = "hidden";
    const rect = (left: number, width: number) => new DOMRect(left, 100, width, 30);
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === host) return rect(0, 600);
      if (this.getAttribute("role") === "menu") return rect(0, 208);
      if (this.dataset.testid === "message-actions") return rect(500, 60);
      return rect(500, 30);
    });
    try {
      await act(async () => more().click());
      const menuEl = host.querySelector<HTMLElement>("[role=menu]")!;
      expect(menuEl.classList.contains("end-0")).toBe(true);
      expect(menuEl.classList.contains("start-0")).toBe(false);
      await act(async () => items()[0]!.click());
      await act(async () => { body().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 500, clientY: 20 })); });
      expect(host.querySelector<HTMLElement>("[role=menu]")!.style.translate).toMatch(/^-100%/);
    } finally {
      spy.mockRestore();
      host.style.overflowX = "";
    }
  });

  it("renders inline ThumbsUp/ThumbsDown line-icon quick reactions, Add reaction trigger, and a vertical divider when reactionTarget is present, and toggles reactions directly", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ message: { id: "m1", at: 1, role: "bot", kind: "text", text: "an answer", reactions: [{ emoji: "👍", by: "user", at: 2 }] } })));
    vi.stubGlobal("fetch", fetchMock);
    await render(false, true);
    await pointer("pointerenter", bubble(), "mouse");
    expect(tray().dataset.panelPosition).toBe("bottom");
    const quickButtons = [...tray().querySelectorAll<HTMLButtonElement>("[data-quick-reaction]")];
    expect(quickButtons.map((btn) => btn.dataset.quickReaction)).toEqual(["👍", "👎"]);
    for (const btn of quickButtons) {
      expect(btn.querySelector("svg")).not.toBeNull();
      expect(btn.textContent).toBe("");
    }
    expect(tray().querySelector('button[aria-label="Add reaction"]')?.getAttribute("aria-haspopup")).toBe("true");
    expect(tray().querySelector("[data-action-divider]")).not.toBeNull();
    await act(async () => { quickButtons[0]!.click(); });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "messagePatched", threadId: "t1" }));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/t1/messages/m1/reactions",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ emoji: "👍", on: true }) }),
    );
    await act(async () => { quickButtons[1]!.click(); });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/threads/t1/messages/m1/reactions",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ emoji: "👎", on: true }) }),
    );
  });

  it("highlights an active inline ThumbsUp reaction with restrained accent styling", async () => {
    await act(async () => {
      root.render(
        createElement(BotEditorStore, {
          value: { state: initialState, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
          children: createElement("div", { [MESSAGE_ROW]: "" },
            createElement(MessageActions, {
              side: "bot",
              forceOpen: true,
              reactionTarget: {
                threadId: "t1",
                message: { id: "m1", at: 1, role: "bot", kind: "text", text: "an answer", reactions: [{ emoji: "👍", by: "user", at: 2 }] },
              },
              children: createElement("button", { type: "button" }, "copy"),
            }),
          ),
        }),
      );
    });
    const up = tray().querySelector<HTMLButtonElement>('[data-quick-reaction="👍"]')!;
    const down = tray().querySelector<HTMLButtonElement>('[data-quick-reaction="👎"]')!;
    expect(up.getAttribute("aria-pressed")).toBe("true");
    expect(up.className.split(" ")).toEqual(expect.arrayContaining(["bg-accent/10", "text-accent"]));
    expect(down.getAttribute("aria-pressed")).toBe("false");
  });

  it("omits inline reactions and divider when reactionTarget is absent", async () => {
    await render(false, false);
    await pointer("pointerenter", bubble(), "mouse");
    expect(tray().querySelector("[data-quick-reactions]")).toBeNull();
    expect(tray().querySelector("[data-action-divider]")).toBeNull();
  });

  it("keeps a row that must stay reachable out", async () => {
    await render(true);
    expect(shown()).toBe(true);
    await pointer("pointerleave", bubble(), "mouse");
    expect(shown()).toBe(true);
  });

  it("opens the menu above a composer dock the downward sheet would cover", async () => {
    const frame = document.createElement("div");
    frame.setAttribute("data-glass-frame", "");
    const dock = document.createElement("div");
    dock.className = "chat-column-dock";
    host.replaceWith(frame);
    frame.append(host, dock);
    const restoreHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === dock) return box(640, 160);
      if (this.getAttribute("role") === "menu") return box(632, 240);
      if (this.getAttribute("aria-haspopup") === "menu") return box(600, 28);
      return box(0, 0);
    });
    try {
      await render();
      await act(async () => more().click());
      const sheet = host.querySelector("[role=menu]")!;
      expect(sheet.className).toContain("bottom-full");
      expect(sheet.className).not.toContain("top-full");
    } finally {
      rects.mockRestore();
      if (restoreHeight) Object.defineProperty(window, "innerHeight", restoreHeight);
      else delete (window as { innerHeight?: number }).innerHeight;
      frame.replaceWith(host);
    }
  });
});

describe("menuViewFloor", () => {
  it("falls back to the window when there is no composer dock", () => {
    const node = document.createElement("div");
    expect(menuViewFloor(node, 800)).toBe(792);
    expect(menuViewFloor(null, 800)).toBe(792);
  });

  it("uses the closest chat column dock, not a dock in another frame", () => {
    const frame = document.createElement("div");
    frame.setAttribute("data-glass-frame", "");
    const from = frame.appendChild(document.createElement("div"));
    const dock = frame.appendChild(document.createElement("div"));
    dock.className = "chat-column-dock";
    const other = document.createElement("div");
    other.setAttribute("data-glass-frame", "");
    const otherDock = other.appendChild(document.createElement("div"));
    otherDock.className = "chat-column-dock";
    document.body.append(other, frame);
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(box(640, 160));
    vi.spyOn(otherDock, "getBoundingClientRect").mockReturnValue(box(200, 80));
    expect(menuViewFloor(from, 800)).toBe(632);
    frame.remove();
    other.remove();
  });

  it("ignores a dock with no height", () => {
    const frame = document.createElement("div");
    frame.setAttribute("data-glass-frame", "");
    const from = frame.appendChild(document.createElement("div"));
    const dock = frame.appendChild(document.createElement("div"));
    dock.className = "chat-column-dock";
    document.body.append(frame);
    vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(box(0, 0));
    expect(menuViewFloor(from, 800)).toBe(792);
    frame.remove();
  });
});
