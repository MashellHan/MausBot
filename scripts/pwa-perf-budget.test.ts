import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PWA_PERF_BUDGETS,
  evaluatePwaPerfBudget,
  parseBudgetCliArgs,
} from "./pwa-perf-budget.mjs";

const tempDirs: string[] = [];

function randomIncompressibleString(targetBytes: number): string {
  // Deterministic xorshift32 payload so gzip compression cannot collapse fixture size below thresholds.
  let seed = 0x12345678;
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < targetBytes; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    out += chars[(seed >>> 0) & 63];
  }
  return out;
}

const DEFAULT_BOOT_MANIFEST = {
  en: "/assets/locale-boot-en-11111111.json",
  zh: "/assets/locale-boot-zh-22222222.json",
};

function createBudgetDist(overrides: Record<string, string | null> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-pwa-budget-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });

  const files: Record<string, string> = {
    "index.html": `<!doctype html>
<html>
  <head>
    <meta name="omb-locale-boot" content='${JSON.stringify(DEFAULT_BOOT_MANIFEST)}' />
    <script src="/boot-theme.js"></script>
    <script type="module" crossorigin src="/assets/index-AAA111.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-BBB222.css" />
  </head>
  <body><div id="root"></div></body>
</html>`,
    "assets/index-AAA111.js": [
      'import { shared } from "./App-index-rail-222.js";',
      'export const loadApp = () => import(`./App-333.js`);',
      'export const loadEnCore = () => import("./locale-en-core-111.js");',
      'export const loadZhCore = () => import("./locale-zh-core-444.js");',
      "export const boot = () => shared;",
    ].join("\n"),
    "assets/locale-boot-en-11111111.json": '{"pair.title":"Pair","common.cancel":"Cancel"}',
    "assets/locale-boot-zh-22222222.json": '{"pair.title":"配对","common.cancel":"取消"}',
    "assets/locale-en-core-111.js": 'export default { "sidebar.nav.apps": "Apps" };',
    "assets/locale-zh-core-444.js": 'export default { "sidebar.nav.apps": "应用" };',
    "assets/App-index-rail-222.js": "export const shared = 1;",
    "assets/App-333.js": [
      'import { ui } from "./App-for-rail-555.js";',
      'export const openSettings = () => import("./vendor-codemirror-999.js");',
      "export default function App() { return ui; }",
    ].join("\n"),
    "assets/App-for-rail-555.js": "export const ui = 'shell';",
    "assets/vendor-codemirror-999.js": "export const editor = true;",
    "assets/index-BBB222.css": "html,body{margin:0}",
  };

  for (const [rel, content] of Object.entries(files)) {
    if (Object.hasOwn(overrides, rel) && overrides[rel] === null) continue;
    const value = Object.hasOwn(overrides, rel) ? (overrides[rel] as string) : content;
    writeFileSync(join(dir, rel), value, "utf8");
  }
  for (const [rel, content] of Object.entries(overrides)) {
    if (content !== null && !Object.hasOwn(files, rel)) {
      writeFileSync(join(dir, rel), content, "utf8");
    }
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pwa-perf-budget", () => {
  it("passes on a lean dist fixture and reports entry, App critical, and locale boot/core metrics", () => {
    const dir = createBudgetDist();
    const report = evaluatePwaPerfBudget(dir);

    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.indexEntry?.chunkCount).toBe(2);
    expect(report.indexEntry?.rawBytes).toBeGreaterThan(0);
    expect(report.indexEntry?.gzipBytes).toBeGreaterThan(0);
    expect(report.indexEntry?.brotliBytes).toBeGreaterThan(0);
    expect(report.appCritical?.entries).toEqual(["/assets/App-333.js"]);
    expect(report.appCritical?.chunkCount).toBe(2);
    expect(report.locales.enBoot?.fileName).toBe("locale-boot-en-11111111.json");
    expect(report.locales.zhBoot?.fileName).toBe("locale-boot-zh-22222222.json");
    expect(report.locales.enCore?.fileName).toBe("locale-en-core-111.js");
    expect(report.locales.zhCore?.fileName).toBe("locale-zh-core-444.js");
    expect(report.appForRail?.fileName).toBe("App-for-rail-555.js");
    expect(report.jsModulePreloads).toEqual([]);
  });

  it("fails when index.html emits <link rel=\"modulepreload\"> for JS chunks", () => {
    const dir = createBudgetDist({
      "index.html": `<!doctype html>
<html>
  <head>
    <meta name="omb-locale-boot" content='${JSON.stringify(DEFAULT_BOOT_MANIFEST)}' />
    <link rel="modulepreload" crossorigin href="/assets/App-333.js" />
    <script type="module" crossorigin src="/assets/index-AAA111.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`,
    });
    const report = evaluatePwaPerfBudget(dir);

    expect(report.ok).toBe(false);
    expect(report.jsModulePreloads).toEqual(["/assets/App-333.js"]);
    expect(report.errors.some((e) => e.includes("modulepreload") && e.includes("/assets/App-333.js"))).toBe(true);
  });

  it("fails when full locale-en, locale-en-core, vendor-icons, or oversized entry JS leaks into index.html", () => {
    const bigPayload = randomIncompressibleString(50 * 1024);
    const dir = createBudgetDist({
      "assets/index-AAA111.js": [
        'import enFull from "./locale-en-FULL999.js";',
        'import enCore from "./locale-en-core-111.js";',
        'import { icon } from "./vendor-icons-888.js";',
        "export const boot = () => [enFull, enCore, icon];",
      ].join("\n"),
      "assets/locale-en-FULL999.js": `export default "${bigPayload}";`,
      "assets/vendor-icons-888.js": "export const icon = 1;",
    });
    const report = evaluatePwaPerfBudget(dir, {
      indexEntryJsMaxGzipBytes: 20 * 1024,
      indexEntryJsMaxRawBytes: 30 * 1024,
    });

    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("full English locale chunk"))).toBe(true);
    expect(report.errors.some((e) => e.includes("must not statically import locale-en-core"))).toBe(true);
    expect(report.errors.some((e) => e.includes("must not statically import vendor-icons"))).toBe(true);
    expect(report.errors.some((e) => e.includes("index.html static entry JS gzip"))).toBe(true);
    expect(report.errors.some((e) => e.includes("index.html static entry JS raw"))).toBe(true);
  });

  it("fails when index.html static blocking CSS exceeds its gzip/raw budget or references a missing stylesheet", () => {
    const bigCss = `/* ${randomIncompressibleString(65 * 1024)} */ html,body{margin:0}`;
    const oversizedDir = createBudgetDist({
      "assets/index-BBB222.css": bigCss,
    });
    const oversizedReport = evaluatePwaPerfBudget(oversizedDir);
    expect(oversizedReport.ok).toBe(false);
    expect(oversizedReport.errors.some((e) => e.includes("index.html static entry CSS gzip"))).toBe(true);
    expect(oversizedReport.errors.some((e) => e.includes("index.html static entry CSS raw"))).toBe(true);

    const missingCssDir = createBudgetDist({
      "assets/index-BBB222.css": null,
    });
    const missingCssReport = evaluatePwaPerfBudget(missingCssDir);
    expect(missingCssReport.ok).toBe(false);
    expect(missingCssReport.errors.some((e) => e.includes("Missing static entry stylesheet"))).toBe(true);
  });

  it("fails when locale-boot, locale-en-core, locale-zh-core, or App-for-rail exceed their budgets", () => {
    const bigBoot = JSON.stringify({ data: randomIncompressibleString(50 * 1024) });
    const bigChunk = `export default "${randomIncompressibleString(180 * 1024)}";`;
    const dir = createBudgetDist({
      "assets/locale-boot-en-11111111.json": bigBoot,
      "assets/locale-boot-zh-22222222.json": bigBoot,
      "assets/locale-en-core-111.js": bigChunk,
      "assets/locale-zh-core-444.js": bigChunk,
      "assets/App-for-rail-555.js": bigChunk,
    });
    const report = evaluatePwaPerfBudget(dir);

    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes("locale-boot-en") && e.includes("gzip"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-boot-en") && e.includes("raw"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-boot-zh") && e.includes("gzip"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-boot-zh") && e.includes("raw"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-en-core") && e.includes("gzip"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-en-core") && e.includes("raw"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-zh-core") && e.includes("gzip"))).toBe(true);
    expect(report.errors.some((e) => e.includes("locale-zh-core") && e.includes("raw"))).toBe(true);
    expect(report.errors.some((e) => e.includes("App-for-rail") && e.includes("raw"))).toBe(true);
  });

  it("fails when zod runtime or desktop-only heavy chunks leak into App critical static graph", () => {
    const dir = createBudgetDist({
      "assets/App-333.js": [
        'import { grid } from "./vendor-ag-grid-888.js";',
        'import { schema } from "./shared-zod-777.js";',
        "export default function App() { return [grid, schema]; }",
      ].join("\n"),
      "assets/vendor-ag-grid-888.js": "export const grid = 'ag';",
      "assets/shared-zod-777.js": 'export const schema = { name: "ZodError" };',
    });
    const report = evaluatePwaPerfBudget(dir);

    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes('desktop/heavy chunk "vendor-ag-grid"'))).toBe(true);
    expect(report.errors.some((e) => e.includes("zod schema runtime") && e.includes("shared-zod-777.js"))).toBe(true);
  });

  it("fails closed when index.html static entry leaks zod or heavy chunks, when JS AST parsing fails, or when required chunks are missing", () => {
    const leakedIndex = createBudgetDist({
      "assets/index-AAA111.js": [
        'import { vnc } from "./vendor-novnc-777.js";',
        'export const ZodError = "ZodError";',
        'export const loadApp = () => import("./App-333.js");',
        "export const boot = () => [vnc, ZodError];",
      ].join("\n"),
      "assets/vendor-novnc-777.js": "export const vnc = true;",
    });
    const leakedReport = evaluatePwaPerfBudget(leakedIndex);
    expect(leakedReport.ok).toBe(false);
    expect(leakedReport.errors.some((e) => e.includes("index.html static entry") && e.includes('desktop/heavy chunk "vendor-novnc"'))).toBe(true);
    expect(leakedReport.errors.some((e) => e.includes("index.html static entry") && e.includes("zod schema runtime"))).toBe(true);

    const brokenAst = createBudgetDist({
      "assets/index-AAA111.js": "export function broken( {",
    });
    const astReport = evaluatePwaPerfBudget(brokenAst);
    expect(astReport.ok).toBe(false);
    expect(astReport.errors.some((e) => e.includes("Failed to parse static entry JS chunk") && e.includes("index-AAA111.js"))).toBe(true);

    const missingRequired = createBudgetDist({
      "index.html": '<!doctype html><html><head><script type="module" src="/assets/index-AAA111.js"></script></head><body></body></html>',
      "assets/index-AAA111.js": "export const boot = () => 1;",
      "assets/locale-boot-en-11111111.json": null,
      "assets/locale-boot-zh-22222222.json": null,
      "assets/locale-en-core-111.js": null,
      "assets/locale-zh-core-444.js": null,
      "assets/App-333.js": null,
    });
    const missingReport = evaluatePwaPerfBudget(missingRequired);
    expect(missingReport.ok).toBe(false);
    expect(missingReport.errors.some((e) => e.includes('missing <meta name="omb-locale-boot">'))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required locale-boot-en JSON asset"))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required locale-boot-zh JSON asset"))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required locale-en-core chunk"))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required locale-zh-core chunk"))).toBe(true);
    expect(missingReport.errors.some((e) => e.includes("Missing required App entry chunk"))).toBe(true);
  });

  it("parses CLI budget overrides cleanly and rejects non-positive values", () => {
    const parsed = parseBudgetCliArgs([
      "--dir",
      "custom-dist",
      "--json",
      "--index-js-max-gzip-kb",
      "140",
      "--index-css-max-gzip-kb",
      "12",
      "--zh-boot-max-gzip-kb",
      "12",
      "--app-for-rail-max-raw-kb",
      "120",
    ]);
    expect(parsed.dir).toBe("custom-dist");
    expect(parsed.json).toBe(true);
    expect(parsed.overrides).toEqual({
      indexEntryJsMaxGzipBytes: 140 * 1024,
      indexEntryCssMaxGzipBytes: 12 * 1024,
      localeZhBootMaxGzipBytes: 12 * 1024,
      appForRailMaxRawBytes: 120 * 1024,
    });
    expect(DEFAULT_PWA_PERF_BUDGETS.indexEntryJsMaxGzipBytes).toBe(145 * 1024);
    expect(DEFAULT_PWA_PERF_BUDGETS.indexEntryJsMaxRawBytes).toBe(450 * 1024);
    expect(DEFAULT_PWA_PERF_BUDGETS.indexEntryCssMaxGzipBytes).toBe(15 * 1024);
    expect(DEFAULT_PWA_PERF_BUDGETS.indexEntryCssMaxRawBytes).toBe(60 * 1024);
    expect(DEFAULT_PWA_PERF_BUDGETS.localeZhBootMaxGzipBytes).toBe(15 * 1024);
    expect(DEFAULT_PWA_PERF_BUDGETS.appCriticalJsMaxGzipBytes).toBe(1080 * 1024);
    expect(() => parseBudgetCliArgs(["--index-js-max-gzip-kb", "0"])).toThrow(/Invalid positive KB/);
  });
});
