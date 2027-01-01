import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runBrowserVerification, verifyPwaLive } from "../verify-pwa-live.mjs";

type RouteResponse = {
  status?: number;
  headers?: Record<string, string>;
  body: string;
};

const servers: Array<ReturnType<typeof createServer>> = [];

function createMockRoutes(overrides: Record<string, RouteResponse> = {}): Record<string, RouteResponse> {
  const indexHtml = `<!doctype html>
<html>
  <head>
    <script src="/boot-theme.js"></script>
    <script type="module" crossorigin src="/assets/index-111.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-111.css" />
  </head>
  <body><div id="root"></div></body>
</html>`;
  const base: Record<string, RouteResponse> = {
    "/": {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "content-security-policy": "default-src 'self'",
      },
      body: indexHtml,
    },
    "/sw.js": {
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" },
      body: "self.addEventListener('fetch', () => {});",
    },
    "/boot-theme.js": {
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" },
      body: "(function(){ window.__ombBoot = true; })();",
    },
    "/mini-app-frame": {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'",
      },
      body: "<!doctype html><script>void 0;</script>",
    },
    "/assets/index-111.js": {
      headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" },
      body: `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/App-222.js","assets/zh-333.js"])))=>i.map(i=>d[i]);
export const boot = () => import("./App-222.js").then(() => __vite__mapDeps([0,1]));`,
    },
    "/assets/App-222.js": {
      headers: { "content-type": "application/javascript; charset=utf-8" },
      body: "export default function App() { return 'ready'; }",
    },
    "/assets/zh-333.js": {
      headers: { "content-type": "text/javascript; charset=utf-8" },
      body: "export default { title: 'MausBot' };",
    },
    "/assets/index-111.css": {
      headers: { "content-type": "text/css; charset=utf-8" },
      body: "html{margin:0}",
    },
  };
  return { ...base, ...overrides };
}

async function startSite(routes: Record<string, RouteResponse>): Promise<string> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const hit = routes[path];
    if (!hit) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(hit.status ?? 200, hit.headers ?? {});
    res.end(hit.body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("verify-pwa-live", () => {
  it("passes when primary and secondary sites serve valid matching assets and CSP/cache headers", async () => {
    const primary = await startSite(createMockRoutes());
    const secondary = await startSite(createMockRoutes());
    const report = await verifyPwaLive({ primary, secondary });

    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.comparison?.inSync).toBe(true);
    expect(report.primary.assetsChecked).toBe(4);
    expect(report.primary.jsParsed).toBe(3);
    expect(report.primary.mapDepsFound).toBe(2);
  });

  it("fails when a dynamic __vite__mapDeps chunk returns HTTP 200 text/html SPA fallback", async () => {
    const primary = await startSite(
      createMockRoutes({
        "/assets/zh-333.js": {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<!doctype html><html><body>SPA Fallback</body></html>",
        },
      }),
    );
    const report = await verifyPwaLive({ primary });

    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/zh-333.js") && e.includes("HTML fallback"))).toBe(true);
  });

  it("fails on SHA-256 drift between primary and secondary sites unless allowDrift is set", async () => {
    const primary = await startSite(createMockRoutes());
    const secondary = await startSite(
      createMockRoutes({
        "/sw.js": {
          headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache" },
          body: "self.addEventListener('fetch', () => { /* older sw */ });",
        },
      }),
    );

    const strictReport = await verifyPwaLive({ primary, secondary });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.comparison?.inSync).toBe(false);
    expect(strictReport.errors.some((e) => e.includes("Site SHA-256 drift on /sw.js"))).toBe(true);

    const driftAllowedReport = await verifyPwaLive({ primary, secondary, allowDrift: true });
    expect(driftAllowedReport.ok).toBe(true);
    expect(driftAllowedReport.warnings.some((w) => w.includes("Site SHA-256 drift on /sw.js"))).toBe(true);
  });

  it("returns structured failure when Chromium launch throws and fails HTTPS browser checks without active SW controller on reload", async () => {
    const launchFailure = await runBrowserVerification("https://mymausbot.pages.dev", {
      playwrightLoader: async () => ({
        source: "mock-playwright",
        mod: {
          chromium: {
            launch: async () => {
              throw new Error("Executable doesn't exist at /missing/chrome");
            },
          },
        },
      }),
    });
    expect(launchFailure.ok).toBe(false);
    expect(launchFailure.engines).toHaveLength(1);
    expect(launchFailure.engines[0]).toMatchObject({ ok: false, engine: "chromium", available: false });
    expect(launchFailure.errors[0]).toContain("Chromium launch/run failed");

    let evalCount = 0;
    const makeFakePage = (reloadedSwController: boolean) => ({
      on: () => {},
      goto: async () => {},
      reload: async () => {},
      waitForFunction: async () => {},
      evaluate: async () => {
        evalCount += 1;
        // 1 = cold inspect, 2 = sw ready wait, 3 = reload inspect
        if (evalCount === 1) return { mounted: true, safeMode: false, swController: false, lang: "zh", crashQueue: [] };
        if (evalCount === 2) return undefined;
        return { mounted: true, safeMode: false, swController: reloadedSwController, lang: "zh", crashQueue: [] };
      },
    });

    evalCount = 0;
    const missingSw = await runBrowserVerification("https://mymausbot.pages.dev", {
      playwrightLoader: async () => ({
        source: "mock-playwright",
        mod: {
          chromium: {
            launch: async () => ({
              newContext: async () => ({ newPage: async () => makeFakePage(false) }),
              close: async () => {},
            }),
          },
        },
      }),
    });
    expect(missingSw.ok).toBe(false);
    expect(missingSw.errors.some((e) => e.includes("navigator.serviceWorker.controller is null"))).toBe(true);

    evalCount = 0;
    const withSw = await runBrowserVerification("https://mymausbot.pages.dev", {
      playwrightLoader: async () => ({
        source: "mock-playwright",
        mod: {
          chromium: {
            launch: async () => ({
              newContext: async () => ({ newPage: async () => makeFakePage(true) }),
              close: async () => {},
            }),
          },
        },
      }),
    });
    expect(withSw.ok).toBe(true);
    expect(withSw.errors).toEqual([]);
  });
});
