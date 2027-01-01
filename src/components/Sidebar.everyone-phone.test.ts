// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { INTERFACE_MODE_KEY } from "@/lib/interface-mode";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { PHONE_LAYOUT } from "@/lib/use-media-query";
import { BotEditorStore, initialState, type Bot, type Group } from "@/state/store";

const ensureDefaultGroup = vi.hoisted(() => vi.fn());
vi.mock("@/lib/department-api", async (original) => ({
  ...await original<typeof import("@/lib/department-api")>(),
  ensureDefaultGroup,
}));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    capabilities: { dictation: { available: false }, host: { packaged: false, platform: "other" }, localComputer: { available: false } },
    ready: true,
  }),
}));

const { Sidebar } = await import("./Sidebar");

const bot = (id: string, section?: string): Bot => ({
  id, name: id, section, threadId: `${id}-main`, title: "", description: "", color: "green", unread: false,
  notifications: true, messages: [], modelSelection: { instanceId: "test", model: "test" },
  tasks: [{ threadId: `${id}-main`, title: `${id} main`, createdAt: 1 }],
});

const everyoneGroup = (extra: Partial<Group> = {}): Group => ({
  id: "grp-everyone",
  threadId: "t-everyone",
  name: "Everyone",
  memberIds: ["b1", "b2"],
  messages: [],
  defaultResponder: { kind: "auto" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  defaultKind: "team",
  ...extra,
});

const dispatch = vi.fn();
const onClose = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function mockPhone(phone: boolean) {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    const match = matchMedia(query);
    Object.defineProperty(match, "matches", { value: phone && query === PHONE_LAYOUT });
    return match;
  });
}

async function renderSidebar(state: Partial<typeof initialState> = {}) {
  await act(async () => root.render(createElement(BotEditorStore, {
    value: {
      state: { ...initialState, connected: true, bots: [bot("b1", "Ops"), bot("b2", "Ops")], groups: [], sections: ["Ops"], selectedId: "b1", activeView: "chat", ...state },
      dispatch,
      flushBotPatches: async () => null,
      refreshInstances: async () => {},
      refreshModels: async () => {},
    },
    children: createElement(Sidebar, { open: true, onClose }),
  })));
}

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => { storage.clear(); },
  });
  localStorage.setItem(INTERFACE_MODE_KEY, "raw");
  setLocale("en");
  dispatch.mockClear();
  onClose.mockClear();
  ensureDefaultGroup.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setActivePwaAuth(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("phone / PWA top-left Everyone pill", () => {
  it("places the compact Everyone pill in the top-left header on 390px phone/PWA, avoids duplicating it in the list, shows unread/selected state, and selects on click", async () => {
    mockPhone(true);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_sess_1",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    const group = everyoneGroup({ unread: true });
    await renderSidebar({ groups: [group], selectedId: "b1" });

    const topRow = host.querySelector<HTMLElement>("[data-sidebar-top-row]")!;
    const topLeft = topRow.querySelector<HTMLElement>("[data-sidebar-phone-left]")!;
    const topButtons = host.querySelector<HTMLElement>("[data-sidebar-top-buttons]")!;
    const pill = topLeft.querySelector<HTMLButtonElement>('[data-sidebar-everyone-pill="grp-everyone"]')!;
    const unreadPill = topLeft.querySelector<HTMLButtonElement>("[data-sidebar-unread-filter]")!;
    expect(pill).not.toBeNull();
    expect(unreadPill).not.toBeNull();
    expect(pill.textContent).toContain("Everyone");
    expect(pill.querySelector("[data-everyone-unread]")).not.toBeNull();
    expect(pill.getAttribute("aria-label")).toBe("Everyone · Unread");
    expect(pill.getAttribute("aria-current")).toBeNull();
    expect(pill.className).not.toContain("border-hairline");
    expect(pill.className).not.toContain("bg-card");
    // Unread filter sits immediately to the right of Everyone on the same single top row, both before the right-side Search + buttons.
    expect(pill.compareDocumentPosition(unreadPill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(unreadPill.compareDocumentPosition(topButtons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(unreadPill.className).toContain("shrink-0");
    expect(unreadPill.className).toContain("whitespace-nowrap");
    expect(unreadPill.getAttribute("aria-pressed")).toBe("false");
    expect(unreadPill.dataset.sidebarUnreadFilter).toBe("1");
    expect(unreadPill.querySelector("[data-sidebar-unread-count]")?.textContent).toBe("1");
    expect(unreadPill.querySelector("[data-sidebar-unread-count]")?.className).toContain("tabular-nums");

    // Mobile PWA top bar stays strictly single-row: no quick filter bar, no standalone unread row, no view menu.
    expect(host.querySelector("[data-pwa-quick-filter-bar]")).toBeNull();
    expect(host.querySelectorAll("[data-sidebar-unread-filter]")).toHaveLength(1);
    expect(host.querySelector("[data-sidebar-view-options]")).toBeNull();
    expect(topButtons.querySelectorAll("button")).toHaveLength(2);
    expect(topButtons.querySelector("[data-sidebar-search-toggle]")).not.toBeNull();
    expect(topButtons.querySelector('button[aria-label="New or share"]')).not.toBeNull();

    // Tapping the inline Unread pill toggles the unread filter cleanly on mobile.
    await act(async () => unreadPill.click());
    expect(topLeft.querySelector<HTMLButtonElement>("[data-sidebar-unread-filter]")?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => unreadPill.click());
    expect(topLeft.querySelector<HTMLButtonElement>("[data-sidebar-unread-filter]")?.getAttribute("aria-pressed")).toBe("false");

    // Must not duplicate Everyone as a full-width list row in the scroller body.
    expect(host.querySelector('[data-sidebar-group-row="grp-everyone"]')).toBeNull();
    expect(host.querySelector('[data-default-group="team"]')).toBeNull();

    // Clicking the pill selects the group and dismisses the phone sidebar once.
    await act(async () => pill.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "grp-everyone" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Selected state highlights the pill and marks aria-current="page".
    await renderSidebar({ groups: [group], selectedId: "grp-everyone", activeView: "chat" });
    const selectedPill = host.querySelector<HTMLButtonElement>('[data-sidebar-everyone-pill="grp-everyone"]')!;
    expect(selectedPill.getAttribute("aria-current")).toBe("page");
    expect(selectedPill.className).toContain("bg-raised");
    expect(selectedPill.className).toContain("h-10");
    expect(selectedPill.className).not.toContain("size-10");

    // Context menu opens for materialized Everyone group on right-click.
    await act(async () => {
      selectedPill.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 48, clientY: 24 }));
    });
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("materializes the stand-in Everyone pill in Advanced phone mode via ensureDefaultGroup and closes the drawer", async () => {
    mockPhone(true);
    localStorage.setItem(INTERFACE_MODE_KEY, "advanced");
    const created = everyoneGroup();
    ensureDefaultGroup.mockResolvedValue({ group: created });

    await renderSidebar({ groups: [] });
    const pill = host.querySelector<HTMLButtonElement>('[data-sidebar-everyone-pill="standin"]')!;
    expect(pill).not.toBeNull();
    expect(host.querySelector('[data-default-group="team"]')).toBeNull();

    await act(async () => pill.click());
    await vi.waitFor(() => expect(ensureDefaultGroup).toHaveBeenCalledWith({ kind: "team" }));
    expect(dispatch).toHaveBeenCalledWith({ type: "groupPatched", group: created });
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: created.id });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps Everyone searchable in the list when filtering with query on phone", async () => {
    mockPhone(true);
    const group = everyoneGroup();
    await renderSidebar({ groups: [group] });
    expect(host.querySelector('[data-sidebar-everyone-pill="grp-everyone"]')).not.toBeNull();
    expect(host.querySelector('[data-sidebar-group-row="grp-everyone"]')).toBeNull();

    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search bots and messages"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchInput, "every");
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector('[data-sidebar-everyone-pill="grp-everyone"]')).toBeNull();
    expect(host.querySelector('[data-sidebar-group-row="grp-everyone"]')).not.toBeNull();
  });

  it("keeps desktop (phone=false) layout unchanged: Everyone stays as a list row, top bar keeps SidebarViewMenu, and never renders mobile top pills", async () => {
    mockPhone(false);
    const group = everyoneGroup();
    await renderSidebar({ groups: [group] });

    expect(host.querySelector("[data-sidebar-everyone-pill]")).toBeNull();
    expect(host.querySelector('[data-sidebar-group-row="grp-everyone"]')).not.toBeNull();
    expect(host.querySelector("[data-sidebar-view-options]")).not.toBeNull();
    expect(host.querySelector("[data-sidebar-top-row] [data-sidebar-unread-filter]")).toBeNull();
    expect(host.querySelector("[data-sidebar-unread-filter]")).not.toBeNull();
  });

  it("keeps the inline Unread filter cleanly left-aligned on mobile PWA when there is no Everyone group", async () => {
    mockPhone(true);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_sess_1",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    await renderSidebar({ groups: [] });

    const topRow = host.querySelector<HTMLElement>("[data-sidebar-top-row]")!;
    const topLeft = topRow.querySelector<HTMLElement>("[data-sidebar-phone-left]")!;
    expect(topLeft.querySelector("[data-sidebar-everyone-pill]")).toBeNull();
    const unreadPill = topLeft.querySelector<HTMLButtonElement>("[data-sidebar-unread-filter]")!;
    expect(unreadPill).not.toBeNull();
    expect(unreadPill.dataset.sidebarUnreadFilter).toBe("0");
    expect(unreadPill.querySelector("[data-sidebar-unread-count]")).toBeNull();
    expect(unreadPill.className).toContain("text-ink-tertiary");
  });

  it("surfaces store errors inside the open phone/PWA bot list drawer and dismisses them", async () => {
    mockPhone(true);
    setActivePwaAuth({
      ownerKey: "https://relay.mxhan.com::env::s1",
      relayUrl: "https://relay.mxhan.com",
      token: "omb_sess_1",
      deviceId: "d1",
      environmentId: "env",
      sessionId: "s1",
      serverName: "Mac",
      scopes: ["client"],
      pairedAt: 1,
    });
    await renderSidebar({ error: "stop this bot's active routine before deleting the bot" });

    const alert = host.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("stop this bot's active routine before deleting the bot");

    const dismiss = alert!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => dismiss.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: null });
  });
});
