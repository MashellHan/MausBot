import { productName } from "@/lib/brand";
import {
  en,
  isLocaleBootLoaded,
  isLocaleFullLoaded,
  loadLocaleFullPack,
  loadLocalePack,
  localeChoices,
  localePacks,
  locales,
  prefetchLocaleFullPack,
  subscribeLocalePackUpgrades,
  type LocaleKey,
  type LocalePack,
} from "@/locales";

/** Minimal inline fallbacks so critical error/loading notices stay readable even before any locale JSON loads. */
const EMERGENCY_FALLBACKS: Partial<Record<LocaleKey, string>> = {
  "page.broken.title": "Something went wrong",
  "page.broken.body": "Try reloading the page.",
  "page.broken.reload": "Reload",
  "cloudWork.longer": "This is taking longer than expected.",
  "error.unexpected": "Something went wrong.",
};

export function resolveLocale(tag: string | undefined, available: ReadonlySet<string>): string {
  if (!tag) return "en";
  let candidate = tag.trim().replaceAll("_", "-").toLowerCase();
  while (candidate) {
    if (available.has(candidate)) return candidate;
    const separator = candidate.lastIndexOf("-");
    if (separator < 0) break;
    candidate = candidate.slice(0, separator);
  }
  return "en";
}

const RTL_LANGUAGES = new Set(["ar", "fa", "he", "ur"]);

/** Every tag a pack is shown for, loaded or not. */
export function knownLocales(): Set<string> {
  return new Set([...Object.keys(localePacks), ...Object.keys(locales)]);
}

/** Shows `tag`'s language when its pack is loaded (loadLocale), English otherwise; returns the locale that took effect. */
export function setLocale(tag: string | undefined): string {
  switches += 1;
  return show(resolveLocale(tag, new Set(Object.keys(locales))));
}

/** Loads `tag`'s boot or core pack and shows it unless another language was asked for meanwhile; schedules the
 * remainder asynchronously so first render stays fast and full keys merge seamlessly in the background. */
export async function loadLocale(
  tag: string | undefined,
  options?: { boot?: boolean; full?: boolean; prefetchRest?: boolean },
): Promise<string> {
  const asked = ++switches;
  const target = resolveLocale(tag, knownLocales());
  const loadOptions = options?.full ? { full: true } : options?.boot ? { boot: true } : undefined;
  await loadLocalePack(target, loadOptions).catch(() => undefined);
  const loaded = target === "en" ? isLocaleBootLoaded("en") || Object.keys(en).length > 0 : Boolean(locales[target]);
  const shown = asked === switches
    ? show(loaded ? target : resolveLocale(tag, new Set(Object.keys(locales))))
    : active;
  if (asked === switches && !options?.full && !options?.boot && options?.prefetchRest !== false && shown === target) {
    prefetchLocaleFullPack(shown);
  }
  return shown;
}

function notifyLocaleListeners(): void {
  localeRevision += 1;
  for (const listener of localeListeners) listener();
}

function show(resolved: string): string {
  const changed = resolved !== active || (locales[resolved] ?? en) !== activePack;
  activePack = locales[resolved] ?? en;
  active = resolved;
  if (changed) notifyLocaleListeners();
  // Screen readers choose pronunciation from <html lang>, and index.html ships "en".
  const root = typeof document === "undefined" ? undefined : document?.documentElement;
  if (root) {
    root.lang = documentLanguage(resolved);
    root.dir = RTL_LANGUAGES.has(root.lang.split("-")[0]!) ? "rtl" : "ltr";
  }
  return resolved;
}

export function documentLanguage(code: string): string {
  const pack = localePacks[code];
  const shown = (pack && localeChoices.find((choice) => localePacks[choice.code] === pack)?.code) || code;
  return shown
    .split("-")
    .map((part, index) =>
      index === 0 ? part.toLowerCase()
        : part.length === 2 ? part.toUpperCase()
          : part.length === 4 ? part[0]!.toUpperCase() + part.slice(1).toLowerCase()
            : part.toLowerCase())
    .join("-");
}

/** React cannot see the module variable t() reads, so memoized subtrees take this as a prop. */
export function activeLocale(): string {
  return active;
}

/** Monotonic version incremented on language switch and on async boot/core/full pack hydration. */
export function activeLocaleRevision(): number {
  return localeRevision;
}

const localeListeners = new Set<() => void>();

/** Calls `listener` each time the page shows another language or its pack merges in; for useActiveLocale. */
export function subscribeLocale(listener: () => void): () => void {
  localeListeners.add(listener);
  return () => { localeListeners.delete(listener); };
}

subscribeLocalePackUpgrades((upgradedPack) => {
  const activePackName = localePacks[active];
  if (upgradedPack === activePackName || upgradedPack === "en") {
    activePack = locales[active] ?? en;
    notifyLocaleListeners();
  }
});

const ON_DEMAND_FULL_COOLDOWN_MS = 15_000;
const lastOnDemandFullAttempt = new Map<string, number>();

function requestFullPackOnMiss(tag: string): void {
  if (isLocaleFullLoaded(tag)) return;
  const key = localePacks[tag] ?? tag;
  const now = Date.now();
  const prev = lastOnDemandFullAttempt.get(key);
  if (prev !== undefined && now - prev < ON_DEMAND_FULL_COOLDOWN_MS) return;
  lastOnDemandFullAttempt.set(key, now);
  void loadLocaleFullPack(tag).catch(() => undefined);
}

function ensureFullPackOnMiss(pack: LocalePack): void {
  if (pack === activePack) requestFullPackOnMiss(active);
  if (active === "en" || pack === en || isLocaleFullLoaded(active)) {
    requestFullPackOnMiss("en");
  }
}

export function intlLocale(system: string | undefined = globalThis.navigator?.language): string {
  const tag = documentLanguage(active);
  if (tag.includes("-") || !system) return tag;
  let canonical: string | undefined;
  try {
    canonical = Intl.getCanonicalLocales(system.trim().replaceAll("_", "-"))[0];
  } catch {
    return tag;
  }
  if (!canonical) return tag;
  const resolved = resolveLocale(canonical, knownLocales());
  if (documentLanguage(resolved) !== tag) return tag;
  return canonical.toLowerCase().split("-")[0] === tag ? canonical : tag;
}

let active = "en";
let activePack: LocalePack = en;
let switches = 0;
let localeRevision = 0;

export function tFromServer(key: string | undefined, fallback: string, params?: Record<string, string | number>): string;
export function tFromServer(key: string | undefined, fallback: string | undefined, params?: Record<string, string | number>): string | undefined;
export function tFromServer(key: string | undefined, fallback: string | undefined, params?: Record<string, string | number>): string | undefined {
  if (!key) return fallback;
  const activeTemplate = Object.hasOwn(activePack, key) ? activePack[key as LocaleKey] : undefined;
  const enTemplate = Object.hasOwn(en, key) ? en[key as LocaleKey] : undefined;
  const template = activeTemplate ?? enTemplate;
  if (template === undefined) {
    if (!isLocaleFullLoaded("en") || !isLocaleFullLoaded(active)) {
      ensureFullPackOnMiss(activePack);
    }
    return fallback;
  }
  const unfilled = [...template.matchAll(/\{(\w+)\}/g)].some(([, name]) => !params || !Object.hasOwn(params, name!));
  return unfilled ? fallback : t(key as LocaleKey, params);
}

export function activePackComplete(): boolean {
  return activePack !== en && isLocaleFullLoaded(active) && isLocaleFullLoaded("en")
    && Object.keys(en).every((key) => Object.hasOwn(activePack, key));
}

/** `{app}` is the product's name as a person reads it (productName) unless `params` names it. A key neither the
 * active pack nor English carries shows itself: a dynamic call site must not unmount the view it renders. */
export function t(key: LocaleKey, params?: Record<string, string | number>, pack: LocalePack = activePack): string {
  const ownTemplate = Object.hasOwn(pack, key) ? pack[key] : undefined;
  const fallbackTemplate = Object.hasOwn(en, key) ? en[key] : EMERGENCY_FALLBACKS[key];
  const template = ownTemplate ?? fallbackTemplate ?? key;
  if (ownTemplate === undefined && EMERGENCY_FALLBACKS[key] === undefined && (pack === activePack || pack === en)) {
    ensureFullPackOnMiss(pack);
  }
  if (!params && !template.includes("{app}")) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params && name in params ? String(params[name]) : name === "app" ? productName() : match,
  );
}
