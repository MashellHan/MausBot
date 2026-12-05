// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({
  advanced: false,
  state: {} as Partial<AppState>,
  dispatch: vi.fn(),
  copyText: vi.fn(),
}));

vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => fixture.advanced,
}));

vi.mock("@/lib/copy-text", () => ({
  copyText: fixture.copyText,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: { ...original.initialState, ...fixture.state },
      dispatch: fixture.dispatch,
    }),
  };
});

const { GroupListItem, RoomContextMenu } = await import("./SidebarRoomItem");

const atlas = { id: "atlas", name: "Atlas", color: "green" } as Bot;

const makeGroup = (patch: Partial<Group> = {}): Group => ({
  id: "room-launch",
  threadId: "thread-launch",
  name: "Launch room",
  description: "Release checklist",
  memberIds: ["atlas"],
  defaultResponder: { kind: "mentions" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
  ...patch,
});

let host: HTMLDivElement;
let root: Root;

const render = (element: ReturnType<typeof createElement>) => flushSync(() => root.render(element));

const setInputValue = (el: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  fixture.advanced = false;
  fixture.state = { bots: [atlas], groups: [], activeView: "chat", selectedId: undefined };
  fixture.dispatch.mockReset();
  fixture.copyText.mockReset();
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

describe("GroupListItem", () => {
  it("selects the room on click, starts a new thread, and opens the context menu", () => {
    const group = makeGroup();
    const onMenu = vi.fn();
    fixture.state = { bots: [atlas], groups: [group], activeView: "chat", selectedId: undefined };

    render(createElement(GroupListItem, { group, density: "comfortable", onMenu }));

    const row = host.querySelector('[data-sidebar-group-row="room-launch"]') as HTMLButtonElement;
    expect(row.textContent).toContain("Launch room");
    expect(row.textContent).toContain("Release checklist");

    flushSync(() => row.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "select", id: "room-launch" });

    flushSync(() => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 48, clientY: 92 }));
    });
    expect(onMenu).toHaveBeenCalledWith({ groupId: "room-launch", x: 48, y: 92 });

    const newThreadButton = host.querySelector('button[aria-label="New thread"]') as HTMLButtonElement;
    flushSync(() => newThreadButton.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newGroupTask", groupId: "room-launch" });
  });

  it("delegates click and new-thread actions to onOpen and suppresses context menus for unopened default rooms", () => {
    const group = makeGroup();
    const onMenu = vi.fn();
    const onOpen = vi.fn();
    fixture.state = { bots: [atlas], groups: [group], activeView: "chat", selectedId: undefined };

    render(createElement(GroupListItem, { group, density: "comfortable", onMenu, onOpen }));

    const row = host.querySelector('[data-sidebar-group-row="room-launch"]') as HTMLButtonElement;
    flushSync(() => row.click());
    expect(onOpen).toHaveBeenCalledWith(false);
    expect(fixture.dispatch).not.toHaveBeenCalled();

    flushSync(() => {
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 }));
    });
    expect(onMenu).not.toHaveBeenCalled();

    const newThreadButton = host.querySelector('button[aria-label="New thread"]') as HTMLButtonElement;
    flushSync(() => newThreadButton.click());
    expect(onOpen).toHaveBeenCalledWith(true);
  });
});

describe("RoomContextMenu", () => {
  it("renames a channel inline and dispatches patchGroup", () => {
    const group = makeGroup();
    const onClose = vi.fn();
    fixture.state = { bots: [atlas], groups: [group] };

    render(
      createElement(RoomContextMenu, {
        menu: { groupId: group.id, x: 40, y: 60 },
        onClose,
        onMoveToSection: vi.fn(),
        onDelete: vi.fn(),
      }),
    );

    const renameButton = [...document.body.querySelectorAll('[data-room-menu] [role="menuitem"]')].find((el) =>
      el.textContent?.includes("Rename"),
    ) as HTMLButtonElement;
    flushSync(() => renameButton.click());

    const input = document.body.querySelector("[data-room-menu] input") as HTMLInputElement;
    expect(input.value).toBe("Launch room");
    flushSync(() => setInputValue(input, "Release war room"));

    const saveButton = document.body.querySelector('[data-room-menu] button[title="Save"]') as HTMLButtonElement;
    flushSync(() => saveButton.click());

    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "patchGroup",
      groupId: "room-launch",
      patch: { name: "Release war room" },
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("updates a channel description inline and copies the conversation id", () => {
    const group = makeGroup({ description: "Old note" });
    const onClose = vi.fn();
    fixture.state = { bots: [atlas], groups: [group] };

    render(
      createElement(RoomContextMenu, {
        menu: { groupId: group.id, x: 40, y: 60 },
        onClose,
        onMoveToSection: vi.fn(),
        onDelete: vi.fn(),
      }),
    );

    const copyButton = [...document.body.querySelectorAll('[data-room-menu] [role="menuitem"]')].find((el) =>
      el.textContent?.includes("Copy conversation ID"),
    ) as HTMLButtonElement;
    flushSync(() => copyButton.click());
    expect(fixture.copyText).toHaveBeenCalledWith("thread-launch");
    expect(onClose).toHaveBeenCalledTimes(1);

    const describeButton = [...document.body.querySelectorAll('[data-room-menu] [role="menuitem"]')].find((el) =>
      el.textContent?.includes("description"),
    ) as HTMLButtonElement;
    flushSync(() => describeButton.click());

    const input = document.body.querySelector("[data-room-menu] input") as HTMLInputElement;
    flushSync(() => setInputValue(input, "  Ship notes  "));
    const saveButton = document.body.querySelector('[data-room-menu] button[title="Save"]') as HTMLButtonElement;
    flushSync(() => saveButton.click());

    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "patchGroup",
      groupId: "room-launch",
      patch: { description: "Ship notes" },
    });
  });

  it("hides channel-only actions for bot chats and wires move/delete actions for channels", () => {
    const channel = makeGroup();
    const onClose = vi.fn();
    const onMoveToSection = vi.fn();
    const onDelete = vi.fn();
    fixture.state = { bots: [atlas], groups: [channel] };

    render(
      createElement(RoomContextMenu, {
        menu: { groupId: channel.id, x: 40, y: 60 },
        onClose,
        onMoveToSection,
        onDelete,
      }),
    );

    const items = () => [...document.body.querySelectorAll('[data-room-menu] [role="menuitem"]')] as HTMLButtonElement[];
    const moveItem = items().find((el) => el.textContent?.includes("Move"))!;
    flushSync(() => moveItem.click());
    expect(onMoveToSection).toHaveBeenCalledWith("room-launch");

    const deleteItem = items().find((el) => el.textContent?.includes("Delete"))!;
    flushSync(() => deleteItem.click());
    expect(onDelete).toHaveBeenCalledWith("room-launch");

    const dm = makeGroup({ id: "dm-1", dm: true, name: "Atlas DM" });
    fixture.state = { bots: [atlas], groups: [dm] };
    render(
      createElement(RoomContextMenu, {
        menu: { groupId: dm.id, x: 40, y: 60 },
        onClose,
        onMoveToSection,
        onDelete,
      }),
    );

    const dmLabels = items().map((el) => el.textContent ?? "");
    expect(dmLabels.some((label) => label.includes("description"))).toBe(false);
    expect(dmLabels.some((label) => label.includes("Move"))).toBe(false);
    expect(dmLabels.some((label) => label.includes("Delete"))).toBe(true);
  });
});
