// @vitest-environment happy-dom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState } from "@/state/store";

const fixture = vi.hoisted(() => ({
  activeView: "chat" as string,
  dispatch: vi.fn(),
}));

vi.mock("@/state/store-select", () => ({
  useStoreDispatch: () => fixture.dispatch,
  useStoreSelector: (selector: (s: typeof initialState) => unknown) =>
    selector({ ...initialState, activeView: fixture.activeView as typeof initialState.activeView }),
}));

import { setActivePwaAuth } from "@/lib/pwa-transport";
import { SidebarMiniAppsRow } from "./SidebarMiniAppsRow";

const PWA_AUTH = {
  ownerKey: "https://relay.mxhan.com::env::s1",
  relayUrl: "https://relay.mxhan.com",
  token: "omb_sess_1",
  deviceId: "d1",
  environmentId: "env",
  sessionId: "s1",
  serverName: "Mac",
  scopes: ["client"],
  pairedAt: 1,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.activeView = "chat";
  fixture.dispatch.mockReset();
  setActivePwaAuth(null);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setActivePwaAuth(null);
  vi.unstubAllGlobals();
});

describe("SidebarMiniAppsRow", () => {
  it("renders nothing outside Remote PWA mode", async () => {
    await act(async () => root.render(createElement(SidebarMiniAppsRow, { icons: false, large: true })));
    expect(container.querySelector("[data-sidebar-mini-apps]")).toBeNull();
  });

  it("renders the entry in Remote PWA mode, dispatches showMiniApps, calls onOpened, and marks active page", async () => {
    setActivePwaAuth(PWA_AUTH);
    fixture.activeView = "mini-apps";
    const onOpened = vi.fn();
    await act(async () => root.render(createElement(SidebarMiniAppsRow, { icons: false, large: true, onOpened })));
    const button = container.querySelector<HTMLButtonElement>("[data-sidebar-mini-apps]")!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(button.textContent).toContain("Mini Apps");
    expect(button.className).toContain("min-h-[44px]");

    await act(async () => button.click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showMiniApps" });
    expect(onOpened).toHaveBeenCalledTimes(1);
  });

  it("renders compact icon button in icon and rail densities", async () => {
    setActivePwaAuth(PWA_AUTH);
    await act(async () => root.render(createElement(SidebarMiniAppsRow, { icons: true, rail: true, large: false })));
    const button = container.querySelector<HTMLButtonElement>("[data-sidebar-mini-apps]")!;
    expect(button.getAttribute("aria-label")).toBe("Mini Apps");
    expect(button.getAttribute("title")).toBe("Mini Apps");
    expect(button.className).toContain("size-9");
  });
});
