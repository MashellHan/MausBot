import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import { MiniAppActionBridge } from "./actions.ts";
import { MINI_APPS_OWNER, MiniApps, ensureMiniApps, type MiniAppActor } from "./registry.ts";
import { AppDocs } from "../app-docs.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function setupFixture() {
  const db = new DatabaseSync(":memory:");
  ensureMiniApps(db);
  const now = Date.now();
  const appId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const datasetId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const bindings: MiniAppDataBinding[] = [{
    id: "expenses",
    datasetId,
    source: { schema: "main", table: "expenses" },
    fields: {
      expenseId: { column: "id", sourceType: "VARCHAR", as: "text" },
      amount: { column: "amount", sourceType: "DOUBLE", as: "decimal", scale: 2 },
      note: { column: "note", sourceType: "VARCHAR", as: "text" },
      resolved: { column: "resolved", sourceType: "BOOLEAN", as: "text" },
    },
    queries: {},
  }];
  db.prepare(`
    INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, responsible_bot_id, capabilities, created_at, updated_at)
    VALUES (?, ?, 'bookkeeping', 'Bookkeeping', 'desc', 'active', 4, 1, '[]', 'bot-finance', ?, ?, ?)
  `).run(
    appId,
    MINI_APPS_OWNER,
    JSON.stringify(["action:routine-run", "action:bot-task", "action:dataset-append", "action:dataset-write:expenses"]),
    now,
    now,
  );
  db.prepare(`
    INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
    VALUES (?, 1, 'sha256:doc', 'Bookkeeping', 'desc', ?, ?)
  `).run(appId, JSON.stringify(bindings), now);

  const noCapAppId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  db.prepare(`
    INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, capabilities, created_at, updated_at)
    VALUES (?, ?, 'viewer', 'Viewer', 'desc', 'active', 1, 1, '[]', '[]', ?, ?)
  `).run(noCapAppId, MINI_APPS_OWNER, now, now);

  const fallbackBotAppId = "dddddddd-dddd-4ddd-8ddd-222222222222";
  db.prepare(`
    INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, responsible_bot_id, capabilities, created_at, updated_at)
    VALUES (?, ?, 'work-threads-tracker', 'Work messages', 'desc', 'active', 1, 1, '["bot-publisher"]', NULL, '[]', ?, ?)
  `).run(fallbackBotAppId, MINI_APPS_OWNER, now, now);
  db.prepare(`
    INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
    VALUES (?, 1, 'sha256:doc', 'Work messages', 'desc', ?, ?)
  `).run(fallbackBotAppId, JSON.stringify(bindings), now);

  const runRoutine = vi.fn(async ({ responsibleBotId, routineId }: { responsibleBotId: string | null; routineId: string }) => ({
    started: true,
    routineId,
    botId: responsibleBotId,
  }));
  const sendBotMessage = vi.fn(async ({ appTitle, responsibleBotId, prompt }: { appTitle: string; responsibleBotId: string; prompt: string }) => ({
    appTitle, botId: responsibleBotId, queued: true, length: prompt.length,
  }));
  const appendRecord = vi.fn(async ({ datasetId: ds, schema, table }: { datasetId: string; schema: string; table: string }) => ({
    datasetId: ds, schema, table, affectedRows: 1, revision: 9,
  }));
  const updateRecord = vi.fn(async ({ datasetId: ds, schema, table, maxAffected }: { datasetId: string; schema: string; table: string; maxAffected: number }) => ({
    datasetId: ds, schema, table, affectedRows: 1, maxAffected, revision: 10,
  }));
  const deleteRecord = vi.fn(async ({ datasetId: ds, schema, table, maxAffected }: { datasetId: string; schema: string; table: string; maxAffected: number }) => ({
    datasetId: ds, schema, table, affectedRows: 1, maxAffected, revision: 11,
  }));

  const bridge = new MiniAppActionBridge(
    { database: () => db, write: (fn) => fn(db) },
    { runRoutine, sendBotMessage, appendRecord, updateRecord, deleteRecord },
  );
  const owner: MiniAppActor = { writeAllowed: true, assertActive: () => {}, canBind: () => true };
  const bot: MiniAppActor = { botId: "bot-finance", writeAllowed: true, assertActive: () => {}, canBind: () => true };
  return { bridge, owner, bot, appId, noCapAppId, fallbackBotAppId, datasetId, runRoutine, sendBotMessage, appendRecord, updateRecord, deleteRecord };
}

describe("MiniAppActionBridge", () => {
  it("executes bound actions and replays duplicate requestKeys idempotently", async () => {
    const { bridge, owner, appId, runRoutine } = setupFixture();
    const first = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-routine-001",
      action: { kind: "run-routine", routineId: "rt-daily" },
    });
    expect(first).toMatchObject({ appId, revision: 4, kind: "run-routine", replayed: false, detail: { started: true, routineId: "rt-daily", botId: "bot-finance" } });
    expect(runRoutine).toHaveBeenCalledTimes(1);

    const replay = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-routine-001",
      action: { kind: "run-routine", routineId: "rt-daily" },
    });
    expect(replay.replayed).toBe(true);
    expect(runRoutine).toHaveBeenCalledTimes(1);

    await expect(bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-routine-001",
      action: { kind: "run-routine", routineId: "rt-other" },
    })).rejects.toThrow(/different action payload/);
  });

  it("enforces owner-only, responsibleBotId/publishers fallback, and bound table/column validation with zero manual capability gates", async () => {
    const { bridge, owner, bot, appId, noCapAppId, fallbackBotAppId, datasetId, sendBotMessage, appendRecord, updateRecord, deleteRecord, runRoutine } = setupFixture();

    await expect(bridge.invoke(bot, appId, {
      expectedRevision: 4,
      requestKey: "req-bot-1",
      action: { kind: "run-routine", routineId: "rt-1" },
    })).rejects.toThrow(/Only the local workspace owner/);

    await expect(bridge.invoke(owner, noCapAppId, {
      expectedRevision: 1,
      requestKey: "req-nobot-msg",
      action: { kind: "send-bot-message", prompt: "hello" },
    })).rejects.toMatchObject({ status: 403, code: "missing_responsible_bot" });

    await expect(bridge.invoke(owner, noCapAppId, {
      expectedRevision: 1,
      requestKey: "req-nobot-routine",
      action: { kind: "run-routine", routineId: "rt-1" },
    })).rejects.toMatchObject({ status: 403, code: "missing_responsible_bot" });

    // Local app with capabilities='[]' and responsible_bot_id=NULL resolves publishers[0] and allows bound dataset/bot/routine actions immediately.
    await expect(bridge.invoke(owner, fallbackBotAppId, {
      expectedRevision: 1,
      requestKey: "req-fallback-update",
      action: { kind: "update-record", table: "expenses", where: { id: "1" }, set: { resolved: true } },
    })).resolves.toMatchObject({ detail: { datasetId, table: "expenses", affectedRows: 1 } });
    await expect(bridge.invoke(owner, fallbackBotAppId, {
      expectedRevision: 1,
      requestKey: "req-fallback-msg",
      action: { kind: "send-bot-message", prompt: "hello from tracker" },
    })).resolves.toMatchObject({ detail: { botId: "bot-publisher", queued: true } });
    await expect(bridge.invoke(owner, fallbackBotAppId, {
      expectedRevision: 1,
      requestKey: "req-fallback-routine",
      action: { kind: "run-routine", routineId: "rt-fallback" },
    })).resolves.toMatchObject({ detail: { routineId: "rt-fallback", botId: "bot-publisher" } });
    expect(runRoutine).toHaveBeenCalledWith({ appId: fallbackBotAppId, responsibleBotId: "bot-publisher", routineId: "rt-fallback" });

    await expect(bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-unbound-1",
      action: { kind: "append-record", bindingDatasetId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", table: "expenses", row: { amount: 12 } },
    })).rejects.toMatchObject({ status: 403, code: "dataset_not_bound" });

    await expect(bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-unbound-table",
      action: { kind: "update-record", table: "other_table", where: { id: "1" }, set: { resolved: true } },
    })).rejects.toMatchObject({ status: 403, code: "dataset_not_bound" });

    await expect(bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-undeclared-col",
      action: { kind: "update-record", bindingId: "expenses", table: "expenses", where: { secret_col: "1" }, set: { resolved: true } },
    })).rejects.toThrow(/not declared in the Mini App binding/);

    await expect(bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-max-range",
      action: { kind: "delete-record", table: "expenses", where: { id: "1" }, maxAffected: 25 },
    })).rejects.toMatchObject({ status: 400, code: "invalid_action_request" });

    const msgRes = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-msg-1",
      action: { kind: "send-bot-message", prompt: "Summarize today's expenses" },
    });
    expect(msgRes.detail).toMatchObject({ appTitle: "Bookkeeping", botId: "bot-finance", queued: true });
    expect(sendBotMessage).toHaveBeenCalledTimes(2);

    // UUID-less table-only resolution
    const appendRes = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-append-1",
      action: { kind: "append-record", table: "expenses", row: { amount: 42.5, note: "coffee" } },
    });
    expect(appendRes.detail).toMatchObject({ datasetId, schema: "main", table: "expenses", affectedRows: 1, revision: 9 });
    expect(appendRecord).toHaveBeenCalledTimes(1);

    // bindingId resolution (also resolves alias expenseId -> physical id)
    const updateRes = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-update-1",
      action: { kind: "update-record", bindingId: "expenses", table: "expenses", where: { expenseId: "exp-1" }, set: { resolved: true } },
    });
    expect(updateRes.detail).toMatchObject({ datasetId, schema: "main", table: "expenses", affectedRows: 1, maxAffected: 1, revision: 10 });
    expect(updateRecord).toHaveBeenCalledWith({
      appId,
      datasetId,
      schema: "main",
      table: "expenses",
      where: { id: "exp-1" },
      set: { resolved: true },
      maxAffected: 1,
    });

    const deleteRes = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-delete-1",
      action: { kind: "delete-record", bindingDatasetId: datasetId, table: "expenses", where: { id: "exp-2" }, maxAffected: 3 },
    });
    expect(deleteRes.detail).toMatchObject({ datasetId, schema: "main", table: "expenses", affectedRows: 1, maxAffected: 3, revision: 11 });
    expect(deleteRecord).toHaveBeenCalledTimes(1);

    // Missing handler reports stable 503 action_unavailable error code.
    const dbOnly = new DatabaseSync(":memory:");
    ensureMiniApps(dbOnly);
    dbOnly.prepare(`
      INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, responsible_bot_id, capabilities, created_at, updated_at)
      VALUES (?, ?, 'bare', 'Bare', 'desc', 'active', 1, 1, '[]', 'bot-finance', '["action:routine-run"]', ?, ?)
    `).run(appId, MINI_APPS_OWNER, Date.now(), Date.now());
    const unconfiguredBridge = new MiniAppActionBridge({ database: () => dbOnly, write: (fn) => fn(dbOnly) }, {});
    await expect(unconfiguredBridge.invoke(owner, appId, {
      expectedRevision: 1,
      requestKey: "req-unavail",
      action: { kind: "run-routine", routineId: "rt-1" },
    })).rejects.toMatchObject({ status: 503, code: "action_unavailable" });

    // Multiple bindings targeting same table without bindingId/bindingDatasetId rejects with 400 ambiguous_binding.
    const dupDatasetId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const dupBindings: MiniAppDataBinding[] = [
      { id: "first", datasetId, source: { schema: "main", table: "expenses" }, fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" } }, queries: {} },
      { id: "second", datasetId: dupDatasetId, source: { schema: "main", table: "expenses" }, fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" } }, queries: {} },
    ];
    dbOnly.prepare("UPDATE mini_apps SET capabilities = '[\"action:dataset-write:expenses\"]' WHERE id = ?").run(appId);
    dbOnly.prepare("INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at) VALUES (?, 1, 'sha256:doc', 'Bare', 'desc', ?, ?)").run(appId, JSON.stringify(dupBindings), Date.now());
    const dupBridge = new MiniAppActionBridge({ database: () => dbOnly, write: (fn) => fn(dbOnly) }, { updateRecord });
    await expect(dupBridge.invoke(owner, appId, {
      expectedRevision: 1,
      requestKey: "req-ambig",
      action: { kind: "update-record", table: "expenses", where: { id: "1" }, set: { id: "2" } },
    })).rejects.toMatchObject({ status: 400, code: "ambiguous_binding" });
    await expect(dupBridge.invoke(owner, appId, {
      expectedRevision: 1,
      requestKey: "req-by-binding-id",
      action: { kind: "update-record", bindingId: "second", table: "expenses", where: { id: "1" }, set: { id: "2" } },
    })).resolves.toMatchObject({ detail: { datasetId: dupDatasetId, table: "expenses" } });
  });

  it("executes update/delete/append immediately on historical custom apps with empty capabilities while blocking unbound writes", async () => {
    const db = new DatabaseSync(":memory:");
    const tempDir = mkdtempSync(join(tmpdir(), "omb-actions-legacy-"));
    try {
      db.exec(`CREATE TABLE mini_apps (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL,
        template_version INTEGER NOT NULL, publishers TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, dashboard_kind TEXT, dashboard_identity TEXT,
        dashboard_html INTEGER NOT NULL DEFAULT 0, agent_team_detail_grant INTEGER NOT NULL DEFAULT 0,
        native_kind TEXT, native_identity TEXT, shipped_template_kind TEXT,
        responsible_bot_id TEXT, capabilities TEXT NOT NULL DEFAULT '[]',
        release_provenance TEXT, icon TEXT, sort_order INTEGER,
        UNIQUE(owner_id, slug)
      );
      CREATE TABLE mini_app_versions (
        app_id TEXT NOT NULL, version INTEGER NOT NULL, doc TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL, bindings TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(app_id, version)
      );`);
      const legacyAppId = "dddddddd-dddd-4ddd-8ddd-111111111111";
      const dsId = "bbbbbbbb-bbbb-4bbb-8bbb-222222222222";
      const bindings: MiniAppDataBinding[] = [{
        id: "work",
        datasetId: dsId,
        source: { schema: "main", table: "work_threads" },
        fields: {
          threadKey: { column: "thread_key", sourceType: "VARCHAR", as: "text" },
          triageState: { column: "triage_state", sourceType: "VARCHAR", as: "text" },
        },
        queries: {},
      }];
      db.prepare(`INSERT INTO mini_apps
        (id, owner_id, slug, title, description, status, revision, template_version, publishers, created_at, updated_at, responsible_bot_id, capabilities)
        VALUES (?, ?, 'work-threads-tracker', 'Work messages', 'desc', 'active', 1, 1, '["bot-sec"]', 1, 1, NULL, '[]')`)
        .run(legacyAppId, MINI_APPS_OWNER);
      db.prepare("INSERT INTO mini_app_versions VALUES (?, 1, 'doc-1', 'Work messages', 'desc', ?, 1)")
        .run(legacyAppId, JSON.stringify(bindings));

      const apps = new MiniApps({
        docs: new AppDocs(tempDir),
        data: { validateBinding: async () => undefined, readNamed: async () => ({ columns: [], rows: [], revision: 1 }), listDatasets: async () => [] },
        validPublisher: (id) => id === "bot-sec",
        access: { database: () => db, write: (fn) => fn(db) },
      });
      apps.initialize();

      const updateRecord = vi.fn(async ({ table, where, set }: { table: string; where: Record<string, unknown>; set: Record<string, unknown> }) => ({
        table, where, set, affectedRows: 1, dataRevision: 2, revision: 2,
      }));
      const deleteRecord = vi.fn(async ({ table, where }: { table: string; where: Record<string, unknown> }) => ({
        table, where, affectedRows: 1, dataRevision: 3, revision: 3,
      }));
      const bridge = new MiniAppActionBridge({ database: () => db, write: (fn) => fn(db) }, { updateRecord, deleteRecord });
      const ownerActor: MiniAppActor = { writeAllowed: true, assertActive: () => undefined, canBind: () => true };

      const res = await bridge.invoke(ownerActor, legacyAppId, {
        expectedRevision: 1,
        requestKey: "resolve-item-1",
        action: { kind: "update-record", bindingId: "work", table: "work_threads", where: { threadKey: "t1" }, set: { triageState: "resolved" } },
      });
      expect(res.detail).toMatchObject({ table: "work_threads", affectedRows: 1, where: { thread_key: "t1" }, set: { triage_state: "resolved" } });

      const del = await bridge.invoke(ownerActor, legacyAppId, {
        expectedRevision: 1,
        requestKey: "delete-item-1",
        action: { kind: "delete-record", table: "work_threads", where: { threadKey: "t1" } },
      });
      expect(del.detail).toMatchObject({ table: "work_threads", affectedRows: 1, where: { thread_key: "t1" } });

      await expect(bridge.invoke(ownerActor, legacyAppId, {
        expectedRevision: 1,
        requestKey: "unbound-write",
        action: { kind: "update-record", table: "secrets", where: { threadKey: "t1" }, set: { triageState: "resolved" } },
      })).rejects.toMatchObject({ status: 403, code: "dataset_not_bound" });
    } finally {
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects corrupted action receipts and corrupted stored bindings with structured errors", async () => {
    const corruptBridgeDb = new DatabaseSync(":memory:");
    try {
      ensureMiniApps(corruptBridgeDb);
      const now = Date.now();
      const appId = "eeeeeeee-eeee-4eee-8eee-111111111111";
      const datasetId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const bindings: MiniAppDataBinding[] = [{
        id: "expenses",
        datasetId,
        source: { schema: "main", table: "expenses" },
        fields: { id: { column: "id", sourceType: "VARCHAR", as: "text" } },
        queries: {},
      }];
      corruptBridgeDb.prepare(`
        INSERT INTO mini_apps (id, owner_id, slug, title, description, status, revision, template_version, publishers, responsible_bot_id, capabilities, created_at, updated_at)
        VALUES (?, ?, 'bookkeeping', 'Bookkeeping', 'desc', 'active', 1, 1, '{corrupt-publishers', 'bot-finance', '[]', ?, ?)
      `).run(appId, MINI_APPS_OWNER, now, now);
      corruptBridgeDb.prepare(`
        INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
        VALUES (?, 1, 'sha256:doc', 'Bookkeeping', 'desc', ?, ?)
      `).run(appId, JSON.stringify(bindings), now);

      const isolatedBridge = new MiniAppActionBridge(
        { database: () => corruptBridgeDb, write: (fn) => fn(corruptBridgeDb) },
        { runRoutine: async () => ({ started: true }), updateRecord: async () => ({ affectedRows: 1 }) },
      );
      const ownerActor: MiniAppActor = { writeAllowed: true, assertActive: () => {}, canBind: () => true };

      const first = await isolatedBridge.invoke(ownerActor, appId, {
        expectedRevision: 1,
        requestKey: "req-corrupt-1",
        action: { kind: "run-routine", routineId: "rt-1" },
      });
      expect(first.replayed).toBe(false);
      corruptBridgeDb.prepare("UPDATE mini_app_receipts SET result = ? WHERE request_key = ?")
        .run("{broken-json", "req-corrupt-1");

      await expect(isolatedBridge.invoke(ownerActor, appId, {
        expectedRevision: 1,
        requestKey: "req-corrupt-1",
        action: { kind: "run-routine", routineId: "rt-1" },
      })).rejects.toMatchObject({ status: 500, code: "corrupt_action_receipt" });

      corruptBridgeDb.prepare("UPDATE mini_app_versions SET bindings = ? WHERE app_id = ? AND version = 1")
        .run("{corrupt-bindings", appId);
      await expect(isolatedBridge.invoke(ownerActor, appId, {
        expectedRevision: 1,
        requestKey: "req-corrupt-bindings",
        action: { kind: "update-record", table: "expenses", where: { id: "1" }, set: { id: "2" } },
      })).rejects.toMatchObject({ status: 500, code: "corrupt_bindings" });
    } finally {
      corruptBridgeDb.close();
    }
  });
});
