// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, setLocale, t } from "@/lib/i18n";
import { makePwaOwnerKey } from "@/lib/pwa-config";
import { setActivePwaAuth } from "@/lib/pwa-transport";

const fixture = vi.hoisted(() => ({
  advanced: false,
  ready: true,
  capabilities: {
    platform: "darwin",
    dictation: { available: true, engine: "apple" },
  },
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({
    state: { config: null, liveCall: null },
    dispatch: vi.fn(),
  }),
}));
vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advanced,
}));
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({
    capabilities: fixture.capabilities,
    ready: fixture.ready,
  }),
}));

import { ComposerPlusMenu } from "./ComposerPlusMenu";

describe("ComposerPlusMenu", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    setLocale("en");
    setActivePwaAuth(null);
    fixture.advanced = false;
    fixture.ready = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    flushSync(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
    setActivePwaAuth(null);
    setLocale("en");
    vi.restoreAllMocks();
  });

  function openCircleMenu(callBotId = "bot-1") {
    flushSync(() =>
      root.render(
        createElement(ComposerPlusMenu, {
          onAttach: vi.fn(),
          onAttachPhoto: vi.fn(),
          goal: { on: false, onToggle: vi.fn() },
          callBotId,
          circle: true,
        }),
      ),
    );
    const plusButton = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.add")}"]`);
    expect(plusButton).not.toBeNull();
    flushSync(() => plusButton!.click());
    const menu = document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]');
    expect(menu).not.toBeNull();
    return menu!;
  }

  it("opens the native picker directly with no secondary menu in remote PWA mode (circle and non-circle, iOS and non-iOS)", () => {
    setActivePwaAuth({
      relayUrl: "https://relay.example.com",
      sessionId: "ses-1",
      deviceId: "dev-1",
      token: "tok-1",
      environmentId: "env-1",
      ownerKey: makePwaOwnerKey("https://relay.example.com", "env-1", "ses-1"),
      serverName: "Mac mini",
      scopes: ["admin"],
      pairedAt: 100,
    });

    for (const circle of [true, false]) {
      const onAttach = vi.fn();
      const onAttachPhoto = vi.fn();
      const onTakePhoto = vi.fn();
      const onGoalToggle = vi.fn();
      const onTeach = vi.fn();
      flushSync(() =>
        root.render(
          createElement(ComposerPlusMenu, {
            onAttach,
            onAttachPhoto,
            onTakePhoto,
            goal: { on: false, onToggle: onGoalToggle },
            teach: onTeach,
            callBotId: "bot-1",
            circle,
          }),
        ),
      );
      const directBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.attachPhotoOrFile")}"]`);
      expect(directBtn).not.toBeNull();
      expect(directBtn!.getAttribute("aria-haspopup")).toBeNull();
      expect(directBtn!.getAttribute("title")).toBe(t("composer.attachPhotoOrFile"));
      flushSync(() => directBtn!.click());
      expect(onAttach).toHaveBeenCalledTimes(1);
      expect(onAttachPhoto).not.toHaveBeenCalled();
      expect(onTakePhoto).not.toHaveBeenCalled();
      expect(onGoalToggle).not.toHaveBeenCalled();
      expect(onTeach).not.toHaveBeenCalled();
      expect(document.body.querySelector('[data-sidebar-popover-menu="anchored"]')).toBeNull();
      expect(document.body.querySelector("[data-composer-menu]")).toBeNull();
      expect(document.body.querySelector('[data-menu-key="goal"]')).toBeNull();
    }

    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", maxTouchPoints: 5 });
    const onAttachIos = vi.fn();
    flushSync(() =>
      root.render(
        createElement(ComposerPlusMenu, {
          onAttach: onAttachIos,
          onAttachPhoto: vi.fn(),
          onTakePhoto: vi.fn(),
          goal: { on: false, onToggle: vi.fn() },
          circle: true,
        }),
      ),
    );
    const iosDirectBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.attachPhotoOrFile")}"]`)!;
    expect(iosDirectBtn).not.toBeNull();
    expect(iosDirectBtn.getAttribute("aria-haspopup")).toBeNull();
    flushSync(() => iosDirectBtn.click());
    expect(onAttachIos).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-sidebar-popover-menu="anchored"]')).toBeNull();
    expect(document.body.querySelector('[data-menu-key="goal"]')).toBeNull();
  });

  it("shows the Call mode section and clarifies Live with its hint on desktop", async () => {
    const desktopMenu = openCircleMenu("bot-1");
    const keys = [...desktopMenu.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
    expect(keys).toEqual(["photo", "attach", "goal", "call:turns", "call:live"]);
    expect(desktopMenu.querySelector('[data-menu-key="camera"]')).toBeNull();
    expect(desktopMenu.querySelector('[role="separator"]')).not.toBeNull();
    expect(desktopMenu.textContent).toContain(t("call.mode.menu"));

    const liveRow = desktopMenu.querySelector<HTMLButtonElement>('[data-menu-key="call:live"]');
    expect(liveRow).not.toBeNull();
    expect(liveRow!.textContent).toContain(t("call.mode.live"));
    expect(liveRow!.textContent).toContain(t("call.mode.liveHint"));

    await loadLocale("zh");
    flushSync(() => root.unmount());
    root = createRoot(container);
    const zhMenu = openCircleMenu("bot-1");
    const zhLiveRow = zhMenu.querySelector<HTMLButtonElement>('[data-menu-key="call:live"]');
    expect(zhLiveRow).not.toBeNull();
    expect(zhLiveRow!.textContent).toContain("实时通话");
    expect(zhLiveRow!.textContent).toContain(t("call.mode.liveHint"));
  });
});
