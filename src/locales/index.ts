import type enFull from "./en.json";
import { retryDynamicImport } from "../lib/dynamic-import-retry";

export type LocaleKey = keyof typeof enFull;
export type LocalePack = Partial<Record<LocaleKey, string>>;

/** Mutable English catalog; starts empty in production so non-English cold starts never download English JSON.
 * English boot/core/rest packs hydrate into this object in place on demand. */
export const en: Record<LocaleKey, string> = {} as Record<LocaleKey, string>;
const testDefaultEn = (globalThis as { __ombTestDefaultEnCatalog?: LocalePack; __ombTestColdLocaleBoot?: boolean });
if (testDefaultEn.__ombTestDefaultEnCatalog && !testDefaultEn.__ombTestColdLocaleBoot) {
  Object.assign(en, testDefaultEn.__ombTestDefaultEnCatalog);
}

const bootPackLoaders = {
  en: () => import("virtual:locale-boot/en"),
  de: () => import("virtual:locale-boot/de"),
  es: () => import("virtual:locale-boot/es"),
  fr: () => import("virtual:locale-boot/fr"),
  hi: () => import("virtual:locale-boot/hi"),
  ja: () => import("virtual:locale-boot/ja"),
  "pt-br": () => import("virtual:locale-boot/pt-br"),
  zh: () => import("virtual:locale-boot/zh"),
  "zh-tw": () => import("virtual:locale-boot/zh-tw"),
  uk: () => import("virtual:locale-boot/uk"),
  vi: () => import("virtual:locale-boot/vi"),
  tr: () => import("virtual:locale-boot/tr"),
  pl: () => import("virtual:locale-boot/pl"),
  ru: () => import("virtual:locale-boot/ru"),
  it: () => import("virtual:locale-boot/it"),
  ko: () => import("virtual:locale-boot/ko"),
} satisfies Record<string, () => Promise<{ default: LocalePack }>>;

const corePackLoaders = {
  en: () => import("virtual:locale-core/en"),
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

export type PackName = keyof typeof bootPackLoaders;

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
  /** When true, loads only the minimal cold-boot pack (preferring any <head> preloaded JSON). */
  boot?: boolean;
  /** When true, awaits the non-core remainder pack too instead of only the boot/core subsets. */
  full?: boolean;
}

interface PreloadedBootLocale {
  code?: unknown;
  promise?: Promise<unknown>;
}

const loadingBootPacks = new Map<PackName, Promise<LocalePack>>();
const loadingCorePacks = new Map<PackName, Promise<LocalePack>>();
const loadingRestPacks = new Map<PackName, Promise<LocalePack>>();
const bootLoadedPacks = new Set<PackName>();
const coreLoadedPacks = new Set<PackName>();
const fullLoadedPacks = new Set<PackName>();
if (testDefaultEn.__ombTestDefaultEnCatalog && !testDefaultEn.__ombTestColdLocaleBoot) {
  bootLoadedPacks.add("en");
  coreLoadedPacks.add("en");
  fullLoadedPacks.add("en");
}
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

export function isLocaleBootLoaded(tag: string): boolean {
  const name = localePacks[tag];
  return name ? bootLoadedPacks.has(name) : true;
}

export function isLocaleCoreLoaded(tag: string): boolean {
  const name = localePacks[tag];
  return name ? coreLoadedPacks.has(name) : true;
}

export function isLocaleFullLoaded(tag: string): boolean {
  const name = localePacks[tag];
  return name ? fullLoadedPacks.has(name) : true;
}

/** Used by test setup once full catalogs are hydrated synchronously into `en` and `locales`. */
export function markLocaleFullForTests(name: PackName): void {
  bootLoadedPacks.add(name);
  coreLoadedPacks.add(name);
  fullLoadedPacks.add(name);
}

function bindPackAliases(name: PackName, target: LocalePack): void {
  for (const [alias, shown] of Object.entries(localePacks)) {
    if (shown === name) locales[alias] = target;
  }
}

function mergeIntoPack(name: PackName, entries: LocalePack): LocalePack {
  const target = name === "en" ? en : (locales[name] ?? {});
  Object.assign(target, entries);
  if (name !== "en") bindPackAliases(name, target);
  return target;
}

async function consumePreloadedBootJson(name: PackName): Promise<LocalePack | null> {
  const win = typeof globalThis !== "undefined"
    ? (globalThis as { __ombLocaleBoot?: PreloadedBootLocale })
    : undefined;
  const preload = win?.__ombLocaleBoot;
  if (!preload || preload.code !== name || !preload.promise) return null;
  try {
    const data = await preload.promise;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return data as LocalePack;
    }
  } catch {
    // Fall through to dynamic virtual module import.
  }
  return null;
}

export async function loadLocaleBootPack(
  tag: string,
  options?: LoadLocalePackOptions,
): Promise<LocalePack | undefined> {
  const name = localePacks[tag];
  if (!name) return undefined;
  if (!options?.loader && bootLoadedPacks.has(name) && locales[tag]) return locales[tag];
  const existing = !options?.loader ? loadingBootPacks.get(name) : undefined;
  const loadPromise = existing ?? (async () => {
    if (!options?.loader) {
      const preloaded = await consumePreloadedBootJson(name);
      if (preloaded) return preloaded;
    }
    const mod = await retryDynamicImport(
      options?.loader ?? bootPackLoaders[name],
      {
        delaysMs: options?.delaysMs,
        delay: options?.delay,
      },
    );
    return mod.default;
  })();
  if (!existing && !options?.loader) loadingBootPacks.set(name, loadPromise);
  try {
    const entries = await loadPromise;
    const target = mergeIntoPack(name, entries);
    bootLoadedPacks.add(name);
    notifyPackUpgraded(name);
    return target;
  } finally {
    if (!options?.loader && loadingBootPacks.get(name) === loadPromise) {
      loadingBootPacks.delete(name);
    }
  }
}

export async function loadLocaleCorePack(
  tag: string,
  options?: LoadLocalePackOptions,
): Promise<LocalePack | undefined> {
  const name = localePacks[tag];
  if (!name) return undefined;
  if (!options?.loader && coreLoadedPacks.has(name) && locales[tag]) return locales[tag];
  const existing = !options?.loader ? loadingCorePacks.get(name) : undefined;
  const loadPromise = existing ?? (async () => {
    if (options?.loader) {
      const mod = await retryDynamicImport(options.loader, {
        delaysMs: options.delaysMs,
        delay: options.delay,
      });
      return mod.default;
    }
    const [bootEntries, deltaMod] = await Promise.all([
      bootLoadedPacks.has(name)
        ? Promise.resolve<LocalePack>({})
        : loadLocaleBootPack(tag, { delaysMs: options?.delaysMs, delay: options?.delay }).then(() => ({})),
      retryDynamicImport(corePackLoaders[name], {
        delaysMs: options?.delaysMs,
        delay: options?.delay,
      }),
    ]);
    return { ...bootEntries, ...deltaMod.default };
  })();
  if (!existing && !options?.loader) loadingCorePacks.set(name, loadPromise);
  try {
    const entries = await loadPromise;
    const target = mergeIntoPack(name, entries);
    bootLoadedPacks.add(name);
    coreLoadedPacks.add(name);
    notifyPackUpgraded(name);
    return target;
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
  if (!options?.loader && fullLoadedPacks.has(name) && locales[tag]) return locales[tag];
  if (!options?.loader && !coreLoadedPacks.has(name)) {
    await loadLocaleCorePack(tag, { delaysMs: options?.delaysMs, delay: options?.delay });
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
    const target = mergeIntoPack(name, rest);
    bootLoadedPacks.add(name);
    coreLoadedPacks.add(name);
    fullLoadedPacks.add(name);
    notifyPackUpgraded(name);
    return target;
  } finally {
    if (!options?.loader && loadingRestPacks.get(name) === loadPromise) {
      loadingRestPacks.delete(name);
    }
  }
}

/** Schedules non-blocking hydration of the full remainder pack for `tag` after first paint.
 * Non-English locales only prefetch their own catalog here; English fallback loads on demand if a key is missing. */
export function prefetchLocaleFullPack(tag: string): void {
  const name = localePacks[tag];
  if (!name || fullLoadedPacks.has(name)) return;
  const run = () => {
    if (!fullLoadedPacks.has(name)) {
      void loadLocaleFullPack(tag).catch(() => undefined);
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
  if (options?.boot) {
    return loadLocaleBootPack(tag, options);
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
