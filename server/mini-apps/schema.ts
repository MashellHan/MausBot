import type { DatabaseSync } from "node:sqlite";
import { MINI_APP_SHIPPED_TEMPLATE_KINDS } from "../../shared/mini-apps.ts";
import { ensureMiniAppDevelopment } from "./development.ts";

const initialized = new WeakSet<DatabaseSync>();
const shippedKindColumn = `shipped_template_kind TEXT CHECK(shipped_template_kind IN (${MINI_APP_SHIPPED_TEMPLATE_KINDS.map((kind) => `'${kind}'`).join(", ")}) OR shipped_template_kind IS NULL)`;

export function ensureMiniAppsSchema(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mini_apps (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
      revision INTEGER NOT NULL, template_version INTEGER NOT NULL, publishers TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      dashboard_kind TEXT CHECK(dashboard_kind IN ('agent-team', 'usage') OR dashboard_kind IS NULL),
      dashboard_identity TEXT CHECK(dashboard_identity IN ('agent-team', 'usage') OR dashboard_identity IS NULL),
      dashboard_html INTEGER NOT NULL DEFAULT 0 CHECK(dashboard_html IN (0, 1)),
      agent_team_detail_grant INTEGER NOT NULL DEFAULT 0 CHECK(agent_team_detail_grant IN (0, 1)),
      native_kind TEXT CHECK(native_kind = 'hongguo' OR native_kind IS NULL),
      native_identity TEXT CHECK(native_identity = 'hongguo' OR native_identity IS NULL),
      ${shippedKindColumn},
      responsible_bot_id TEXT, capabilities TEXT NOT NULL DEFAULT '[]',
      release_provenance TEXT,
      icon TEXT,
      sort_order INTEGER,
      auto_update INTEGER CHECK(auto_update IN (0, 1) OR auto_update IS NULL),
      UNIQUE(owner_id, slug)
    );
    CREATE TABLE IF NOT EXISTS mini_app_update_preferences (
      owner_id TEXT PRIMARY KEY,
      auto_update INTEGER NOT NULL DEFAULT 0 CHECK(auto_update IN (0, 1)),
      source_mode TEXT NOT NULL DEFAULT 'github' CHECK(source_mode IN ('github', 'local-hub')),
      hub_url TEXT,
      hub_token TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mini_app_versions (
      app_id TEXT NOT NULL, version INTEGER NOT NULL, doc TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL, bindings TEXT NOT NULL, created_at INTEGER NOT NULL,
      dashboard_html INTEGER NOT NULL DEFAULT 0 CHECK(dashboard_html IN (0, 1)),
      release_provenance TEXT,
      icon TEXT,
      PRIMARY KEY(app_id, version), FOREIGN KEY(app_id) REFERENCES mini_apps(id)
    );
    CREATE TABLE IF NOT EXISTS mini_app_receipts (
      actor TEXT NOT NULL, target TEXT NOT NULL, operation TEXT NOT NULL, request_key TEXT NOT NULL,
      content_hash TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(actor, target, operation, request_key)
    );
    CREATE TABLE IF NOT EXISTS mini_app_hongguo_history (
      app_id TEXT NOT NULL, series_id TEXT NOT NULL, series_title TEXT NOT NULL, cover_url TEXT,
      episode_id TEXT NOT NULL, episode_number INTEGER, episode_title TEXT NOT NULL,
      position_seconds REAL NOT NULL, duration_seconds REAL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(app_id, series_id), FOREIGN KEY(app_id) REFERENCES mini_apps(id)
    );
    CREATE TABLE IF NOT EXISTS mini_app_hongguo_preferences (
      app_id TEXT PRIMARY KEY, autoplay_next INTEGER NOT NULL CHECK(autoplay_next IN (0, 1)),
      FOREIGN KEY(app_id) REFERENCES mini_apps(id)
    );
  `);
  const columns = db.prepare("PRAGMA table_info(mini_apps)").all() as Array<{ name: string }>;
  if (!columns.some(({ name }) => name === "dashboard_kind")) {
    db.exec("ALTER TABLE mini_apps ADD COLUMN dashboard_kind TEXT CHECK(dashboard_kind IN ('agent-team', 'usage') OR dashboard_kind IS NULL)");
  }
  if (!columns.some(({ name }) => name === "dashboard_identity")) {
    db.exec("ALTER TABLE mini_apps ADD COLUMN dashboard_identity TEXT CHECK(dashboard_identity IN ('agent-team', 'usage') OR dashboard_identity IS NULL)");
    db.exec("UPDATE mini_apps SET dashboard_identity = dashboard_kind WHERE dashboard_kind IS NOT NULL");
  }
  if (!columns.some(({ name }) => name === "dashboard_html")) {
    db.exec("ALTER TABLE mini_apps ADD COLUMN dashboard_html INTEGER NOT NULL DEFAULT 0 CHECK(dashboard_html IN (0, 1))");
  }
  if (!columns.some(({ name }) => name === "agent_team_detail_grant")) {
    db.exec("SAVEPOINT mini_app_agent_team_grant");
    try {
      db.exec(`ALTER TABLE mini_apps ADD COLUMN agent_team_detail_grant INTEGER NOT NULL DEFAULT 0 CHECK(agent_team_detail_grant IN (0, 1));
        UPDATE mini_apps SET agent_team_detail_grant = 1 WHERE status = 'active' AND dashboard_kind = 'agent-team' AND dashboard_html = 1;
        RELEASE mini_app_agent_team_grant;`);
    } catch (error) {
      db.exec("ROLLBACK TO mini_app_agent_team_grant; RELEASE mini_app_agent_team_grant;");
      throw error;
    }
  }
  const versionColumns = db.prepare("PRAGMA table_info(mini_app_versions)").all() as Array<{ name: string }>;
  if (!versionColumns.some(({ name }) => name === "dashboard_html")) {
    db.exec("ALTER TABLE mini_app_versions ADD COLUMN dashboard_html INTEGER NOT NULL DEFAULT 0 CHECK(dashboard_html IN (0, 1))");
  }
  if (!columns.some(({ name }) => name === "native_kind")) {
    db.exec("ALTER TABLE mini_apps ADD COLUMN native_kind TEXT CHECK(native_kind = 'hongguo' OR native_kind IS NULL)");
  }
  if (!columns.some(({ name }) => name === "native_identity")) {
    db.exec("ALTER TABLE mini_apps ADD COLUMN native_identity TEXT CHECK(native_identity = 'hongguo' OR native_identity IS NULL)");
  }
  if (!columns.some(({ name }) => name === "shipped_template_kind")) {
    db.exec(`ALTER TABLE mini_apps ADD COLUMN ${shippedKindColumn}`);
  } else {
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'mini_apps' AND type = 'table'").get()?.sql;
    if (typeof schema === "string" && schema.includes("CHECK(shipped_template_kind IN ('bookkeeping', 'x_ai_digest', 'github_activity') OR shipped_template_kind IS NULL)")) {
      db.exec("SAVEPOINT mini_app_shipped_kind");
      try {
        db.exec(`ALTER TABLE mini_apps RENAME COLUMN shipped_template_kind TO previous_shipped_template_kind;
          ALTER TABLE mini_apps ADD COLUMN ${shippedKindColumn};
          UPDATE mini_apps SET shipped_template_kind = previous_shipped_template_kind;
          ALTER TABLE mini_apps DROP COLUMN previous_shipped_template_kind;
          RELEASE mini_app_shipped_kind;`);
      } catch (error) {
        db.exec("ROLLBACK TO mini_app_shipped_kind; RELEASE mini_app_shipped_kind;");
        throw error;
      }
    }
  }
  if (!columns.some(({ name }) => name === "responsible_bot_id")) db.exec("ALTER TABLE mini_apps ADD COLUMN responsible_bot_id TEXT");
  if (!columns.some(({ name }) => name === "capabilities")) db.exec("ALTER TABLE mini_apps ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]'");
  if (!columns.some(({ name }) => name === "release_provenance")) db.exec("ALTER TABLE mini_apps ADD COLUMN release_provenance TEXT");
  if (!columns.some(({ name }) => name === "icon")) db.exec("ALTER TABLE mini_apps ADD COLUMN icon TEXT");
  if (!columns.some(({ name }) => name === "sort_order")) db.exec("ALTER TABLE mini_apps ADD COLUMN sort_order INTEGER");
  if (!columns.some(({ name }) => name === "auto_update")) db.exec("ALTER TABLE mini_apps ADD COLUMN auto_update INTEGER CHECK(auto_update IN (0, 1) OR auto_update IS NULL)");
  if (!versionColumns.some(({ name }) => name === "release_provenance")) db.exec("ALTER TABLE mini_app_versions ADD COLUMN release_provenance TEXT");
  if (!versionColumns.some(({ name }) => name === "icon")) db.exec("ALTER TABLE mini_app_versions ADD COLUMN icon TEXT");
  const prefColumns = db.prepare("PRAGMA table_info(mini_app_update_preferences)").all() as Array<{ name: string }>;
  if (!prefColumns.some(({ name }) => name === "source_mode")) {
    db.exec("ALTER TABLE mini_app_update_preferences ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'github' CHECK(source_mode IN ('github', 'local-hub'))");
  }
  if (!prefColumns.some(({ name }) => name === "hub_url")) {
    db.exec("ALTER TABLE mini_app_update_preferences ADD COLUMN hub_url TEXT");
  }
  if (!prefColumns.some(({ name }) => name === "hub_token")) {
    db.exec("ALTER TABLE mini_app_update_preferences ADD COLUMN hub_token TEXT");
  }
  ensureMiniAppDevelopment(db);
  initialized.add(db);
}
