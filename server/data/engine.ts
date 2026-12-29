// The binding loads on first use through a dynamic require so esbuild never bundles it (the packaged app ships no
// node_modules). DuckDB's interrupt() is per connection, so each connection runs one statement at a time.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type * as DuckDB from "@duckdb/node-api";

import { DATA_LIMITS, DATA_RESULTS_SCHEMA } from "../../shared/data-surface.ts";
import type { MiniAppDataBinding, MiniAppNamedPage, MiniAppNamedRead, MiniAppSourceTable } from "../../shared/mini-app-data.ts";
import { botFolder as defaultBotFolder } from "../bot-folder.ts";
import { boxCpus } from "../box-cpus.ts";
import { boxMemory } from "../box-memory.ts";
import { instanceSettings, SMALL_BOX_DUCKDB_MIB } from "./duckdb-settings.ts";
import { DATA_DIR } from "../config.ts";
import { applicationDatabase, withApplicationWrite } from "../message-db.ts";
import { DataAdmission, DataStoreLane } from "./admission.ts";
import { DataCatalog, type DataCatalogAccess } from "./catalog.ts";
import { DataCursorCodec } from "./cursor.ts";
import { instanceSlots, InstanceBudget, type BudgetHolder } from "./instance-budget.ts";
import { closeKnownDatabases, copyDataSnapshots, listExistingBotSources, listOwnerDatasets, promoteDataStore, recoverPromotions } from "./managed-stores.ts";
import { validateDataBindings } from "./named-query.ts";
import { executeNamedRead, listSourceTables, readNamedPage, readSourceTable, verifyBaseTable, type NamedConnection } from "./named-reader.ts";
import { executeBoundTableMutation, type BoundTableMutation } from "./bound-writes.ts";
import { commitBusinessCreate, ensureRevision, readRevision } from "./revision.ts";
import { quoteIdentifier } from "./sql-identifiers.ts";
import { removeSourceStore, retainedStoreFile, storeFolder, DATA_DB_FILE } from "./storage.ts";
import { tableIdentifierParts } from "./identifiers.ts";
import {
  CLOSE_DRAIN_MS,
  COMPARABLE_TYPE,
  CONFIRM_INSTALLED_MS,
  Lane,
  NUMERIC_TYPE,
  TEMPORAL_TYPE,
  bindingFilesFound,
  closeNames,
  drainLanes,
  duckdbDirectory,
  formatEpoch,
  formatNumber,
  loadBinding,
  loadExtensions,
  missingTableName,
  quoteLiteral,
  toCount,
  type Binding,
  type Cell,
} from "./engine-helpers.ts";
import {
  DataFailure,
  type BotDatabase,
  type DataColumn,
  type DataColumnStats,
  type DataConnection,
  type DataChanged,
  type DataEngine,
  type DataHeld,
  type DataHistogram,
  type DataPage,
  type DescribeResult,
  type MaterialiseResult,
  type RunOptions,
  type RunResult,
  type DataSnapshotManifest,
} from "./types.ts";

export { CLOSE_DRAIN_MS, CONFIRM_INSTALLED_MS, Lane, bindingFilesFound, closeNames, drainLanes, duckdbDirectory, levenshtein, likePattern, loadExtensions, nativeRequire } from "./engine-helpers.ts";

type DataShut = { closed: true } | { closed: false; why: DataHeld["why"]; detail?: string };
const CLOSED: DataShut = { closed: true };

export { DATA_DB_FILE, DATA_TMP_DIR } from "./storage.ts";
const IDLE_CLOSE_MS = 10 * 60_000;
export const EXTENSION_INSTALL_TIMEOUT_MS = 5 * 60_000;
const HISTOGRAM_BINS = 20;
const SAMPLE_SCAN_ROWS = 1_000;
const STATS_CACHE_MAX = 64;
const PAGE_LIMIT_MAX = 10 * DATA_LIMITS.pageSize;
const RESULT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export interface DataEngineOptions {
  botFolder?: (botId: string) => string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  binding?: Binding;
  /** Tests: the wait before a status read that found no binding files is confirmed by loading the binding. */
  confirmInstalledMs?: number;
  /** Tests: the look for the binding's files. */
  filesFound?: (directory: string | null) => boolean;
  catalog?: DataCatalogAccess | null;
  /** Tests: the box's memory in bytes. */
  memoryBytes?: number;
  /** Tests: how long an opening waits for a busy instance on a full small box. */
  budgetWaitMs?: number;
}

export { instanceSettings, SMALL_BOX_DUCKDB_MIB } from "./duckdb-settings.ts";

export { quoteIdentifier } from "./sql-identifiers.ts";

/** Characters DuckDB never writes in a number, date or time: those can be "1e+20", "nan", "-infinity" or "0044-03-15 (BC)". */
const NEVER_IN_NUMBERS = /[dghj-mo-su-xz%_/\\'"@#&]/i;

/** True for the rows where one of `columns`, written as text, holds `filter` in any case. */
export function filterCondition(columns: readonly DataColumn[], filter: string): string {
  const possible = NEVER_IN_NUMBERS.test(filter)
    ? columns.filter(({ type }) => type.endsWith("]") || !(NUMERIC_TYPE.test(type) || TEMPORAL_TYPE.test(type)))
    : columns;
  const wanted = quoteLiteral(filter);
  return possible.map(({ name }) => `contains(lower(CAST(${quoteIdentifier(name)} AS VARCHAR)), lower(${wanted}))`).join(" OR ") || "false";
}

interface Open {
  binding: Binding;
  instance: DuckDB.DuckDBInstance;
  lanes: Record<DataConnection, Lane>;
  reserved: Set<string>;
}

interface CatalogEntry {
  catalog: string;
  schema: string;
  name: string;
  type: string;
  qualifyCatalog?: true;
}

class BotDb implements BotDatabase, BudgetHolder {
  private state: Promise<Open> | null = null;
  private closing: Promise<DataShut> | null = null;
  /** The instance a close could not let go of: still open on the file, so the next statement uses it, never a second one. */
  private kept: Promise<Open> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private inFlight = 0;
  lastUsed = 0;
  private readonly statsCache = new Map<string, DataColumnStats>();
  private statsRevision = 0;
  private readonly storeLane = new DataStoreLane();
  private folderPath: string;
  private managed: boolean;
  private revoked = false;
  private unsafe: DataShut | null = null;

  readonly botId: string;
  private readonly engine: Engine;
  constructor(botId: string, folder: string, engine: Engine, managed = false) { this.botId = botId; this.folderPath = folder; this.engine = engine; this.managed = managed; }

  relocate(folder: string): void { this.folderPath = folder; this.managed = true; }

  revoke(): void { this.revoked = true; }

  private open(): Promise<Open> {
    this.engine.requireReady();
    if (this.revoked || this.unsafe) throw new DataFailure({ code: "engine_unavailable", message: "This Data store is closed; resolve it again." });
    if (!this.state) {
      // The file admits one instance per process: a reopen waits for a close that may still be draining, and after a close
      // that could not let go of the instance it goes on with that one.
      const previous = this.closing ?? Promise.resolve(CLOSED);
      const opening = previous.then((shut) => (shut.closed || !this.kept ? this.openNow() : this.kept));
      this.state = opening;
      opening.catch(() => {
        if (this.state === opening) this.state = null;
      });
    }
    this.touch();
    return this.state;
  }

  private async openNow(): Promise<Open> {
    const binding = this.engine.binding();
    const folder = this.folderPath;
    if (!this.managed) mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = this.managed ? retainedStoreFile(folder) : join(folder, DATA_DB_FILE);
    const memoryBytes = this.engine.memoryBytes();
    const settings = instanceSettings(folder, this.engine.dataDir, binding.version(), this.engine.env, { cpus: boxCpus(), memoryBytes });
    await this.engine.budget(memoryBytes).admit(this);
    let instance: DuckDB.DuckDBInstance;
    try {
      instance = await binding.DuckDBInstance.create(file, settings);
    } catch (error) {
      this.engine.budget(memoryBytes).release(this);
      throw error;
    }
    let bot: DuckDB.DuckDBConnection | undefined;
    let panel: DuckDB.DuckDBConnection | undefined;
    try {
      bot = await instance.connect();
      panel = await instance.connect();
      // A real schema: temp tables would be invisible to the panel's connection.
      await bot.run(`CREATE SCHEMA IF NOT EXISTS ${DATA_RESULTS_SCHEMA}`);
      const keywords = await bot.runAndReadAll("SELECT keyword_name FROM duckdb_keywords() WHERE keyword_category = 'reserved'");
      const reserved = new Set(keywords.getRowsJson().map((row) => String(row[0]).toLowerCase()));
      return { binding, instance, lanes: { bot: new Lane(bot), panel: new Lane(panel) }, reserved };
    } catch (error) {
      bot?.closeSync();
      panel?.closeSync();
      instance.closeSync();
      this.engine.budget(memoryBytes).release(this);
      throw error;
    }
  }

  private touch(): void {
    this.lastUsed = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight > 0) this.touch();
      else void this.close();
    }, this.engine.idleMs);
    this.idleTimer.unref();
  }

  /** In flight from its first statement to its last, so the budget never closes the instance between them. */
  private async hold<T>(work: () => Promise<T>): Promise<T> {
    this.inFlight++;
    try { return await work(); } finally { this.inFlight--; this.touch(); if (this.inFlight === 0) this.engine.settled(); }
  }

  private async statement<T>(connection: DataConnection, sql: string, options: { timeoutMs?: number; signal?: AbortSignal; readOnly?: boolean; resultCleanup?: true }, work: (open: Open, conn: DuckDB.DuckDBConnection) => Promise<T>): Promise<T> {
    this.inFlight++;
    try {
      const shared = options.resultCleanup === true || (options.readOnly ?? /^(?:SELECT|SHOW|DESCRIBE)\b/i.test(sql.trim()));
      return await this.engine.admission.enter(() => this.storeLane.run(shared, async () => {
        const open = await this.open();
        return open.lanes[connection].run(sql, options, (conn) => work(open, conn));
      }));
    } catch (error) {
      if (error instanceof DataFailure && error.error.code === "table_not_found" && !error.error.candidates) {
        const wanted = missingTableName(error.error.message);
        if (wanted) error.error.candidates = await this.candidates(wanted).catch(() => []);
      }
      throw error;
    } finally {
      this.inFlight--;
      this.touch();
      if (this.inFlight === 0) this.engine.settled();
    }
  }

  private cells(binding: Binding, chunk: DuckDB.DuckDBDataChunk): Cell[][] {
    const json = binding.JsonDuckDBValueConverter;
    return chunk.convertRows<Cell>((value, type) => {
      if (value === null) return null;
      if (type.typeId === binding.DuckDBTypeId.BLOB) return `<blob ${(value as DuckDB.DuckDBBlobValue).bytes.length} bytes>`;
      const converted = json(value, type, json);
      return converted !== null && typeof converted === "object" ? JSON.stringify(converted) : converted;
    }) as Cell[][];
  }

  private resultColumns(result: DuckDB.DuckDBResult): DataColumn[] {
    return Array.from({ length: result.columnCount }, (_, i) => ({ name: result.columnName(i), type: result.columnType(i).toString() }));
  }

  private async read(open: Open, conn: DuckDB.DuckDBConnection, sql: string, maxRows = Infinity, values?: DuckDB.DuckDBValue[]): Promise<RunResult> {
    const started = performance.now();
    const result = await conn.run(sql, values);
    if (result.statementType !== open.binding.StatementType.SELECT && result.statementType !== open.binding.StatementType.EXPLAIN) {
      this.statsCache.clear();
      this.statsRevision++;
    }
    const rows: Cell[][] = [];
    for (let i = 0; i < result.chunkCount && rows.length < maxRows; i++) {
      for (const row of this.cells(open.binding, result.getChunk(i))) {
        if (rows.length >= maxRows) break;
        rows.push(row);
      }
    }
    return { columns: this.resultColumns(result), rows, rowCount: result.rowCount, truncated: rows.length < result.rowCount, elapsedMs: Math.round(performance.now() - started) };
  }

  run(...args: Parameters<BotDb["runHeld"]>) { return this.hold(() => this.runHeld(...args)); }
  private async runHeld(sql: string, options: RunOptions): Promise<RunResult> {
    const maxRows = options.maxRows === undefined ? Infinity : Math.max(0, options.maxRows);
    await this.loadExtensions(options);
    if (options.businessMutation) return this.businessCreate(sql, options);
    return this.statement(options.connection, sql, options, (open, conn) => this.read(open, conn, sql, maxRows));
  }

  private async businessCreate(sql: string, options: RunOptions): Promise<RunResult> {
    return this.statement(options.connection, sql, options, async (open, conn) => {
      await ensureRevision((statement) => conn.run(statement));
      const { result, revision } = await commitBusinessCreate(sql, options.maxRows ?? Infinity,
        (statement, limit) => this.read(open, conn, statement, limit), (statement) => conn.run(statement));
      this.engine.changed(this, revision);
      return result;
    });
  }

  revision(): Promise<number> {
    const sql = "SELECT revision FROM omb_data_internal.revision";
    return this.statement("panel", sql, { readOnly: false }, async (open, conn) =>
      readRevision((statement) => this.read(open, conn, statement, 1), (statement) => conn.run(statement)));
  }

  async revisionForBarrier(): Promise<number> {
    const open = await this.open();
    const sql = "SELECT revision FROM omb_data_internal.revision";
    return open.lanes.panel.run(sql, {}, async (conn) =>
      readRevision((statement) => this.read(open, conn, statement, 1), (statement) => conn.run(statement)));
  }

  private namedConnection(open: Open, conn: DuckDB.DuckDBConnection): NamedConnection {
    return { read: (sql, maxRows, values) => this.read(open, conn, sql, maxRows, values), run: (sql) => conn.run(sql) };
  }

  validateBinding(binding: MiniAppDataBinding): Promise<void> {
    validateDataBindings([binding]);
    const sql = "Validate named Data source";
    return this.statement("panel", sql, { readOnly: true }, async (open, conn) => verifyBaseTable(this.namedConnection(open, conn), binding));
  }

  namedRead(input: MiniAppNamedRead, offset: number): Promise<{ page: MiniAppNamedPage; hasMore: boolean }> {
    return this.statement("panel", "Named Data read", { timeoutMs: DATA_LIMITS.sqlTimeoutMs, readOnly: true }, async (open, conn) =>
      executeNamedRead(this.namedConnection(open, conn), input, offset));
  }

  listSourceTables(): Promise<MiniAppSourceTable[]> {
    return this.statement("panel", "List Data source tables", { readOnly: true }, async (open, conn) =>
      listSourceTables(this.namedConnection(open, conn)));
  }

  readSourceTable(schema: string, table: string): Promise<MiniAppSourceTable | null> {
    return this.statement("panel", "Read Data source table", { readOnly: true }, async (open, conn) =>
      readSourceTable(this.namedConnection(open, conn), schema, table));
  }

  async mutateBoundRows(mutation: BoundTableMutation): Promise<{ affectedRows: number; revision: number }> {
    const label = `Bound ${mutation.kind} ${mutation.schema}.${mutation.table}`;
    return this.statement("bot", label, { timeoutMs: DATA_LIMITS.sqlTimeoutMs, readOnly: false }, async (open, conn) => {
      const outcome = await executeBoundTableMutation({
        read: (sql, maxRows, values) => this.read(open, conn, sql, maxRows, values),
        run: (sql, values) => conn.run(sql, values),
      }, mutation);
      this.statsCache.clear();
      this.statsRevision++;
      this.engine.changed(this, outcome.revision);
      return outcome;
    });
  }

  /** A first-time INSTALL is a download, so extensions load as their own step, off the statement's timeout. */
  private async loadExtensions(options: RunOptions): Promise<void> {
    const extensions = options.extensions ?? [];
    if (!extensions.length) return;
    const label = extensions.map((extension) => `INSTALL ${extension} FROM core`).join("; ");
    await this.statement(options.connection, label, { timeoutMs: EXTENSION_INSTALL_TIMEOUT_MS, signal: options.signal }, (_open, conn) => loadExtensions(conn, extensions));
  }

  async materialise(sql: string, name: string, options: RunOptions): Promise<MaterialiseResult> {
    if (!RESULT_NAME.test(name)) throw new DataFailure({ code: "invalid_input", message: `Result name "${name}" must be a plain identifier (letters, digits, underscore).` });
    const table = `${DATA_RESULTS_SCHEMA}.${name}`;
    const body = sql.trim().replace(/;+\s*$/, "");
    const create = `CREATE OR REPLACE TABLE ${table} AS ${body}`;
    return this.statement(options.connection, sql, { ...options, readOnly: false }, async (open, conn) => {
      const started = performance.now();
      const created = await this.read(open, conn, create);
      const described = await this.read(open, conn, `DESCRIBE ${table}`);
      return {
        table,
        columns: described.rows.map((row) => ({ name: String(row[0]), type: String(row[1]) })),
        rowCount: toCount(created.rows[0]?.[0] ?? 0),
        elapsedMs: Math.round(performance.now() - started),
      };
    });
  }

  async dropResult(name: string, connection: DataConnection = "bot"): Promise<void> {
    if (!RESULT_NAME.test(name)) throw new DataFailure({ code: "invalid_input", message: `Result name "${name}" must be a plain identifier (letters, digits, underscore).` });
    const sql = `DROP TABLE IF EXISTS ${DATA_RESULTS_SCHEMA}.${name}`;
    await this.statement(connection, sql, { resultCleanup: true }, (open, conn) => this.read(open, conn, sql));
  }

  private async catalog(connection: DataConnection = "panel", temporary = false): Promise<CatalogEntry[]> {
    const catalogs = temporary ? "(table_catalog = current_database() OR table_catalog = 'temp')" : "table_catalog = current_database()";
    const sql = `SELECT table_catalog, table_schema, table_name, table_type FROM information_schema.tables WHERE ${catalogs} AND table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`;
    const result = await this.statement(connection, sql, {}, (open, conn) => this.read(open, conn, sql));
    return result.rows.map((row) => ({ catalog: String(row[0]), schema: String(row[1]), name: String(row[2]), type: String(row[3]) }));
  }

  private displayName(entry: CatalogEntry): string {
    return entry.schema === "main" ? entry.name : `${entry.schema}.${entry.name}`;
  }

  private qualified(entry: CatalogEntry, reserved: Set<string>): string {
    const part = (name: string) => (PLAIN_IDENTIFIER.test(name) && !reserved.has(name) ? name : quoteIdentifier(name));
    return `${entry.qualifyCatalog || entry.catalog === "temp" ? `${part(entry.catalog)}.` : ""}${part(entry.schema)}.${part(entry.name)}`;
  }

  private splitIdentifier(text: string): string[] {
    const parts: string[] = [];
    let current = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"') {
        if (quoted && text[i + 1] === '"') { current += '"'; i++; }
        else quoted = !quoted;
      } else if (char === "." && !quoted) {
        parts.push(current);
        current = "";
      } else current += char;
    }
    parts.push(current);
    return parts.map((part) => part.trim());
  }

  private async lookup(name: string, connection: DataConnection = "panel"): Promise<CatalogEntry> {
    const parts = tableIdentifierParts(name) ?? this.splitIdentifier(name.trim());
    const table = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] : undefined;
    const catalog = parts.length === 3 ? parts[0] : undefined;
    if (!table) throw new DataFailure({ code: "invalid_input", message: "A table name is required." });
    if (parts.length > 3) throw new DataFailure({ code: "invalid_input", message: "A table name has at most three identifier parts." });
    const entries = await this.catalog(connection, true);
    const inCatalog = catalog === undefined ? entries : entries.filter((entry) => entry.catalog.toLowerCase() === catalog.toLowerCase());
    const inSchema = schema ? inCatalog.filter((entry) => entry.schema === schema || entry.schema.toLowerCase() === schema.toLowerCase()) : inCatalog;
    const rank = (entry: CatalogEntry) => (entry.schema === "main" ? 0 : entry.schema === DATA_RESULTS_SCHEMA ? 1 : 2);
    const exact = inSchema.filter((entry) => entry.name === table).sort((x, y) => rank(x) - rank(y));
    const folded = inSchema.filter((entry) => entry.name.toLowerCase() === table.toLowerCase()).sort((x, y) => rank(x) - rank(y));
    const found = folded.find((entry) => entry.catalog === "temp") ?? exact[0] ?? folded[0];
    if (found) return catalog === undefined ? found : { ...found, qualifyCatalog: true };
    throw new DataFailure({
      code: "table_not_found",
      message: `Table ${name.trim()} does not exist.`,
      candidates: closeNames(table, entries.map((entry) => this.displayName(entry))),
    });
  }

  private async candidates(wanted: string): Promise<string[]> {
    const entries = await this.catalog();
    const table = this.splitIdentifier(wanted).pop() ?? wanted;
    return closeNames(table, entries.map((entry) => this.displayName(entry)));
  }

  resolveTable(...args: Parameters<BotDb["resolveTableHeld"]>) { return this.hold(() => this.resolveTableHeld(...args)); }
  private async resolveTableHeld(name: string, connection: DataConnection = "panel"): Promise<string> {
    const entry = await this.lookup(name, connection);
    const open = await this.open();
    return this.qualified(entry, open.reserved);
  }

  private async columnsOf(connection: DataConnection, from: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<DataColumn[]> {
    // DESCRIBE takes a table name or a query, not a parenthesised subquery.
    const sql = from.startsWith("(") ? `DESCRIBE SELECT * FROM ${from}` : `DESCRIBE ${from}`;
    const result = await this.statement(connection, sql, options, (open, conn) => this.read(open, conn, sql));
    return result.rows.map((row) => ({ name: String(row[0]), type: String(row[1]) }));
  }

  /** Two passes rather than SUMMARIZE, which is 10-25x slower. */
  private async aggregate(connection: DataConnection, from: string, columns: DataColumn[], options: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ rowCount: number; columns: DataColumn[] }> {
    const countSql = `SELECT count(*) FROM ${from}`;
    const count = await this.statement(connection, countSql, options, (open, conn) => this.read(open, conn, countSql));
    const rowCount = toCount(count.rows[0]?.[0] ?? 0);
    const enriched: DataColumn[] = columns.map((column) => ({ ...column }));
    if (!columns.length) return { rowCount, columns: enriched };

    const nullsSql = `SELECT ${columns.map((column) => `count(${quoteIdentifier(column.name)}), approx_count_distinct(${quoteIdentifier(column.name)})`).join(", ")} FROM ${from}`;
    const nulls = await this.statement(connection, nullsSql, options, (open, conn) => this.read(open, conn, nullsSql));
    const nullRow = nulls.rows[0] ?? [];
    enriched.forEach((column, i) => {
      const nonNull = toCount(nullRow[i * 2] ?? 0);
      column.nullPct = rowCount ? Math.round(((rowCount - nonNull) / rowCount) * 1000) / 10 : 0;
      column.approxUnique = toCount(nullRow[i * 2 + 1] ?? 0);
    });

    const comparable = enriched.filter((column) => COMPARABLE_TYPE.test(column.type));
    if (comparable.length) {
      const rangeSql = `SELECT ${comparable.map((column) => `CAST(min(${quoteIdentifier(column.name)}) AS VARCHAR), CAST(max(${quoteIdentifier(column.name)}) AS VARCHAR)`).join(", ")} FROM ${from}`;
      const range = await this.statement(connection, rangeSql, options, (open, conn) => this.read(open, conn, rangeSql));
      const rangeRow = range.rows[0] ?? [];
      comparable.forEach((column, i) => {
        column.min = rangeRow[i * 2] === undefined ? null : (rangeRow[i * 2] as string | null);
        column.max = rangeRow[i * 2 + 1] === undefined ? null : (rangeRow[i * 2 + 1] as string | null);
      });
    }
    return { rowCount, columns: enriched };
  }

  private async source(target: string, connection: DataConnection): Promise<string> {
    const text = target.trim().replace(/;+\s*$/, "");
    const displayName = /^[\w."$ -]+$/.test(text) && !/\s(?:from|select|with|values)\s/i.test(text) && !/^(?:select|with|from|values|pivot|unpivot|show|describe)\b/i.test(text);
    if (tableIdentifierParts(text) || displayName) return this.resolveTable(text, connection);
    return `(${text}) AS omb_described`;
  }

  describe(...args: Parameters<BotDb["describeHeld"]>) { return this.hold(() => this.describeHeld(...args)); }
  private async describeHeld(target: string, options: RunOptions): Promise<DescribeResult> {
    const from = await this.source(target, options.connection);
    const all = await this.columnsOf(options.connection, from, options);
    const profiled = all.slice(0, DATA_LIMITS.describeColumnsMax);
    const { rowCount, columns } = await this.aggregate(options.connection, from, profiled, options);
    if (profiled.length) {
      const samplesSql = `SELECT ${profiled.map((column) => `list(DISTINCT CAST(${quoteIdentifier(column.name)} AS VARCHAR)) FILTER (WHERE ${quoteIdentifier(column.name)} IS NOT NULL)[1:${DATA_LIMITS.sampleValues}]`).join(", ")} FROM (SELECT * FROM ${from} LIMIT ${SAMPLE_SCAN_ROWS})`;
      const samples = await this.statement(options.connection, samplesSql, options, (open, conn) => this.read(open, conn, samplesSql));
      const sampleRow = samples.rows[0] ?? [];
      columns.forEach((column, i) => {
        const cell = sampleRow[i];
        let values: unknown;
        try { values = typeof cell === "string" ? JSON.parse(cell) : cell; } catch { values = []; }
        column.sample = Array.isArray(values) ? values.map((value) => String(value).slice(0, DATA_LIMITS.sampleChars)) : [];
      });
    }
    return { rowCount, columns: [...columns, ...all.slice(DATA_LIMITS.describeColumnsMax)] };
  }

  stats(...args: Parameters<BotDb["statsHeld"]>) { return this.hold(() => this.statsHeld(...args)); }
  private async statsHeld(table: string, options: { signal?: AbortSignal } = {}): Promise<DataColumnStats> {
    const revision = this.statsRevision;
    const entry = await this.lookup(table);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const countSql = `SELECT count(*) FROM ${from}`;
    const count = await this.statement("panel", countSql, options, (o, conn) => this.read(o, conn, countSql));
    const rowCount = toCount(count.rows[0]?.[0] ?? 0);
    const key = `${from}\u0000${rowCount}`;
    const cached = this.statsCache.get(key);
    if (cached) return cached;
    const columns = await this.columnsOf("panel", from, options);
    const aggregated = await this.aggregate("panel", from, columns, options);
    const stats: DataColumnStats = { table: this.displayName(entry), rowCount: aggregated.rowCount, columns: aggregated.columns };
    if (this.statsCache.size >= STATS_CACHE_MAX) this.statsCache.clear();
    if (revision === this.statsRevision) this.statsCache.set(key, stats);
    return stats;
  }

  histogram(...args: Parameters<BotDb["histogramHeld"]>) { return this.hold(() => this.histogramHeld(...args)); }
  private async histogramHeld(table: string, column: string, options: { bins?: number; signal?: AbortSignal } = {}): Promise<DataHistogram> {
    const entry = await this.lookup(table);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const columns = await this.columnsOf("panel", from, options);
    const found = columns.find((c) => c.name === column) ?? columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
    if (!found) throw new DataFailure({ code: "invalid_input", message: `Column "${column}" is not in ${this.displayName(entry)}.`, candidates: closeNames(column, columns.map((c) => c.name)) });
    const bins = Math.max(1, Math.min(200, Math.floor(options.bins ?? HISTOGRAM_BINS)));
    const id = quoteIdentifier(found.name);
    const numeric = NUMERIC_TYPE.test(found.type);
    const temporal = !numeric && TEMPORAL_TYPE.test(found.type);
    const result: DataHistogram = { table: this.displayName(entry), column: found.name, bins: [] };

    if (numeric || temporal) {
      const sourceId = `omb_source.${id}`;
      const value = numeric ? `CAST(${sourceId} AS DOUBLE)` : `epoch(CAST(${sourceId} AS TIMESTAMP))`;
      // NaN/infinity cannot define a finite bucket. Infinite dates produce
      // NULL epochs; they must not be counted in the constant/first bucket.
      const finite = `isfinite(${value})`;
      const sql = `WITH omb_range AS (SELECT min(${value}) AS lo, max(${value}) AS hi FROM ${from} AS omb_source WHERE ${finite})
SELECT LEAST(coalesce(floor((${value} - omb_range.lo) / nullif(omb_range.hi - omb_range.lo, 0) * ${bins}), 0), ${bins - 1})::INTEGER AS bin, count(*) AS n, min(omb_range.lo), min(omb_range.hi)
FROM ${from} AS omb_source, omb_range WHERE ${finite} GROUP BY bin ORDER BY bin`;
      const rows = (await this.statement("panel", sql, options, (o, conn) => this.read(o, conn, sql))).rows;
      if (!rows.length) return result;
      const lo = Number(rows[0][2]);
      const hi = Number(rows[0][3]);
      const width = (hi - lo) / bins;
      const counts = new Map(rows.map((row) => [toCount(row[0]), toCount(row[1])]));
      const label = (i: number) => {
        const start = lo + i * width;
        if (temporal) return formatEpoch(start, found.type.startsWith("DATE"));
        return width ? `${formatNumber(start)} – ${formatNumber(start + width)}` : formatNumber(lo);
      };
      const shown = width ? bins : 1;
      result.bins = Array.from({ length: shown }, (_, i) => ({ label: label(i), count: counts.get(i) ?? 0 }));
      return result;
    }

    const sql = `SELECT CAST(${id} AS VARCHAR) AS v, count(*) AS n FROM ${from} WHERE ${id} IS NOT NULL GROUP BY v ORDER BY n DESC, v LIMIT ${bins}`;
    const rows = (await this.statement("panel", sql, options, (o, conn) => this.read(o, conn, sql))).rows;
    result.bins = rows.map((row) => ({ label: String(row[0]).slice(0, 2 * DATA_LIMITS.sampleChars), count: toCount(row[1]) }));
    return result;
  }

  page(...args: Parameters<BotDb["pageHeld"]>) { return this.hold(() => this.pageHeld(...args)); }
  private async pageHeld(target: string, options: { offset: number; limit: number; sort?: { column: string; direction: "asc" | "desc" }; filter?: string; filterColumn?: string; signal?: AbortSignal }): Promise<DataPage> {
    const entry = await this.lookup(target);
    const open = await this.open();
    const from = this.qualified(entry, open.reserved);
    const columns = await this.columnsOf("panel", from, options);
    const offset = Math.max(0, Math.floor(options.offset) || 0);
    const limit = Math.max(1, Math.min(PAGE_LIMIT_MAX, Math.floor(options.limit) || DATA_LIMITS.pageSize));

    const filterColumns = options.filterColumn === undefined ? columns : columns.filter((column) => column.name === options.filterColumn);
    if (options.filterColumn !== undefined && !filterColumns.length) throw new DataFailure({ code: "invalid_input", message: `Cannot filter by "${options.filterColumn}": not a column of ${this.displayName(entry)}.`, candidates: closeNames(options.filterColumn, columns.map((column) => column.name)) });
    const filter = options.filter?.trim();
    const where = filter ? ` WHERE ${filterCondition(filterColumns, filter)}` : "";

    // With preserve_insertion_order off a scan's order is not fixed: rowid keeps a table's pages stable. Views have no rowid.
    const tiebreak = entry.type === "VIEW" ? [] : ["rowid"];
    const order: string[] = [];
    if (options.sort) {
      const sortColumn = columns.find((c) => c.name === options.sort!.column) ?? columns.find((c) => c.name.toLowerCase() === options.sort!.column.toLowerCase());
      if (!sortColumn) throw new DataFailure({ code: "invalid_input", message: `Cannot sort by "${options.sort.column}": not a column of ${this.displayName(entry)}.`, candidates: closeNames(options.sort.column, columns.map((c) => c.name)) });
      order.push(`${quoteIdentifier(sortColumn.name)} ${options.sort.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`);
    }
    order.push(...tiebreak);
    const orderBy = order.length ? ` ORDER BY ${order.join(", ")}` : "";

    const countSql = `SELECT count(*) FROM ${from}${where}`;
    const pageSql = `SELECT * FROM ${from}${where}${orderBy} LIMIT ${limit} OFFSET ${offset}`;
    const sql = `${countSql};\n${pageSql}`;
    return this.statement("panel", sql, options, async (o, conn) => {
      const count = await this.read(o, conn, countSql);
      const rows = await this.read(o, conn, pageSql);
      return { columns, rows: rows.rows, rowCount: toCount(count.rows[0]?.[0] ?? 0), offset };
    });
  }

  listTables(...args: Parameters<BotDb["listTablesHeld"]>) { return this.hold(() => this.listTablesHeld(...args)); }
  private async listTablesHeld(): Promise<Array<{ name: string; sqlName?: string; rowCount: number; columns: DataColumn[] }>> {
    const entries = (await this.catalog()).filter((entry) => entry.schema !== DATA_RESULTS_SCHEMA && entry.schema !== "omb_data_internal");
    if (!entries.length) return [];
    const open = await this.open();
    const columnsSql = "SELECT table_schema, table_name, column_name, data_type FROM information_schema.columns WHERE table_catalog = current_database() ORDER BY table_schema, table_name, ordinal_position";
    const columnRows = await this.statement("panel", columnsSql, {}, (o, conn) => this.read(o, conn, columnsSql));
    const columnsByTable = new Map<string, DataColumn[]>();
    for (const row of columnRows.rows) {
      const key = `${row[0]}\u0000${row[1]}`;
      const list = columnsByTable.get(key) ?? [];
      list.push({ name: String(row[2]), type: String(row[3]) });
      columnsByTable.set(key, list);
    }
    const countSql = `SELECT ${entries.map((entry) => `(SELECT count(*) FROM ${this.qualified(entry, open.reserved)})`).join(", ")}`;
    const counts = await this.statement("panel", countSql, {}, (o, conn) => this.read(o, conn, countSql));
    const countRow = counts.rows[0] ?? [];
    return entries.map((entry, i) => {
      const qualified = this.qualified(entry, open.reserved);
      return {
        name: this.displayName(entry),
        sqlName: entry.schema === "main" ? qualified.slice("main.".length) : qualified,
        rowCount: toCount(countRow[i] ?? 0),
        columns: columnsByTable.get(`${entry.schema}\u0000${entry.name}`) ?? [],
      };
    });
  }

  interrupt(connection: DataConnection): void {
    if (!this.state) return;
    void this.state.then((open) => open.lanes[connection].interrupt(), () => undefined);
  }

  async close(strict = false): Promise<void> {
    const shut = await this.shut(strict);
    if (strict && !shut.closed) {
      if (shut.why === "running") throw new DataFailure({ code: "timeout", message: "Data store did not drain before its safety barrier." });
      throw new DataFailure({ code: "sql_error", message: shut.detail ?? "Data store failed to close cleanly." });
    }
  }

  /** Closed, or why the instance is still open: a statement that did not stop, or a close that failed. */
  async shut(strict = false): Promise<DataShut> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const pending = this.state;
    if (!pending) {
      const waited = this.closing ? await this.closing : CLOSED;
      if (this.unsafe) return this.unsafe;
      return waited;
    }
    this.state = null;
    this.statsCache.clear();
    const closing = (async (): Promise<DataShut> => {
      let open: Open;
      try { open = await pending; } catch { return CLOSED; }
      const shut = await this.closeOpen(open, strict);
      if (shut.closed) {
        this.kept = null;
        this.engine.released(this);
      } else if (strict) {
        this.unsafe = shut;
      } else {
        this.kept = pending;
        if (!this.state) this.state = pending;
      }
      return shut;
    })();
    this.closing = closing;
    try { return await closing; } finally { if (this.closing === closing) this.closing = null; }
  }

  private async closeOpen(open: Open, strict: boolean): Promise<DataShut> {
    // Closing a connection with a statement in flight is undefined: interrupt first, then let the lanes drain.
    for (const lane of Object.values(open.lanes)) { try { lane.interrupt(); } catch { /* the drain below decides */ } }
    if (!await drainLanes(Object.values(open.lanes), CLOSE_DRAIN_MS)) {
      console.warn(`data: ${this.botId}'s database still had a statement running after ${CLOSE_DRAIN_MS} ms; its handles are left to the process`);
      return { closed: false, why: "running" };
    }
    if (strict) {
      try { await open.lanes.bot.run("CHECKPOINT", { timeoutMs: CLOSE_DRAIN_MS }, async (conn) => { await conn.run("CHECKPOINT"); }); }
      catch (error) {
        const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
        console.warn(`data: ${this.botId}'s database failed CHECKPOINT: ${detail}`);
        return { closed: false, why: "failed", detail };
      }
    }
    try {
      for (const lane of Object.values(open.lanes)) lane.connection.closeSync();
      // The last close writes the WAL into the file and removes it: the file then holds every table on its own.
      open.instance.closeSync();
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
      console.warn(`data: ${this.botId}'s database did not close: ${detail}`);
      return { closed: false, why: "failed", detail };
    }
    return CLOSED;
  }

  get isOpen(): boolean { return this.state !== null; }
  get idle(): boolean { return this.state !== null && this.inFlight === 0; }
}

class Engine implements DataEngine {
  private readonly databases = new Map<string, BotDb>();
  private readonly storeDatabases = new Map<string, BotDb>();
  private readonly catalog: DataCatalog | null;
  private recovery: Promise<void> | null = null;
  private recoveryHandle: unknown = null;
  private blocked = false;
  private readonly listeners = new Set<(event: DataChanged) => void>();
  private readonly datasetByDb = new WeakMap<BotDb, string>();
  private readonly revisionByDataset = new Map<string, number>();
  private cursors = new DataCursorCodec();
  readonly admission = new DataAdmission();
  private loaded: { binding: Binding } | { reason: string } | null = null;
  /** What installed() answered before anything loaded the binding; null until it is asked. */
  private told: boolean | null = null;
  private confirming: ReturnType<typeof setTimeout> | null = null;
  private readonly installedListeners = new Set<() => void>();
  private readonly confirmInstalledMs: number;
  private readonly filesFound: (directory: string | null) => boolean;
  private readonly boxBytes: number | undefined;
  private readonly budgetWaitMs: number | undefined;
  private instanceBudget: InstanceBudget | null = null;
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
  readonly idleMs: number;
  readonly folder: (botId: string) => string;

  constructor(options: DataEngineOptions) {
    this.env = options.env ?? process.env;
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.idleMs = options.idleMs ?? IDLE_CLOSE_MS;
    this.confirmInstalledMs = options.confirmInstalledMs ?? CONFIRM_INSTALLED_MS;
    this.filesFound = options.filesFound ?? bindingFilesFound;
    this.folder = options.botFolder ?? defaultBotFolder;
    this.boxBytes = options.memoryBytes;
    this.budgetWaitMs = options.budgetWaitMs;
    const catalog = options.catalog === undefined && options.dataDir === undefined && options.botFolder === undefined
      ? { getDatabase: applicationDatabase, withWrite: withApplicationWrite }
      : options.catalog;
    this.catalog = catalog ? new DataCatalog(catalog) : null;
    if (options.binding) this.loaded = { binding: options.binding };
  }

  private requireCatalog(): DataCatalog {
    if (!this.catalog) throw new DataFailure({ code: "engine_unavailable", message: "The Data catalog is unavailable." });
    return this.catalog;
  }

  private async recover(): Promise<void> {
    if (!this.catalog) return;
    const handle = this.catalog.currentDatabase();
    if (handle !== this.recoveryHandle) {
      const hadHandle = this.recoveryHandle !== null;
      this.recoveryHandle = handle;
      this.blocked = true;
      this.recovery = this.admission.barrier(async () => {
        if (hadHandle) {
          await closeKnownDatabases(this.databases.values(), this.storeDatabases.values(), true);
          this.databases.clear(); this.storeDatabases.clear(); this.revisionByDataset.clear(); this.cursors = new DataCursorCodec();
        }
        await recoverPromotions(this.catalog!, this.dataDir, this.folder);
        this.blocked = false;
      });
    }
    if (!this.recovery) {
      this.recovery = this.admission.barrier(async () => {
        await recoverPromotions(this.catalog!, this.dataDir, this.folder);
        this.blocked = false;
      });
    }
    await this.recovery;
  }

  changed(database: BotDb, revision: number): void {
    const datasetId = this.datasetByDb.get(database);
    if (!datasetId) return;
    this.revisionByDataset.set(datasetId, revision);
    for (const listener of this.listeners) {
      try { listener({ datasetId, revision }); }
      catch (error) { console.warn("data: change listener failed", error); }
    }
  }

  requireReady(): void { if (this.blocked) throw new DataFailure({ code: "engine_unavailable", message: "Data promotion recovery is required before this store can be used." }); }

  onChanged(listener: (event: DataChanged) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  memoryBytes(): number { return this.boxBytes ?? boxMemory().bytes; }
  budget(memoryBytes: number): InstanceBudget {
    return (this.instanceBudget ??= new InstanceBudget(instanceSlots(memoryBytes, SMALL_BOX_DUCKDB_MIB * 1024 ** 2, this.env), this.budgetWaitMs));
  }
  settled(): void { this.instanceBudget?.settled(); }
  released(db: BotDb): void { this.instanceBudget?.release(db); }

  private load(): { binding: Binding } | { reason: string } {
    if (this.loaded) return this.loaded;
    const directory = duckdbDirectory(this.env);
    try {
      this.loaded = { binding: loadBinding(directory) };
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0].trim();
      const where = directory ? `from ${directory}` : "from the server's node_modules";
      const action = directory
        ? "Reinstall OpenMausBot, or point OMB_DUCKDB_DIR at a folder holding node_modules/@duckdb."
        : "Run pnpm install, or set OMB_DUCKDB_DIR to a folder holding node_modules/@duckdb.";
      this.loaded = { reason: `DuckDB did not load ${where}: ${detail}. ${action}` };
    }
    if (this.told !== null && this.told !== ("binding" in this.loaded)) queueMicrotask(() => { for (const listener of this.installedListeners) listener(); });
    return this.loaded;
  }

  binding(): Binding {
    const loaded = this.load();
    if ("binding" in loaded) return loaded.binding;
    throw new DataFailure({ code: "engine_unavailable", message: loaded.reason });
  }

  unavailable(): string | null { const loaded = this.load(); return "reason" in loaded ? loaded.reason : null; }

  installed(): boolean {
    if (this.loaded) return "binding" in this.loaded;
    if (this.told !== null) return this.told;
    const found = this.told = this.filesFound(duckdbDirectory(this.env));
    // Files in place: the first statement loads the binding, and a load that fails tells the listeners then. Files not
    // found hide the tools, so nothing would ever load them: that answer is confirmed by a load, which fails fast.
    if (!found && !this.confirming) {
      this.confirming = setTimeout(() => { this.load(); }, this.confirmInstalledMs);
      this.confirming.unref?.();
    }
    return found;
  }

  onInstalledChange(listener: () => void): void {
    this.installedListeners.add(listener);
  }

  async forBot(botId: string): Promise<BotDatabase> {
    if (!botId || /[\\/]|^\.\.?$/.test(botId)) throw new DataFailure({ code: "invalid_input", message: `Not a bot id: "${botId}".` });
    this.binding();
    await this.recover();
    let db = this.databases.get(botId);
    if (!db) {
      const alias = this.catalog?.forBot(botId);
      db = alias
        ? this.storeDatabases.get(alias.storeId) ?? new BotDb(botId, storeFolder(this.dataDir, alias.storeId), this, true)
        : new BotDb(botId, this.folder(botId), this);
      this.databases.set(botId, db);
      if (alias) { this.storeDatabases.set(alias.storeId, db); this.datasetByDb.set(db, alias.datasetId); }
    }
    return db;
  }

  async forDataset(datasetId: string, ownerId: string): Promise<BotDatabase> {
    this.binding();
    await this.recover();
    const dataset = this.requireCatalog().forDataset(datasetId, ownerId);
    if (!dataset) throw new DataFailure({ code: "source_not_found", message: "No such Data dataset for this owner." });
    let db = this.storeDatabases.get(dataset.storeId);
    if (!db) {
      db = new BotDb(`dataset:${datasetId}`, storeFolder(this.dataDir, dataset.storeId), this, true);
      this.storeDatabases.set(dataset.storeId, db);
    }
    this.datasetByDb.set(db, datasetId);
    return db;
  }

  async listBotSources(ownerId: string, botIds: string[]): Promise<Array<{ botId: string; datasetId: string | null }>> {
    await this.recover();
    return listExistingBotSources(this.requireCatalog(), this.folder, ownerId, botIds);
  }

  async validateBinding(ownerId: string, binding: MiniAppDataBinding): Promise<void> {
    const db = await this.forDataset(binding.datasetId, ownerId) as BotDb;
    await db.validateBinding(binding);
  }

  async readNamed(input: MiniAppNamedRead): Promise<MiniAppNamedPage> {
    return readNamedPage(input, this.cursors, async (offset) =>
      (await this.forDataset(input.binding.datasetId, input.ownerId) as BotDb).namedRead(input, offset));
  }

  async listDatasets(ownerId: string): Promise<Array<{ datasetId: string; storeId: string; revision: number }>> {
    await this.recover();
    return listOwnerDatasets(this.requireCatalog(), ownerId, async (entry) => {
      const cached = this.revisionByDataset.get(entry.datasetId);
      if (cached !== undefined) return cached;
      const revision = await (await this.forDataset(entry.datasetId, ownerId) as BotDb).revision();
      this.revisionByDataset.set(entry.datasetId, revision);
      return revision;
    });
  }

  async datasetRevisions(ownerId: string, datasetIds: ReadonlySet<string>): Promise<Array<{ datasetId: string; storeId: string; revision: number }>> {
    if (!datasetIds.size) return [];
    await this.recover();
    const catalog = this.requireCatalog();
    const out: Array<{ datasetId: string; storeId: string; revision: number }> = [];
    for (const datasetId of datasetIds) {
      const entry = catalog.forDataset(datasetId, ownerId);
      if (!entry) continue;
      let revision = this.revisionByDataset.get(datasetId);
      if (revision === undefined) {
        revision = await (await this.forDataset(datasetId, ownerId) as BotDb).revision();
        this.revisionByDataset.set(datasetId, revision);
      }
      out.push({ datasetId: entry.datasetId, storeId: entry.storeId, revision });
    }
    return out;
  }

  async promoteForBot(botId: string, ownerId: string): Promise<{ datasetId: string; storeId: string; revision: number }> {
    if (!ownerId || ownerId.length > 200) throw new DataFailure({ code: "invalid_input", message: "A Data owner is required." });
    const db = await this.forBot(botId) as BotDb;
    const catalog = this.requireCatalog();
    return this.admission.barrier(async () => {
      try {
        const existing = catalog.forBot(botId);
        if (existing) {
          if (existing.ownerId !== ownerId) throw new DataFailure({ code: "write_refused", message: "Data belongs to another owner." });
          return { ...existing, revision: await db.revisionForBarrier() };
        }
        return await promoteDataStore(catalog, this.dataDir, this.folder, botId, ownerId, async () => {
          const revision = await db.revisionForBarrier();
          await db.close(true);
          return revision;
        }, (dataset) => {
          db.relocate(storeFolder(this.dataDir, dataset.storeId));
          this.storeDatabases.set(dataset.storeId, db);
          this.datasetByDb.set(db, dataset.datasetId);
        });
      } catch (error) {
        this.blocked = true;
        this.recovery = null;
        throw error;
      }
    });
  }

  async withBotDeletion(botId: string, removeBot: () => boolean | Promise<boolean>, strict = true): Promise<boolean> {
    await this.recover();
    return this.admission.barrier(async () => {
      const alias = this.catalog?.forBot(botId);
      const db = this.databases.get(botId) ?? (alias ? this.storeDatabases.get(alias.storeId) : undefined);
      await db?.close(strict);
      const removed = await removeBot();
      if (!removed) return false;
      this.databases.delete(botId);
      if (alias) {
        this.storeDatabases.delete(alias.storeId);
        this.revisionByDataset.delete(alias.datasetId);
      }
      db?.revoke();
      this.catalog?.detachBot(botId);
      return true;
    });
  }

  async withSnapshot<T>(directory: string, capture: (manifest: DataSnapshotManifest) => Promise<T>): Promise<T> {
    await this.recover();
    const catalog = this.requireCatalog();
    return this.admission.barrier(async () => {
      const manifest = await copyDataSnapshots(catalog, this.dataDir, directory, async (dataset) => {
        const db = this.storeDatabases.get(dataset.storeId) ?? new BotDb(`dataset:${dataset.datasetId}`, storeFolder(this.dataDir, dataset.storeId), this, true);
        const revision = await db.revisionForBarrier();
        await db.close(true);
        return revision;
      });
      return capture(manifest);
    });
  }

  async deleteBot(botId: string): Promise<void> {
    await this.withBotDeletion(botId, async () => { await removeSourceStore(this.folder(botId)); return true; }, false);
  }

  /** Every bot's database closed and kept, to open again on its next statement; the ones still open, and why. */
  async release(): Promise<DataHeld[]> {
    const open = [...new Set([...this.databases.values(), ...this.storeDatabases.values()])];
    const shut = await Promise.all(open.map((db) => db.shut()));
    return open.flatMap((db, i) => { const one = shut[i]!; return one.closed ? [] : [{ botId: db.botId, why: one.why, ...(one.detail ? { detail: one.detail } : {}) }]; });
  }

  async closeAll(): Promise<void> {
    await this.admission.barrier(async () => {
      await closeKnownDatabases(this.databases.values(), this.storeDatabases.values());
    });
  }
}

export function createDataEngine(options: DataEngineOptions = {}): DataEngine {
  return new Engine(options);
}

export const dataEngine: DataEngine = createDataEngine();
