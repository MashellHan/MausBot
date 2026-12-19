// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBotListDrawer, type DrawerPlace } from "./use-bot-list-drawer";

const START: DrawerPlace = { selectedId: "scout", botThread: "private", groupThread: undefined, view: "chat", pluginsOpen: false, settingsOpen: false };

let root: Root;
let container: HTMLElement;

/** The app's wiring: the menu button, and the list with a conversation row and the "Just me / Team" switch. */
function Shell({ place }: { place: DrawerPlace }) {
  const drawer = useBotListDrawer(place);
  return h("div", { onClickCapture: drawer.open ? drawer.noteAction : undefined, onKeyDownCapture: drawer.open ? drawer.noteAction : undefined },
    h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
    h("aside", null,
      h("div", { "data-team-side": "me" }, h("button", { "data-option": "team" })),
      h("button", { "data-row": "thread" }),
      h("button", { "data-row": "close", onClick: drawer.hide })));
}

const show = (place: DrawerPlace) => act(async () => root.render(h(Shell, { place })));
const press = (selector: string) => act(async () => container.querySelector<HTMLElement>(selector)!.click());
const expanded = () => container.querySelector('[aria-label="Open bot list"]')!.getAttribute("aria-expanded");

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await show(START);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("opens from the menu button and says so", async () => {
  expect(expanded()).toBe("false");
  await press('[aria-label="Open bot list"]');
  expect(expanded()).toBe("true");
  await press('[data-row="close"]');
  expect(expanded()).toBe("false");
});

it("blurs the focused field when the list opens so the on-screen keyboard closes", async () => {
  const field = document.createElement("textarea");
  document.body.append(field);
  field.focus();
  expect(document.activeElement).toBe(field);
  await press('[aria-label="Open bot list"]');
  expect(document.activeElement).not.toBe(field);
  expect(expanded()).toBe("true");
  field.remove();
});

it("keeps focus on the menu button when a keyboard user opens the list", async () => {
  const button = container.querySelector<HTMLButtonElement>('[aria-label="Open bot list"]')!;
  button.focus();
  expect(document.activeElement).toBe(button);
  await press('[aria-label="Open bot list"]');
  expect(document.activeElement).toBe(button);
  expect(expanded()).toBe("true");
});

it("stays open while the conversation under it changes by itself, as it does when the app starts", async () => {
  await press('[aria-label="Open bot list"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded(), "the app opened the shared chat").toBe("true");
  await show({ ...START, botThread: "private" });
  expect(expanded(), "and went back to the person's own").toBe("true");
  await show({ ...START, selectedId: "room", botThread: undefined, groupThread: "room-1" });
  await press('[aria-label="Open bot list"]');
  await show({ ...START, selectedId: "room", botThread: undefined, groupThread: "room-2" });
  expect(expanded(), "a group chat's conversation too").toBe("true");
});

it("closes when a conversation the person picked in the list comes on screen", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="thread"]');
  expect(expanded(), "still open while the switch is on its way").toBe("true");
  await show({ ...START, botThread: "picked" });
  expect(expanded()).toBe("false");
});

it("closes for a conversation picked with the keyboard", async () => {
  await press('[aria-label="Open bot list"]');
  await act(async () => { container.querySelector('[data-row="thread"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await show({ ...START, botThread: "picked" });
  expect(expanded()).toBe("false");
});

it("stays open after the Just me / Team switch, which only changes what the list shows", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-option="team"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded()).toBe("true");
});

it("forgets an earlier pick each time it opens", async () => {
  await press('[aria-label="Open bot list"]');
  await press('[data-row="thread"]');
  await show({ ...START, botThread: "picked" });
  await press('[aria-label="Open bot list"]');
  await show({ ...START, botThread: "shared" });
  expect(expanded()).toBe("true");
});

it.each([
  ["another chat", { selectedId: "other" }],
  ["another page", { view: "routines" }],
  ["the apps page", { pluginsOpen: true }],
  ["a bot's settings", { settingsOpen: true }],
] as const)("closes when the person goes to %s, however they got there", async (_where, change) => {
  await press('[aria-label="Open bot list"]');
  await show({ ...START, ...change });
  expect(expanded()).toBe("false");
});

it("honors initialOpen and keeps the drawer open across automatic selectedId changes when holdOpenOnSelectionChange is set", async () => {
  function RestoredShell({ place }: { place: DrawerPlace }) {
    const drawer = useBotListDrawer(place, { initialOpen: true, holdOpenOnSelectionChange: true });
    return h("div", { onClickCapture: drawer.open ? drawer.noteAction : undefined },
      h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
      h("button", { "data-row": "pick" }));
  }
  await act(async () => root.render(h(RestoredShell, { place: START })));
  expect(expanded()).toBe("true");
  // Background selectedId change (e.g. live hydrate fallback) leaves the restored Home drawer open.
  await act(async () => root.render(h(RestoredShell, { place: { ...START, selectedId: "other" } })));
  expect(expanded()).toBe("true");
  // User-initiated click followed by selectedId change closes the drawer.
  await press('[data-row="pick"]');
  await act(async () => root.render(h(RestoredShell, { place: { ...START, selectedId: "picked" } })));
  expect(expanded()).toBe("false");
});

it("stays open when deleting the selected bot from the bot context menu and alertdialog", async () => {
  function DeleteShell({ place }: { place: DrawerPlace }) {
    const drawer = useBotListDrawer(place, { initialOpen: true, holdOpenOnSelectionChange: true });
    return h("div", { onClickCapture: drawer.open ? drawer.noteAction : undefined },
      h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
      h("div", { "data-bot-menu": "" }, h("button", { "data-action": "delete-item" }, "Delete")),
      h("div", { role: "alertdialog" }, h("button", { "data-action": "confirm-delete" }, "Confirm")));
  }
  await act(async () => root.render(h(DeleteShell, { place: START })));
  expect(expanded()).toBe("true");
  await press('[data-action="delete-item"]');
  await press('[data-action="confirm-delete"]');
  await act(async () => root.render(h(DeleteShell, { place: { ...START, selectedId: "next-bot" } })));
  expect(expanded()).toBe("true");
});

it("keeps the drawer open when deleting the selected bot after searching, collapsing a section, swiping read, or clicking blank space", async () => {
  function InteractiveDeleteShell({ place }: { place: DrawerPlace }) {
    const drawer = useBotListDrawer(place, { initialOpen: true, holdOpenOnSelectionChange: true });
    return h(
      "div",
      {
        onClickCapture: drawer.open ? drawer.noteAction : undefined,
        onKeyDownCapture: drawer.open ? drawer.noteAction : undefined,
      },
      h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
      h("div", { "data-blank-space": "" }, "Blank area"),
      h("button", { "data-sidebar-search-toggle": "", "aria-expanded": true }),
      h("div", { "data-sidebar-search-pill": "" }, h("input", { "data-search-input": "" })),
      h("div", { "data-section": "Design" }, h("button", { "data-section-toggle": "", "aria-expanded": true }, "Design")),
      h("div", { "data-swipe-row": "" }, h("button", { "data-swipe-action": "" }, "Mark read")),
      h("button", { "data-row": "pick-row" }, "Scout"),
      h("div", { "data-bot-menu": "" }, h("button", { "data-action": "delete-item" }, "Delete")),
      h("div", { role: "alertdialog" }, h("button", { "data-action": "confirm-delete" }, "Confirm")),
    );
  }
  await act(async () => root.render(h(InteractiveDeleteShell, { place: START })));
  expect(expanded()).toBe("true");

  // Non-navigation interactions before deleting must not pollute `acted`.
  await press("[data-sidebar-search-toggle]");
  await act(async () => {
    container.querySelector("[data-search-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    container.querySelector("[data-search-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await press("[data-section-toggle]");
  await press("[data-swipe-action]");
  await press("[data-blank-space]");
  // Even if an earlier navigation button was clicked without closing, entering the context menu + alertdialog clears `acted`.
  await press('[data-row="pick-row"]');
  await press('[data-action="delete-item"]');
  await press('[data-action="confirm-delete"]');

  await act(async () => root.render(h(InteractiveDeleteShell, { place: { ...START, selectedId: "next-bot" } })));
  expect(expanded()).toBe("true");
});

it("stays open on background botThread or groupThread changes after search typing, section toggle, or blank-area click", async () => {
  function NonNavShell({ place }: { place: DrawerPlace }) {
    const drawer = useBotListDrawer(place);
    return h(
      "div",
      {
        onClickCapture: drawer.open ? drawer.noteAction : undefined,
        onKeyDownCapture: drawer.open ? drawer.noteAction : undefined,
      },
      h("button", { "aria-label": "Open bot list", "aria-expanded": drawer.open, onClick: drawer.show }),
      h("aside", null,
        h("div", { "data-blank-space": "" }, "Header"),
        h("button", { "data-sidebar-search-toggle": "", "aria-expanded": false }),
        h("div", { "data-sidebar-search-pill": "" }, h("input", { "data-search-input": "" })),
        h("div", { "data-section": "Ops" }, h("button", { "data-section-toggle": "", "aria-expanded": true }, "Ops")),
        h("button", { "data-plus-menu": "", "aria-haspopup": "menu" }, "+"),
        h("button", { "data-row": "thread" }, "Open thread")),
    );
  }
  const renderNonNav = (place: DrawerPlace) => act(async () => root.render(h(NonNavShell, { place })));
  await renderNonNav(START);
  await press('[aria-label="Open bot list"]');
  expect(expanded()).toBe("true");

  await press("[data-sidebar-search-toggle]");
  await act(async () => {
    container.querySelector("[data-search-input]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  });
  await renderNonNav({ ...START, botThread: "cross-device-1" });
  expect(expanded()).toBe("true");

  await press("[data-section-toggle]");
  await press("[data-plus-menu]");
  await press("[data-blank-space]");
  await act(async () => {
    container.querySelector('[data-row="thread"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  await renderNonNav({ ...START, botThread: undefined, groupThread: "cross-device-group" });
  expect(expanded()).toBe("true");

  // Explicit row click still closes the drawer once the picked conversation lands.
  await press('[data-row="thread"]');
  await renderNonNav({ ...START, botThread: "user-picked", groupThread: undefined });
  expect(expanded()).toBe("false");
});
