import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

const ROOT = resolve(__dirname, "../..");
const SW_PATH = resolve(ROOT, "public/sw.js");

interface MockCacheStore {
  entries: Map<string, Response>;
  match(req: string | Request): Promise<Response | undefined>;
  put(req: string | Request, res: Response): Promise<void>;
  delete(req: string | Request): Promise<boolean>;
  keys(): Promise<Request[]>;
}

function makeMockCache(): MockCacheStore {
  const entries = new Map<string, Response>();
  const keyOf = (req: string | Request) => (typeof req === "string" ? req : req.url);
  return {
    entries,
    async match(req) {
      return entries.get(keyOf(req));
    },
    async put(req, res) {
      entries.set(keyOf(req), res);
    },
    async delete(req) {
      return entries.delete(keyOf(req));
    },
    async keys() {
      return Array.from(entries.keys(), (u) => new Request(u.startsWith("http") ? u : `https://mausbot.mxhan.com${u}`));
    },
  };
}

function createSwHarness(fetchImpl: (req: Request | string) => Promise<Response>) {
  const listeners = new Map<string, Array<(event: any) => void>>();
  const storeMap = new Map<string, MockCacheStore>();
  const postedMessages: unknown[] = [];
  const navigated: string[] = [];

  const cachesMock = {
    async open(name: string) {
      let c = storeMap.get(name);
      if (!c) {
        c = makeMockCache();
        storeMap.set(name, c);
      }
      return c;
    },
    async keys() {
      return Array.from(storeMap.keys());
    },
    async delete(name: string) {
      return storeMap.delete(name);
    },
  };

  const selfObj = {
    location: { origin: "https://mausbot.mxhan.com" },
    skipWaiting: vi.fn(async () => {}),
    clients: {
      claim: vi.fn(async () => {}),
      matchAll: vi.fn(async () => [
        {
          url: "https://mausbot.mxhan.com/",
          postMessage: (msg: unknown) => postedMessages.push(msg),
          navigate: async (url: string) => {
            navigated.push(url);
            return null;
          },
        },
      ]),
    },
    addEventListener(type: string, cb: (event: any) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
  };

  const sandbox = {
    self: selfObj,
    caches: cachesMock,
    fetch: fetchImpl,
    URL,
    Request,
    Response,
    Headers,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
    console,
  };

  vm.runInNewContext(readFileSync(SW_PATH, "utf8"), sandbox);

  async function dispatchLifecycle(type: "install" | "activate") {
    const waits: Promise<unknown>[] = [];
    for (const cb of listeners.get(type) ?? []) {
      cb({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    await Promise.all(waits);
  }

  async function dispatchFetch(request: Request): Promise<Response | null> {
    const waits: Promise<unknown>[] = [];
    let responsePromise: Promise<Response> | null = null;
    for (const cb of listeners.get("fetch") ?? []) {
      cb({
        request,
        waitUntil: (p: Promise<unknown>) => waits.push(p),
        respondWith: (p: Promise<Response>) => {
          responsePromise = p;
        },
      });
    }
    const response = responsePromise ? await responsePromise : null;
    await Promise.all(waits);
    return response;
  }

  async function dispatchMessage(data: unknown) {
    const waits: Promise<unknown>[] = [];
    for (const cb of listeners.get("message") ?? []) {
      cb({ data, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    await Promise.all(waits);
  }

  return { storeMap, postedMessages, navigated, selfObj, dispatchLifecycle, dispatchFetch, dispatchMessage };
}

function makeBasicResponse(body: string, contentType: string): Response {
  const res = new Response(body, { status: 200, headers: { "content-type": contentType } });
  Object.defineProperty(res, "type", { value: "basic" });
  return res;
}

describe("public/sw.js bounded asset cache & font protection", () => {
  it("preserves current v9 asset cache across shell upgrades while deleting all obsolete shell and v8/earlier asset caches", async () => {
    const harness = createSwHarness(async () => makeBasicResponse("ok", "font/woff2"));
    harness.storeMap.set("omb-pwa-shell-v38", makeMockCache());
    harness.storeMap.set("omb-pwa-assets-v8", makeMockCache());
    harness.storeMap.set("omb-pwa-assets-v4", makeMockCache());
    const assets = makeMockCache();
    await assets.put(
      "https://mausbot.mxhan.com/assets/inter-latin.woff2",
      makeBasicResponse("font", "font/woff2"),
    );
    harness.storeMap.set("omb-pwa-assets-v9", assets);

    await harness.dispatchLifecycle("activate");
    expect(harness.storeMap.has("omb-pwa-shell-v38")).toBe(false);
    expect(harness.storeMap.has("omb-pwa-assets-v8")).toBe(false);
    expect(harness.storeMap.has("omb-pwa-assets-v4")).toBe(false);
    expect(harness.storeMap.has("omb-pwa-assets-v9")).toBe(true);
    expect(harness.storeMap.get("omb-pwa-assets-v9")?.entries.size).toBe(1);
  });

  it("bypasses SW respondWith and CacheStorage cloning for /assets/*.js, .mjs, .css, and .json modules (including boot locale JSON)", async () => {
    const fetchSpy = vi.fn(async () => {
      const res = makeBasicResponse("console.log('big-chunk');", "application/javascript");
      vi.spyOn(res, "clone");
      return res;
    });
    const harness = createSwHarness(fetchSpy);

    for (const url of [
      "https://mausbot.mxhan.com/assets/App-wo3QanGZ.js",
      "https://mausbot.mxhan.com/assets/zh-DZ4vjXPA.js",
      "https://mausbot.mxhan.com/assets/worker-chunk.mjs",
      "https://mausbot.mxhan.com/assets/index-rail-Ck8jBRu2.css",
      "https://mausbot.mxhan.com/assets/locale-boot-zh-1234abcd.json",
    ]) {
      const res = await harness.dispatchFetch(new Request(url, { mode: "cors", credentials: "same-origin" }));
      expect(res, url).toBeNull();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(harness.storeMap.has("omb-pwa-assets-v9")).toBe(false);
  });

  it("prunes oldest non-JS asset entries past 192 while protecting cached .woff2 fonts", async () => {
    const harness = createSwHarness(async (req) => {
      const url = typeof req === "string" ? req : req.url;
      return makeBasicResponse("body", url.endsWith(".woff2") ? "font/woff2" : "image/png");
    });

    await harness.dispatchFetch(new Request("https://mausbot.mxhan.com/assets/inter-latin.woff2"));
    for (let i = 0; i < 200; i += 1) {
      await harness.dispatchFetch(new Request(`https://mausbot.mxhan.com/assets/sprite-${i}.png`));
    }

    const assetCache = harness.storeMap.get("omb-pwa-assets-v9")!;
    expect(assetCache.entries.size).toBe(192);
    expect(assetCache.entries.has("https://mausbot.mxhan.com/assets/inter-latin.woff2")).toBe(true);
    expect(assetCache.entries.has("https://mausbot.mxhan.com/assets/sprite-0.png")).toBe(false);
    expect(assetCache.entries.has("https://mausbot.mxhan.com/assets/sprite-199.png")).toBe(true);
  });

  it("refuses to cache SPA HTML fallback for missing non-JS /assets/* and clears stale shell '/'", async () => {
    const harness = createSwHarness(async () => makeBasicResponse("<html>fallback</html>", "text/html"));
    const shell = makeMockCache();
    await shell.put("/", makeBasicResponse("<html>old</html>", "text/html"));
    harness.storeMap.set("omb-pwa-shell-v39", shell);

    const res = await harness.dispatchFetch(new Request("https://mausbot.mxhan.com/assets/deleted-font.woff2"));
    expect(res?.status).toBe(404);
    expect(shell.entries.has("/")).toBe(false);
    expect(harness.postedMessages).toEqual([{ type: "omb:stale-asset-reload" }]);
    expect(harness.navigated).toEqual([]);
  });

  it("returns Response.error() instead of an unhandled rejection when offline non-JS /assets/* fetch fails", async () => {
    const harness = createSwHarness(async () => {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    });

    const res = await harness.dispatchFetch(new Request("https://mausbot.mxhan.com/assets/offline-font.woff2"));
    expect(res).not.toBeNull();
    expect(res?.type).toBe("error");
    expect(res?.status).toBe(0);
  });

  it("serves /mini-app-frame(.html) from its own dedicated cache key with isolated CSP & X-Frame-Options and never falls back to cached '/' SPA shell", async () => {
    const frameCsp =
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
    let fetchCalls = 0;
    let offline = false;
    const harness = createSwHarness(async (req) => {
      fetchCalls += 1;
      const url = typeof req === "string" ? req : req.url;
      if (offline) throw new TypeError("offline");
      if (url.endsWith("/mini-app-frame")) {
        const res = new Response(`<!doctype html><html><body>frame-v${fetchCalls}</body></html>`, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": frameCsp,
            "x-frame-options": "SAMEORIGIN",
          },
        });
        Object.defineProperty(res, "type", { value: "basic" });
        return res;
      }
      return makeBasicResponse("<html>spa-shell</html>", "text/html");
    });

    const shell = makeMockCache();
    await shell.put("/", makeBasicResponse("<html>spa-shell</html>", "text/html"));
    harness.storeMap.set("omb-pwa-shell-v39", shell);

    // Cold offline request for /mini-app-frame.html MUST NOT fall back to cached '/' SPA shell.
    offline = true;
    const coldOffline = await harness.dispatchFetch({
      method: "GET",
      mode: "navigate",
      url: "https://mausbot.mxhan.com/mini-app-frame.html",
    } as Request);
    expect(coldOffline?.type).toBe("error");
    expect(shell.entries.has("/mini-app-frame")).toBe(false);

    // First online request fetches /mini-app-frame, caches under its dedicated key, and preserves CSP + X-Frame-Options.
    offline = false;
    const first = await harness.dispatchFetch({
      method: "GET",
      mode: "navigate",
      url: "https://mausbot.mxhan.com/mini-app-frame.html?v=1",
    } as Request);
    expect(first?.status).toBe(200);
    expect(first?.headers.get("content-security-policy")).toBe(frameCsp);
    expect(first?.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(await first?.text()).toContain("frame-v2");
    expect(shell.entries.has("/mini-app-frame")).toBe(true);

    // Subsequent pretty-URL /mini-app-frame request hits dedicated cache immediately (SWR) with headers intact and refreshes in background.
    const second = await harness.dispatchFetch({
      method: "GET",
      mode: "navigate",
      url: "https://mausbot.mxhan.com/mini-app-frame?v=2",
    } as Request);
    expect(second?.status).toBe(200);
    expect(second?.headers.get("content-security-policy")).toBe(frameCsp);
    expect(second?.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(await second?.text()).toContain("frame-v2");
    expect(await shell.entries.get("/mini-app-frame")?.clone().text()).toContain("frame-v3");
    // '/' SPA shell remains untouched and separate.
    expect(await shell.entries.get("/")?.clone().text()).toBe("<html>spa-shell</html>");
  });

  it("precaches /mini-app-frame on install, strips redirected flag on 308 responses with isolated CSP, and rejects responses missing isolated CSP", async () => {
    const frameCsp =
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'";
    const harness = createSwHarness(async (req) => {
      const url = typeof req === "string" ? req : req.url;
      if (url.endsWith("/mini-app-frame")) {
        const res = new Response("<!doctype html><html><body>redirected-frame</body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": frameCsp,
            "x-frame-options": "SAMEORIGIN",
          },
        });
        Object.defineProperty(res, "type", { value: "basic" });
        Object.defineProperty(res, "redirected", { value: true });
        return res;
      }
      return makeBasicResponse("ok", url === "/" ? "text/html" : "application/octet-stream");
    });

    await harness.dispatchLifecycle("install");
    const shell = harness.storeMap.get("omb-pwa-shell-v39")!;
    expect(shell.entries.has("/mini-app-frame")).toBe(true);
    const precached = shell.entries.get("/mini-app-frame")!;
    expect(precached.redirected).toBe(false);
    expect(precached.headers.get("content-security-policy")).toBe(frameCsp);
    expect(precached.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    // Both /mini-app-frame and legacy /mini-app-frame.html hit the normalized dedicated cache key with redirected === false.
    for (const frameUrl of ["https://mausbot.mxhan.com/mini-app-frame", "https://mausbot.mxhan.com/mini-app-frame.html"]) {
      const frameRes = await harness.dispatchFetch({
        method: "GET",
        mode: "navigate",
        url: frameUrl,
      } as Request);
      expect(frameRes?.status).toBe(200);
      expect(frameRes?.redirected).toBe(false);
      expect(frameRes?.headers.get("content-security-policy")).toBe(frameCsp);
    }

    // A response missing the isolated CSP directives must never be cached under /mini-app-frame.
    const unsafeHarness = createSwHarness(async () => {
      const res = new Response("<html><body>no-csp</body></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'self'",
        },
      });
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    });
    const unsafeRes = await unsafeHarness.dispatchFetch({
      method: "GET",
      mode: "navigate",
      url: "https://mausbot.mxhan.com/mini-app-frame",
    } as Request);
    expect(unsafeRes?.status).toBe(200);
    expect(unsafeHarness.storeMap.get("omb-pwa-shell-v39")?.entries.has("/mini-app-frame")).toBe(false);
  });

  it("activates a waiting worker on explicit SKIP_WAITING message without calling skipWaiting on install", async () => {
    const harness = createSwHarness(async (req) => {
      const url = typeof req === "string" ? req : req.url;
      if (url.endsWith("/mini-app-frame")) {
        const res = new Response("<!doctype html><html><body>frame</body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'none'; connect-src 'none'; frame-ancestors 'self'",
          },
        });
        Object.defineProperty(res, "type", { value: "basic" });
        return res;
      }
      return makeBasicResponse("ok", url === "/" ? "text/html" : "application/octet-stream");
    });

    await harness.dispatchLifecycle("install");
    expect(harness.selfObj.skipWaiting).not.toHaveBeenCalled();

    await harness.dispatchMessage({ type: "SKIP_WAITING" });
    expect(harness.selfObj.skipWaiting).toHaveBeenCalledTimes(1);
    expect(harness.selfObj.clients.claim).not.toHaveBeenCalled();
  });
});
