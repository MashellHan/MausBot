// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, reducer, type Action, type AppState, type Bot, type InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";
import { setTeamPeople, type TeamPeople } from "@/state/team-people";
import { BotContextMenu } from "./SidebarBotMenu";
import * as panelLink from "./bot-panel/panel-link";

const mocks = vi.hoisted(() => ({
  admin: true as boolean | null,
  advanced: true,
  showThreads: true,
  copyText: vi.fn(async (_content: string | Promise<string>) => "copied" as const),
  requestOwnerPick: vi.fn(),
}));

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => mocks.admin }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));
vi.mock("@/lib/interface-mode", async (original) => ({
  ...(await original<typeof import("@/lib/interface-mode")>()),
  useAdvancedMode: () => mocks.advanced,
}));
vi.mock("@/lib/thread-preferences", async (original) => ({
  ...(await original<typeof import("@/lib/thread-preferences")>()),
  useShowThreads: () => mocks.showThreads,
}));
vi.mock("@/lib/copy-text", async (original) => ({
  ...(await original<typeof import("@/lib/copy-text")>()),
  copyText: (content: string | Promise<string>) => mocks.copyText(content),
}));
vi.mock("./TeamOwner", async (original) => {
  const actual = await original<typeof import("./TeamOwner")>();
  return {
    ...actual,
    pickOwnerOf: (bot: Bot, _team: TeamPeople, at: { x: number; y: number }) => {
      mocks.requestOwnerPick({ botId: bot.id, current: bot.reportsTo ?? bot.createdBy ?? null, x: at.x, y: at.y });
    },
  };
});

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "alpha",
    threadId: "t-main",
    name: "Alpha",
    title: "",
    description: "",
    color: "blue",
    notifications: true,
    unread: false,
    messages: [],
    modelSelection: { instanceId: "inst-1", model: "test" },
    tasks: [
      { threadId: "t-main", title: "Main", createdAt: 1, unread: false },
      { threadId: "t-2", title: "Follow up", createdAt: 2, unread: false },
    ],
    ...overrides,
  };
}

const makeEngine = (agentsMcp: boolean): InstanceInfo => ({
  instanceId: "inst-1",
  driverKind: "test",
  displayName: "Test Engine",
  snapshot: { state: "available" },
  models: { default: "test", options: [] },
  capabilities: { agentsMcp },
});

const TEAM: TeamPeople = {
  admin: false,
  needsYou: [],
  me: { email: "ada@example.com", name: "Ada", role: "member", you: true },
  people: [
    { email: "ada@example.com", name: "Ada", role: "member", you: true },
    { email: "bob@example.com", name: "Bob", role: "admin" },
  ],
};

let root: Root;
let container: HTMLDivElement;
let state: AppState;
let dispatched: Action[];
let menu: { botId: string; x: number; y: number } | null;

const callbacks = {
  onClose: vi.fn(),
  onArchive: vi.fn(),
  onDelete: vi.fn(),
  onMoveToSection: vi.fn(),
  onNewFolder: vi.fn(),
  onNewTaskFolder: vi.fn(),
  onRename: vi.fn() as ((botId: string) => void) | undefined,
  onNewSection: vi.fn() as ((botId: string) => void) | undefined,
};

const dispatch = (action: Action) => {
  dispatched.push(action);
  state = reducer(state, action);
  draw();
};

const draw = () =>
  flushSync(() =>
    root.render(
      createElement(BotEditorStore, {
        value: {
          state,
          dispatch,
          flushBotPatches: async () => null,
          refreshInstances: async () => {},
          refreshModels: async () => {},
        },
        children: createElement(BotContextMenu, {
          menu,
          onClose: callbacks.onClose,
          onArchive: callbacks.onArchive,
          onDelete: callbacks.onDelete,
          onMoveToSection: callbacks.onMoveToSection,
          onNewFolder: callbacks.onNewFolder,
          onNewTaskFolder: callbacks.onNewTaskFolder,
          onRename: callbacks.onRename,
          onNewSection: callbacks.onNewSection,
        }),
      }),
    ),
  );

const menuSheet = () => document.querySelector<HTMLDivElement>('[data-bot-menu]:not([data-bot-menu-flyout])');
const flyoutSheet = (kind: "more" | "move") => document.querySelector<HTMLDivElement>(`[data-bot-menu-flyout="${kind}"]`);
const itemsIn = (rootEl: ParentNode | null = document): HTMLButtonElement[] =>
  rootEl ? [...rootEl.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')] : [];
const itemByLabel = (label: string, rootEl: ParentNode | null = document): HTMLButtonElement | undefined =>
  itemsIn(rootEl).find((button) => button.textContent === label);

beforeEach(() => {
  mocks.admin = true;
  mocks.advanced = true;
  mocks.showThreads = true;
  mocks.copyText.mockClear();
  mocks.requestOwnerPick.mockClear();
  setTeamPeople(null);
  setLocale("en");
  document.documentElement.dataset.reducedMotion = "true";

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  dispatched = [];
  state = {
    ...initialState,
    bots: [makeBot(), makeBot({ id: "beta", threadId: "b-main", name: "Beta" })],
    instances: [makeEngine(true)],
    selectedId: "beta",
    settingsOpen: false,
  };
  menu = { botId: "alpha", x: 40, y: 60 };

  callbacks.onClose.mockReset();
  callbacks.onArchive.mockReset();
  callbacks.onDelete.mockReset();
  callbacks.onMoveToSection.mockReset();
  callbacks.onNewFolder.mockReset();
  callbacks.onNewTaskFolder.mockReset();
  callbacks.onRename = vi.fn();
  callbacks.onNewSection = vi.fn();
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  setTeamPeople(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.ogb;
  setLocale("en");
});

describe("SidebarBotMenu lifecycle, focus, dismissal, and positioning", () => {
  it("renders nothing when menu is null or references an unknown bot", () => {
    menu = null;
    draw();
    expect(menuSheet()).toBeNull();

    menu = { botId: "missing-bot", x: 10, y: 10 };
    draw();
    expect(menuSheet()).toBeNull();
  });

  it("focuses the first enabled item on open and restores focus to the opener on close", () => {
    const opener = document.createElement("button");
    opener.textContent = "Opener";
    document.body.append(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    draw();
    const firstEnabled = menuSheet()!.querySelector<HTMLButtonElement>("button:not([disabled])");
    expect(document.activeElement).toBe(firstEnabled);

    menu = null;
    draw();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("closes on Escape, outside mousedown, and window blur, but ignores inside mousedown", () => {
    draw();

    const insideTarget = menuSheet()!.querySelector("button")!;
    insideTarget.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(callbacks.onClose).not.toHaveBeenCalled();

    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(callbacks.onClose).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event("blur"));
    expect(callbacks.onClose).toHaveBeenCalledTimes(3);
  });

  it("clamps menu position within viewport edges on mount and resize", () => {
    Object.defineProperty(window, "innerWidth", { value: 400, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 300, configurable: true });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      width: 200,
      height: 150,
      top: 0,
      left: 0,
      right: 200,
      bottom: 150,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));

    menu = { botId: "alpha", x: 350, y: 260 };
    draw();
    expect(menuSheet()!.style.left).toBe("192px");
    expect(menuSheet()!.style.top).toBe("142px");

    Object.defineProperty(window, "innerWidth", { value: 240, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 180, configurable: true });
    window.dispatchEvent(new Event("resize"));
    expect(menuSheet()!.style.left).toBe("32px");
    expect(menuSheet()!.style.top).toBe("22px");

    menu = { botId: "alpha", x: -50, y: -20 };
    draw();
    expect(menuSheet()!.style.left).toBe("8px");
    expect(menuSheet()!.style.top).toBe("8px");
    rectSpy.mockRestore();
  });
});

describe("SidebarBotMenu advanced mode actions and guards", () => {
  it("dispatches thread/folder callbacks when showThreads is on and omits them when off", () => {
    draw();
    flushSync(() => itemByLabel(t("task.newShort"))!.click());
    expect(dispatched).toContainEqual({ type: "newTask", botId: "alpha" });
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);

    flushSync(() => itemByLabel(t("task.folder.new"))!.click());
    expect(callbacks.onNewTaskFolder).toHaveBeenCalledWith("alpha");

    flushSync(() => itemByLabel(t("folder.new"))!.click());
    expect(callbacks.onNewFolder).toHaveBeenCalledWith("alpha");

    mocks.showThreads = false;
    draw();
    expect(itemByLabel(t("task.newShort"))).toBeUndefined();
    expect(itemByLabel(t("task.folder.new"))).toBeUndefined();
    expect(itemByLabel(t("folder.new"))).toBeUndefined();
  });

  it("toggles pin state, moves to section, duplicates, and copies conversation ID", () => {
    draw();
    flushSync(() => itemByLabel(t("sidebar.bot.pin"))!.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { pinned: true } });
    expect(itemByLabel(t("sidebar.bot.unpin"))).toBeDefined();

    flushSync(() => itemByLabel(t("sidebar.bot.moveToSection"))!.click());
    expect(callbacks.onMoveToSection).toHaveBeenCalledWith("alpha");

    flushSync(() => itemByLabel(t("sidebar.bot.duplicate"))!.click());
    expect(dispatched).toContainEqual({ type: "duplicateBot", botId: "alpha" });

    flushSync(() => itemByLabel(t("sidebar.copyConversationId"))!.click());
    expect(mocks.copyText).toHaveBeenCalledWith("t-main");
  });

  it("enforces Chief of Staff engine capability, member restriction, and removal path", () => {
    state.instances = [makeEngine(false)];
    draw();
    const blockedChief = itemByLabel(t("sidebar.bot.makeChief"))!;
    expect(blockedChief.disabled).toBe(true);
    expect(blockedChief.title).toBe(t("sidebar.bot.chiefNeedsEngine"));

    state.bots[0] = makeBot({ chiefOfStaff: true });
    draw();
    const removeChief = itemByLabel(t("sidebar.bot.removeChief"))!;
    expect(removeChief.disabled).toBe(false);
    flushSync(() => removeChief.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { chiefOfStaff: false } });

    state.instances = [makeEngine(true)];
    mocks.admin = false;
    draw();
    const memberChief = itemByLabel(t("sidebar.bot.makeChief"))!;
    expect(memberChief.disabled).toBe(true);
    expect(memberChief.title).toBe(t("sidebar.bot.chiefAdminOnly"));
  });

  it("opens bot settings on Edit profile and avoids re-toggling when settings are already open", () => {
    draw();
    flushSync(() => itemByLabel(t("sidebar.bot.editProfile"))!.click());
    expect(dispatched).toContainEqual({ type: "select", id: "alpha" });
    expect(dispatched).toContainEqual({ type: "toggleSettings", open: true });
    expect(state.settingsOpen).toBe(true);

    dispatched = [];
    state.selectedId = "alpha";
    draw();
    flushSync(() => itemByLabel(t("sidebar.bot.editProfile"))!.click());
    expect(dispatched).toContainEqual({ type: "select", id: "alpha" });
    expect(dispatched.some((action) => action.type === "toggleSettings")).toBe(false);
  });

  it("guards Archive for Chief of Staff and last visible bot, and handles deleting state", () => {
    draw();
    const archiveBtn = itemByLabel(t("sidebar.bot.archive"))!;
    expect(archiveBtn.disabled).toBe(false);
    flushSync(() => archiveBtn.click());
    expect(callbacks.onArchive).toHaveBeenCalledWith(state.bots[0]);

    const deleteBtn = menuSheet()!.querySelector<HTMLButtonElement>("button.text-danger:last-of-type")!;
    flushSync(() => deleteBtn.click());
    expect(callbacks.onDelete).toHaveBeenCalledWith(state.bots[0]);

    state.bots[0] = makeBot({ chiefOfStaff: true });
    draw();
    expect(itemByLabel(t("sidebar.bot.archive"))!.disabled).toBe(true);
    expect(itemByLabel(t("sidebar.bot.archive"))!.title).toBe(t("sidebar.bot.archiveBlockedChief"));

    state.bots = [makeBot(), makeBot({ id: "hidden-bot", hidden: true })];
    state.deletingBots = { alpha: true };
    draw();
    expect(itemByLabel(t("sidebar.bot.archive"))!.disabled).toBe(true);
    expect(itemByLabel(t("sidebar.bot.archive"))!.title).toBe(t("sidebar.bot.archiveBlockedLast"));
    const deletingBtn = [...menuSheet()!.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === t("sidebar.bot.deleteChecking"),
    )!;
    expect(deletingBtn.disabled).toBe(true);
    expect(deletingBtn.getAttribute("aria-busy")).toBe("true");
  });

  it("replaces Archive and Delete with Hide/Demote controls for default bots", () => {
    state.bots[0] = makeBot({ defaultBot: {} });
    draw();
    expect(itemByLabel(t("sidebar.bot.archive"))).toBeUndefined();
    expect(menuSheet()!.querySelector("[data-default-bot-hide]")).not.toBeNull();
    expect(menuSheet()!.querySelector("[data-default-bot-demote]")).not.toBeNull();

    flushSync(() => menuSheet()!.querySelector<HTMLButtonElement>("[data-default-bot-demote]")!.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { defaultBot: null } });

    state.bots[0] = makeBot({ defaultBot: { person: "ada@example.com" } });
    draw();
    expect(menuSheet()!.querySelector("[data-default-bot-hide]")).not.toBeNull();
    expect(menuSheet()!.querySelector("[data-default-bot-demote]")).toBeNull();

    state.bots[0] = makeBot({ defaultBot: {} });
    mocks.admin = false;
    draw();
    expect(menuSheet()!.querySelector("[data-default-bot-hide]")).not.toBeNull();
    expect(menuSheet()!.querySelector("[data-default-bot-demote]")).toBeNull();
  });

  it("applies team member permissions for owner picker, own duplicate, and own vs shared delete", () => {
    mocks.admin = false;
    setTeamPeople(TEAM);

    state.bots = [
      makeBot({
        createdBy: "ada@example.com",
        yourAccess: "edit",
        access: { everyone: "none", people: {} },
      }),
      state.bots[1]!,
    ];
    draw();
    expect(itemByLabel(t("sidebar.bot.makeChief"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.moveToSection"))).toBeUndefined();
    expect(itemByLabel(t("task.deleteAll"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.duplicate"))).toBeDefined();

    const ownerBtn = itemByLabel(t("lookedAfter.menu", { name: "Ada" }))!;
    flushSync(() => ownerBtn.click());
    expect(mocks.requestOwnerPick).toHaveBeenCalledWith({
      botId: "alpha",
      current: "ada@example.com",
      x: 40,
      y: 60,
    });

    const ownDeleteBtn = [...menuSheet()!.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === t("common.delete"),
    )!;
    expect(ownDeleteBtn.disabled).toBe(false);
    flushSync(() => ownDeleteBtn.click());
    expect(callbacks.onDelete).toHaveBeenCalledWith(state.bots[0]);

    state.bots = [
      makeBot({
        createdBy: "ada@example.com",
        yourAccess: "chat",
        visibility: "everyone",
      }),
      state.bots[1]!,
    ];
    draw();
    expect(itemByLabel(t("sidebar.bot.duplicate"))).toBeUndefined();
    const sharedDeleteBtn = itemByLabel(t("common.delete"))!;
    expect(sharedDeleteBtn.disabled).toBe(true);
    expect(sharedDeleteBtn.title).toBe(t("sidebar.bot.deleteSharedAdminOnly"));

    state.bots = [
      makeBot({
        createdBy: "bob@example.com",
        yourAccess: "chat",
        visibility: "everyone",
      }),
      state.bots[1]!,
    ];
    draw();
    expect(itemByLabel(t("lookedAfter.menu", { name: "Bob" }))).toBeUndefined();
    expect(itemByLabel(t("common.delete"))).toBeUndefined();
  });

  it("trims Advanced menu to remote-safe actions when remoteClient is active", () => {
    window.ogb = { remoteClient: { active: true } } as typeof window.ogb;
    draw();
    expect(itemByLabel(t("sidebar.bot.moveToSection"))).toBeDefined();
    expect(itemByLabel(t("sidebar.bot.editProfile"))).toBeDefined();
    expect(itemByLabel(t("sidebar.copyConversationId"))).toBeDefined();
    expect(itemByLabel(t("sidebar.bot.pin"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.makeChief"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.duplicate"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.archive"))).toBeUndefined();
  });
});

describe("SidebarBotMenu simple mode flyouts, keyboard navigation, and thread items", () => {
  beforeEach(() => {
    mocks.advanced = false;
  });

  it("manages the Move to department flyout: departments, current disabled, move, new, and remove", () => {
    state.sections = ["Sales", "Ops"];
    state.bots[0] = makeBot({ section: "Sales" });
    draw();

    const moveTrigger = menuSheet()!.querySelector<HTMLButtonElement>("[data-bot-menu-move]")!;
    flushSync(() => moveTrigger.click());
    const moveFlyout = flyoutSheet("move")!;
    expect(moveFlyout).not.toBeNull();
    expect(moveTrigger.getAttribute("aria-expanded")).toBe("true");

    const salesItem = itemByLabel("Sales", moveFlyout)!;
    const opsItem = itemByLabel("Ops", moveFlyout)!;
    expect(salesItem.disabled).toBe(true);
    expect(opsItem.disabled).toBe(false);

    flushSync(() => opsItem.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { section: "Ops" } });
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);

    flushSync(() => itemByLabel(t("sidebar.section.newContext"), flyoutSheet("move"))!.click());
    expect(callbacks.onNewSection).toHaveBeenCalledWith("alpha");

    flushSync(() => itemByLabel(t("sidebar.section.removeFromDepartment"), flyoutSheet("move"))!.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { section: "" } });
  });

  it("opens flyout on ArrowRight and closes only the flyout on ArrowLeft and Escape", () => {
    state.sections = ["Sales"];
    draw();
    const moveTrigger = menuSheet()!.querySelector<HTMLButtonElement>("[data-bot-menu-move]")!;
    moveTrigger.focus();

    flushSync(() => {
      moveTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(flyoutSheet("move")).not.toBeNull();

    flushSync(() => {
      flyoutSheet("move")!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(flyoutSheet("move")).toBeNull();
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(moveTrigger);

    flushSync(() => {
      moveTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(flyoutSheet("move")).not.toBeNull();

    flushSync(() => {
      flyoutSheet("move")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(flyoutSheet("move")).toBeNull();
    expect(callbacks.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(moveTrigger);
  });

  it("routes View threads to history conversations anchor and gates Set as main thread", () => {
    const settingsSpy = vi.spyOn(panelLink, "openBotSettings");
    state.selectedId = "alpha";
    state.bots[0] = makeBot({
      threadId: "t-2",
      mainThreadId: "t-main",
      tasks: [
        { threadId: "t-main", title: "Main", createdAt: 1 },
        { threadId: "t-2", title: "Secondary", createdAt: 2 },
      ],
    });
    draw();

    flushSync(() => itemByLabel(t("sidebar.bot.simple.viewThreads"))!.click());
    expect(settingsSpy).toHaveBeenCalledWith(expect.any(Function), "history", { botId: "alpha", anchor: "conversations" });

    const setMain = itemByLabel(t("sidebar.bot.simple.setMainThread"))!;
    expect(setMain.disabled).toBe(false);
    flushSync(() => setMain.click());
    expect(dispatched).toContainEqual({ type: "updateBot", botId: "alpha", patch: { mainThreadChoice: "t-2" } });

    state.bots[0] = makeBot({ threadId: "t-main", mainThreadId: "t-main" });
    draw();
    const alreadyMain = itemByLabel(t("sidebar.bot.simple.setMainThread"))!;
    expect(alreadyMain.disabled).toBe(true);
    expect(alreadyMain.title).toBe(t("sidebar.bot.simple.isMainThread"));

    state.bots[0] = makeBot({
      threadId: "t-private",
      tasks: [{ threadId: "t-private", title: "Private", createdAt: 1, private: true }],
    });
    draw();
    expect(itemByLabel(t("sidebar.bot.simple.setMainThread"))).toBeUndefined();
  });

  it("hides New thread for view-only access, gates Rename on team role, and trims remote Simple menu", () => {
    state.bots[0] = makeBot({ yourAccess: "view" });
    setTeamPeople(TEAM);
    draw();
    expect(itemByLabel(t("task.newShort"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.rename"))).toBeUndefined();

    setTeamPeople(null);
    state.config = { ...state.config!, team: { id: "team-1", name: "Acme", url: "https://acme.test" } } as AppState["config"];
    draw();
    expect(itemByLabel(t("sidebar.bot.rename"))).toBeUndefined();

    state.config = { ...state.config!, team: undefined } as AppState["config"];
    window.ogb = { remoteClient: { active: true } } as typeof window.ogb;
    draw();
    expect(itemByLabel(t("sidebar.bot.pin"))).toBeUndefined();
    expect(itemByLabel(t("sidebar.bot.archive"))).toBeUndefined();

    const moreTrigger = menuSheet()!.querySelector<HTMLButtonElement>("[data-bot-menu-more]")!;
    flushSync(() => moreTrigger.click());
    expect(itemsIn(flyoutSheet("more")).map((btn) => btn.textContent)).toEqual([
      t("sidebar.bot.simple.editProfile"),
      t("task.deleteAllConversations"),
    ]);
  });
});

describe("SidebarBotMenu pause errors, read error reset, and move-to-team guards", () => {
  it("dispatches store errors on pause failures and shows department-held hint and resume", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify({ error: "Pause API down" }), { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    draw();

    flushSync(() => itemByLabel(t("pause.pauseBot"))!.click());
    await expect.poll(() => dispatched.some((action) => action.type === "error" && Boolean(action.message?.includes("Pause API down")))).toBe(true);

    dispatched = [];
    flushSync(() => itemByLabel(t("pause.pauseAll"))!.click());
    await expect.poll(() => dispatched.some((action) => action.type === "error" && Boolean(action.message?.includes("Pause API down")))).toBe(true);

    state.config = {
      ...state.config!,
      pausedByPerson: { bots: [], departments: ["Sales"] },
      heldBots: ["alpha"],
    };
    draw();
    const heldBtn = itemByLabel(t("pause.pauseBot"))!;
    expect(heldBtn.disabled).toBe(true);
    expect(heldBtn.title).toBe(t("pause.byDepartment"));

    state.config = {
      ...state.config!,
      pausedByPerson: { bots: ["alpha"], departments: [] },
      heldBots: ["alpha"],
    };
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ stopped: 0 }), { headers: { "content-type": "application/json" } }));
    draw();
    const resumeBtn = itemByLabel(t("pause.resumeBot"))!;
    expect(resumeBtn.disabled).toBe(false);
    flushSync(() => resumeBtn.click());
    await expect.poll(() => fetchMock.mock.calls.length).toBe(3);
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toEqual({ kind: "bot", id: "alpha", paused: false });
  });

  it("handles non-Error read failures and clears readError when menu switches to another bot", async () => {
    state.bots[0] = makeBot({
      unread: true,
      tasks: [{ threadId: "t-main", title: "Main", createdAt: 1, unread: true }],
    });
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject("network-down")));
    draw();

    flushSync(() => itemByLabel(t("sidebar.bot.markAllRead"))!.click());
    await expect.poll(() => document.querySelector('[role="alert"]')?.textContent).toBe(t("sidebar.bot.markAllReadFailed"));

    menu = { botId: "beta", x: 40, y: 60 };
    draw();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("applies blocked hints on Move to team for defaultBot, chiefOfStaff, and last visible bot", async () => {
    window.ogb = {
      cloudSendPage: {
        teams: vi.fn(async () => ({ teams: [{ id: "team-1", name: "Acme", ready: true }] })),
      },
    } as unknown as typeof window.ogb;

    state.bots[0] = makeBot({ defaultBot: {} });
    draw();
    const moveLabel = t("teamMove.menu", { team: "Acme" });
    await expect.poll(() => itemByLabel(moveLabel)).toBeDefined();
    expect(itemByLabel(moveLabel)!.disabled).toBe(true);
    expect(itemByLabel(moveLabel)!.title).toBe(t("teamMove.blockedDefault", { name: "Alpha" }));

    state.bots[0] = makeBot({ chiefOfStaff: true });
    draw();
    expect(itemByLabel(moveLabel)!.disabled).toBe(true);
    expect(itemByLabel(moveLabel)!.title).toBe(t("teamMove.blockedChief"));

    state.bots = [makeBot()];
    draw();
    expect(itemByLabel(moveLabel)!.disabled).toBe(true);
    expect(itemByLabel(moveLabel)!.title).toBe(t("teamMove.blockedLast"));

    state.bots = [makeBot(), makeBot({ id: "beta", threadId: "b-main", name: "Beta" })];
    draw();
    expect(itemByLabel(moveLabel)!.disabled).toBe(false);
    expect(itemByLabel(moveLabel)!.title).toBe("");
  });
});
