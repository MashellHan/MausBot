// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatched: [] as unknown[] }));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: { ...original.initialState, bots: [] },
      dispatch: (action: unknown) => fixture.dispatched.push(action),
    }),
  };
});

const { RouterModeSetting } = await import("./RouterModeSetting");

let root: Root;
let host: HTMLElement;
const makeBot = (routerMode?: boolean) => ({
  id: "scout",
  name: "Scout",
  color: "green",
  modelSelection: { instanceId: "claude", model: "opus" },
  ...(routerMode !== undefined ? { routerMode } : {}),
}) as unknown as Bot;
const render = (bot: Bot) => flushSync(() => root.render(createElement(RouterModeSetting, { bot })));
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.dispatched = [];
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("RouterModeSetting", () => {
  it("defaults to off and dispatches routerMode toggle patches", () => {
    render(makeBot());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(toggle().getAttribute("aria-label")).toBe("Parallel task routing");

    flushSync(() => toggle().click());
    expect(fixture.dispatched).toEqual([{ type: "updateBot", botId: "scout", patch: { routerMode: true } }]);

    render(makeBot(true));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    flushSync(() => toggle().click());
    expect(fixture.dispatched).toEqual([
      { type: "updateBot", botId: "scout", patch: { routerMode: true } },
      { type: "updateBot", botId: "scout", patch: { routerMode: false } },
    ]);
  });
});
