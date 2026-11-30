import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { developedMiniApps, ensureMiniAppDevelopment } from "./development.ts";
import { MINI_APPS_OWNER, ensureMiniApps } from "./registry.ts";

describe("ensureMiniAppDevelopment", () => {
  it("skips corrupted receipt and bindings JSON without crashing backfill", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMiniApps(db);
      db.exec("DELETE FROM mini_app_development; DELETE FROM mini_app_recommendation_meta;");

      const now = Date.now();
      const brokenBindingsAppId = "app-corrupt-bindings";
      const intactAppId = "app-intact";
      for (const [id, slug, revision, templateVersion] of [
        [brokenBindingsAppId, "broken-bindings", 2, 2],
        [intactAppId, "intact-app", 1, 1],
      ] as const) {
        db.prepare(`
          INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
          VALUES (?, ?, ?, ?, '', 'active', ?, ?, '["bot-1"]', ?, ?)
        `).run(id, MINI_APPS_OWNER, slug, slug, revision, templateVersion, now, now);
      }

      db.prepare(`
        INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
        VALUES
          (?, 1, 'doc-same', 'broken', '', '{corrupt-prev', ?),
          (?, 2, 'doc-same', 'broken', '', '[]', ?),
          (?, 1, 'doc-intact', 'intact', '', '[]', ?)
      `).run(brokenBindingsAppId, now, brokenBindingsAppId, now, intactAppId, now);

      db.prepare(`
        INSERT INTO mini_app_receipts (actor, target, operation, request_key, content_hash, result, created_at)
        VALUES
          ('bot-1', ?, 'publish', 'rk-corrupt', 'h1', '{not-json', ?),
          ('bot-1', ?, 'publish', 'rk-v1', 'h2', ?, ?),
          ('bot-1', ?, 'publish', 'rk-v2', 'h3', ?, ?),
          ('bot-1', ?, 'publish', 'rk-intact', 'h4', ?, ?)
      `).run(
        intactAppId, now,
        brokenBindingsAppId, JSON.stringify({ id: brokenBindingsAppId, slug: "broken-bindings", revision: 1, templateVersion: 1 }), now,
        brokenBindingsAppId, JSON.stringify({ id: brokenBindingsAppId, slug: "broken-bindings", revision: 2, templateVersion: 2 }), now,
        intactAppId, JSON.stringify({ id: intactAppId, slug: "intact-app", revision: 1, templateVersion: 1 }), now,
      );

      expect(() => ensureMiniAppDevelopment(db)).not.toThrow();
      const developed = developedMiniApps(db, "bot-1");
      expect(developed.has(intactAppId)).toBe(true);
      expect(developed.has(brokenBindingsAppId)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("handles rev-2 publish with corrupt bindings without throwing when comparing against rev-1", () => {
    const db = new DatabaseSync(":memory:");
    try {
      ensureMiniApps(db);
      db.exec("DELETE FROM mini_app_development; DELETE FROM mini_app_recommendation_meta;");

      const now = Date.now();
      const appId = "app-rev2-corrupt";
      db.prepare(`
        INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at)
        VALUES (?, ?, 'rev2-corrupt', 'rev2', '', 'active', 2, 2, '["bot-2"]', ?, ?)
      `).run(appId, MINI_APPS_OWNER, now, now);

      db.prepare(`
        INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
        VALUES
          (?, 1, 'doc-same', 'rev2', '', '{corrupt-v1', ?),
          (?, 2, 'doc-same', 'rev2', '', '{corrupt-v2', ?)
      `).run(appId, now, appId, now);

      db.prepare(`
        INSERT INTO mini_app_receipts (actor, target, operation, request_key, content_hash, result, created_at)
        VALUES
          ('workspace-owner', ?, 'publish', 'rk-owner-1', 'h1', ?, ?),
          ('bot-2', ?, 'publish', 'rk-bot-2', 'h2', ?, ?)
      `).run(
        appId, JSON.stringify({ id: appId, slug: "rev2-corrupt", revision: 1, templateVersion: 1 }), now,
        appId, JSON.stringify({ id: appId, slug: "rev2-corrupt", revision: 2, templateVersion: 2 }), now,
      );

      expect(() => ensureMiniAppDevelopment(db)).not.toThrow();
      expect(developedMiniApps(db, "bot-2").size).toBe(0);
    } finally {
      db.close();
    }
  });
});
