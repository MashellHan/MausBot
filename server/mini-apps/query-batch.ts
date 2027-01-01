import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import type { MiniAppQuery, MiniAppQueryBatchEntryResult, MiniAppQueryBatchItem, MiniAppQueryResult } from "../../shared/mini-apps.ts";
import type { MiniAppQueryCache } from "./query-cache.ts";

const BATCH_MAX_CONCURRENCY = 4;
const MAX_ITEM_BYTES = 1_000_000;
const MAX_BATCH_BYTES = 2_000_000;

export interface ExecuteQueryBatchDeps {
  appId: string;
  appRevision: number;
  scope: string;
  expectedRevision: number;
  bindings: readonly MiniAppDataBinding[];
  queries: readonly MiniAppQueryBatchItem[];
  queryCache: MiniAppQueryCache;
  datasetRevisionsFor(wanted: ReadonlySet<string>): Promise<Array<{ datasetId: string; revision: number }>>;
  readNamed(
    binding: MiniAppDataBinding,
    input: MiniAppQuery,
    knownRevisions: ReadonlyMap<string, number>,
  ): Promise<MiniAppQueryResult>;
}

type RawOutcome =
  | { ok: true; page: MiniAppQueryResult }
  | { ok: false; status: number; error: string; code?: string };

export async function executeMiniAppQueryBatch(deps: ExecuteQueryBatchDeps): Promise<MiniAppQueryBatchEntryResult[]> {
  const bindingByQuery = new Map<string, MiniAppDataBinding>();
  for (const binding of deps.bindings) {
    for (const queryId of Object.keys(binding.queries)) {
      if (!bindingByQuery.has(queryId)) bindingByQuery.set(queryId, binding);
    }
  }

  const wantedDatasets = new Set<string>();
  const matchedBindings: Array<MiniAppDataBinding | undefined> = deps.queries.map((item) => {
    const binding = bindingByQuery.get(item.queryId);
    if (binding) wantedDatasets.add(binding.datasetId);
    return binding;
  });

  const revisionMap = new Map<string, number>();
  if (wantedDatasets.size) {
    for (const entry of await deps.datasetRevisionsFor(wantedDatasets)) {
      revisionMap.set(entry.datasetId, entry.revision);
    }
  }

  const outcomes = Array.from<RawOutcome | undefined>({ length: deps.queries.length });
  const pendingIndices: number[] = [];

  for (let i = 0; i < deps.queries.length; i += 1) {
    const item = deps.queries[i]!;
    const binding = matchedBindings[i];
    if (!binding) {
      outcomes[i] = {
        ok: false,
        status: 400,
        error: "This query is not declared by the installed Mini App.",
        code: "undeclared_query",
      };
      continue;
    }
    const dataRevision = revisionMap.get(binding.datasetId);
    if (!item.cursor && dataRevision !== undefined && (item.expectedDataRevision === undefined || item.expectedDataRevision === dataRevision)) {
      const cacheKey = deps.queryCache.key({
        scope: deps.scope,
        datasetId: binding.datasetId,
        dataRevision,
        binding,
        queryId: item.queryId,
        parameters: item.parameters,
      });
      const cached = deps.queryCache.get(cacheKey);
      if (cached) {
        outcomes[i] = { ok: true, page: cached };
        continue;
      }
    }
    pendingIndices.push(i);
  }

  const workerCount = Math.min(BATCH_MAX_CONCURRENCY, pendingIndices.length);
  let cursor = 0;
  const runNext = async (): Promise<void> => {
    while (cursor < pendingIndices.length) {
      const index = pendingIndices[cursor]!;
      cursor += 1;
      const item = deps.queries[index]!;
      const binding = matchedBindings[index]!;
      try {
        const page = await deps.readNamed(
          binding,
          { ...item, expectedRevision: deps.expectedRevision },
          revisionMap,
        );
        outcomes[index] = { ok: true, page };
      } catch (error) {
        const status = error && typeof error === "object" && "status" in error && Number.isInteger(Number(error.status))
          ? Number(error.status)
          : 500;
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : undefined;
        outcomes[index] = {
          ok: false,
          status,
          error: error instanceof Error ? error.message : "Query failed.",
          ...(code ? { code } : {}),
        };
      }
    }
  };
  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  }

  const results: MiniAppQueryBatchEntryResult[] = [];
  let totalBytes = 0;
  for (const outcome of outcomes) {
    if (!outcome) {
      results.push({ ok: false, status: 500, error: "Query failed." });
      continue;
    }
    if (!outcome.ok) {
      results.push(outcome);
      continue;
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(outcome.page), "utf8");
    if (itemBytes > MAX_ITEM_BYTES || totalBytes + itemBytes > MAX_BATCH_BYTES) {
      results.push({
        ok: false,
        status: 413,
        error: "This query page is too large. Publish a smaller page size or fewer columns.",
        code: "output_too_large",
      });
      continue;
    }
    totalBytes += itemBytes;
    results.push({ ok: true, result: outcome.page });
  }
  return results;
}
