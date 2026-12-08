// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale, t } from "@/lib/i18n";
import { productName } from "@/lib/brand";
import { KEY_CATALOG } from "../keys/key-catalog";
import { fullContext, pageById, visiblePages, type SearchHit } from "./settings-index";
import type { SettingsPlace } from "./settings-place";
import type { AccountSummary } from "./account-summary";
import type { PhonePlaceState } from "./phone-status";

const fixture = vi.hoisted(() => ({
  botCount: 2,
  accountSummary: {
    signedIn: true,
    email: "ada@example.com",
    plan: "Pro",
    paid: true,
  } as AccountSummary,
  profile: { name: "Ada Lovelace", email: "ada@example.com" } as { name?: string; email?: string; avatarUrl?: string } | undefined,
  phoneState: { kind: "paired", count: 1, connected: true } as PhonePlaceState,
  updaterState: null as { status?: string; manualReleaseUrl?: string } | null,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        bots: Array.from({ length: fixture.botCount }, (_, i) => ({ id: `b${i}` })),
      },
      dispatch: vi.fn(),
    }),
  };
});

vi.mock("./account-summary", async (importOriginal) => {
  const original = await importOriginal<typeof import("./account-summary")>();
  return {
    ...original,
    useAccountSummary: () => fixture.accountSummary,
    useYou: () => ({ profile: fixture.profile, session: null }),
  };
});

vi.mock("./phone-status", () => ({
  usePhonePlaceState: () => fixture.phoneState,
}));

vi.mock("@/lib/updater", () => ({
  useUpdaterState: () => fixture.updaterState,
}));

vi.mock("./pages/SettingsPageBody", () => ({
  preloadSettingsPage: () => Promise.resolve(),
}));

vi.mock("@/lib/app-links", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/app-links")>();
  return {
    ...original,
    desktopAppVersion: () => "1.2.3",
  };
});

const {
  PlaceBadge,
  SettingsNav,
  SettingsSearchField,
  hitLabel,
  ownerLabel,
  pageLabel,
  searchLocation,
  searchWhere,
} = await import("./SettingsNav");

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

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.botCount = 2;
  fixture.accountSummary = {
    signedIn: true,
    email: "ada@example.com",
    plan: "Pro",
    paid: true,
  };
  fixture.profile = { name: "Ada Lovelace", email: "ada@example.com" };
  fixture.phoneState = { kind: "paired", count: 1, connected: true };
  fixture.updaterState = null;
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

describe("SettingsNav pure helpers", () => {
  it("computes ownerLabel and pageLabel across desktop, browser Simple, and browser Advanced contexts", () => {
    expect(ownerLabel("place", cloudPlace, true)).toBe("Acme Cloud");
    expect(ownerLabel("account", cloudPlace, true)).toBe(t("settings.page.account"));
    expect(ownerLabel("app", computerPlace, true, false)).toBe(t("settings.page.app"));
    expect(ownerLabel("app", computerPlace, false, false)).toBe(t("settings.section.general"));
    expect(ownerLabel("app", computerPlace, false, true)).toBe(t("settings.page.app"));

    expect(pageLabel(pageById("overview"), cloudPlace, true)).toBe("Acme Cloud");
    expect(pageLabel(pageById("account"), cloudPlace, true)).toBe(t("settings.page.account"));
    expect(pageLabel(pageById("app"), computerPlace, false, false)).toBe(t("settings.section.general"));
    expect(pageLabel(pageById("ai"), computerPlace, true)).toBe(t("settings.group.ai"));
  });

  it("formats hitLabel, searchWhere, and searchLocation for pages, rows, jumps, and elsewhere hits", () => {
    const ctx = fullContext({ desktop: true, advanced: true });

    const overviewHit: SearchHit = {
      entry: { id: "page:overview", page: "overview", labelKey: "settings.page.overview" },
      elsewhere: false,
      score: 90,
    };
    expect(hitLabel(overviewHit, cloudPlace, true)).toBe("Acme Cloud");
    expect(searchWhere(overviewHit, cloudPlace, ctx)).toBeNull();
    expect(searchLocation(overviewHit, cloudPlace, ctx)).toBe("");

    const appHit: SearchHit = {
      entry: { id: "page:app", page: "app", labelKey: "settings.page.app" },
      elsewhere: false,
      score: 90,
    };
    expect(hitLabel(appHit, computerPlace, false, false)).toBe(t("settings.section.general"));

    const rowHit: SearchHit = {
      entry: {
        id: "wifi",
        page: "phone",
        anchor: "reach",
        labelKey: "devices.route.wifi",
        sectionKey: "phone.reach.title",
      },
      elsewhere: true,
      score: 80,
    };
    expect(hitLabel(rowHit, cloudPlace, true)).toBe(t("devices.route.wifi", { app: productName(), helper: "" }));
    expect(searchWhere(rowHit, cloudPlace, ctx)).toEqual({
      owner: t("rail.thisComputer"),
      page: t("settings.section.phoneDevices"),
    });
    expect(searchLocation(rowHit, cloudPlace, ctx)).toBe(
      `${t("rail.thisComputer")} › ${t("settings.section.phoneDevices")} › ${t("phone.reach.title")}`,
    );

    const jumpHit: SearchHit = {
      entry: { id: "shortcuts", page: "app", labelKey: "sidebar.menu.shortcuts", jump: "shortcuts" },
      elsewhere: false,
      score: 70,
    };
    expect(searchWhere(jumpHit, computerPlace, ctx)).toEqual({
      owner: t("settings.search.opensShortcuts"),
    });
  });
});

describe("PlaceBadge and SettingsSearchField", () => {
  it("renders PlaceMark for colored places, Laptop glyph for unnamed computer, and initials for named uncolored place", async () => {
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(PlaceBadge, { place: computerPlace, size: 20 }),
          createElement(PlaceBadge, {
            place: { kind: "computer", name: "Work Mac", color: null, named: true },
            size: 20,
          }),
          createElement(PlaceBadge, { place: cloudPlace, size: 20 }),
        ),
      );
    });

    const unnamedBadge = container.querySelectorAll('[data-place-badge="computer"]')[0]!;
    const namedBadge = container.querySelectorAll('[data-place-badge="computer"]')[1]!;
    expect(unnamedBadge.querySelector("svg")).not.toBeNull();
    expect(namedBadge.textContent?.trim()).toBe("WM");
    expect(container.querySelectorAll('[data-place-badge="computer"]')).toHaveLength(2);
  });

  it("handles ArrowDown, Escape clear vs close, and clear button in SettingsSearchField", async () => {
    const onQuery = vi.fn();
    const onClose = vi.fn();
    const onFirst = vi.fn();

    await act(async () => {
      root.render(createElement(SettingsSearchField, { query: "", onQuery, onClose, onFirst }));
    });
    const input = container.querySelector<HTMLInputElement>("input[data-settings-search]")!;
    expect(container.querySelector("kbd")?.textContent).toBe("/");

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(onFirst).toHaveBeenCalledTimes(1);

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(createElement(SettingsSearchField, { query: "theme", onQuery, onClose, onFirst }));
    });
    const filledInput = container.querySelector<HTMLInputElement>("input[data-settings-search]")!;
    await act(async () => {
      filledInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onQuery).toHaveBeenCalledWith("");

    const clearBtn = container.querySelector<HTMLButtonElement>(`button[aria-label="${t("settings.search.clear")}"]`)!;
    await act(async () => {
      clearBtn.click();
    });
    expect(onQuery).toHaveBeenCalledTimes(2);
  });
});

describe("SettingsNav", () => {
  it("renders owner groups, active page, narrow chevrons, status dot, and supports click and keyboard navigation", async () => {
    const ctx = fullContext({ desktop: true, advanced: true });
    const pages = visiblePages(ctx);
    const onOpen = vi.fn();
    const onQuery = vi.fn();
    const onHit = vi.fn();
    const onKey = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        createElement(SettingsNav, {
          ctx,
          place: computerPlace,
          pages,
          current: "ai",
          query: "",
          hits: [],
          keyHits: [],
          onQuery,
          onOpen,
          onHit,
          onKey,
          onClose,
          narrow: true,
        }),
      );
    });

    expect(container.querySelector('[data-settings-group="place"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-group="account"]')).not.toBeNull();
    expect(container.querySelector('[data-settings-group="app"]')).not.toBeNull();

    const aiBtn = container.querySelector<HTMLButtonElement>('button[data-settings-page="ai"]')!;
    expect(aiBtn.getAttribute("aria-current")).toBe("page");
    expect(container.querySelector('button[data-settings-page="phone"] .bg-success')).not.toBeNull();

    await act(async () => {
      aiBtn.click();
    });
    expect(onOpen).toHaveBeenCalledWith("ai");

    const searchInput = container.querySelector<HTMLInputElement>("input[data-settings-search]")!;
    await act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    const navButtons = [...container.querySelectorAll<HTMLButtonElement>("button[data-settings-page]")];
    expect(document.activeElement).toBe(navButtons[0]);

    await act(async () => {
      navButtons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(navButtons[1]);

    await act(async () => {
      navButtons[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(navButtons.at(-1));

    await act(async () => {
      navButtons.at(-1)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(navButtons[0]);
  });

  it("renders search hits, Advanced tag, key catalog hits, elsewhere section, and empty-match state", async () => {
    const ctx = fullContext({ desktop: true, advanced: false });
    const pages = visiblePages(ctx);
    const onHit = vi.fn();
    const onKey = vi.fn();
    const keyEntry = KEY_CATALOG[0]!;

    const localHit: SearchHit = {
      entry: { id: "backup-model", page: "ai", anchor: "backup-model", labelKey: "settings.recovery.title" },
      elsewhere: false,
      score: 90,
      advanced: true,
    };
    const remoteHit: SearchHit = {
      entry: { id: "wifi", page: "phone", anchor: "reach", labelKey: "devices.route.wifi" },
      elsewhere: true,
      score: 70,
    };

    await act(async () => {
      root.render(
        createElement(SettingsNav, {
          ctx,
          place: cloudPlace,
          pages,
          current: "overview",
          query: "backup",
          hits: [localHit, remoteHit],
          keyHits: [keyEntry],
          onQuery: vi.fn(),
          onOpen: vi.fn(),
          onHit,
          onKey,
          onClose: vi.fn(),
          narrow: false,
        }),
      );
    });

    expect(container.querySelector('[data-settings-results=""]')).not.toBeNull();
    expect(container.textContent).toContain(t("settings.simple.advanced"));
    expect(container.textContent).toContain(t("settings.search.otherPlaces"));

    const hitBtn = container.querySelector<HTMLButtonElement>('button[data-settings-hit="backup-model"]')!;
    await act(async () => {
      hitBtn.click();
    });
    expect(onHit).toHaveBeenCalledWith(localHit);

    const keyBtn = container.querySelector<HTMLButtonElement>(`button[data-settings-key-result="${keyEntry.id}"]`)!;
    await act(async () => {
      keyBtn.click();
    });
    expect(onKey).toHaveBeenCalledWith(keyEntry);

    await act(async () => {
      root.render(
        createElement(SettingsNav, {
          ctx,
          place: cloudPlace,
          pages,
          current: "overview",
          query: "zzzz-no-match",
          hits: [],
          keyHits: [],
          onQuery: vi.fn(),
          onOpen: vi.fn(),
          onHit,
          onKey,
          onClose: vi.fn(),
          narrow: false,
        }),
      );
    });

    const noMatch = container.querySelector('[data-settings-no-match=""]');
    expect(noMatch).not.toBeNull();
    expect(noMatch?.textContent).toContain(t("settings.noMatch", { query: "zzzz-no-match" }));
  });
});
