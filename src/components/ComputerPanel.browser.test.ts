// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { browserAvailable, type FeatureFlagConfig } from "@/lib/feature-flags";
import { t } from "@/lib/i18n";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const view = { current: "browser" };
  vi.stubGlobal("localStorage", { getItem: (key: string) => (key.startsWith("omb-computer-panel-view:") ? view.current : null), setItem: () => {} });
  return { config: {} as FeatureFlagConfig & { cloudHome?: boolean }, view,
    dispatch: vi.fn(), flushBotPatches: vi.fn(async () => null) };
});
// These cover the Advanced panel; ComputerPanel.simple.test.ts covers Simple.
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async () => ({})),
  useStore: () => ({
    state: { config: { box: { configured: false }, ...fixture.config }, bots: [bot], instances: [], computerControl: {}, routines: [], routineRuns: [] },
    dispatch: fixture.dispatch,
    flushBotPatches: fixture.flushBotPatches,
  }),
}));
import { ComputerPanel } from "./ComputerPanel";

afterAll(() => vi.unstubAllGlobals());
const bot = { id: "browser-fixture", name: "Browser fixture", modelSelection: { instanceId: "fixture" } } as Bot;
const render = (config: FeatureFlagConfig & { cloudHome?: boolean }, browser?: boolean) => {
  fixture.config = config;
  return renderToStaticMarkup(createElement(ComputerPanel, { bot: { ...bot, browser } }));
};

describe("Browser panel installation access", () => {
  const missing = { kind: "unavailable", installable: true } as const;

  it("shows the real install panel before the engine is available", () => {
    const config = { features: { browser: true }, browserEngine: missing };
    expect(render(config)).toContain("Install the browser");
    expect(browserAvailable(config)).toBe(false);
  });

  it("retains the global and per-bot opt-in gates", () => {
    expect(render({ browserEngine: missing })).toContain("Install the browser");
    expect(render({ features: { browser: false }, browserEngine: missing })).not.toContain("Install the browser");
    expect(render({ features: { browser: true }, browserEngine: missing }, false)).not.toContain("Install the browser");
  });

  it("does not offer an install on unsupported hosts and still shows a ready engine", () => {
    expect(render({ features: { browser: true }, browserEngine: { kind: "unavailable", installable: false } })).not.toContain("The browser isn't installed");
    const ready = render({ features: { browser: true }, browserEngine: { kind: "engine" } });
    expect(ready).toContain("Opening the live browser…");
    expect(ready).not.toMatch(/Loading browser…|Only admins/);
  });

  it("keeps Chrome setup failure and progress visible even when the binary exists", () => {
    const failed = render({ features: { browser: true }, browserEngine: { kind: "engine", installError: "Chrome download failed" } });
    expect(failed).toContain("Chrome download failed");
    expect(failed).toContain("Retry browser installation");
    expect(failed).not.toContain("has its own browser");
    const installing = render({ features: { browser: true }, browserEngine: { kind: "engine", installing: true } });
    expect(installing).toContain("Installing…");
    expect(installing).toContain('disabled=""');
    expect(installing).not.toContain("has its own browser");
  });
});

describe("Computer panel viewport sizing", () => {
  function panelAt(viewport: number): HTMLElement {
    const previous = window.innerWidth;
    try {
      vi.stubGlobal("innerWidth", viewport);
      const host = document.createElement("div");
      host.innerHTML = render({});
      return host.querySelector<HTMLElement>("aside[data-computer-panel]")!;
    } finally {
      vi.stubGlobal("innerWidth", previous);
    }
  }

  it("covers the chat while the default-width panel and chat cannot fit side by side", () => {
    const aside = panelAt(900);
    expect(aside.className.split(" ")).toEqual(expect.arrayContaining(["max-2xl:absolute", "max-2xl:inset-y-0", "max-2xl:right-0", "max-2xl:z-40"]));
    expect(aside.style.width).toBe("900px");
    expect(aside.style.maxWidth).toBe("900px");
    const separator = aside.querySelector<HTMLElement>('[role="separator"]')!;
    const sepClasses = separator.className.split(/\s+/);
    expect(sepClasses).toEqual(expect.arrayContaining(["inset-y-0", "-left-1.5", "z-30", "w-3", "touch-none", "max-md:hidden"]));
    expect(aside.className.split(/\s+/)).not.toContain("overflow-hidden");
  });

  it("retains the 1152px default width when the desktop has room", () => {
    expect(panelAt(2560).style.width).toBe("1152px");
  });
});

describe("Computer panel Works on", () => {
  const computerTab = async (config: FeatureFlagConfig & { cloudHome?: boolean }) => {
    fixture.view.current = "computer";
    fixture.config = config;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(ComputerPanel, { bot: { ...bot, threadId: "fixture", computer: "off" } })));
      const section = host.querySelector<HTMLElement>('[data-testid="bot-overview-works"]')!;
      const disclosure = section.querySelector("button")!;
      const content = section.querySelector<HTMLElement>("#bot-overview-works-content")!;
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(content.hidden).toBe(true);
      expect(content.querySelector('[role="group"]')).toBeNull();
      await act(async () => disclosure.click());
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      expect(content.hidden).toBe(false);
      const places = [...content.querySelectorAll('[role="group"] button')]
        .map((button) => button.querySelector("span span")?.textContent?.trim());
      return { places, text: content.textContent ?? "" };
    } finally {
      await act(async () => root.unmount());
      host.remove();
      fixture.view.current = "browser";
    }
  };

  it("lists this computer and a private desktop on a desktop or self-hosted server", async () => {
    const { places, text } = await computerTab({});
    expect(places).toEqual(["Auto", "This computer", "Private desktop", "Cloud desktop", "Browser", "Off"]);
    expect(text).toContain("Choose where this bot works.");
  });

  it("lists neither on My Cloud, and says why", async () => {
    const { places, text } = await computerTab({ cloudHome: true });
    expect(places).toEqual(["Auto", "Cloud desktop", "Browser", "Off"]);
    expect(text).toContain("Choose where this bot works. It can also use your computer whenever MausBot is open on it.");
  });
});

describe("Computer panel header", () => {
  it("names its icon-only close button", () => {
    expect(render({})).toContain(`aria-label="${t("computer.close")}"`);
  });
});
