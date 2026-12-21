import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureMiniApps, MINI_APPS_OWNER, type MiniAppActor } from "./registry.ts";
import { KnowledgeBaseVaultStore, parseFrontmatter, scanKnowledgeBaseVault } from "./knowledge-base-vault.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createStore(slug = "knowledge-base", status: "active" | "archived" = "active") {
  const vaultDir = createTempDir("omb-kb-vault-");
  const db = new DatabaseSync(":memory:");
  ensureMiniApps(db);
  const appId = "11111111-1111-4111-8111-111111111111";
  db.prepare(
    `INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
     VALUES (?, ?, ?, 'Knowledge Base', '', ?, 1, 1, '[]', 1, 1)`,
  ).run(appId, MINI_APPS_OWNER, slug, status);
  const store = new KnowledgeBaseVaultStore(vaultDir, { database: () => db });
  const owner: MiniAppActor = { writeAllowed: true, assertActive: () => {}, canBind: () => true };
  return { vaultDir, db, appId, store, owner };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("KnowledgeBaseVaultStore", () => {
  it("reads full untrucated markdown documents (>2000 chars) directly from disk", () => {
    const { vaultDir, appId, store, owner } = createStore();
    mkdirSync(join(vaultDir, "notes"), { recursive: true });
    const longParagraph = "Long markdown content ".repeat(250);
    writeFileSync(
      join(vaultDir, "notes", "long-note.md"),
      `---\ntitle: "Long Note"\ntags: [arch, cache]\npinned: 1\n---\n\n# Long Note\n\nSee [[README]].\n\n${longParagraph}\n`,
      "utf8",
    );

    const snapshot = store.snapshot(owner, appId);
    expect(snapshot.docs).toHaveLength(1);
    const doc = snapshot.docs[0]!;
    expect(doc.id).toBe("notes/long-note");
    expect(doc.folder).toBe("notes");
    expect(doc.title).toBe("Long Note");
    expect(doc.tags).toEqual(["arch", "cache"]);
    expect(doc.wikilinks).toEqual(["README"]);
    expect(doc.pinned).toBe(1);
    expect(doc.content.length).toBeGreaterThan(5000);
    expect(doc.content).toContain(longParagraph);
    expect(snapshot.meta.doc_count).toBe(1);
  });

  it("writes and deletes markdown files with frontmatter directly in the vault", () => {
    const { vaultDir, appId, store, owner } = createStore();
    const longBody = `# Direct Save\n\n${"Paragraph body text. ".repeat(300)}`;

    const afterWrite = store.writeDoc(owner, appId, {
      filePath: "reports/review.md",
      title: "Direct Save",
      tags: ["qa", "cache"],
      summary: "Full markdown write test",
      pinned: 1,
      content: longBody,
    });
    expect(afterWrite.docs).toHaveLength(1);
    expect(afterWrite.docs[0]!.content.length).toBeGreaterThan(6000);

    const onDisk = readFileSync(join(vaultDir, "reports", "review.md"), "utf8");
    expect(onDisk).toContain('title: "Direct Save"');
    expect(onDisk).toContain("pinned: 1");

    const afterDelete = store.deleteDoc(owner, appId, "reports/review.md");
    expect(afterDelete.docs).toHaveLength(0);
  });

  it("rejects path traversal, non-markdown files, bots, and unrelated mini-app slugs", () => {
    const { appId, store, owner } = createStore();
    expect(() => store.writeDoc(owner, appId, { filePath: "../escape.md", content: "bad" })).toThrow(/traverse/i);
    expect(() => store.writeDoc(owner, appId, { filePath: ".hidden/secret.md", content: "bad" })).toThrow(/traverse/i);
    expect(() => store.writeDoc(owner, appId, { filePath: "notes/script.js", content: "bad" })).toThrow(/\.md/i);

    const botActor: MiniAppActor = { botId: "bot-1", writeAllowed: true, assertActive: () => {}, canBind: () => true };
    expect(() => store.snapshot(botActor, appId)).toThrow(/owner/i);

    const other = createStore("other-app");
    expect(() => other.store.snapshot(other.owner, other.appId)).toThrow(/restricted/i);
  });

  it("returns empty snapshot when vault directory does not exist yet", () => {
    const missing = join(createTempDir("omb-kb-empty-"), "not-created-yet");
    const snap = scanKnowledgeBaseVault(missing);
    expect(snap.docs).toEqual([]);
    expect(snap.meta.doc_count).toBe(0);
  });

  it("rejects symlink leaf files and symlinked directories on write and delete", () => {
    const { vaultDir, appId, store, owner } = createStore();
    const outsideDir = createTempDir("omb-kb-outside-");
    const outsideFile = join(outsideDir, "secret.md");
    writeFileSync(outsideFile, "# Secret outside", "utf8");

    const leafLink = join(vaultDir, "linked-note.md");
    symlinkSync(outsideFile, leafLink);
    expect(() => store.writeDoc(owner, appId, { filePath: "linked-note.md", content: "overwrite" })).toThrow(/symlink/i);
    expect(() => store.deleteDoc(owner, appId, "linked-note.md")).toThrow(/symlink/i);
    expect(readFileSync(outsideFile, "utf8")).toBe("# Secret outside");
    expect(lstatSync(leafLink).isSymbolicLink()).toBe(true);

    const dirLink = join(vaultDir, "linked-dir");
    symlinkSync(outsideDir, dirLink);
    expect(() => store.writeDoc(owner, appId, { filePath: "linked-dir/new.md", content: "escape" })).toThrow(/symlink/i);
    expect(() => store.deleteDoc(owner, appId, "linked-dir/secret.md")).toThrow(/symlink/i);
    expect(existsSync(join(outsideDir, "new.md"))).toBe(false);
  });

  it("enforces MAX_DOC_BYTES across serialized frontmatter+body, bounds metadata, and leaves no temp files", () => {
    const { vaultDir, appId, store, owner } = createStore();
    const nearLimitBody = "a".repeat(2 * 1024 * 1024 - 10);
    expect(() =>
      store.writeDoc(owner, appId, {
        filePath: "too-big.md",
        title: "Oversized With Frontmatter",
        content: nearLimitBody,
      }),
    ).toThrow(/2 MB/i);
    expect(readdirSync(vaultDir)).toEqual([]);

    expect(() =>
      store.writeDoc(owner, appId, {
        filePath: "meta.md",
        title: "t".repeat(301),
        content: "ok",
      }),
    ).toThrow(/title/i);
    expect(() =>
      store.writeDoc(owner, appId, {
        filePath: "meta.md",
        tags: Array.from({ length: 51 }, (_, i) => `tag-${i}`),
        content: "ok",
      }),
    ).toThrow(/tags/i);
    expect(() =>
      store.writeDoc(owner, appId, {
        filePath: "meta.md",
        tags: ["x".repeat(65)],
        content: "ok",
      }),
    ).toThrow(/tags/i);

    store.writeDoc(owner, appId, {
      filePath: "atomic.md",
      title: "Atomic Write",
      content: "hello",
    });
    expect(readdirSync(vaultDir)).toEqual(["atomic.md"]);
  });

  it("round-trips quoted tags containing commas and JSON escapes without corruption", () => {
    const { appId, store, owner } = createStore();
    const tags = ['a,b', 'quote"tag', 'slash\\tag'];
    const snap = store.writeDoc(owner, appId, {
      filePath: "escaped-tags.md",
      title: 'Title with "quotes" and \\ slash',
      tags,
      content: "# Escaped",
    });
    expect(snap.docs).toHaveLength(1);
    expect(snap.docs[0]!.tags).toEqual(tags);
    expect(snap.docs[0]!.title).toBe('Title with "quotes" and \\ slash');

    const parsed = parseFrontmatter(
      '---\ntitle: "Hello \\"World\\""\ntags: ["alpha,beta", "two\\"words", "plain"]\n---\n\nBody\n',
    );
    expect(parsed.meta.title).toBe('Hello "World"');
    expect(parsed.meta.tags).toEqual(["alpha,beta", 'two"words', "plain"]);
  });

  it("ignores ENOENT races during scanKnowledgeBaseVault", async () => {
    vi.resetModules();
    const vaultDir = createTempDir("omb-kb-race-");
    writeFileSync(join(vaultDir, "keep.md"), "# Keep\n\nContent stays.", "utf8");
    const vanishPath = join(vaultDir, "vanish.md");
    writeFileSync(vanishPath, "# Vanish", "utf8");

    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        readFileSync: (pathArg: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) => {
          if (String(pathArg) === vanishPath) {
            const err = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
            throw err;
          }
          return actual.readFileSync(pathArg, options as never);
        },
      };
    });

    try {
      const { scanKnowledgeBaseVault: mockedScan } = await import("./knowledge-base-vault.ts");
      const snap = mockedScan(vaultDir);
      expect(snap.docs).toHaveLength(1);
      expect(snap.docs[0]!.file_path).toBe("keep.md");
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("enforces maxDepth, maxTotalBytes, and skips symlinked directories/files during scanKnowledgeBaseVault", () => {
    const vaultDir = createTempDir("omb-kb-bounds-"), outsideDir = createTempDir("omb-kb-bounds-out-");
    writeFileSync(join(outsideDir, "outside.md"), "# Escaped", "utf8");
    symlinkSync(outsideDir, join(vaultDir, "sym-dir"));
    symlinkSync(join(outsideDir, "outside.md"), join(vaultDir, "sym-file.md"));
    writeFileSync(join(vaultDir, "a.md"), `# A\n\n${"x".repeat(60)}`, "utf8");
    writeFileSync(join(vaultDir, "b.md"), `# B\n\n${"y".repeat(60)}`, "utf8");
    const deepDir = join(vaultDir, "d1", "d2", "d3");
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, "too-deep.md"), "# Deep", "utf8");
    expect(scanKnowledgeBaseVault(vaultDir, { maxDepth: 2, maxTotalBytes: 90 }).docs.map((d) => d.file_path)).toEqual(["a.md"]);
  });
});
