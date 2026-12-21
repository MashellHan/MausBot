// The desktop bundle served from OMB_STATIC_DIR: content types, cache rules and the SPA fallback.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { matchesIfNoneMatch } from "./http-etag.ts";

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

/** Never framed (a hidden frame could act on a pair or sign-in page unseen), and no Referer. */
const PAGE_HEADERS = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" } as const;

/** Pages with an entry of their own: the app, and the desktop window's rail of places. */
const PAGES: Record<string, string> = { "/": "/index.html", "/rail": "/rail.html" };

/** Bounded stat-validated cache for small hot files (SPA HTML shells & small assets) to avoid repeated blocking reads. */
const MAX_CACHED_FILE_BYTES = 512 * 1024;
const MAX_CACHE_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
export const MAX_STATIC_FILE_BYTES = 16 * 1024 * 1024;

interface CachedFile {
  readonly data: Buffer;
  readonly mtimeMs: number;
  readonly size: number;
  readonly etag: string;
}

const fileCache = new Map<string, CachedFile>();
let cachedBytes = 0;

function readCachedFile(file: string): { data: Buffer; etag: string } | "forbidden" | null {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? null : "forbidden";
  }
  if (stat.isSymbolicLink() || stat.size > MAX_STATIC_FILE_BYTES) return "forbidden";
  if (!stat.isFile()) return null;
  const mtimeMs = Math.trunc(stat.mtimeMs);
  const etag = `W/"${stat.size.toString(16)}-${mtimeMs.toString(16)}"`;
  const hit = fileCache.get(file);
  if (hit && hit.size === stat.size && hit.mtimeMs === mtimeMs) {
    // Refresh LRU order.
    fileCache.delete(file);
    fileCache.set(file, hit);
    return { data: hit.data, etag: hit.etag };
  }
  const data = readFileSync(file);
  if (data.length > MAX_STATIC_FILE_BYTES) return "forbidden";
  if (data.length <= MAX_CACHED_FILE_BYTES) {
    if (hit) {
      cachedBytes -= hit.data.length;
      fileCache.delete(file);
    }
    while (fileCache.size >= MAX_CACHE_ENTRIES || cachedBytes + data.length > MAX_CACHE_TOTAL_BYTES) {
      const oldestKey = fileCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = fileCache.get(oldestKey)!;
      cachedBytes -= oldest.data.length;
      fileCache.delete(oldestKey);
    }
    fileCache.set(file, { data, mtimeMs, size: stat.size, etag });
    cachedBytes += data.length;
  }
  return { data, etag };
}

function resolveInside(root: string, target: string): string | "forbidden" | null {
  const base = resolve(root);
  const full = resolve(base, target.replace(/^\/+/, ""));
  const rel = relative(base, full);
  // isAbsolute: on Windows a path naming another drive ("/D:/x") resolves outside, and relative() returns it whole.
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("\0")) return "forbidden";
  let realRoot: string;
  try { realRoot = realpathSync(base); } catch { return null; }
  const segments = rel.split(sep).filter(Boolean);
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!);
    let st;
    try { st = lstatSync(current); } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? null : "forbidden";
    }
    if (st.isSymbolicLink()) return "forbidden";
    if (i < segments.length - 1 && !st.isDirectory()) return null;
  }
  try {
    const realFile = realpathSync(current);
    return realFile.startsWith(`${realRoot}${sep}`) ? realFile : "forbidden";
  } catch { return "forbidden"; }
}

function sendStatic(
  res: ServerResponse,
  file: string,
  cache: string | null,
  req?: Pick<IncomingMessage, "headers">,
): boolean | "forbidden" {
  const loaded = readCachedFile(file);
  if (!loaded || loaded === "forbidden") return loaded === "forbidden" ? "forbidden" : false;
  const type = MIME[extname(file)] ?? "application/octet-stream";
  const headers: Record<string, string | number> = {
    "content-type": type,
    etag: loaded.etag,
    ...(type === "text/html" ? PAGE_HEADERS : {}),
    ...(cache ? { "cache-control": cache } : {}),
  };
  if (matchesIfNoneMatch(req?.headers["if-none-match"], loaded.etag)) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers["content-length"] = loaded.data.length;
  res.writeHead(200, headers);
  res.end(loaded.data);
  return true;
}

/** Public by design: the same bundle anyone can download, with no secrets, and /pair must load before a session exists. */
export function serveStatic(
  res: ServerResponse,
  path: string,
  staticDir: string | null,
  req?: Pick<IncomingMessage, "headers">,
): boolean {
  if (!staticDir) return false;
  const safe = PAGES[path] ?? path.replace(/\.\./g, "");
  const file = resolveInside(staticDir, safe);
  if (file === "forbidden") return false;
  if (file) {
    const type = MIME[extname(file)] ?? "application/octet-stream";
    // Vite content-hashes every file under /assets/, so those URLs are immutable while public/ has no assets/ dir.
    const cache = type === "text/html" ? "no-cache" : safe.startsWith("/assets/") ? "public, max-age=31536000, immutable" : null;
    const outcome = sendStatic(res, file, cache, req);
    if (outcome !== false) return outcome === true;
  }
  // SPA fallback, never immutable: a missing chunk answered with the page must not stay cached under the chunk's URL.
  const fallback = resolveInside(staticDir, "/index.html");
  return typeof fallback === "string" && sendStatic(res, fallback, "no-cache", req) === true;
}
