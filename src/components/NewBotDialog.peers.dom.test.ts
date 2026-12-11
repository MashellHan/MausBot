// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  create: vi.fn(),
  dispatch: vi.fn(),
  close: vi.fn(),
}));

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("@/lib/create-configured-bot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/create-configured-bot")>(),
  createConfiguredBot: fixture.create,
}));
vi.mock("@/state/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/state/store")>();
  return {
    ...store,
    api: fixture.api,
    BotEditorStore: ({ children }: { children?: unknown }) => children ?? null,
    useStore: () => ({ state: store.initialState, dispatch: fixture.dispatch }),
  };
});

import { NewBotDialog } from "./NewBotDialog";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.api.mockReset();
  fixture.create.mockReset();
  fixture.dispatch.mockReset();
  fixture.close.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("NewBotDialog target computer picker", () => {
  it("hides the target computer picker when fewer than 2 computers are online", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bot-presets") {
        return { presets: [] };
      }
      if (path === "/api/peers") {
        return { peers: [{ id: "peer-local", name: "MacBook Pro", local: true, online: true }] };
      }
      if (path.startsWith("/api/bot-defaults")) {
        return { defaults: { profile: {}, memory: {}, skills: [], routines: [] }, modelSelection: { instanceId: "claude", model: "sonnet" }, suggestedName: "Pixel" };
      }
      return {};
    });

    await act(async () => root.render(createElement(NewBotDialog, { onClose: fixture.close })));
    await flush();
    expect(document.body.querySelector("[data-new-bot-target-computer]")).toBeNull();
  });

  it("defaults to local computer, switches target computer with remote defaults, and opens created remote bot in-place", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/bot-presets") {
        return { presets: [] };
      }
      if (path === "/api/peers") {
        return {
          peers: [
            { id: "peer-local", name: "MacBook Pro", local: true, online: true },
            { id: "peer-mini2", name: "Mac Mini", local: false, online: true },
            { id: "peer-off", name: "Offline Mac", local: false, online: false },
          ],
        };
      }
      if (path === "/api/bot-defaults") {
        return {
          defaults: { profile: {}, memory: {}, skills: [], routines: [] },
          modelSelection: { instanceId: "local-claude", model: "sonnet" },
          suggestedName: "LocalBot",
        };
      }
      if (path === "/api/peers/peer-mini2/proxy/api/bot-defaults") {
        return {
          defaults: { profile: {}, memory: {}, skills: [], routines: [] },
          modelSelection: { instanceId: "mini-codex", model: "gpt-5" },
          suggestedName: "MiniBot",
        };
      }
      return {};
    });

    fixture.create.mockResolvedValue({
      bot: { id: "remote-1", threadId: "t-remote-1", name: "MiniBot", messages: [] },
      warnings: [],
    });

    await act(async () => root.render(createElement(NewBotDialog, { onClose: fixture.close })));
    await flush();

    const select = document.body.querySelector<HTMLSelectElement>("[data-new-bot-target-computer] select")!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("peer-local");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "MacBook Pro (This computer)",
      "Mac Mini",
    ]);

    await act(async () => {
      select.value = "peer-mini2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();

    expect(fixture.api).toHaveBeenCalledWith("/api/peers/peer-mini2/proxy/api/bot-defaults", { local: true });
    const nameInput = document.body.querySelector<HTMLInputElement>('input[value="MiniBot"]');
    expect(nameInput).not.toBeNull();

    const createBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((btn) => btn.textContent?.includes("Create bot"))!;
    await act(async () => createBtn.click());
    await flush();

    expect(fixture.create).toHaveBeenCalledTimes(1);
    const [draftArg, scopedRequestArg] = fixture.create.mock.calls[0]!;
    expect(draftArg.bot.modelSelection).toEqual({ instanceId: "mini-codex", model: "gpt-5" });
    expect(typeof scopedRequestArg).toBe("function");

    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "botAdded",
      preserveSelection: false,
      bot: expect.objectContaining({
        id: "peer:peer-mini2:remote-1",
        peerId: "peer-mini2",
        peerBotId: "remote-1",
        peerName: "Mac Mini",
        name: "MiniBot",
      }),
    });
    expect(fixture.close).toHaveBeenCalledOnce();
  });
});
