// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, ConfigStatus, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({
  config: null as ConfigStatus | null,
  dispatch: vi.fn(),
  api: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({
      state: { ...original.initialState, config: fixture.config },
      dispatch: fixture.dispatch,
    }),
  };
});

const { RoomSetup } = await import("./RoomSetup");

const maya = { id: "maya", name: "Maya", title: "Designer", color: "blue" } as Bot;
const theo = { id: "theo", name: "Theo", title: "Engineer", color: "green" } as Bot;
const members = [maya, theo];

const makeGroup = (patch: Partial<Group> = {}): Group => ({
  id: "room-launch",
  threadId: "thread-launch",
  name: "Launch planning",
  memberIds: ["maya", "theo"],
  defaultResponder: { kind: "member", botId: "maya" },
  bulletin: "Ship clean releases.",
  unread: false,
  createdAt: 1,
  messages: [],
  ...patch,
});

const jevConfig = (enabled: boolean): ConfigStatus =>
  ({ decider: { provider: "jev", configured: enabled, enabled, jobs: { roomRouting: true } } }) as ConfigStatus;

let host: HTMLDivElement;
let root: Root;

const render = (element: ReturnType<typeof createElement>) => flushSync(() => root.render(element));
const settle = async () => {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const setInputValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  fixture.config = jevConfig(true);
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.reducedMotion;
  delete (window as unknown as { ogb?: unknown }).ogb;
});

describe("RoomSetup", () => {
  it("opens the lead picker, changes the lead, and saves completed setup", async () => {
    const group = makeGroup({ cwd: "/repo/old" });
    fixture.api.mockResolvedValue({ group: { ...group, cwd: "/repo/new" } });

    render(createElement(RoomSetup, { group, members }));

    expect(host.querySelector('[data-testid="room-setup"]')).not.toBeNull();
    expect(host.querySelector("#room-setup-title")?.textContent).toContain("Launch planning");

    const folderInput = host.querySelector("input") as HTMLInputElement;
    const notesInput = host.querySelector("textarea") as HTMLTextAreaElement;
    expect(folderInput.value).toBe("/repo/old");
    expect(notesInput.value).toBe("Ship clean releases.");

    flushSync(() => setInputValue(folderInput, "  /repo/new  "));
    flushSync(() => setInputValue(notesInput, "Keep scope tight."));

    const leadRadio = host.querySelector('button[role="radio"][aria-haspopup="listbox"]') as HTMLButtonElement;
    expect(leadRadio.getAttribute("aria-checked")).toBe("true");
    flushSync(() => leadRadio.click());

    const options = [...host.querySelectorAll('button[role="option"]')];
    expect(options).toHaveLength(2);
    const theoOption = options.find((btn) => btn.textContent?.includes("Theo")) as HTMLButtonElement;
    flushSync(() => theoOption.click());

    expect(host.querySelector('[role="listbox"]')).toBeNull();
    expect(leadRadio.textContent).toContain("Theo");

    const form = host.querySelector("form") as HTMLFormElement;
    flushSync(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/groups/room-launch/setup", {
      method: "PATCH",
      body: JSON.stringify({
        action: "complete",
        cwd: "/repo/new",
        defaultResponder: { kind: "member", botId: "theo" },
        bulletin: "Keep scope tight.",
      }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "groupPatched",
      group: expect.objectContaining({
        id: "room-launch",
        cwd: "/repo/new",
        setupPending: false,
        setupCompletedAt: expect.any(Number),
      }),
    });
  });

  it("closes the lead picker on Escape and preserves fallbackBotId when switching to Auto", async () => {
    const group = makeGroup({ defaultResponder: { kind: "member", botId: "theo" } });
    fixture.api.mockResolvedValue({ group });

    render(createElement(RoomSetup, { group, members }));

    const leadRadio = host.querySelector('button[role="radio"][aria-haspopup="listbox"]') as HTMLButtonElement;
    flushSync(() => leadRadio.click());
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();

    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(host.querySelector('[role="listbox"]')).toBeNull();

    const radios = [...host.querySelectorAll('button[role="radio"]')] as HTMLButtonElement[];
    flushSync(() => radios[0]!.click());
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");

    const form = host.querySelector("form") as HTMLFormElement;
    flushSync(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/groups/room-launch/setup", {
      method: "PATCH",
      body: JSON.stringify({
        action: "complete",
        cwd: null,
        defaultResponder: { kind: "auto", fallbackBotId: "theo" },
        bulletin: "Ship clean releases.",
      }),
    });
  });

  it("submits skip without extra setup fields and dispatches setupSkippedAt", async () => {
    const group = makeGroup();
    fixture.api.mockResolvedValue({ group });

    render(createElement(RoomSetup, { group, members }));

    const skipButton = [...host.querySelectorAll('button[type="button"]')].at(-1) as HTMLButtonElement;
    flushSync(() => skipButton.click());
    await settle();

    expect(fixture.api).toHaveBeenCalledWith("/api/groups/room-launch/setup", {
      method: "PATCH",
      body: JSON.stringify({ action: "skip" }),
    });
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "groupPatched",
      group: expect.objectContaining({
        id: "room-launch",
        setupPending: false,
        setupSkippedAt: expect.any(Number),
      }),
    });
  });

  it("shows an alert when the setup API fails and lets the folder picker populate the folder input", async () => {
    const pickFolder = vi.fn().mockResolvedValue("/picked/workspace");
    (window as unknown as { ogb?: unknown }).ogb = { pickFolder };
    fixture.config = jevConfig(false);
    fixture.api.mockRejectedValue(new Error("Setup save failed"));

    render(createElement(RoomSetup, { group: makeGroup({ cwd: "/initial" }), members }));

    const chooseButton = [...host.querySelectorAll('button[type="button"]')].find((btn) =>
      btn.textContent?.includes("Choose"),
    ) as HTMLButtonElement;
    expect(chooseButton).toBeDefined();

    flushSync(() => chooseButton.click());
    await settle();

    expect(pickFolder).toHaveBeenCalledWith("/initial");
    expect((host.querySelector("input") as HTMLInputElement).value).toBe("/picked/workspace");

    const form = host.querySelector("form") as HTMLFormElement;
    flushSync(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Setup save failed");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
