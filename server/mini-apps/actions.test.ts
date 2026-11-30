import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import { MiniAppActionBridge } from "./actions.ts";
import { MINI_APPS_OWNER, ensureMiniApps, type MiniAppActor } from "./registry.ts";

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

  const runRoutine = vi.fn(async ({ routineId }: { routineId: string }) => ({ started: true, routineId }));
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
  return { bridge, owner, bot, appId, noCapAppId, datasetId, runRoutine, sendBotMessage, appendRecord, updateRecord, deleteRecord };
}

describe("MiniAppActionBridge", () => {
  it("executes capability-granted actions and replays duplicate requestKeys idempotently", async () => {
    const { bridge, owner, appId, runRoutine } = setupFixture();
    const first = await bridge.invoke(owner, appId, {
      expectedRevision: 4,
      requestKey: "req-routine-001",
      action: { kind: "run-routine", routineId: "rt-daily" },
    });
    expect(first).toMatchObject({ appId, revision: 4, kind: "run-routine", replayed: false, detail: { started: true, routineId: "rt-daily" } });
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

  it("enforces owner-only, capability grants, responsibleBotId confinement, and bound table/column validation", async () => {
    const { bridge, owner, bot, appId, noCapAppId, datasetId, sendBotMessage, appendRecord, updateRecord, deleteRecord } = setupFixture();

    await expect(bridge.invoke(bot, appId, {
      expectedRevision: 4,
      requestKey: "req-bot-1",
      action: { kind: "run-routine", routineId: "rt-1" },
    })).rejects.toThrow(/Only the local workspace owner/);

    await expect(bridge.invoke(owner, noCapAppId, {
      expectedRevision: 1,
      requestKey: "req-nocap-1",
      action: { kind: "send-bot-message", prompt: "hello" },
    })).rejects.toThrow(/lacks the required capability/);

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
    expect(sendBotMessage).toHaveBeenCalledTimes(1);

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
});
