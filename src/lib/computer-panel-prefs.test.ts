// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPUTER_PANEL_DEFAULT_WIDTH,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
} from "@/components/computer-panel-resize";
import {
  COMPUTER_PANEL_SCREEN_EXPANDED_KEY,
  COMPUTER_PANEL_WIDTH_STORAGE_KEY,
  COMPUTER_PANEL_WORKS_EXPANDED_KEY,
  readComputerPanelSectionExpanded,
  readComputerPanelWidth,
  useComputerPanelSectionExpanded,
  writeComputerPanelSectionExpanded,
  writeComputerPanelWidth,
} from "./computer-panel-prefs";

let stored: Map<string, string>;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stored = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
    removeItem: (key: string) => {
      stored.delete(key);
    },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("computer-panel-prefs", () => {
  it("persists panel width and clamps to min/max bounds", () => {
    expect(readComputerPanelWidth()).toBe(COMPUTER_PANEL_DEFAULT_WIDTH);

    writeComputerPanelWidth(840);
    expect(stored.get(COMPUTER_PANEL_WIDTH_STORAGE_KEY)).toBe("840");
    expect(readComputerPanelWidth()).toBe(840);

    writeComputerPanelWidth(PANEL_MIN_WIDTH - 200);
    expect(readComputerPanelWidth()).toBe(PANEL_MIN_WIDTH);

    writeComputerPanelWidth(PANEL_MAX_WIDTH + 500);
    expect(readComputerPanelWidth()).toBe(PANEL_MAX_WIDTH);

    stored.set(COMPUTER_PANEL_WIDTH_STORAGE_KEY, "not-a-number");
    expect(readComputerPanelWidth()).toBe(COMPUTER_PANEL_DEFAULT_WIDTH);
  });

  it("handles blocked storage safely for width and section prefs", () => {
    const blockedGet = { getItem: () => { throw new Error("blocked"); } };
    const blockedSet = { setItem: () => { throw new Error("blocked"); } };

    expect(readComputerPanelWidth(blockedGet)).toBe(COMPUTER_PANEL_DEFAULT_WIDTH);
    expect(() => writeComputerPanelWidth(900, blockedSet)).not.toThrow();
    expect(readComputerPanelSectionExpanded("screen", blockedGet)).toBe(false);
    expect(() => writeComputerPanelSectionExpanded("works", true, blockedSet)).not.toThrow();
  });

  it("persists screen and works section expanded state across simulated relaunch", async () => {
    expect(readComputerPanelSectionExpanded("screen")).toBe(false);
    expect(readComputerPanelSectionExpanded("works")).toBe(false);

    function Probe() {
      const [screenExpanded, setScreenExpanded] = useComputerPanelSectionExpanded("screen");
      const [worksExpanded, setWorksExpanded] = useComputerPanelSectionExpanded("works");
      return createElement(
        "div",
        null,
        createElement("button", {
          type: "button",
          "data-section": "screen",
          "data-expanded": String(screenExpanded),
          onClick: () => setScreenExpanded((open) => !open),
        }),
        createElement("button", {
          type: "button",
          "data-section": "works",
          "data-expanded": String(worksExpanded),
          onClick: () => setWorksExpanded((open) => !open),
        }),
      );
    }

    await act(async () => root.render(createElement(Probe)));
    expect(host.querySelector('[data-section="screen"]')?.getAttribute("data-expanded")).toBe("false");
    expect(host.querySelector('[data-section="works"]')?.getAttribute("data-expanded")).toBe("false");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-section="screen"]')?.click();
      host.querySelector<HTMLButtonElement>('[data-section="works"]')?.click();
    });
    expect(stored.get(COMPUTER_PANEL_SCREEN_EXPANDED_KEY)).toBe("true");
    expect(stored.get(COMPUTER_PANEL_WORKS_EXPANDED_KEY)).toBe("true");

    // Simulate app relaunch by unmounting and mounting a fresh root with the same localStorage.
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));

    expect(host.querySelector('[data-section="screen"]')?.getAttribute("data-expanded")).toBe("true");
    expect(host.querySelector('[data-section="works"]')?.getAttribute("data-expanded")).toBe("true");
  });
});
