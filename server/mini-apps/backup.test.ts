import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MINI_APP_SNAPSHOT_FILE, verifyMiniAppDataFiles, verifyMiniAppSnapshot } from "./backup.ts";
import { MINI_APPS_OWNER, ensureMiniApps } from "./registry.ts";

const dirs: string[] = [];

function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-mini-app-backup-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("mini-apps backup verification", () => {
  it("throws structured errors when snapshot manifest JSON is malformed", async () => {
    const dir = tempDataDir();
    const db = new DatabaseSync(join(dir, "messages.db"));
    try {
      ensureMiniApps(db);
    } finally {
      db.close();
    }
    writeFileSync(join(dir, MINI_APP_SNAPSHOT_FILE), "{corrupt-manifest");

    expect(() => verifyMiniAppSnapshot(dir)).toThrow("Invalid Mini App Data snapshot manifest.");
    await expect(verifyMiniAppDataFiles(dir)).rejects.toThrow("Invalid Mini App Data snapshot manifest.");
  });

  it("throws structured errors when version bindings JSON is malformed", () => {
    const dir = tempDataDir();
    mkdirSync(join(dir, "app-docs", "doc"), { recursive: true });
    writeFileSync(
      join(dir, "app-docs", "doc", "doc-1.json"),
      JSON.stringify({ v: 1, source: "html", html: "<p>Test</p>" }),
    );
    const db = new DatabaseSync(join(dir, "messages.db"));
    try {
      ensureMiniApps(db);
      const now = Date.now();
      db.prepare(`
        INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
        VALUES ('app-1', ?, 'app-1', 'App 1', '', 'active', 1, 1, '[]', ?, ?)
      `).run(MINI_APPS_OWNER, now, now);
      db.prepare(`
        INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
        VALUES ('app-1', 1, 'doc-1', 'App 1', '', '{broken-bindings', ?)
      `).run(now);
    } finally {
      db.close();
    }

    expect(() => verifyMiniAppSnapshot(dir)).toThrow("A Mini App template is missing or corrupt.");
  });
});
