import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLocalePack, locales } from "../locales";
import {
  DEFAULT_DYNAMIC_IMPORT_DELAYS_MS,
  probeStaleDeployAsset,
  retryDynamicImport,
} from "./dynamic-import-retry";

describe("dynamic-import-retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("retries transient WebKit module import failures with exponential backoff and resolves once recovered", async () => {
    let calls = 0;
    const waited: number[] = [];
    const onStaleDeploy = vi.fn(() => true);

    const mod = await retryDynamicImport(
      async () => {
        calls += 1;
        if (calls <= 2) {
          throw new TypeError("Importing a module script failed.");
        }
        return { default: "AppComponent" };
      },
      {
        delaysMs: DEFAULT_DYNAMIC_IMPORT_DELAYS_MS,
        delay: async (ms) => {
          waited.push(ms);
        },
        probeStale: async () => false,
        onStaleDeploy,
      },
    );

    expect(mod).toEqual({ default: "AppComponent" });
    expect(calls).toBe(3);
    expect(waited).toEqual([400, 1_200]);
    expect(onStaleDeploy).not.toHaveBeenCalled();
  });

  it("triggers stale-deploy recovery immediately without waiting when probe confirms 404 or SPA text/html fallback", async () => {
    const fetch404 = vi.fn(async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const fetchHtml = vi.fn(
      async () => new Response("<html>spa</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    ) as unknown as typeof fetch;
    const fetchJs = vi.fn(
      async () => new Response("export default 1;", { status: 200, headers: { "content-type": "application/javascript" } }),
    ) as unknown as typeof fetch;

    const err = new Error("Failed to fetch dynamically imported module: /assets/App-stale.js");
    expect(await probeStaleDeployAsset(err, fetch404)).toBe(true);
    expect(await probeStaleDeployAsset(err, fetchHtml)).toBe(true);
    expect(await probeStaleDeployAsset(err, fetchJs)).toBe(false);

    const onStaleDeploy = vi.fn(() => true);
    const delay = vi.fn(async () => {});
    let attempts = 0;

    await expect(
      retryDynamicImport(
        async () => {
          attempts += 1;
          throw err;
        },
        {
          delay,
          probeStale: (e) => probeStaleDeployAsset(e, fetchHtml),
          onStaleDeploy,
        },
      ),
    ).rejects.toThrow("Failed to fetch dynamically imported module");

    expect(attempts).toBe(1);
    expect(delay).not.toHaveBeenCalled();
    expect(onStaleDeploy).toHaveBeenCalledWith(err);
  });

  it("never caches a permanently rejected promise or bomb component across subsequent calls", async () => {
    let calls = 0;
    const loader = async () => {
      calls += 1;
      if (calls <= 2) throw new TypeError("Importing a module script failed.");
      return { default: () => "recovered" };
    };

    await expect(
      retryDynamicImport(loader, {
        delaysMs: [10],
        delay: async () => {},
        probeStale: async () => false,
        onStaleDeploy: () => false,
      }),
    ).rejects.toThrow("Importing a module script failed.");

    const recovered = await retryDynamicImport(loader, {
      delaysMs: [10],
      delay: async () => {},
      probeStale: async () => false,
      onStaleDeploy: () => false,
    });
    expect(recovered.default()).toBe("recovered");
    expect(calls).toBe(3);
  });

  it("does not retry non-module runtime errors", async () => {
    let calls = 0;
    const delay = vi.fn(async () => {});
    await expect(
      retryDynamicImport(
        async () => {
          calls += 1;
          throw new Error("Syntax or app initialization bug");
        },
        { delay, probeStale: async () => false },
      ),
    ).rejects.toThrow("Syntax or app initialization bug");
    expect(calls).toBe(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("retries loadLocalePack on transient module failures and does not poison subsequent loads on error", async () => {
    const prevZh = locales.zh;
    delete locales.zh;
    try {
      let attempts = 0;
      const pack = await loadLocalePack("zh", {
        delaysMs: [10, 20],
        delay: async () => {},
        loader: async () => {
          attempts += 1;
          if (attempts === 1) throw new TypeError("Importing a module script failed.");
          return { default: { "page.broken.reload": "重新加载" } };
        },
      });
      expect(attempts).toBe(2);
      expect(pack?.["page.broken.reload"]).toBe("重新加载");
      expect(locales.zh?.["page.broken.reload"]).toBe("重新加载");
    } finally {
      if (prevZh) locales.zh = prevZh;
      else delete locales.zh;
    }
  });
});
