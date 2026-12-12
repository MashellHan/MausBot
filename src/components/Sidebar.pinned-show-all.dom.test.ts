// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Bot } from "@/state/store";
import { forgetSidebarCollapsedFoldersForTests, forgetSidebarShowAllForTests, SIDEBAR_SHOW_ALL_KEY } from "@/lib/sidebar-preferences";

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...await original<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => true }));

const { BotThreadList, botRowProps } = await import("./Sidebar");
const { SidebarBotActivity } = await import("./SidebarBotActivity");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Nine loose threads: the short list keeps six, so the oldest are hidden until "Show all".
const loose = Array.from({ length: 9 }, (_, index) => ({ threadId: `loose-${index}`, title: `Loose chat ${index}`, createdAt: 100 + index }));
const filed = [
  { threadId: "filed-pinned", title: "Filed pinned", createdAt: 1_000, projectId: "folder", pinned: true },
  { threadId: "filed-plain", title: "Filed plain", createdAt: 1_001, projectId: "folder" },
];
const bot: Bot = {
  id: "maus", threadId: "loose-8", name: "Maus", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  projects: [{ id: "folder", name: "Taxes" }],
  tasks: [...loose, ...filed],
};
const crowded: Bot = {
  ...bot,
  threadId: "loose-12",
  tasks: [
    ...Array.from({ length: 13 }, (_, index) => ({ threadId: `loose-${index}`, title: `Loose chat ${index}`, createdAt: 100 + index, unread: true, pinned: index < 2 })),
    ...filed.map((task) => task.threadId === "filed-plain" ? { ...task, archivedAt: 1 } : task),
  ],
};

let host: HTMLElement;
let root: Root;
const render = async (candidate: Bot = bot, query = "") => act(async () => {
  root.render(createElement(BotThreadList, { ...botRowProps(initialState, vi.fn(), candidate, { density: "comfortable", query, onMenu: vi.fn() }), selected: true }));
});
const mount = async (candidate: Bot = bot, query = "") => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render(candidate, query);
};
const unmount = async () => {
  await act(async () => { root.unmount(); });
  host.remove();
};
const button = (label: string) => [...host.querySelectorAll("button")]
  .find((element) => element.textContent?.trim() === label || element.getAttribute("aria-label") === label);
const click = async (label: string) => {
  const target = button(label);
  expect(target, label).toBeTruthy();
  await act(async () => { target!.click(); });
};
const saved = () => JSON.parse(localStorage.getItem(SIDEBAR_SHOW_ALL_KEY) ?? "[]");

beforeEach(() => {
  localStorage.clear();
  forgetSidebarShowAllForTests();
  forgetSidebarCollapsedFoldersForTests();
});
afterEach(() => { document.body.innerHTML = ""; });

describe("a bot's Show all threads", () => {
  it("stays on after the list unmounts (bot collapsed or app reloaded) until Show fewer", async () => {
    await mount();
    expect(host.textContent).not.toContain("Loose chat 0");
    await click("Show all 11 threads");
    expect(host.textContent).toContain("Loose chat 0");
    await unmount();

    forgetSidebarShowAllForTests(); // read it back from storage, as a reload would
    expect(saved()).toEqual(["maus"]);
    await mount();
    expect(host.textContent).toContain("Loose chat 0");
    expect(button("Show all 11 threads")).toBeUndefined();

    await click("Show fewer threads");
    expect(host.textContent).not.toContain("Loose chat 0");
    expect(button("Show all 11 threads")).toBeTruthy();
    expect(saved()).toEqual([]);
    await unmount();
  });

  it("reads a change another window saved while no list was showing", async () => {
    await mount();
    await click("Show all 11 threads");
    await unmount();

    localStorage.setItem(SIDEBAR_SHOW_ALL_KEY, "[]"); // another window picked Show fewer meanwhile
    await mount();
    expect(host.textContent).not.toContain("Loose chat 0");
    expect(button("Show all 11 threads")).toBeTruthy();
    await unmount();
  });
});

describe("a bot's ungrouped threads", () => {
  const looseRows = () => [...host.querySelectorAll('[data-sidebar-thread-row^="loose-"]')];

  it("shows ten ordinary ungrouped threads before the whole-bot Show all action", async () => {
    const ordinary: Bot = {
      ...bot,
      threadId: "loose-14",
      tasks: Array.from({ length: 15 }, (_, index) => ({ threadId: `loose-${index}`, title: `Loose chat ${index}`, createdAt: 100 + index })),
    };
    await mount(ordinary);
    expect(looseRows()).toHaveLength(10);
    expect(button("Show all 15 threads")).toBeTruthy();
    await click("Show all 15 threads");
    expect(looseRows()).toHaveLength(15);
  });

  it("bounds a long list while keeping show all, search and bulk selection available", async () => {
    const withHidden: Bot = { ...crowded, tasks: [...crowded.tasks!, { threadId: "filed-old", title: "Filed old", createdAt: 50, projectId: "folder" }] };
    await mount(withHidden);
    expect(looseRows()).toHaveLength(10);
    expect(looseRows()[0]?.getAttribute("data-sidebar-thread-row")).toBe("loose-12");
    expect(looseRows().slice(1, 3).map((row) => row.getAttribute("data-sidebar-thread-row"))).toEqual(expect.arrayContaining(["loose-0", "loose-1"]));
    expect(host.textContent).toContain("Filed pinned");

    await click("Show 3 more");
    expect(looseRows()).toHaveLength(13);
    expect(button("Show less")?.getAttribute("aria-expanded")).toBe("true");
    await click("Show less");
    expect(looseRows()).toHaveLength(10);

    await click("Show all 15 threads");
    expect(looseRows()).toHaveLength(13);
    expect(button("Show 3 more")).toBeUndefined();
    expect(host.querySelectorAll("[data-sidebar-thread-row]")).toHaveLength(15);
    expect(button("Show fewer threads")).toBeTruthy();
    await click("Show fewer threads");
    expect(looseRows()).toHaveLength(10);

    await render(withHidden, "Loose chat");
    expect(looseRows()).toHaveLength(13);
    expect(button("Show 3 more")).toBeUndefined();
    await render(withHidden);
    await click("Select threads");
    expect(looseRows()).toHaveLength(13);
    expect(button("Show 3 more")).toBeUndefined();
    await click("Done");
  });
});

describe("a collapsed folder", () => {
  it("keeps showing its pinned threads and hides the rest", async () => {
    await mount();
    expect(host.textContent).toContain("Filed plain");
    await click("Collapse Taxes threads");
    expect(host.textContent).toContain("Filed pinned");
    expect(host.textContent).not.toContain("Filed plain");
    await unmount();
  });
});

describe("a collapsed bot's pinned thread", () => {
  it("is marked pinned, not unread, when nothing is going on in it", () => {
    const html = renderToStaticMarkup(createElement(SidebarBotActivity, {
      bot, rowThreadId: bot.threadId, density: "comfortable", pendingQueued: {}, dispatch: vi.fn(),
    }));
    expect(html).toContain('aria-label="Maus: Filed pinned · Pinned"');
    expect(html).not.toContain("Unread");
  });
});
