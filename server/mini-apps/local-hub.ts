import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import {
  isValidMiniAppReleaseSlug,
  MINI_APP_LOCAL_HUB_PACKAGE_PREFIX,
  miniAppReleasePackage,
  parseLocalHubReleasePackageId,
  parseTrustedCustomReleasePackageId,
} from "../../shared/mini-app-release-packages.ts";
import {
  MINI_APP_RELEASE_ASSETS,
  MINI_APP_RELEASE_BOUNDS,
  type MiniAppHubHealthResult,
  type MiniAppReleaseManifestV1,
  type MiniAppReleaseQueriesFile,
  type MiniAppReleaseSourceConfig,
  type MiniAppReleaseSourceConfigUpdate,
  type MiniAppReleaseSourceMode,
} from "../../shared/mini-apps.ts";
import {
  miniAppReleaseMapping,
  MiniAppReleaseSource,
  type MiniAppReleaseDescriptor,
  type MiniAppReleaseReader,
  type MiniAppReleaseSummary,
} from "./release-source.ts";
import { appFailure, COMMIT_SHA_RE, SEMVER_3_RE } from "./validation.ts";

const ALLOWED_ASSETS = new Set<string>(MINI_APP_RELEASE_ASSETS);
const HUB_DEFAULT_TIMEOUT_MS = 10_000;
const RELEASE_TAG_RE = /^mini-app\/([a-z0-9][a-z0-9-]{0,62})\/v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const BLOCKED_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata.goog"]);

export interface StoredReleaseSourceConfig {
  mode: MiniAppReleaseSourceMode;
  hubUrl: string | null;
  token: string | null;
}

export const releaseSourceConfigUpdateSchema = z.object({
  mode: z.enum(["github", "local-hub"]),
  hubUrl: z.string().trim().max(512).nullable().optional(),
  token: z.string().max(512).nullable().optional(),
}).strict();

export const hubPublishRequestSchema = z.object({
  appVersion: z.string().regex(SEMVER_3_RE),
  notes: z.string().max(2000).optional(),
}).strict();

export const hubHealthCheckSchema = z.object({
  hubUrl: z.string().trim().max(512).optional(),
  token: z.string().max(512).nullable().optional(),
}).strict();

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "host.docker.internal") {
    return true;
  }
  if (host.endsWith(".local") || host.endsWith(".ts.net") || host.endsWith(".internal")) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  return false;
}

/** Validates and normalizes a Local Docker Hub base URL. */
export function normalizeLocalHubUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw appFailure(400, "Invalid Local Hub URL. Use a valid http:// or https:// address.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw appFailure(400, "Local Hub URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw appFailure(400, "Local Hub URL must not embed credentials; use the Bearer token field instead.");
  }
  if (parsed.search || parsed.hash) {
    throw appFailure(400, "Local Hub URL must not contain query parameters or hash fragments.");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || BLOCKED_HOSTS.has(host)) {
    throw appFailure(400, "This Local Hub host is not allowed.");
  }
  if (parsed.protocol === "http:" && !isPrivateOrLoopbackHost(host)) {
    throw appFailure(400, "Plain http:// Local Hub URLs are limited to localhost, private LAN, or Tailnet addresses. Use https:// for remote hosts.");
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

export function parseReleaseSourceConfigUpdate(raw: unknown): MiniAppReleaseSourceConfigUpdate {
  const parsed = releaseSourceConfigUpdateSchema.safeParse(raw);
  if (!parsed.success) throw appFailure(400, "Invalid Mini App release source configuration.");
  const data = parsed.data;
  const normalizedUrl = data.hubUrl && data.hubUrl.length > 0 ? normalizeLocalHubUrl(data.hubUrl) : null;
  if (data.mode === "local-hub" && !normalizedUrl) {
    throw appFailure(400, "Enter a Local Docker Hub URL before switching to Local Hub mode.");
  }
  return {
    mode: data.mode,
    ...(data.hubUrl !== undefined ? { hubUrl: normalizedUrl } : {}),
    ...(data.token !== undefined ? { token: data.token } : {}),
  };
}

export function readStoredReleaseSource(db: DatabaseSync, ownerId: string): StoredReleaseSourceConfig {
  const row = db.prepare(
    "SELECT source_mode, hub_url, hub_token FROM mini_app_update_preferences WHERE owner_id = ?",
  ).get(ownerId) as { source_mode?: string | null; hub_url?: string | null; hub_token?: string | null } | undefined;
  const mode: MiniAppReleaseSourceMode = row?.source_mode === "local-hub" ? "local-hub" : "github";
  return {
    mode,
    hubUrl: row?.hub_url ?? null,
    token: row?.hub_token ?? null,
  };
}

export function toPublicReleaseSourceConfig(stored: StoredReleaseSourceConfig): MiniAppReleaseSourceConfig {
  return {
    mode: stored.mode,
    hubUrl: stored.hubUrl,
    hasToken: Boolean(stored.token && stored.token.length > 0),
  };
}

export function writeStoredReleaseSource(
  db: DatabaseSync,
  ownerId: string,
  input: MiniAppReleaseSourceConfigUpdate,
): MiniAppReleaseSourceConfig {
  const existing = readStoredReleaseSource(db, ownerId);
  const nextHubUrl = input.hubUrl !== undefined ? input.hubUrl : existing.hubUrl;
  if (input.mode === "local-hub" && !nextHubUrl) {
    throw appFailure(400, "Enter a Local Docker Hub URL before switching to Local Hub mode.");
  }
  let nextToken = existing.token;
  if (input.token !== undefined) {
    const trimmed = input.token === null ? "" : input.token.trim();
    nextToken = trimmed.length > 0 ? trimmed : null;
  }
  const now = Date.now();
  db.prepare(`
    INSERT INTO mini_app_update_preferences (owner_id, auto_update, source_mode, hub_url, hub_token, updated_at)
    VALUES (?, 0, ?, ?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET
      source_mode = excluded.source_mode,
      hub_url = excluded.hub_url,
      hub_token = excluded.hub_token,
      updated_at = excluded.updated_at
  `).run(ownerId, input.mode, nextHubUrl, nextToken, now);
  return toPublicReleaseSourceConfig({ mode: input.mode, hubUrl: nextHubUrl, token: nextToken });
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared && Number(declared) > maxBytes) {
    throw appFailure(413, "Local Hub response exceeded maximum allowed size.");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw appFailure(413, "Local Hub response exceeded maximum allowed size.");
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw appFailure(413, "Local Hub response exceeded maximum allowed size.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function buildHeaders(token: string | null | undefined, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/**
 * HTTP MiniAppReleaseReader speaking the exact same release contract as GitHub
 * Releases against a self-hosted Local Docker Mini App Release Hub.
 */
export class HttpMiniAppReleaseReader implements MiniAppReleaseReader {
  private readonly hubUrl: string;
  private readonly token: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    hubUrl: string;
    token?: string | null;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.hubUrl = normalizeLocalHubUrl(options.hubUrl);
    this.token = options.token?.trim() || null;
    this.timeoutMs = options.timeoutMs ?? HUB_DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  scoped(): MiniAppReleaseReader {
    return this;
  }

  private async request(path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.hubUrl}${path}`, {
        method: "GET",
        headers: buildHeaders(this.token, { accept: "application/json, text/html" }),
        redirect: "error",
        signal: combinedSignal(this.timeoutMs, signal),
      });
    } catch {
      throw appFailure(503, "Local Docker Mini App Hub is unreachable.");
    }
    if (res.status === 404) throw appFailure(404, "Mini App release was not found on the Local Hub.");
    if (res.status === 401 || res.status === 403) {
      throw appFailure(503, "Local Docker Mini App Hub rejected authentication. Check your Bearer token.");
    }
    if (!res.ok) throw appFailure(503, `Local Docker Mini App Hub returned HTTP ${res.status}.`);
    return await readBoundedBytes(res, maxBytes);
  }

  async listReleases(_repo: string, slug: string, signal?: AbortSignal): Promise<MiniAppReleaseSummary[]> {
    if (!isValidMiniAppReleaseSlug(slug)) throw appFailure(400, "Invalid Mini App release slug.");
    const raw = await this.request(`/v1/apps/${encodeURIComponent(slug)}/releases`, 512 * 1024, signal);
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(raw).toString("utf8")); }
    catch { throw appFailure(503, "Invalid release listing from Local Docker Mini App Hub."); }
    const schema = z.object({
      releases: z.array(z.object({
        tagName: z.string(),
        isDraft: z.boolean().default(false),
        isPrerelease: z.boolean().default(false),
      })),
    });
    const rows = schema.safeParse(parsed);
    if (!rows.success) throw appFailure(503, "Invalid release listing schema from Local Docker Mini App Hub.");
    return rows.data.releases;
  }

  async viewRelease(_repo: string, tagName: string, signal?: AbortSignal): Promise<MiniAppReleaseDescriptor | null> {
    const match = RELEASE_TAG_RE.exec(tagName);
    if (!match) throw appFailure(400, "Invalid Mini App release tag.");
    const [, slug, version] = match;
    let raw: Uint8Array;
    try {
      raw = await this.request(`/v1/apps/${encodeURIComponent(slug!)}/releases/${encodeURIComponent(version!)}`, 256 * 1024, signal);
    } catch (error) {
      if (error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 404) {
        return null;
      }
      throw error;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.from(raw).toString("utf8")); }
    catch { throw appFailure(503, "Invalid release metadata from Local Docker Mini App Hub."); }
    const schema = z.object({
      tagName: z.string(),
      tagCommitSha: z.string().regex(COMMIT_SHA_RE),
      targetCommitish: z.string().optional(),
      isDraft: z.boolean().default(false),
      isPrerelease: z.boolean().default(false),
      assets: z.array(z.object({ name: z.string(), size: z.number().int().nonnegative() })),
    });
    const view = schema.safeParse(parsed);
    if (!view.success) throw appFailure(503, "Invalid release metadata schema from Local Docker Mini App Hub.");
    return {
      ...view.data,
      tagCommitSha: view.data.tagCommitSha.toLowerCase(),
    };
  }

  async readAsset(
    _repo: string,
    tagName: string,
    assetName: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const match = RELEASE_TAG_RE.exec(tagName);
    if (!match) throw appFailure(400, "Invalid Mini App release tag.");
    if (!ALLOWED_ASSETS.has(assetName)) throw appFailure(400, "Invalid Mini App release asset name.");
    const [, slug, version] = match;
    return await this.request(
      `/v1/apps/${encodeURIComponent(slug!)}/releases/${encodeURIComponent(version!)}/assets/${encodeURIComponent(assetName)}`,
      maxBytes,
      signal,
    );
  }
}

/** Converts installed local Data bindings into a portable `queries.json` payload (stripping local datasetIds). */
export function buildPortableQueriesFile(bindings: readonly MiniAppDataBinding[]): MiniAppReleaseQueriesFile {
  return {
    contractVersion: "1",
    dataSlots: bindings.map((binding) => ({
      id: binding.id,
      source: {
        schema: binding.source.schema ?? null,
        table: binding.source.table ?? null,
      },
      fields: binding.fields,
      queries: binding.queries,
    })),
  };
}

export async function checkLocalHubHealth(options: {
  hubUrl: string;
  token?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<MiniAppHubHealthResult> {
  const hubUrl = normalizeLocalHubUrl(options.hubUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 6_000;
  try {
    const healthRes = await fetchImpl(`${hubUrl}/health`, {
      method: "GET",
      headers: buildHeaders(options.token, { accept: "application/json" }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!healthRes.ok) {
      return { ok: false, hubUrl, error: `Local Hub /health returned HTTP ${healthRes.status}.` };
    }
    const raw = await readBoundedBytes(healthRes, 16 * 1024);
    const parsed = z.object({
      ok: z.boolean(),
      service: z.string().optional(),
      protocolVersion: z.number().int().optional(),
      authRequired: z.boolean().optional(),
      appCount: z.number().int().nonnegative().optional(),
    }).safeParse(JSON.parse(Buffer.from(raw).toString("utf8")));
    if (!parsed.success || !parsed.data.ok) {
      return { ok: false, hubUrl, error: "Unexpected response from Local Hub /health." };
    }
    if (parsed.data.authRequired) {
      const authRes = await fetchImpl(`${hubUrl}/v1/apps`, {
        method: "GET",
        headers: buildHeaders(options.token, { accept: "application/json" }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (authRes.status === 401 || authRes.status === 403) {
        return {
          ok: false,
          hubUrl,
          service: parsed.data.service,
          protocolVersion: parsed.data.protocolVersion,
          authRequired: true,
          error: "Authentication failed: Bearer token is missing or invalid.",
        };
      }
      if (!authRes.ok) {
        return { ok: false, hubUrl, error: `Local Hub /v1/apps returned HTTP ${authRes.status}.` };
      }
    }
    return {
      ok: true,
      hubUrl,
      service: parsed.data.service,
      protocolVersion: parsed.data.protocolVersion,
      authRequired: parsed.data.authRequired,
      appCount: parsed.data.appCount,
    };
  } catch (error) {
    return {
      ok: false,
      hubUrl,
      error: error instanceof Error ? error.message : "Could not connect to Local Docker Hub.",
    };
  }
}

export async function publishToLocalHub(options: {
  hubUrl: string;
  token?: string | null;
  slug: string;
  packageId: string;
  appVersion: string;
  requires: readonly string[];
  html: string;
  queries: MiniAppReleaseQueriesFile;
  notes?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ tagName: string; manifest: MiniAppReleaseManifestV1 }> {
  const hubUrl = normalizeLocalHubUrl(options.hubUrl);
  if (!isValidMiniAppReleaseSlug(options.slug)) throw appFailure(400, "Invalid Mini App slug for Local Hub release.");
  if (Buffer.byteLength(options.html, "utf8") > MINI_APP_RELEASE_BOUNDS.htmlBytes) {
    throw appFailure(413, "Mini App index.html exceeds 512 KiB limit.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${hubUrl}/v1/apps/${encodeURIComponent(options.slug)}/releases`, {
      method: "POST",
      headers: buildHeaders(options.token, { "content-type": "application/json", accept: "application/json" }),
      body: JSON.stringify({
        appVersion: options.appVersion,
        packageId: options.packageId,
        requires: [...options.requires],
        html: options.html,
        queries: options.queries,
        ...(options.notes ? { notes: options.notes } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? HUB_DEFAULT_TIMEOUT_MS),
    });
  } catch {
    throw appFailure(503, "Local Docker Mini App Hub is unreachable.");
  }
  const raw = await readBoundedBytes(res, 64 * 1024);
  let body: unknown;
  try { body = JSON.parse(Buffer.from(raw).toString("utf8")); } catch { body = null; }
  if (!res.ok) {
    const msg = body && typeof body === "object" && "error" in body && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : `Local Docker Hub publish failed (HTTP ${res.status}).`;
    throw appFailure(res.status === 409 ? 409 : res.status === 400 ? 400 : 503, msg);
  }
  const parsed = z.object({
    tagName: z.string(),
    manifest: z.object({
      formatVersion: z.literal(1),
      packageId: z.string(),
      appVersion: z.string().regex(SEMVER_3_RE),
      sourceCommit: z.string().regex(COMMIT_SHA_RE),
      requires: z.array(z.string()),
      artifacts: z.object({
        "index.html": z.object({ bytes: z.number().int().positive(), sha256: z.string() }),
        "queries.json": z.object({ bytes: z.number().int().positive(), sha256: z.string() }),
      }),
    }),
  }).safeParse(body);
  if (!parsed.success) throw appFailure(503, "Local Docker Hub returned an invalid publish receipt.");
  return parsed.data;
}

export function localHubPackageIdForSlug(slug: string): string {
  if (!isValidMiniAppReleaseSlug(slug)) throw appFailure(400, "Invalid Mini App slug.");
  return `${MINI_APP_LOCAL_HUB_PACKAGE_PREFIX}${slug}`;
}

/** Caches the active MiniAppReleaseSource per stored config tuple so adoption caches remain warm. */
export class ReleaseSourceResolver {
  private readonly defaultSource: MiniAppReleaseSource;
  private readonly fetchImpl?: typeof fetch;
  private cachedKey = "";
  private cachedSource: MiniAppReleaseSource | null = null;

  constructor(defaultSource: MiniAppReleaseSource, fetchImpl?: typeof fetch) {
    this.defaultSource = defaultSource;
    this.fetchImpl = fetchImpl;
  }

  resolve(db: DatabaseSync, ownerId: string): MiniAppReleaseSource {
    const stored = readStoredReleaseSource(db, ownerId);
    if (stored.mode !== "local-hub" || !stored.hubUrl) return this.defaultSource;
    const key = `${stored.mode}\0${stored.hubUrl}\0${stored.token ?? ""}`;
    if (this.cachedSource && this.cachedKey === key) return this.cachedSource;
    const source = new MiniAppReleaseSource({
      reader: new HttpMiniAppReleaseReader({
        hubUrl: stored.hubUrl,
        token: stored.token,
        fetchImpl: this.fetchImpl,
      }),
      repo: stored.hubUrl,
      mode: "local-hub",
    });
    this.cachedKey = key;
    this.cachedSource = source;
    return source;
  }
}

export async function checkConfiguredHubHealth(
  db: DatabaseSync,
  ownerId: string,
  raw: unknown,
  fetchImpl?: typeof fetch,
): Promise<MiniAppHubHealthResult> {
  const parsed = hubHealthCheckSchema.safeParse(raw ?? {});
  if (!parsed.success) throw appFailure(400, "Invalid Local Hub health check request.");
  const stored = readStoredReleaseSource(db, ownerId);
  const hubUrl = parsed.data.hubUrl && parsed.data.hubUrl.length > 0 ? parsed.data.hubUrl : stored.hubUrl;
  if (!hubUrl) throw appFailure(400, "Enter a Local Docker Hub URL to test connectivity.");
  const token = parsed.data.token !== undefined ? parsed.data.token : stored.token;
  return await checkLocalHubHealth({ hubUrl, token, fetchImpl });
}

export function resolveHubPublishTarget(
  app: import("../../shared/mini-apps.ts").MiniAppSummary,
): { slug: string; packageId: string; requires: string[]; nativeOrDashboard: boolean } {
  const builtIn = miniAppReleaseMapping(app, { mode: "github" });
  if (builtIn?.kind) {
    const pkg = miniAppReleasePackage(builtIn.kind);
    const nativeOrDashboard = builtIn.kind === "agent-team" || builtIn.kind === "usage"
      || builtIn.kind === "hongguo" || builtIn.kind === "mojo";
    return {
      slug: pkg.releaseSlug,
      packageId: pkg.packageId,
      requires: pkg.capability ? [pkg.capability] : [],
      nativeOrDashboard,
    };
  }
  const existing = app.release?.packageId
    ? (parseLocalHubReleasePackageId(app.release.packageId) ?? parseTrustedCustomReleasePackageId(app.release.packageId))
    : null;
  if (existing) {
    return { slug: existing.releaseSlug, packageId: existing.packageId, requires: [], nativeOrDashboard: false };
  }
  return {
    slug: app.slug,
    packageId: localHubPackageIdForSlug(app.slug),
    requires: [],
    nativeOrDashboard: false,
  };
}

export async function executeHubPublish(deps: {
  db: DatabaseSync;
  ownerId: string;
  raw: unknown;
  document: { app: import("../../shared/mini-apps.ts").MiniAppSummary; html: string; bindings: readonly MiniAppDataBinding[] };
  fetchImpl?: typeof fetch;
}): Promise<{ tagName: string; manifest: MiniAppReleaseManifestV1; provenance: import("../../shared/mini-apps.ts").MiniAppReleaseProvenance }> {
  const parsed = hubPublishRequestSchema.safeParse(deps.raw);
  if (!parsed.success) throw appFailure(400, "Invalid Local Hub release publish request.");
  const stored = readStoredReleaseSource(deps.db, deps.ownerId);
  if (stored.mode !== "local-hub" || !stored.hubUrl) {
    throw appFailure(409, "Switch Release Source to Local Docker Hub before publishing a local release.");
  }
  if (deps.document.app.status !== "active") throw appFailure(409, "This Mini App is archived.");
  const target = resolveHubPublishTarget(deps.document.app);
  const queries = target.nativeOrDashboard ? { contractVersion: "1", dataSlots: [] } : buildPortableQueriesFile(deps.document.bindings);
  const published = await publishToLocalHub({
    hubUrl: stored.hubUrl,
    token: stored.token,
    slug: target.slug,
    packageId: target.packageId,
    appVersion: parsed.data.appVersion,
    requires: target.requires,
    html: deps.document.html,
    queries,
    notes: parsed.data.notes,
    fetchImpl: deps.fetchImpl,
  });
  return {
    tagName: published.tagName,
    manifest: published.manifest,
    provenance: {
      packageId: published.manifest.packageId,
      appVersion: published.manifest.appVersion,
      sourceCommit: published.manifest.sourceCommit,
      tag: published.tagName,
      requires: [...published.manifest.requires],
      htmlSha256: published.manifest.artifacts["index.html"].sha256,
      htmlBytes: published.manifest.artifacts["index.html"].bytes,
      queriesSha256: published.manifest.artifacts["queries.json"].sha256,
      queriesBytes: published.manifest.artifacts["queries.json"].bytes,
    },
  };
}
