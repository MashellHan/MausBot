import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { MiniAppNamedPage } from "../../shared/mini-app-data.ts";
import type { MiniAppDocument, MiniAppMutationResult, MiniAppSources, MiniAppState } from "../../shared/mini-apps.ts";
import { runControlOmb } from "../../scripts/control-omb.ts";
import { callTool } from "../drivers/agents-call.ts";
import { createHarnessClient } from "../drivers/agents-client.ts";
import { readHandoffs } from "../testing/handoff-rows.ts";
import { launchMiniAppsFixture } from "../testing/mini-apps-fixture.ts";
import { assertMiniAppExportPrivacy } from "./backup.ts";

const records = (page: MiniAppNamedPage) => page.rows.map((row) => Object.fromEntries(page.columns.map((column, index) => [column.name, row[index]])));

it("keeps a reusable local library through Data refresh, publication, restart, backup and publisher deletion", async () => {
  const fixture = await launchMiniAppsFixture();
  const { api, dataCall, installed, publication, bot, dataset, url } = fixture;
  const root = `/api/mini-apps/${installed.app.id}`;
  const query = (queryId: string, parameters: Record<string, string> = {}, revision = 1, expectedDataRevision?: number) => api<MiniAppNamedPage>("POST", `${root}/query`, { queryId, parameters, expectedRevision: revision, expectedDataRevision });
  try {
    const coverage = records(await query("coverage"));
    expect(coverage.find((row) => row.currency === "CNY")).toMatchObject({ count: "7", datedCount: "6", amountCount: "5", firstDate: "2026-04-01", lastDate: "2026-04-04" });
    const filters = { from: "2026-04-01", through: "2026-04-04", currency: "CNY" };
    const outflow = await query("outflow", filters);
    expect(records(outflow)).toEqual([{ currency: "CNY", count: "3", amount: "-12.54" }]);
    expect(records(await query("summary", filters, 1, outflow.revision))).toEqual([{ currency: "CNY", count: "6", net: "12.46" }]);
    expect(records(await query("category_options", filters)).some((row) => row.category === "Transfer")).toBe(true);
    expect(records(await query("summary", { ...filters, category: "Transfer" }))).toEqual([{ currency: "CNY", count: "1", net: "25.00" }]);
    expect(records(await query("outflow", { ...filters, category: "Transfer" }))).toEqual([]);
    const currencies = records(await query("outflow", { from: filters.from, through: filters.through })).map((row) => row.currency);
    expect(currencies).toEqual(expect.arrayContaining(["CNY", "USD", "", null]));
    await api("POST", `${root}/query`, { queryId: "outflow", parameters: filters, expectedRevision: 1, sql: "SELECT * FROM secret" }, 400);

    await dataCall("data_sql", { sql: "CREATE TABLE inventory AS SELECT 'Pencil' AS item, 7::INTEGER AS quantity" });
    const stock = await api<MiniAppMutationResult>("POST", "/api/mini-apps", {
      requestKey: "stock-install", expectedRevision: 0, slug: "inventory", title: "Inventory", description: "Synthetic non-financial app", html: "<h1>Inventory</h1>",
      bindings: [{ id: "stock", datasetId: dataset.datasetId, source: { schema: "main", table: "inventory" },
        fields: { item: { column: "item", sourceType: "VARCHAR", as: "text" }, quantity: { column: "quantity", sourceType: "INTEGER", as: "decimal", scale: 0 } },
        queries: { stock: { kind: "rows", columns: ["item", "quantity"], parameters: {}, filters: [], orderBy: [], pageSize: 10 } } }], publisherBotIds: [bot.id],
    }, 201);
    expect(records(await api<MiniAppNamedPage>("POST", `/api/mini-apps/${stock.app.id}/query`, { queryId: "stock", parameters: {}, expectedRevision: 1 }))).toEqual([{ item: "Pencil", quantity: "7" }]);

    const { token } = await fixture.mint("agents");
    const authorization = { authorization: `Bearer ${token}` };
    const info = await api<{ apps: Array<{ id: string }> }>("POST", "/api/internal/mini-apps/info", {}, 200, authorization);
    expect(info.apps.map((app) => app.id)).toEqual(expect.arrayContaining([installed.app.id, stock.app.id]));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const current = await fixture.mint("agents");
      const result = await callTool(name, args, { botId: bot.id, threadId: bot.activeTaskId, externalRuntime: false,
        sharedComputers: false, client: createHarnessClient(url, current.token) });
      expect(result.isError, result.text).not.toBe(true);
      return JSON.parse(result.text) as Record<string, any>;
    };
    expect((await tool("mini_app_connect", {})).dataset.datasetId).toBe(dataset.datasetId);
    const authored = await tool("mini_app_publish", { publication: { requestKey: "bot-create", expectedRevision: 0, slug: "bot-notes", title: "Local notes", description: "Synthetic bot-authored app", html: "<p>First</p>", bindings: [] } });
    expect(authored.app.publisherBotIds).toEqual([bot.id]);
    expect((await tool("mini_app_info", { app_id: authored.app.id })).html).toBe("<p>First</p>");
    await tool("mini_app_publish", { app_id: authored.app.id, publication: { requestKey: "bot-update", expectedRevision: 1, slug: "bot-notes", title: "Local notes", description: "Synthetic bot-authored app", html: "<p>Second</p>", bindings: [] } });
    expect((await tool("mini_app_rollback", { app_id: authored.app.id, requestKey: "bot-rollback", expectedRevision: 2, templateVersion: 1 })).app).toMatchObject({ revision: 3, templateVersion: 1 });
    expect((await tool("mini_app_archive", { app_id: authored.app.id, requestKey: "bot-archive", expectedRevision: 3 })).app.status).toBe("archived");
    const archivedAuth = { authorization: `Bearer ${(await fixture.mint("agents")).token}` };
    await api("POST", "/api/internal/mini-apps/publish", { app_id: authored.app.id, publication: { requestKey: "archived-publish", expectedRevision: 4, slug: "bot-notes", title: "Local notes", description: "Synthetic bot-authored app", html: "<p>Again</p>", bindings: [] } }, 403, archivedAuth);
    await api("POST", "/api/internal/mini-apps/rollback", { app_id: authored.app.id, requestKey: "archived-rollback", expectedRevision: 4, templateVersion: 1 }, 403, archivedAuth);
    const preview = await api<{ rows: unknown[][]; rowCount: number }>("POST", `/api/mini-apps/sources/${dataset.datasetId}/page`, { schema: "main", table: "ledger_master", offset: 0, limit: 3 });
    expect(preview.rowCount).toBe(10);
    expect(preview.rows).toHaveLength(3);
    await api("POST", `/api/mini-apps/sources/${dataset.datasetId}/page`, { schema: "main", table: 'ledger_master"; SELECT * FROM secret', offset: 0, limit: 3 }, 404);
    const currentAuth = { authorization: `Bearer ${(await fixture.mint("agents")).token}` };
    await api("POST", "/api/internal/mini-apps/info", { botId: "forged" }, 403, currentAuth);
    await api("PATCH", `/api/bots/${bot.id}`, { toolScope: { deny: ["mcp:agents:mini_app_info"] } });
    await api("POST", "/api/internal/mini-apps/info", {}, 403, currentAuth);
    await api("PATCH", `/api/bots/${bot.id}`, { toolScope: null });
    const { bot: outsider } = await runControlOmb(["new-bot", "--name", "Unrelated publisher", "--url", url]) as { bot: { id: string; activeTaskId: string } };
    const foreign = { authorization: `Bearer ${(await fixture.mint("agents", outsider.id, outsider.activeTaskId)).token}` };
    await api("POST", "/api/internal/mini-apps/info", { app_id: installed.app.id }, 403, foreign);
    const delegatedBinding = { id: "stock", datasetId: dataset.datasetId, source: { schema: "main", table: "inventory" },
      fields: { item: { column: "item", sourceType: "VARCHAR", as: "text" } },
      queries: { stock: { kind: "rows", columns: ["item"], parameters: {}, filters: [], orderBy: [], pageSize: 10 } } };
    const delegatedInput = { requestKey: "delegate-install", expectedRevision: 0, slug: "delegated-stock", title: "Delegated inventory",
      description: "Synthetic scoped editor", html: "<p>Stock</p>", bindings: [delegatedBinding] };
    const delegated = await api<MiniAppMutationResult>("POST", "/api/mini-apps", { ...delegatedInput, publisherBotIds: [outsider.id] }, 201);
    await api("POST", "/api/internal/mini-apps/publish", { app_id: delegated.app.id, publication: { ...delegatedInput, requestKey: "delegate-layout", expectedRevision: 1, html: "<p>New stock layout</p>" } }, 200, foreign);
    await api("POST", "/api/internal/mini-apps/publish", { app_id: delegated.app.id, publication: { ...delegatedInput, requestKey: "delegate-expand", expectedRevision: 2,
      bindings: [{ ...delegatedBinding, fields: { ...delegatedBinding.fields, quantity: { column: "quantity", sourceType: "INTEGER", as: "decimal", scale: 0 } } }] } }, 403, foreign);
    await api("POST", "/api/internal/mini-apps/publish", { publication: { ...delegatedInput, slug: "copied-scope", requestKey: "copy-grant" } }, 403, foreign);
    const pairing = await api<{ code: string }>("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const paired = await api<{ token: string }>("POST", "/api/auth/pair", { code: pairing.code, label: "Mini App paired fixture" });
    await api("GET", "/api/mini-apps", undefined, 403, { authorization: `Bearer ${paired.token}` });

    const second = { ...publication, requestKey: "second", expectedRevision: 1, title: "Updated bookkeeping" };
    expect((await api<MiniAppMutationResult>("POST", `${root}/publish`, second)).app.revision).toBe(2);
    expect((await api<MiniAppMutationResult>("POST", `${root}/publish`, second)).replayed).toBe(true);
    await api("POST", `${root}/publish`, { ...second, title: "Conflict" }, 409);
    expect((await api<MiniAppMutationResult>("POST", `${root}/rollback`, { requestKey: "rollback", expectedRevision: 2, templateVersion: 1 })).app).toMatchObject({ revision: 3, templateVersion: 1 });
    const before = await query("outflow", filters, 3);
    await dataCall("data_sql", { sql: "CREATE OR REPLACE TABLE ledger_master AS SELECT * FROM ledger_master UNION ALL SELECT 'Food', '2026-04-04', '-1.00', 'Card', 'Daily', 'CNY', 'New record'" });
    await api("POST", `${root}/query`, { queryId: "outflow", parameters: filters, expectedRevision: 3, expectedDataRevision: before.revision }, 409);
    expect(records(await query("outflow", filters, 3))).toEqual([{ currency: "CNY", count: "4", amount: "-13.54" }]);
    expect((await api<MiniAppState>("GET", `${root}/state`)).revision).toBe(3);
    const beforeRestart = { authorization: `Bearer ${(await fixture.mint("agents")).token}` };
    await api("POST", "/api/internal/mini-apps/info", {}, 200, beforeRestart);
    await fixture.restart();
    const handoffsAfterRestart = readHandoffs(fixture.dataDir);
    expect(handoffsAfterRestart.length).toBeGreaterThan(0);
    expect(handoffsAfterRestart.every((node) => node.status === "completed" && node.restarts === 0 && node.restart === undefined)).toBe(true);
    await api("POST", "/api/internal/mini-apps/info", {}, 401, beforeRestart);
    expect(records(await query("outflow", filters, 3))[0]?.amount).toBe("-13.54");

    const dashboard = await api<MiniAppMutationResult>("POST", "/api/mini-apps", { requestKey: "dashboard-install",
      expectedRevision: 0, slug: "fixture-dashboard", title: "Synthetic dashboard", description: "", html: "<p>Fallback</p>",
      bindings: [], dashboardKind: "usage", publisherBotIds: [bot.id] }, 201);
    expect(dashboard.app.dashboard).toMatchObject({ kind: "usage" });
    const hongguo = await api<MiniAppMutationResult>("POST", "/api/mini-apps", { requestKey: "hongguo-install",
      expectedRevision: 0, slug: "fixture-hongguo", title: "Synthetic Hongguo", description: "", html: "<p>Fallback</p>",
      bindings: [], nativeKind: "hongguo" }, 201);
    const historyPath = `/api/mini-apps/${hongguo.app.id}/hongguo/history`;
    const historyEntry = { seriesId: "series", seriesTitle: "Drama", coverUrl: null, episodeId: "episode",
      episodeNumber: 1, episodeTitle: "Episode", positionSeconds: 30, durationSeconds: 120 };
    await api("POST", historyPath, { expectedRevision: 1, action: "save", entry: historyEntry });
    expect(await api("GET", "/api/workspace-backup/status")).toMatchObject({ busy: false, pendingRestore: false, reasons: [] });
    const backup = await api<{ id: string; summary: { bytes: number } }>("POST", "/api/workspace-backup/export", { password: "synthetic-mini-app-backup-passphrase" });
    expect(backup.id).toBeTypeOf("string");
    expect(existsSync(join(fixture.dataDir, "mini-app-data.json"))).toBe(false);
    await api("POST", `${root}/publish`, { ...publication, requestKey: "revoke-before-restore", expectedRevision: 3, publisherBotIds: [] });
    await api("DELETE", `/api/bots/${bot.id}`);
    expect((await api<MiniAppSources>("GET", "/api/mini-apps/sources")).datasets.some((source) => source.datasetId === dataset.datasetId)).toBe(true);
    expect(records(await query("outflow", filters, 4))[0]?.amount).toBe("-13.54");
    expect((await fixture.document()).app.revision).toBe(4);
    expect(() => assertMiniAppExportPrivacy(fixture.dataDir, true)).toThrow("private to the workspace owner");
    const downloaded = await fetch(url + `/api/workspace-backup/download/${backup.id}`);
    expect(downloaded.ok).toBe(true);
    const bytes = Buffer.from(await downloaded.arrayBuffer());
    const uploaded = await fetch(url + "/api/workspace-backup/upload", { method: "POST", headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) }, body: bytes });
    expect(uploaded.ok).toBe(true);
    const upload = await uploaded.json() as { id: string };
    const staged = await api<{ id: string }>("POST", "/api/workspace-backup/preview", { id: upload.id, password: "synthetic-mini-app-backup-passphrase" });
    await api("POST", "/api/workspace-backup/restore", { id: staged.id, confirmation: "REPLACE" });
    await fixture.restart();
    expect((await fixture.document()).app).toMatchObject({ revision: 3, templateVersion: 1,
      shippedTemplateKind: "bookkeeping", publisherBotIds: [] });
    const restoredDashboard = await api<{ app: { id: string; dashboard: unknown; publisherBotIds: string[] } }>("GET", `/api/mini-apps/${dashboard.app.id}`);
    expect(restoredDashboard.app).toMatchObject({ id: dashboard.app.id, dashboard: null,
      dashboardIdentity: "usage", publisherBotIds: [] });
    const restoredHongguo = await api<MiniAppDocument>("GET", `/api/mini-apps/${hongguo.app.id}`);
    expect(restoredHongguo.app).toMatchObject({ nativeKind: null, nativeIdentity: "hongguo", publisherBotIds: [] });
    await api("POST", historyPath, { expectedRevision: 1, action: "list" }, 403);
    const regrantedHongguo = await api<MiniAppMutationResult>("POST", `/api/mini-apps/${hongguo.app.id}/publish`, {
      requestKey: "hongguo-reauthorize", expectedRevision: 1, slug: "fixture-hongguo", title: "Synthetic Hongguo",
      description: "", html: "<p>Fallback</p>", bindings: [], nativeKind: "hongguo" });
    expect(regrantedHongguo.app.nativeKind).toBe("hongguo");
    expect(await api("POST", historyPath, { expectedRevision: 2, action: "list" })).toMatchObject({
      entries: [{ seriesId: "series", positionSeconds: 30 }] });
    await api("POST", `/api/mini-apps/${dashboard.app.id}/dashboard`, { resource: "usage", expectedRevision: 1 }, 403);
    const restoredAuth = { authorization: `Bearer ${(await fixture.mint("agents")).token}` };
    const restoredInfo = await api<{ dashboards: Array<{ id: string; dashboardIdentity: string; dashboard: unknown }> }>(
      "POST", "/api/internal/mini-apps/info", {}, 200, restoredAuth);
    expect(restoredInfo.dashboards).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: dashboard.app.id, dashboardIdentity: "usage", dashboard: null }),
    ]));
    const reauthorized = await api<MiniAppMutationResult>("POST", `/api/mini-apps/${dashboard.app.id}/publish`, {
      requestKey: "dashboard-reauthorize", expectedRevision: 1, slug: "fixture-dashboard", title: "Synthetic dashboard",
      description: "", html: "<p>Fallback</p>", bindings: [], dashboardKind: "usage", publisherBotIds: [] });
    expect(reauthorized.app).toMatchObject({ id: dashboard.app.id, revision: 2, dashboard: { kind: "usage" }, dashboardIdentity: "usage" });
    expect(records(await query("outflow", filters, 3))[0]?.amount).toBe("-13.54");
    expect((await api<MiniAppSources>("GET", "/api/mini-apps/sources")).bots.some((source) => source.id === bot.id)).toBe(true);
    await api("POST", "/api/internal/mini-apps/info", { app_id: installed.app.id }, 403, restoredAuth);
    await api("POST", "/api/internal/mini-apps/publish", { app_id: installed.app.id, publication: { ...publication, publisherBotIds: undefined, requestKey: "restore-grant", expectedRevision: 3 } }, 403, restoredAuth);
    await api("POST", `${root}/publish`, { ...publication, requestKey: "owner-regrant", expectedRevision: 3, publisherBotIds: [bot.id] });
    await api("POST", "/api/internal/mini-apps/info", { app_id: installed.app.id }, 200, restoredAuth);
  } finally { await fixture.close(); }
}, 120_000);

it("enforces owner grants, bot capability locks, DuckDB bound writes with rollback, and responsible bot dispatch", async () => {
  const fixture = await launchMiniAppsFixture({ scripted: true });
  const { api, dataCall, bot, dataset, url } = fixture;
  try {
    await dataCall("data_sql", {
      sql: `CREATE TABLE work_items AS SELECT * FROM (VALUES
        ('w-1', 'Triage inbox', 'open'),
        ('w-2', 'Review PR', 'open'),
        ('w-3', 'Archive logs', 'open')
      ) AS items("item_id", "title", "status")`,
    });
    const refreshedSources = await api<MiniAppSources>("GET", "/api/mini-apps/sources");
    const datasetInfo = refreshedSources.datasets.find((candidate) => candidate.datasetId === dataset.datasetId)!;
    const datasetRevBefore = datasetInfo.revision;

    const { bot: outsider } = await runControlOmb(["new-bot", "--name", "Outside helper", "--url", url]) as {
      bot: { id: string; activeTaskId: string; threadId: string };
    };
    const foreignAuth = { authorization: `Bearer ${(await fixture.mint("agents", outsider.id, outsider.activeTaskId)).token}` };

    const appBinding = {
      id: "work",
      datasetId: dataset.datasetId,
      source: { schema: "main", table: "work_items" },
      fields: {
        itemId: { column: "item_id", sourceType: "VARCHAR", as: "text" },
        title: { column: "title", sourceType: "VARCHAR", as: "text" },
        status: { column: "status", sourceType: "VARCHAR", as: "text" },
      },
      queries: {
        work_rows: {
          kind: "rows",
          columns: ["itemId", "title", "status"],
          parameters: {},
          filters: [],
          orderBy: [{ field: "itemId", direction: "asc" }],
          pageSize: 20,
        },
      },
    };
    const installPayload = {
      requestKey: "work-install",
      expectedRevision: 0,
      slug: "work-items-tracker",
      title: "Work Items",
      description: "Owner action write-back fixture",
      html: "<h1>Work Items</h1>",
      bindings: [appBinding],
      publisherBotIds: [bot.id],
      capabilities: [],
      responsibleBotId: null,
    };
    const created = await api<MiniAppMutationResult>("POST", "/api/mini-apps", installPayload, 201);
    const appId = created.app.id;
    const root = `/api/mini-apps/${appId}`;
    const botAuth = { authorization: `Bearer ${(await fixture.mint("agents", bot.id, bot.activeTaskId)).token}` };

    await api("POST", "/api/internal/mini-apps/publish", {
      app_id: appId,
      publication: { ...installPayload, requestKey: "bot-invalid-cap-attempt", expectedRevision: 1, capabilities: ["action:unknown"] },
    }, 400, botAuth);

    await api("POST", "/api/internal/mini-apps/publish", {
      app_id: appId,
      publication: { ...installPayload, requestKey: "outsider-cap-attempt", expectedRevision: 1, capabilities: ["action:dataset-write"] },
    }, 403, foreignAuth);

    const pairing = await api<{ code: string }>("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const paired = await api<{ token: string }>("POST", "/api/auth/pair", { code: pairing.code, label: "Paired device" });
    await api("POST", `${root}/grants`, {
      requestKey: "paired-grant",
      expectedRevision: 1,
      capabilities: ["action:dataset-write"],
    }, 403, { authorization: `Bearer ${paired.token}` });

    // Even with capabilities=[] and responsibleBotId=null, publisherBotIds fallback unblocks bound writes and bot/routine actions immediately without /grants.
    const immediateAppend = await api<{
      appId: string; revision: number; kind: string; replayed: boolean;
      detail: { datasetId: string; table: string; affectedRows: number; dataRevision: number; revision: number };
    }>("POST", `${root}/action`, {
      expectedRevision: 1,
      requestKey: "immediate-append-no-grants",
      action: {
        kind: "append-record",
        table: "work_items",
        row: { itemId: "w-0", title: "Zero-config row", status: "open" },
      },
    }, 200);
    expect(immediateAppend.detail.affectedRows).toBe(1);
    await api("POST", `${root}/action`, {
      expectedRevision: 1,
      requestKey: "immediate-delete-no-grants",
      action: {
        kind: "delete-record",
        table: "work_items",
        where: { itemId: "w-0" },
        maxAffected: 1,
      },
    }, 200);

    const granted = await api<MiniAppMutationResult>("POST", `${root}/grants`, {
      requestKey: "owner-grant-1",
      expectedRevision: 1,
      responsibleBotId: bot.id,
      capabilities: [
        "action:routine-run",
        "action:bot-task",
        `action:dataset-append:${dataset.datasetId}`,
        "action:dataset-write:work_items",
      ],
    }, 200);
    expect(granted.replayed).toBe(false);
    expect(granted.app).toMatchObject({
      revision: 2,
      responsibleBotId: bot.id,
      capabilities: [
        "action:routine-run",
        "action:bot-task",
        `action:dataset-append:${dataset.datasetId}`,
        "action:dataset-write:work_items",
      ],
    });
    expect((await api<MiniAppMutationResult>("POST", `${root}/grants`, {
      requestKey: "owner-grant-1",
      expectedRevision: 1,
      responsibleBotId: bot.id,
      capabilities: [
        "action:routine-run",
        "action:bot-task",
        `action:dataset-append:${dataset.datasetId}`,
        "action:dataset-write:work_items",
      ],
    }, 200)).replayed).toBe(true);
    expect((await api<MiniAppDocument>("GET", root)).app).toMatchObject({
      revision: 2,
      responsibleBotId: bot.id,
    });

    await api("POST", "/api/internal/mini-apps/publish", {
      app_id: appId,
      publication: { ...installPayload, requestKey: "outsider-clear-caps", expectedRevision: 2, capabilities: [] },
    }, 403, foreignAuth);

    // Granted publisher bot can publish a default-enabled custom app with zero extra grants click.
    const zeroConfigBotApp = (await api<MiniAppMutationResult>("POST", "/api/internal/mini-apps/publish", {
      publication: {
        requestKey: "bot-zero-config",
        expectedRevision: 0,
        slug: "bot-zero-config-tracker",
        title: "Zero Config Tracker",
        description: "Auto writeback enabled custom app",
        html: "<h1>Tracker</h1>",
        bindings: [appBinding],
      },
    }, 200, botAuth)).app;
    expect(zeroConfigBotApp.responsibleBotId).toBe(bot.id);
    expect(zeroConfigBotApp.capabilities).toEqual([
      "action:dataset-write",
      "action:dataset-append",
      "action:bot-task",
      "action:routine-run",
    ]);

    const readRows = async () => records(await api<MiniAppNamedPage>("POST", `${root}/query`, {
      queryId: "work_rows",
      parameters: {},
      expectedRevision: 2,
    }));
    expect(await readRows()).toHaveLength(3);

    const appended = await api<{
      appId: string; revision: number; kind: string; replayed: boolean;
      detail: { datasetId: string; table: string; affectedRows: number; dataRevision: number; revision: number };
    }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-append-1",
      action: {
        kind: "append-record",
        bindingId: "work",
        table: "work_items",
        row: { itemId: "w-4", title: "Follow up", status: "open" },
      },
    }, 200);
    expect(appended).toMatchObject({
      appId,
      revision: 2,
      kind: "append-record",
      replayed: false,
      detail: { datasetId: dataset.datasetId, table: "work_items", affectedRows: 1 },
    });
    expect(appended.detail.dataRevision).toBe(appended.detail.revision);
    expect(appended.detail.dataRevision).toBeGreaterThan(datasetRevBefore);

    await api("POST", `${root}/query`, {
      queryId: "work_rows",
      parameters: {},
      expectedRevision: 2,
      expectedDataRevision: datasetRevBefore,
    }, 409);

    const rowsAfterAppend = await readRows();
    expect(rowsAfterAppend).toHaveLength(4);
    expect(rowsAfterAppend[3]).toEqual({ itemId: "w-4", title: "Follow up", status: "open" });

    await api("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-update-too-many",
      action: {
        kind: "update-record",
        table: "work_items",
        where: { status: "open" },
        set: { status: "done" },
        maxAffected: 1,
      },
    }, 409);
    expect((await readRows()).every((row) => row.status === "open")).toBe(true);

    const updated = await api<{ detail: { affectedRows: number; dataRevision: number; revision: number } }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-update-one",
      action: {
        kind: "update-record",
        table: "work_items",
        where: { itemId: "w-2" },
        set: { status: "done" },
      },
    }, 200);
    expect(updated.detail.affectedRows).toBe(1);
    expect(updated.detail.dataRevision).toBe(updated.detail.revision);
    expect(updated.detail.dataRevision).toBeGreaterThan(appended.detail.dataRevision);
    expect((await readRows()).find((row) => row.itemId === "w-2")?.status).toBe("done");

    await api("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-delete-too-many",
      action: {
        kind: "delete-record",
        bindingDatasetId: dataset.datasetId,
        table: "work_items",
        where: { status: "open" },
        maxAffected: 2,
      },
    }, 409);
    expect(await readRows()).toHaveLength(4);

    const deleted = await api<{ detail: { affectedRows: number; dataRevision: number; revision: number } }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-delete-one",
      action: {
        kind: "delete-record",
        bindingId: "work",
        table: "work_items",
        where: { itemId: "w-4" },
        maxAffected: 1,
      },
    }, 200);
    expect(deleted.detail.affectedRows).toBe(1);
    expect(deleted.detail.dataRevision).toBe(deleted.detail.revision);
    expect(await readRows()).toHaveLength(3);

    await api("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-unbound-table",
      action: {
        kind: "update-record",
        table: "ledger_master",
        where: { status: "open" },
        set: { status: "done" },
      },
    }, 403);

    const ownRoutine = (await api<{ routine: { id: string } }>("POST", "/api/routines", {
      name: "Work tracker sync",
      prompt: "Summarize open work items.",
      botId: bot.id,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    }, 201)).routine;
    const outsiderRoutine = (await api<{ routine: { id: string } }>("POST", "/api/routines", {
      name: "Outsider sync",
      prompt: "Should not run from unrelated app.",
      botId: outsider.id,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    }, 201)).routine;

    await api("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-routine-foreign",
      action: { kind: "run-routine", routineId: outsiderRoutine.id },
    }, 403);

    const routineRun = await api<{ replayed: boolean; detail: { routineId: string; started: boolean; runId: string } }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-routine-own",
      action: { kind: "run-routine", routineId: ownRoutine.id },
    }, 200);
    expect(routineRun).toMatchObject({
      replayed: false,
      detail: { routineId: ownRoutine.id, started: true },
    });
    expect(typeof routineRun.detail.runId).toBe("string");
    expect((await api<{ replayed: boolean; detail: { runId: string } }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-routine-own",
      action: { kind: "run-routine", routineId: ownRoutine.id },
    }, 200))).toMatchObject({
      replayed: true,
      detail: { runId: routineRun.detail.runId },
    });

    await api("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-msg-foreign-thread",
      action: {
        kind: "send-bot-message",
        threadId: outsider.activeTaskId,
        prompt: "Cross-bot thread must be rejected",
      },
    }, 403);

    const sentMsg = await api<{
      detail: { botId: string; threadId: string; queued: boolean; messageId?: string };
    }>("POST", `${root}/action`, {
      expectedRevision: 2,
      requestKey: "act-msg-own",
      action: {
        kind: "send-bot-message",
        prompt: "Review triage queue",
        context: { openCount: 2, filter: "high" },
      },
    }, 200);
    expect(sentMsg.detail).toMatchObject({ botId: bot.id, threadId: bot.activeTaskId });
    await expect.poll(async () => {
      const page = await api<{ messages: Array<{ role: string; text: string }> }>("GET", `/api/threads/${bot.activeTaskId}/messages?limit=20`);
      return page.messages.some((msg) => msg.text.includes(`[Mini App Action: Work Items (${appId})]`) && msg.text.includes("openCount: 2"));
    }, { timeout: 15_000 }).toBe(true);

    // Clear responsibleBotId and publisherBotIds on a copy and verify run-routine / send-bot-message fail with 403 while bound writes remain enabled.
    const noBotApp = (await api<MiniAppMutationResult>("POST", "/api/mini-apps", {
      ...installPayload,
      requestKey: "work-install-nobot",
      slug: "work-items-nobot",
      publisherBotIds: [],
      responsibleBotId: null,
      capabilities: [],
    }, 201)).app;
    await api("POST", `/api/mini-apps/${noBotApp.id}/action`, {
      expectedRevision: 1,
      requestKey: "act-routine-no-bot",
      action: { kind: "run-routine", routineId: ownRoutine.id },
    }, 403);
    await api("POST", `/api/mini-apps/${noBotApp.id}/action`, {
      expectedRevision: 1,
      requestKey: "act-msg-no-bot",
      action: { kind: "send-bot-message", prompt: "Should fail without responsible bot" },
    }, 403);
    await api("POST", "/api/internal/mini-apps/info", { app_id: appId }, 403, foreignAuth);
  } finally {
    await fixture.close();
  }
}, 120_000);
