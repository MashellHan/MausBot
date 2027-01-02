import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  extractBootLocaleManifest,
  extractHtmlReferences,
  looksLikeHtml,
  parseJsModuleDependencies,
  validateHeadersPolicy,
  verifyDistIntegrity,
} from "../pwa-build-integrity.mjs";

const VALID_HEADERS = `/*
  Content-Security-Policy: default-src 'self'; script-src 'self'
  X-Content-Type-Options: nosniff

/
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache

/sw.js
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/mini-app-frame
  Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'
  Cache-Control: no-cache

/mini-app-frame.html
  Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'
  Cache-Control: no-cache
`;

const tempDirs: string[] = [];

function createFixtureDist(overrides: Record<string, string | null> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-pwa-integrity-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });

  const files: Record<string, string> = {
    "index.html": `<!doctype html>
<html>
  <head>
    <link rel="manifest" href="/manifest.webmanifest" />
    <script src="/boot-theme.js"></script>
    <script type="module" crossorigin src="/assets/index-AAA111.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-BBB222.css" />
  </head>
  <body><div id="root"></div></body>
</html>`,
    "rail.html": `<!doctype html>
<html>
  <head>
    <script type="module" crossorigin src="/assets/rail-CCC333.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-BBB222.css" />
  </head>
  <body><div id="root"></div></body>
</html>`,
    "mini-app-frame.html": "<!doctype html><meta charset=\"utf-8\"><script>window.parent.postMessage({ ok: 1 }, '*');</script>",
    "_headers": VALID_HEADERS,
    "sw.js": "self.addEventListener('fetch', () => {});",
    "boot-theme.js": "(function(){ window.__ombBoot = 1; })();",
    "manifest.webmanifest": JSON.stringify({ name: "MausBot", start_url: "/" }),
    "assets/index-AAA111.js": [
      "import { helper } from './shared-DDD444.js';",
      "const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=[\"assets/App-EEE555.js\",\"assets/zh-FFF666.js\",\"assets/index-BBB222.css\"])))=>i.map(i=>d[i]);",
      "export function boot() { helper(); return import('./App-EEE555.js').then(() => __vite__mapDeps([0, 1, 2])); }",
    ].join("\n"),
    "assets/rail-CCC333.js": "import { helper } from './shared-DDD444.js'; export const rail = helper();",
    "assets/shared-DDD444.js": "export function helper() { return 42; }",
    "assets/App-EEE555.js": "export default function App() { return 'ok'; }",
    "assets/zh-FFF666.js": "export default { greeting: 'hi' };",
    "assets/index-BBB222.css": "html,body{margin:0}",
  };

  for (const [rel, content] of Object.entries(files)) {
    if (Object.hasOwn(overrides, rel) && overrides[rel] === null) continue;
    const finalContent = Object.hasOwn(overrides, rel) ? (overrides[rel] as string) : content;
    writeFileSync(join(dir, rel), finalContent, "utf8");
  }
  for (const [rel, content] of Object.entries(overrides)) {
    if (content === null || Object.hasOwn(files, rel)) continue;
    writeFileSync(join(dir, rel), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pwa-build-integrity", () => {
  it("parses HTML refs, static/dynamic imports, and Vite 8 __vite__mapDeps arrays via Acorn AST", () => {
    const refs = extractHtmlReferences(
      '<!-- <script src="/assets/stale-old.js"></script><link rel="stylesheet" href="/assets/commented.css"> --><script src="/boot-theme.js"></script><script type="module" src="/assets/index-1.js"></script><link rel="stylesheet" href="/assets/app.css">',
    );
    expect(refs.map((r) => r.path)).toEqual(["/boot-theme.js", "/assets/index-1.js", "/assets/app.css"]);

    const parsed = parseJsModuleDependencies(
      `import x from "./a.js";
       const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/App-1.js","assets/zh-2.js"])))=>i.map(i=>d[i]);
       export const load = () => import("./lazy.js");
       export const deps = __vite__mapDeps([0,1]);`,
      "/assets/index.js",
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.staticImports).toEqual(["/assets/a.js"]);
    expect(parsed.dynamicImports).toEqual(["/assets/lazy.js"]);
    expect(parsed.mapDeps).toEqual(["/assets/App-1.js", "/assets/zh-2.js"]);

    // Minified Vite 8 / Oxc builds mangle __vite__mapDeps to short identifiers like e / t.
    const minified = parseJsModuleDependencies(
      `const e=(t,n=e,r=(n.f||(n.f=["assets/App-wo3QanGZ.js","assets/zh-DZ4vjXPA.js","/assets/index-rail-Ck8jBRu2.css","assets/font-abc.woff2"])))=>t.map(t=>r[t]);
       const ignored = ["not-an-asset", "assets/App-wo3QanGZ.js"];
       export { e, ignored };`,
      "/assets/index-min.js",
    );
    expect(minified.ok).toBe(true);
    expect(minified.mapDeps).toEqual([
      "/assets/App-wo3QanGZ.js",
      "/assets/font-abc.woff2",
      "/assets/index-rail-Ck8jBRu2.css",
      "/assets/zh-DZ4vjXPA.js",
    ]);

    expect(looksLikeHtml("<!doctype html><html></html>")).toBe(true);
    expect(looksLikeHtml("export const x = 1;")).toBe(false);
  });

  it("extracts expressionless TemplateLiteral dynamic imports emitted by Vite 8 minification", () => {
    const parsed = parseJsModuleDependencies(
      "export const loadApp = () => import(`./App-999.js`); export const loadDynamic = (name) => import(`./${name}.js`);",
      "/assets/index-AAA111.js",
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.dynamicImports).toEqual(["/assets/App-999.js"]);

    const dir = createFixtureDist({
      "assets/index-AAA111.js":
        'import { helper } from "./shared-DDD444.js"; export const boot = () => [helper(), import(`./App-EEE555.js`), import(`./missing-tpl-chunk.js`)];',
    });
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/missing-tpl-chunk.js") && e.includes("Missing asset"))).toBe(true);
  });

  it("detects missing dynamic chunks referenced through minified/mangled Vite 8 mapDeps helpers", () => {
    const dir = createFixtureDist({
      "assets/index-AAA111.js":
        'import { helper } from "./shared-DDD444.js";const e=(t,n=e,r=(n.f||(n.f=["assets/App-EEE555.js","assets/zh-FFF666.js"])))=>t.map(t=>r[t]);export const boot=()=>[helper(),e([0,1])];',
      "assets/zh-FFF666.js": null,
    });
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/zh-FFF666.js") && e.includes("Missing asset"))).toBe(true);
  });

  it("passes on a complete valid dist fixture", () => {
    const dir = createFixtureDist();
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.stats).toEqual({
      htmlEntrypoints: 3,
      assetsChecked: 6,
      jsParsed: 5,
      mapDepsFound: 3,
    });
  });

  it("fails when a __vite__mapDeps dynamic chunk is missing", () => {
    const dir = createFixtureDist({ "assets/zh-FFF666.js": null });
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/zh-FFF666.js") && e.includes("Missing asset"))).toBe(true);
  });

  it("fails when an asset is polluted with an HTML SPA fallback", () => {
    const dir = createFixtureDist({ "assets/App-EEE555.js": "<!doctype html><html><body>fallback</body></html>" });
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/App-EEE555.js") && e.includes("HTML"))).toBe(true);
  });

  it("fails when a JS chunk is truncated or has invalid syntax", () => {
    const dir = createFixtureDist({ "assets/App-EEE555.js": "export default function App( { return" });
    const report = verifyDistIntegrity(dir);
    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("/assets/App-EEE555.js") && e.includes("Invalid JavaScript syntax"))).toBe(true);
  });

  it("fails when _headers or sw.js is missing or _headers drops /mini-app-frame isolation CSP", () => {
    const missingFiles = createFixtureDist({ "_headers": null, "sw.js": null });
    const missingReport = verifyDistIntegrity(missingFiles);
    expect(missingReport.ok).toBe(false);
    expect(missingReport.errors.some((e) => e.includes("Missing required build artifact: _headers"))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required build artifact: sw.js"))).toBe(true);

    const weakCspErrors = validateHeadersPolicy(VALID_HEADERS.replace("connect-src 'none'; ", ""));
    expect(weakCspErrors.some((e) => e.includes("connect-src 'none'"))).toBe(true);
  });

  it("verifies static JSON assets listed in <meta name=\"omb-locale-boot\"> and fails on missing or invalid JSON", () => {
    const manifest = { en: "/assets/locale-boot-en-1111aaaa.json", zh: "/assets/locale-boot-zh-2222bbbb.json" };
    const htmlWithMeta = `<!doctype html><html><head><meta name="omb-locale-boot" content='${JSON.stringify(manifest)}' /><script src="/boot-theme.js"></script><script type="module" crossorigin src="/assets/index-AAA111.js"></script></head><body><div id="root"></div></body></html>`;
    const extracted = extractBootLocaleManifest(htmlWithMeta);
    expect(extracted).toEqual({ present: true, ok: true, error: null, entries: manifest });

    const validDir = createFixtureDist({
      "index.html": htmlWithMeta,
      "assets/locale-boot-en-1111aaaa.json": '{"pair.sessionEnded":"Session ended"}',
      "assets/locale-boot-zh-2222bbbb.json": '{"pair.sessionEnded":"会话已结束"}',
    });
    const okReport = verifyDistIntegrity(validDir);
    expect(okReport.ok).toBe(true);
    expect(okReport.stats.assetsChecked).toBe(8);

    const missingBootDir = createFixtureDist({
      "index.html": htmlWithMeta,
      "assets/locale-boot-en-1111aaaa.json": '{"pair.sessionEnded":"Session ended"}',
    });
    const missingReport = verifyDistIntegrity(missingBootDir);
    expect(missingReport.ok).toBe(false);
    expect(missingReport.errors.some((e) => e.includes("/assets/locale-boot-zh-2222bbbb.json") && e.includes("Missing asset"))).toBe(true);

    const brokenJsonDir = createFixtureDist({
      "index.html": htmlWithMeta,
      "assets/locale-boot-en-1111aaaa.json": "{not-valid-json",
      "assets/locale-boot-zh-2222bbbb.json": '{"pair.sessionEnded":"会话已结束"}',
    });
    const brokenReport = verifyDistIntegrity(brokenJsonDir);
    expect(brokenReport.ok).toBe(false);
    expect(brokenReport.errors.some((e) => e.includes("Invalid JSON in /assets/locale-boot-en-1111aaaa.json"))).toBe(true);
  });
});
