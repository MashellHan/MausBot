import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseAcorn } from "acorn";

const HTML_ENTRYPOINTS = ["index.html", "rail.html", "mini-app-frame.html"];
const REQUIRED_PUBLIC_FILES = ["_headers", "sw.js", "boot-theme.js", "manifest.webmanifest"];
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const VITE_ASSET_LITERAL_RE = /^\/?assets\/(?:[^/\\?#\s]+\/)*[^/\\?#\s]+\.(?:js|mjs|cjs|css|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|avif|ico|wasm|json)$/i;

/** Returns true if a buffer or text looks like an HTML document (e.g. SPA fallback). */
export function looksLikeHtml(content) {
  const sample = (typeof content === "string" ? content : Buffer.from(content).subarray(0, 512).toString("utf8"))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (!sample) return false;
  return sample.startsWith("<") || /^<!doctype\s+html/i.test(sample);
}

/** Normalizes a relative or root-relative asset reference to a leading-slash POSIX path (e.g. "/assets/foo.js"). */
export function normalizeAssetPath(rawRef, fromFile = "/") {
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (!trimmed || /^(?:https?:|data:|blob:|mailto:|javascript:|#)/i.test(trimmed)) return null;
  const clean = trimmed.split(/[?#]/, 1)[0];
  if (!clean) return null;
  if (clean.startsWith("/")) return posix.normalize(clean);
  if (clean.startsWith("./") || clean.startsWith("../")) {
    const baseDir = fromFile.startsWith("/") ? posix.dirname(fromFile) : posix.dirname(`/${fromFile}`);
    const joined = posix.normalize(posix.join(baseDir, clean));
    return joined.startsWith("/") ? joined : `/${joined}`;
  }
  if (clean.startsWith("assets/")) return `/${posix.normalize(clean)}`;
  return null;
}

/** Extracts all `<script src>` and `<link href>` references from an HTML document, ignoring HTML comments. */
export function extractHtmlReferences(html) {
  const stripped = html.replace(/<!--[\s\S]*?-->/g, "");
  const refs = [];
  const tagRe = /<(script|link)\b([^>]*?)>/gi;
  let match;
  while ((match = tagRe.exec(stripped)) !== null) {
    const tag = match[1].toLowerCase();
    const attrs = match[2];
    const attrName = tag === "script" ? "src" : "href";
    const attrRe = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
    const attrMatch = attrRe.exec(attrs);
    const value = attrMatch ? (attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? "") : "";
    if (!value) continue;
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const rel = (relMatch ? (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? "") : "").toLowerCase();
    const normalized = normalizeAssetPath(value, "/");
    if (normalized) refs.push({ tag, rel, raw: value, path: normalized });
  }
  return refs;
}

function decodeHtmlAttr(raw) {
  return raw
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** Extracts `<meta name="omb-locale-boot" content="...">` static boot locale JSON manifest, if present. */
export function extractBootLocaleManifest(html) {
  const stripped = html.replace(/<!--[\s\S]*?-->/g, "");
  const metaRe = /<meta\b([^>]*?)>/gi;
  let match;
  while ((match = metaRe.exec(stripped)) !== null) {
    const attrs = match[1];
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    const name = (nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? "") : "").toLowerCase();
    if (name !== "omb-locale-boot") continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const raw = contentMatch ? (contentMatch[1] ?? contentMatch[2] ?? "") : "";
    if (!raw) return { present: true, ok: false, error: "empty omb-locale-boot meta content", entries: {} };
    try {
      const parsed = JSON.parse(decodeHtmlAttr(raw));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { present: true, ok: false, error: "omb-locale-boot meta content must be a JSON object", entries: {} };
      }
      const entries = {};
      for (const [code, value] of Object.entries(parsed)) {
        const normalized = normalizeAssetPath(value, "/");
        if (!normalized || !normalized.startsWith("/assets/") || !normalized.endsWith(".json")) {
          return { present: true, ok: false, error: `invalid boot locale asset path for "${code}": ${String(value)}`, entries: {} };
        }
        entries[code] = normalized;
      }
      return { present: true, ok: true, error: null, entries };
    } catch (err) {
      return {
        present: true,
        ok: false,
        error: `invalid JSON in omb-locale-boot meta: ${err instanceof Error ? err.message : String(err)}`,
        entries: {},
      };
    }
  }
  return { present: false, ok: true, error: null, entries: {} };
}

function staticStringValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? null;
  }
  return null;
}

function walkAst(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item.type === "string") walkAst(item, visit);
      }
    } else if (value && typeof value.type === "string") {
      walkAst(value, visit);
    }
  }
}

function collectMapDepsStrings(node, out) {
  walkAst(node, (current) => {
    if (current.type === "ArrayExpression") {
      for (const element of current.elements) {
        if (element && element.type === "Literal" && typeof element.value === "string") {
          out.add(element.value);
        }
      }
    }
  });
}

function isMapDepsIdentifier(node) {
  return Boolean(node && node.type === "Identifier" && node.name === "__vite__mapDeps");
}

function isMapDepsInitializer(node) {
  if (!node) return false;
  if (node.type === "VariableDeclarator" && isMapDepsIdentifier(node.id)) return true;
  if (node.type === "AssignmentExpression" && isMapDepsIdentifier(node.left)) return true;
  if (node.type === "FunctionDeclaration" && isMapDepsIdentifier(node.id)) return true;
  return false;
}

function isViteAssetDepsArray(node) {
  if (!node || node.type !== "ArrayExpression" || node.elements.length === 0) return false;
  for (const element of node.elements) {
    if (!element || element.type !== "Literal" || typeof element.value !== "string") return false;
    if (!VITE_ASSET_LITERAL_RE.test(element.value)) return false;
  }
  return true;
}

/**
 * Parses a JS module with Acorn and extracts static imports/exports, dynamic `import("...")`,
 * and Vite 8 dependency arrays (both unminified `__vite__mapDeps` and minified/mangled equivalents).
 */
export function parseJsModuleDependencies(code, modulePath = "/assets/entry.js") {
  let ast;
  try {
    ast = parseAcorn(code, { ecmaVersion: "latest", sourceType: "module" });
  } catch (moduleError) {
    try {
      ast = parseAcorn(code, { ecmaVersion: "latest", sourceType: "script" });
    } catch {
      return { ok: false, error: moduleError instanceof Error ? moduleError.message : String(moduleError), staticImports: [], dynamicImports: [], mapDeps: [] };
    }
  }

  const staticSet = new Set();
  const dynamicSet = new Set();
  const mapDepsRaw = new Set();

  walkAst(ast, (node) => {
    if (
      (node.type === "ImportDeclaration" ||
        node.type === "ExportAllDeclaration" ||
        node.type === "ExportNamedDeclaration") &&
      node.source &&
      node.source.type === "Literal" &&
      typeof node.source.value === "string"
    ) {
      const normalized = normalizeAssetPath(node.source.value, modulePath);
      if (normalized) staticSet.add(normalized);
    } else if (node.type === "ImportExpression" && node.source) {
      const specifier = staticStringValue(node.source);
      if (specifier) {
        const normalized = normalizeAssetPath(specifier, modulePath);
        if (normalized) dynamicSet.add(normalized);
      }
    } else if (isMapDepsInitializer(node)) {
      collectMapDepsStrings(node, mapDepsRaw);
    } else if (
      node.type === "CallExpression" &&
      isMapDepsIdentifier(node.callee)
    ) {
      collectMapDepsStrings(node, mapDepsRaw);
    } else if (isViteAssetDepsArray(node)) {
      for (const element of node.elements) mapDepsRaw.add(element.value);
    }
  });

  const mapDepsSet = new Set();
  for (const raw of mapDepsRaw) {
    const normalized = normalizeAssetPath(raw, "/");
    if (normalized) mapDepsSet.add(normalized);
  }

  return {
    ok: true,
    error: null,
    staticImports: [...staticSet].sort(),
    dynamicImports: [...dynamicSet].sort(),
    mapDeps: [...mapDepsSet].sort(),
  };
}

/** Parses Cloudflare Pages `_headers` into `{ route, headers }` blocks. */
export function parseHeadersFile(text) {
  const blocks = [];
  let current = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = { route: trimmed, headers: [] };
      blocks.push(current);
    } else if (current) {
      current.headers.push(trimmed);
    }
  }
  return blocks;
}

/** Validates `_headers` cache directives and `/mini-app-frame` isolation CSP. */
export function validateHeadersPolicy(headersText) {
  const errors = [];
  const blocks = parseHeadersFile(headersText);
  const byRoute = new Map(blocks.map((block) => [block.route, block.headers]));

  const hasHeader = (route, matcher) => {
    const entries = byRoute.get(route);
    if (!entries) return false;
    return entries.some((line) => matcher.test(line));
  };

  if (!hasHeader("/*", /^Content-Security-Policy\s*:/i)) {
    errors.push("_headers missing global Content-Security-Policy on /*");
  }
  for (const route of ["/", "/index.html", "/sw.js"]) {
    if (!hasHeader(route, /^Cache-Control\s*:\s*.*no-cache/i)) {
      errors.push(`_headers missing no-cache Cache-Control for ${route}`);
    }
  }
  if (!hasHeader("/assets/*", /^Cache-Control\s*:\s*.*immutable/i)) {
    errors.push("_headers missing immutable Cache-Control for /assets/*");
  }

  for (const route of ["/mini-app-frame", "/mini-app-frame.html"]) {
    const entries = byRoute.get(route);
    if (!entries) {
      errors.push(`_headers missing isolated CSP block for ${route}`);
      continue;
    }
    const cspLine = entries.find((line) => /^Content-Security-Policy\s*:/i.test(line)) ?? "";
    for (const token of ["default-src 'none'", "connect-src 'none'", "frame-ancestors 'self'"]) {
      if (!cspLine.includes(token)) {
        errors.push(`_headers ${route} CSP missing required directive: ${token}`);
      }
    }
  }

  return errors;
}

/** Validates a built `dist` directory end-to-end (HTML entrypoints, AST asset graph, and required PWA files). */
export function verifyDistIntegrity(distDir) {
  const root = resolve(distDir);
  const errors = [];
  const checkedAssets = new Set();
  const parsedJsFiles = new Set();
  const mapDepsDiscovered = new Set();

  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return {
      ok: false,
      distDir: root,
      errors: [`Build output directory does not exist: ${root}`],
      stats: { htmlEntrypoints: 0, assetsChecked: 0, jsParsed: 0, mapDepsFound: 0 },
    };
  }

  for (const required of REQUIRED_PUBLIC_FILES) {
    const filePath = join(root, required);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      errors.push(`Missing required build artifact: ${required}`);
      continue;
    }
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) {
      errors.push(`Required build artifact is empty: ${required}`);
      continue;
    }
    if (required === "_headers") {
      errors.push(...validateHeadersPolicy(raw));
    } else if (required === "sw.js" || required === "boot-theme.js") {
      if (looksLikeHtml(raw)) {
        errors.push(`Required JS artifact looks like HTML: ${required}`);
      } else {
        const parsed = parseJsModuleDependencies(raw, `/${required}`);
        if (!parsed.ok) errors.push(`Syntax error in ${required}: ${parsed.error}`);
      }
    } else if (required === "manifest.webmanifest") {
      try {
        const manifest = JSON.parse(raw);
        if (!manifest || typeof manifest.name !== "string" || !manifest.start_url) {
          errors.push("manifest.webmanifest missing required name or start_url");
        }
      } catch (err) {
        errors.push(`Invalid JSON in manifest.webmanifest: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const queue = [];
  const enqueueAsset = (assetPath, referencedBy) => {
    if (!assetPath.startsWith("/assets/")) return;
    queue.push({ assetPath, referencedBy });
  };

  let htmlCount = 0;
  for (const htmlFile of HTML_ENTRYPOINTS) {
    const fullPath = join(root, htmlFile);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      errors.push(`Missing required HTML entrypoint: ${htmlFile}`);
      continue;
    }
    htmlCount += 1;
    const html = readFileSync(fullPath, "utf8");
    if (!html.trim()) {
      errors.push(`HTML entrypoint is empty: ${htmlFile}`);
      continue;
    }
    const refs = extractHtmlReferences(html);
    if (htmlFile === "index.html" && !refs.some((ref) => ref.tag === "script" && ref.path.startsWith("/assets/"))) {
      errors.push("index.html does not reference any /assets/* script module");
    }
    for (const ref of refs) {
      const target = join(root, ref.path.replace(/^\/+/, ""));
      if (ref.path.startsWith("/assets/")) {
        enqueueAsset(ref.path, htmlFile);
      } else if (!existsSync(target) || !statSync(target).isFile()) {
        errors.push(`Missing public asset referenced by ${htmlFile}: ${ref.path}`);
      }
    }
    const bootManifest = extractBootLocaleManifest(html);
    if (bootManifest.present) {
      if (!bootManifest.ok) {
        errors.push(`${htmlFile}: ${bootManifest.error}`);
      } else {
        for (const [code, assetPath] of Object.entries(bootManifest.entries)) {
          enqueueAsset(assetPath, `${htmlFile} (omb-locale-boot:${code})`);
        }
      }
    }
  }

  const visited = new Set();
  while (queue.length > 0) {
    const { assetPath, referencedBy } = queue.shift();
    if (visited.has(assetPath)) continue;
    visited.add(assetPath);

    const diskPath = join(root, assetPath.replace(/^\/+/, ""));
    if (!existsSync(diskPath) || !statSync(diskPath).isFile()) {
      errors.push(`Missing asset ${assetPath} (referenced by ${referencedBy})`);
      continue;
    }

    const buf = readFileSync(diskPath);
    if (buf.length === 0) {
      errors.push(`Empty asset ${assetPath} (referenced by ${referencedBy})`);
      continue;
    }
    checkedAssets.add(assetPath);

    const ext = extname(assetPath).toLowerCase();
    if (ext !== ".svg" && looksLikeHtml(buf)) {
      errors.push(`Asset ${assetPath} contains HTML content instead of ${ext || "asset"} (referenced by ${referencedBy})`);
      continue;
    }

    if (ext === ".json") {
      try {
        JSON.parse(buf.toString("utf8"));
      } catch (err) {
        errors.push(`Invalid JSON in ${assetPath} (referenced by ${referencedBy}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (JS_EXTENSIONS.has(ext)) {
      const code = buf.toString("utf8");
      const parsed = parseJsModuleDependencies(code, assetPath);
      if (!parsed.ok) {
        errors.push(`Invalid JavaScript syntax in ${assetPath} (referenced by ${referencedBy}): ${parsed.error}`);
        continue;
      }
      parsedJsFiles.add(assetPath);
      for (const dep of parsed.staticImports) enqueueAsset(dep, assetPath);
      for (const dep of parsed.dynamicImports) enqueueAsset(dep, assetPath);
      for (const dep of parsed.mapDeps) {
        mapDepsDiscovered.add(dep);
        enqueueAsset(dep, `${assetPath} (__vite__mapDeps)`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    distDir: root,
    errors,
    stats: {
      htmlEntrypoints: htmlCount,
      assetsChecked: checkedAssets.size,
      jsParsed: parsedJsFiles.size,
      mapDepsFound: mapDepsDiscovered.size,
    },
  };
}

function runCli() {
  const { values } = parseArgs({
    options: {
      dir: { type: "string", default: "dist" },
      json: { type: "boolean", default: false },
    },
  });
  const report = verifyDistIntegrity(values.dir);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.ok) {
    process.stdout.write(
      `pwa-build-integrity: OK (${report.stats.htmlEntrypoints} html, ${report.stats.assetsChecked} assets, ${report.stats.jsParsed} js parsed, ${report.stats.mapDepsFound} __vite__mapDeps)\n`,
    );
  } else {
    process.stderr.write(`pwa-build-integrity: FAILED (${report.errors.length} issue(s)) in ${report.distDir}\n`);
    for (const err of report.errors) process.stderr.write(`  - ${err}\n`);
  }
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
