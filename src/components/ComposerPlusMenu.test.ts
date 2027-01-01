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

  it("opens a non-focus-stealing attachment menu (photo, camera, files) in remote PWA mode and falls back to direct picker when only files are available", () => {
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

    const textarea = document.createElement("textarea");
    document.body.append(textarea);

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
      textarea.focus();
      expect(document.activeElement).toBe(textarea);

      const plusBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.add")}"]`)!;
      expect(plusBtn).not.toBeNull();
      expect(plusBtn.getAttribute("aria-haspopup")).toBe("menu");

      // Pointer/mouse press on + prevents default so the focused textarea is never blurred (keyboard stays up).
      const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      flushSync(() => plusBtn.dispatchEvent(mousedown));
      expect(mousedown.defaultPrevented).toBe(true);
      flushSync(() => plusBtn.click());
      expect(document.activeElement).toBe(textarea);

      const menu = container.querySelector<HTMLElement>("[data-composer-menu]");
      expect(menu).not.toBeNull();
      const keys = [...menu!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
      expect(keys).toEqual(["photo", "camera", "attach"]);
      expect(menu!.querySelector('[data-menu-key="goal"]')).toBeNull();
      expect(menu!.querySelector('[data-menu-key="call:turns"]')).toBeNull();

      // Clicking a menu item prevents mousedown focus steal and synchronously triggers its handler.
      const photoItem = menu!.querySelector<HTMLButtonElement>('[data-menu-key="photo"]')!;
      const itemDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      flushSync(() => photoItem.dispatchEvent(itemDown));
      expect(itemDown.defaultPrevented).toBe(true);
      flushSync(() => photoItem.click());
      expect(onAttachPhoto).toHaveBeenCalledTimes(1);
      expect(container.querySelector("[data-composer-menu]")).toBeNull();

      // Reopen and verify camera & file items trigger synchronously.
      flushSync(() => plusBtn.click());
      flushSync(() => container.querySelector<HTMLButtonElement>('[data-menu-key="camera"]')!.click());
      expect(onTakePhoto).toHaveBeenCalledTimes(1);

      flushSync(() => plusBtn.click());
      flushSync(() => container.querySelector<HTMLButtonElement>('[data-menu-key="attach"]')!.click());
      expect(onAttach).toHaveBeenCalledTimes(1);
      expect(onGoalToggle).not.toHaveBeenCalled();
      expect(onTeach).not.toHaveBeenCalled();
    }

    // When the model does not support images (no onAttachPhoto/onTakePhoto), + falls back to direct file picker.
    const onAttachOnly = vi.fn();
    flushSync(() =>
      root.render(
        createElement(ComposerPlusMenu, {
          onAttach: onAttachOnly,
          goal: { on: false, onToggle: vi.fn() },
          circle: true,
        }),
      ),
    );
    textarea.focus();
    const directBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.attachPhotoOrFile")}"]`)!;
    expect(directBtn).not.toBeNull();
    expect(directBtn.getAttribute("aria-haspopup")).toBeNull();
    const directDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    flushSync(() => directBtn.dispatchEvent(directDown));
    expect(directDown.defaultPrevented).toBe(true);
    flushSync(() => directBtn.click());
    expect(onAttachOnly).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-composer-menu]")).toBeNull();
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
