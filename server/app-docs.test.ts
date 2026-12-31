import { mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { APP_DOCS_SWEEP_GRACE_MS, AppDocs } from "./app-docs.ts";

const fresh = () => join(mkdtempSync(join(tmpdir(), "omb-app-docs-")), "app-docs");
const files = (dir: string, kind: string) => { try { return readdirSync(join(dir, kind)); } catch { return []; } };
const age = (dir: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  for (const kind of ["html", "data", "doc", "file"]) for (const name of files(dir, kind)) utimesSync(join(dir, kind, name), then, then);
};

describe("AppDocs", () => {
  it("stores a page and reads it back, by a content id", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const put = docs.put({ source: "html", html: "<p>héllo</p>" });
    expect(put).toEqual({ ok: true, doc: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: Buffer.byteLength("<p>héllo</p>") });
    if (!put.ok) throw new Error("not stored");
    expect(docs.read(put.doc)).toEqual({ doc: put.doc, source: "html", html: "<p>héllo</p>" });
    // Windows has no POSIX mode bits (every file reads 0o666 there).
    if (process.platform !== "win32") expect(statSync(join(dir, "html", files(dir, "html")[0]!)).mode & 0o777).toBe(0o600);
  });

  it("keeps one copy of a template across calls, and one document per distinct row", () => {
    const docs = new AppDocs(fresh());
    const template = "<html><body>view</body></html>";
    const a = docs.put({ source: "mcp", html: template, data: { toolInput: { n: 1 }, tool: { name: "t" } } });
    const b = docs.put({ source: "mcp", html: template, data: { toolInput: { n: 2 }, tool: { name: "t" } } });
    const again = docs.put({ source: "mcp", html: template, data: { toolInput: { n: 1 }, tool: { name: "t" } } });
    if (!a.ok || !b.ok || !again.ok) throw new Error("not stored");
    expect(a.doc).not.toBe(b.doc);
    expect(again.doc).toBe(a.doc);
    const dir = (docs as unknown as { dir: string }).dir;
    expect(files(dir, "html")).toHaveLength(1);
    expect(files(dir, "data")).toHaveLength(2);
    expect(docs.read(b.doc)?.data).toEqual({ toolInput: { n: 2 }, tool: { name: "t" } });
  });

  it("refuses a new document past the ceiling and writes nothing, but still serves what it holds", () => {
    const dir = fresh();
    const docs = new AppDocs(dir, { maxBytes: 600 });
    const first = docs.put({ source: "html", html: "a".repeat(300) });
    expect(first.ok).toBe(true);
    expect(docs.put({ source: "html", html: "b".repeat(300) })).toEqual({ ok: false, reason: "too-large" });
    expect(files(dir, "html")).toHaveLength(1);
    expect(docs.put({ source: "html", html: "a".repeat(300) })).toEqual(first);
    expect(new AppDocs(dir, { maxBytes: 600 }).put({ source: "html", html: "c".repeat(300) }).ok).toBe(false);
  });

  it("reads only well-formed ids", () => {
    const docs = new AppDocs(fresh());
    for (const id of ["", "../etc/passwd", "a".repeat(63), "A".repeat(64), `${"a".repeat(64)}/../x`]) expect(docs.read(id), id).toBeNull();
    expect(docs.read("a".repeat(64))).toBeNull();
  });

  it("repairs a corrupt content blob without counting the replacement twice", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const input = { source: "html" as const, html: "<p>retained template</p>" };
    const stored = docs.put(input);
    if (!stored.ok) throw new Error("not stored");
    const before = docs.usage();
    writeFileSync(join(dir, "html", files(dir, "html")[0]!), "corrupt");
    expect(docs.read(stored.doc)).toBeNull();
    expect(docs.put(input)).toEqual(stored);
    expect(docs.read(stored.doc)?.html).toBe(input.html);
    expect(docs.usage()).toBe(before);
  });

  it("sweeps what no row names, keeps what one does, and never touches a file younger than the grace", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const kept = docs.put({ source: "mcp", html: "<p>shared</p>", data: { tool: { name: "kept" } } });
    const dropped = docs.put({ source: "mcp", html: "<p>shared</p>", data: { tool: { name: "dropped" } } });
    const alone = docs.put({ source: "html", html: "<p>alone</p>" });
    if (!kept.ok || !dropped.ok || !alone.ok) throw new Error("not stored");
    expect(docs.sweep([])).toBe(0);
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);
    const before = docs.usage();
    expect(docs.sweep([kept.doc, "not-an-id"])).toBe(4); // two manifests, one data blob, one html blob
    expect(docs.read(kept.doc)?.html).toBe("<p>shared</p>");
    expect(docs.read(dropped.doc)).toBeNull();
    expect(docs.read(alone.doc)).toBeNull();
    expect(files(dir, "html")).toHaveLength(1);
    expect(docs.usage()).toBeLessThan(before);
    // Storing an old blob again refreshes it, so a sweep between the put and its row cannot take it.
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);
    const reput = docs.put({ source: "mcp", html: "<p>shared</p>", data: { tool: { name: "dropped" } } });
    if (!reput.ok) throw new Error("not stored");
    expect(docs.sweep([])).toBe(2); // only the other document's manifest and data are old now
    expect(docs.read(reput.doc)?.html).toBe("<p>shared</p>");
  });

  it("keeps a folder page's files once each, reads them by path, and sweeps them with the last document that names them", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const shared = { path: "data.parquet", data: Buffer.from("PAR1") };
    const first = docs.put({ source: "html", html: "<h1>v1</h1>", data: { folder: "/w/dash" }, files: [shared, { path: "app.js", data: Buffer.from("a()") }] });
    const second = docs.put({ source: "html", html: "<h1>v2</h1>", data: { folder: "/w/dash" }, files: [shared, { path: "app.js", data: Buffer.from("b()") }] });
    if (!first.ok || !second.ok) throw new Error("not stored");
    expect(files(dir, "file")).toHaveLength(3);
    expect(docs.readFile(first.doc, "app.js")?.toString()).toBe("a()");
    expect(docs.readFile(second.doc, "data.parquet")?.toString()).toBe("PAR1");
    expect(docs.readFile(second.doc, "../app.js")).toBeNull();
    expect(docs.readFile(second.doc, "index.html")).toBeNull();
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);
    docs.sweep([second.doc]);
    expect(files(dir, "file")).toHaveLength(2);
    expect(docs.readFile(second.doc, "app.js")?.toString()).toBe("b()");
    docs.sweep([]);
    expect(files(dir, "file")).toEqual([]);
    expect(docs.readFile(second.doc, "app.js")).toBeNull();
  });

  it("caches manifest metadata across readFile calls and invalidates on sweep", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const put = docs.put({
      source: "html",
      html: "<h1>heavy</h1>",
      data: { folder: "/w/dash", videos: { "clip.mp4": { file: "/w/dash/clip.mp4", bytes: 42, dev: "1", ino: "2", mtimeNs: "3" } } },
      files: [{ path: "a.js", data: Buffer.from("a") }, { path: "b.js", data: Buffer.from("b") }],
    });
    if (!put.ok) throw new Error("not stored");
    expect(docs.readFile(put.doc, "a.js")?.toString()).toBe("a");
    expect(docs.readFile(put.doc, "b.js")?.toString()).toBe("b");
    expect(docs.video(put.doc, "clip.mp4")?.bytes).toBe(42);
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);
    docs.sweep([]);
    expect(docs.readFile(put.doc, "a.js")).toBeNull();
    expect(docs.video(put.doc, "clip.mp4")).toBeNull();
  });

  it("caches verified reads in memory with byte-bounded LRU eviction and invalidates on sweep", () => {
    const dir = fresh();
    const docs = new AppDocs(dir, { cacheMaxBytes: 500 });
    const a = docs.put({ source: "html", html: "a".repeat(240) });
    const b = docs.put({ source: "html", html: "b".repeat(240) });
    const c = docs.put({ source: "html", html: "c".repeat(240) });
    if (!a.ok || !b.ok || !c.ok) throw new Error("not stored");
    expect(docs.read(a.doc)?.html).toBe("a".repeat(240));
    expect(docs.read(b.doc)?.html).toBe("b".repeat(240));
    // Re-read a to refresh its LRU position before c evicts b.
    expect(docs.read(a.doc)?.html).toBe("a".repeat(240));
    expect(docs.read(c.doc)?.html).toBe("c".repeat(240));
    // Corrupting a on disk while cached still returns the verified cached copy; b was evicted so corruption is detected.
    const aManifest = JSON.parse(readFileSync(join(dir, "doc", `${a.doc}.json`), "utf8")) as { html: string };
    const bManifest = JSON.parse(readFileSync(join(dir, "doc", `${b.doc}.json`), "utf8")) as { html: string };
    writeFileSync(join(dir, "html", `${aManifest.html}.html`), "tampered-a");
    writeFileSync(join(dir, "html", `${bManifest.html}.html`), "tampered-b");
    expect(docs.read(a.doc)?.html).toBe("a".repeat(240));
    expect(docs.read(b.doc)).toBeNull();
    // Sweeping unreferenced c removes it from both disk and memory cache.
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);
    expect(docs.sweep([])).toBeGreaterThan(0);
    expect(docs.read(c.doc)).toBeNull();
  });

  it("stops sweep fail-closed with diagnostic doc ID for a single unreadable reference without deleting orphans", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const orphan = docs.put({ source: "html", html: "<p>orphan</p>", data: { tool: { name: "orphan" } } });
    if (!orphan.ok) throw new Error("not stored");
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);

    const missingId = "1".repeat(64);
    expect(() => docs.sweep([missingId])).toThrowError(
      `App document references are unreadable; collection stopped (1 unreadable doc: ${missingId}).`,
    );
    // Fail-closed: the aged orphan manifest and blobs must remain untouched.
    expect(docs.read(orphan.doc)?.html).toBe("<p>orphan</p>");
    expect(files(dir, "doc")).toHaveLength(1);
    expect(files(dir, "html")).toHaveLength(1);
    expect(files(dir, "data")).toHaveLength(1);
  });

  it("collects all unreadable referenced and unaged disk docs, evicts their caches, and reports count and preview IDs", () => {
    const dir = fresh();
    const docs = new AppDocs(dir);
    const orphan = docs.put({ source: "html", html: "<p>old-orphan</p>" });
    const cachedCorrupt = docs.put({ source: "html", html: "<p>will-corrupt-1</p>" });
    const cachedCorrupt2 = docs.put({ source: "html", html: "<p>will-corrupt-2</p>" });
    if (!orphan.ok || !cachedCorrupt.ok || !cachedCorrupt2.ok) throw new Error("not stored");
    // Prime memory cache for both docs that will become unreadable on disk.
    expect(docs.read(cachedCorrupt.doc)?.html).toBe("<p>will-corrupt-1</p>");
    expect(docs.read(cachedCorrupt2.doc)?.html).toBe("<p>will-corrupt-2</p>");
    age(dir, APP_DOCS_SWEEP_GRACE_MS + 1_000);

    // Corrupt a referenced doc and an unaged disk doc, plus add 4 missing referenced IDs (6 unreadable total).
    const c1Manifest = JSON.parse(readFileSync(join(dir, "doc", `${cachedCorrupt.doc}.json`), "utf8")) as { html: string };
    const c2Manifest = JSON.parse(readFileSync(join(dir, "doc", `${cachedCorrupt2.doc}.json`), "utf8")) as { html: string };
    writeFileSync(join(dir, "html", `${c1Manifest.html}.html`), "tampered-1");
    writeFileSync(join(dir, "html", `${c2Manifest.html}.html`), "tampered-2");
    // Keep cachedCorrupt2 unaged on disk (not in referenced) so the unaged disk scan also detects it.
    const now = new Date();
    utimesSync(join(dir, "doc", `${cachedCorrupt2.doc}.json`), now, now);

    const missing = ["2".repeat(64), "3".repeat(64), "4".repeat(64), "5".repeat(64)];
    const expectedIds = [cachedCorrupt.doc, ...missing, cachedCorrupt2.doc];
    expect(() => docs.sweep([cachedCorrupt.doc, ...missing, cachedCorrupt.doc])).toThrowError(
      `App document references are unreadable; collection stopped (6 unreadable docs: ${expectedIds.slice(0, 5).join(", ")}, +1 more).`,
    );

    // Both unreadable docs must have been evicted from the in-memory cache.
    expect(docs.read(cachedCorrupt.doc)).toBeNull();
    expect(docs.read(cachedCorrupt2.doc)).toBeNull();
    // Fail-closed: aged orphan doc and its HTML blob remain intact.
    expect(docs.read(orphan.doc)?.html).toBe("<p>old-orphan</p>");
  });
});
