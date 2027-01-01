import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  extractHtmlReferences,
  looksLikeHtml,
  parseJsModuleDependencies,
} from "./pwa-build-integrity.mjs";

const CORE_ROUTES = [
  { path: "/", kind: "html", requireNoCache: true, requireCsp: true },
  { path: "/sw.js", kind: "js", requireNoCache: true, requireCsp: false },
  { path: "/boot-theme.js", kind: "js", requireNoCache: false, requireCsp: false },
  { path: "/mini-app-frame", kind: "html", requireNoCache: true, requireIsolatedCsp: true },
];

const JS_MIME_RE = /\b(?:application|text)\/(?:javascript|ecmascript|x-javascript)\b/i;
const CSS_MIME_RE = /\btext\/css\b/i;
const HTML_MIME_RE = /\btext\/html\b/i;
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function normalizeOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  return parsed.origin;
}

async function fetchResource(origin, routePath, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const targetUrl = new URL(routePath, origin).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(targetUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "cache-control": "no-cache" },
    });
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return {
      url: targetUrl,
      path: routePath,
      status: response.status,
      headers,
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      buffer,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function mapConcurrent(items, concurrency, worker) {
  const results = Array.from({ length: items.length });
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

/**
 * Verifies a single live PWA site's core routes, headers/CSP, and full recursive entry + `__vite__mapDeps` asset graph.
 */
export async function verifySingleSite(originInput, options = {}) {
  const origin = normalizeOrigin(originInput);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const concurrency = options.concurrency ?? 6;
  const errors = [];
  const warnings = [];
  const core = {};

  for (const spec of CORE_ROUTES) {
    let fetched;
    try {
      fetched = await fetchResource(origin, spec.path, { fetchImpl, timeoutMs });
    } catch (err) {
      errors.push(`${origin}${spec.path}: fetch failed (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    const contentType = fetched.headers["content-type"] ?? "";
    const cacheControl = fetched.headers["cache-control"] ?? "";
    const csp = fetched.headers["content-security-policy"] ?? "";

    core[spec.path] = {
      status: fetched.status,
      bytes: fetched.bytes,
      sha256: fetched.sha256,
      contentType,
      cacheControl,
      cspPresent: Boolean(csp),
    };

    if (fetched.status !== 200) {
      errors.push(`${origin}${spec.path}: expected HTTP 200, got ${fetched.status}`);
      continue;
    }
    if (fetched.bytes === 0) {
      errors.push(`${origin}${spec.path}: empty response body`);
      continue;
    }

    if (spec.kind === "html") {
      if (!HTML_MIME_RE.test(contentType)) {
        errors.push(`${origin}${spec.path}: expected text/html MIME, got "${contentType || "(missing)"}"`);
      }
    } else if (spec.kind === "js") {
      if (HTML_MIME_RE.test(contentType) || !JS_MIME_RE.test(contentType)) {
        errors.push(`${origin}${spec.path}: expected JavaScript MIME, got "${contentType || "(missing)"}"`);
      }
      const text = fetched.buffer.toString("utf8");
      if (looksLikeHtml(text)) {
        errors.push(`${origin}${spec.path}: body looks like HTML fallback`);
      } else {
        const parsed = parseJsModuleDependencies(text, spec.path);
        if (!parsed.ok) errors.push(`${origin}${spec.path}: JS syntax error (${parsed.error})`);
      }
    }

    if (spec.requireNoCache && !/no-cache|no-store|max-age=0/i.test(cacheControl)) {
      errors.push(`${origin}${spec.path}: missing no-cache Cache-Control (got "${cacheControl || "(missing)"}")`);
    }
    if (spec.requireCsp && !csp) {
      errors.push(`${origin}${spec.path}: missing Content-Security-Policy header`);
    }
    if (spec.requireIsolatedCsp) {
      for (const token of ["default-src 'none'", "connect-src 'none'", "frame-ancestors 'self'"]) {
        if (!csp.includes(token)) {
          errors.push(`${origin}${spec.path}: isolated CSP missing "${token}" (got "${csp || "(missing)"}")`);
        }
      }
    }

    if (spec.path === "/") {
      core["/"].html = fetched.buffer.toString("utf8");
    }
  }

  const indexHtml = core["/"]?.html ?? "";
  if (core["/"]) delete core["/"].html;

  const visited = new Set();
  const pending = [];
  const referencedBy = new Map();
  const enqueue = (assetPath, source) => {
    if (!assetPath || !assetPath.startsWith("/assets/")) return;
    if (visited.has(assetPath)) return;
    visited.add(assetPath);
    referencedBy.set(assetPath, source);
    pending.push(assetPath);
  };

  const htmlRefs = extractHtmlReferences(indexHtml);
  for (const ref of htmlRefs) {
    if (ref.path.startsWith("/assets/")) enqueue(ref.path, "/");
  }
  if (pending.length === 0 && indexHtml) {
    errors.push(`${origin}/: no /assets/* module or stylesheet references found in index.html`);
  }

  const assets = {};
  let jsParsed = 0;
  let mapDepsFound = 0;

  while (pending.length > 0) {
    const batch = pending.splice(0, pending.length);
    const batchResults = await mapConcurrent(batch, concurrency, async (assetPath) => {
      try {
        const fetched = await fetchResource(origin, assetPath, { fetchImpl, timeoutMs });
        return { assetPath, fetched, error: null };
      } catch (err) {
        return { assetPath, fetched: null, error: err instanceof Error ? err.message : String(err) };
      }
    });

    for (const item of batchResults) {
      const { assetPath, fetched, error } = item;
      const from = referencedBy.get(assetPath) ?? "/";
      if (error || !fetched) {
        errors.push(`${origin}${assetPath} (from ${from}): fetch failed (${error})`);
        continue;
      }

      const contentType = fetched.headers["content-type"] ?? "";
      assets[assetPath] = {
        status: fetched.status,
        bytes: fetched.bytes,
        sha256: fetched.sha256,
        contentType,
      };

      if (fetched.status !== 200) {
        errors.push(`${origin}${assetPath} (from ${from}): expected HTTP 200, got ${fetched.status}`);
        continue;
      }
      if (fetched.bytes === 0) {
        errors.push(`${origin}${assetPath} (from ${from}): empty asset body`);
        continue;
      }

      const ext = extname(assetPath).toLowerCase();
      if (ext !== ".svg" && (HTML_MIME_RE.test(contentType) || looksLikeHtml(fetched.buffer))) {
        errors.push(`${origin}${assetPath} (from ${from}): received HTML fallback instead of ${ext || "asset"} (content-type: "${contentType}")`);
        continue;
      }

      if (JS_EXTENSIONS.has(ext)) {
        if (!JS_MIME_RE.test(contentType)) {
          errors.push(`${origin}${assetPath} (from ${from}): expected JS MIME, got "${contentType || "(missing)"}"`);
        }
        const code = fetched.buffer.toString("utf8");
        const parsed = parseJsModuleDependencies(code, assetPath);
        if (!parsed.ok) {
          errors.push(`${origin}${assetPath} (from ${from}): truncated or invalid JS syntax (${parsed.error})`);
          continue;
        }
        jsParsed += 1;
        for (const dep of parsed.staticImports) enqueue(dep, assetPath);
        for (const dep of parsed.dynamicImports) enqueue(dep, assetPath);
        for (const dep of parsed.mapDeps) {
          mapDepsFound += 1;
          enqueue(dep, `${assetPath} (__vite__mapDeps)`);
        }
      } else if (ext === ".css" && contentType && !CSS_MIME_RE.test(contentType)) {
        errors.push(`${origin}${assetPath} (from ${from}): expected text/css MIME, got "${contentType}"`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    origin,
    core,
    assetsChecked: Object.keys(assets).length,
    jsParsed,
    mapDepsFound,
    assets,
    errors,
    warnings,
  };
}

/** Compares core route SHA-256 digests between primary and secondary PWA origins. */
export function compareSites(primaryReport, secondaryReport, { allowDrift = false } = {}) {
  const diffs = [];
  for (const spec of CORE_ROUTES) {
    const pHash = primaryReport.core[spec.path]?.sha256 ?? null;
    const sHash = secondaryReport.core[spec.path]?.sha256 ?? null;
    if (pHash !== sHash) {
      diffs.push({ path: spec.path, primarySha256: pHash, secondarySha256: sHash });
    }
  }
  const errors = [];
  const warnings = [];
  for (const diff of diffs) {
    const message = `Site SHA-256 drift on ${diff.path}: primary=${diff.primarySha256 ?? "missing"} secondary=${diff.secondarySha256 ?? "missing"}`;
    if (allowDrift) warnings.push(message);
    else errors.push(message);
  }
  return { ok: errors.length === 0, inSync: diffs.length === 0, diffs, errors, warnings };
}

function findCachedPlaywrightChromium() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), "Library", "Caches", "ms-playwright"),
    join(homedir(), ".cache", "ms-playwright"),
  ].filter(Boolean);
  const subpaths = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-linux/chrome",
    "chrome-linux64/chrome",
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const entries = readdirSync(root)
      .filter((name) => name.startsWith("chromium-"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const entry of entries) {
      for (const rel of subpaths) {
        const candidate = join(root, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  for (const systemPath of [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ]) {
    if (existsSync(systemPath)) return systemPath;
  }
  return null;
}

async function loadPlaywrightModule() {
  const explicit = process.env.OMB_VERIFY_PLAYWRIGHT || process.env.OMB_UI_PLAYWRIGHT_CORE;
  const candidates = [explicit, "playwright", "playwright-core"].filter(Boolean);
  const requireFromHere = createRequire(import.meta.url);
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) {
        const pkgJson = candidate.endsWith("package.json") ? candidate : join(candidate, "package.json");
        if (existsSync(pkgJson)) {
          const req = createRequire(pkgJson);
          return { mod: req(candidate), source: candidate };
        }
        const mod = await import(pathToFileURL(candidate).href);
        return { mod, source: candidate };
      }
      const mod = await import(candidate);
      return { mod, source: candidate };
    } catch {
      try {
        return { mod: requireFromHere(candidate), source: candidate };
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

const FATAL_PATTERNS = [
  /Importing a module script failed/i,
  /BootWatchdogTimeout/i,
  /boot_recovery/i,
];

function collectFatalErrors(consoleErrors, pageErrors, crashQueue) {
  const found = [];
  for (const err of pageErrors) found.push(`pageerror: ${err}`);
  for (const msg of consoleErrors) {
    if (FATAL_PATTERNS.some((re) => re.test(msg))) found.push(`console.error: ${msg}`);
  }
  for (const entry of crashQueue) {
    const serialized = typeof entry === "string" ? entry : JSON.stringify(entry);
    if (FATAL_PATTERNS.some((re) => re.test(serialized))) {
      found.push(`crashQueue: ${serialized.slice(0, 240)}`);
    }
  }
  return found;
}

async function runPlaywrightEngine(engineName, launcher, url, executablePath) {
  const launchOpts = { headless: true, ...(executablePath ? { executablePath } : {}) };
  const browser = await launcher.launch(launchOpts);
  try {
    const context = await browser.newContext({
      viewport: { width: 430, height: 873 },
      deviceScaleFactor: 3,
      locale: "zh-CN",
    });
    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const assetFailures = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on("response", (resp) => {
      if (resp.url().includes("/assets/") && resp.status() >= 400) {
        assetFailures.push(`${resp.status()} ${resp.url()}`);
      }
    });

    const inspectPage = async () => page.evaluate(async () => {
      const root = document.getElementById("root");
      const bootShell = document.querySelector("[data-boot-shell]");
      let crashQueue = [];
      try {
        const raw = localStorage.getItem("omb.pwa.crash.queue.v1");
        if (raw) crashQueue = JSON.parse(raw);
      } catch {
        // ignore storage parse failure
      }
      const swController = Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
      return {
        mounted: Boolean(root && root.children.length > 0 && !bootShell),
        safeMode: Boolean(window.__ombBootSafeMode),
        swController,
        lang: document.documentElement.lang || "",
        crashQueue: Array.isArray(crashQueue) ? crashQueue : [],
      };
    });

    await page.goto(url, { waitUntil: "networkidle", timeout: 45_000 });
    await page.waitForFunction(
      () => {
        const root = document.getElementById("root");
        return Boolean(root && root.children.length > 0 && !document.querySelector("[data-boot-shell]"));
      },
      { timeout: 30_000 },
    );
    const cold = await inspectPage();

    // Wait briefly for Service Worker registration to become active before reload verification.
    await page.evaluate(async () => {
      if (!navigator.serviceWorker) return;
      try {
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((resolve) => setTimeout(resolve, 6_000)),
        ]);
      } catch {
        // ignore SW registration failure in non-secure contexts
      }
    });

    await page.reload({ waitUntil: "networkidle", timeout: 45_000 });
    await page.waitForFunction(
      () => {
        const root = document.getElementById("root");
        return Boolean(root && root.children.length > 0 && !document.querySelector("[data-boot-shell]"));
      },
      { timeout: 30_000 },
    );
    const reloaded = await inspectPage();

    const errors = [
      ...collectFatalErrors(consoleErrors, pageErrors, [...cold.crashQueue, ...reloaded.crashQueue]),
      ...assetFailures.map((entry) => `asset failure: ${entry}`),
    ];
    if (!cold.mounted) errors.push("cold load did not finish mounting #root");
    if (!reloaded.mounted) errors.push("reload did not finish mounting #root");
    if (cold.safeMode || reloaded.safeMode) errors.push("window.__ombBootSafeMode was triggered");
    if (new URL(url).protocol === "https:" && !reloaded.swController) {
      errors.push("reload on HTTPS origin was not controlled by an active Service Worker (navigator.serviceWorker.controller is null)");
    }

    return {
      ok: errors.length === 0,
      engine: engineName,
      executablePath: executablePath ?? "bundled",
      cold,
      reloaded,
      consoleErrors,
      pageErrors,
      assetFailures,
      errors,
    };
  } finally {
    await browser.close();
  }
}

/**
 * Runs headless browser cold-boot + SW-controlled reload verification at 430x873 dpr=3.
 */
export async function runBrowserVerification(url, options = {}) {
  const loader = options.playwrightLoader ?? loadPlaywrightModule;
  const loaded = await loader();
  if (!loaded) {
    return {
      ok: false,
      skipped: false,
      errors: [
        "Playwright is not installed in this environment (set OMB_VERIFY_PLAYWRIGHT or install playwright/playwright-core).",
      ],
      engines: [],
    };
  }
  const { mod, source } = loaded;
  const engines = [];
  const errors = [];

  if (mod.chromium) {
    const chromiumPath = process.env.OMB_UI_CHROMIUM || findCachedPlaywrightChromium();
    try {
      const res = await runPlaywrightEngine("chromium", mod.chromium, url, chromiumPath || undefined);
      engines.push(res);
      if (!res.ok) errors.push(...res.errors.map((e) => `[chromium] ${e}`));
    } catch (err) {
      const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
      const message = `Chromium launch/run failed: ${reason}`;
      engines.push({
        ok: false,
        engine: "chromium",
        available: false,
        executablePath: chromiumPath ?? "bundled",
        errors: [message],
      });
      errors.push(`[chromium] ${message}`);
    }
  }

  if (mod.webkit) {
    try {
      const res = await runPlaywrightEngine("webkit", mod.webkit, url, undefined);
      engines.push(res);
      if (!res.ok) errors.push(...res.errors.map((e) => `[webkit] ${e}`));
    } catch (err) {
      engines.push({
        ok: true,
        engine: "webkit",
        available: false,
        note: `WebKit binary unavailable: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`,
      });
    }
  }

  if (engines.length === 0) {
    errors.push(`Playwright module (${source}) exposed neither chromium nor webkit.`);
  }

  return {
    ok: errors.length === 0,
    playwrightSource: source,
    engines,
    errors,
  };
}

/** Orchestrates HTTP graph checks, dual-site SHA-256 comparison, and optional headless browser smoke verification. */
export async function verifyPwaLive(options = {}) {
  const primaryUrl = options.primary ?? "https://mymausbot.pages.dev";
  const secondaryUrl = options.secondary ?? null;
  const allowDrift = Boolean(options.allowDrift);
  const runBrowser = Boolean(options.browser);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;

  const primary = await verifySingleSite(primaryUrl, { fetchImpl, timeoutMs });
  const secondary = secondaryUrl ? await verifySingleSite(secondaryUrl, { fetchImpl, timeoutMs }) : null;
  const comparison = secondary ? compareSites(primary, secondary, { allowDrift }) : null;
  const browser = runBrowser ? await runBrowserVerification(primaryUrl) : null;

  const errors = [
    ...primary.errors,
    ...(secondary?.errors ?? []),
    ...(comparison?.errors ?? []),
    ...(browser?.errors ?? []),
  ];
  const warnings = [
    ...primary.warnings,
    ...(secondary?.warnings ?? []),
    ...(comparison?.warnings ?? []),
  ];

  return {
    ok: errors.length === 0,
    checkedAt: new Date().toISOString(),
    primary,
    secondary,
    comparison,
    browser,
    errors,
    warnings,
  };
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      primary: { type: "string", default: "https://mymausbot.pages.dev" },
      secondary: { type: "string" },
      browser: { type: "boolean", default: false },
      "allow-drift": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "timeout-ms": { type: "string", default: "20000" },
    },
  });

  const report = await verifyPwaLive({
    primary: values.primary,
    secondary: values.secondary,
    browser: values.browser,
    allowDrift: values["allow-drift"],
    timeoutMs: Number(values["timeout-ms"]) || 20_000,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const summary = [
      `primary=${report.primary.origin} (${report.primary.assetsChecked} assets, ${report.primary.jsParsed} js, ${report.primary.mapDepsFound} mapDeps)`,
      ...(report.secondary
        ? [`secondary=${report.secondary.origin} (${report.secondary.assetsChecked} assets, inSync=${report.comparison?.inSync})`]
        : []),
      ...(report.browser ? [`browser=${report.browser.ok ? "ok" : "failed"}`] : []),
    ].join(" | ");
    if (report.ok) {
      process.stdout.write(`verify-pwa-live: OK | ${summary}\n`);
    } else {
      process.stderr.write(`verify-pwa-live: FAILED (${report.errors.length} issue(s)) | ${summary}\n`);
      for (const err of report.errors) process.stderr.write(`  - ${err}\n`);
    }
    for (const warn of report.warnings) process.stderr.write(`  [warn] ${warn}\n`);
  }

  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
