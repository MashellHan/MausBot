// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const mocks = vi.hoisted(() => ({
  choice: null as string | null,
  serverLanguage: undefined as string | undefined,
}));

vi.mock("@/lib/language-preference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/language-preference")>();
  return {
    ...actual,
    useLanguageChoice: () => mocks.choice,
  };
});

vi.mock("@/state/store", () => ({
  api: vi.fn(),
  useStore: () => ({
    state: { config: mocks.serverLanguage !== undefined ? { language: mocks.serverLanguage } : {} },
    dispatch: vi.fn(),
  }),
}));

const { LanguageRow } = await import("./AppSettingsRows");

function selectedValue(html: string): string | undefined {
  return /<option\s+value="([^"]*)"[^>]*\bselected\b/.exec(html)?.[1]
    ?? /<option[^>]*\bselected\b[^>]*value="([^"]*)"/.exec(html)?.[1];
}

afterEach(() => {
  mocks.choice = null;
  mocks.serverLanguage = undefined;
  setLocale("en");
});

describe("LanguageRow", () => {
  it("normalizes non-canonical server config.language aliases to their offered picker option", () => {
    for (const [serverLanguage, expected] of [
      ["zh-CN", "zh"],
      ["zh_CN", "zh"],
      ["zh-HK", "zh-tw"],
      ["pt", "pt-br"],
    ] as const) {
      mocks.choice = null;
      mocks.serverLanguage = serverLanguage;
      const html = renderToStaticMarkup(createElement(LanguageRow));
      expect(selectedValue(html), serverLanguage).toBe(expected);
    }
  });

  it("keeps empty value selected for follow-system when no language is set or chosen explicitly", () => {
    mocks.choice = null;
    mocks.serverLanguage = undefined;
    expect(selectedValue(renderToStaticMarkup(createElement(LanguageRow)))).toBe("");

    mocks.choice = "";
    mocks.serverLanguage = "zh-HK";
    expect(selectedValue(renderToStaticMarkup(createElement(LanguageRow)))).toBe("");
  });
});
