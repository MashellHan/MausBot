import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import type { MiniAppActionResult } from "../../shared/mini-apps.ts";
import { MINI_APPS_OWNER, ensureMiniApps, type MiniAppActor } from "./registry.ts";
import { appFailure } from "./validation.ts";

export type MiniAppScalarValue = string | number | boolean | null;

const identifierSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const scalarValueSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
const columnMapSchema = z.record(identifierSchema, scalarValueSchema);

export const miniAppActionRequestSchema = z.object({
  expectedRevision: z.number().int().min(1),
  requestKey: z.string().regex(/^[A-Za-z0-9._:-]{4,128}$/),
  action: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("run-routine"),
      routineId: z.string().min(1).max(128),
    }).strict(),
    z.object({
      kind: z.literal("send-bot-message"),
      threadId: z.string().min(1).max(128).optional(),
      prompt: z.string().min(1).max(4000),
      context: z.record(z.string().max(64), scalarValueSchema).optional(),
    }).strict(),
    z.object({
      kind: z.literal("append-record"),
      bindingDatasetId: z.string().uuid().optional(),
      bindingId: z.string().min(1).max(64).optional(),
      table: identifierSchema,
      row: columnMapSchema,
    }).strict(),
    z.object({
      kind: z.literal("update-record"),
      bindingDatasetId: z.string().uuid().optional(),
      bindingId: z.string().min(1).max(64).optional(),
      table: identifierSchema,
      where: columnMapSchema,
      set: columnMapSchema,
      maxAffected: z.number().int().min(1).max(20).optional(),
    }).strict(),
    z.object({
      kind: z.literal("delete-record"),
      bindingDatasetId: z.string().uuid().optional(),
      bindingId: z.string().min(1).max(64).optional(),
      table: identifierSchema,
      where: columnMapSchema,
      maxAffected: z.number().int().min(1).max(20).optional(),
    }).strict(),
  ]),
}).strict();

export type MiniAppActionRequest = z.infer<typeof miniAppActionRequestSchema>;
export type { MiniAppActionResult };

export interface MiniAppBoundWriteContext {
  appId: string;
  datasetId: string;
  schema: string;
  table: string;
}

export interface MiniAppActionHandlers {
  runRoutine?(input: { appId: string; responsibleBotId: string | null; routineId: string }): Promise<Record<string, unknown>>;
  sendBotMessage?(input: { appId: string; appTitle: string; responsibleBotId: string; threadId?: string; prompt: string; context?: Record<string, unknown> }): Promise<Record<string, unknown>>;
  appendRecord?(input: MiniAppBoundWriteContext & { row: Record<string, MiniAppScalarValue> }): Promise<Record<string, unknown>>;
  updateRecord?(input: MiniAppBoundWriteContext & { where: Record<string, MiniAppScalarValue>; set: Record<string, MiniAppScalarValue>; maxAffected: number }): Promise<Record<string, unknown>>;
  deleteRecord?(input: MiniAppBoundWriteContext & { where: Record<string, MiniAppScalarValue>; maxAffected: number }): Promise<Record<string, unknown>>;
}

function canonicalHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function findMatchingBinding(
  bindings: MiniAppDataBinding[],
  table: string,
  datasetId?: string,
  bindingId?: string,
): MiniAppDataBinding {
  const hasSchema = (binding: MiniAppDataBinding): boolean =>
    typeof binding.source?.schema === "string" && binding.source.schema.length > 0;

  if (datasetId) {
    const forDataset = bindings.filter((binding) => binding.datasetId === datasetId);
    if (forDataset.length === 0) {
      throw appFailure(403, "Dataset is not bound to this Mini App.", "dataset_not_bound");
    }
    const tableMatches = forDataset.filter((binding) => binding.source?.table === table);
    const matches = bindingId ? tableMatches.filter((binding) => binding.id === bindingId) : tableMatches;
    if (matches.length === 0) {
      throw appFailure(403, "Table is not bound to this Mini App.", "dataset_not_bound");
    }
    if (matches.length > 1) {
      throw appFailure(400, "Multiple bindings match this table; pass bindingId to select one.", "ambiguous_binding");
    }
    const matching = matches[0]!;
    if (!hasSchema(matching)) {
      throw appFailure(403, "Table is not bound to this Mini App.", "dataset_not_bound");
    }
    return matching;
  }

  if (bindingId) {
    const matches = bindings.filter((binding) => binding.id === bindingId && binding.source?.table === table);
    if (matches.length === 0) {
      throw appFailure(403, "Table binding is not declared by this Mini App.", "dataset_not_bound");
    }
    if (matches.length > 1) {
      throw appFailure(400, "Multiple bindings match this bindingId and table.", "ambiguous_binding");
    }
    const matching = matches[0]!;
    if (!hasSchema(matching)) {
      throw appFailure(403, "Table binding is not declared by this Mini App.", "dataset_not_bound");
    }
    return matching;
  }

  const matches = bindings.filter((binding) => binding.source?.table === table);
  if (matches.length === 0) {
    throw appFailure(403, "Table is not bound to this Mini App.", "dataset_not_bound");
  }
  const distinctDatasets = new Set(matches.map((binding) => binding.datasetId));
  if (distinctDatasets.size > 1 || matches.length > 1) {
    throw appFailure(400, "Multiple bindings target this table; pass bindingId to select one.", "ambiguous_binding");
  }
  const matching = matches[0]!;
  if (!hasSchema(matching)) {
    throw appFailure(403, "Table is not bound to this Mini App.", "dataset_not_bound");
  }
  return matching;
}

function normalizeBoundColumns(
  binding: MiniAppDataBinding,
  rawMap: Record<string, MiniAppScalarValue>,
  minKeys: number,
  maxKeys: number,
  label: string,
): Record<string, MiniAppScalarValue> {
  const entries = Object.entries(rawMap);
  if (entries.length < minKeys || entries.length > maxKeys) {
    throw appFailure(400, `${label} must include between ${minKeys} and ${maxKeys} columns.`);
  }
  const physicalByColumn = new Set<string>();
  const physicalByAlias = new Map<string, string>();
  for (const [alias, field] of Object.entries(binding.fields ?? {})) {
    if (field && typeof field.column === "string" && field.column) {
      physicalByColumn.add(field.column);
      physicalByAlias.set(alias, field.column);
    }
  }
  const resolved: Record<string, MiniAppScalarValue> = {};
  for (const [key, value] of entries) {
    const physical = physicalByColumn.has(key) ? key : physicalByAlias.get(key);
    if (!physical) {
      throw appFailure(403, `Column '${key}' is not declared in the Mini App binding.`, "undeclared_column");
    }
    if (Object.hasOwn(resolved, physical)) {
      throw appFailure(400, `Duplicate column reference '${physical}' in ${label}.`);
    }
    resolved[physical] = value;
  }
  return resolved;
}

function parseStoredJson<T>(raw: string): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch {
    return { ok: false };
  }
}

export class MiniAppActionBridge {
  private readonly dbAccess: { database(): DatabaseSync; write<T>(work: (db: DatabaseSync) => T): T };
  private readonly handlers: MiniAppActionHandlers;

  constructor(
    dbAccess: { database(): DatabaseSync; write<T>(work: (db: DatabaseSync) => T): T },
    handlers: MiniAppActionHandlers = {},
  ) {
    this.dbAccess = dbAccess;
    this.handlers = handlers;
  }

  async invoke(actor: MiniAppActor, appId: string, raw: unknown): Promise<MiniAppActionResult> {
    actor.assertActive();
    if (!actor.writeAllowed || actor.botId) {
      throw appFailure(403, "Only the local workspace owner can execute Mini App actions.", "action_owner_only");
    }
    const parsed = miniAppActionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw appFailure(400, "Invalid Mini App action request.", "invalid_action_request");
    }
    const input = parsed.data;
    const contentHash = canonicalHash({ expectedRevision: input.expectedRevision, action: input.action });
    const receiptActor = MINI_APPS_OWNER;
    const operation = `action:${input.action.kind}`;

    const db = this.dbAccess.database();
    ensureMiniApps(db);

    const existingReceipt = db.prepare(
      "SELECT content_hash, result FROM mini_app_receipts WHERE actor = ? AND target = ? AND operation = ? AND request_key = ?",
    ).get(receiptActor, appId, operation, input.requestKey) as { content_hash: string; result: string } | undefined;

    if (existingReceipt) {
      if (existingReceipt.content_hash !== contentHash) {
        throw appFailure(409, "This requestKey was already used with a different action payload.", "idempotency_conflict");
      }
      const saved = parseStoredJson<MiniAppActionResult>(existingReceipt.result);
      if (!saved.ok || !saved.value || typeof saved.value !== "object" || Array.isArray(saved.value)) {
        throw appFailure(500, "Stored Mini App action receipt is corrupt.", "corrupt_action_receipt");
      }
      return { ...saved.value, replayed: true };
    }

    const appRow = db.prepare(
      "SELECT title, status, revision, template_version, responsible_bot_id, publishers FROM mini_apps WHERE owner_id = ? AND id = ?",
    ).get(MINI_APPS_OWNER, appId) as {
      title: string;
      status: string;
      revision: number;
      template_version: number;
      responsible_bot_id: string | null;
      publishers: string;
    } | undefined;

    if (!appRow) throw appFailure(404, "Mini App not found.");
    if (appRow.status !== "active") throw appFailure(409, "Archived Mini Apps cannot run actions.", "app_archived");
    if (appRow.revision !== input.expectedRevision) {
      throw appFailure(409, "Mini App revision changed. Refresh and try again.", "revision_conflict");
    }

    const parsedPublishers = parseStoredJson<unknown>(appRow.publishers || "[]");
    const publishers = parsedPublishers.ok && Array.isArray(parsedPublishers.value)
      ? parsedPublishers.value.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
    const effectiveResponsibleBotId = appRow.responsible_bot_id ?? publishers[0] ?? null;

    let boundTarget: MiniAppDataBinding | undefined;
    if (input.action.kind === "append-record" || input.action.kind === "update-record" || input.action.kind === "delete-record") {
      const versionRow = db.prepare(
        "SELECT bindings FROM mini_app_versions WHERE app_id = ? AND version = ?",
      ).get(appId, appRow.template_version) as { bindings: string } | undefined;
      let bindings: MiniAppDataBinding[] = [];
      if (versionRow) {
        const parsedBindings = parseStoredJson<MiniAppDataBinding[]>(versionRow.bindings);
        if (!parsedBindings.ok || !Array.isArray(parsedBindings.value)) {
          throw appFailure(500, "Stored Mini App bindings are corrupt.", "corrupt_bindings");
        }
        bindings = parsedBindings.value;
      }
      boundTarget = findMatchingBinding(bindings, input.action.table, input.action.bindingDatasetId, input.action.bindingId);
    }

    if (input.action.kind !== "run-routine" && input.action.kind !== "send-bot-message") {
      const handlerKey = input.action.kind === "append-record" ? "appendRecord"
        : input.action.kind === "update-record" ? "updateRecord" : "deleteRecord";
      if (!this.handlers[handlerKey]) {
        throw appFailure(503, "Dataset writes are unavailable for Mini Apps.", "action_unavailable");
      }
    }

    let detail: Record<string, unknown>;
    if (input.action.kind === "run-routine") {
      if (!effectiveResponsibleBotId) {
        throw appFailure(403, "This Mini App has no assigned responsible Bot.", "missing_responsible_bot");
      }
      if (!this.handlers.runRoutine) throw appFailure(503, "Routine execution is unavailable for Mini Apps.", "action_unavailable");
      detail = await this.handlers.runRoutine({
        appId,
        responsibleBotId: effectiveResponsibleBotId,
        routineId: input.action.routineId,
      });
    } else if (input.action.kind === "send-bot-message") {
      if (!effectiveResponsibleBotId) {
        throw appFailure(403, "This Mini App has no assigned responsible Bot.", "missing_responsible_bot");
      }
      if (!this.handlers.sendBotMessage) throw appFailure(503, "Bot messaging is unavailable for Mini Apps.", "action_unavailable");
      detail = await this.handlers.sendBotMessage({
        appId,
        appTitle: appRow.title,
        responsibleBotId: effectiveResponsibleBotId,
        threadId: input.action.threadId,
        prompt: input.action.prompt,
        context: input.action.context,
      });
    } else {
      const binding = boundTarget!;
      const datasetId = binding.datasetId;
      const schema = binding.source.schema;

      if (input.action.kind === "append-record") {
        const row = normalizeBoundColumns(binding, input.action.row, 1, 64, "row");
        if (!this.handlers.appendRecord) throw appFailure(503, "Dataset append is unavailable for Mini Apps.", "action_unavailable");
        detail = await this.handlers.appendRecord({
          appId,
          datasetId,
          schema,
          table: input.action.table,
          row,
        });
      } else if (input.action.kind === "update-record") {
        const where = normalizeBoundColumns(binding, input.action.where, 1, 8, "where");
        const set = normalizeBoundColumns(binding, input.action.set, 1, 20, "set");
        if (!this.handlers.updateRecord) throw appFailure(503, "Dataset update is unavailable for Mini Apps.", "action_unavailable");
        detail = await this.handlers.updateRecord({
          appId,
          datasetId,
          schema,
          table: input.action.table,
          where,
          set,
          maxAffected: input.action.maxAffected ?? 1,
        });
      } else {
        const where = normalizeBoundColumns(binding, input.action.where, 1, 8, "where");
        if (!this.handlers.deleteRecord) throw appFailure(503, "Dataset delete is unavailable for Mini Apps.", "action_unavailable");
        detail = await this.handlers.deleteRecord({
          appId,
          datasetId,
          schema,
          table: input.action.table,
          where,
          maxAffected: input.action.maxAffected ?? 1,
        });
      }
    }

    const result: MiniAppActionResult = {
      appId,
      revision: appRow.revision,
      kind: input.action.kind,
      replayed: false,
      receiptKey: input.requestKey,
      detail,
    };

    this.dbAccess.write((writeDb) => {
      ensureMiniApps(writeDb);
      writeDb.prepare(`
        INSERT OR IGNORE INTO mini_app_receipts (actor, target, operation, request_key, content_hash, result, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(receiptActor, appId, operation, input.requestKey, contentHash, JSON.stringify(result), Date.now());
    });

    return result;
  }
}
