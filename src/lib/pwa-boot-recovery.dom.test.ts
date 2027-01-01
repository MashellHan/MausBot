// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attemptPwaStorageBootAutoHeal, clearPwaStorageBootAutoHeal } from "./pwa-config";
import { readSessionState, SESSION_READ_TIMEOUT_MS } from "./session";
import { attemptStaleModuleAutoReload } from "./stale-module-recovery";

const ROOT = resolve(__dirname, "../..");
const INDEX_HTML = readFileSync(resolve(ROOT, "index.html"), "utf8");
const BOOT_THEME_JS = readFileSync(resolve(ROOT, "public/boot-theme.js"), "utf8");
const SW_JS = readFileSync(resolve(ROOT, "public/sw.js"), "utf8");

type BootWin = typeof window & { __ombBootMounted?: boolean; __ombBootTs?: number; __ombDisarmBootRecovery?: () => void; happyDOM?: { setURL: (url: string) => void } };

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

const restorers: Array<() => void> = [];
function overrideProp(target: object, key: PropertyKey, desc: PropertyDescriptor): void {
  const prev = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, desc);
  restorers.push(() => {
    if (prev) Object.defineProperty(target, key, prev);
    else delete (target as Record<PropertyKey, unknown>)[key];
  });
}

function attachAssetTarget(tag: "img" | "script" | "link", attr: "src" | "href", val: string, rel?: string) {
  const el = document.createElement(tag);
  if (rel && el instanceof HTMLLinkElement) el.rel = rel;
  document.head.append(el);
  Object.defineProperty(el, attr, { configurable: true, value: val });
  el.getAttribute = (name: string) => (name === attr ? val : name === "rel" ? (rel ?? null) : null);
  return el;
}

function setupBootDom(opts: { withoutBootShell?: boolean; throwLocalStorageGetter?: boolean; rejectCacheKeys?: boolean; local?: Storage; session?: Storage } = {}) {
  (window as BootWin).__ombDisarmBootRecovery?.();
  (window as BootWin).happyDOM?.setURL("https://mausbot.mxhan.com/");
  const parsed = new DOMParser().parseFromString(INDEX_HTML, "text/html");
  parsed.querySelectorAll("script").forEach((s) => s.remove());
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = opts.withoutBootShell ? '<div id="root"></div>' : parsed.body.innerHTML;
  const reload = vi.fn();
  overrideProp(window, "location", { configurable: true, get: () => ({ origin: "https://mausbot.mxhan.com", href: "https://mausbot.mxhan.com/", reload }) });
  if (opts.throwLocalStorageGetter) overrideProp(window, "localStorage", { configurable: true, get() { throw new DOMException("Blocked", "SecurityError"); } });
  else if (opts.local) overrideProp(window, "localStorage", { configurable: true, value: opts.local });
  if (opts.session) overrideProp(window, "sessionStorage", { configurable: true, value: opts.session });

  const cacheMap = new Map<string, boolean>([["omb-pwa-shell-v29", true], ["omb-pwa-shell-v30", true], ["omb-pwa-assets-v4", true]]);
  const deletedCaches: string[] = [];
  vi.stubGlobal("caches", {
    keys: async () => { if (opts.rejectCacheKeys) throw new Error("CacheStorage unavailable"); return [...cacheMap.keys()]; },
    delete: async (key: string) => { deletedCaches.push(key); return cacheMap.delete(key); },
  });
  const swTarget = new EventTarget();
  overrideProp(navigator, "serviceWorker", { configurable: true, value: swTarget });
  vm.runInThisContext(BOOT_THEME_JS);
  return {
    reload, cacheMap, deletedCaches,
    dispatchSwReload: () => swTarget.dispatchEvent(new MessageEvent("message", { data: { type: "omb:stale-asset-reload" } })),
    flushMicrotasks: async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); },
  };
}

afterEach(() => {
  const win = window as BootWin;
  try { win.__ombDisarmBootRecovery?.(); } catch {}
  delete win.__ombBootMounted; delete win.__ombDisarmBootRecovery; delete win.__ombBootTs;
  while (restorers.length > 0) restorers.pop()?.();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  document.head.innerHTML = ""; document.body.innerHTML = "";
});

describe("PWA pre-React boot recovery and slow-network boot timeouts", () => {
  it("handles real DOM <link rel=stylesheet> and <script> capture errors for /assets/* while ignoring modulepreload/preload/prefetch and clearing both shell and asset caches", async () => {
    vi.spyOn(Date, "now").mockReturnValue(200_000);
    const local = makeMemoryStorage();
    const ctx = setupBootDom({ local });

    for (const ignored of [
      attachAssetTarget("img", "src", "https://mausbot.mxhan.com/assets/avatar.png"),
      attachAssetTarget("script", "src", "https://evil.example/assets/x.js"),
      attachAssetTarget("script", "src", "//evil.example/assets/x.js"),
      attachAssetTarget("link", "href", "/app-icon.svg", "icon"),
      attachAssetTarget("link", "href", "/assets/App-wo3QanGZ.js", "modulepreload"),
      attachAssetTarget("link", "href", "/assets/zh-DZ4vjXPA.js", "preload"),
      attachAssetTarget("link", "href", "/assets/App-for-rail.js", "prefetch"),
    ]) ignored.dispatchEvent(new Event("error", { bubbles: false }));
    expect(ctx.reload).not.toHaveBeenCalled();
    expect(local.getItem("omb.pwa.crash.queue.v1")).toBeNull();
    expect(document.querySelector("[data-boot-recovery]")).toBeNull();

    attachAssetTarget("link", "href", "/assets/index-old.css", "stylesheet").dispatchEvent(new Event("error", { bubbles: false }));
    await ctx.flushMicrotasks();
    expect(ctx.deletedCaches).toEqual(["omb-pwa-shell-v29", "omb-pwa-shell-v30", "omb-pwa-assets-v4"]);
    expect(ctx.cacheMap.size).toBe(0);
    expect(ctx.reload).toHaveBeenCalledTimes(1);
    expect(local.getItem("omb-stale-module-reload-at")).toBe("200000");

    local.clear();
    const ctx2 = setupBootDom({ local });
    attachAssetTarget("script", "src", "https://mausbot.mxhan.com/assets/app-old.js").dispatchEvent(new Event("error", { bubbles: false }));
    await ctx2.flushMicrotasks();
    expect(ctx2.reload).toHaveBeenCalledTimes(1);
  });

  it("enforces 90s cooldown across boot-theme.js and stale-module-recovery, deduplicates recovery UI, handles caches failure, and falls back to sessionStorage/#root", async () => {
    let nowMs = 300_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();
    const ctx = setupBootDom({ local, session, rejectCacheKeys: true });

    ctx.dispatchSwReload();
    await ctx.flushMicrotasks();
    expect(ctx.reload).toHaveBeenCalledTimes(1);
    expect(attemptStaleModuleAutoReload(new Error("Importing a module script failed."), { now: nowMs + 1_000, storage: local, reload: ctx.reload })).toBe(false);
    expect(ctx.reload).toHaveBeenCalledTimes(1);

    const ctx2 = setupBootDom({ local, session, rejectCacheKeys: true });
    ctx2.dispatchSwReload();
    attachAssetTarget("link", "href", "/assets/chunk-old.css", "stylesheet").dispatchEvent(new Event("error", { bubbles: false }));
    expect(document.querySelector("[data-boot-shell]")?.hasAttribute("aria-hidden")).toBe(false);
    expect(document.querySelectorAll("[data-boot-recovery][role='alert']")).toHaveLength(1);
    expect(document.querySelector("[data-boot-clear-cache]")).not.toBeNull();
    const btn = document.querySelector<HTMLButtonElement>("[data-boot-reload]")!;
    btn.click();
    expect(btn.disabled).toBe(true);
    await ctx2.flushMicrotasks();
    expect(ctx2.reload).toHaveBeenCalledTimes(1);
    // Manual Reload clears cooldown & sentinel locks so user recovery can never stay trapped.
    expect(local.getItem("omb-stale-module-reload-at")).toBeNull();
    expect(local.getItem("omb.pwa.reload.guard.v1")).toBeNull();
    expect(local.getItem("omb.pwa.boot.sentinel.v1")).toBeNull();

    // Past 90s cooldown and past 120s dirty-boot window, auto-reload is allowed again.
    nowMs += 125_000;
    const ctx3 = setupBootDom({ local, session });
    ctx3.dispatchSwReload();
    await ctx3.flushMicrotasks();
    expect(ctx3.reload).toHaveBeenCalledTimes(1);

    session.clear();
    const ctx4 = setupBootDom({ withoutBootShell: true, throwLocalStorageGetter: true, session });
    ctx4.dispatchSwReload();
    await ctx4.flushMicrotasks();
    expect(ctx4.reload).toHaveBeenCalledTimes(1);
    expect(session.getItem("omb-stale-module-reload-at")).toBe(String(nowMs));

    const ctx5 = setupBootDom({ withoutBootShell: true, throwLocalStorageGetter: true, session });
    ctx5.dispatchSwReload();
    expect(ctx5.reload).not.toHaveBeenCalled();
    expect(document.querySelector("#root > [data-boot-recovery][role='alert']")).not.toBeNull();
  });

  it("suppresses boot-theme.js auto-reload and enters safe mode after 2 consecutive dirty boots within 2 minutes", async () => {
    let nowMs = 600_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const local = makeMemoryStorage();

    // Boot 1 starts and never mounts.
    setupBootDom({ local });
    // Boot 2 starts 10s later (1 dirty boot) -> blocks auto-reload and shows recovery UI on asset error.
    nowMs += 10_000;
    const ctx2 = setupBootDom({ local });
    ctx2.dispatchSwReload();
    await ctx2.flushMicrotasks();
    expect(ctx2.reload).not.toHaveBeenCalled();
    expect(document.querySelector("[data-boot-recovery][role='alert']")).not.toBeNull();

    // Boot 3 starts 10s later (2 consecutive dirty boots) -> enters Safe Mode.
    nowMs += 10_000;
    const ctx3 = setupBootDom({ local });
    expect((window as unknown as { __ombBootSafeMode?: boolean }).__ombBootSafeMode).toBe(true);
    expect(local.getItem("omb.pwa.boot.sentinel.v1")).toContain("safe_mode_entered");
    ctx3.dispatchSwReload();
    await ctx3.flushMicrotasks();
    expect(ctx3.reload).not.toHaveBeenCalled();
  });

  it("triggers pre-React watchdog at exactly 25,000ms only when boot-shell exists and disarms cleanly on mount", () => {
    vi.useFakeTimers();
    setupBootDom({ local: makeMemoryStorage() });
    vi.advanceTimersByTime(24_999);
    expect(document.querySelector("[data-boot-recovery]")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector("[data-boot-recovery][role='alert']")?.textContent).toContain("Taking longer than expected");

    setupBootDom({ withoutBootShell: true, local: makeMemoryStorage() });
    vi.advanceTimersByTime(25_000);
    expect(document.querySelector("[data-boot-recovery]")).toBeNull();

    const mountedCtx = setupBootDom({ local: makeMemoryStorage() });
    (window as BootWin).__ombBootMounted = true;
    (window as BootWin).__ombDisarmBootRecovery?.();
    vi.advanceTimersByTime(25_000);
    mountedCtx.dispatchSwReload();
    attachAssetTarget("script", "src", "/assets/late.js").dispatchEvent(new Event("error", { bubbles: false }));
    expect(mountedCtx.reload).not.toHaveBeenCalled();
    expect(document.querySelector("[data-boot-recovery]")).toBeNull();
  });

  it("enforces sw.js 3,000ms navigation timeout: serves 2,500ms fresh HTML and falls back past 3,000ms with background refresh", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, (ev: unknown) => void>();
    const shellEntries = new Map<string, Response>();
    const poisoned = Object.defineProperty(new Response("<html>stale-cached</html>", { status: 200, headers: { "content-type": "text/html" } }), "redirected", { value: true });
    shellEntries.set("/", poisoned);
    const makeRes = (html: string) => Object.defineProperty(new Response(html, { status: 200, headers: { "content-type": "text/html" } }), "type", { value: "basic" });

    let fetchDelayMs = 2_500;
    let fetchHtml = "<html>fresh-2500</html>";
    vm.runInNewContext(SW_JS, {
      self: { location: { origin: "https://mausbot.mxhan.com" }, addEventListener: (type: string, cb: (ev: unknown) => void) => listeners.set(type, cb) },
      caches: { open: async () => ({ match: async (r: string | Request) => shellEntries.get(typeof r === "string" ? r : new URL(r.url).pathname), put: async (r: string | Request, v: Response) => { shellEntries.set(typeof r === "string" ? r : new URL(r.url).pathname, v); } }) },
      fetch: () => new Promise<Response>((resolve) => setTimeout(() => resolve(makeRes(fetchHtml)), fetchDelayMs)),
      URL, Request, Response, Headers, Promise, Date, setTimeout, clearTimeout, console,
    });
    const dispatchNav = () => {
      let resP!: Promise<Response>;
      const waits: Promise<unknown>[] = [];
      listeners.get("fetch")!({ request: { method: "GET", mode: "navigate", url: "https://mausbot.mxhan.com/" }, respondWith: (p: Promise<Response>) => { resP = p; }, waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
      return { resP, waits };
    };

    const fast = dispatchNav();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await (await fast.resP).text()).toBe("<html>fresh-2500</html>");
    await Promise.all(fast.waits);

    shellEntries.set("/", poisoned);
    fetchDelayMs = 4_000;
    fetchHtml = "<html>fresh-4000</html>";
    const slow = dispatchNav();
    await vi.advanceTimersByTimeAsync(3_000);
    const fallbackRes = await slow.resP;
    expect(fallbackRes.redirected).toBe(false);
    expect(await fallbackRes.text()).toBe("<html>stale-cached</html>");
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(slow.waits);
    expect(await shellEntries.get("/")!.text()).toBe("<html>fresh-4000</html>");
  });

  it("aborts readSessionState at default 9,000ms timeout and resets storage auto-heal count on recovery", async () => {
    expect(SESSION_READ_TIMEOUT_MS).toBe(9_000);
    vi.useFakeTimers();
    let sawSignal: AbortSignal | undefined;
    let settled = false;
    const hangingFetch = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => {
      sawSignal = init?.signal ?? undefined;
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })) as unknown as typeof fetch;

    const sessionPromise = readSessionState(hangingFetch).then((s) => { settled = true; return s; });
    await vi.advanceTimersByTimeAsync(8_999);
    expect(sawSignal?.aborted).toBe(false);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await sessionPromise;
    expect(sawSignal?.aborted).toBe(true);
    expect(result.kind).toBe("unreachable");

    const storage = makeMemoryStorage();
    const reload = vi.fn();
    expect(attemptPwaStorageBootAutoHeal({ now: 10_000, storage, reload })).toBe(true);
    expect(attemptPwaStorageBootAutoHeal({ now: 20_000, storage, reload })).toBe(false);
    clearPwaStorageBootAutoHeal(storage);
    expect(attemptPwaStorageBootAutoHeal({ now: 20_001, storage, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
