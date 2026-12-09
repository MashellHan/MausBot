// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppState, MiniAppSummary } from "../../../../shared/mini-apps";
import {
  MiniAppExtensionsProvider,
  MiniAppFrameDrawerSlot,
  MiniAppHeaderActionsSlot,
  useMiniAppBridgeChannel,
  useMiniAppExtensionCallback,
  useMiniAppExtensionHost,
} from "./host";
import { createMiniAppExtensionRegistry } from "./registry";
import {
  MINI_APP_SLOT_FRAME_DRAWER,
  MINI_APP_SLOT_HEADER_ACTIONS,
  type MiniAppBridgeMountContext,
  type MiniAppHostExtensionSnapshot,
} from "./types";

const sampleApp: MiniAppSummary = {
  id: "app-host",
  slug: "host",
  title: "Host App",
  description: "Demo",
  status: "active",
  revision: 1,
  templateVersion: 1,
  publisherBotIds: [],
  responsibleBotId: null,
  createdAt: 1,
  updatedAt: 2,
};

const sampleDoc: MiniAppDocument = {
  app: sampleApp,
  html: "<!doctype html><html><body></body></html>",
  bindings: [],
  versions: [],
};

const sampleState: MiniAppState = {
  appId: sampleApp.id,
  revision: 1,
  templateVersion: 1,
  status: "active",
  data: [],
};

const baseHost: Omit<MiniAppHostExtensionSnapshot, "supportsPointing"> = {
  app: sampleApp,
  document: sampleDoc,
  appState: sampleState,
  canRestore: false,
  onRestorePrevious: vi.fn(),
  onRefresh: vi.fn(),
};

describe("MiniAppExtensions host", () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(() => {
    act(() => root.unmount());
    hostEl.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders header/drawer slots in extension order and wraps extension Providers", async () => {
    const registry = createMiniAppExtensionRegistry();
    registry.register({
      id: "ext-b",
      order: 20,
      Provider: ({ children }: { host: MiniAppHostExtensionSnapshot; children: ReactNode }) =>
        createElement("div", { "data-provider": "b" }, children),
      slots: {
        [MINI_APP_SLOT_HEADER_ACTIONS]: () => createElement("span", { "data-header": "b" }, "HB"),
        [MINI_APP_SLOT_FRAME_DRAWER]: () => createElement("div", { "data-drawer": "b" }, "DB"),
      },
    });
    registry.register({
      id: "ext-a",
      order: 10,
      Provider: ({ children }: { host: MiniAppHostExtensionSnapshot; children: ReactNode }) =>
        createElement("div", { "data-provider": "a" }, children),
      slots: {
        [MINI_APP_SLOT_HEADER_ACTIONS]: () => createElement("span", { "data-header": "a" }, "HA"),
      },
    });

    await act(async () => {
      root.render(
        createElement(MiniAppExtensionsProvider, {
          registry,
          host: baseHost,
          children: createElement(
            "div",
            null,
            createElement(MiniAppHeaderActionsSlot),
            createElement(MiniAppFrameDrawerSlot),
          ),
        }),
      );
    });

    const outer = hostEl.querySelector("[data-provider='a']")!;
    expect(outer.querySelector("[data-provider='b']")).not.toBeNull();
    expect(Array.from(hostEl.querySelectorAll("[data-header]"), (el) => el.textContent)).toEqual(["HA", "HB"]);
    expect(hostEl.querySelector("[data-drawer='b']")?.textContent).toBe("DB");
  });

  it("returns null from slots outside provider and tracks supportsPointing + channel pub/sub", async () => {
    await act(async () => {
      root.render(createElement("div", null, createElement(MiniAppHeaderActionsSlot), createElement(MiniAppFrameDrawerSlot)));
    });
    expect(hostEl.innerHTML).toBe("<div></div>");

    const observed: {
      snap: MiniAppHostExtensionSnapshot | null;
      channel: ReturnType<typeof useMiniAppBridgeChannel>;
    } = { snap: null, channel: null };
    function Inspector() {
      observed.snap = useMiniAppExtensionHost();
      observed.channel = useMiniAppBridgeChannel();
      return null;
    }

    const registry = createMiniAppExtensionRegistry();
    await act(async () => {
      root.render(createElement(MiniAppExtensionsProvider, { registry, host: baseHost, children: createElement(Inspector) }));
    });
    expect(observed.snap?.supportsPointing).toBe(false);

    const posted: unknown[] = [];
    let unregister: (() => void) | undefined;
    await act(async () => {
      unregister = observed.channel?.registerFrame({
        document: sampleDoc,
        state: sampleState,
        iframe: {} as HTMLIFrameElement,
        channel: observed.channel,
        getInitialized: () => true,
        postToFrame: (m: unknown) => posted.push(m),
      } as MiniAppBridgeMountContext);
    });
    expect(observed.snap?.supportsPointing).toBe(true);

    const listener = vi.fn();
    const unsub = observed.channel!.subscribe("topic:a", listener);
    observed.channel!.publish("topic:a", { ok: true });
    expect(listener).toHaveBeenCalledWith({ ok: true });
    observed.channel!.postToActiveFrames({ ping: 1 });
    expect(posted).toEqual([{ ping: 1 }]);

    unsub();
    observed.channel!.publish("topic:a", { ok: false });
    expect(listener).toHaveBeenCalledTimes(1);

    await act(async () => unregister?.());
    expect(observed.snap?.supportsPointing).toBe(false);
  });

  it("keeps useMiniAppExtensionCallback reference stable while forwarding to the latest callback", async () => {
    let stableFn: ((value: string) => void) | null = null;
    function Harness({ onFire }: { onFire?: (value: string) => void }) {
      stableFn = useMiniAppExtensionCallback(onFire);
      return null;
    }

    const first = vi.fn();
    const second = vi.fn();
    await act(async () => root.render(createElement(Harness, { onFire: first })));
    const refBefore = stableFn;
    stableFn!("one");
    expect(first).toHaveBeenCalledWith("one");

    await act(async () => root.render(createElement(Harness, { onFire: second })));
    expect(stableFn).toBe(refBefore);
    stableFn!("two");
    expect(second).toHaveBeenCalledWith("two");
    expect(first).toHaveBeenCalledTimes(1);
  });
});
