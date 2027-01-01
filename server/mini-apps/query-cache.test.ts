import { describe, expect, it, vi } from "vitest";
import type { MiniAppDataBinding, MiniAppNamedPage } from "../../shared/mini-app-data.ts";
import { executeMiniAppQueryBatch } from "./query-batch.ts";
import { MiniAppQueryCache } from "./query-cache.ts";

const binding: MiniAppDataBinding = {
  id: "b-1",
  datasetId: "ds-1",
  source: { schema: "main", table: "events" },
  fields: { v: { column: "v", sourceType: "BIGINT", as: "decimal", scale: 0 } },
  queries: {
    summary: {
      kind: "rows",
      columns: ["v"],
      parameters: {},
      filters: [],
      orderBy: [],
      pageSize: 50,
    },
  },
};

const page = (revision: number, value: number): MiniAppNamedPage => ({
  columns: [{ name: "v", type: "decimal" }],
  rows: [[value]],
  revision,
});

const SCOPE_A = "workspace-owner:app-1:1";

describe("MiniAppQueryCache", () => {
  it("caches revision-keyed pages, deduplicates concurrent loads, and evicts on dataset revision bump", async () => {
    const cache = new MiniAppQueryCache({ maxBytes: 10_000, maxEntries: 10 });
    const k1 = cache.key({ scope: SCOPE_A, datasetId: "ds-1", dataRevision: 1, binding, queryId: "summary", parameters: {} });
    let resolveLoad!: (p: MiniAppNamedPage) => void;
    const loader = vi.fn(() => new Promise<MiniAppNamedPage>((resolve) => { resolveLoad = resolve; }));

    const p1 = cache.getOrLoad(k1, "ds-1", loader);
    const p2 = cache.getOrLoad(k1, "ds-1", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resolveLoad(page(1, 42));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.rows).toEqual([[42]]);
    expect(r2.rows).toEqual([[42]]);
    // Returning clones prevents callers from mutating cached state.
    r1.rows[0]![0] = 999;
    const r3 = await cache.getOrLoad(k1, "ds-1", loader);
    expect(r3.rows).toEqual([[42]]);
    expect(loader).toHaveBeenCalledTimes(1);

    // Evicting older revisions drops revision 1 cleanly.
    expect(cache.evictDataset("ds-1", 2)).toBe(1);
    expect(cache.size).toBe(0);
    expect(cache.get(k1)).toBeNull();
  });

  it("evicts least-recently-used entries when maxEntries is exceeded", () => {
    const cache = new MiniAppQueryCache({ maxBytes: 100_000, maxEntries: 2 });
    const k1 = cache.key({ scope: SCOPE_A, datasetId: "ds-1", dataRevision: 1, binding, queryId: "summary", parameters: { p: "1" } });
    const k2 = cache.key({ scope: SCOPE_A, datasetId: "ds-1", dataRevision: 1, binding, queryId: "summary", parameters: { p: "2" } });
    const k3 = cache.key({ scope: SCOPE_A, datasetId: "ds-1", dataRevision: 1, binding, queryId: "summary", parameters: { p: "3" } });
    cache.set(k1, "ds-1", page(1, 1));
    cache.set(k2, "ds-1", page(1, 2));
    // Touch k1 so k2 is evicted when k3 arrives.
    expect(cache.get(k1)?.rows).toEqual([[1]]);
    cache.set(k3, "ds-1", page(1, 3));
    expect(cache.get(k2)).toBeNull();
    expect(cache.get(k1)?.rows).toEqual([[1]]);
    expect(cache.get(k3)?.rows).toEqual([[3]]);
  });

  it("produces distinct keys across binding source, field mapping, binding id, and scope", () => {
    const cache = new MiniAppQueryCache();
    const base = {
      scope: SCOPE_A,
      datasetId: "ds-1",
      dataRevision: 1,
      binding,
      queryId: "summary",
      parameters: {},
    };
    const baseKey = cache.key(base);

    const diffTableKey = cache.key({
      ...base,
      binding: { ...binding, source: { schema: "main", table: "orders" } },
    });
    const diffSchemaKey = cache.key({
      ...base,
      binding: { ...binding, source: { schema: "analytics", table: "events" } },
    });
    const diffColumnKey = cache.key({
      ...base,
      binding: {
        ...binding,
        fields: { v: { column: "amount_cents", sourceType: "BIGINT", as: "decimal", scale: 0 } },
      },
    });
    const diffScaleKey = cache.key({
      ...base,
      binding: {
        ...binding,
        fields: { v: { column: "v", sourceType: "BIGINT", as: "decimal", scale: 2 } },
      },
    });
    const diffBindingIdKey = cache.key({
      ...base,
      binding: { ...binding, id: "b-2" },
    });
    const diffScopeRevisionKey = cache.key({
      ...base,
      scope: "workspace-owner:app-1:2",
    });
    const diffScopeAppKey = cache.key({
      ...base,
      scope: "workspace-owner:app-2:1",
    });

    const keys = [
      baseKey,
      diffTableKey,
      diffSchemaKey,
      diffColumnKey,
      diffScaleKey,
      diffBindingIdKey,
      diffScopeRevisionKey,
      diffScopeAppKey,
    ];
    expect(new Set(keys).size).toBe(keys.length);

    // Deterministic canonical serialization regardless of field/parameter key insertion order.
    const reorderedFieldsKey = cache.key({
      ...base,
      binding: {
        ...binding,
        fields: {
          b: { column: "b", sourceType: "VARCHAR", as: "text" },
          a: { column: "a", sourceType: "BIGINT", as: "decimal", scale: 2 },
        },
      },
      parameters: { y: "2", x: "1" },
    });
    const sameFieldsOtherOrderKey = cache.key({
      ...base,
      binding: {
        ...binding,
        fields: {
          a: { column: "a", sourceType: "BIGINT", as: "decimal", scale: 2 },
          b: { column: "b", sourceType: "VARCHAR", as: "text" },
        },
      },
      parameters: { x: "1", y: "2" },
    });
    expect(reorderedFieldsKey).toBe(sameFieldsOtherOrderKey);
  });

  it("skips cache reads and writes for cursor-paginated batch queries", async () => {
    const cache = new MiniAppQueryCache();
    const firstPageKey = cache.key({
      scope: SCOPE_A,
      datasetId: "ds-1",
      dataRevision: 1,
      binding,
      queryId: "summary",
      parameters: {},
    });
    cache.set(firstPageKey, "ds-1", page(1, 10));

    const getSpy = vi.spyOn(cache, "get");
    const setSpy = vi.spyOn(cache, "set");
    const readNamed = vi.fn(async () => page(1, 20));

    const results = await executeMiniAppQueryBatch({
      appId: "app-1",
      appRevision: 1,
      scope: SCOPE_A,
      expectedRevision: 1,
      bindings: [binding],
      queries: [{ queryId: "summary", parameters: {}, cursor: "signed-cursor-token" }],
      queryCache: cache,
      datasetRevisionsFor: async () => [{ datasetId: "ds-1", revision: 1 }],
      readNamed,
    });

    expect(results).toEqual([{ ok: true, result: page(1, 20) }]);
    expect(readNamed).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(cache.size).toBe(1);
  });

  it("expires cached first pages carrying a signed nextCursor before DataCursorCodec expiration", async () => {
    let clock = 1_000_000;
    const cache = new MiniAppQueryCache({ cursorTtlMs: 300_000, now: () => clock });
    const paginatedKey = cache.key({
      scope: SCOPE_A,
      datasetId: "ds-1",
      dataRevision: 1,
      binding,
      queryId: "summary",
      parameters: {},
    });
    const nonPaginatedKey = cache.key({
      scope: SCOPE_A,
      datasetId: "ds-1",
      dataRevision: 1,
      binding,
      queryId: "summary",
      parameters: { limit: "all" },
    });

    const firstPageV1: MiniAppNamedPage = { ...page(1, 10), nextCursor: "cursor-v1" };
    const firstPageV2: MiniAppNamedPage = { ...page(1, 10), nextCursor: "cursor-v2" };
    cache.set(paginatedKey, "ds-1", firstPageV1);
    cache.set(nonPaginatedKey, "ds-1", page(1, 99));

    clock += 299_999;
    expect(cache.get(paginatedKey)?.nextCursor).toBe("cursor-v1");

    clock += 1;
    expect(cache.get(paginatedKey)).toBeNull();
    expect(cache.get(nonPaginatedKey)).toEqual(page(1, 99));

    const reloaded = await cache.getOrLoad(paginatedKey, "ds-1", async () => firstPageV2);
    expect(reloaded.nextCursor).toBe("cursor-v2");
  });
});
