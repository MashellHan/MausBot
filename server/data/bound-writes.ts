import type { DuckDBValue } from "@duckdb/node-api";
import { ensureRevision } from "./revision.ts";
import { quoteIdentifier } from "./sql-identifiers.ts";
import { DataFailure, type RunResult } from "./types.ts";

export type BoundWriteScalar = string | number | boolean | null;

export type BoundTableMutation =
  | {
    kind: "insert";
    schema: string;
    table: string;
    row: Record<string, BoundWriteScalar>;
  }
  | {
    kind: "update";
    schema: string;
    table: string;
    where: Record<string, BoundWriteScalar>;
    set: Record<string, BoundWriteScalar>;
    maxAffected: number;
  }
  | {
    kind: "delete";
    schema: string;
    table: string;
    where: Record<string, BoundWriteScalar>;
    maxAffected: number;
  };

export interface BoundTableConnection {
  read(sql: string, maxRows?: number, values?: DuckDBValue[]): Promise<RunResult>;
  run(sql: string, values?: DuckDBValue[]): Promise<unknown>;
}

const SYSTEM_SCHEMAS = new Set(["information_schema", "pg_catalog", "omb_results", "omb_data_internal", "temp"]);

async function verifyWritableBaseTable(
  connection: BoundTableConnection,
  schema: string,
  table: string,
  columns: readonly string[],
): Promise<void> {
  if (!schema || !table || SYSTEM_SCHEMAS.has(schema.toLowerCase()) || schema.toLowerCase().startsWith("duckdb_")) {
    throw new DataFailure({ code: "spec_invalid", message: "Bound writes target only local business base tables." });
  }
  const tableRes = await connection.read(
    `SELECT table_type FROM information_schema.tables
     WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ?`,
    2,
    [schema, table],
  );
  if (tableRes.rows.length !== 1 || tableRes.rows[0]?.[0] !== "BASE TABLE") {
    throw new DataFailure({ code: "table_not_found", message: `Table ${schema}.${table} was not found.` });
  }
  const colRes = await connection.read(
    `SELECT column_name FROM information_schema.columns
     WHERE table_catalog = current_database() AND table_schema = ? AND table_name = ?`,
    257,
    [schema, table],
  );
  const existing = new Set(colRes.rows.map((row) => String(row[0])));
  for (const column of columns) {
    if (!existing.has(column)) {
      throw new DataFailure({ code: "spec_invalid", message: `Column ${column} does not exist on ${schema}.${table}.` });
    }
  }
}

function buildWhereClause(where: Record<string, BoundWriteScalar>): { clause: string; values: DuckDBValue[] } {
  const entries = Object.entries(where);
  if (entries.length === 0) {
    throw new DataFailure({ code: "invalid_input", message: "A non-empty where filter is required." });
  }
  const predicates: string[] = [];
  const values: DuckDBValue[] = [];
  for (const [col, val] of entries) {
    const quoted = quoteIdentifier(col);
    if (val === null) {
      predicates.push(`${quoted} IS NULL`);
    } else {
      predicates.push(`${quoted} = ?`);
      values.push(val);
    }
  }
  return { clause: predicates.join(" AND "), values };
}

export async function executeBoundTableMutation(
  connection: BoundTableConnection,
  mutation: BoundTableMutation,
): Promise<{ affectedRows: number; revision: number }> {
  const target = `${quoteIdentifier(mutation.schema)}.${quoteIdentifier(mutation.table)}`;
  const touchedColumns = mutation.kind === "insert"
    ? Object.keys(mutation.row)
    : mutation.kind === "update"
      ? [...new Set([...Object.keys(mutation.where), ...Object.keys(mutation.set)])]
      : Object.keys(mutation.where);

  if (touchedColumns.length === 0) {
    throw new DataFailure({ code: "invalid_input", message: "Bound write must touch at least one column." });
  }

  await ensureRevision((statement) => connection.run(statement));
  await connection.run("BEGIN TRANSACTION");
  try {
    await verifyWritableBaseTable(connection, mutation.schema, mutation.table, touchedColumns);

    let affectedRows = 0;
    if (mutation.kind === "insert") {
      const entries = Object.entries(mutation.row);
      const colsSql = entries.map(([col]) => quoteIdentifier(col)).join(", ");
      const placeholders = entries.map(() => "?").join(", ");
      const values = entries.map(([, val]) => val);
      await connection.run(`INSERT INTO ${target} (${colsSql}) VALUES (${placeholders})`, values);
      affectedRows = 1;
    } else {
      const { clause, values: whereValues } = buildWhereClause(mutation.where);
      const countRes = await connection.read(`SELECT COUNT(*) FROM ${target} WHERE ${clause}`, 1, whereValues);
      const matched = Number(countRes.rows[0]?.[0] ?? 0);
      if (!Number.isSafeInteger(matched) || matched < 0) {
        throw new DataFailure({ code: "sql_error", message: "Failed to count matching rows." });
      }
      if (matched > mutation.maxAffected) {
        throw new DataFailure({
          code: "write_refused",
          message: `Matched ${matched} rows, which exceeds maxAffected (${mutation.maxAffected}).`,
        });
      }
      if (matched > 0) {
        if (mutation.kind === "update") {
          const setEntries = Object.entries(mutation.set);
          if (setEntries.length === 0) {
            throw new DataFailure({ code: "invalid_input", message: "Update requires at least one column in set." });
          }
          const setSql = setEntries.map(([col]) => `${quoteIdentifier(col)} = ?`).join(", ");
          const setValues = setEntries.map(([, val]) => val);
          await connection.run(`UPDATE ${target} SET ${setSql} WHERE ${clause}`, [...setValues, ...whereValues]);
        } else {
          await connection.run(`DELETE FROM ${target} WHERE ${clause}`, whereValues);
        }
      }
      affectedRows = matched;
    }

    const updated = await connection.read("UPDATE omb_data_internal.revision SET revision = revision + 1 RETURNING revision", 1);
    const revision = Number(updated.rows[0]?.[0] ?? 0);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new DataFailure({ code: "sql_error", message: "Data revision is invalid." });
    }
    await connection.run("COMMIT");
    return { affectedRows, revision };
  } catch (error) {
    await connection.run("ROLLBACK").catch(() => undefined);
    throw error;
  }
}
