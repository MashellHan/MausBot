import { isDeepStrictEqual } from "node:util";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import type { MiniAppReleaseQuerySlot } from "../../shared/mini-apps.ts";
import { githubDeepDiveBinding, reportMiniAppBinding, type ReportKind } from "../../shared/report-mini-app.ts";

const dailyXEditorial = {
  id: "editorial",
  source: { schema: "main", table: "daily_x_editor_notes" },
  fields: {
    editionKey: { column: "edition_key", sourceType: "VARCHAR", as: "text" },
    editorNote: { column: "editor_note", sourceType: "VARCHAR", as: "text" },
    updatedAt: { column: "updated_at", sourceType: "VARCHAR", as: "text" },
  },
  queries: { editorNote: {
    kind: "rows", parameters: { editionKey: { type: "text" } },
    filters: [{ field: "editionKey", op: "eq", parameter: "editionKey" }],
    orderBy: [{ field: "editionKey", direction: "asc" }], pageSize: 1,
    columns: ["editionKey", "editorNote", "updatedAt"],
  } },
} satisfies Omit<MiniAppDataBinding, "datasetId">;

export function acceptsOptionalDailyXEditorial(bindings: readonly MiniAppDataBinding[]): boolean {
  const [report, editorial] = bindings;
  if (!report || bindings.length > 2 || !isDeepStrictEqual(report, reportMiniAppBinding(report.datasetId, "x_ai_digest"))) return false;
  return !editorial || isDeepStrictEqual(editorial, { ...dailyXEditorial, datasetId: editorial.datasetId });
}

function portable({ id, source, fields, queries }: MiniAppDataBinding): MiniAppReleaseQuerySlot {
  return { id, source, fields, queries };
}

export function reportReleaseQueriesMatch(kind: ReportKind, slots: readonly MiniAppReleaseQuerySlot[]): boolean {
  const [report, optional] = slots;
  if (slots.length > 2 || !isDeepStrictEqual(report, portable(reportMiniAppBinding("", kind)))) return false;
  if (!optional) return true;
  if (kind === "x_ai_digest") return isDeepStrictEqual(optional, dailyXEditorial);
  return isDeepStrictEqual(optional, portable(githubDeepDiveBinding("")))
    || isDeepStrictEqual(optional, portable(githubDeepDiveBinding("", { catalog: true })));
}

export function bookkeepingReleaseQueriesMatch(binding: MiniAppDataBinding, slots: readonly MiniAppReleaseQuerySlot[]): boolean {
  const [ledger] = slots;
  if (slots.length !== 1 || !ledger || ledger.id !== binding.id || ledger.source.schema !== null || ledger.source.table !== null) return false;
  const types = (fields: MiniAppReleaseQuerySlot["fields"]) => Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [name, field.as === "decimal" ? { as: field.as, scale: field.scale } : { as: field.as }]),
  );
  return isDeepStrictEqual(ledger.queries, binding.queries) && isDeepStrictEqual(types(ledger.fields), types(binding.fields));
}

/**
 * Checks that every portable query slot declared by an independently published custom
 * Mini App release is satisfied by an installed Data binding on the host without
 * mutating or replacing local datasetIds or grants.
 */
export function customReleaseQueriesMatch(
  bindings: readonly MiniAppDataBinding[],
  slots: readonly MiniAppReleaseQuerySlot[],
): boolean {
  if (slots.length === 0) return true;
  if (bindings.length < slots.length) return false;
  const byId = new Map<string, MiniAppDataBinding>();
  for (const binding of bindings) byId.set(binding.id, binding);
  for (const slot of slots) {
    const binding = byId.get(slot.id);
    if (!binding) return false;
    if (slot.source.schema !== null && binding.source.schema !== slot.source.schema) return false;
    if (slot.source.table !== null && binding.source.table !== slot.source.table) return false;
    for (const [fieldName, requiredField] of Object.entries(slot.fields)) {
      const installedField = binding.fields[fieldName];
      if (!installedField) return false;
      if (installedField.as !== requiredField.as) return false;
      if (requiredField.as === "decimal" && installedField.as === "decimal" && installedField.scale !== requiredField.scale) {
        return false;
      }
      if (slot.source.table !== null && installedField.column !== requiredField.column) return false;
    }
    for (const [queryName, requiredQuery] of Object.entries(slot.queries)) {
      const installedQuery = binding.queries[queryName];
      if (!installedQuery || !isDeepStrictEqual(installedQuery, requiredQuery)) return false;
    }
  }
  return true;
}

export function customReleaseBindingsExactMatch(
  bindings: readonly MiniAppDataBinding[],
  slots: readonly MiniAppReleaseQuerySlot[],
): boolean {
  if (bindings.length !== slots.length) return false;
  const byId = new Map<string, MiniAppDataBinding>();
  for (const binding of bindings) {
    if (byId.has(binding.id)) return false;
    byId.set(binding.id, binding);
  }
  for (const slot of slots) {
    const binding = byId.get(slot.id);
    if (!binding) return false;
    if (slot.source.schema !== null && binding.source.schema !== slot.source.schema) return false;
    if (slot.source.table !== null && binding.source.table !== slot.source.table) return false;
    const slotFieldNames = Object.keys(slot.fields);
    if (Object.keys(binding.fields).length !== slotFieldNames.length) return false;
    for (const fieldName of slotFieldNames) {
      const requiredField = slot.fields[fieldName]!;
      const installedField = binding.fields[fieldName];
      if (!installedField || installedField.as !== requiredField.as) return false;
      if (requiredField.as === "decimal" && installedField.as === "decimal" && installedField.scale !== requiredField.scale) {
        return false;
      }
      if (slot.source.table !== null && installedField.column !== requiredField.column) return false;
    }
    if (!isDeepStrictEqual(binding.queries, slot.queries)) return false;
  }
  return true;
}
