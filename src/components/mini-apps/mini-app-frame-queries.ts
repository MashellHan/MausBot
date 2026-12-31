import { api, ApiError } from "@/state/store";
import { utf8Bytes } from "../../../shared/app";
import type { MiniAppDataBinding, MiniAppNamedQuery } from "../../../shared/mini-app-data";
import type {
  MiniAppDocument,
  MiniAppQuery,
  MiniAppQueryBatchRequest,
  MiniAppQueryBatchResult,
  MiniAppQueryOptions,
  MiniAppQueryResult,
  MiniAppState,
} from "../../../shared/mini-apps";
import { miniAppClientCache } from "./mini-app-client-cache";
import { writeCachedMiniAppInitialQuery } from "./mini-app-pwa-idb";
import { createMicrotaskQueryBatcher } from "./mini-app-query-batcher";
import { canRunMiniAppFrame } from "./native-frame-guard";

const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 1_000_000;

export type FrameQuery = {
  mausMiniApp: 1;
  type: "query";
  id: string;
  queryId: string;
  parameters: Record<string, string | string[]>;
  options?: MiniAppQueryOptions;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function declaredQuery(
  bindings: MiniAppDataBinding[],
  queryId: string,
): { binding: MiniAppDataBinding; query: MiniAppNamedQuery } | null {
  const found = bindings.flatMap((binding) =>
    Object.hasOwn(binding.queries, queryId) ? [{ binding, query: binding.queries[queryId]! }] : [],
  );
  return found.length === 1 ? found[0]! : null;
}

export function parseFrameQuery(
  value: unknown,
  bindings: MiniAppDataBinding[],
): { request: FrameQuery; binding: MiniAppDataBinding } | null {
  if (
    !isRecord(value)
    || value.mausMiniApp !== 1
    || value.type !== "query"
    || typeof value.id !== "string"
    || value.id.length > 100
    || !value.id
    || typeof value.queryId !== "string"
    || !isRecord(value.parameters)
  ) {
    return null;
  }
  const declared = declaredQuery(bindings, value.queryId);
  if (!declared) return null;
  for (const [key, parameter] of Object.entries(value.parameters)) {
    if (!Object.hasOwn(declared.query.parameters, key)) return null;
    if (
      typeof parameter !== "string"
      && (!Array.isArray(parameter) || !parameter.every((item) => typeof item === "string"))
    ) {
      return null;
    }
  }
  const options = value.options;
  if (
    options !== undefined
    && (
      !isRecord(options)
      || Object.keys(options).some((key) => key !== "cursor" && key !== "expectedDataRevision")
      || (options.cursor !== undefined && (typeof options.cursor !== "string" || options.cursor.length > 4_096))
      || (
        options.expectedDataRevision !== undefined
        && (!Number.isSafeInteger(options.expectedDataRevision) || Number(options.expectedDataRevision) < 0)
      )
    )
  ) {
    return null;
  }
  try {
    if (utf8Bytes(JSON.stringify({ queryId: value.queryId, parameters: value.parameters, options })) > MAX_ARGUMENT_BYTES) {
      return null;
    }
  } catch {
    return null;
  }
  return { request: value as FrameQuery, binding: declared.binding };
}

export function createMiniAppFrameQueryBridge(options: {
  getDocument: () => MiniAppDocument;
  getState: () => MiniAppState;
  isActive: () => boolean;
  storageKey?: string | null;
  getStorageKey?: () => string | null;
  consumeReadBudget: () => boolean;
  trackController: (controller: AbortController, ids: string[], kind: "single" | "batch") => () => void;
  reply: (id: string, result?: MiniAppQueryResult, error?: string) => void;
  replyBatch: (id: string, result?: MiniAppQueryResult[], error?: string) => void;
  onRevoked: () => void;
}) {
  const resolveStorageKey = (): string | null =>
    options.getStorageKey ? options.getStorageKey() : (options.storageKey ?? null);

  const persistInitialQueryIfEligible = (
    cacheKey: string,
    meta: {
      appId: string;
      appRevision: number;
      datasetId: string;
      dataRevision: number;
      queryId: string;
      parameters: Record<string, string | string[]>;
      cursor?: string;
    },
    result: MiniAppQueryResult,
  ) => {
    const storageKey = resolveStorageKey();
    if (!storageKey || meta.cursor || Object.keys(meta.parameters).length > 0) return;
    void writeCachedMiniAppInitialQuery(storageKey, {
      appId: meta.appId,
      appRevision: meta.appRevision,
      datasetId: meta.datasetId,
      dataRevision: meta.dataRevision,
      queryId: meta.queryId,
      cacheKey,
      result,
    }).catch(() => undefined);
  };

  const batcher = createMicrotaskQueryBatcher({
    maxResultBytes: MAX_RESULT_BYTES,
    sendSingle: (item, revision, signal) => {
      const body: MiniAppQuery = {
        queryId: item.queryId,
        parameters: item.parameters,
        expectedRevision: revision,
        expectedDataRevision: item.dataRevision,
        ...(item.cursor ? { cursor: item.cursor } : {}),
      };
      return api<MiniAppQueryResult>(`/api/mini-apps/${encodeURIComponent(options.getDocument().app.id)}/query`, {
        method: "POST",
        body: JSON.stringify(body),
        signal,
        timeoutMs: 15_000,
      });
    },
    sendBatch: (body, signal) =>
      api<MiniAppQueryBatchResult>(`/api/mini-apps/${encodeURIComponent(options.getDocument().app.id)}/query-batch`, {
        method: "POST",
        body: JSON.stringify(body),
        signal,
        timeoutMs: 15_000,
      }),
    isStillValid: (revision, datasetId, dataRevision) => {
      const state = options.getState();
      return (
        options.isActive()
        && state.revision === revision
        && state.data.find((entry) => entry.datasetId === datasetId)?.revision === dataRevision
      );
    },
    onError: (error) => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        miniAppClientCache(resolveStorageKey()).clear();
        options.onRevoked();
      }
    },
    trackController: (controller, ids) => options.trackController(controller, ids, "single"),
  });

  const handleBatch = (data: Record<string, unknown>): boolean => {
    if (data.mausMiniApp !== 1 || data.type !== "query-batch") return false;
    const reqId = typeof data.id === "string" && data.id && data.id.length <= 100 ? data.id : null;
    if (!reqId) return true;
    if (!Array.isArray(data.queries) || data.queries.length < 1 || data.queries.length > 16) {
      options.replyBatch(reqId, undefined, "This query batch is invalid.");
      return true;
    }
    if (!canRunMiniAppFrame()) {
      options.replyBatch(reqId, undefined, "This Mini App requires the guarded desktop window.");
      return true;
    }
    const document = options.getDocument();
    const state = options.getState();
    if (state.appId !== document.app.id || state.status !== "active" || document.app.status !== "active") {
      options.replyBatch(reqId, undefined, "This app is archived and cannot read data.");
      return true;
    }
    if (state.revision !== document.app.revision) {
      options.replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
      return true;
    }
    const items: Array<{
      queryId: string;
      parameters: Record<string, string | string[]>;
      cursor?: string;
      expectedDataRevision: number;
      datasetId: string;
    }> = [];
    for (const rawItem of data.queries) {
      const parsedItem = parseFrameQuery(
        { mausMiniApp: 1, type: "query", id: reqId, ...(isRecord(rawItem) ? rawItem : {}) },
        document.bindings,
      );
      if (!parsedItem) {
        options.replyBatch(reqId, undefined, "This query or its parameters are unavailable.");
        return true;
      }
      const itemDataRev = state.data.find((entry) => entry.datasetId === parsedItem.binding.datasetId)?.revision;
      if (itemDataRev === undefined) {
        options.replyBatch(reqId, undefined, "This app's data is unavailable. Refresh and try again.");
        return true;
      }
      if (
        parsedItem.request.options?.expectedDataRevision !== undefined
        && parsedItem.request.options.expectedDataRevision !== itemDataRev
      ) {
        options.replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
        return true;
      }
      items.push({
        queryId: parsedItem.request.queryId,
        parameters: parsedItem.request.parameters,
        ...(parsedItem.request.options?.cursor ? { cursor: parsedItem.request.options.cursor } : {}),
        expectedDataRevision: itemDataRev,
        datasetId: parsedItem.binding.datasetId,
      });
    }
    const queryCache = miniAppClientCache(resolveStorageKey());
    const revision = state.revision;
    const cacheKeys = items.map((item) =>
      queryCache.queryKey({
        appId: document.app.id,
        appRevision: revision,
        datasetId: item.datasetId,
        dataRevision: item.expectedDataRevision,
        queryId: item.queryId,
        parameters: item.parameters,
        cursor: item.cursor,
      }),
    );
    const pages: Array<MiniAppQueryResult | null> = cacheKeys.map((key) => queryCache.getQuery(key));
    const missIndices: number[] = [];
    for (let i = 0; i < pages.length; i += 1) {
      if (pages[i] === null) missIndices.push(i);
    }
    if (missIndices.length === 0) {
      options.replyBatch(reqId, pages as MiniAppQueryResult[]);
      return true;
    }
    if (!options.consumeReadBudget()) {
      options.replyBatch(reqId, undefined, "Too many reads. Wait a minute and try again.");
      return true;
    }
    const controller = new AbortController();
    const untrack = options.trackController(controller, [reqId], "batch");
    const body: MiniAppQueryBatchRequest = {
      expectedRevision: revision,
      queries: missIndices.map((idx) => {
        const { datasetId: _datasetId, ...rest } = items[idx]!;
        return rest;
      }),
    };
    void api<MiniAppQueryBatchResult>(`/api/mini-apps/${encodeURIComponent(document.app.id)}/query-batch`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: controller.signal,
      timeoutMs: 15_000,
    })
      .then((response) => {
        const liveState = options.getState();
        if (!options.isActive() || controller.signal.aborted) return;
        if (liveState.revision !== revision) {
          options.replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
          return;
        }
        if (!canRunMiniAppFrame()) {
          options.replyBatch(reqId, undefined, "This Mini App requires the guarded desktop window.");
          return;
        }
        const liveCache = miniAppClientCache(resolveStorageKey());
        for (let m = 0; m < missIndices.length; m += 1) {
          const idx = missIndices[m]!;
          const item = items[idx]!;
          if (liveState.data.find((entry) => entry.datasetId === item.datasetId)?.revision !== item.expectedDataRevision) {
            options.replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
            return;
          }
          const entry = response.results[m];
          if (!entry || !entry.ok) {
            options.replyBatch(reqId, undefined, entry && !entry.ok ? entry.error : "The data read failed. Try again.");
            return;
          }
          if (
            !Array.isArray(entry.result.columns)
            || !Array.isArray(entry.result.rows)
            || entry.result.rows.length > 100
            || entry.result.revision !== item.expectedDataRevision
            || utf8Bytes(JSON.stringify(entry.result)) > MAX_RESULT_BYTES
          ) {
            options.replyBatch(reqId, undefined, "This result is too large. Narrow the query or use the next page.");
            return;
          }
          liveCache.setQuery(
            cacheKeys[idx]!,
            { appId: document.app.id, datasetId: item.datasetId, dataRevision: item.expectedDataRevision },
            entry.result,
          );
          persistInitialQueryIfEligible(
            cacheKeys[idx]!,
            {
              appId: document.app.id,
              appRevision: revision,
              datasetId: item.datasetId,
              dataRevision: item.expectedDataRevision,
              queryId: item.queryId,
              parameters: item.parameters,
              cursor: item.cursor,
            },
            entry.result,
          );
          pages[idx] = entry.result;
        }
        options.replyBatch(reqId, pages as MiniAppQueryResult[]);
      })
      .catch((error: unknown) => {
        if (!options.isActive() || controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          const liveCache = miniAppClientCache(resolveStorageKey());
          liveCache.clear();
          if (liveCache !== queryCache) queryCache.clear();
          options.onRevoked();
        }
        options.replyBatch(reqId, undefined, error instanceof Error ? error.message : "The data read failed. Try again.");
      })
      .finally(untrack);
    return true;
  };

  const handleSingle = (rawData: unknown): void => {
    const document = options.getDocument();
    const parsed = parseFrameQuery(rawData, document.bindings);
    if (!parsed) {
      if (isRecord(rawData) && rawData.mausMiniApp === 1 && rawData.type === "query" && typeof rawData.id === "string") {
        options.reply(rawData.id, undefined, "This query or its parameters are unavailable.");
      }
      return;
    }
    const { request, binding } = parsed;
    if (!canRunMiniAppFrame()) {
      options.reply(request.id, undefined, "This Mini App requires the guarded desktop window.");
      return;
    }
    const state = options.getState();
    if (state.appId !== document.app.id || state.status !== "active" || document.app.status !== "active") {
      options.reply(request.id, undefined, "This app is archived and cannot read data.");
      return;
    }
    if (state.revision !== document.app.revision) {
      options.reply(request.id, undefined, "Data changed while this report was being read. Refresh and try again.");
      return;
    }
    const dataRevision = state.data.find((entry) => entry.datasetId === binding.datasetId)?.revision;
    if (dataRevision === undefined) {
      options.reply(request.id, undefined, "This app's data is unavailable. Refresh and try again.");
      return;
    }
    if (request.options?.expectedDataRevision !== undefined && request.options.expectedDataRevision !== dataRevision) {
      options.reply(request.id, undefined, "Data changed while this report was being read. Refresh and try again.");
      return;
    }
    const queryCache = miniAppClientCache(resolveStorageKey());
    const revision = state.revision;
    const cacheKey = queryCache.queryKey({
      appId: document.app.id,
      appRevision: revision,
      datasetId: binding.datasetId,
      dataRevision,
      queryId: request.queryId,
      parameters: request.parameters,
      cursor: request.options?.cursor,
    });
    const cachedResult = queryCache.getQuery(cacheKey);
    if (cachedResult) {
      options.reply(request.id, cachedResult);
      return;
    }
    if (!options.consumeReadBudget()) {
      options.reply(request.id, undefined, "Too many reads. Wait a minute and try again.");
      return;
    }
    batcher.enqueue(revision, {
      requestId: request.id,
      queryId: request.queryId,
      parameters: request.parameters,
      ...(request.options?.cursor ? { cursor: request.options.cursor } : {}),
      datasetId: binding.datasetId,
      dataRevision,
      reply: (result, error) => {
        if (!error && !canRunMiniAppFrame()) {
          options.reply(request.id, undefined, "This Mini App requires the guarded desktop window.");
          return;
        }
        if (result && !error) {
          miniAppClientCache(resolveStorageKey()).setQuery(
            cacheKey,
            { appId: document.app.id, datasetId: binding.datasetId, dataRevision },
            result,
          );
          persistInitialQueryIfEligible(
            cacheKey,
            {
              appId: document.app.id,
              appRevision: revision,
              datasetId: binding.datasetId,
              dataRevision,
              queryId: request.queryId,
              parameters: request.parameters,
              cursor: request.options?.cursor,
            },
            result,
          );
        }
        options.reply(request.id, result, error);
      },
    });
  };

  return {
    handle(rawData: unknown): void {
      if (isRecord(rawData) && handleBatch(rawData)) return;
      handleSingle(rawData);
    },
    clear(error?: string): void {
      batcher.clear(error);
    },
  };
}
