import type * as DuckDB from "@duckdb/node-api";
import { describe, expect, it, vi } from "vitest";
import {
  CLOSE_DRAIN_MS,
  COMPARABLE_TYPE,
  Lane,
  NUMERIC_TYPE,
  TEMPORAL_TYPE,
  closeNames,
  drainLanes,
  formatEpoch,
  formatNumber,
  levenshtein,
  likePattern,
  missingTableName,
  toCount,
} from "./engine-helpers.ts";
import { DataFailure } from "./types.ts";

function fakeConnection(overrides: Partial<DuckDB.DuckDBConnection> = {}): DuckDB.DuckDBConnection {
  return {
    interrupt: () => {},
    ...overrides,
  } as unknown as DuckDB.DuckDBConnection;
}

describe("server/data/engine-helpers", () => {
  it("matches COMPARABLE_TYPE, NUMERIC_TYPE, and TEMPORAL_TYPE against DuckDB type names", () => {
    for (const type of ["INTEGER", "VARCHAR", "DATE", "TIMESTAMP_MS", "DECIMAL(10,2)", "BOOLEAN"]) {
      expect(COMPARABLE_TYPE.test(type)).toBe(true);
    }
    for (const type of ["STRUCT(a INTEGER)", "MAP(VARCHAR, INTEGER)", "UNION(a INTEGER)", "JSON", "GEOMETRY", "VARIANT", "INTEGER[]"]) {
      expect(COMPARABLE_TYPE.test(type)).toBe(false);
    }

    for (const type of ["TINYINT", "UTINYINT", "SMALLINT", "USMALLINT", "INTEGER", "UINTEGER", "BIGINT", "UBIGINT", "HUGEINT", "UHUGEINT", "FLOAT", "DOUBLE", "REAL", "DECIMAL(18,4)", "BIGNUM"]) {
      expect(NUMERIC_TYPE.test(type)).toBe(true);
    }
    for (const type of ["VARCHAR", "BOOLEAN", "DATE", "TIMESTAMP", "BLOB"]) {
      expect(NUMERIC_TYPE.test(type)).toBe(false);
    }

    for (const type of ["DATE", "TIMESTAMP", "TIMESTAMP_NS", "TIMESTAMP WITH TIME ZONE"]) {
      expect(TEMPORAL_TYPE.test(type)).toBe(true);
    }
    for (const type of ["TIME", "INTERVAL", "INTEGER", "VARCHAR"]) {
      expect(TEMPORAL_TYPE.test(type)).toBe(false);
    }
  });

  it("escapes %, _, and \\ in likePattern and wraps with % wildcards", () => {
    expect(likePattern("")).toBe("%%");
    expect(likePattern("alice")).toBe("%alice%");
    expect(likePattern("100%")).toBe("%100\\%%");
    expect(likePattern("a_b")).toBe("%a\\_b%");
    expect(likePattern("C:\\tmp\\file")).toBe("%C:\\\\tmp\\\\file%");
    expect(likePattern("%_\\mix")).toBe("%\\%\\_\\\\mix%");
  });

  it("computes levenshtein edit distances across equal, empty, and edited strings", () => {
    expect(levenshtein("", "")).toBe(0);
    expect(levenshtein("orders", "orders")).toBe(0);
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("abc", "")).toBe(3);
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("user", "users")).toBe(1);
    expect(levenshtein("orders", "ordres")).toBe(2);
  });

  it("ranks closeNames with prefix matches first, then edit distance, bounded by max", () => {
    const tables = ["orders", "order_items", "ordres", "ord", "customers", "users", "invoices"];
    expect(closeNames("order", tables)).toEqual(["orders", "ord", "order_items", "ordres"]);
    expect(closeNames("ORDER", tables, 2)).toEqual(["orders", "ord"]);
    expect(closeNames("event", ["user_events", "events", "orders"])).toEqual(["events", "user_events"]);
    expect(closeNames("zzzzzzzz", tables)).toEqual([]);
  });

  it("extracts missing table names and formats counts, numbers, and epochs", () => {
    expect(missingTableName('Catalog Error: Table with name "sales_2026" does not exist!')).toBe("sales_2026");
    expect(missingTableName("Catalog Error: Table with name orders does not exist!")).toBe("orders");
    expect(missingTableName("Binder Error: column x not found")).toBeNull();

    expect(toCount(42)).toBe(42);
    expect(toCount("1234567890123")).toBe(1234567890123);
    expect(toCount(true)).toBe(0);
    expect(toCount(null)).toBe(0);

    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(42)).toBe("42");
    expect(formatNumber(12.3456789)).toBe("12.3457");
    expect(formatNumber(0.0001234567)).toBe("0.000123457");

    expect(formatEpoch(0, true)).toBe("1970-01-01");
    expect(formatEpoch(0, false)).toBe("1970-01-01 00:00");
    expect(formatEpoch(1_700_000_000, true)).toBe("2023-11-14");
    expect(formatEpoch(1_700_000_000, false)).toBe("2023-11-14 22:13");
  });

  it("serializes Lane work in order and maps sql_error, table_not_found, and DataFailure pass-through", async () => {
    const lane = new Lane(fakeConnection());
    const order: string[] = [];

    const first = lane.run("SELECT 1", {}, async () => {
      order.push("start-1");
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push("end-1");
      return 1;
    });
    const second = lane.run("SELECT 2", {}, async () => {
      order.push("start-2");
      return 2;
    });

    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(["start-1", "end-1", "start-2"]);

    await expect(
      lane.run("SELECT * FROM missing_tbl", {}, async () => {
        throw new Error('Catalog Error: Table with name "missing_tbl" does not exist!\nLINE 1: SELECT * FROM missing_tbl');
      }),
    ).rejects.toMatchObject({
      name: "DataFailure",
      error: {
        code: "table_not_found",
        sql: "SELECT * FROM missing_tbl",
        line: 1,
      },
    });

    await expect(
      lane.run("SELECT ???", {}, async () => {
        throw new Error("Parser Error: syntax error\nLINE 3: SELECT ???");
      }),
    ).rejects.toMatchObject({
      name: "DataFailure",
      error: {
        code: "sql_error",
        sql: "SELECT ???",
        line: 3,
      },
    });

    const passthrough = new DataFailure({ code: "write_refused", message: "blocked", sql: "DROP TABLE x" });
    await expect(
      lane.run("DROP TABLE x", {}, async () => {
        throw passthrough;
      }),
    ).rejects.toBe(passthrough);
  });

  it("maps pre-aborted signals, in-flight interrupt/abort cancellation, and timeouts in Lane", async () => {
    const interrupt = vi.fn();
    const lane = new Lane(fakeConnection({ interrupt }));

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(lane.run("SELECT 1", { signal: preAborted.signal }, async () => "ok")).rejects.toMatchObject({
      error: { code: "cancelled", message: "Cancelled before it ran." },
    });
    expect(interrupt).not.toHaveBeenCalled();

    const controller = new AbortController();
    await expect(
      lane.run("SELECT slow()", { signal: controller.signal, timeoutMs: 2_000 }, async () => {
        controller.abort();
        throw new Error("Query interrupted");
      }),
    ).rejects.toMatchObject({
      error: { code: "cancelled", sql: "SELECT slow()" },
    });
    expect(interrupt).toHaveBeenCalled();

    interrupt.mockClear();
    await expect(
      lane.run("SELECT interrupt_me()", { timeoutMs: 2_000 }, async () => {
        lane.interrupt();
        throw new Error("Query interrupted");
      }),
    ).rejects.toMatchObject({
      error: { code: "cancelled", sql: "SELECT interrupt_me()" },
    });
    expect(interrupt).toHaveBeenCalled();

    interrupt.mockClear();
    await expect(
      lane.run("SELECT timeout_me()", { timeoutMs: 15 }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw new Error("Interrupted!");
      }),
    ).rejects.toMatchObject({
      error: {
        code: "timeout",
        sql: "SELECT timeout_me()",
        retryable: true,
        hint: "Stopped after 15 ms. Narrow the query or aggregate first.",
      },
    });
    expect(interrupt).toHaveBeenCalled();
  });

  it("drains idle lanes promptly and returns false when a lane exceeds the drain deadline", async () => {
    expect(CLOSE_DRAIN_MS).toBe(10_000);

    const fastLane = new Lane(fakeConnection());
    expect(await drainLanes([fastLane], 100)).toBe(true);

    const hungLane = {
      run: () => new Promise<never>(() => {}),
    };
    expect(await drainLanes([hungLane], 15)).toBe(false);
  });
});
