// @vitest-environment happy-dom
import { createElement, useRef, type DragEvent } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FOLDER_DRAG_TYPE } from "@/lib/folder-order";
import { setLocale } from "@/lib/i18n";
import {
  BOTS_SECTION_ID,
  CHANNELS_SECTION_ID,
  TOOLS_SECTION_ID,
  userSectionId,
} from "@/lib/sidebar-layout";
import {
  SIDEBAR_COLLAPSED_SECTIONS_KEY,
  SIDEBAR_SECTION_ORDER_KEY,
  SIMPLE_SIDEBAR_SECTION_ORDER_KEY,
  type SidebarDensity,
} from "@/lib/sidebar-preferences";
import { useSidebarSections } from "./SidebarSections";

const { holdOnScreenMock } = vi.hoisted(() => ({
  holdOnScreenMock: vi.fn<() => () => void>(),
}));

vi.mock("@/lib/hold-on-screen", () => ({
  holdOnScreen: holdOnScreenMock,
}));

type HookResult = ReturnType<typeof useSidebarSections>;

interface HarnessProps {
  simple?: boolean;
  rail?: boolean;
  density?: SidebarDensity;
  query?: string;
  natural?: string[];
  label?: (id: string) => string;
  renderDomHeaders?: boolean;
}

function makeDragEvent(opts: {
  types?: string[];
  data?: Record<string, string>;
  clientY?: number;
  rect?: { top: number; height: number };
} = {}) {
  const store = new Map<string, string>(Object.entries(opts.data ?? {}));
  const types = [...(opts.types ?? [])];
  const preventDefault = vi.fn();
  const dataTransfer = {
    effectAllowed: "",
    dropEffect: "",
    types,
    setData: vi.fn((type: string, value: string) => {
      store.set(type, value);
      if (!types.includes(type)) types.push(type);
    }),
    getData: vi.fn((type: string) => store.get(type) ?? ""),
  };
  const rect = opts.rect ?? { top: 100, height: 40 };
  const event = {
    preventDefault,
    clientY: opts.clientY ?? 110,
    dataTransfer,
    currentTarget: {
      getBoundingClientRect: () => ({
        top: rect.top,
        height: rect.height,
        bottom: rect.top + rect.height,
        left: 0,
        right: 200,
        width: 200,
        x: 0,
        y: rect.top,
        toJSON: () => ({}),
      }),
    },
  } as unknown as DragEvent<HTMLElement>;
  return { event, preventDefault, dataTransfer, store };
}

describe("useSidebarSections", () => {
  let host: HTMLDivElement;
  let root: Root;
  let latest: HookResult;
  let latestSidebar: HTMLElement | null;
  let rafQueue: FrameRequestCallback[];
  let storageData: Map<string, string>;

  function makeMemoryStorage(data: Map<string, string>): Storage {
    return {
      get length() { return data.size; },
      clear: () => { data.clear(); },
      getItem: (key: string) => data.get(key) ?? null,
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => { data.delete(key); },
      setItem: (key: string, value: string) => { data.set(key, String(value)); },
    };
  }

  function mount(props: HarnessProps = {}) {
    const {
      simple = false,
      rail = false,
      density = "comfortable",
      query = "",
      natural = [BOTS_SECTION_ID, CHANNELS_SECTION_ID, userSectionId("Design")],
      label = (id: string) => (id.startsWith("section:") ? id.slice("section:".length) : id),
      renderDomHeaders = true,
    } = props;

    function Harness() {
      const sidebarRef = useRef<HTMLElement | null>(null);
      const api = useSidebarSections({ simple, rail, density, query, label, sidebarRef });
      latest = api;
      const arranged = api.arrange(natural);
      return createElement(
        "aside",
        {
          ref: (node: HTMLElement | null) => {
            sidebarRef.current = node;
            latestSidebar = node;
          },
          tabIndex: -1,
        },
        renderDomHeaders
          ? arranged.sectionIds.map((id) =>
              createElement(
                "div",
                { key: id, "data-sidebar-section-id": id },
                arranged.dropLine(id, "before"),
                createElement(
                  "div",
                  { "data-section": label(id), tabIndex: -1 },
                  createElement("button", { type: "button" }, label(id)),
                ),
                arranged.dropLine(id, "after"),
              ),
            )
          : null,
      );
    }

    flushSync(() => {
      root.render(createElement(Harness));
    });
  }

  beforeEach(() => {
    storageData = new Map<string, string>();
    vi.stubGlobal("localStorage", makeMemoryStorage(storageData));
    setLocale("en");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    latestSidebar = null;
    rafQueue = [];
    holdOnScreenMock.mockReset();
    holdOnScreenMock.mockImplementation(() => vi.fn());
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
  });

  afterEach(() => {
    flushSync(() => {
      root.unmount();
    });
    host.remove();
    storageData.clear();
    vi.unstubAllGlobals();
  });

  it("loads saved collapsed state, toggles interactive sections with holdOnScreen restore, and blocks non-Tools toggles when non-interactive", () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([BOTS_SECTION_ID, TOOLS_SECTION_ID]));
    const restore = vi.fn();
    holdOnScreenMock.mockReturnValue(restore);

    mount({ density: "comfortable", query: "" });
    expect(latest.interactive).toBe(true);
    expect(latest.collapsed(BOTS_SECTION_ID)).toBe(true);
    expect(latest.collapsed(TOOLS_SECTION_ID)).toBe(true);

    flushSync(() => {
      latest.toggle(BOTS_SECTION_ID);
    });
    expect(holdOnScreenMock).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(latest.collapsed(BOTS_SECTION_ID)).toBe(false);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? "[]")).toEqual([TOOLS_SECTION_ID]);

    // Icons density makes layout non-interactive: regular sections stay expanded & cannot toggle,
    // while Tools keeps its own collapsed state and remains toggleable.
    mount({ density: "icons", query: "" });
    expect(latest.interactive).toBe(false);
    expect(latest.collapsed(TOOLS_SECTION_ID)).toBe(true);
    expect(latest.collapsed(CHANNELS_SECTION_ID)).toBe(false);

    flushSync(() => {
      latest.toggle(CHANNELS_SECTION_ID);
    });
    expect(JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? "[]")).toEqual([TOOLS_SECTION_ID]);

    flushSync(() => {
      latest.toggle(TOOLS_SECTION_ID);
    });
    expect(latest.collapsed(TOOLS_SECTION_ID)).toBe(false);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? "[]")).toEqual([]);
  });

  it("folds and unfolds all listed sections only when interactive, preserving unrelated collapsed ids", () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([TOOLS_SECTION_ID]));
    mount({ density: "comfortable", query: "" });

    flushSync(() => {
      latest.foldAll([BOTS_SECTION_ID, CHANNELS_SECTION_ID], true);
    });
    expect(latest.collapsed(BOTS_SECTION_ID)).toBe(true);
    expect(latest.collapsed(CHANNELS_SECTION_ID)).toBe(true);
    expect(latest.collapsed(TOOLS_SECTION_ID)).toBe(true);

    flushSync(() => {
      latest.foldAll([BOTS_SECTION_ID], false);
    });
    expect(latest.collapsed(BOTS_SECTION_ID)).toBe(false);
    expect(latest.collapsed(CHANNELS_SECTION_ID)).toBe(true);
    expect(latest.collapsed(TOOLS_SECTION_ID)).toBe(true);

    // Search query disables interactive foldAll
    mount({ density: "comfortable", query: "alpha" });
    expect(latest.interactive).toBe(false);
    expect(latest.collapsed(CHANNELS_SECTION_ID)).toBe(false);
    flushSync(() => {
      latest.foldAll([BOTS_SECTION_ID, CHANNELS_SECTION_ID], false);
    });
    expect(JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? "[]")).toEqual([
      TOOLS_SECTION_ID,
      CHANNELS_SECTION_ID,
    ]);
  });

  it("migrates collapsed state and both Advanced and Simple saved orders when a department is renamed and focuses its header button", () => {
    const oldId = userSectionId("Design");
    const newId = userSectionId("Product");
    localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_KEY, JSON.stringify([oldId, CHANNELS_SECTION_ID]));
    localStorage.setItem(SIDEBAR_SECTION_ORDER_KEY, JSON.stringify([oldId, BOTS_SECTION_ID, CHANNELS_SECTION_ID]));
    localStorage.setItem(SIMPLE_SIDEBAR_SECTION_ORDER_KEY, JSON.stringify([BOTS_SECTION_ID, oldId]));

    mount({ natural: [BOTS_SECTION_ID, CHANNELS_SECTION_ID, newId] });
    flushSync(() => {
      latest.renamed("Design", "Product");
    });

    expect(JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_KEY) ?? "[]")).toEqual([
      newId,
      CHANNELS_SECTION_ID,
    ]);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY) ?? "[]")).toEqual([
      newId,
      BOTS_SECTION_ID,
      CHANNELS_SECTION_ID,
    ]);
    expect(JSON.parse(localStorage.getItem(SIMPLE_SIDEBAR_SECTION_ORDER_KEY) ?? "[]")).toEqual([
      BOTS_SECTION_ID,
      newId,
    ]);

    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    const productButton = host.querySelector('[data-section="Product"] button');
    expect(document.activeElement).toBe(productButton);
  });

  it("falls back to focusing the header element or sidebar ref when focusHeader finds no inner button or matching section", () => {
    mount({ natural: [BOTS_SECTION_ID], renderDomHeaders: false });
    const bareHeader = document.createElement("div");
    bareHeader.dataset.section = "Bare";
    bareHeader.tabIndex = -1;
    latestSidebar!.append(bareHeader);

    latest.focusHeader("Bare");
    rafQueue.shift()!(16);
    expect(document.activeElement).toBe(bareHeader);

    latest.focusHeader("NonExistent");
    rafQueue.shift()!(32);
    expect(document.activeElement).toBe(latestSidebar);
  });

  it("keeps Advanced and Simple/Rail section orders independent and announces keyboard moves", () => {
    const designId = userSectionId("Design");
    const natural = [BOTS_SECTION_ID, CHANNELS_SECTION_ID, designId];

    // Advanced mode move persists only to SIDEBAR_SECTION_ORDER_KEY
    mount({ simple: false, rail: false, natural });
    const advInitial = latest.arrange(natural);
    expect(advInitial.sectionIds).toEqual(natural);
    expect(advInitial.header(designId).reorderable).toBe(true);

    flushSync(() => {
      advInitial.header(designId).onMove(-1);
    });
    expect(latest.arrange(natural).sectionIds).toEqual([BOTS_SECTION_ID, designId, CHANNELS_SECTION_ID]);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY) ?? "[]")).toEqual([
      BOTS_SECTION_ID,
      designId,
      CHANNELS_SECTION_ID,
    ]);
    expect(localStorage.getItem(SIMPLE_SIDEBAR_SECTION_ORDER_KEY)).toBeNull();
    expect(latest.announcement).toContain("Design");
    expect(latest.announcement).toContain("2");
    expect(latest.announcement).toContain("3");

    // Moving past the top boundary is a no-op
    const prevAnnouncement = latest.announcement;
    flushSync(() => {
      latest.arrange(natural).header(BOTS_SECTION_ID).onMove(-1);
    });
    expect(latest.announcement).toBe(prevAnnouncement);

    // Simple mode defaults to [BOTS, CHANNELS, Design] via simpleOrderedSections, so moving CHANNELS up (-1)
    // writes [CHANNELS, BOTS, Design] to SIMPLE_SIDEBAR_SECTION_ORDER_KEY without overwriting Advanced order.
    mount({ simple: true, rail: false, natural });
    expect(latest.arrange(natural).sectionIds).toEqual([BOTS_SECTION_ID, CHANNELS_SECTION_ID, designId]);
    flushSync(() => {
      latest.arrange(natural).header(CHANNELS_SECTION_ID).onMove(-1);
    });
    expect(JSON.parse(localStorage.getItem(SIMPLE_SIDEBAR_SECTION_ORDER_KEY) ?? "[]")).toEqual([
      CHANNELS_SECTION_ID,
      BOTS_SECTION_ID,
      designId,
    ]);
    expect(JSON.parse(localStorage.getItem(SIDEBAR_SECTION_ORDER_KEY) ?? "[]")).toEqual([
      BOTS_SECTION_ID,
      designId,
      CHANNELS_SECTION_ID,
    ]);

    // Single section is never reorderable
    expect(latest.arrange([BOTS_SECTION_ID]).header(BOTS_SECTION_ID).reorderable).toBe(false);
  });

  it("handles drag-and-drop reordering, dropLine indicators, folder-drag passthrough, and dragEnd cleanup", () => {
    const designId = userSectionId("Design");
    const natural = [BOTS_SECTION_ID, CHANNELS_SECTION_ID, designId];
    mount({ simple: false, rail: false, natural });

    // Start dragging Design
    const startDrag = makeDragEvent();
    flushSync(() => {
      latest.arrange(natural).header(designId).onDragStart(startDrag.event);
    });
    expect(startDrag.dataTransfer.effectAllowed).toBe("move");
    expect(startDrag.store.get("text/plain")).toBe(designId);
    expect(latest.arrange(natural).header(designId).dragging).toBe(true);

    // Drag over upper half of BOTS_SECTION_ID -> "before" dropLine shown (not on self)
    const overUpper = makeDragEvent({ clientY: 105, rect: { top: 100, height: 40 } });
    flushSync(() => {
      latest.arrange(natural).zone(BOTS_SECTION_ID).onDragOver(overUpper.event);
    });
    expect(overUpper.preventDefault).toHaveBeenCalledTimes(1);
    expect(overUpper.dataTransfer.dropEffect).toBe("move");
    expect(latest.arrange(natural).dropLine(BOTS_SECTION_ID, "before")).not.toBeNull();
    expect(latest.arrange(natural).dropLine(BOTS_SECTION_ID, "after")).toBeNull();

    // Dragging over self suppresses dropLine
    const overSelf = makeDragEvent({ clientY: 130, rect: { top: 100, height: 40 } });
    flushSync(() => {
      latest.arrange(natural).zone(designId).onDragOver(overSelf.event);
    });
    expect(latest.arrange(natural).dropLine(designId, "after")).toBeNull();

    // Folder drag type onDrop must be ignored (no preventDefault, no reorder)
    const folderDrop = makeDragEvent({ types: [FOLDER_DRAG_TYPE] });
    flushSync(() => {
      latest.arrange(natural).zone(BOTS_SECTION_ID).onDrop(folderDrop.event);
    });
    expect(folderDrop.preventDefault).not.toHaveBeenCalled();

    // Move back over lower half of BOTS_SECTION_ID ("after") and drop
    const overLower = makeDragEvent({ clientY: 135, rect: { top: 100, height: 40 } });
    flushSync(() => {
      latest.arrange(natural).zone(BOTS_SECTION_ID).onDragOver(overLower.event);
    });
    expect(latest.arrange(natural).dropLine(BOTS_SECTION_ID, "after")).not.toBeNull();

    const sectionDrop = makeDragEvent({ data: { "text/plain": designId } });
    flushSync(() => {
      latest.arrange(natural).zone(BOTS_SECTION_ID).onDrop(sectionDrop.event);
    });
    expect(sectionDrop.preventDefault).toHaveBeenCalledTimes(1);
    expect(latest.arrange(natural).sectionIds).toEqual([BOTS_SECTION_ID, designId, CHANNELS_SECTION_ID]);
    expect(latest.arrange(natural).header(designId).dragging).toBe(false);
    expect(latest.arrange(natural).dropLine(BOTS_SECTION_ID, "after")).toBeNull();

    // onDragEnd clears active drag state cleanly without reordering
    const startAgain = makeDragEvent();
    flushSync(() => {
      latest.arrange(natural).header(CHANNELS_SECTION_ID).onDragStart(startAgain.event);
    });
    expect(latest.arrange(natural).header(CHANNELS_SECTION_ID).dragging).toBe(true);
    flushSync(() => {
      latest.arrange(natural).header(CHANNELS_SECTION_ID).onDragEnd();
    });
    expect(latest.arrange(natural).header(CHANNELS_SECTION_ID).dragging).toBe(false);
  });

  it("ignores onDragOver when no section drag is active or when layout is non-interactive", () => {
    const natural = [BOTS_SECTION_ID, CHANNELS_SECTION_ID];
    mount({ density: "comfortable", query: "", natural });

    const idleOver = makeDragEvent();
    flushSync(() => {
      latest.arrange(natural).zone(CHANNELS_SECTION_ID).onDragOver(idleOver.event);
    });
    expect(idleOver.preventDefault).not.toHaveBeenCalled();

    mount({ density: "comfortable", query: "filter", natural });
    const startDrag = makeDragEvent();
    flushSync(() => {
      latest.arrange(natural).header(BOTS_SECTION_ID).onDragStart(startDrag.event);
    });
    const blockedOver = makeDragEvent();
    flushSync(() => {
      latest.arrange(natural).zone(CHANNELS_SECTION_ID).onDragOver(blockedOver.event);
    });
    expect(blockedOver.preventDefault).not.toHaveBeenCalled();
  });
});
