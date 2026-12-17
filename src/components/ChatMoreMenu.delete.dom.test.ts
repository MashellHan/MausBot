// @vitest-environment happy-dom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Action, type AppState, type Bot } from "@/state/store";
import { setActivePwaAuth } from "@/lib/pwa-transport";

const mocks = vi.hoisted(() => ({
  admin: false as boolean | null,
}));

vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => mocks.admin }));
vi.mock("@/lib/interface-mode", async (original) => ({
  ...(await original<typeof import("@/lib/interface-mode")>()),
  useAdvancedMode: () => false,
}));
vi.mock("@/lib/thread-preferences", async (original) => ({
  ...(await original<typeof import("@/lib/thread-preferences")>()),
  useShowThreads: () => false,
}));

const { ChatMoreMenu } = await import("./ChatMoreMenu");

const bot: Bot = {
  id: "pepper",
  threadId: "main",
  mainThreadId: "main",
  name: "Pepper",
  title: "",
  description: "",
  color: "green",
  notifications: true,
  unread: false,
  busy: false,
  messages: [],
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "main", title: "Main", createdAt: 1, busy: false, activity: "idle" }],
};

describe("ChatMoreMenu delete bot confirmation", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.admin = false;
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
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    setActivePwaAuth(null);
    vi.unstubAllGlobals();
  });

  it("opens ConfirmDialog from ChatMoreMenu Delete bot and dispatches deleteBot on confirm", async () => {
    const dispatched: Action[] = [];
    const state: AppState = { ...initialState, bots: [bot], selectedId: bot.id };
    await act(async () => {
      root.render(
        h(BotEditorStore, {
          value: {
            state,
            dispatch: (action: Action) => { dispatched.push(action); },
            flushBotPatches: async () => null,
            refreshInstances: async () => {},
            refreshModels: async () => {},
          },
          children: h(ChatMoreMenu, { bot, phoneHeader: true }),
        }),
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      trigger.click();
    });

    const deleteItem = document.querySelector<HTMLButtonElement>('[data-menu-key="delete-bot"]');
    expect(deleteItem).not.toBeNull();
    expect(deleteItem?.textContent).toContain("Delete bot");

    await act(async () => {
      deleteItem!.click();
    });

    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Delete Pepper?");
    expect(dispatched).toEqual([]);

    const confirmBtn = [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "Delete");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    expect(dispatched).toContainEqual({ type: "deleteBot", botId: "pepper" });
  });

  it("closes ConfirmDialog on Cancel without dispatching deleteBot", async () => {
    const dispatched: Action[] = [];
    const state: AppState = { ...initialState, bots: [bot], selectedId: bot.id };
    await act(async () => {
      root.render(
        h(BotEditorStore, {
          value: {
            state,
            dispatch: (action: Action) => { dispatched.push(action); },
            flushBotPatches: async () => null,
            refreshInstances: async () => {},
            refreshModels: async () => {},
          },
          children: h(ChatMoreMenu, { bot, phoneHeader: true }),
        }),
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-menu-key="delete-bot"]')!.click();
    });

    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const cancelBtn = [...dialog!.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.trim() === "Cancel");
    expect(cancelBtn).toBeDefined();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dispatched).toEqual([]);
  });

  it("hides Delete bot in ChatMoreMenu for a protected defaultBot", async () => {
    const defaultBot: Bot = { ...bot, defaultBot: { kind: "host", setAt: 1 } };
    const state: AppState = { ...initialState, bots: [defaultBot], selectedId: defaultBot.id };
    await act(async () => {
      root.render(
        h(BotEditorStore, {
          value: {
            state,
            dispatch: () => {},
            flushBotPatches: async () => null,
            refreshInstances: async () => {},
            refreshModels: async () => {},
          },
          children: h(ChatMoreMenu, { bot: defaultBot, phoneHeader: true }),
        }),
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click();
    });
    expect(document.querySelector('[data-menu-key="delete-bot"]')).toBeNull();
  });
});
