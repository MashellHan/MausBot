// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: false, state: null as Partial<AppState> | null, dispatch: vi.fn(), chrome: undefined as unknown }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: fixture.dispatch }) };
});
vi.mock("@/state/store-select", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store-select")>(),
  useStoreDispatch: () => fixture.dispatch,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./DesktopCapabilities", async (importOriginal) => {
  const original = await importOriginal<typeof import("./DesktopCapabilities")>();
  return {
    ...original,
    useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin" } }, ready: true }),
    useCaptionChrome: () => fixture.chrome ?? original.captionChrome("native"),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { GroupView } = await import("./GroupView");
const { RoomHeader } = await import("./RoomHeader");
const { captionChrome } = await import("./DesktopCapabilities");
const { closeRoomPanel, useRoomPanel } = await import("@/lib/room-panel");

const NAMES = ["Desk Manager", "Vendor Bench", "Job Board Sourcer", "Paperwork", "Phone Screener", "Matcher", "Interview Coordinator", "Submission Writer", "Timesheets"];
const bots: Bot[] = NAMES.map((name, index) => ({
  id: `bot-${index}`, threadId: `thread-${index}`, name, title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
}));
const room = (patch: Partial<Group> = {}): Group => ({
  id: "desk", threadId: "desk-thread", name: "Desk HQ", description: "The recruiting desk", memberIds: bots.map((bot) => bot.id),
  defaultResponder: { kind: "member", botId: "bot-0" }, bulletin: "Desk HQ: the recruiting desk's room.\nKeep it short.",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
  usage: { input: 1200, output: 300, costUsd: 0.42, turns: 2 },
  tasks: [{ threadId: "desk-thread", title: "Desk HQ", createdAt: 1 }],
  ...patch,
});

const view = (group: Group, ogb?: unknown) => {
  vi.stubGlobal("window", { ...globalThis.window, ogb });
  try {
    return renderToStaticMarkup(createElement(GroupView, { group }));
  } finally {
    vi.unstubAllGlobals();
  }
};
const header = (markup: string) => /<div[^>]*data-roomhead-row[\s\S]*?(?=<div[^>]*role="log"|<form|$)/.exec(markup)?.[0] ?? "";

// Every control the header shows today, by what marks it in the markup.
const CONTROLS = {
  threads: 'aria-label="All threads"',
  find: 'aria-label="Find in conversation"',
  export: 'aria-label="Export conversation"',
  turnLimit: 'data-testid="conversation-turn-limit"',
  usage: 'data-testid="group-usage-chip"',
  folder: 'title="Group working folder"',
  responder: 'aria-label="Default responder"',
  members: 'aria-label="Manage members: 9 bots in this group"',
  computer: 'data-tour="computer"',
};
const shown = (markup: string) => Object.entries(CONTROLS).filter(([, mark]) => markup.includes(mark)).map(([name]) => name);
const BULLETIN = "Desk HQ: the recruiting desk&#x27;s room.";

beforeEach(() => {
  fixture.advanced = false;
  fixture.state = { bots };
  fixture.chrome = undefined;
  fixture.dispatch.mockReset();
});
afterEach(() => closeRoomPanel());

describe("the room header in Simple mode", () => {
  it("shows the room's name, up to three faces with +N and Computer", () => {
    const markup = view(room());
    const head = header(markup);
    expect(shown(head)).toEqual(["members", "computer"]);
    expect(head).toContain("data-room-name=");
    expect(head).toContain('aria-label="Open settings for Desk HQ"');
    expect(head).toContain("The recruiting desk");
    expect(head.match(/data-held|title="(?:Desk Manager|Vendor Bench|Job Board Sourcer|Paperwork|Phone Screener|Matcher|Interview Coordinator|Submission Writer|Timesheets)"/g)).toHaveLength(3);
    expect(head).toContain(">+6</span>");
    expect(markup).not.toContain(BULLETIN);
  });

  it("on a team, says who reads the room once: one glyph by its name, the words in its tooltip, none by the message box", () => {
    expect(header(view(room()))).not.toContain("data-room-audience");
    fixture.state = { bots, config: { team: { id: "acme", name: "Acme" }, rooms: { turnTimeoutMinutes: 5 } } as unknown as AppState["config"] };
    for (const advanced of [false, true]) {
      fixture.advanced = advanced;
      const markup = view(room());
      expect(header(markup).match(/data-room-audience/g)).toHaveLength(1);
      expect(header(markup)).toContain('title="Shared · everyone in this group chat can see"');
      expect(markup.match(/everyone in this group chat can see/g), "said by the title alone").toHaveLength(2);
    }
  });

  it("draws no +N while every member has a face", () => {
    const head = header(view(room({ memberIds: ["bot-0", "bot-1", "bot-2"] })));
    expect(head.match(/title="(?:Desk Manager|Vendor Bench|Job Board Sourcer)"/g)).toHaveLength(3);
    expect(head).not.toMatch(/>\+\d/);
  });

  it("keeps every control and the instructions line in Advanced mode", () => {
    fixture.advanced = true;
    const markup = view(room());
    expect(shown(header(markup))).toEqual(Object.keys(CONTROLS));
    expect(header(markup)).not.toContain("data-room-name");
    expect(markup).toContain(BULLETIN);
  });

  it("keeps today's header on a remote client, which cannot open the Room panel", () => {
    const markup = view(room(), { remoteClient: { active: true } });
    // A remote client never had the folder chip, the responder picker or Manage members.
    expect(shown(header(markup))).toEqual(["threads", "find", "export", "turnLimit", "usage"]);
    expect(header(markup)).not.toContain("data-room-name");
    expect(markup).toContain(BULLETIN);
  });

  it("declutters the room header to title + ⋯ menu in remote PWA mode without affecting desktop or remote clients", async () => {
    const { setActivePwaAuth } = await import("@/lib/pwa-transport");
    expect(header(view(room()))).not.toContain("data-header-mini-apps");
    expect(header(view(room(), { remoteClient: { active: true } }))).not.toContain("data-header-mini-apps");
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
    try {
      const markup = view(room());
      const head = header(markup);
      expect(shown(head)).toEqual(["members"]);
      expect(head).not.toContain("data-notification-bell");
      expect(head).not.toContain("The recruiting desk");
      expect(head).toContain(">Desk HQ</span>");
      expect(head).toContain("whitespace-nowrap");
      expect(head).toContain(">+7</span>");
      expect(head).toContain('data-header-mini-apps=""');
      expect(head).toContain('aria-label="Mini Apps"');
      expect(head).toContain('title="Mini Apps"');
      expect(head).toContain('data-testid="room-more"');
      expect(head.indexOf('data-header-mini-apps=""')).toBeLessThan(head.indexOf('data-testid="room-more"'));
    } finally {
      setActivePwaAuth(null);
    }
  });

  it("also offers Computer in a DM", () => {
    const markup = view(room({ dm: true, memberIds: ["bot-0"], name: "Desk Manager" }));
    expect(shown(header(markup))).toEqual(["find", "export", "turnLimit", "usage", "computer"]);
    expect(header(markup)).not.toContain("data-room-name");
  });

  it("offers Computer while a room is still being set up", () => {
    const markup = view(room({ setupCompletedAt: null, setupSkippedAt: null }));
    expect(shown(header(markup))).toEqual(["find", "export", "usage", "members", "computer"]);
    expect(header(markup)).not.toContain("data-room-name");
  });

  it("clears the mobile drawer trigger with 72px left padding in both Simple and Advanced room headers", () => {
    for (const advanced of [false, true]) {
      fixture.advanced = advanced;
      const markup = view(room());
      const headMatch = markup.match(/<div[^>]*class="([^"]*@container\/roomhead[^"]*)"/);
      expect(headMatch?.[1]).toContain("max-md:pl-[72px]");
      expect(headMatch?.[1]).toContain("max-md:pr-3");
      expect(headMatch?.[1]).not.toContain("max-md:pl-14");
    }
  });
});

describe("the Simple header's buttons", () => {
  let host: HTMLDivElement;
  let root: Root;
  const opened = { id: null as string | null };
  function Probe() {
    opened.id = useRoomPanel();
    return null;
  }
  const onOpenMembers = vi.fn();
  const draw = () => flushSync(() => root.render([
    createElement(RoomHeader, {
      key: "header", group: room(), members: bots, simple: true, setupPending: false, remoteClient: false, findOpen: false,
      onToggleFind: vi.fn(), onToggleFolder: vi.fn(), onOpenMembers, membersTriggerRef: { current: null },
    }),
    createElement(Probe, { key: "probe" }),
  ]));
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("opens the Room panel from the room's name, and Manage members from the faces", () => {
    draw();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-room-name]")!.click());
    expect(opened.id).toBe("desk");
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-room-faces]")!.click());
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-header-mini-apps]")).toBeNull();
  });

  it("opens Mini Apps when the header Mini Apps button is clicked in remote PWA mode", async () => {
    const { setActivePwaAuth } = await import("@/lib/pwa-transport");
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
    try {
      for (const simple of [false, true]) {
        flushSync(() => root.render(createElement(RoomHeader, {
          group: room(), members: bots, simple, setupPending: false, remoteClient: false, findOpen: false,
          onToggleFind: vi.fn(), onToggleFolder: vi.fn(), onOpenMembers, membersTriggerRef: { current: null },
        })));
        const miniAppsBtn = host.querySelector<HTMLButtonElement>("[data-header-mini-apps]")!;
        expect(miniAppsBtn).not.toBeNull();
        expect(miniAppsBtn.getAttribute("aria-label")).toBe("Mini Apps");
        fixture.dispatch.mockClear();
        flushSync(() => miniAppsBtn.click());
        expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps" });
      }
    } finally {
      setActivePwaAuth(null);
    }
  });

  it("cuts the header buttons out of the window's drag region", () => {
    fixture.chrome = captionChrome("mac-inset");
    // Read off the markup: happy-dom's CSSStyleDeclaration drops the Electron-only property.
    const markup = renderToStaticMarkup(createElement(RoomHeader, {
      group: room(), members: bots, simple: true, setupPending: false, remoteClient: false, findOpen: false,
      onToggleFind: vi.fn(), onToggleFolder: vi.fn(), onOpenMembers, membersTriggerRef: { current: null },
    }));
    expect(markup).toMatch(/^<div data-window-drag="" style="-webkit-app-region:drag"/);
    const buttons = markup.match(/<button[^>]*>/g)!;
    expect(buttons).toHaveLength(3);
    for (const button of buttons) expect(button).toContain('style="-webkit-app-region:no-drag"');
  });
});

it.each([false, true])("shows the browser picker only for active Team Cloud rooms (advanced %s)", advanced => {
  fixture.advanced = advanced;
  const active = room({ busyBotId: bots[0]!.id });
  const button = 'aria-label="Browser"';
  expect(header(view(active))).not.toContain(button);
  fixture.state = { bots, config: { team: { id: "team", name: "Team" }, rooms: { turnTimeoutMinutes: 5 } } as unknown as AppState["config"] };
  expect(header(view(active))).toContain(button);
  expect(header(view(room()))).not.toContain(button);
});
