// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { KEY_CATALOG } from "../keys/key-catalog";
import { fullContext, type SearchHit } from "./settings-index";
import type { SettingsPlace } from "./settings-context";
import {
  SettingsSearchField,
  SettingsSearchResults,
  hitLabel,
  ownerLabel,
  searchLocation,
  searchWhere,
} from "./SettingsNavSearch";

const computerPlace: SettingsPlace = {
  name: "This computer",
  kind: "computer",
  color: null,
  named: false,
};

const cloudPlace: SettingsPlace = {
  name: "Acme Cloud",
  kind: "cloud",
  color: "blue",
  named: true,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocale("en");
});

describe("SettingsNavSearch helpers", () => {
  it("resolves ownerLabel, hitLabel, searchWhere, and searchLocation across contexts", () => {
    expect(ownerLabel("place", cloudPlace, true)).toBe("Acme Cloud");
    expect(ownerLabel("account", cloudPlace, true)).toBe(t("settings.page.account"));
    expect(ownerLabel("app", computerPlace, true, false)).toBe(t("settings.page.app"));
    expect(ownerLabel("app", computerPlace, false, false)).toBe(t("settings.section.general"));
    expect(ownerLabel("app", computerPlace, false, true)).toBe(t("settings.page.app"));

    const ctx = fullContext({ desktop: true, advanced: false });
    const overviewHit: SearchHit = {
      entry: { id: "page:overview", page: "overview", labelKey: "settings.page.overview" },
      elsewhere: false,
      score: 100,
    };
    expect(hitLabel(overviewHit, cloudPlace, true)).toBe("Acme Cloud");
    expect(searchWhere(overviewHit, cloudPlace, ctx)).toBeNull();
    expect(searchLocation(overviewHit, cloudPlace, ctx)).toBe("");

    const jumpHit: SearchHit = {
      entry: { id: "shortcuts", page: "app", jump: "shortcuts", labelKey: "sidebar.menu.shortcuts" },
      elsewhere: false,
      score: 80,
    };
    expect(searchLocation(jumpHit, cloudPlace, ctx)).toBe(t("settings.search.opensShortcuts"));
    expect(searchWhere(jumpHit, cloudPlace, ctx)).toEqual({ owner: t("settings.search.opensShortcuts") });

    const remoteHit: SearchHit = {
      entry: { id: "wifi", page: "phone", anchor: "reach", labelKey: "devices.route.wifi", sectionKey: "settings.section.phoneDevices" },
      elsewhere: true,
      score: 70,
    };
    expect(searchWhere(remoteHit, cloudPlace, ctx)).toEqual({
      owner: t("rail.thisComputer"),
      page: t("settings.section.phoneDevices"),
    });
    expect(searchLocation(remoteHit, cloudPlace, ctx)).toContain(t("rail.thisComputer"));
  });
});

describe("SettingsSearchField", () => {
  it("handles ArrowDown, clear button, and Escape clearing vs closing", async () => {
    const onQuery = vi.fn();
    const onClose = vi.fn();
    const onFirst = vi.fn();

    await act(async () => {
      root.render(createElement(SettingsSearchField, { query: "", onQuery, onClose, onFirst }));
    });
    expect(container.querySelector("kbd")?.textContent).toBe("/");

    const input = container.querySelector<HTMLInputElement>("input[data-settings-search]")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(SettingsSearchField, { query: "backup", onQuery, onClose, onFirst }));
    });
    const clearBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("settings.search.clear")}"]`)!;
    await act(async () => {
      clearBtn.click();
    });
    expect(onQuery).toHaveBeenCalledWith("");

    onClose.mockClear();
    onQuery.mockClear();
    let escEvent!: KeyboardEvent;
    await act(async () => {
      escEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      container.querySelector<HTMLInputElement>("input[data-settings-search]")!.dispatchEvent(escEvent);
    });
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onQuery).toHaveBeenCalledWith("");
    expect(onClose).not.toHaveBeenCalled();

    onClose.mockClear();
    onQuery.mockClear();
    await act(async () => {
      const composing = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true });
      const webkitIme = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      Object.defineProperty(webkitIme, "keyCode", { value: 229 });
      const field = container.querySelector<HTMLInputElement>("input[data-settings-search]")!;
      field.dispatchEvent(composing);
      field.dispatchEvent(webkitIme);
    });
    expect(onQuery).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("SettingsSearchResults", () => {
  it("caps local and elsewhere hits to 8, highlights query matches, and wires hit/key callbacks", async () => {
    const ctx = fullContext({ desktop: true, advanced: false });
    const onHit = vi.fn();
    const onKey = vi.fn();
    const keyEntry = KEY_CATALOG[0]!;

    const localHits: SearchHit[] = Array.from({ length: 10 }, (_, index) => ({
      entry: {
        id: `local-${index}`,
        page: "ai",
        anchor: `anchor-${index}`,
        labelKey: "settings.recovery.title",
      },
      elsewhere: false,
      score: 100 - index,
      advanced: index === 0,
    }));
    const remoteHits: SearchHit[] = Array.from({ length: 9 }, (_, index) => ({
      entry: {
        id: `remote-${index}`,
        page: "phone",
        anchor: `remote-${index}`,
        labelKey: "devices.route.wifi",
      },
      elsewhere: true,
      score: 50 - index,
    }));

    await act(async () => {
      root.render(createElement(SettingsSearchResults, {
        ctx,
        place: cloudPlace,
        hits: [...localHits, ...remoteHits],
        keyHits: [keyEntry],
        onKey,
        query: "recovery",
        onHit,
      }));
    });

    const renderedHits = container.querySelectorAll("button[data-settings-hit]");
    expect(renderedHits).toHaveLength(16);
    expect(container.textContent).toContain(t("settings.simple.advanced"));
    expect(container.textContent).toContain(t("settings.search.otherPlaces"));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[data-settings-hit="local-0"]')!.click();
      container.querySelector<HTMLButtonElement>(`button[data-settings-key-result="${keyEntry.id}"]`)!.click();
    });
    expect(onHit).toHaveBeenCalledWith(localHits[0]);
    expect(onKey).toHaveBeenCalledWith(keyEntry);

    await act(async () => {
      root.render(createElement(SettingsSearchResults, {
        ctx,
        place: cloudPlace,
        hits: [],
        keyHits: [],
        onKey,
        query: "no-match-token",
        onHit,
      }));
    });
    expect(container.querySelector('[data-settings-no-match=""]')).not.toBeNull();
    expect(container.querySelector('a[target="_blank"]')).not.toBeNull();
  });
});
