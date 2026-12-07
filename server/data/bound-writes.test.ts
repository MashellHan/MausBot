import type { DuckDBValue } from "@duckdb/node-api";
import { describe, expect, it } from "vitest";
import { executeBoundTableMutation, type BoundTableConnection } from "./bound-writes.ts";
import { DataFailure, type RunResult } from "./types.ts";

interface RecordedCall {
  kind: "read" | "run";
  sql: string;
  maxRows?: number;
  values?: DuckDBValue[];
}

function emptyResult(rows: RunResult["rows"] = []): RunResult {
  return { columns: [], rows, rowCount: rows.length, truncated: false, elapsedMs: 1 };
}

function createStubConnection(opts: {
  tableType?: string | null;
  columns?: string[];
  matchedCount?: number | string | null;
  nextRevision?: number | string | null;
  failRollback?: boolean;
  onRun?: (sql: string, values?: DuckDBValue[]) => void;
} = {}) {
  const calls: RecordedCall[] = [];
  const columns = opts.columns ?? ["id", "name", "active", "notes"];
  const connection: BoundTableConnection = {
    async read(sql, maxRows, values) {
      calls.push({ kind: "read", sql, maxRows, values });
      if (sql.includes("information_schema.tables")) {
        return emptyResult(opts.tableType === null ? [] : [[opts.tableType ?? "BASE TABLE"]]);
      }
      if (sql.includes("information_schema.columns")) {
        return emptyResult(columns.map((col) => [col]));
      }
      if (sql.startsWith("SELECT COUNT(*)")) {
        return emptyResult(opts.matchedCount === null ? [] : [[opts.matchedCount ?? 1]]);
      }
      if (sql.startsWith("UPDATE omb_data_internal.revision")) {
        return emptyResult(opts.nextRevision === null ? [] : [[opts.nextRevision ?? 4]]);
      }
      return emptyResult();
    },
    async run(sql, values) {
      calls.push({ kind: "run", sql, values });
      if (sql === "ROLLBACK" && opts.failRollback) {
        throw new Error("rollback failed");
      }
      opts.onRun?.(sql, values);
    },
  };
  return { connection, calls };
}

async function expectDataFailure(promise: Promise<unknown>, code: DataFailure["error"]["code"], messageMatch?: RegExp) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DataFailure);
  const failure = caught as DataFailure;
  expect(failure.error.code).toBe(code);
  if (messageMatch) expect(failure.message).toMatch(messageMatch);
  return failure;
}

describe("executeBoundTableMutation", () => {
  it("builds parameterized INSERT with quoted identifiers and scalar bindings", async () => {
    const { connection, calls } = createStubConnection({
      columns: ['weird"col', "count", "active", "note"],
      nextRevision: 7,
    });

    const res = await executeBoundTableMutation(connection, {
      kind: "insert",
      schema: 'app"main',
      table: 'order"items',
      row: {
        'weird"col': "alpha",
        count: 42,
        active: true,
        note: null,
      },
    });

    expect(res).toEqual({ affectedRows: 1, revision: 7 });
    const insertCall = calls.find((c) => c.kind === "run" && c.sql.startsWith("INSERT INTO \"app\"\"main\""));
    expect(insertCall).toEqual({
      kind: "run",
      sql: 'INSERT INTO "app""main"."order""items" ("weird""col", "count", "active", "note") VALUES (?, ?, ?, ?)',
      values: ["alpha", 42, true, null],
    });
    expect(calls.some((c) => c.kind === "run" && c.sql === "CREATE SCHEMA IF NOT EXISTS omb_data_internal")).toBe(true);
    expect(calls.some((c) => c.kind === "run" && c.sql === "BEGIN TRANSACTION")).toBe(true);
    expect(calls.at(-1)).toEqual({ kind: "run", sql: "COMMIT", values: undefined });
  });

  it("builds parameterized UPDATE with IS NULL predicates, scalar bindings, and maxAffected check", async () => {
    const { connection, calls } = createStubConnection({
      columns: ["id", "deleted_at", "status", "retries", "flagged", "note"],
      matchedCount: 2,
      nextRevision: 12,
    });

    const res = await executeBoundTableMutation(connection, {
      kind: "update",
      schema: "main",
      table: "jobs",
      where: { id: 9, deleted_at: null, flagged: false },
      set: { status: "done", retries: 0, flagged: true, note: null },
      maxAffected: 2,
    });

    expect(res).toEqual({ affectedRows: 2, revision: 12 });
    const countCall = calls.find((c) => c.kind === "read" && c.sql.startsWith("SELECT COUNT(*)"));
    expect(countCall).toEqual({
      kind: "read",
      sql: 'SELECT COUNT(*) FROM "main"."jobs" WHERE "id" = ? AND "deleted_at" IS NULL AND "flagged" = ?',
      maxRows: 1,
      values: [9, false],
    });
    const updateCall = calls.find((c) => c.kind === "run" && c.sql.startsWith("UPDATE "));
    expect(updateCall).toEqual({
      kind: "run",
      sql: 'UPDATE "main"."jobs" SET "status" = ?, "retries" = ?, "flagged" = ?, "note" = ? WHERE "id" = ? AND "deleted_at" IS NULL AND "flagged" = ?',
      values: ["done", 0, true, null, 9, false],
    });
  });

  it("builds parameterized DELETE and skips DML when matched count is 0", async () => {
    const { connection: hitConn, calls: hitCalls } = createStubConnection({ matchedCount: 1, nextRevision: 3 });
    const hit = await executeBoundTableMutation(hitConn, {
      kind: "delete",
      schema: "main",
      table: "items",
      where: { id: "row-1", notes: null },
      maxAffected: 1,
    });
    expect(hit).toEqual({ affectedRows: 1, revision: 3 });
    expect(hitCalls.find((c) => c.kind === "run" && c.sql.startsWith("DELETE "))).toEqual({
      kind: "run",
      sql: 'DELETE FROM "main"."items" WHERE "id" = ? AND "notes" IS NULL',
      values: ["row-1"],
    });

    const { connection: zeroConn, calls: zeroCalls } = createStubConnection({ matchedCount: 0, nextRevision: 4 });
    const zero = await executeBoundTableMutation(zeroConn, {
      kind: "delete",
      schema: "main",
      table: "items",
      where: { id: "missing" },
      maxAffected: 0,
    });
    expect(zero).toEqual({ affectedRows: 0, revision: 4 });
    expect(zeroCalls.some((c) => c.kind === "run" && c.sql.startsWith("DELETE "))).toBe(false);
    expect(zeroCalls.at(-1)).toEqual({ kind: "run", sql: "COMMIT", values: undefined });
  });

  it("enforces maxAffected limit and rejects invalid matched row counts with ROLLBACK", async () => {
    const { connection: overConn, calls: overCalls } = createStubConnection({ matchedCount: 3 });
    await expectDataFailure(
      executeBoundTableMutation(overConn, {
        kind: "update",
        schema: "main",
        table: "items",
        where: { active: true },
        set: { active: false },
        maxAffected: 2,
      }),
      "write_refused",
      /Matched 3 rows, which exceeds maxAffected \(2\)/,
    );
    expect(overCalls.some((c) => c.kind === "run" && c.sql.startsWith("UPDATE "))).toBe(false);
    expect(overCalls.at(-1)).toEqual({ kind: "run", sql: "ROLLBACK", values: undefined });

    const { connection: zeroLimitConn } = createStubConnection({ matchedCount: 1 });
    await expectDataFailure(
      executeBoundTableMutation(zeroLimitConn, {
        kind: "delete",
        schema: "main",
        table: "items",
        where: { id: 1 },
        maxAffected: 0,
      }),
      "write_refused",
      /exceeds maxAffected \(0\)/,
    );

    const { connection: badCountConn } = createStubConnection({ matchedCount: "not-a-number" });
    await expectDataFailure(
      executeBoundTableMutation(badCountConn, {
        kind: "delete",
        schema: "main",
        table: "items",
        where: { id: 1 },
        maxAffected: 5,
      }),
      "sql_error",
      /Failed to count matching rows/,
    );
  });

  it("rejects empty mutations, empty where filters, and empty update set clauses", async () => {
    const { connection, calls } = createStubConnection({ matchedCount: 1 });

    await expectDataFailure(
      executeBoundTableMutation(connection, { kind: "insert", schema: "main", table: "items", row: {} }),
      "invalid_input",
      /at least one column/,
    );
    expect(calls).toHaveLength(0);

    await expectDataFailure(
      executeBoundTableMutation(connection, {
        kind: "update",
        schema: "main",
        table: "items",
        where: {},
        set: { name: "x" },
        maxAffected: 1,
      }),
      "invalid_input",
      /non-empty where filter/,
    );
    expect(calls.at(-1)?.sql).toBe("ROLLBACK");

    await expectDataFailure(
      executeBoundTableMutation(connection, {
        kind: "update",
        schema: "main",
        table: "items",
        where: { id: 1 },
        set: {},
        maxAffected: 1,
      }),
      "invalid_input",
      /at least one column in set/,
    );
  });

  it("rejects system/empty schemas, missing or non-base tables, and unknown columns", async () => {
    for (const schema of ["", "information_schema", "PG_CATALOG", "omb_results", "omb_data_internal", "temp", "DuckDB_Settings"]) {
      const { connection, calls } = createStubConnection();
      await expectDataFailure(
        executeBoundTableMutation(connection, { kind: "insert", schema, table: "items", row: { id: 1 } }),
        "spec_invalid",
        /local business base tables/,
      );
      expect(calls.at(-1)?.sql).toBe("ROLLBACK");
    }

    const { connection: viewConn } = createStubConnection({ tableType: "VIEW" });
    await expectDataFailure(
      executeBoundTableMutation(viewConn, { kind: "insert", schema: "main", table: "v_items", row: { id: 1 } }),
      "table_not_found",
    );

    const { connection: missingTableConn } = createStubConnection({ tableType: null });
    await expectDataFailure(
      executeBoundTableMutation(missingTableConn, { kind: "insert", schema: "main", table: "missing", row: { id: 1 } }),
      "table_not_found",
    );

    const { connection: missingColConn } = createStubConnection({ columns: ["id"] });
    await expectDataFailure(
      executeBoundTableMutation(missingColConn, {
        kind: "insert",
        schema: "main",
        table: "items",
        row: { id: 1, bogus: "x" },
      }),
      "spec_invalid",
      /Column bogus does not exist/,
    );
  });

  it("rejects invalid revision values and preserves the original error if ROLLBACK also fails", async () => {
    for (const badRev of [0, -1, "NaN", null]) {
      const { connection, calls } = createStubConnection({ nextRevision: badRev, failRollback: true });
      await expectDataFailure(
        executeBoundTableMutation(connection, {
          kind: "insert",
          schema: "main",
          table: "items",
          row: { id: 1 },
        }),
        "sql_error",
        /Data revision is invalid/,
      );
      expect(calls.some((c) => c.kind === "run" && c.sql === "ROLLBACK")).toBe(true);
      expect(calls.some((c) => c.kind === "run" && c.sql === "COMMIT")).toBe(false);
    }
  });
});
