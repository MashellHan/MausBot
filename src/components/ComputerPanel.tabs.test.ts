// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";
import { MEMORY_INDEX } from "@/lib/memory";

const fixture = vi.hoisted(() => ({ advanced: true, android: false, browser: false, computerSurface: "cloud" as string, page: undefined as unknown }));

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useCaptionChrome: () => ({ padClass: undefined }),
  useDesktopCapabilities: () => ({
    ready: true,
    capabilities: {
      host: { platform: "darwin", label: "Host", session: "unknown", packaged: true, homeDir: "/Users/me" },
      windowChrome: "native",
      screenPreview: { available: false, interaction: "none" },
      dictation: { available: false, engine: "none", onDevice: false },
      localComputer: { available: false, support: "unsupported", enabled: false, status: "unavailable" },
    },
  }),
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CloudScreenPreview", () => ({ CloudScreenPreview: () => null }));
vi.mock("./AndroidDevicePanel", () => ({ AndroidDevicePanel: () => null, useAndroidUsbDevices: () => ({ devices: fixture.android ? [{ serial: "p1" }] : [] }) }));
vi.mock("./BrowserPanel", () => ({ BrowserPanel: ({ page }: { page?: unknown }) => { fixture.page = page; return null; } }));
vi.mock("./CloudBackendPicker", () => ({ CloudBackendPicker: () => null }));
vi.mock("./bot-settings/RoutinesSection", () => ({ RoutinesSection: () => null }));
vi.mock("./mini-apps/MiniAppsPanel", () => ({ MiniAppsPanel: () => createElement("div", { "data-testid": "mini-apps-panel" }) }));
vi.mock("./data/DataPanel", () => ({ DataPanel: () => createElement("div", { "data-testid": "data-panel" }) }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: async (path: string) => {
    if (path.includes("/memory/file?")) return { path: MEMORY_INDEX, text: "", hash: "", exists: false };
    if (path.startsWith("/api/bots/scout/computer/control")) return { held: false, helpReason: null };
    if (path.startsWith("/api/bots/scout/computer?")) return { surface: fixture.computerSurface, backend: "box", configured: true, box: { boxId: "bx_23456789", state: "ready" } };
    return {};
  },
}));

const { ComputerPanel } = await import("./ComputerPanel");
const { requestPanelPage } = await import("@/lib/page-open");
const { BotEditorStore, initialState } = await import("@/state/store");

const engine = (instanceId: string) => ({
  instanceId, driverKind: "claudeAgent", displayName: instanceId, access: "subscription",
  snapshot: { state: "available", version: "1", authenticated: true },
  models: { default: "m", options: [{ id: "m", label: "M" }] },
  capabilities: { computerMcp: true, browserMcp: true },
}) as InstanceInfo;
const makeBot = (patch: Partial<Bot> = {}): Bot => ({
  id: "scout", threadId: "thread", name: "Scout", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, computer: "cloud", messages: [],
  modelSelection: { instanceId: "claude", model: "m" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
  ...patch,
}) as unknown as Bot;

let root: Root | null = null;
const value = (): Parameters<typeof BotEditorStore>[0]["value"] => ({
  state: { ...initialState, instances: [engine("claude"), engine("codex")], config: { box: { configured: true },
    ...(fixture.browser ? { features: { browser: true }, browserEngine: { kind: "engine" } } : {}) } as AppState["config"] } as AppState,
  dispatch: vi.fn(),
  flushBotPatches: async () => null,
  refreshInstances: async () => {},
  refreshModels: async () => {},
});
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const open = async (bot: Bot) => {
  if (!root) {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  flushSync(() => root!.render(createElement(BotEditorStore, { value: value(), children: createElement(ComputerPanel, { bot }) })));
  await settle();
};
const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="computer-tabs"] [role="tab"]')];
const tab = (label: string) => tabs().find((candidate) => candidate.textContent?.trim() === label)!;
const tabLabels = () => tabs().map((candidate) => candidate.textContent?.trim());
const selected = () => tabs().find((candidate) => candidate.getAttribute("aria-selected") === "true")?.textContent?.trim();
const tabStops = () => tabs().filter((candidate) => candidate.getAttribute("tabindex") === "0").map((candidate) => candidate.textContent?.trim());
const tabListName = () => document.querySelector('[data-testid="computer-tabs"]')?.getAttribute("aria-label");
const press = (label: string, key: string) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  flushSync(() => tab(label).dispatchEvent(event));
  return event;
};

beforeAll(() => {
  vi.stubGlobal("ogb", undefined);
});
beforeEach(() => {
  // The panel remembers each conversation's tab, so one test's click must not choose the next test's tab.
  const saved = new Map<string, string>([["omb-computer-panel-view:scout", "computer"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  fixture.advanced = true;
  fixture.android = false;
  fixture.browser = false;
  fixture.computerSurface = "cloud";
  fixture.page = undefined;
});
afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  setLocale("en");
});

describe("Computer panel tab", () => {
  it("keeps the Bot tab when Auto resolves its surface to browser, and switches to Browser only when the live place is explicitly browser", async () => {
    fixture.browser = true;
    fixture.computerSurface = "browser";
    await open(makeBot({ computer: undefined as unknown as Bot["computer"] }));
    expect(selected()).toBe("Bot");
    await open(makeBot({ computer: "browser" }));
    expect(selected()).toBe("Browser");
  });

  it("opens Bot by default even when the bot uses the browser", async () => {
    localStorage.removeItem("omb-computer-panel-view:scout");
    fixture.browser = true;
    await open(makeBot({ computer: "browser" }));
    expect(selected()).toBe("Bot");
    expect(document.querySelector('[data-testid="bot-overview-intro"]')).not.toBeNull();
    await open(makeBot({ computer: "browser", busy: true }));
    expect(selected()).toBe("Bot");
    flushSync(() => tab("Data").click());
    await open(makeBot({ computer: "browser", busy: false }));
    expect(selected()).toBe("Data");
  });

  it("honors a new Mini Apps open over a previously selected browser", async () => {
    localStorage.setItem("omb-computer-panel-view:scout", "browser");
    fixture.browser = true;
    await open(makeBot({ computer: "browser" }));
    expect(selected()).toBe("Browser");
    root?.unmount();
    root = null;
    localStorage.setItem("omb-computer-panel-view:scout", "mini-apps");
    await open(makeBot({ computer: "browser" }));
    expect(selected()).toBe("Mini Apps");
  });

  it.each(["agent-team", "usage"])("restores the retired %s tab into Mini Apps", async (view) => {
    localStorage.setItem("omb-computer-panel-view:scout", view);
    await open(makeBot());
    expect(selected()).toBe("Mini Apps");
    expect(document.querySelector('[data-testid="mini-apps-panel"]')).not.toBeNull();
    expect(tabLabels()).not.toContain("Agent Team");
    expect(tabLabels()).not.toContain("Usage");
  });

  it("names the tablist from the active catalog", async () => {
    setLocale("de");
    await open(makeBot());
    expect(document.querySelector('[data-testid="computer-tabs"]')?.getAttribute("role")).toBe("tablist");
    expect(tabListName()).toBe(t("computer.tabsAria"));
    expect(tabListName()).not.toBe("Bot panel view");
  });

  it("stays on Data through a model change and follows a conversation change", async () => {
    await open(makeBot());
    expect(selected()).toBe("Bot");
    flushSync(() => tab("Data").click());
    await settle();
    expect(selected()).toBe("Data");
    await vi.waitFor(() => expect(document.querySelector('[data-testid="data-panel"]')).not.toBeNull());

    await open(makeBot({ modelSelection: { instanceId: "codex", model: "m" } }));
    expect(selected()).toBe("Data");
    expect(document.querySelector('[data-testid="data-panel"]')).not.toBeNull();

    await open(makeBot({ threadId: "thread-2", tasks: [{ threadId: "thread-2", title: "Second", createdAt: 2, approvalMode: "ask" }] } as Partial<Bot>));
    expect(selected()).toBe("Bot");
  });

  it("shows the Browser tab with a published page's Open, and hands the page to the browser to open", async () => {
    fixture.browser = true;
    await open(makeBot());
    expect(selected()).toBe("Bot");
    const PAGE = "https://abcdefghijklmnopqrstuvwxyz.mausbot.page/";
    flushSync(() => requestPanelPage("scout", PAGE));
    await settle();
    expect(selected()).toBe("Browser");
    expect(fixture.page).toMatchObject({ botId: "scout", url: PAGE });
    flushSync(() => tab("Data").click());
    flushSync(() => requestPanelPage("another-bot", PAGE));
    await settle();
    expect(selected()).toBe("Data");
  });

  it("marks the selected trigger and only that one", async () => {
    await open(makeBot());
    expect(tabs().map((candidate) => candidate.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false", "false", "false"]);

    flushSync(() => tab("Data").click());
    await settle();
    expect(tabs().map((candidate) => candidate.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "true", "false", "false"]);
  });

  it("keeps one Tab stop and moves it with the arrow, Home and End keys", async () => {
    await open(makeBot());
    expect(tabStops()).toEqual(["Bot"]);

    press("Bot", "ArrowRight");
    await settle();
    expect(selected()).toBe("Routines");
    expect(tabStops()).toEqual(["Routines"]);
    expect(document.activeElement).toBe(tab("Routines"));

    press("Routines", "ArrowLeft");
    await settle();
    expect(selected()).toBe("Bot");
    expect(document.activeElement).toBe(tab("Bot"));

    // Wraps around the row's ends.
    press("Bot", "ArrowLeft");
    await settle();
    expect(selected()).toBe("Mini Apps");
    press("Mini Apps", "ArrowRight");
    await settle();
    expect(selected()).toBe("Bot");

    press("Bot", "End");
    await settle();
    expect(selected()).toBe("Mini Apps");
    expect(document.activeElement).toBe(tab("Mini Apps"));
    press("Mini Apps", "Home");
    await settle();
    expect(selected()).toBe("Bot");
    expect(document.activeElement).toBe(tab("Bot"));
  });

  it("leaves the vertical arrows to the page's scrolling", async () => {
    await open(makeBot());
    flushSync(() => tab("Bot").focus());
    expect(press("Bot", "ArrowDown").defaultPrevented).toBe(false);
    expect(press("Bot", "ArrowUp").defaultPrevented).toBe(false);
    await settle();
    expect(selected()).toBe("Bot");
    expect(document.activeElement).toBe(tab("Bot"));
  });

  it("moves to Phone when an Android device appears", async () => {
    fixture.android = true;
    await open(makeBot());
    expect(tabLabels()).toEqual(["Bot", "Routines", "Phone", "Browser", "Data", "Files", "Mini Apps"]);
    press("Routines", "ArrowRight");
    await settle();
    expect(selected()).toBe("Phone");
  });

  it("keeps one selected tab when Android disconnects", async () => {
    fixture.android = true;
    await open(makeBot());
    flushSync(() => tab("Phone").click());
    await settle();
    expect(selected()).toBe("Phone");

    fixture.android = false;
    await open(makeBot());
    expect(tabLabels()).not.toContain("Phone");
    expect(selected()).toBe("Bot");
  });

  it("exposes Bot, Browser, Data, Files, and Mini Apps tabs in Simple/Raw mode and switches cleanly", async () => {
    fixture.advanced = false;
    await open(makeBot());
    expect(tabLabels()).toEqual(["Bot", "Browser", "Data", "Files", "Mini Apps"]);

    flushSync(() => tab("Mini Apps").click());
    await settle();
    expect(document.querySelector('[data-testid="mini-apps-panel"]')).not.toBeNull();

    flushSync(() => tab("Data").click());
    await settle();
    expect(document.querySelector('[data-testid="data-panel"]')).not.toBeNull();

    flushSync(() => tab("Files").click());
    await settle();
    expect(document.querySelector('[data-testid="computer-files"]')).not.toBeNull();

    flushSync(() => tab("Browser").click());
    await settle();
    expect(document.querySelector('[data-testid="browser-off"]')).not.toBeNull();
  });

  it("opens pinned Mini Apps via initialBotPanelView in Simple/Raw mode", async () => {
    fixture.advanced = false;
    localStorage.removeItem("omb-computer-panel-view:scout");
    localStorage.setItem("omb-mini-app-bot-pin:scout", "pinned-app-1");
    await open(makeBot());
    expect(selected()).toBe("Mini Apps");
    expect(document.querySelector('[data-testid="mini-apps-panel"]')).not.toBeNull();
    localStorage.removeItem("omb-mini-app-bot-pin:scout");
  });

  it("omits Mini Apps tab in Remote PWA mode while keeping Data and Files", async () => {
    fixture.advanced = false;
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
      await open(makeBot());
      expect(tabLabels()).toEqual(["Bot", "Browser", "Data", "Files"]);
    } finally {
      setActivePwaAuth(null);
    }
  });

  it("points every selected trigger at its panel and the panel back", async () => {
    await open(makeBot());
    for (const label of ["Bot", "Routines", "Browser", "Data", "Files", "Mini Apps"]) {
      flushSync(() => tab(label).click());
      await settle();
      const trigger = tab(label);
      const panel = document.getElementById(trigger.getAttribute("aria-controls")!);
      expect(panel?.getAttribute("role")).toBe("tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(trigger.id);
    }
  });

  it("puts every selected panel in the tab sequence", async () => {
    await open(makeBot());
    for (const label of ["Bot", "Routines", "Browser", "Data", "Files", "Mini Apps"]) {
      flushSync(() => tab(label).click());
      await settle();
      const panel = document.getElementById(tab(label).getAttribute("aria-controls")!);
      expect(panel?.getAttribute("tabindex"), label).toBe("0");
    }
  });
});
