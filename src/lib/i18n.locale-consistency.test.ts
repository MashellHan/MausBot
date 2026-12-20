// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeLocale, documentLanguage, intlLocale, loadLocale, resolveLocale, setLocale, t } from "./i18n";
import { LANGUAGE_KEY, loadPageLanguage, offeredLanguage, setLanguageChoice, startupLocaleTag } from "./language-preference";
import { localizedRelativeTime } from "./relative-time";
import { locales } from "@/locales";

describe("BCP-47 regional and script locale consistency", () => {
  const available = new Set([
    "en", "de", "es", "fr", "hi", "ja", "pt", "pt-br",
    "zh", "zh-hant", "zh-hk", "zh-mo", "zh-tw", "uk", "vi", "tr", "pl", "ru", "it", "ko",
  ]);

  afterEach(() => {
    setLocale("en");
  });

  it.each([
    { tag: "zh-Hans-CN", resolved: "zh", offered: "zh", docLang: "zh" },
    { tag: "zh-Hans", resolved: "zh", offered: "zh", docLang: "zh" },
    { tag: "zh-CN", resolved: "zh", offered: "zh", docLang: "zh" },
    { tag: "zh-SG", resolved: "zh", offered: "zh", docLang: "zh" },
    { tag: "zh-Hant-HK", resolved: "zh-hant", offered: "zh-tw", docLang: "zh-TW" },
    { tag: "zh-Hant-TW", resolved: "zh-hant", offered: "zh-tw", docLang: "zh-TW" },
    { tag: "zh-TW", resolved: "zh-tw", offered: "zh-tw", docLang: "zh-TW" },
    { tag: "en-US", resolved: "en", offered: "en", docLang: "en" },
    { tag: "en-GB", resolved: "en", offered: "en", docLang: "en" },
    { tag: "ja-JP", resolved: "ja", offered: "ja", docLang: "ja" },
    { tag: "pt-BR", resolved: "pt-br", offered: "pt-br", docLang: "pt-BR" },
    { tag: "pt-PT", resolved: "pt", offered: "pt-br", docLang: "pt-BR" },
    { tag: "es-419", resolved: "es", offered: "es", docLang: "es" },
    { tag: "de-AT", resolved: "de", offered: "de", docLang: "de" },
    { tag: "ko-KR", resolved: "ko", offered: "ko", docLang: "ko" },
    { tag: "vi-VN", resolved: "vi", offered: "vi", docLang: "vi" },
  ])("normalizes $tag across resolveLocale, offeredLanguage, and documentLanguage", ({ tag, resolved, offered, docLang }) => {
    expect(resolveLocale(tag, available)).toBe(resolved);
    expect(offeredLanguage(tag)).toBe(offered);
    expect(documentLanguage(resolved)).toBe(docLang);
  });

  it("preserves same-language same-script regional Intl tags without leaking mismatched regions", async () => {
    await loadLocale("zh-Hans-CN");
    expect(activeLocale()).toBe("zh");
    expect(intlLocale("zh-CN")).toBe("zh-CN");
    expect(intlLocale("zh-Hans-CN")).toBe("zh-Hans-CN");
    expect(intlLocale("zh-SG")).toBe("zh-SG");
    expect(intlLocale("zh-TW")).toBe("zh");
    expect(intlLocale("zh-Hant-TW")).toBe("zh");
    expect(intlLocale("zh-HK")).toBe("zh");
    expect(intlLocale("zh-MO")).toBe("zh");
    expect(intlLocale("en-US")).toBe("zh");

    await loadLocale("zh-Hant-HK");
    expect(activeLocale()).toBe("zh-hant");
    expect(intlLocale("zh-Hant-HK")).toBe("zh-TW");
    expect(intlLocale("zh-TW")).toBe("zh-TW");

    await loadLocale("ja-JP");
    expect(intlLocale("ja-JP")).toBe("ja-JP");
    expect(intlLocale("en-US")).toBe("ja");

    setLocale("en");
    expect(intlLocale("en-GB")).toBe("en-GB");
    expect(intlLocale("en-US")).toBe("en-US");
    expect(intlLocale("ja-JP")).toBe("en");
  });
});

describe("localizedRelativeTime across multi-region locales", () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);

  it.each(["en-US", "zh-CN", "zh-TW", "ja-JP"])("formats seconds, minutes, hours, days, and >7d dates consistently for %s", (locale) => {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    expect(localizedRelativeTime(now - 20_000, locale, now)).toBe(rtf.format(0, "second"));
    expect(localizedRelativeTime(now - 5 * 60_000, locale, now)).toBe(rtf.format(-5, "minute"));
    expect(localizedRelativeTime(now - 3 * 3_600_000, locale, now)).toBe(rtf.format(-3, "hour"));
    expect(localizedRelativeTime(now - 86_400_000, locale, now)).toBe(rtf.format(-1, "day"));
    expect(localizedRelativeTime(now - 4 * 86_400_000, locale, now)).toBe(rtf.format(-4, "day"));

    const tenDaysAgo = now - 10 * 86_400_000;
    expect(localizedRelativeTime(tenDaysAgo, locale, now)).toBe(
      new Date(tenDaysAgo).toLocaleDateString(locale, { month: "short", day: "numeric" }),
    );
  });

  it("distinguishes Simplified Chinese, Traditional Chinese, English, and Japanese relative strings", () => {
    expect(localizedRelativeTime(now - 5 * 60_000, "zh-CN", now)).toContain("分钟");
    expect(localizedRelativeTime(now - 5 * 60_000, "zh-TW", now)).toContain("分鐘");
    expect(localizedRelativeTime(now - 5 * 60_000, "ja-JP", now)).toContain("分");
    expect(localizedRelativeTime(now - 5 * 60_000, "en-US", now)).toContain("minute");
    setLocale("zh");
    const isolated = intlLocale("zh-TW");
    expect(isolated).toBe("zh");
    expect(localizedRelativeTime(now - 5 * 60_000, isolated, now)).toContain("分钟");
    expect(localizedRelativeTime(now - 5 * 60_000, isolated, now)).not.toContain("分鐘");
  });

  it("guards non-finite timestamps and falls back to English for malformed locale tags", () => {
    expect(localizedRelativeTime(Number.NaN, "en-US", now)).toBe("");
    expect(localizedRelativeTime(Number.POSITIVE_INFINITY, "en-US", now)).toBe("");
    expect(localizedRelativeTime(now - 60_000, "en-US", Number.NaN)).toBe("");
    expect(localizedRelativeTime(now - 5 * 60_000, "not_a_valid!!locale", now)).toBe("5 minutes ago");
    const tenDaysAgo = now - 10 * 86_400_000;
    expect(localizedRelativeTime(tenDaysAgo, "not_a_valid!!locale", now)).toBe(
      new Date(tenDaysAgo).toLocaleDateString("en", { month: "short", day: "numeric" }),
    );
  });
});

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => { values.clear(); },
  };
}

describe("localStorage override and <html lang> DOM sync", () => {
  let storage: ReturnType<typeof memoryStorage>;

  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    setLanguageChoice("");
    setLocale("en");
  });

  afterEach(() => {
    setLanguageChoice("");
    setLocale("en");
    vi.unstubAllGlobals();
  });

  it("persists localStorage override, updates <html lang> and translations, and falls back to navigator.language when cleared", async () => {
    vi.stubGlobal("navigator", { language: "ja-JP" });

    setLanguageChoice("zh");
    expect(storage.getItem(LANGUAGE_KEY)).toBe("zh");
    expect(startupLocaleTag("ja-JP")).toBe("zh");
    await loadPageLanguage();
    expect(document.documentElement.lang).toBe("zh");
    expect(document.documentElement.dir).toBe("ltr");
    expect(t("settings.profile.title")).toBe(locales.zh!["settings.profile.title"]);

    setLanguageChoice("zh-tw");
    await loadPageLanguage();
    expect(document.documentElement.lang).toBe("zh-TW");
    expect(t("settings.profile.title")).toBe(locales["zh-tw"]!["settings.profile.title"]);

    setLanguageChoice("");
    expect(startupLocaleTag("ja-JP")).toBe("ja-JP");
    await loadPageLanguage();
    expect(document.documentElement.lang).toBe("ja");
    expect(t("settings.profile.title")).toBe(locales.ja!["settings.profile.title"]);
  });
});
