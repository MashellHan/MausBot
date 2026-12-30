import type { MiniAppDataBinding, MiniAppNamedPage, MiniAppNamedRead, MiniAppSourceTable } from "../../shared/mini-app-data.ts";
import { compileNamedRead, sourceColumns } from "./named-query.ts";
import { DataCursorCodec } from "./cursor.ts";
import { quoteIdentifier } from "./sql-identifiers.ts";
import { DataFailure, type RunResult } from "./types.ts";

export interface NamedConnection {
  read(sql: string, maxRows?: number, values?: string[]): Promise<RunResult>;
  run(sql: string): Promise<unknown>;
}

const DEFAULT_BASE_TABLE_CACHE_MAX_ENTRIES = 256;

export class BaseTableMetadataCache {
  private readonly entries = new Map<string, ReadonlyMap<string, string>>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_BASE_TABLE_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  private key(datasetId: string, revision: number, schema: string, table: string): string {
    return `${datasetId}\0${revision}\0${schema}\0${table}`;
  }

  get(datasetId: string, revision: number, schema: string, table: string): ReadonlyMap<string, string> | undefined {
    const k = this.key(datasetId, revision, schema, table);
    const existing = this.entries.get(k);
    if (!existing) return undefined;
    this.entries.delete(k);
    this.entries.set(k, existing);
    return existing;
  }

  set(datasetId: string, revision: number, schema: string, table: string, columns: ReadonlyMap<string, string>): void {
    const k = this.key(datasetId, revision, schema, table);
    this.entries.delete(k);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(k, columns);
  }

  invalidateDataset(datasetId: string): void {
    const prefix = `${datasetId}\0`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface BaseTableCacheScope {
  cache: BaseTableMetadataCache;
  datasetId: string;
  revision: number;
}

export async function readNamedPage(
  input: MiniAppNamedRead, cursors: DataCursorCodec,
  readAt: (offset: number) => Promise<{ page: MiniAppNamedPage; hasMore: boolean }>,
): Promise<MiniAppNamedPage> {
  if (!input.scope || input.scope.length > 300 || (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0))) {
    throw new DataFailure({ code: "invalid_input", message: "Invalid Data read scope or revision." });
  }
  const position = cursors.position(input);
  if (position && input.expectedRevision !== undefined && input.expectedRevision !== position.revision) {
    throw new DataFailure({ code: "write_refused", message: "Data revision changed while paging." });
  }
  const { page, hasMore } = await readAt(position?.offset ?? 0);
  if ((position && position.revision !== page.revision) || (input.expectedRevision !== undefined && input.expectedRevision !== page.revision)) {
    throw new DataFailure({ code: "write_refused", message: "Data revision changed; restart this query group." });
  }
  const nextOffset = (position?.offset ?? 0) + page.rows.length;
  return hasMore ? { ...page, nextCursor: cursors.next(input, page.revision, nextOffset) } : page;
}

function assertBindingColumnsMatch(binding: MiniAppDataBinding, actual: ReadonlyMap<string, string>): void {
  for (const { column, sourceType } of sourceColumns(binding)) {
    if (actual.get(column) !== sourceType.toUpperCase()) {
      throw new DataFailure({ code: "spec_invalid", message: `Data source column ${column} changed or is missing.` });
    }
  }
}

export async function verifyBaseTable(
  connection: NamedConnection,
  binding: MiniAppDataBinding,
  cacheScope?: BaseTableCacheScope,
): Promise<void> {
  const cached = cacheScope?.cache.get(cacheScope.datasetId, cacheScope.revision, binding.source.schema, binding.source.table);
  if (cached) {
    assertBindingColumnsMatch(binding, cached);
    return;
  }
  const tableSql = `SELECT table_type FROM information_schema.tables
    WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ?`;
  const table = await connection.read(tableSql, 2, [binding.source.schema, binding.source.table]);
  if (table.rows.length !== 1 || table.rows[0]?.[0] !== "BASE TABLE") {
    throw new DataFailure({ code: "spec_invalid", message: "A named Data binding must reference a local base table." });
  }
  const columnSql = `SELECT column_name, data_type FROM information_schema.columns
    WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ?`;
  const columns = await connection.read(columnSql, 257, [binding.source.schema, binding.source.table]);
  if (columns.rows.length > 256) throw new DataFailure({ code: "spec_invalid", message: "Data source has too many columns." });
  const actual = new Map(columns.rows.map((row) => [String(row[0]), String(row[1]).toUpperCase()]));
  assertBindingColumnsMatch(binding, actual);
  cacheScope?.cache.set(cacheScope.datasetId, cacheScope.revision, binding.source.schema, binding.source.table, actual);
}

export async function executeNamedRead(
  connection: NamedConnection,
  input: MiniAppNamedRead,
  offset: number,
  baseTableCache?: BaseTableMetadataCache,
): Promise<{ page: MiniAppNamedPage; hasMore: boolean }> {
  const compiled = compileNamedRead(input, offset);
  await connection.run("BEGIN TRANSACTION");
  let result: RunResult;
  let revision: number;
  try {
    const revisionResult = await connection.read("SELECT revision FROM omb_data_internal.revision", 1);
    revision = Number(revisionResult.rows[0]?.[0] ?? 0);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new DataFailure({ code: "sql_error", message: "Data revision is invalid." });
    const cacheScope = baseTableCache
      ? { cache: baseTableCache, datasetId: input.binding.datasetId, revision }
      : undefined;
    await verifyBaseTable(connection, input.binding, cacheScope);
    result = await connection.read(compiled.sql, compiled.pageSize + 1, compiled.values);
    await connection.run("COMMIT");
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => undefined);
    throw error;
  }
  const rows = result.rows.slice(0, compiled.pageSize).map((row) => row.map((cell) => cell === null ? null : String(cell)));
  if (Buffer.byteLength(JSON.stringify(rows)) > 256_000) throw new DataFailure({ code: "output_too_large", message: "Named Data page exceeds 256 KB." });
  return { page: { columns: compiled.columns, rows, revision }, hasMore: result.rows.length > compiled.pageSize };
}

const EXCLUDED_SOURCE_SCHEMAS = new Set(["information_schema", "pg_catalog", "omb_results", "omb_data_internal", "temp"]);

async function describeSourceTable(connection: NamedConnection, schema: string, name: string): Promise<MiniAppSourceTable> {
  const columnsSql = `SELECT column_name, data_type FROM information_schema.columns
    WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ? ORDER BY ordinal_position`;
  const columns = await connection.read(columnsSql, 257, [schema, name]);
  if (columns.rows.length > 256) throw new DataFailure({ code: "output_too_large", message: "Data source has too many columns." });
  const count = await connection.read(`SELECT count(*) FROM ${quoteIdentifier(schema)}.${quoteIdentifier(name)}`, 1);
  const rowCount = Number(count.rows[0]?.[0] ?? 0);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) throw new DataFailure({ code: "output_too_large", message: "Data source row count exceeds the supported range." });
  return { schema, name, rowCount, columns: columns.rows.map((row) => ({ name: String(row[0]), type: String(row[1]) })) };
}

export async function readSourceTable(connection: NamedConnection, schema: string, table: string): Promise<MiniAppSourceTable | null> {
  const normalizedSchema = schema.toLowerCase();
  if (!schema || !table || EXCLUDED_SOURCE_SCHEMAS.has(normalizedSchema) || normalizedSchema.startsWith("duckdb_")) return null;
  await connection.run("BEGIN TRANSACTION");
  try {
    const tableSql = `SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ? AND table_type = 'BASE TABLE'`;
    const found = await connection.read(tableSql, 2, [schema, table]);
    const source = found.rows.length === 1 ? await describeSourceTable(connection, String(found.rows[0]![0]), String(found.rows[0]![1])) : null;
    await connection.run("COMMIT");
    return source;
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function listSourceTables(connection: NamedConnection): Promise<MiniAppSourceTable[]> {
  await connection.run("BEGIN TRANSACTION");
  try {
    const tablesSql = `SELECT table_schema, table_name FROM information_schema.tables
      WHERE table_catalog = current_database() AND table_type = 'BASE TABLE'
        AND table_schema NOT IN ('information_schema', 'pg_catalog', 'omb_results', 'omb_data_internal', 'temp')
        AND table_schema NOT LIKE 'duckdb_%'
      ORDER BY table_schema, table_name`;
    const tables = await connection.read(tablesSql, 101);
    if (tables.rows.length > 100) throw new DataFailure({ code: "output_too_large", message: "Too many Data source tables." });
    const sources: MiniAppSourceTable[] = [];
    for (const [schemaCell, nameCell] of tables.rows) {
      sources.push(await describeSourceTable(connection, String(schemaCell), String(nameCell)));
    }
    await connection.run("COMMIT");
    return sources;
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
