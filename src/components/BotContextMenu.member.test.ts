import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: true, admin: false as boolean | null, defaultBot: false, personDefault: false }));
vi.mock("react", async (importOriginal) => ({ ...await importOriginal<typeof import("react")>(), useLayoutEffect: () => {} }));
vi.mock("react-dom", async (importOriginal) => ({ ...await importOriginal<typeof import("react-dom")>(), createPortal: (node: ReactNode) => node }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [fixture.defaultBot ? { ...chief, defaultBot: fixture.personDefault ? { person: "member@example.com" } : {} } : chief, scout] }, dispatch: vi.fn() }) };
});

const { BotContextMenu } = await import("./Sidebar");
const base = { threadId: "thread", title: "", description: "", notifications: true, color: "green", unread: false, messages: [], modelSelection: { instanceId: "test", model: "test" } } as const;
const scout = { ...base, id: "scout", name: "Scout", tasks: [{ threadId: "thread", title: "a" }, { threadId: "t2", title: "b" }] } as unknown as Bot;
const chief = { ...base, id: "luna", name: "Luna", chiefOfStaff: true } as unknown as Bot;

beforeEach(() => {
  fixture.advanced = true;
  fixture.admin = false;
  fixture.defaultBot = false;
  fixture.personDefault = false;
  vi.stubGlobal("document", { body: {} });
  vi.stubGlobal("window", { innerWidth: 1_000, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} });
});
afterEach(() => vi.unstubAllGlobals());

const render = (bot: Bot) => renderToStaticMarkup(createElement(BotContextMenu, {
  menu: { botId: bot.id, x: 10, y: 10 }, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
  onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn(),
}));

describe("a team bot's actions for a session without the admin scope", () => {
  it("offers nothing it would refuse and says why the crown is greyed", () => {
    const html = render(scout);
    for (const refused of [">Archive</button>", ">Delete bot</button>", "Duplicate", "Move to department", "Delete all threads"]) expect(html).not.toContain(refused);
    expect(html).toContain('title="Only an admin of this installation can choose the Chief of Staff."');
    expect(html).not.toContain("Choose Claude or an ACP model provider first");
  });

  it("does not offer to remove a Chief of Staff", () => {
    const html = render(chief);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Only an admin of this installation can choose the Chief of Staff\."[^>]*>.*Remove Chief of Staff/);
  });

  it("leaves Archive, Delete and Move to department out of the simple menu", () => {
    fixture.advanced = false;
    const html = render(scout);
    for (const refused of [">Archive</button>", ">Delete bot</button>", "Move to department"]) expect(html).not.toContain(refused);
  });

  it("keeps every action for an admin", () => {
    fixture.admin = true;
    const html = render(scout);
    for (const offered of [">Archive</button>", ">Delete bot</button>", "Duplicate", "Move to department"]) expect(html).toContain(offered);
    expect(html).toContain("Choose Claude or an ACP model provider first");
  });

  it("offers demotion only after admin authority is known", () => {
    fixture.defaultBot = true;
    for (const admin of [false, null]) {
      fixture.admin = admin;
      expect(render(chief)).not.toContain("Make this a regular bot");
    }
    fixture.admin = true;
    expect(render(chief)).toContain("Make this a regular bot");
    fixture.advanced = false;
    expect(render(chief)).toContain("Make this a regular bot");
    fixture.personDefault = true;
    expect(render(chief)).not.toContain("Make this a regular bot");
  });

  it("offers Archive and Delete to a personal-host Owner PWA session without exposing admin-only actions", async () => {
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
      fixture.admin = false;
      fixture.advanced = false;
      const html = render(scout);
      expect(html).toContain(">Delete bot</button>");
      expect(html).toContain(">Archive</button>");
      expect(html).not.toContain("Duplicate");
      expect(html).not.toContain("Delete all conversations");
    } finally {
      setActivePwaAuth(null);
    }
  });
});

describe("Pin and Unpin in Simple", () => {
  const renderWith = (bot: Bot, tiles?: { primary: string | null }) => renderToStaticMarkup(createElement(BotContextMenu, {
    menu: { botId: bot.id, x: 10, y: 10 }, onClose: vi.fn(), onArchive: vi.fn(), onDelete: vi.fn(),
    onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn(), tiles,
  }));

  it("reads Unpin on the main tile's bot, a default bot included, where tiles show", () => {
    fixture.advanced = false;
    expect(renderWith(chief, { primary: "luna" })).toContain(">Unpin<");
    expect(renderWith(scout, { primary: "scout" })).toContain(">Unpin<");
    expect(renderWith(scout, { primary: "luna" })).toContain(">Pin<");
  });

  it("reads the bot's own pin where no tiles show, the phone and the collapsed rail", () => {
    fixture.advanced = false;
    expect(renderWith(chief)).toContain(">Pin<");
  });
});
