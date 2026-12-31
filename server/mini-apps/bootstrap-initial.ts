import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import type {
  MiniAppBootstrapInitialDashboard,
  MiniAppBootstrapInitialKv,
  MiniAppBootstrapInitialQuery,
  MiniAppBootstrapRequest,
  MiniAppBootstrapResponse,
  MiniAppDashboardReadResult,
  MiniAppDocument,
  MiniAppQueryBatchResult,
  MiniAppState,
  MiniAppSummary,
} from "../../shared/mini-apps.ts";
import { MINI_APP_KV_NAMESPACES, type MiniAppKvStore } from "./kv.ts";
import type { MiniAppActor } from "./registry.ts";

export const MINI_APP_BOOTSTRAP_QUERY_MAX = 16;
export const MINI_APP_BOOTSTRAP_INITIAL_QUERIES_MAX_BYTES = 768 * 1024;
export const MINI_APP_BOOTSTRAP_INITIAL_KV_MAX_BYTES = 64 * 1024;
export const MINI_APP_BOOTSTRAP_INITIAL_DASHBOARD_MAX_BYTES = 1_200_000;

export interface BootstrapInitialDeps {
  actor: MiniAppActor;
  appId: string;
  state: MiniAppState;
  app: MiniAppSummary | null;
  bindings: readonly MiniAppDataBinding[] | null;
  document: MiniAppDocument | null;
  request: MiniAppBootstrapRequest;
  queryBatch?: (actor: MiniAppActor, id: string, raw: unknown) => Promise<MiniAppQueryBatchResult>;
  dashboardRead?: (actor: MiniAppActor, id: string, raw: unknown) => Promise<MiniAppDashboardReadResult>;
  kvStore?: Pick<MiniAppKvStore, "get">;
}

function primaryHtmlDashboardResource(app: MiniAppSummary | null): "teams" | "usage" | null {
  const dashboard = app?.dashboard;
  if (!dashboard || dashboard.renderer !== "html") return null;
  const resources = dashboard.resources as readonly string[];
  if (dashboard.kind === "agent-team" && resources.includes("teams")) return "teams";
  if (dashboard.kind === "usage" && resources.includes("usage")) return "usage";
  return null;
}

async function collectInitialQueries(deps: BootstrapInitialDeps): Promise<MiniAppBootstrapInitialQuery[] | undefined> {
  if (deps.request.includeInitialData !== true) return undefined;
  if (deps.state.status !== "active" || typeof deps.queryBatch !== "function") return undefined;
  const bindings = deps.document?.bindings ?? deps.bindings;
  if (!bindings?.length) return undefined;

  const dataRevByDataset = new Map(deps.state.data.map((entry) => [entry.datasetId, entry.revision]));
  const knownRevs = deps.request.knownDataRevisions;
  const planned: Array<{ queryId: string; datasetId: string; dataRevision: number }> = [];

  for (const binding of bindings) {
    const dataRevision = dataRevByDataset.get(binding.datasetId);
    if (dataRevision === undefined) continue;
    if (knownRevs && Object.hasOwn(knownRevs, binding.datasetId) && knownRevs[binding.datasetId] === dataRevision) {
      continue;
    }
    for (const [queryId, query] of Object.entries(binding.queries)) {
      if (Object.keys(query.parameters).length > 0) continue;
      planned.push({ queryId, datasetId: binding.datasetId, dataRevision });
      if (planned.length >= MINI_APP_BOOTSTRAP_QUERY_MAX) break;
    }
    if (planned.length >= MINI_APP_BOOTSTRAP_QUERY_MAX) break;
  }

  if (!planned.length) return undefined;

  let batch: MiniAppQueryBatchResult;
  try {
    batch = await deps.queryBatch(deps.actor, deps.appId, {
      expectedRevision: deps.state.revision,
      queries: planned.map((item) => ({ queryId: item.queryId, parameters: {} })),
    });
  } catch {
    return undefined;
  }

  const out: MiniAppBootstrapInitialQuery[] = [];
  let totalBytes = 0;
  for (let i = 0; i < planned.length; i += 1) {
    const entry = batch.results[i];
    if (!entry || !entry.ok) continue;
    const item: MiniAppBootstrapInitialQuery = {
      queryId: planned[i]!.queryId,
      datasetId: planned[i]!.datasetId,
      dataRevision: planned[i]!.dataRevision,
      result: entry.result,
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (totalBytes + itemBytes > MINI_APP_BOOTSTRAP_INITIAL_QUERIES_MAX_BYTES) continue;
    totalBytes += itemBytes;
    out.push(item);
  }
  return out.length ? out : undefined;
}

function collectInitialKv(deps: BootstrapInitialDeps): MiniAppBootstrapInitialKv | undefined {
  if (deps.request.includeKv !== true) return undefined;
  if (deps.actor.botId || deps.state.status !== "active" || !deps.kvStore) return undefined;
  try {
    const namespaces: Record<string, Record<string, unknown>> = {};
    for (const ns of MINI_APP_KV_NAMESPACES) {
      const snap = deps.kvStore.get(deps.actor, deps.appId, { namespace: ns });
      namespaces[ns] = snap.entries;
    }
    const payload: MiniAppBootstrapInitialKv = { revision: deps.state.revision, namespaces };
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MINI_APP_BOOTSTRAP_INITIAL_KV_MAX_BYTES) {
      return undefined;
    }
    return payload;
  } catch {
    return undefined;
  }
}

async function collectInitialDashboard(deps: BootstrapInitialDeps): Promise<MiniAppBootstrapInitialDashboard | undefined> {
  if (deps.request.includeDashboard !== true) return undefined;
  if (deps.actor.botId || deps.state.status !== "active" || typeof deps.dashboardRead !== "function") return undefined;
  const resource = primaryHtmlDashboardResource(deps.document?.app ?? deps.app);
  if (!resource) return undefined;
  try {
    const result = await deps.dashboardRead(deps.actor, deps.appId, {
      resource,
      expectedRevision: deps.state.revision,
    });
    const payload: MiniAppBootstrapInitialDashboard = {
      resource,
      revision: deps.state.revision,
      result,
    };
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MINI_APP_BOOTSTRAP_INITIAL_DASHBOARD_MAX_BYTES) {
      return undefined;
    }
    return payload;
  } catch {
    return undefined;
  }
}

export async function attachBootstrapInitialData(
  base: MiniAppBootstrapResponse,
  deps: BootstrapInitialDeps,
): Promise<MiniAppBootstrapResponse> {
  if (
    deps.request.includeInitialData !== true
    && deps.request.includeKv !== true
    && deps.request.includeDashboard !== true
  ) {
    return base;
  }
  const [initialQueries, initialDashboard] = await Promise.all([
    collectInitialQueries(deps),
    collectInitialDashboard(deps),
  ]);
  const initialKv = collectInitialKv(deps);
  if (!initialQueries && !initialKv && !initialDashboard) return base;
  return {
    ...base,
    ...(initialQueries ? { initialQueries } : {}),
    ...(initialKv ? { initialKv } : {}),
    ...(initialDashboard ? { initialDashboard } : {}),
  };
}
