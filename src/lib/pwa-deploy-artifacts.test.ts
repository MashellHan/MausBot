import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import workerProxy from "../../infra/deploy/pwa-cf/worker-proxy";

const ROOT = resolve(__dirname, "../..");

describe("Stage 8 Cloudflare Pages headers & optional Worker proxy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defines no-cache for sw.js, immutable for assets, isolated /mini-app-frame(.html) CSP, and strict top-level CSP allowing relay.mxhan.com + blob:", () => {
    const headersPath = resolve(ROOT, "infra/deploy/pwa-cf/public/_headers");
    const rootHeadersPath = resolve(ROOT, "public/_headers");
    const shellHtmlPath = resolve(ROOT, "public/mini-app-frame.html");
    const caddyPath = resolve(ROOT, "infra/pwa-relay/deploy/Caddyfile.pwa-site.example");
    expect(existsSync(headersPath)).toBe(true);
    expect(existsSync(rootHeadersPath)).toBe(true);
    expect(existsSync(shellHtmlPath)).toBe(true);
    expect(existsSync(caddyPath)).toBe(true);
    const content = readFileSync(headersPath, "utf8");
    const rootContent = readFileSync(rootHeadersPath, "utf8");
    const shellHtml = readFileSync(shellHtmlPath, "utf8");
    const caddy = readFileSync(caddyPath, "utf8");
    expect(rootContent.trimEnd()).toBe(content.trimEnd());
    expect(content).toContain("https://relay.mxhan.com");
    expect(content).toContain("wss://relay.mxhan.com");
    expect(content).toContain("blob:");
    expect(content).toContain("Strict-Transport-Security: max-age=31536000; includeSubDomains");
    expect(content).toContain("X-Frame-Options: DENY");
    expect(content).toContain("Referrer-Policy: no-referrer");
    expect(content).toMatch(/\/sw\.js[\s\S]*?Cache-Control:\s*no-cache/);
    expect(content).toMatch(/\/assets\/\*[\s\S]*?Cache-Control:[^\n]*immutable/);
    expect(content).toMatch(/\/\*\n[\s\S]*?Content-Security-Policy:\s*default-src 'self'; script-src 'self' 'wasm-unsafe-eval';/);
    const prettySection = content.match(/\/mini-app-frame\n([\s\S]*?)\n\/mini-app-frame\.html\n/)?.[1] ?? "";
    const htmlSection = content.match(/\/mini-app-frame\.html\n([\s\S]*)$/)?.[1] ?? "";
    for (const miniAppSection of [prettySection, htmlSection]) {
      expect(miniAppSection).toContain("! Content-Security-Policy");
      expect(miniAppSection).toContain("! X-Frame-Options");
      expect(miniAppSection).toContain("script-src 'unsafe-inline'");
      expect(miniAppSection).toContain("connect-src 'none'");
      expect(miniAppSection).toContain("frame-ancestors 'self'");
      expect(miniAppSection).toContain("X-Frame-Options: SAMEORIGIN");
      expect(miniAppSection).toContain("Cache-Control: no-cache");
    }
    expect(shellHtml).toContain("mausMiniAppShell");
    expect(shellHtml).toContain("document.write(data.html)");
    expect(caddy).toContain("@notMiniAppFrame not path /mini-app-frame /mini-app-frame.html");
    expect(caddy).toContain("@miniAppFrame path /mini-app-frame /mini-app-frame.html");
    expect(caddy).toContain("handle @miniAppFrame {");
    expect(caddy).toContain("rewrite * /mini-app-frame.html");
    expect(caddy).toContain('header X-Frame-Options "SAMEORIGIN"');
  });

  it("proxies /api/* without caching or leaking cookies and rejects non-/api/* paths", async () => {
    const nonApi = await workerProxy.fetch(new Request("https://mausbot.mxhan.com/index.html"), {});
    expect(nonApi.status).toBe(404);
    expect(nonApi.headers.get("cache-control")).toBe("no-store");

    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(JSON.stringify({ ok: true }), {
          status: 503,
          headers: {
            "content-type": "application/json",
            "retry-after": "5",
            "set-cookie": "bad=1",
            "set-cookie2": "bad2=1",
            connection: "keep-alive, x-res-hop",
            "proxy-connection": "keep-alive",
            "x-res-hop": "drop",
          },
        });
      }),
    );

    const proxied = await workerProxy.fetch(
      new Request("https://mausbot.mxhan.com/api/snapshot?bot=accounting", {
        method: "GET",
        headers: {
          authorization: "Bearer tok-1",
          cookie: "secret=bad",
          "x-forwarded-for": "1.2.3.4",
          forwarded: "for=1.2.3.4",
          "true-client-ip": "1.2.3.4",
          "x-client-ip": "1.2.3.4",
          connection: "keep-alive, x-req-hop",
          "proxy-connection": "keep-alive",
          "x-req-hop": "drop",
          "x-omb-background": "1",
        },
      }),
      { RELAY_ORIGIN: "https://relay.mxhan.com" },
    );

    expect(capturedUrl).toBe("https://relay.mxhan.com/api/snapshot?bot=accounting");
    const sentHeaders = new Headers(capturedInit?.headers);
    expect(sentHeaders.get("authorization")).toBe("Bearer tok-1");
    expect(sentHeaders.get("x-omb-background")).toBe("1");
    expect(sentHeaders.has("cookie")).toBe(false);
    expect(sentHeaders.has("x-forwarded-for")).toBe(false);
    expect(sentHeaders.has("forwarded")).toBe(false);
    expect(sentHeaders.has("true-client-ip")).toBe(false);
    expect(sentHeaders.has("x-client-ip")).toBe(false);
    expect(sentHeaders.has("connection")).toBe(false);
    expect(sentHeaders.has("proxy-connection")).toBe(false);
    expect(sentHeaders.has("x-req-hop")).toBe(false);
    expect(proxied.status).toBe(503);
    expect(proxied.headers.get("retry-after")).toBe("5");
    expect(proxied.headers.get("cache-control")).toBe("no-store");
    expect(proxied.headers.has("set-cookie")).toBe(false);
    expect(proxied.headers.has("set-cookie2")).toBe(false);
    expect(proxied.headers.has("connection")).toBe(false);
    expect(proxied.headers.has("proxy-connection")).toBe(false);
    expect(proxied.headers.has("x-res-hop")).toBe(false);
  });
});
