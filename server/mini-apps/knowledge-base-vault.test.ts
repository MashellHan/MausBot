import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ensureMiniApps, MINI_APPS_OWNER, type MiniAppActor } from "./registry.ts";
import { KnowledgeBaseVaultStore, scanKnowledgeBaseVault } from "./knowledge-base-vault.ts";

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
});
