// Real-browser CSP isolation & Mini App sandbox execution E2E test.
// Starts a local HTTP server applying public/_headers verbatim (including `! Header` removal),
// spawns headless Edge/Chrome over CDP, and verifies:
// 1. Top-level `/` strict CSP (`script-src 'self'`) blocks inline script execution.
// 2. Legacy `<iframe sandbox="allow-scripts allow-forms" srcdoc=...>` inherits `/` CSP and is blocked.
// 3. New `<iframe sandbox="allow-scripts allow-forms" src="/mini-app-frame.html#shell=...">` runs
//    `window.mausApp`, completes `ui/initialize` + `query`, and renders returned rows in the DOM.
// 4. Sandbox guarantees hold: opaque `"null"` origin, no storage/cookie/parent DOM access, `connect-src 'none'`.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { credentialStoreFlags } from "../../server/browser/egress/gate.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { miniAppFrameDocument } from "../../src/components/mini-apps/mini-app-document.ts";
import type { MiniAppDocument } from "../../shared/mini-apps.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HEADERS_PATH = resolve(ROOT, "public/_headers");
const SHELL_HTML_PATH = resolve(ROOT, "public/mini-app-frame.html");

interface HeaderRule {
  pattern: string;
  entries: Array<{ op: "set" | "remove"; name: string; value?: string }>;
}

function parseCloudflareHeadersFile(content: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  let current: HeaderRule | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(rawLine)) {
      current = { pattern: trimmed, entries: [] };
      rules.push(current);
      continue;
    }
    if (!current) continue;
    if (trimmed.startsWith("!")) {
      const name = trimmed.slice(1).trim();
      if (name) current.entries.push({ op: "remove", name: name.toLowerCase() });
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    current.entries.push({ op: "set", name, value });
  }
  return rules;
}

function matchesHeaderPattern(pattern: string, pathname: string): boolean {
  if (pattern === pathname) return true;
  if (pattern === "/*") return true;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return pathname.startsWith(prefix);
  }
  return false;
}

function resolveHeadersForPath(rules: HeaderRule[], pathname: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const rule of rules) {
    if (!matchesHeaderPattern(rule.pattern, pathname)) continue;
    for (const entry of rule.entries) {
      if (entry.op === "remove") delete headers[entry.name];
      else if (entry.value !== undefined) headers[entry.name] = entry.value;
    }
  }
  return headers;
}

function findAvailableBrowserBinary(): string | null {
  const candidates = [
    process.env.OMB_UI_BROWSER,
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

async function connectCdp(url: string) {
  const socket = new WebSocket(url);
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let next = 0;

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method) return;
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result);
  });

  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.addEventListener("open", () => resolveOpen(), { once: true });
    socket.addEventListener("error", () => rejectOpen(new Error("CDP WebSocket failed")), { once: true });
  });

  return {
    close() {
      for (const w of pending.values()) w.reject(new Error("CDP closed"));
      pending.clear();
      socket.close();
    },
    request(method: string, params: unknown = {}, sessionId?: string): Promise<any> {
      const id = ++next;
      return new Promise((resolveReq, rejectReq) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectReq(new Error(`CDP ${method} timed out`));
        }, 20_000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolveReq(value); },
          reject: (error) => { clearTimeout(timer); rejectReq(error); },
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
  };
}

const SAMPLE_DOC: MiniAppDocument = {
  app: {
    id: "app_csp_e2e",
    slug: "portfolio",
    title: "CSP Portfolio Verification",
    description: "Real-browser CSP isolation check",
    status: "active",
    revision: 4,
    templateVersion: 1,
    publisherBotIds: [],
    createdAt: 1,
    updatedAt: 2,
  },
  html: `<!DOCTYPE html><html><body>
    <main>
      <h1>Mini App Output</h1>
      <div id="status">booting</div>
      <div id="rows"></div>
      <div id="isolation"></div>
    </main>
    <script>
      (async function () {
        var rowsEl = document.getElementById("rows");
        var isoEl = document.getElementById("isolation");
        var checks = { origin: window.origin };
        try { void window.localStorage; checks.localStorage = "allowed"; } catch (e) { checks.localStorage = "blocked"; }
        try { void document.cookie; checks.cookie = "allowed"; } catch (e) { checks.cookie = "blocked"; }
        try { indexedDB.open("probe"); checks.indexedDB = "allowed"; } catch (e) { checks.indexedDB = "blocked"; }
        try { void window.parent.document.title; checks.parentDom = "allowed"; } catch (e) { checks.parentDom = "blocked"; }
        try {
          await fetch(location.origin + "/exfil?probe=1");
          checks.externalFetch = "allowed";
        } catch (e) {
          checks.externalFetch = "blocked";
        }
        isoEl.dataset.checks = JSON.stringify(checks);
        window.parent.postMessage({ type: "isolation-probe", checks: checks }, "*");

        try {
          var res = await window.mausApp.query("summary", {});
          rowsEl.textContent = "ROWS:" + JSON.stringify(res.rows);
          document.getElementById("status").textContent = "rendered";
          window.parent.postMessage({ type: "app-rendered", status: "rendered", text: rowsEl.textContent }, "*");
        } catch (err) {
          document.getElementById("status").textContent = "error:" + String(err);
          window.parent.postMessage({ type: "app-rendered", status: "error", text: String(err) }, "*");
        }
      })();
    </script>
  </body></html>`,
  versions: [{ version: 1, createdAt: 1, title: "CSP Portfolio Verification" }],
  bindings: [{
    id: "ledger",
    datasetId: "dataset_csp_e2e",
    source: { schema: "main", table: "positions" },
    fields: { ticker: { column: "ticker", sourceType: "VARCHAR", as: "text" } },
    queries: { summary: { kind: "aggregate", groupBy: ["ticker"], measures: [], parameters: {}, filters: [], orderBy: [], pageSize: 50 } },
  }],
};

const browserBin = findAvailableBrowserBinary();
if (!browserBin) {
  console.log("skipping real-browser CSP verification: no Chromium/Edge binary found");
}

async function verifyMiniAppCspInBrowser({ redirectPrettyUrl }: { redirectPrettyUrl: boolean }) {
  const rules = parseCloudflareHeadersFile(readFileSync(HEADERS_PATH, "utf8"));
  const shellHtml = readFileSync(SHELL_HTML_PATH, "utf8");
  const frameDoc = miniAppFrameDocument(SAMPLE_DOC, true);
  const encodedSrcdoc = JSON.stringify(frameDoc.srcdoc);
  let exfilHits = 0;

  const hostHarnessJs = `
    window.__topInlineRan = false;
    window.__results = {
      legacyRan: false,
      shellReady: false,
      initialized: false,
      rendered: null,
      isolation: null,
    };
    const token = "e2e-token-12345";
    const srcdocFrame = document.getElementById("legacy-srcdoc");
    srcdocFrame.srcdoc = "<!DOCTYPE html><script>window.parent.postMessage({ type: 'legacy-ran' }, '*');<\\/script>";

    const shellFrame = document.getElementById("isolated-shell");
    window.addEventListener("message", (event) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "legacy-ran") {
        window.__results.legacyRan = true;
        return;
      }
      if (event.source !== shellFrame.contentWindow) return;
      if (data.mausMiniAppShell === 1 && data.type === "ready" && data.token === token && event.origin === "null") {
        window.__results.shellReady = true;
        shellFrame.contentWindow.postMessage({
          mausMiniAppShell: 1,
          type: "load",
          token,
          html: ${encodedSrcdoc},
        }, "*");
        return;
      }
      if (data.jsonrpc === "2.0" && data.method === "ui/initialize") {
        shellFrame.contentWindow.postMessage({
          jsonrpc: "2.0",
          id: data.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "mausbot", version: "test" },
            hostCapabilities: { openLinks: {} },
            hostContext: { theme: "dark" },
          },
        }, "*");
        return;
      }
      if (data.jsonrpc === "2.0" && data.method === "ui/notifications/initialized") {
        window.__results.initialized = true;
        return;
      }
      if (data.mausMiniApp === 1 && data.type === "query") {
        shellFrame.contentWindow.postMessage({
          mausMiniApp: 1,
          type: "query-result",
          id: data.id,
          result: {
            columns: [{ name: "ticker", type: "text" }, { name: "pnl", type: "text" }],
            rows: [["600519.SH", "+1280.50"]],
            revision: 7,
          },
        }, "*");
        return;
      }
      if (data.type === "isolation-probe") {
        window.__results.isolation = data.checks;
        return;
      }
      if (data.type === "app-rendered") {
        window.__results.rendered = data;
      }
    });
    shellFrame.src = "/mini-app-frame.html#shell=" + encodeURIComponent(token);
  `;

  const hostPageHtml = `<!DOCTYPE html>
    <meta charset="utf-8">
    <title>Host CSP Test</title>
    <script>window.__topInlineRan = true;</script>
    <iframe id="legacy-srcdoc" sandbox="allow-scripts allow-forms"></iframe>
    <iframe id="isolated-shell" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"></iframe>
    <script src="/host.js"></script>
  `;

  const server: Server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/exfil") {
      exfilHits += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    const headers = resolveHeadersForPath(rules, reqUrl.pathname);
    if (redirectPrettyUrl && reqUrl.pathname === "/mini-app-frame.html") {
      res.writeHead(308, { location: "/mini-app-frame", ...headers });
      res.end();
      return;
    }
    if (reqUrl.pathname === "/mini-app-frame" || reqUrl.pathname === "/mini-app-frame.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(shellHtml);
      return;
    }
    if (reqUrl.pathname === "/host.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8", ...headers });
      res.end(hostHarnessJs);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
    res.end(hostPageHtml);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Server failed to bind");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const tempRoot = mkdtempSync(join(tmpdir(), "omb-miniapp-csp-e2e-"));
  let browser: ChildProcess | undefined;
  let cdp: Awaited<ReturnType<typeof connectCdp>> | undefined;

  try {
    // Double-check HTTP response header resolution itself before launching browser.
    const rootRes = await fetch(`${baseUrl}/`);
    expect(rootRes.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(rootRes.headers.get("content-security-policy")).not.toContain("script-src 'unsafe-inline'");
    expect(rootRes.headers.get("x-frame-options")).toBe("DENY");

    if (redirectPrettyUrl) {
      const redirectRes = await fetch(`${baseUrl}/mini-app-frame.html`, { redirect: "manual" });
      expect(redirectRes.status).toBe(308);
      expect(redirectRes.headers.get("location")).toBe("/mini-app-frame");
    }

    const shellRes = await fetch(`${baseUrl}/mini-app-frame.html`);
    expect(shellRes.status).toBe(200);
    if (redirectPrettyUrl) {
      expect(shellRes.redirected).toBe(true);
      expect(new URL(shellRes.url).pathname).toBe("/mini-app-frame");
    }
    expect(shellRes.headers.get("content-security-policy")).toContain("script-src 'unsafe-inline'");
    expect(shellRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(shellRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(shellRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");

    const profileDir = join(tempRoot, "profile");
    browser = spawn(
      browserBin!,
      [
        "--headless=new",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--password-store=basic",
        ...credentialStoreFlags(),
        "--remote-debugging-port=0",
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    const portFile = join(profileDir, "DevToolsActivePort");
    let wsUrl: string | undefined;
    await expect.poll(() => {
      try {
        const [rawPort, rawEndpoint] = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
        const port = Number(rawPort?.trim());
        const endpoint = rawEndpoint?.trim() ?? "";
        if (Number.isInteger(port) && port > 0 && port <= 65535 && /^\/devtools\/browser\/[^\s/]+$/i.test(endpoint)) {
          wsUrl = `ws://127.0.0.1:${port}${endpoint}`;
          return true;
        }
      } catch {
        return false;
      }
      return false;
    }, { timeout: 20_000 }).toBe(true);
    cdp = await connectCdp(wsUrl!);

    const { browserContextId } = (await cdp.request("Target.createBrowserContext")) as { browserContextId: string };
    const { targetId } = (await cdp.request("Target.createTarget", { url: "about:blank", browserContextId })) as { targetId: string };
    const { sessionId } = (await cdp.request("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    const req = (method: string, params: unknown = {}) => cdp!.request(method, params, sessionId);
    await req("Page.enable");
    await req("Runtime.enable");
    await req("Page.navigate", { url: `${baseUrl}/` });

    const evalJs = async <T = unknown>(expression: string): Promise<T> => {
      const out = await req("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (out.exceptionDetails) {
        throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
      }
      return out.result.value as T;
    };

    await expect
      .poll(() => evalJs("window.__results && window.__results.rendered"), { timeout: 15_000 })
      .toMatchObject({ status: "rendered", text: 'ROWS:[["600519.SH","+1280.50"]]' });

    const summary = await evalJs<{
      topInlineRan: boolean;
      results: {
        legacyRan: boolean;
        shellReady: boolean;
        initialized: boolean;
        rendered: { status: string; text: string };
        isolation: {
          origin: string;
          localStorage: string;
          cookie: string;
          indexedDB: string;
          parentDom: string;
          externalFetch: string;
        };
      };
    }>("({ topInlineRan: window.__topInlineRan, results: window.__results })");

    expect(summary.topInlineRan).toBe(false);
    expect(summary.results.legacyRan).toBe(false);
    expect(summary.results.shellReady).toBe(true);
    expect(summary.results.initialized).toBe(true);
    expect(summary.results.isolation).toEqual({
      origin: "null",
      localStorage: "blocked",
      cookie: "blocked",
      indexedDB: "blocked",
      parentDom: "blocked",
      externalFetch: "blocked",
    });
    expect(exfilHits).toBe(0);
  } finally {
    cdp?.close();
    if (browser && browser.exitCode === null) {
      browser.kill("SIGKILL");
      await waitForExit(browser, 5_000).catch(() => undefined);
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await removeTempDir(tempRoot);
  }
}

describe("Remote PWA Mini App HTTP CSP sandbox isolation (real browser)", () => {
  (browserBin ? it : it.skip)(
    "blocks inline script on '/' and legacy srcdoc iframe, while executing mini-app-frame.html with opaque sandbox & mausApp query",
    async () => verifyMiniAppCspInBrowser({ redirectPrettyUrl: false }),
    30_000,
  );

  (browserBin ? it : it.skip)(
    "survives Cloudflare Pages 308 Permanent Redirect from /mini-app-frame.html to /mini-app-frame with SAMEORIGIN, isolated CSP, hash token, and mausApp query",
    async () => verifyMiniAppCspInBrowser({ redirectPrettyUrl: true }),
    30_000,
  );
});
