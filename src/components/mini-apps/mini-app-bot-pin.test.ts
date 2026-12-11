// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import {
  initialBotPanelView,
  readPinnedMiniApp,
  togglePinnedMiniApp,
  useAutoOpenPinnedMiniApp,
  usePinnedMiniApp,
  writePinnedMiniApp,
} from "./mini-app-bot-pin";

let host: HTMLDivElement;
let root: Root;
let stored: Map<string, string>;

function makeStorage() {
  return {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stored = new Map();
  vi.stubGlobal("localStorage", makeStorage());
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

describe("mini-app-bot-pin", () => {
  it("reads, writes, and toggles a per-bot pinned mini app and aligns panel view", () => {
    expect(readPinnedMiniApp("bot-finance")).toBeNull();

    expect(togglePinnedMiniApp("bot-finance", "app-wealth")).toBe("app-wealth");
    expect(readPinnedMiniApp("bot-finance")).toBe("app-wealth");
    expect(stored.get("omb-computer-panel-view:bot-finance")).toBe("mini-apps");

    expect(togglePinnedMiniApp("bot-finance", "app-ledger")).toBe("app-ledger");
    expect(readPinnedMiniApp("bot-finance")).toBe("app-ledger");

    expect(togglePinnedMiniApp("bot-finance", "app-ledger")).toBeNull();
    expect(readPinnedMiniApp("bot-finance")).toBeNull();
  });

  it("prefers mini-apps when pinned with no saved view, but respects an explicit saved tab across relaunch", () => {
    writePinnedMiniApp("bot-finance", "app-wealth");
    expect(initialBotPanelView("bot-finance", "bot-finance", "computer", false)).toBe("mini-apps");
    expect(initialBotPanelView("bot-finance", "bot-finance", "computer", true)).toBe("computer");
    expect(initialBotPanelView("group:g1", "bot-finance", "computer", false)).toBe("computer");

    writeComputerPanelView("bot-finance", "files");
    expect(initialBotPanelView("bot-finance", "bot-finance", "computer", false)).toBe("files");
  });

  it("keeps usePinnedMiniApp reactive across writes for the matching bot only", async () => {
    function Probe({ botId }: { botId: string }) {
      const pinned = usePinnedMiniApp(botId);
      return createElement("div", { "data-pinned": pinned ?? "" });
    }

    await act(async () => { root.render(createElement(Probe, { botId: "bot-a" })); });
    expect(host.querySelector("[data-pinned]")?.getAttribute("data-pinned")).toBe("");

    await act(async () => { writePinnedMiniApp("bot-b", "app-other"); });
    expect(host.querySelector("[data-pinned]")?.getAttribute("data-pinned")).toBe("");

    await act(async () => { writePinnedMiniApp("bot-a", "app-wealth"); });
    expect(host.querySelector("[data-pinned]")?.getAttribute("data-pinned")).toBe("app-wealth");

    await act(async () => { writePinnedMiniApp("bot-a", null); });
    expect(host.querySelector("[data-pinned]")?.getAttribute("data-pinned")).toBe("");
  });

  it("opens the computer panel once per bot switch when that bot has a pinned mini app", async () => {
    const dispatch = vi.fn();
    function AutoOpenProbe(props: {
      botId?: string;
      activeView?: string;
      hydrated?: boolean;
      enabled?: boolean;
      blocked?: boolean;
      computerOpen?: boolean;
    }) {
      useAutoOpenPinnedMiniApp({
        botId: props.botId,
        activeView: props.activeView ?? "chat",
        hydrated: props.hydrated ?? true,
        enabled: props.enabled ?? true,
        blocked: props.blocked ?? false,
        computerOpen: props.computerOpen ?? false,
        dispatch,
      });
      return null;
    }

    writePinnedMiniApp("bot-wealth", "app-wealth");

    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-plain", computerOpen: false })); });
    expect(dispatch).not.toHaveBeenCalled();

    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: false })); });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });

    // Closing the panel on the same bot must not force it back open, and clears autoOpened state.
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: true })); });
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: false })); });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Returning to bot-wealth from another bot auto-opens again, then leaving auto-closes it.
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-plain", computerOpen: false })); });
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: false })); });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenLastCalledWith({ type: "toggleComputer", open: true });

    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: true })); });
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-plain", computerOpen: true })); });
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(dispatch).toHaveBeenLastCalledWith({ type: "toggleComputer", open: false });
  });

  it("keeps the panel open across bot switches when the user opened it manually", async () => {
    const dispatch = vi.fn();
    function AutoOpenProbe(props: { botId?: string; computerOpen?: boolean }) {
      useAutoOpenPinnedMiniApp({
        botId: props.botId,
        activeView: "chat",
        hydrated: true,
        enabled: true,
        blocked: false,
        computerOpen: props.computerOpen ?? false,
        dispatch,
      });
      return null;
    }

    writePinnedMiniApp("bot-wealth", "app-wealth");
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-wealth", computerOpen: true })); });
    await act(async () => { root.render(createElement(AutoOpenProbe, { botId: "bot-plain", computerOpen: true })); });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
