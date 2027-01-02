import { describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding, MiniAppNamedPage, MiniAppNamedRead } from "../../shared/mini-app-data.ts";
import { DataCursorCodec } from "./cursor.ts";
import {
  BaseTableMetadataCache,
  executeNamedRead,
  listSourceTables,
  readNamedPage,
  readSourceTable,
  verifyBaseTable,
  type NamedConnection,
} from "./named-reader.ts";
import { DataFailure, type RunResult } from "./types.ts";

function makeBinding(overrides: Partial<MiniAppDataBinding> = {}): MiniAppDataBinding {
  return {
    id: "b1",
    datasetId: "ds-1",
    source: { schema: "main", table: "orders" },
    fields: {
      id: { column: "order_id", sourceType: "VARCHAR", as: "text" },
      total: { column: "amount", sourceType: "DECIMAL(10,2)", as: "decimal", scale: 2 },
    },
    queries: {
      recent: {
        kind: "rows",
        columns: ["id", "total"],
        parameters: {},
        filters: [],
        orderBy: [{ field: "id", direction: "asc" }],
        pageSize: 2,
      },
    },
    ...overrides,
  };
}

function makeRead(overrides: Partial<MiniAppNamedRead> = {}): MiniAppNamedRead {
  return {
    ownerId: "app-1",
    binding: makeBinding(),
    queryId: "recent",
    parameters: {},
    scope: "dashboard:main",
    ...overrides,
  };
}

type StubResult = { columns: string[]; rows: RunResult["rows"] };

function fakeConnection(
  handler: (sql: string, maxRows?: number, values?: string[]) => Promise<StubResult> | StubResult,
) {
  const runs: string[] = [];
  const reads: Array<{ sql: string; maxRows?: number; values?: string[] }> = [];
  const connection: NamedConnection = {
    run: vi.fn(async (sql: string) => {
      runs.push(sql);
    }),
    read: vi.fn(async (sql: string, maxRows?: number, values?: string[]): Promise<RunResult> => {
      reads.push({ sql, maxRows, values });
      const raw = await handler(sql, maxRows, values);
      return {
        columns: raw.columns.map((name) => ({ name, type: "VARCHAR" })),
        rows: raw.rows,
        rowCount: raw.rows.length,
        truncated: false,
        elapsedMs: 1,
      };
    }),
  };
  return { connection, runs, reads };
}

describe("server/data/named-reader", () => {
  it("enforces LRU eviction, refresh-on-get, dataset invalidation, and clear in BaseTableMetadataCache", () => {
    const cache = new BaseTableMetadataCache(2);
    const colsA = new Map([["id", "VARCHAR"]]);
    const colsB = new Map([["id", "INTEGER"]]);
    const colsC = new Map([["id", "BIGINT"]]);

    cache.set("ds-1", 1, "main", "a", colsA);
    cache.set("ds-1", 1, "main", "b", colsB);
    expect(cache.size).toBe(2);

    // Touching "a" promotes it so "b" is evicted next
    expect(cache.get("ds-1", 1, "main", "a")).toBe(colsA);
    cache.set("ds-2", 1, "main", "c", colsC);
    expect(cache.size).toBe(2);
    expect(cache.get("ds-1", 1, "main", "b")).toBeUndefined();
    expect(cache.get("ds-1", 1, "main", "a")).toBe(colsA);
    expect(cache.get("ds-2", 1, "main", "c")).toBe(colsC);

    cache.invalidateDataset("ds-1");
    expect(cache.size).toBe(1);
    expect(cache.get("ds-1", 1, "main", "a")).toBeUndefined();
    expect(cache.get("ds-2", 1, "main", "c")).toBe(colsC);

    cache.clear();
    expect(cache.size).toBe(0);

    // Minimum capacity clamps to 1
    const single = new BaseTableMetadataCache(0);
    single.set("ds-1", 1, "main", "a", colsA);
    single.set("ds-1", 1, "main", "b", colsB);
    expect(single.size).toBe(1);
    expect(single.get("ds-1", 1, "main", "b")).toBe(colsB);
  });

  it("validates scope/revision, issues signed cursors, and rejects revision drift in readNamedPage", async () => {
    const codecs = new DataCursorCodec();
    const baseInput = makeRead();

    await expect(readNamedPage(makeRead({ scope: "" }), codecs, vi.fn())).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    await expect(readNamedPage(makeRead({ scope: "x".repeat(301) }), codecs, vi.fn())).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    await expect(readNamedPage(makeRead({ expectedRevision: -1 }), codecs, vi.fn())).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });

    const page1: MiniAppNamedPage = {
      columns: [{ name: "id", type: "text" }, { name: "total", type: "decimal" }],
      rows: [["1", "10.00"], ["2", "20.00"]],
      revision: 5,
    };
    const first = await readNamedPage(baseInput, codecs, async (offset) => {
      expect(offset).toBe(0);
      return { page: page1, hasMore: true };
    });
    expect(first.nextCursor).toBeTruthy();

    // Mismatched expectedRevision vs cursor revision refuses before calling readAt
    const neverCalled = vi.fn();
    await expect(
      readNamedPage(makeRead({ cursor: first.nextCursor, expectedRevision: 6 }), codecs, neverCalled),
    ).rejects.toMatchObject({ error: { code: "write_refused" } });
    expect(neverCalled).not.toHaveBeenCalled();

    // Revision drift between cursor and readAt response refuses
    await expect(
      readNamedPage(makeRead({ cursor: first.nextCursor }), codecs, async (offset) => {
        expect(offset).toBe(2);
        return { page: { ...page1, revision: 6 }, hasMore: false };
      }),
    ).rejects.toMatchObject({ error: { code: "write_refused" } });

    // Final page omits nextCursor when hasMore is false
    const finalPage = await readNamedPage(
      makeRead({ cursor: first.nextCursor, expectedRevision: 5 }),
      codecs,
      async (offset) => {
        expect(offset).toBe(2);
        return { page: { ...page1, rows: [["3", "30.00"]] }, hasMore: false };
      },
    );
    expect(finalPage.nextCursor).toBeUndefined();
    expect(finalPage.rows).toEqual([["3", "30.00"]]);
  });

  it("verifies local base tables, caches column metadata, and rejects views, column drift, and >256 columns", async () => {
    const binding = makeBinding();
    const cache = new BaseTableMetadataCache(8);

    const okConn = fakeConnection((sql) => {
      if (sql.includes("information_schema.tables")) return { columns: ["table_type"], rows: [["BASE TABLE"]] };
      return {
        columns: ["column_name", "data_type"],
        rows: [["order_id", "varchar"], ["amount", "decimal(10,2)"]],
      };
    });

    await verifyBaseTable(okConn.connection, binding, { cache, datasetId: "ds-1", revision: 3 });
    expect(okConn.reads).toHaveLength(2);

    // Second check at same revision hits metadata cache with zero SQL reads
    await verifyBaseTable(okConn.connection, binding, { cache, datasetId: "ds-1", revision: 3 });
    expect(okConn.reads).toHaveLength(2);

    // Cached schema mismatch still fails closed with spec_invalid
    const driftedBinding = makeBinding({
      fields: {
        ...binding.fields,
        total: { column: "amount", sourceType: "INTEGER", as: "decimal", scale: 0 },
      },
    });
    await expect(
      verifyBaseTable(okConn.connection, driftedBinding, { cache, datasetId: "ds-1", revision: 3 }),
    ).rejects.toMatchObject({ error: { code: "spec_invalid" } });

    // Non-base-table (VIEW) is rejected
    const viewConn = fakeConnection(() => ({ columns: ["table_type"], rows: [["VIEW"]] }));
    await expect(verifyBaseTable(viewConn.connection, binding)).rejects.toMatchObject({
      error: { code: "spec_invalid" },
    });

    // >256 columns is rejected
    const wideConn = fakeConnection((sql) => {
      if (sql.includes("information_schema.tables")) return { columns: ["table_type"], rows: [["BASE TABLE"]] };
      return {
        columns: ["column_name", "data_type"],
        rows: Array.from({ length: 257 }, (_, i) => [`c${i}`, "VARCHAR"]),
      };
    });
    await expect(verifyBaseTable(wideConn.connection, binding)).rejects.toMatchObject({
      error: { code: "spec_invalid" },
    });
  });

  it("commits transactional executeNamedRead with hasMore detection, rolls back on errors, and enforces 256 KB page cap", async () => {
    const cache = new BaseTableMetadataCache(8);
    const input = makeRead();

    const good = fakeConnection((sql) => {
      if (sql.includes("omb_data_internal.revision")) return { columns: ["revision"], rows: [[7]] };
      if (sql.includes("information_schema.tables")) return { columns: ["table_type"], rows: [["BASE TABLE"]] };
      if (sql.includes("information_schema.columns")) {
        return { columns: ["column_name", "data_type"], rows: [["order_id", "VARCHAR"], ["amount", "DECIMAL(10,2)"]] };
      }
      return {
        columns: ["id", "total"],
        rows: [["o1", "10.00"], ["o2", null], ["o3", "30.00"]],
      };
    });

    const res = await executeNamedRead(good.connection, input, 0, cache);
    expect(good.runs).toEqual(["BEGIN TRANSACTION", "COMMIT"]);
    expect(res.hasMore).toBe(true);
    expect(res.page.revision).toBe(7);
    expect(res.page.rows).toEqual([["o1", "10.00"], ["o2", null]]);

    // Invalid revision triggers ROLLBACK and throws sql_error
    const badRev = fakeConnection(() => ({ columns: ["revision"], rows: [[-5]] }));
    await expect(executeNamedRead(badRev.connection, input, 0)).rejects.toMatchObject({
      error: { code: "sql_error" },
    });
    expect(badRev.runs).toEqual(["BEGIN TRANSACTION", "ROLLBACK"]);

    // Oversized page (>256 KB) fails with output_too_large after COMMIT
    const huge = fakeConnection((sql) => {
      if (sql.includes("omb_data_internal.revision")) return { columns: ["revision"], rows: [[7]] };
      return { columns: ["id", "total"], rows: [["a".repeat(260_000), "1.00"]] };
    });
    await expect(executeNamedRead(huge.connection, input, 0, cache)).rejects.toThrow(DataFailure);
    await expect(executeNamedRead(huge.connection, input, 0, cache)).rejects.toMatchObject({
      error: { code: "output_too_large" },
    });
  });

  it("excludes internal/duckdb schemas in readSourceTable and enforces 100-table / 256-column / rowCount limits in listSourceTables", async () => {
    const untouched = fakeConnection(() => ({ columns: [], rows: [] }));
    expect(await readSourceTable(untouched.connection, "", "t")).toBeNull();
    expect(await readSourceTable(untouched.connection, "information_schema", "tables")).toBeNull();
    expect(await readSourceTable(untouched.connection, "OMB_DATA_INTERNAL", "revision")).toBeNull();
    expect(await readSourceTable(untouched.connection, "duckdb_internal", "x")).toBeNull();
    expect(untouched.runs).toEqual([]);

    const single = fakeConnection((sql) => {
      if (sql.includes("information_schema.tables")) return { columns: ["table_schema", "table_name"], rows: [["main", "orders"]] };
      if (sql.includes("information_schema.columns")) return { columns: ["column_name", "data_type"], rows: [["order_id", "VARCHAR"]] };
      return { columns: ["count"], rows: [[42]] };
    });
    const table = await readSourceTable(single.connection, "main", "orders");
    expect(table).toEqual({
      schema: "main",
      name: "orders",
      rowCount: 42,
      columns: [{ name: "order_id", type: "VARCHAR" }],
    });
    expect(single.runs).toEqual(["BEGIN TRANSACTION", "COMMIT"]);

    const tooManyTables = fakeConnection(() => ({
      columns: ["table_schema", "table_name"],
      rows: Array.from({ length: 101 }, (_, i) => ["main", `t${i}`]),
    }));
    await expect(listSourceTables(tooManyTables.connection)).rejects.toMatchObject({
      error: { code: "output_too_large" },
    });
    expect(tooManyTables.runs).toEqual(["BEGIN TRANSACTION", "ROLLBACK"]);

    const badCount = fakeConnection((sql) => {
      if (sql.includes("information_schema.tables")) return { columns: ["table_schema", "table_name"], rows: [["main", "huge"]] };
      if (sql.includes("information_schema.columns")) return { columns: ["column_name", "data_type"], rows: [["id", "BIGINT"]] };
      return { columns: ["count"], rows: [[Number.MAX_SAFE_INTEGER + 10]] };
    });
    await expect(listSourceTables(badCount.connection)).rejects.toMatchObject({
      error: { code: "output_too_large" },
    });
    expect(badCount.runs).toEqual(["BEGIN TRANSACTION", "ROLLBACK"]);
  });
});
