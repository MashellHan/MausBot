// Content-addressed app documents under DATA_DIR/app-docs/: html/<sha256>.html, data/<sha256>.json, file/<sha256>.bin
// (a folder page's other files), and doc/<sha256>.json, the manifest an AppPayload.doc names. A file written in the last ten minutes is never
// swept, so a document stored a moment before its row is appended cannot be lost to a sweep in between.
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";

import type { AppNetwork, AppSource, AppToolDefinition, AppToolResult } from "../shared/app.ts";
import type { PageVideo } from "./pages/bundle.ts";
import { writeFileAtomic } from "./atomic.ts";

export const APP_DOCS_MAX_BYTES = 512 * 1024 * 1024;
export const APP_DOCS_SWEEP_GRACE_MS = 10 * 60_000;
export const APP_DOCS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const META_CACHE_MAX = 64;

const ID = /^[0-9a-f]{64}$/;
const KINDS = { html: ".html", data: ".json", doc: ".json", file: ".bin" } as const;
type Kind = keyof typeof KINDS;

export interface AppDocData {
  /** The stored text is a React component file (show_html `jsx`), not HTML. */
  format?: "jsx";
  /** A folder page: the file or folder it was read from, canonical, and the content id of each file beside
   * index.html by its path in the folder. */
  folder?: string;
  files?: Record<string, string>;
  /** Videos that stay on disk, by path in the folder. They take no room in this store. */
  videos?: Record<string, PageVideo>;
  tool?: AppToolDefinition;
  toolInput?: Record<string, unknown>;
  toolResult?: AppToolResult;
  network?: AppNetwork;
}

interface Manifest {
  v: 1;
  source: AppSource;
  html: string;
  data: string | null;
}

export interface StoredAppDoc {
  doc: string;
  source: AppSource;
  html: string;
  data?: AppDocData;
}

export type AppDocPut = { ok: true; doc: string; bytes: number } | { ok: false; reason: "too-large" };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const syncFile = (file: string) => {
  const fd = openSync(file, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
};

export class AppDocs {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly cacheMaxBytes: number;
  private readonly cache = new Map<string, { stored: StoredAppDoc; bytes: number }>();
  private readonly metaCache = new Map<string, { manifest: Manifest; data?: AppDocData }>();
  private cacheBytes = 0;
  private used: number | null = null;

  constructor(dir: string, options: { maxBytes?: number; cacheMaxBytes?: number } = {}) {
    this.dir = dir;
    this.maxBytes = options.maxBytes ?? APP_DOCS_MAX_BYTES;
    this.cacheMaxBytes = options.cacheMaxBytes ?? APP_DOCS_CACHE_MAX_BYTES;
  }

  private cacheGet(doc: string): StoredAppDoc | null {
    const hit = this.cache.get(doc);
    if (!hit) return null;
    this.cache.delete(doc);
    this.cache.set(doc, hit);
    return hit.stored;
  }

  private cacheSet(doc: string, stored: StoredAppDoc, bytes: number): void {
    if (this.cacheMaxBytes <= 0 || bytes > this.cacheMaxBytes) return;
    this.cacheDelete(doc);
    while (this.cacheBytes + bytes > this.cacheMaxBytes && this.cache.size > 0) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cacheDelete(oldest);
    }
    this.cache.set(doc, { stored, bytes });
    this.cacheBytes += bytes;
  }

  private cacheDelete(doc: string): void {
    this.metaCache.delete(doc);
    const existing = this.cache.get(doc);
    if (!existing) return;
    this.cache.delete(doc);
    this.cacheBytes = Math.max(0, this.cacheBytes - existing.bytes);
  }

  private readMeta(doc: string): { manifest: Manifest; data?: AppDocData } | null {
    if (!ID.test(doc)) return null;
    const cached = this.cacheGet(doc);
    if (cached) {
      const hit = this.metaCache.get(doc);
      if (hit) return hit;
    }
    const hit = this.metaCache.get(doc);
    if (hit) {
      this.metaCache.delete(doc);
      this.metaCache.set(doc, hit);
      return hit;
    }
    try {
      const manifest = JSON.parse(readFileSync(this.path("doc", doc), "utf8")) as Manifest;
      if (manifest.v !== 1 || !ID.test(manifest.html) || (manifest.data !== null && !ID.test(manifest.data))) return null;
      if (manifest.source !== "html" && manifest.source !== "mcp") return null;
      if (sha256(JSON.stringify({ html: manifest.html, data: manifest.data })) !== doc) return null;
      const dataText = manifest.data ? readFileSync(this.path("data", manifest.data), "utf8") : null;
      if (dataText !== null && sha256(dataText) !== manifest.data) return null;
      const data = dataText ? JSON.parse(dataText) as AppDocData : undefined;
      const entry = data ? { manifest, data } : { manifest };
      this.metaCache.set(doc, entry);
      while (this.metaCache.size > META_CACHE_MAX) this.metaCache.delete(this.metaCache.keys().next().value!);
      return entry;
    } catch {
      return null;
    }
  }

  private cacheSize(stored: StoredAppDoc): number {
    return Buffer.byteLength(stored.html, "utf8") + (stored.data ? Buffer.byteLength(JSON.stringify(stored.data), "utf8") : 0);
  }

  private verifyOnDisk(doc: string): StoredAppDoc | null {
    if (!ID.test(doc)) return null;
    try {
      const manifest = JSON.parse(readFileSync(this.path("doc", doc), "utf8")) as Manifest;
      if (manifest.v !== 1 || !ID.test(manifest.html) || (manifest.data !== null && !ID.test(manifest.data))) return null;
      if (manifest.source !== "html" && manifest.source !== "mcp") return null;
      if (sha256(JSON.stringify({ html: manifest.html, data: manifest.data })) !== doc) return null;
      const html = readFileSync(this.path("html", manifest.html), "utf8");
      if (sha256(html) !== manifest.html) return null;
      const dataText = manifest.data ? readFileSync(this.path("data", manifest.data), "utf8") : null;
      if (dataText !== null && sha256(dataText) !== manifest.data) return null;
      const data = dataText ? JSON.parse(dataText) as AppDocData : undefined;
      return { doc, source: manifest.source, html, ...(data ? { data } : {}) };
    } catch {
      return null;
    }
  }

  private path(kind: Kind, id: string): string {
    return join(this.dir, kind, `${id}${KINDS[kind]}`);
  }

  usage(): number {
    if (this.used === null) {
      let total = 0;
      for (const kind of Object.keys(KINDS) as Kind[]) {
        for (const name of this.list(kind)) {
          try { total += statSync(join(this.dir, kind, name)).size; } catch { /* gone meanwhile */ }
        }
      }
      this.used = total;
    }
    return this.used;
  }

  private list(kind: Kind): string[] {
    try { return readdirSync(join(this.dir, kind)); } catch { return []; }
  }

  /** An existing blob's time is refreshed, so the sweep's grace covers the row about to name it. */
  private write(kind: Kind, id: string, text: string | Buffer): void {
    const target = this.path(kind, id);
    let replacedBytes = 0;
    try {
      const current = readFileSync(target);
      if (current.equals(Buffer.from(text))) {
        const now = new Date();
        utimesSync(target, now, now);
        return;
      }
      replacedBytes = current.byteLength;
      this.used = null;
    } catch { /* not there yet */ }
    const before = this.usage();
    mkdirSync(join(this.dir, kind), { recursive: true, mode: 0o700 });
    writeFileAtomic(target, text, { mode: 0o600 });
    // Windows does not support opening a directory for fsync through Node's file API.
    if (process.platform !== "win32") { syncFile(join(this.dir, kind)); syncFile(this.dir); }
    this.used = before - replacedBytes + (typeof text === "string" ? Buffer.byteLength(text) : text.byteLength);
  }

  /** A file beside a folder page's index.html, by its path in the folder; null when the document has none by that path. */
  readFile(doc: string, path: string): Buffer | null {
    const id = this.readMeta(doc)?.data?.files?.[path];
    if (!id || !ID.test(id)) return null;
    try { return readFileSync(this.path("file", id)); } catch { return null; }
  }

  /** A video this document recorded when it was shown; nothing else is ever a video of this page. */
  video(doc: string, path: string): PageVideo | null {
    const videos = this.readMeta(doc)?.data?.videos;
    return videos && Object.hasOwn(videos, path) ? videos[path]! : null;
  }

  put(input: { source: AppSource; html: string; data?: AppDocData; files?: ReadonlyArray<{ path: string; data: Buffer }> }): AppDocPut {
    const html = input.html;
    const blobs = (input.files ?? []).map((file) => ({ path: file.path, data: file.data, id: createHash("sha256").update(file.data).digest("hex") }));
    const withFiles = blobs.length ? { ...input.data, files: Object.fromEntries(blobs.map((blob) => [blob.path, blob.id])) } : input.data;
    const data = withFiles ? JSON.stringify(withFiles) : null;
    const htmlId = sha256(html);
    const dataId = data === null ? null : sha256(data);
    const manifest: Manifest = { v: 1, source: input.source, html: htmlId, data: dataId };
    const manifestText = JSON.stringify(manifest);
    const doc = sha256(JSON.stringify({ html: htmlId, data: dataId }));
    const exists = (kind: Kind, id: string | null) => {
      if (id === null) return true;
      try { statSync(this.path(kind, id)); return true; } catch { return false; }
    };
    const unique = [...new Map(blobs.map((blob) => [blob.id, blob])).values()];
    const adding = unique.reduce((sum, blob) => sum + (exists("file", blob.id) ? 0 : blob.data.byteLength), 0) +
      (exists("html", htmlId) ? 0 : Buffer.byteLength(html)) +
      (exists("data", dataId) ? 0 : Buffer.byteLength(data ?? "")) +
      (exists("doc", doc) ? 0 : Buffer.byteLength(manifestText));
    if (adding > 0 && this.usage() + adding > this.maxBytes) return { ok: false, reason: "too-large" };
    for (const blob of unique) this.write("file", blob.id, blob.data);
    this.write("html", htmlId, html);
    if (data !== null && dataId !== null) this.write("data", dataId, data);
    this.write("doc", doc, manifestText);
    this.cacheDelete(doc);
    return { ok: true, doc, bytes: Buffer.byteLength(html) };
  }

  read(doc: string): StoredAppDoc | null {
    if (!ID.test(doc)) return null;
    const cached = this.cacheGet(doc);
    if (cached) return cached;
    const stored = this.verifyOnDisk(doc);
    if (stored) this.cacheSet(doc, stored, this.cacheSize(stored));
    return stored;
  }

  sweep(referenced: Iterable<string>, now = Date.now()): number {
    const wanted = new Set([...referenced].filter((id) => ID.test(id)));
    const old = (kind: Kind, name: string) => {
      try { return now - statSync(join(this.dir, kind, name)).mtimeMs >= APP_DOCS_SWEEP_GRACE_MS; } catch { return false; }
    };
    let removed = 0;
    const remove = (kind: Kind, name: string) => {
      const file = join(this.dir, kind, name);
      try {
        const size = statSync(file).size;
        unlinkSync(file);
        removed += 1;
        if (this.used !== null) this.used = Math.max(0, this.used - size);
        if (kind === "doc") this.cacheDelete(name.slice(0, -KINDS.doc.length));
        else if (kind === "data") this.metaCache.clear();
      } catch { /* gone meanwhile */ }
    };
    const keepHtml = new Set<string>();
    const keepData = new Set<string>();
    const keepFiles = new Set<string>();
    const unreadable = new Set<string>();
    for (const id of wanted) {
      if (!this.keepBlobsOf(id, keepHtml, keepData, keepFiles)) unreadable.add(id);
    }
    const names = this.list("doc");
    for (const name of names) {
      const id = name.slice(0, -KINDS.doc.length);
      if (ID.test(id) && !old("doc", name) && !wanted.has(id)) {
        if (!this.keepBlobsOf(id, keepHtml, keepData, keepFiles)) unreadable.add(id);
      }
    }
    if (unreadable.size > 0) {
      const ids = [...unreadable];
      const preview = ids.slice(0, 5).join(", ");
      const more = ids.length > 5 ? `, +${ids.length - 5} more` : "";
      const noun = ids.length === 1 ? "unreadable doc" : "unreadable docs";
      throw new Error(`App document references are unreadable; collection stopped (${ids.length} ${noun}: ${preview}${more}).`);
    }
    for (const name of names) {
      const id = name.slice(0, -KINDS.doc.length);
      if (name.endsWith(".tmp") || !ID.test(id) || !wanted.has(id)) {
        if (old("doc", name)) remove("doc", name);
        continue;
      }
    }
    for (const [kind, keep] of [["html", keepHtml], ["data", keepData], ["file", keepFiles]] as const) {
      for (const name of this.list(kind)) {
        const id = name.slice(0, -KINDS[kind].length);
        if ((name.endsWith(".tmp") || !keep.has(id)) && old(kind, name)) remove(kind, name);
      }
    }
    return removed;
  }

  private keepBlobsOf(doc: string, html: Set<string>, data: Set<string>, files: Set<string>): boolean {
    const verified = this.verifyOnDisk(doc);
    if (!verified) {
      this.cacheDelete(doc);
      return false;
    }
    const manifest = JSON.parse(readFileSync(this.path("doc", doc), "utf8")) as Manifest;
    html.add(manifest.html);
    if (manifest.data !== null) {
      data.add(manifest.data);
      const named = (JSON.parse(readFileSync(this.path("data", manifest.data), "utf8")) as AppDocData).files ?? {};
      for (const id of Object.values(named)) if (typeof id === "string" && ID.test(id)) files.add(id);
    }
    return true;
  }
}
