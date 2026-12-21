// An owner-only page's files, kept in the data folder and served only behind the owner's sign-in (routes/published-pages.ts).
// Each page is written to a fresh folder and swapped in whole, so a reader never sees half an update; files and folders
// are owner-only, and only paths a page may carry are read back.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, sep } from "node:path";

import { renameWithRetry } from "../atomic.ts";
import { pageFilePath } from "../page-files.ts";
import type { PageFile } from "./bundle.ts";

const DIR_MODE = 0o700, FILE_MODE = 0o600;

export class PublishedPageFiles {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  save(pageId: string, files: readonly PageFile[]): void {
    const target = join(this.dir, pageId), staging = `${target}.${randomBytes(6).toString("hex")}.tmp`, backup = `${target}.old`;
    rmSync(staging, { recursive: true, force: true });
    try {
      mkdirSync(staging, { recursive: true, mode: DIR_MODE });
      for (const file of files) {
        const path = pageFilePath(file.path);
        if (path === null) throw new Error(`invalid page file: ${file.path}`);
        const full = join(staging, path);
        mkdirSync(dirname(full), { recursive: true, mode: DIR_MODE });
        writeFileSync(full, file.data, { mode: FILE_MODE });
      }
      if (!existsSync(join(staging, "index.html"))) throw new Error("the page has no index.html");
      this.restore(pageId);
      rmSync(backup, { recursive: true, force: true });
      if (!existsSync(target)) renameWithRetry(staging, target);
      else {
        renameWithRetry(target, backup);
        try {
          renameWithRetry(staging, target);
        } catch (error) {
          try { renameWithRetry(backup, target); } catch { /* a later read can retry recovery; the error below still names the failure */ }
          throw error;
        }
        try { rmSync(backup, { recursive: true, force: true }); } catch { /* the old files stay unserved beside the page */ }
      }
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** The bytes of one file of the page, or null for a path the page cannot hold, a link, a folder, or a missing file. */
  read(pageId: string, path: string): Buffer | null {
    const resolved = this.resolveSafeFile(pageId, path);
    if (!resolved) return null;
    try {
      return readFileSync(resolved.full);
    } catch {
      return null;
    }
  }

  /** Stat metadata and weak ETag for one file of the page without reading its bytes. */
  readMeta(pageId: string, path: string): { size: number; mtimeMs: number; etag: string } | null {
    const resolved = this.resolveSafeFile(pageId, path);
    if (!resolved) return null;
    const mtimeMs = Math.trunc(resolved.stat.mtimeMs);
    return { size: resolved.stat.size, mtimeMs, etag: `W/"${resolved.stat.size.toString(16)}-${mtimeMs.toString(16)}"` };
  }

  has(pageId: string): boolean {
    return this.resolveSafeFile(pageId, "index.html") !== null;
  }

  private resolveSafeFile(pageId: string, path: string): { full: string; stat: Stats } | null {
    if (!pageId || pageId === "." || pageId === ".." || /[\\/\0]/.test(pageId)) return null;
    const file = pageFilePath(path);
    if (file === null) return null;
    try {
      this.restore(pageId);
      const realRoot = realpathSync(this.dir);
      const segments = [pageId, ...file.split("/")];
      let current = realRoot;
      let stat: Stats | null = null;
      for (let i = 0; i < segments.length; i++) {
        current = join(current, segments[i]!);
        const st = lstatSync(current);
        if (st.isSymbolicLink() || (i < segments.length - 1 ? !st.isDirectory() : !st.isFile())) return null;
        if (i === segments.length - 1) stat = st;
      }
      const full = realpathSync(current);
      return stat && full.startsWith(`${realRoot}${sep}`) ? { full, stat } : null;
    } catch { return null; }
  }

  remove(pageId: string): void {
    const target = join(this.dir, pageId);
    rmSync(`${target}.old`, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }

  private restore(pageId: string): void {
    const target = join(this.dir, pageId), backup = `${target}.old`;
    // A save that stopped between the two renames left the complete page under the backup name.
    if (!existsSync(target) && existsSync(backup)) renameWithRetry(backup, target);
  }
}
