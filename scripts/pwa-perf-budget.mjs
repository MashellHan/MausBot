import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import {
  extractHtmlReferences,
  parseJsModuleDependencies,
} from "./pwa-build-integrity.mjs";

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

/**
 * Default cold-start bundle size and isolation budgets for the production PWA dist output.
 * Thresholds leave room for incremental product work while strictly blocking large regressions
 * such as full locale JSON or desktop-only heavy libraries leaking into boot entry chunks.
 */
export const DEFAULT_PWA_PERF_BUDGETS = Object.freeze({
  indexEntryJsMaxGzipBytes: 235 * 1024,
  indexEntryJsMaxRawBytes: 750 * 1024,
  localeEnCoreMaxGzipBytes: 50 * 1024,
  localeEnCoreMaxRawBytes: 160 * 1024,
  localeZhCoreMaxGzipBytes: 55 * 1024,
  localeZhCoreMaxRawBytes: 165 * 1024,
  appForRailMaxRawBytes: 160 * 1024,
  appCriticalJsMaxGzipBytes: 1080 * 1024,
});

const FORBIDDEN_APP_BOOT_CHUNKS = [
  "vendor-ag-grid",
  "vendor-codemirror",
  "vendor-novnc",
  "livekit-client",
  "katex",
  "elk-",
  "cytoscape",
];

const ZOD_BOOT_PATTERNS = [
  /"ZodError"/,
  /'ZodError'/,
  /\bZodError\b/,
  /\bZodIssueCode\b/,
];

function measureBuffer(buffer) {
  const rawBytes = buffer.length;
  const gzipBytes = gzipSync(buffer, { level: 9 }).length;
  const brotliBytes = brotliCompressSync(buffer, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  }).length;
  return { rawBytes, gzipBytes, brotliBytes };
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function sumMetrics(entries) {
  let rawBytes = 0;
  let gzipBytes = 0;
  let brotliBytes = 0;
  for (const entry of entries) {
    rawBytes += entry.rawBytes;
    gzipBytes += entry.gzipBytes;
    brotliBytes += entry.brotliBytes;
  }
  return { rawBytes, gzipBytes, brotliBytes };
}

function isFullLocaleEnChunk(fileName) {
  return /^locale-en-(?!core\b)[^/]+\.(?:m?js|cjs)$/i.test(fileName);
}

function isLocaleEnCoreChunk(fileName) {
  return /^locale-en-core(?:-[^/]+)?\.(?:m?js|cjs)$/i.test(fileName);
}

function isLocaleZhCoreChunk(fileName) {
  return /^locale-zh-core(?:-[^/]+)?\.(?:m?js|cjs)$/i.test(fileName);
}

function isAppEntryChunk(fileName) {
  return /^App(?:-[^/]+)?\.(?:m?js|cjs)$/i.test(fileName) && !/^App-(?:for|index|rail)-/i.test(fileName);
}

function isAppForRailChunk(fileName) {
  return /^App-for-rail(?:-[^/]+)?\.(?:m?js|cjs)$/i.test(fileName);
}

function createDistReader(root) {
  const parsedCache = new Map();
  const metricCache = new Map();

  const diskPathOf = (assetPath) => join(root, assetPath.replace(/^\/+/, ""));

  const readAsset = (assetPath) => {
    const cached = metricCache.get(assetPath);
    if (cached) return cached;
    const diskPath = diskPathOf(assetPath);
    if (!existsSync(diskPath) || !statSync(diskPath).isFile()) return null;
    const buffer = readFileSync(diskPath);
    const metrics = measureBuffer(buffer);
    const record = {
      path: assetPath,
      fileName: basename(assetPath),
      buffer,
      code: JS_EXTENSIONS.has(extname(assetPath).toLowerCase()) ? buffer.toString("utf8") : null,
      ...metrics,
    };
    metricCache.set(assetPath, record);
    return record;
  };

  const parseJs = (assetPath) => {
    const cached = parsedCache.get(assetPath);
    if (cached) return cached;
    const asset = readAsset(assetPath);
    if (!asset || asset.code === null) return null;
    const parsed = parseJsModuleDependencies(asset.code, assetPath);
    parsedCache.set(assetPath, parsed);
    return parsed;
  };

  const collectStaticJsGraph = (entryPaths) => {
    const visited = new Set();
    const queue = [...entryPaths];
    const chunks = [];
    const dynamicDeps = new Set();
    const missing = [];
    const parseErrors = [];

    while (queue.length > 0) {
      const assetPath = queue.shift();
      if (!assetPath || visited.has(assetPath)) continue;
      if (!JS_EXTENSIONS.has(extname(assetPath).toLowerCase())) continue;
      visited.add(assetPath);

      const asset = readAsset(assetPath);
      if (!asset) {
        missing.push(assetPath);
        continue;
      }
      chunks.push(asset);

      const parsed = parseJs(assetPath);
      if (!parsed || !parsed.ok) {
        parseErrors.push({
          path: assetPath,
          error: parsed?.error ?? "failed to parse JavaScript module",
        });
        continue;
      }
      for (const dep of parsed.staticImports) {
        if (!visited.has(dep)) queue.push(dep);
      }
      for (const dep of parsed.dynamicImports) dynamicDeps.add(dep);
      for (const dep of parsed.mapDeps) {
        if (JS_EXTENSIONS.has(extname(dep).toLowerCase())) dynamicDeps.add(dep);
      }
    }

    chunks.sort((a, b) => b.gzipBytes - a.gzipBytes || a.path.localeCompare(b.path));
    return { chunks, dynamicDeps: [...dynamicDeps].sort(), missing, parseErrors };
  };

  return { readAsset, parseJs, collectStaticJsGraph };
}

function checkForbiddenBootModules(chunks, graphLabel, errors) {
  for (const chunk of chunks) {
    const lowerName = chunk.fileName.toLowerCase();
    for (const forbidden of FORBIDDEN_APP_BOOT_CHUNKS) {
      if (lowerName.includes(forbidden)) {
        errors.push(`${graphLabel} must not include desktop/heavy chunk "${forbidden}": ${chunk.path}`);
      }
    }
    if (chunk.code && ZOD_BOOT_PATTERNS.some((pattern) => pattern.test(chunk.code))) {
      errors.push(`${graphLabel} must not bundle zod schema runtime: ${chunk.path}`);
    }
  }
}

function summarizeChunk(chunk) {
  return {
    path: chunk.path,
    fileName: chunk.fileName,
    rawBytes: chunk.rawBytes,
    gzipBytes: chunk.gzipBytes,
    brotliBytes: chunk.brotliBytes,
  };
}

function listAssetsJs(root) {
  const assetsDir = join(root, "assets");
  if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) return [];
  return readdirSync(assetsDir)
    .filter((name) => JS_EXTENSIONS.has(extname(name).toLowerCase()))
    .sort()
    .map((name) => `/assets/${name}`);
}

/**
 * Evaluates a built `dist` directory against cold-start PWA bundle size and module isolation budgets.
 */
export function evaluatePwaPerfBudget(distDir, budgetOverrides = {}) {
  const root = resolve(distDir);
  const budgets = { ...DEFAULT_PWA_PERF_BUDGETS, ...budgetOverrides };
  const errors = [];

  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return {
      ok: false,
      distDir: root,
      budgets,
      errors: [`Build output directory does not exist: ${root}`],
      indexEntry: null,
      appCritical: null,
      locales: { enCore: null, zhCore: null },
      appForRail: null,
      jsModulePreloads: [],
    };
  }

  const indexPath = join(root, "index.html");
  if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
    return {
      ok: false,
      distDir: root,
      budgets,
      errors: [`Missing index.html in ${root}`],
      indexEntry: null,
      appCritical: null,
      locales: { enCore: null, zhCore: null },
      appForRail: null,
      jsModulePreloads: [],
    };
  }

  const html = readFileSync(indexPath, "utf8");
  const refs = extractHtmlReferences(html);
  const jsModulePreloads = refs
    .filter((ref) => ref.tag === "link" && ref.rel === "modulepreload" && ref.path.startsWith("/assets/") && JS_EXTENSIONS.has(extname(ref.path).toLowerCase()))
    .map((ref) => ref.path);

  if (jsModulePreloads.length > 0) {
    errors.push(
      `index.html must not emit <link rel="modulepreload"> for JS chunks (found: ${jsModulePreloads.join(", ")})`,
    );
  }

  const entryScriptPaths = refs
    .filter((ref) => ref.tag === "script" && ref.path.startsWith("/assets/") && JS_EXTENSIONS.has(extname(ref.path).toLowerCase()))
    .map((ref) => ref.path);

  if (entryScriptPaths.length === 0) {
    errors.push("index.html does not reference any /assets/*.js entry module");
  }

  const reader = createDistReader(root);
  const indexGraph = reader.collectStaticJsGraph(entryScriptPaths);
  for (const missing of indexGraph.missing) {
    errors.push(`Missing static entry chunk referenced from index.html: ${missing}`);
  }
  for (const parseErr of indexGraph.parseErrors) {
    errors.push(`Failed to parse static entry JS chunk ${parseErr.path}: ${parseErr.error}`);
  }

  const indexCssEntries = refs
    .filter((ref) => ref.tag === "link" && ref.rel === "stylesheet" && ref.path.startsWith("/assets/"))
    .map((ref) => reader.readAsset(ref.path))
    .filter(Boolean);

  const indexTotals = sumMetrics(indexGraph.chunks);
  if (indexTotals.gzipBytes > budgets.indexEntryJsMaxGzipBytes) {
    errors.push(
      `index.html static entry JS gzip ${formatKb(indexTotals.gzipBytes)} exceeds budget ${formatKb(budgets.indexEntryJsMaxGzipBytes)}`,
    );
  }
  if (indexTotals.rawBytes > budgets.indexEntryJsMaxRawBytes) {
    errors.push(
      `index.html static entry JS raw ${formatKb(indexTotals.rawBytes)} exceeds budget ${formatKb(budgets.indexEntryJsMaxRawBytes)}`,
    );
  }

  for (const chunk of indexGraph.chunks) {
    if (isFullLocaleEnChunk(chunk.fileName)) {
      errors.push(`index.html static entry must not import full English locale chunk: ${chunk.path}`);
    }
  }
  checkForbiddenBootModules(indexGraph.chunks, "index.html static entry", errors);

  const allAssetJsPaths = listAssetsJs(root);
  const enCorePath =
    indexGraph.chunks.find((c) => isLocaleEnCoreChunk(c.fileName))?.path ??
    allAssetJsPaths.find((p) => isLocaleEnCoreChunk(basename(p))) ??
    null;
  const enCoreAsset = enCorePath ? reader.readAsset(enCorePath) : null;
  if (!enCoreAsset) {
    errors.push("Missing required locale-en-core chunk in dist/assets/");
  } else {
    if (enCoreAsset.gzipBytes > budgets.localeEnCoreMaxGzipBytes) {
      errors.push(
        `locale-en-core (${enCoreAsset.path}) gzip ${formatKb(enCoreAsset.gzipBytes)} exceeds budget ${formatKb(budgets.localeEnCoreMaxGzipBytes)}`,
      );
    }
    if (enCoreAsset.rawBytes > budgets.localeEnCoreMaxRawBytes) {
      errors.push(
        `locale-en-core (${enCoreAsset.path}) raw ${formatKb(enCoreAsset.rawBytes)} exceeds budget ${formatKb(budgets.localeEnCoreMaxRawBytes)}`,
      );
    }
  }

  const zhCorePath = allAssetJsPaths.find((p) => isLocaleZhCoreChunk(basename(p))) ?? null;
  const zhCoreAsset = zhCorePath ? reader.readAsset(zhCorePath) : null;
  if (!zhCoreAsset) {
    errors.push("Missing required locale-zh-core chunk in dist/assets/");
  } else {
    if (zhCoreAsset.gzipBytes > budgets.localeZhCoreMaxGzipBytes) {
      errors.push(
        `locale-zh-core (${zhCoreAsset.path}) gzip ${formatKb(zhCoreAsset.gzipBytes)} exceeds budget ${formatKb(budgets.localeZhCoreMaxGzipBytes)}`,
      );
    }
    if (zhCoreAsset.rawBytes > budgets.localeZhCoreMaxRawBytes) {
      errors.push(
        `locale-zh-core (${zhCoreAsset.path}) raw ${formatKb(zhCoreAsset.rawBytes)} exceeds budget ${formatKb(budgets.localeZhCoreMaxRawBytes)}`,
      );
    }
  }

  const appForRailPath = allAssetJsPaths.find((p) => isAppForRailChunk(basename(p))) ?? null;
  const appForRailAsset = appForRailPath ? reader.readAsset(appForRailPath) : null;
  if (appForRailAsset && appForRailAsset.rawBytes > budgets.appForRailMaxRawBytes) {
    errors.push(
      `App-for-rail (${appForRailAsset.path}) raw ${formatKb(appForRailAsset.rawBytes)} exceeds budget ${formatKb(budgets.appForRailMaxRawBytes)}`,
    );
  }

  const appEntryCandidates = indexGraph.dynamicDeps.filter((dep) => isAppEntryChunk(basename(dep)));
  const fallbackAppEntry = appEntryCandidates.length === 0
    ? allAssetJsPaths.filter((p) => isAppEntryChunk(basename(p)))
    : [];
  const appEntryPaths = appEntryCandidates.length > 0 ? appEntryCandidates : fallbackAppEntry;

  let appCritical = null;
  if (appEntryPaths.length === 0) {
    errors.push("Missing required App entry chunk in dist/assets/");
  } else {
    const appGraph = reader.collectStaticJsGraph(appEntryPaths);
    for (const missing of appGraph.missing) {
      errors.push(`Missing static chunk in App critical boot graph: ${missing}`);
    }
    for (const parseErr of appGraph.parseErrors) {
      errors.push(`Failed to parse App critical JS chunk ${parseErr.path}: ${parseErr.error}`);
    }
    const appTotals = sumMetrics(appGraph.chunks);
    if (appTotals.gzipBytes > budgets.appCriticalJsMaxGzipBytes) {
      errors.push(
        `App critical static JS gzip ${formatKb(appTotals.gzipBytes)} exceeds budget ${formatKb(budgets.appCriticalJsMaxGzipBytes)}`,
      );
    }

    checkForbiddenBootModules(appGraph.chunks, "App critical static boot graph", errors);

    appCritical = {
      entries: appEntryPaths,
      chunkCount: appGraph.chunks.length,
      ...appTotals,
      chunks: appGraph.chunks.map(summarizeChunk),
    };
  }

  return {
    ok: errors.length === 0,
    distDir: root,
    budgets,
    errors,
    indexEntry: {
      entries: entryScriptPaths,
      chunkCount: indexGraph.chunks.length,
      ...indexTotals,
      chunks: indexGraph.chunks.map(summarizeChunk),
      css: indexCssEntries.map(summarizeChunk),
      cssTotals: sumMetrics(indexCssEntries),
    },
    appCritical,
    locales: {
      enCore: enCoreAsset ? summarizeChunk(enCoreAsset) : null,
      zhCore: zhCoreAsset ? summarizeChunk(zhCoreAsset) : null,
    },
    appForRail: appForRailAsset ? summarizeChunk(appForRailAsset) : null,
    jsModulePreloads,
  };
}

function parseOptionalKb(value, flagName) {
  if (value === undefined) return undefined;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid positive KB value for --${flagName}: ${value}`);
  }
  return Math.round(num * 1024);
}

export function parseBudgetCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string", default: "dist" },
      json: { type: "boolean", default: false },
      "index-js-max-gzip-kb": { type: "string" },
      "index-js-max-raw-kb": { type: "string" },
      "en-core-max-gzip-kb": { type: "string" },
      "en-core-max-raw-kb": { type: "string" },
      "zh-core-max-gzip-kb": { type: "string" },
      "zh-core-max-raw-kb": { type: "string" },
      "app-for-rail-max-raw-kb": { type: "string" },
      "app-js-max-gzip-kb": { type: "string" },
    },
  });

  const overrides = {};
  const map = [
    ["index-js-max-gzip-kb", "indexEntryJsMaxGzipBytes"],
    ["index-js-max-raw-kb", "indexEntryJsMaxRawBytes"],
    ["en-core-max-gzip-kb", "localeEnCoreMaxGzipBytes"],
    ["en-core-max-raw-kb", "localeEnCoreMaxRawBytes"],
    ["zh-core-max-gzip-kb", "localeZhCoreMaxGzipBytes"],
    ["zh-core-max-raw-kb", "localeZhCoreMaxRawBytes"],
    ["app-for-rail-max-raw-kb", "appForRailMaxRawBytes"],
    ["app-js-max-gzip-kb", "appCriticalJsMaxGzipBytes"],
  ];
  for (const [flag, key] of map) {
    const parsed = parseOptionalKb(values[flag], flag);
    if (parsed !== undefined) overrides[key] = parsed;
  }

  return { dir: values.dir, json: values.json, overrides };
}

function runCli() {
  const { dir, json, overrides } = parseBudgetCliArgs(process.argv.slice(2));
  const report = evaluatePwaPerfBudget(dir, overrides);

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const indexPart = report.indexEntry
      ? `index=${formatKb(report.indexEntry.gzipBytes)} gz / ${formatKb(report.indexEntry.rawBytes)} raw (${report.indexEntry.chunkCount} chunks)`
      : "index=n/a";
    const appPart = report.appCritical
      ? `App=${formatKb(report.appCritical.gzipBytes)} gz / ${formatKb(report.appCritical.rawBytes)} raw (${report.appCritical.chunkCount} chunks)`
      : "App=n/a";
    const localePart = [
      report.locales.enCore ? `en-core=${formatKb(report.locales.enCore.gzipBytes)} gz` : null,
      report.locales.zhCore ? `zh-core=${formatKb(report.locales.zhCore.gzipBytes)} gz` : null,
    ].filter(Boolean).join(", ");
    const summary = [indexPart, appPart, localePart].filter(Boolean).join(" | ");
    if (report.ok) {
      process.stdout.write(`pwa-perf-budget: OK | ${summary}\n`);
    } else {
      process.stderr.write(`pwa-perf-budget: FAILED (${report.errors.length} issue(s)) | ${summary}\n`);
      for (const err of report.errors) process.stderr.write(`  - ${err}\n`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
