import type enFull from "./en.json";
import enCore from "virtual:locale-core/en";
import { retryDynamicImport } from "../lib/dynamic-import-retry";

export type LocaleKey = keyof typeof enFull;
export type LocalePack = Partial<Record<LocaleKey, string>>;

/** Mutable English catalog starting with the small cold-boot core subset; `loadLocaleFullPack("en")` merges the rest
 * in place so existing `{ en }` importers see all keys once background hydration finishes. */
export const en: Record<LocaleKey, string> = { ...enCore } as Record<LocaleKey, string>;

const corePackLoaders = {
  de: () => import("virtual:locale-core/de"),
  es: () => import("virtual:locale-core/es"),
  fr: () => import("virtual:locale-core/fr"),
  hi: () => import("virtual:locale-core/hi"),
  ja: () => import("virtual:locale-core/ja"),
  "pt-br": () => import("virtual:locale-core/pt-br"),
  zh: () => import("virtual:locale-core/zh"),
  "zh-tw": () => import("virtual:locale-core/zh-tw"),
  uk: () => import("virtual:locale-core/uk"),
  vi: () => import("virtual:locale-core/vi"),
  tr: () => import("virtual:locale-core/tr"),
  pl: () => import("virtual:locale-core/pl"),
  ru: () => import("virtual:locale-core/ru"),
  it: () => import("virtual:locale-core/it"),
  ko: () => import("virtual:locale-core/ko"),
} satisfies Record<string, () => Promise<{ default: LocalePack }>>;

const restPackLoaders = {
  en: () => import("virtual:locale-rest/en"),
  de: () => import("virtual:locale-rest/de"),
  es: () => import("virtual:locale-rest/es"),
  fr: () => import("virtual:locale-rest/fr"),
  hi: () => import("virtual:locale-rest/hi"),
  ja: () => import("virtual:locale-rest/ja"),
  "pt-br": () => import("virtual:locale-rest/pt-br"),
  zh: () => import("virtual:locale-rest/zh"),
  "zh-tw": () => import("virtual:locale-rest/zh-tw"),
  uk: () => import("virtual:locale-rest/uk"),
  vi: () => import("virtual:locale-rest/vi"),
  tr: () => import("virtual:locale-rest/tr"),
  pl: () => import("virtual:locale-rest/pl"),
  ru: () => import("virtual:locale-rest/ru"),
  it: () => import("virtual:locale-rest/it"),
  ko: () => import("virtual:locale-rest/ko"),
} satisfies Record<string, () => Promise<{ default: LocalePack }>>;

export type PackName = "en" | keyof typeof corePackLoaders;

/** Every language tag the app answers to, and the pack it shows. */
export const localePacks: Readonly<Record<string, PackName>> = {
  en: "en",
  de: "de",
  es: "es",
  fr: "fr",
  hi: "hi",
  ja: "ja",
  pt: "pt-br",
  "pt-br": "pt-br",
  zh: "zh",
  "zh-hant": "zh-tw",
  "zh-hk": "zh-tw",
  "zh-mo": "zh-tw",
  "zh-tw": "zh-tw",
  uk: "uk",
  vi: "vi",
  tr: "tr",
  pl: "pl",
  ru: "ru",
  it: "it",
  ko: "ko",
};

/** The packs this page has loaded, under every tag that shows them: English, and each one loadLocalePack fetched. */
export const locales: Record<string, LocalePack> = { en };

export interface LoadLocalePackOptions {
  loader?: () => Promise<{ default: LocalePack }>;
  delaysMs?: readonly number[];
  delay?: (ms: number) => Promise<void>;
  /** When true, awaits the non-core remainder pack too instead of only the cold-boot core subset. */
  full?: boolean;
}

const loadingCorePacks = new Map<PackName, Promise<LocalePack>>();
const loadingRestPacks = new Map<PackName, Promise<LocalePack>>();
const fullLoadedPacks = new Set<PackName>();
const packUpgradeListeners = new Set<(packName: PackName) => void>();

function notifyPackUpgraded(name: PackName): void {
  for (const listener of packUpgradeListeners) listener(name);
}

export function subscribeLocalePackUpgrades(listener: (packName: PackName) => void): () => void {
  packUpgradeListeners.add(listener);
  return () => {
    packUpgradeListeners.delete(listener);
  };
}

export function isLocaleFullLoaded(tag: string): boolean {
  const name = localePacks[tag];
  return name ? fullLoadedPacks.has(name) : true;
}

/** Used by test setup once full catalogs are hydrated synchronously into `en` and `locales`. */
export function markLocaleFullForTests(name: PackName): void {
  fullLoadedPacks.add(name);
}

function bindPackAliases(name: PackName, target: LocalePack): void {
  for (const [alias, shown] of Object.entries(localePacks)) {
    if (shown === name) locales[alias] = target;
  }
}

export async function loadLocaleCorePack(
  tag: string,
  options?: LoadLocalePackOptions,
): Promise<LocalePack | undefined> {
  const name = localePacks[tag];
  if (locales[tag] || !name || name === "en") return locales[tag];
  const existing = !options?.loader ? loadingCorePacks.get(name) : undefined;
  const loadPromise = existing ?? retryDynamicImport(
    options?.loader ?? corePackLoaders[name],
    {
      delaysMs: options?.delaysMs,
      delay: options?.delay,
    },
  ).then((mod) => ({ ...mod.default }));
  if (!existing && !options?.loader) loadingCorePacks.set(name, loadPromise);
  try {
    const pack = await loadPromise;
    if (locales[tag]) {
      Object.assign(locales[tag], pack);
      return locales[tag];
    }
    bindPackAliases(name, pack);
    return pack;
  } finally {
    if (!options?.loader && loadingCorePacks.get(name) === loadPromise) {
      loadingCorePacks.delete(name);
    }
  }
}

export async function loadLocaleFullPack(
  tag: string,
  options?: LoadLocalePackOptions,
): Promise<LocalePack | undefined> {
  const name = localePacks[tag];
  if (!name) return undefined;
  if (fullLoadedPacks.has(name) && locales[tag]) return locales[tag];
  if (name !== "en" && !locales[tag]) {
    await loadLocaleCorePack(tag, options?.loader ? undefined : { delaysMs: options?.delaysMs, delay: options?.delay });
  }
  const existing = !options?.loader ? loadingRestPacks.get(name) : undefined;
  const loadPromise = existing ?? retryDynamicImport(
    options?.loader ?? restPackLoaders[name],
    {
      delaysMs: options?.delaysMs,
      delay: options?.delay,
    },
  ).then((mod) => mod.default);
  if (!existing && !options?.loader) loadingRestPacks.set(name, loadPromise);
  try {
    const rest = await loadPromise;
    const target = name === "en" ? en : (locales[tag] ?? {});
    Object.assign(target, rest);
    if (name !== "en") bindPackAliases(name, target);
    fullLoadedPacks.add(name);
    notifyPackUpgraded(name);
    return target;
  } finally {
    if (!options?.loader && loadingRestPacks.get(name) === loadPromise) {
      loadingRestPacks.delete(name);
    }
  }
}

/** Schedules non-blocking hydration of the full remainder pack for `tag` (and English fallback) after first paint. */
export function prefetchLocaleFullPack(tag: string): void {
  const name = localePacks[tag];
  const run = () => {
    if (name && name !== "en" && !fullLoadedPacks.has(name)) {
      void loadLocaleFullPack(tag).catch(() => undefined);
    }
    if (!fullLoadedPacks.has("en")) {
      void loadLocaleFullPack("en").catch(() => undefined);
    }
  };
  if (typeof globalThis.requestIdleCallback === "function") {
    globalThis.requestIdleCallback(run, { timeout: 2_500 });
  } else {
    setTimeout(run, 0);
  }
}

export async function loadLocalePack(
  tag: string,
  options?: LoadLocalePackOptions,
): Promise<LocalePack | undefined> {
  if (options?.full) {
    return loadLocaleFullPack(tag, options);
  }
  return loadLocaleCorePack(tag, options);
}

export const localeChoices: ReadonlyArray<{ code: string; label: string }> = [
  { code: "en", label: "English" },
  { code: "de", label: "Deutsch" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "hi", label: "हिन्दी" },
  { code: "ja", label: "日本語" },
  { code: "pt-br", label: "Português (Brasil)" },
  { code: "zh", label: "简体中文" },
  { code: "zh-tw", label: "繁體中文（台灣）" },
  { code: "uk", label: "Українська" },
  { code: "vi", label: "Tiếng Việt" },
  { code: "tr", label: "Türkçe" },
  { code: "pl", label: "Polski" },
  { code: "ru", label: "Русский" },
  { code: "it", label: "Italiano" },
  { code: "ko", label: "한국어" },
];
