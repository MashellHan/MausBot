import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { SKIN_IDS } from "../../shared/app-settings";
import {
  canSkipBlockingLocaleLoad,
  DARK_SKINS,
  resolveBootMetaThemeColor,
  resolveBootTheme,
  SKIN_CANVAS_HEX,
} from "./boot-shell-theme";

const ROOT = resolve(__dirname, "../..");

function parseCssSkinAppColors(stylesCss: string): Record<string, string> {
  const result: Record<string, string> = {};
  const blockPattern = /\[data-skin="([a-z]+)"\]\s*\{([^}]*)\}/g;
  for (const match of stylesCss.matchAll(blockPattern)) {
    const skin = match[1];
    const body = match[2];
    if (!skin || !body) continue;
    const colorMatch = /--color-app:\s*(#[0-9a-fA-F]{3,8})\s*;/.exec(body);
    if (colorMatch?.[1]) {
      result[skin] = colorMatch[1].toLowerCase();
    }
  }
  return result;
}

describe("instant boot shell theme and CSP invariants", () => {
  it("matches every SKIN_IDS entry to its exact --color-app token in src/styles.css", () => {
    const styles = readFileSync(resolve(ROOT, "src/styles.css"), "utf8");
    const parsed = parseCssSkinAppColors(styles);

    for (const skin of SKIN_IDS) {
      expect(SKIN_CANVAS_HEX[skin]).toBeDefined();
      expect(parsed[skin]).toBe(SKIN_CANVAS_HEX[skin].toLowerCase());
    }
  });

  it("keeps index.html free of inline <script> blocks for strict script-src 'self' CSP", () => {
    const html = readFileSync(resolve(ROOT, "index.html"), "utf8");
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scriptTags.length).toBeGreaterThanOrEqual(2);
    for (const [, attrs, body] of scriptTags) {
      expect(attrs).toMatch(/\bsrc=/i);
      expect((body ?? "").trim()).toBe("");
    }
    expect(html).toContain('src="/boot-theme.js"');
    expect(html).toContain("data-boot-shell");
  });

  it("resolves system, explicit, and unknown skins deterministically", () => {
    expect(resolveBootTheme("system", true)).toEqual({
      skin: "midnight",
      themeColor: "#121212",
      colorScheme: "dark",
    });
    expect(resolveBootTheme("system", false)).toEqual({
      skin: "daylight",
      themeColor: "#fcfcfc",
      colorScheme: "light",
    });
    expect(resolveBootTheme("atelier", true)).toEqual({
      skin: "atelier",
      themeColor: "#f5f1eb",
      colorScheme: "light",
    });
    expect(resolveBootMetaThemeColor("unknown-skin", false)).toBe("#fcfcfc");
    expect(DARK_SKINS.has("aurora")).toBe(true);
    expect(DARK_SKINS.has("daylight")).toBe(false);
  });

  it("runs public/boot-theme.js safely even when localStorage throws and updates theme-color", () => {
    const source = readFileSync(resolve(ROOT, "public/boot-theme.js"), "utf8");
    let metaContent = "#121212";
    const styleProps: Record<string, string> = {};
    const docEl = {
      dataset: {} as Record<string, string>,
      style: {
        colorScheme: "",
        setProperty: (k: string, v: string) => {
          styleProps[k] = v;
        },
      },
    };
    const sandbox = {
      window: {
        get localStorage() {
          throw new Error("SecurityError");
        },
        matchMedia: () => ({ matches: false }),
      } as Record<string, unknown>,
      document: {
        documentElement: docEl,
        querySelector: () => ({
          setAttribute: (_name: string, value: string) => {
            metaContent = value;
          },
        }),
      },
      performance: { now: () => 42 },
      Object,
      Boolean,
      Date,
    };

    vm.runInNewContext(source, sandbox);
    expect(docEl.dataset.skin).toBe("daylight");
    expect(docEl.style.colorScheme).toBe("light");
    expect(metaContent).toBe("#fcfcfc");
    expect(styleProps["--boot-bg"]).toBe("#fcfcfc");
    expect(sandbox.window.__ombBootTs).toBe(42);
  });

  it("detects when English locale does not need a blocking network pack fetch", () => {
    expect(canSkipBlockingLocaleLoad(undefined)).toBe(true);
    expect(canSkipBlockingLocaleLoad("")).toBe(true);
    expect(canSkipBlockingLocaleLoad("en")).toBe(true);
    expect(canSkipBlockingLocaleLoad("en-US")).toBe(true);
    expect(canSkipBlockingLocaleLoad(" en_US ")).toBe(true);
    expect(canSkipBlockingLocaleLoad("zh-CN")).toBe(false);
    expect(canSkipBlockingLocaleLoad("zh_CN")).toBe(false);
    expect(canSkipBlockingLocaleLoad("ja")).toBe(false);
  });

  function runBootThemeHarness(
    initialStorage: Record<string, string> = {},
    nowMs = 200_000,
    opts: {
      shellReady?: boolean;
      localStorage?: unknown;
      sessionStorage?: unknown;
      navigatorLanguage?: string;
      bootLocaleManifest?: Record<string, string>;
      fetchImpl?: (url: string, init?: unknown) => Promise<unknown>;
    } = {},
  ) {
    const source = readFileSync(resolve(ROOT, "public/boot-theme.js"), "utf8");
    const store = new Map<string, string>(Object.entries(initialStorage));
    const winMap = new Map<string, Array<(ev: unknown) => void>>();
    const swMap = new Map<string, Array<(ev: unknown) => void>>();
    const docMap = new Map<string, Array<(ev: unknown) => void>>();
    const deletedCaches: string[] = [], reload = vi.fn();
    let timerFn: (() => void) | null = null, timerCleared = false, shellReady = opts.shellReady ?? true;
    const appended: Array<{ attrs: Record<string, string>; children: Array<Record<string, unknown>> }> = [];
    const shell = {
      removedAriaHidden: false,
      removeAttribute: (name: string) => { if (name === "aria-hidden") shell.removedAriaHidden = true; },
      querySelector: (sel: string) => (sel === "[data-boot-recovery]" ? appended[0] ?? null : null),
      appendChild: (node: { attrs: Record<string, string>; children: Array<Record<string, unknown>> }) => { appended.push(node); },
    };
    const makeEl = (tag: string) => {
      const node = { tag, attrs: {} as Record<string, string>, style: { cssText: "" }, textContent: "", children: [] as Array<Record<string, unknown>>, setAttribute: (k: string, v: string) => { node.attrs[k] = v; }, appendChild: (c: Record<string, unknown>) => { node.children.push(c); } };
      return node;
    };
    const bindMap = (map: Map<string, Array<(ev: unknown) => void>>) => ({
      addEventListener: (type: string, fn: (ev: unknown) => void) => { map.set(type, [...(map.get(type) ?? []), fn]); },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => { map.set(type, (map.get(type) ?? []).filter((f) => f !== fn)); },
    });
    const defaultLocal = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    const manifestMeta = opts.bootLocaleManifest
      ? { getAttribute: (name: string) => (name === "content" ? JSON.stringify(opts.bootLocaleManifest) : null) }
      : null;
    const sandbox = {
      window: {
        location: { origin: "https://mausbot.mxhan.com", reload },
        localStorage: opts.localStorage === undefined ? defaultLocal : opts.localStorage,
        ...(opts.sessionStorage !== undefined ? { sessionStorage: opts.sessionStorage } : {}),
        matchMedia: () => ({ matches: true }),
        ...bindMap(winMap),
      } as Record<string, unknown>,
      navigator: { serviceWorker: bindMap(swMap), ...(opts.navigatorLanguage ? { language: opts.navigatorLanguage } : {}) },
      ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
      caches: { keys: async () => ["omb-pwa-shell-v29", "omb-pwa-shell-v30", "omb-pwa-assets-v4", "unrelated-cache"], delete: async (key: string) => { deletedCaches.push(key); return true; } },
      document: {
        documentElement: { dataset: {} as Record<string, string>, style: { colorScheme: "", setProperty: () => {} } },
        querySelector: (sel: string) => {
          if (sel === "[data-boot-shell]") return shellReady ? shell : null;
          if (sel === 'meta[name="omb-locale-boot"]') return manifestMeta;
          return { setAttribute: () => {} };
        },
        getElementById: () => null,
        createElement: makeEl,
        ...bindMap(docMap),
      },
      setTimeout: (fn: () => void) => { timerFn = fn; return 1; },
      clearTimeout: () => { timerCleared = true; timerFn = null; },
      Date: { now: () => nowMs }, performance: { now: () => 10 },
      URL, Promise, Number, Object, Boolean,
    };
    vm.runInNewContext(source, sandbox);
    return {
      sandbox, store, reload, deletedCaches, appended, shell,
      setShellReady: (ready: boolean) => { shellReady = ready; },
      fireDomContentLoaded: () => { for (const fn of (docMap.get("DOMContentLoaded") ?? []).slice()) fn({}); },
      domReadyListeners: () => (docMap.get("DOMContentLoaded") ?? []).length,
      fireSwMessage: (data: unknown) => { for (const fn of swMap.get("message") ?? []) fn({ data }); },
      fireWindowError: (target: unknown) => { for (const fn of winMap.get("error") ?? []) fn({ target }); },
      fireWatchdog: () => { timerFn?.(); },
      isTimerCleared: () => timerCleared,
    };
  }

  const flushMicrotasks = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };

  it("preloads only the active language's boot JSON from <meta name=\"omb-locale-boot\"> in parallel during <head>", async () => {
    const fetchCalls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      fetchCalls.push(url);
      return { ok: true, json: async () => ({ "pair.sessionEnded": "会话已结束" }) };
    });
    const manifest = {
      en: "/assets/locale-boot-en-11111111.json",
      zh: "/assets/locale-boot-zh-22222222.json",
      "zh-tw": "/assets/locale-boot-zh-tw-33333333.json",
      "pt-br": "/assets/locale-boot-pt-br-44444444.json",
    };

    const zhRun = runBootThemeHarness({}, 200_000, {
      navigatorLanguage: "zh-CN",
      bootLocaleManifest: manifest,
      fetchImpl,
    });
    expect(fetchCalls).toEqual(["/assets/locale-boot-zh-22222222.json"]);
    const bootHandle = zhRun.sandbox.window.__ombLocaleBoot as { code: string; url: string; promise: Promise<Record<string, string> | null> };
    expect(bootHandle.code).toBe("zh");
    expect(await bootHandle.promise).toEqual({ "pair.sessionEnded": "会话已结束" });

    fetchCalls.length = 0;
    const twRun = runBootThemeHarness({ "omb-language": "zh-HK" }, 200_000, {
      navigatorLanguage: "en-US",
      bootLocaleManifest: manifest,
      fetchImpl,
    });
    expect(fetchCalls).toEqual(["/assets/locale-boot-zh-tw-33333333.json"]);
    expect((twRun.sandbox.window.__ombLocaleBoot as { code: string }).code).toBe("zh-tw");

    fetchCalls.length = 0;
    const ptRun = runBootThemeHarness({}, 200_000, {
      navigatorLanguage: "pt",
      bootLocaleManifest: manifest,
      fetchImpl,
    });
    expect(fetchCalls).toEqual(["/assets/locale-boot-pt-br-44444444.json"]);
    expect((ptRun.sandbox.window.__ombLocaleBoot as { code: string }).code).toBe("pt-br");

    // Rejects non-/assets/ URLs safely and skips silently when manifest meta is absent.
    fetchCalls.length = 0;
    const badManifest = runBootThemeHarness({}, 200_000, {
      navigatorLanguage: "zh-CN",
      bootLocaleManifest: { zh: "https://evil.example/boot.json" },
      fetchImpl,
    });
    expect(fetchCalls).toEqual([]);
    expect(badManifest.sandbox.window.__ombLocaleBoot).toBeUndefined();
  });

  it("heals stale-asset SW messages before main.tsx runs, and renders Reload UI instead of looping within cooldown", async () => {
    const first = runBootThemeHarness({}, 200_000);
    first.fireSwMessage({ type: "omb:stale-asset-reload" });
    await flushMicrotasks();
    expect(first.deletedCaches).toEqual(["omb-pwa-shell-v29", "omb-pwa-shell-v30", "omb-pwa-assets-v4"]);
    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(first.store.get("omb-stale-module-reload-at")).toBe("200000");

    const second = runBootThemeHarness({ "omb-stale-module-reload-at": "180000" }, 200_000);
    second.fireSwMessage({ type: "omb:stale-asset-reload" });
    expect(second.reload).not.toHaveBeenCalled();
    expect(second.appended).toHaveLength(1);
    expect(second.shell.removedAriaHidden).toBe(true);
    const actions = second.appended[0]!.children[1] as { children?: Array<{ attrs?: Record<string, string>; onclick?: () => void }> };
    const reloadBtn = actions.children?.find((child) => child.attrs && "data-boot-reload" in child.attrs);
    expect(reloadBtn).toBeDefined();
    reloadBtn?.onclick?.();
    await flushMicrotasks();
    expect(second.deletedCaches).toEqual(["omb-pwa-shell-v29", "omb-pwa-shell-v30", "omb-pwa-assets-v4"]);
    expect(second.reload).toHaveBeenCalledTimes(1);
  });

  it("catches failed /assets/* script loads before mount, ignores non-asset/post-mount errors, and disarms watchdog on mount", async () => {
    const h = runBootThemeHarness({}, 300_000);
    h.fireWindowError({ tagName: "IMG", src: "https://mausbot.mxhan.com/foo.png" });
    h.fireWindowError({ tagName: "SCRIPT", src: "https://other.example/assets/x.js" });
    expect(h.reload).not.toHaveBeenCalled();
    h.fireWindowError({ tagName: "SCRIPT", getAttribute: (k: string) => (k === "src" ? "/assets/index-old.js" : null) });
    await flushMicrotasks();
    expect(h.reload).toHaveBeenCalledTimes(1);

    const slow = runBootThemeHarness({}, 400_000);
    slow.fireWatchdog();
    expect(slow.appended).toHaveLength(1);

    const mounted = runBootThemeHarness({}, 400_000);
    mounted.sandbox.window.__ombBootMounted = true;
    (mounted.sandbox.window.__ombDisarmBootRecovery as () => void)();
    expect(mounted.isTimerCleared()).toBe(true);
    mounted.fireWindowError({ tagName: "SCRIPT", src: "/assets/index-old.js" });
    expect(mounted.reload).not.toHaveBeenCalled();
  });

  it("defers recovery UI triggered in <head> until DOMContentLoaded, and cancels deferred UI on disarm", () => {
    const deferred = runBootThemeHarness({ "omb-stale-module-reload-at": "180000" }, 200_000, { shellReady: false });
    deferred.fireSwMessage({ type: "omb:stale-asset-reload" });
    expect(deferred.reload).not.toHaveBeenCalled();
    expect(deferred.appended).toHaveLength(0);
    expect(deferred.domReadyListeners()).toBe(1);
    deferred.setShellReady(true);
    deferred.fireDomContentLoaded();
    expect(deferred.appended).toHaveLength(1);
    expect(deferred.domReadyListeners()).toBe(0);

    const disarmed = runBootThemeHarness({ "omb-stale-module-reload-at": "180000" }, 200_000, { shellReady: false });
    disarmed.fireSwMessage({ type: "omb:stale-asset-reload" });
    expect(disarmed.domReadyListeners()).toBe(1);
    (disarmed.sandbox.window.__ombDisarmBootRecovery as () => void)();
    expect(disarmed.domReadyListeners()).toBe(0);
    disarmed.setShellReady(true);
    disarmed.fireDomContentLoaded();
    expect(disarmed.appended).toHaveLength(0);
  });

  it("falls back to sessionStorage when localStorage.setItem throws, and refuses auto-reload when no storage is writable", async () => {
    const sessionStore = new Map<string, string>();
    const throwingWrite = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } };
    const fallback = runBootThemeHarness({}, 500_000, {
      localStorage: throwingWrite,
      sessionStorage: { getItem: (k: string) => sessionStore.get(k) ?? null, setItem: (k: string, v: string) => { sessionStore.set(k, v); } },
    });
    fallback.fireSwMessage({ type: "omb:stale-asset-reload" });
    await flushMicrotasks();
    expect(fallback.reload).toHaveBeenCalledTimes(1);
    expect(sessionStore.get("omb-stale-module-reload-at")).toBe("500000");

    const unwritable = runBootThemeHarness({}, 500_000, { localStorage: throwingWrite, sessionStorage: throwingWrite });
    unwritable.fireSwMessage({ type: "omb:stale-asset-reload" });
    await flushMicrotasks();
    expect(unwritable.reload).not.toHaveBeenCalled();
    expect(unwritable.appended).toHaveLength(1);
  });
});
