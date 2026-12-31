import type {
  MiniAppDashboardReadResult,
  MiniAppDocument,
  MiniAppQueryResult,
  MiniAppState,
  MiniAppSummary,
} from "../../../shared/mini-apps.ts";

export const CLIENT_DOC_CACHE_MAX_ENTRIES = 12;
export const CLIENT_QUERY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const CLIENT_QUERY_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
export const CLIENT_KV_CACHE_MAX_BYTES = 512 * 1024;
export const CLIENT_DASHBOARD_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const CLIENT_DASHBOARD_CACHE_MAX_ENTRY_BYTES = 1_500_000;

export type MiniAppKvNamespace = "prefs" | "view-state";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export class MiniAppClientCache {
  private readonly maxDocs: number;
  private readonly maxQueryBytes: number;
  private readonly maxKvBytes: number;
  private readonly maxDashboardBytes: number;
  private readonly docs = new Map<string, MiniAppDocument>();
  private readonly docMetaByApp = new Map<string, { revision: number; templateVersion: number; etag: string | null }>();
  private readonly statesByApp = new Map<string, MiniAppState>();
  private inventoryCache: MiniAppSummary[] | null = null;
  private readonly queries = new Map<string, { appId: string; appRevision?: number; datasetId: string; dataRevision: number; bytes: number; result: MiniAppQueryResult }>();
  private queryBytes = 0;
  private readonly kv = new Map<string, { appId: string; revision: number; namespace: string; bytes: number; entries: Record<string, unknown> }>();
  private kvBytes = 0;
  private readonly dashboards = new Map<string, { appId: string; revision: number; resource: string; bytes: number; result: MiniAppDashboardReadResult }>();
  private dashboardBytes = 0;

  constructor(options: { maxDocs?: number; maxQueryBytes?: number; maxKvBytes?: number; maxDashboardBytes?: number } = {}) {
    this.maxDocs = options.maxDocs ?? CLIENT_DOC_CACHE_MAX_ENTRIES;
    this.maxQueryBytes = options.maxQueryBytes ?? CLIENT_QUERY_CACHE_MAX_BYTES;
    this.maxKvBytes = options.maxKvBytes ?? CLIENT_KV_CACHE_MAX_BYTES;
    this.maxDashboardBytes = options.maxDashboardBytes ?? CLIENT_DASHBOARD_CACHE_MAX_BYTES;
  }

  private docKey(appId: string, revision: number, templateVersion: number): string {
    return `${appId}:${revision}:${templateVersion}`;
  }

  private kvKey(appId: string, revision: number, namespace: string): string {
    return `${appId}:${revision}:${namespace}`;
  }

  private dashboardKey(appId: string, revision: number, resource: string): string {
    return `${appId}:${revision}:${resource}`;
  }

  getDocument(appId: string, revision: number, templateVersion: number): MiniAppDocument | null {
    const key = this.docKey(appId, revision, templateVersion);
    const hit = this.docs.get(key);
    if (!hit) return null;
    this.docs.delete(key);
    this.docs.set(key, hit);
    return hit;
  }

  setDocument(doc: MiniAppDocument, etag?: string | null): void {
    const key = this.docKey(doc.app.id, doc.app.revision, doc.app.templateVersion);
    this.docs.delete(key);
    while (this.docs.size >= this.maxDocs) {
      const oldest = this.docs.keys().next().value;
      if (oldest === undefined) break;
      this.docs.delete(oldest);
    }
    this.docs.set(key, doc);
    const prev = this.docMetaByApp.get(doc.app.id);
    const nextEtag = etag !== undefined
      ? etag
      : prev && prev.revision === doc.app.revision && prev.templateVersion === doc.app.templateVersion
        ? prev.etag
        : null;
    this.docMetaByApp.set(doc.app.id, {
      revision: doc.app.revision,
      templateVersion: doc.app.templateVersion,
      etag: nextEtag,
    });
  }

  getLatestDocument(appId: string): { doc: MiniAppDocument; etag: string | null } | null {
    const meta = this.docMetaByApp.get(appId);
    if (meta) {
      const hit = this.getDocument(appId, meta.revision, meta.templateVersion);
      if (hit) return { doc: hit, etag: meta.etag };
      this.docMetaByApp.delete(appId);
    }
    for (const [key, doc] of [...this.docs.entries()].reverse()) {
      if (doc.app.id === appId) {
        this.docs.delete(key);
        this.docs.set(key, doc);
        return { doc, etag: null };
      }
    }
    return null;
  }

  getState(appId: string): MiniAppState | null {
    return this.statesByApp.get(appId) ?? null;
  }

  setState(state: MiniAppState): void {
    this.statesByApp.set(state.appId, state);
  }

  getInventory(): MiniAppSummary[] | null {
    return this.inventoryCache;
  }

  setInventory(apps: MiniAppSummary[]): void {
    this.inventoryCache = apps;
  }

  getKnownDataRevisions(appId: string): Record<string, number> {
    const revisions: Record<string, number> = {};
    const state = this.statesByApp.get(appId);
    const expectedAppRev = state?.revision;
    const expectedByDataset = state ? new Map(state.data.map((entry) => [entry.datasetId, entry.revision])) : null;
    for (const entry of this.queries.values()) {
      if (entry.appId !== appId) continue;
      if (expectedAppRev !== undefined && entry.appRevision !== undefined && entry.appRevision !== expectedAppRev) continue;
      if (expectedByDataset && expectedByDataset.get(entry.datasetId) !== entry.dataRevision) continue;
      const prev = revisions[entry.datasetId];
      if (prev === undefined || entry.dataRevision > prev) {
        revisions[entry.datasetId] = entry.dataRevision;
      }
    }
    return revisions;
  }

  invalidateApp(appId: string): void {
    for (const key of this.docs.keys()) {
      if (key.startsWith(`${appId}:`)) this.docs.delete(key);
    }
    this.docMetaByApp.delete(appId);
    this.statesByApp.delete(appId);
    for (const [key, entry] of this.queries.entries()) {
      if (entry.appId === appId) this.deleteQuery(key);
    }
    this.invalidateKv(appId);
    this.invalidateDashboard(appId);
  }

  invalidateDataset(datasetId: string, belowRevision?: number): void {
    for (const [key, entry] of this.queries.entries()) {
      if (entry.datasetId !== datasetId) continue;
      if (belowRevision !== undefined && entry.dataRevision >= belowRevision) continue;
      this.deleteQuery(key);
    }
  }

  queryKey(input: {
    appId: string;
    appRevision: number;
    datasetId: string;
    dataRevision: number;
    queryId: string;
    parameters: Record<string, string | string[]>;
    cursor?: string;
  }): string {
    return `${input.appId}:${input.appRevision}:${input.datasetId}:${input.dataRevision}:${input.queryId}:${canonical(input.parameters)}:${input.cursor ?? ""}`;
  }

  getQuery(key: string): MiniAppQueryResult | null {
    const hit = this.queries.get(key);
    if (!hit) return null;
    this.queries.delete(key);
    this.queries.set(key, hit);
    return structuredClone(hit.result);
  }

  setQuery(key: string, meta: { appId: string; appRevision?: number; datasetId: string; dataRevision: number }, result: MiniAppQueryResult): void {
    const bytes = JSON.stringify(result).length;
    if (bytes > CLIENT_QUERY_CACHE_MAX_ENTRY_BYTES || bytes > this.maxQueryBytes) return;
    this.deleteQuery(key);
    while (this.queryBytes + bytes > this.maxQueryBytes && this.queries.size > 0) {
      const oldest = this.queries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteQuery(oldest);
    }
    this.queries.set(key, { ...meta, bytes, result: structuredClone(result) });
    this.queryBytes += bytes;
  }

  getKv(appId: string, revision: number, namespace: string, keys?: readonly string[]): Record<string, unknown> | null {
    const key = this.kvKey(appId, revision, namespace);
    const hit = this.kv.get(key);
    if (!hit) return null;
    this.kv.delete(key);
    this.kv.set(key, hit);
    if (!keys) return structuredClone(hit.entries);
    const picked: Record<string, unknown> = {};
    for (const k of keys) {
      if (Object.hasOwn(hit.entries, k)) picked[k] = structuredClone(hit.entries[k]);
    }
    return picked;
  }

  setKvNamespace(appId: string, revision: number, namespace: string, entries: Record<string, unknown>): void {
    const key = this.kvKey(appId, revision, namespace);
    const bytes = JSON.stringify(entries).length;
    if (bytes > this.maxKvBytes) return;
    this.deleteKv(key);
    for (const [existingKey, existing] of this.kv.entries()) {
      if (existing.appId === appId && existing.namespace === namespace && existing.revision !== revision) {
        this.deleteKv(existingKey);
      }
    }
    while (this.kvBytes + bytes > this.maxKvBytes && this.kv.size > 0) {
      const oldest = this.kv.keys().next().value;
      if (oldest === undefined) break;
      this.deleteKv(oldest);
    }
    this.kv.set(key, { appId, revision, namespace, bytes, entries: structuredClone(entries) });
    this.kvBytes += bytes;
  }

  mergeKvNamespace(appId: string, revision: number, namespace: string, entries: Record<string, unknown>): Record<string, unknown> | null {
    const existing = this.getKv(appId, revision, namespace);
    if (!existing) return null;
    const merged = { ...existing, ...structuredClone(entries) };
    this.setKvNamespace(appId, revision, namespace, merged);
    return merged;
  }

  deleteKvKeys(appId: string, revision: number, namespace: string, keys: readonly string[]): Record<string, unknown> | null {
    const existing = this.getKv(appId, revision, namespace);
    if (!existing) return null;
    for (const k of keys) delete existing[k];
    this.setKvNamespace(appId, revision, namespace, existing);
    return existing;
  }

  invalidateKv(appId: string, namespace?: string): void {
    for (const [key, entry] of this.kv.entries()) {
      if (entry.appId !== appId) continue;
      if (namespace !== undefined && entry.namespace !== namespace) continue;
      this.deleteKv(key);
    }
  }

  getDashboard(appId: string, revision: number, resource: string): MiniAppDashboardReadResult | null {
    const key = this.dashboardKey(appId, revision, resource);
    const hit = this.dashboards.get(key);
    if (!hit) return null;
    this.dashboards.delete(key);
    this.dashboards.set(key, hit);
    return structuredClone(hit.result);
  }

  setDashboard(appId: string, revision: number, resource: string, result: MiniAppDashboardReadResult): void {
    const key = this.dashboardKey(appId, revision, resource);
    const bytes = JSON.stringify(result).length;
    if (bytes > CLIENT_DASHBOARD_CACHE_MAX_ENTRY_BYTES || bytes > this.maxDashboardBytes) return;
    this.deleteDashboard(key);
    for (const [existingKey, existing] of this.dashboards.entries()) {
      if (existing.appId === appId && existing.resource === resource && existing.revision !== revision) {
        this.deleteDashboard(existingKey);
      }
    }
    while (this.dashboardBytes + bytes > this.maxDashboardBytes && this.dashboards.size > 0) {
      const oldest = this.dashboards.keys().next().value;
      if (oldest === undefined) break;
      this.deleteDashboard(oldest);
    }
    this.dashboards.set(key, { appId, revision, resource, bytes, result: structuredClone(result) });
    this.dashboardBytes += bytes;
  }

  invalidateDashboard(appId: string, resource?: string): void {
    for (const [key, entry] of this.dashboards.entries()) {
      if (entry.appId !== appId) continue;
      if (resource !== undefined && entry.resource !== resource) continue;
      this.deleteDashboard(key);
    }
  }

  clear(): void {
    this.docs.clear();
    this.docMetaByApp.clear();
    this.statesByApp.clear();
    this.inventoryCache = null;
    this.queries.clear();
    this.queryBytes = 0;
    this.kv.clear();
    this.kvBytes = 0;
    this.dashboards.clear();
    this.dashboardBytes = 0;
  }

  get docCount(): number { return this.docs.size; }
  get queryCount(): number { return this.queries.size; }
  get kvCount(): number { return this.kv.size; }
  get dashboardCount(): number { return this.dashboards.size; }

  private deleteQuery(key: string): void {
    const existing = this.queries.get(key);
    if (!existing) return;
    this.queries.delete(key);
    this.queryBytes = Math.max(0, this.queryBytes - existing.bytes);
  }

  private deleteKv(key: string): void {
    const existing = this.kv.get(key);
    if (!existing) return;
    this.kv.delete(key);
    this.kvBytes = Math.max(0, this.kvBytes - existing.bytes);
  }

  private deleteDashboard(key: string): void {
    const existing = this.dashboards.get(key);
    if (!existing) return;
    this.dashboards.delete(key);
    this.dashboardBytes = Math.max(0, this.dashboardBytes - existing.bytes);
  }
}

const cachesByScope = new Map<string, MiniAppClientCache>();

export function miniAppClientCache(scopeKey: string | null): MiniAppClientCache {
  const key = scopeKey || "__default__";
  let cache = cachesByScope.get(key);
  if (!cache) {
    cache = new MiniAppClientCache();
    cachesByScope.set(key, cache);
  }
  return cache;
}

export function clearMiniAppClientCache(scopeKey?: string | null): void {
  if (scopeKey === undefined) {
    for (const cache of cachesByScope.values()) cache.clear();
    cachesByScope.clear();
    return;
  }
  const key = scopeKey || "__default__";
  cachesByScope.get(key)?.clear();
  cachesByScope.delete(key);
}
