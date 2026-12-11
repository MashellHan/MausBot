// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { resetTailnetAutoSyncForTest, type TailnetAutoSyncState } from "@/lib/tailnet-auto-sync";
import { TailnetSyncedBots } from "./TailnetSyncedBots";

let container: HTMLDivElement;
let root: Root;
let current: TailnetAutoSyncState;
let notifyChanged: () => void;

const bridge = {
  state: vi.fn(async () => current),
  refresh: vi.fn(async () => current),
  openBot: vi.fn(async () => true),
  onChanged: vi.fn((cb: () => void) => {
    notifyChanged = cb;
    return () => {};
  }),
};

const render = async (query = "") => {
  await act(async () => root.render(createElement(TailnetSyncedBots, { query })));
  await act(async () => {});
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  current = {
    v: 1,
    enabled: true,
    here: { id: "local", name: "MacBook Pro", local: true },
    peers: [
      {
        id: "peer-mini2",
        name: "MacMini-2",
        local: false,
        state: "ready",
        bots: [
          { peerId: "peer-mini2", peerName: "MacMini-2", id: "bot-1", threadId: "t-1", name: "Secretary", title: "Daily brief", preview: "Finished checking morning mail", unread: true },
        ],
      },
    ],
  };
  window.ogb = { tailnetSync: bridge } as never;
  for (const fn of Object.values(bridge)) fn.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetTailnetAutoSyncForTest();
  vi.unstubAllGlobals();
  delete (window as { ogb?: unknown }).ogb;
});

it("lists bots from other synced computers seamlessly without device section headers and opens the clicked bot on its host machine", async () => {
  await render();
  const section = document.body.querySelector<HTMLElement>('[data-tailnet-sync-peer="peer-mini2"]');
  expect(section).toBeTruthy();
  expect(document.body.textContent).not.toContain("On MacMini-2");
  const row = document.body.querySelector<HTMLButtonElement>('[data-tailnet-bot="peer-mini2:bot-1"]');
  expect(row).toBeTruthy();
  expect(row!.textContent).toContain("Secretary");
  expect(row!.textContent).toContain("Finished checking morning mail");
  expect(row!.getAttribute("aria-label")).toContain("Running on MacMini-2");
  await act(async () => row!.click());
  expect(bridge.openBot).toHaveBeenCalledWith("peer-mini2", "bot-1");
});

it("filters synced peer bots with the sidebar search query and reflects offline peer status", async () => {
  await render("brief");
  expect(document.body.querySelector('[data-tailnet-bot="peer-mini2:bot-1"]')).toBeTruthy();
  await render("nonexistent");
  expect(document.body.querySelector('[data-tailnet-sync-peer="peer-mini2"]')).toBeNull();

  current = {
    ...current,
    peers: [{ ...current.peers[0]!, state: "offline" }],
  };
  await render("");
  await act(async () => notifyChanged());
  expect(document.body.querySelector('[data-tailnet-sync-status]')?.textContent).toContain("MacMini-2");
});
