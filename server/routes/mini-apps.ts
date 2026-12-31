import { stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { allowsTool } from "../../shared/tool-scope.ts";
import { createReportTemplate } from "../../shared/report-mini-app-template.ts";
import type { MiniAppBootstrapResponse, MiniAppDataset, MiniAppSources, MiniAppUpdateCheckResult } from "../../shared/mini-apps.ts";
import type { DataEngine } from "../data/types.ts";
import { DataFailure } from "../data/types.ts";
import { quoteIdentifier } from "../data/sql-identifiers.ts";
import { createChatApps } from "../chat-apps.ts";
import { appDocRefs } from "../message-db.ts";
import { botFileSource, canonicalRoots, containedBy, PageBundleError, readContained, type BotFolders } from "../pages/bundle.ts";
import type { json as sendJson } from "../harness/http.ts";
import { MINI_APP_TOOL_ROUTES } from "../drivers/agents-mini-app-tools.ts";
import { MiniApps, MINI_APPS_OWNER, miniAppDocRefs, type MiniAppActor, type MiniAppChangedEvent } from "../mini-apps/registry.ts";
import { attachBootstrapInitialData } from "../mini-apps/bootstrap-initial.ts";
import { MiniAppAutoUpdater } from "../mini-apps/auto-updater.ts";
import { MiniAppKvStore } from "../mini-apps/kv.ts";
import { KnowledgeBaseVaultStore } from "../mini-apps/knowledge-base-vault.ts";
import { SignpostHostBridge, type SignpostBridgeRunner } from "../mini-apps/signpost-bridge.ts";
import { MiniAppActionBridge, type MiniAppActionHandlers } from "../mini-apps/actions.ts";
import { applicationDatabase, withApplicationWrite } from "../message-db.ts";
import type { MiniAppReleaseSource } from "../mini-apps/release-source.ts";
import { appFailure, parsePublish } from "../mini-apps/validation.ts";
import { agentRoleEdit } from "../mini-apps/agent-role-edit.ts";
import { MINI_APP_AUTHOR_GUIDE } from "../mini-apps/author-guide.ts";
import { ReportStore } from "../mini-apps/report-store.ts";
import { DefaultMiniApps } from "../mini-apps/defaults.ts";
import { parseHongguoCatalog, parseHongguoCatalogResult, parseHongguoPlayback, parseHongguoPreparedPlayback,
  parseHongguoSeries, parseHongguoSeriesResult } from "../mini-apps/hongguo-validation.ts";
import { fetchGithubActivityMedia } from "../github-activity/media.ts";
import { HongguoCovers } from "../hongguo/cover.ts";
import type { HongguoProvider } from "../hongguo/provider.ts";
import { MiniAppSuggestions } from "../mini-apps/suggestions.ts";
import type { SideJobText } from "../side-jobs.ts";
import type { Store } from "../store.ts";
import { reportAppsForBot } from "../mini-apps/report-apps.ts";
import { parseReportTool, reportKindSchema } from "../mini-apps/report-schema.ts";
import { localDashboardProviders, type LocalDashboardProviders } from "./local-dashboard.ts";
import type { RoutineManager } from "../routines.ts";
import { isPwaBridgeRequest } from "../pwa-bridge.ts";
import { matchesIfNoneMatch } from "../http-etag.ts";
import { tailnetRequestPeerInfo } from "../tailnet-auto-auth.ts";
import { DATA_DIR } from "../config.ts";
import { KNOWLEDGE_BASE_DIR } from "../workspace.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ROOT = "/api/mini-apps";
const REPORT_SOURCE = `${ROOT}/report-source`;
const APP_PATH = /^\/api\/mini-apps\/([0-9a-f-]{36})(?:\/(bootstrap|state|query|query-batch|dashboard|publish|grants|rollback|archive|update|auto-update|publish-release|agent-md|kv|action|vault|signpost))?$/;
const HONGGUO_ACTION = /^\/api\/mini-apps\/([0-9a-f-]{36})\/hongguo\/(catalog|series|playback|history|preferences)$/;
const HONGGUO_MEDIA = /^\/api\/mini-apps\/([0-9a-f-]{36})\/hongguo\/media\/([A-Za-z0-9_-]{1,256})$/;
const HONGGUO_COVER = /^\/api\/mini-apps\/([0-9a-f-]{36})\/hongguo\/cover$/;
const GITHUB_ACTIVITY_MEDIA = /^\/api\/mini-apps\/([0-9a-f-]{36})\/github-activity\/media$/;
const SOURCE = z.object({ botId: z.string().regex(/^[\w-]{1,128}$/) }).strict();
const ORDER_BODY = z.object({ appIds: z.array(z.string().min(1).max(128)).max(256) }).strict();
const BOOTSTRAP_BODY = z.object({
  knownEtag: z.string().min(1).max(256).optional(),
  knownRevision: z.number().int().min(1).optional(),
  knownTemplateVersion: z.number().int().min(1).optional(),
  includeInitialData: z.boolean().optional(),
  knownDataRevisions: z.record(z.string().min(1).max(128), z.number().int().min(0))
    .refine((value) => Object.keys(value).length <= 64, "At most 64 known data revisions are allowed.")
    .optional(),
  includeKv: z.boolean().optional(),
  includeDashboard: z.boolean().optional(),
}).strict();
const INTERNAL_ID = z.object({ app_id: z.uuid() }).strict();
const CONNECT = z.object({}).strict();
const SOURCE_PAGE = /^\/api\/mini-apps\/sources\/([0-9a-f-]{36})\/page$/;
const SOURCE_PAGE_BODY = z.object({ schema: z.string().min(1).max(200), table: z.string().min(1).max(200),
  offset: z.number().int().min(0).max(10_000), limit: z.number().int().min(1).max(100) }).strict();

interface MiniAppRouteDeps {
  apps: MiniApps;
  data: DataEngine;
  reports: ReportStore;
  routines(): Pick<RoutineManager, "listRoutines" | "runForThread" | "isActiveThread"> | null;
  localEnabled(): boolean;
  tailnetSharingEnabled?: () => boolean;
  tailnetServedOrigin?: () => string | null;
  bots(): Array<{ id: string; name: string; toolScope?: unknown }>;
  suggestions?: MiniAppSuggestions;
  hongguoProvider?: HongguoProvider;
  roleConfiguration?: LocalDashboardProviders["configuration"];
  actionHandlers?: MiniAppActionHandlers;
  vaultDir?: string;
  signpostLocalDir?: string;
  signpostRunner?: SignpostBridgeRunner;
}

export function createMiniAppRouteHandlers(input: Omit<MiniAppRouteDeps, "apps" | "reports"> & {
  store: Parameters<typeof createChatApps>[0]["store"] & Pick<Store, "bot" | "taskByThread">;
  dataDir: string;
  validPublisher(id: string): boolean;
  dashboardProviders?: LocalDashboardProviders;
  hongguoProvider?: HongguoProvider;
  releaseSource?: MiniAppReleaseSource;
  suggestionWriter?(botId: string): SideJobText | null;
  onChanged?: (event: MiniAppChangedEvent) => void;
} & Pick<Parameters<typeof createChatApps>[0], "liveRows" | "liveRoots" | "paused" | "wake">) {
  const { store, dataDir, validPublisher, dashboardProviders, releaseSource, suggestionWriter, onChanged, liveRows, liveRoots, paused, wake, ...shared } = input;
  const chatApps = createChatApps({ store, dataDir,
    references: () => [...appDocRefs(), ...miniAppDocRefs()], liveRows, liveRoots, paused, wake });
  const apps = new MiniApps({ docs: chatApps.docs, data: shared.data, validPublisher,
    dashboardProviders: dashboardProviders ?? localDashboardProviders, releaseSource, onChanged });
  apps.initialize();
  const deps = { ...shared, apps, roleConfiguration: (dashboardProviders ?? localDashboardProviders).configuration, suggestions: new MiniAppSuggestions({ apps, store,
    writer: suggestionWriter ?? (() => null) }), reports: new ReportStore(shared.data, createReportTemplate),
    vaultDir: dataDir === DATA_DIR ? KNOWLEDGE_BASE_DIR : join(dataDir, "knowledge-base") };
  const autoUpdater = new MiniAppAutoUpdater({
    apps,
    enabled: () => shared.localEnabled() && !(paused?.() ?? false),
    onError: (appId, error) => console.warn(`mini-apps: auto-update failed for ${appId}:`, error),
  });
  return { chatApps, owner: createMiniAppRoutes(deps), internal: createMiniAppsInternalRoutes(deps),
    reportAppsForBot: (botId: string) => reportAppsForBot(deps, botId), autoUpdater, findApp: (id: string) => apps.find(id),
    canView: (req: import("node:http").IncomingMessage, auth: import("../request-auth.ts").RequestAuth) => canViewMiniApps(req, auth, deps) };
}

export function canViewMiniApps(
  req: import("node:http").IncomingMessage,
  auth: import("../request-auth.ts").RequestAuth,
  deps: Pick<MiniAppRouteDeps, "localEnabled" | "tailnetSharingEnabled" | "tailnetServedOrigin">,
): boolean {
  if (!deps.localEnabled()) return false;
  const peer = req.socket.remoteAddress;
  const isLocalOwner = auth.kind === "loopback" && auth.trust !== "service" && !auth.companionDevice &&
    auth.scopes.includes("admin") && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer ?? "");
  const isAuthorizedPwaClient = isPwaBridgeRequest(req) && auth.kind === "session" &&
    auth.session.pwa === true && !auth.session.teamRole && auth.scopes.includes("client");
  const isAuthorizedTailnetPeer = deps.tailnetSharingEnabled?.() === true &&
    tailnetRequestPeerInfo(req, { servedOrigin: deps.tailnetServedOrigin?.() }) !== null &&
    auth.kind === "session" && auth.via === "cookie" && auth.session.cookieOnly === true &&
    auth.session.tailnetPeer === true && auth.scopes.includes("admin") &&
    !auth.session.teamRole && !auth.session.membershipAuthority && !auth.session.email && auth.session.pwa !== true;
  return isLocalOwner || isAuthorizedPwaClient || isAuthorizedTailnetPeer;
}

export function miniAppError(error: unknown): { status: number; error: string; code?: string } {
  if (error instanceof DataFailure) {
    const status = error.error.code === "spec_invalid" || error.error.code === "invalid_input" ? 400
      : error.error.code === "table_not_found" || error.error.code === "write_refused" || error.error.code === "cancelled" ? 409
      : error.error.code === "output_too_large" ? 413 : 503;
    return { status, error: error.message, code: error.error.code };
  }
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
  const code = error && typeof error === "object" && "status" in error && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
  return { status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500,
    error: error instanceof Error ? error.message : "Mini Apps are unavailable.", ...(code ? { code } : {}) };
}

async function datasetInfo(data: DataEngine, datasetId: string): Promise<MiniAppDataset> {
  const entry = (await data.listDatasets(MINI_APPS_OWNER)).find((candidate) => candidate.datasetId === datasetId);
  if (!entry) throw appFailure(404, "Data source not found.");
  const database = await data.forDataset(datasetId, MINI_APPS_OWNER);
  return { datasetId, revision: entry.revision, tables: await database.listSourceTables() };
}

async function hongguoProviderResult<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch { throw appFailure(503, "Hongguo provider is unavailable."); }
}

export function createMiniAppRoutes(deps: MiniAppRouteDeps): RouteHandler {
  const defaults = new DefaultMiniApps(deps);
  const covers = new HongguoCovers();
  const kvStore = new MiniAppKvStore({ database: () => applicationDatabase(), write: withApplicationWrite });
  const vaultStore = deps.vaultDir ? new KnowledgeBaseVaultStore(deps.vaultDir, { database: () => applicationDatabase() }) : null;
  const signpostBridge = new SignpostHostBridge({
    localDir: deps.signpostLocalDir,
    dbAccess: { database: () => applicationDatabase() },
    data: deps.data,
    runner: deps.signpostRunner,
  });
  const actionBridge = new MiniAppActionBridge(
    { database: () => applicationDatabase(), write: withApplicationWrite },
    deps.actionHandlers ?? {},
  );
  return async (ctx) => {
    const { req, res, path, method, auth, json, readBody, url } = ctx;
    if (path !== ROOT && !path.startsWith(`${ROOT}/`)) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const isLocalOwner = () => {
      const peer = req.socket.remoteAddress;
      return deps.localEnabled() && auth.kind === "loopback" && auth.trust !== "service" && !auth.companionDevice &&
        auth.scopes.includes("admin") && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer ?? "");
    };
    const isAuthorizedPwaClient = () =>
      deps.localEnabled() && isPwaBridgeRequest(req) && auth.kind === "session" &&
      auth.session.pwa === true && !auth.session.teamRole && auth.scopes.includes("client");
    const isAuthorizedTailnetPeer = () =>
      deps.localEnabled() && deps.tailnetSharingEnabled?.() === true &&
      tailnetRequestPeerInfo(req, { servedOrigin: deps.tailnetServedOrigin?.() }) !== null &&
      auth.kind === "session" && auth.via === "cookie" && auth.session.cookieOnly === true &&
      auth.session.tailnetPeer === true && auth.scopes.includes("admin") &&
      !auth.session.teamRole && !auth.session.membershipAuthority && !auth.session.email && auth.session.pwa !== true;
    const ownerError = () => appFailure(403, "Mini Apps are available only to this local workspace's owner.");
    const assertOwner = () => {
      if (!isLocalOwner()) throw ownerError();
    };
    const assertOwnerOrPwa = () => {
      if (!isLocalOwner() && !isAuthorizedPwaClient()) throw ownerError();
    };
    const assertViewerOrOwner = () => {
      if (!isLocalOwner() && !isAuthorizedPwaClient() && !isAuthorizedTailnetPeer()) throw ownerError();
    };
    const assertSuggestionsReader = () => {
      if (!isLocalOwner() && !isAuthorizedTailnetPeer()) throw ownerError();
    };
    const owner: MiniAppActor = { writeAllowed: true, assertActive: assertOwner, canBind: () => true };
    const ownerOrPwa: MiniAppActor = isLocalOwner() ? owner : { writeAllowed: true, assertActive: assertOwnerOrPwa, canBind: () => false };
    const actor: MiniAppActor = isLocalOwner() ? owner : { writeAllowed: true, assertActive: assertViewerOrOwner, canBind: () => false };
    try {
      assertViewerOrOwner();
      const hongguoMedia = HONGGUO_MEDIA.exec(path);
      const hongguoCover = HONGGUO_COVER.exec(path);
      const githubMedia = GITHUB_ACTIVITY_MEDIA.exec(path);
      const kvRoute = /^\/api\/mini-apps\/([0-9a-f-]{36})\/kv$/.test(path);
      if (url.search && !hongguoMedia && !hongguoCover && !githubMedia && !kvRoute) throw appFailure(400, "Query parameters are not supported.");
      if (githubMedia) {
        if (method !== "GET") throw appFailure(405, "Method not allowed.");
        const rawRevision = url.searchParams.get("expectedRevision");
        const mediaUrl = url.searchParams.get("url");
        const sha256 = url.searchParams.get("sha256");
        if (url.searchParams.size !== 3 || url.searchParams.getAll("expectedRevision").length !== 1
          || url.searchParams.getAll("url").length !== 1 || url.searchParams.getAll("sha256").length !== 1
          || !rawRevision || !/^[1-9]\d*$/.test(rawRevision) || !Number.isSafeInteger(Number(rawRevision))
          || !mediaUrl || !sha256) {
          throw appFailure(400, "Invalid GitHub Activity media request.");
        }
        const id = githubMedia[1]!;
        const revision = Number(rawRevision);
        deps.apps.requireGithubActivity(actor, id, revision);
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        try {
          const media = await fetchGithubActivityMedia(mediaUrl, sha256, abort.signal);
          deps.apps.requireGithubActivity(actor, id, revision);
          if (abort.signal.aborted) return;
          res.statusCode = 200;
          res.setHeader("content-type", media.mimeType);
          res.setHeader("content-length", String(media.bytes.length));
          res.setHeader("x-content-type-options", "nosniff");
          res.setHeader("content-security-policy", "default-src 'none'");
          res.setHeader("x-github-activity-sha256", media.sha256);
          res.end(media.bytes);
          return;
        } finally { res.off("close", onClose); }
      }
      if (hongguoCover) {
        if (method !== "GET") throw appFailure(405, "Method not allowed.");
        const rawRevision = url.searchParams.get("expectedRevision");
        const coverUrl = url.searchParams.get("url");
        if (url.searchParams.size !== 2 || url.searchParams.getAll("expectedRevision").length !== 1
          || url.searchParams.getAll("url").length !== 1 || !rawRevision || !/^[1-9]\d*$/.test(rawRevision)
          || !Number.isSafeInteger(Number(rawRevision)) || !coverUrl) throw appFailure(400, "Invalid Hongguo cover request.");
        const id = hongguoCover[1]!;
        const revision = Number(rawRevision);
        deps.apps.requireHongguo(actor, id, revision);
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        try {
          const bytes = await hongguoProviderResult(() => covers.get(coverUrl, abort.signal));
          deps.apps.requireHongguo(actor, id, revision);
          if (abort.signal.aborted) return;
          res.statusCode = 200;
          res.setHeader("content-type", "image/jpeg");
          res.setHeader("content-length", String(bytes.length));
          res.setHeader("x-content-type-options", "nosniff");
          res.setHeader("content-security-policy", "default-src 'none'");
          res.end(bytes);
          return;
        } finally { res.off("close", onClose); }
      }
      if (hongguoMedia) {
        if (method !== "GET") throw appFailure(405, "Method not allowed.");
        const query = /^\?expectedRevision=([1-9]\d*)(&completed=1)?$/.exec(url.search);
        const revision = Number(query?.[1]);
        if (!Number.isSafeInteger(revision)) throw appFailure(400, "Invalid Hongguo media query.");
        const completedOnly = Boolean(query?.[2]);
        const id = hongguoMedia[1]!, token = hongguoMedia[2]!;
        deps.apps.requireHongguo(actor, id, revision);
        if (!deps.hongguoProvider) throw appFailure(503, "Hongguo is unavailable.");
        const range = req.headers.range;
        if (range !== undefined && (typeof range !== "string" || range.length > 128 || !/^bytes=(?:\d+-\d*|-\d+)$/.test(range))) {
          throw appFailure(400, "Invalid media range.");
        }
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        try {
          const media = await hongguoProviderResult(() =>
            deps.hongguoProvider!.serveMedia(token, range, abort.signal, { appId: id, revision }, completedOnly));
          deps.apps.requireHongguo(actor, id, revision);
          if (media.status === 403 || media.status === 404) throw appFailure(media.status, "Hongguo media is unavailable.");
          if (media.status !== 200 && media.status !== 206 && media.status !== 416) throw appFailure(503, "Hongguo media is unavailable.");
          res.statusCode = media.status;
          res.setHeader("x-content-type-options", "nosniff");
          res.setHeader("content-security-policy", "default-src 'none'");
          for (const header of ["content-type", "content-length", "content-range", "accept-ranges"] as const) {
            const value = media.headers.get(header);
            if (value) res.setHeader(header, value);
          }
          if (!media.body || media.status === 416) { res.end(); return; }
          await pipeline(Readable.fromWeb(media.body as unknown as import("node:stream/web").ReadableStream), res);
          return;
        } catch (error) {
          if (res.headersSent) { res.destroy(error instanceof Error ? error : undefined); return; }
          throw error;
        } finally { res.off("close", onClose); }
      }
      const hongguoAction = HONGGUO_ACTION.exec(path);
      if (hongguoAction) {
        if (method !== "POST") throw appFailure(405, "Method not allowed.");
        const id = hongguoAction[1]!, action = hongguoAction[2]!;
        const raw: unknown = await readBody(req, 20_000);
        if (action === "history") return json(res, 200, deps.apps.hongguoHistory(actor, id, raw));
        if (action === "preferences") return json(res, 200, deps.apps.hongguoPreferences(actor, id, raw));
        const input = action === "catalog" ? parseHongguoCatalog(raw)
          : action === "series" ? parseHongguoSeries(raw) : parseHongguoPlayback(raw);
        deps.apps.requireHongguo(actor, id, input.expectedRevision);
        const prefetch = action === "playback" && (input as ReturnType<typeof parseHongguoPlayback>).intent === "prefetch";
        if (!prefetch && !deps.hongguoProvider) throw appFailure(503, "Hongguo is unavailable.");
        let result: unknown;
        if (action === "catalog" || action === "series") {
          const abort = new AbortController();
          const onClose = () => abort.abort();
          res.once("close", onClose);
          if (res.destroyed) abort.abort();
          try {
            if (abort.signal.aborted) return;
            if (action === "catalog") result = parseHongguoCatalogResult(await hongguoProviderResult(() =>
              deps.hongguoProvider!.catalog(input as ReturnType<typeof parseHongguoCatalog>, abort.signal)));
            else result = { series: parseHongguoSeriesResult(await hongguoProviderResult(() =>
              deps.hongguoProvider!.series((input as ReturnType<typeof parseHongguoSeries>).seriesId, abort.signal))) };
          } catch (error) { if (abort.signal.aborted) return; throw error; }
          finally { res.off("close", onClose); }
          if (abort.signal.aborted || res.destroyed) return;
        } else if (prefetch) {
          result = { status: "unavailable", reason: "provider-unavailable" };
        } else {
          const playback = input as ReturnType<typeof parseHongguoPlayback>;
          const prepared = parseHongguoPreparedPlayback(await hongguoProviderResult(() => deps.hongguoProvider!.preparePlayback(
            playback.seriesId, playback.episodeId, { appId: id, revision: input.expectedRevision }, playback.qualityId)));
          result = prepared.status === "ready" ? { status: "ready", durationSeconds: prepared.durationSeconds,
            mediaUrl: `${ROOT}/${id}/hongguo/media/${prepared.token}?expectedRevision=${input.expectedRevision}`,
            selectedQualityId: prepared.selectedQualityId, availableQualityIds: prepared.availableQualityIds }
            : prepared;
        }
        deps.apps.requireHongguo(actor, id, input.expectedRevision);
        const response = { appId: id, revision: input.expectedRevision, ...result as object };
        if (Buffer.byteLength(JSON.stringify(response)) > 1_000_000) throw appFailure(413, "Hongguo response is too large.");
        return json(res, 200, response);
      }
      if (path === `${ROOT}/suggestions`) {
        assertSuggestionsReader();
        if (method === "POST") {
          if (!deps.suggestions) throw appFailure(503, "Mini App suggestions are unavailable.");
          return json(res, 200, deps.suggestions.read(actor, await readBody(req, 4096)));
        }
      }
      if (path === `${ROOT}/defaults`) {
        assertOwner();
        if (method === "POST") {
          return json(res, 200, await defaults.ensure(owner, await readBody(req, 900_000)));
        }
      }
      if (path === REPORT_SOURCE) {
        assertOwner();
        if (method === "POST") {
          const parsed = z.object({ kind: reportKindSchema, routineId: z.string().min(1).max(128) }).strict().safeParse(await readBody(req, 4096));
          if (!parsed.success) throw appFailure(400, "Choose an existing Automation and report kind.");
          const { kind, routineId } = parsed.data;
          const selected = () => deps.routines()?.listRoutines().find((routine) => routine.id === routineId);
          const routine = selected();
          if (!routine || !routine.enabled || routine.target !== "bot" || routine.runOn !== "maus" ||
              !deps.bots().some((bot) => bot.id === routine.botId)) throw appFailure(409, "Choose an enabled local Bot Automation.");
          const prepared = await deps.reports.prepare(routine.botId, kind);
          assertOwner();
          const current = selected();
          if (!current || !current.enabled || current.target !== "bot" || current.runOn !== "maus" ||
              current.botId !== routine.botId || !deps.bots().some((bot) => bot.id === current.botId)) {
            throw appFailure(409, "The selected Automation changed while its report source was prepared.");
          }
          return json(res, 200, { ...prepared, routineId: current.id, producerBotId: current.botId });
        }
      }
      const sourcePage = SOURCE_PAGE.exec(path);
      if (sourcePage) {
        assertOwner();
        if (method === "POST") {
          const body = SOURCE_PAGE_BODY.safeParse(await readBody(req, 4096));
          if (!body.success) throw appFailure(400, "Pass a source schema, table, bounded offset and limit.");
          const dataset = await datasetInfo(deps.data, sourcePage[1]!);
          if (!dataset.tables.some((table) => table.schema === body.data.schema && table.name === body.data.table)) throw appFailure(404, "Physical Data table not found.");
          const database = await deps.data.forDataset(dataset.datasetId, MINI_APPS_OWNER);
          const page = await database.page(`${quoteIdentifier(body.data.schema)}.${quoteIdentifier(body.data.table)}`, { offset: body.data.offset, limit: body.data.limit });
          assertOwner();
          return json(res, 200, page);
        }
      }
      if (path === `${ROOT}/sources`) {
        assertOwner();
        if (method === "GET") {
          const datasets = await deps.data.listDatasets(MINI_APPS_OWNER);
          const sources: MiniAppSources = { bots: deps.bots().map(({ id, name }) => ({ id, name })),
            datasets: await Promise.all(datasets.map((dataset) => datasetInfo(deps.data, dataset.datasetId))) };
          assertOwner();
          return json(res, 200, sources);
        }
        if (method === "POST") {
          const body = SOURCE.safeParse(await readBody(req, 4096));
          if (!body.success) throw appFailure(400, "Choose the bot whose existing Data to connect.");
          if (!deps.bots().some((bot) => bot.id === body.data.botId)) throw appFailure(404, "Source bot not found.");
          const result = await deps.data.promoteForBot(body.data.botId, MINI_APPS_OWNER);
          assertOwner();
          return json(res, 200, { dataset: await datasetInfo(deps.data, result.datasetId) });
        }
      }
      if (path === `${ROOT}/update-policy`) {
        assertOwner();
        if (method === "GET") return json(res, 200, deps.apps.updatePolicy(owner));
        if (method === "PUT") return json(res, 200, deps.apps.setUpdatePolicy(owner, await readBody(req, 4096)));
        throw appFailure(405, "Method not allowed.");
      }
      if (path === `${ROOT}/release-source`) {
        assertOwner();
        if (method === "GET") return json(res, 200, deps.apps.releaseSourceConfig(owner));
        if (method === "PUT") return json(res, 200, deps.apps.setReleaseSourceConfig(owner, await readBody(req, 4096)));
        throw appFailure(405, "Method not allowed.");
      }
      if (path === `${ROOT}/release-source/health`) {
        assertOwner();
        if (method === "POST") return json(res, 200, await deps.apps.checkReleaseHubHealth(owner, await readBody(req, 4096)));
        throw appFailure(405, "Method not allowed.");
      }
      if (path === `${ROOT}/order`) {
        if (method !== "PUT") throw appFailure(405, "Method not allowed.");
        const parsed = ORDER_BODY.safeParse(await readBody(req, 16_384));
        if (!parsed.success) throw appFailure(400, "Pass appIds as a list of Mini App ids.");
        return json(res, 200, { apps: deps.apps.reorder(actor, parsed.data.appIds) });
      }
      if (path === ROOT) {
        if (method === "GET") return json(res, 200, { apps: deps.apps.list(actor) });
        assertOwner();
        if (method === "POST") return json(res, 201, await deps.apps.publish(owner, await readBody(req, 900_000)));
      }
      const match = APP_PATH.exec(path);
      if (!match) throw appFailure(404, "Mini App route not found.");
      const id = match[1]!;
      const action = match[2];
      if (action === "agent-md") {
        assertOwner();
        return await agentRoleEdit(ctx, id, owner, deps.apps, deps.roleConfiguration);
      }
      if (action === "vault") {
        assertOwner();
        if (!vaultStore) throw appFailure(503, "Knowledge-base vault is unavailable.");
        if (method === "GET") return json(res, 200, vaultStore.snapshot(owner, id));
        if (method === "PUT") {
          const vaultBody = await readBody(req, 2_200_000) as Record<string, unknown>;
          if (!vaultBody || typeof vaultBody.filePath !== "string" || typeof vaultBody.content !== "string") {
            throw appFailure(400, "Pass filePath and content to save a knowledge-base document.");
          }
          return json(res, 200, vaultStore.writeDoc(owner, id, {
            filePath: vaultBody.filePath,
            title: typeof vaultBody.title === "string" ? vaultBody.title : undefined,
            folder: typeof vaultBody.folder === "string" ? vaultBody.folder : undefined,
            tags: Array.isArray(vaultBody.tags) ? vaultBody.tags.map(String) : undefined,
            author: typeof vaultBody.author === "string" ? vaultBody.author : undefined,
            source: typeof vaultBody.source === "string" ? vaultBody.source : undefined,
            summary: typeof vaultBody.summary === "string" ? vaultBody.summary : undefined,
            pinned: vaultBody.pinned === true || vaultBody.pinned === 1 ? 1 : 0,
            content: vaultBody.content,
          }));
        }
        if (method === "DELETE") {
          const vaultBody = await readBody(req, 8_192) as Record<string, unknown>;
          if (!vaultBody || typeof vaultBody.filePath !== "string") {
            throw appFailure(400, "Pass filePath to delete a knowledge-base document.");
          }
          return json(res, 200, vaultStore.deleteDoc(owner, id, vaultBody.filePath));
        }
        throw appFailure(405, "Method not allowed.");
      }
      if (action === "signpost") {
        assertOwner();
        if (method === "GET") return json(res, 200, await signpostBridge.snapshot(owner, id));
        if (method === "POST") {
          const signpostBody: unknown = await readBody(req, 32_768);
          return json(res, 200, await signpostBridge.run(owner, id, signpostBody));
        }
        throw appFailure(405, "Method not allowed.");
      }
      if (action === "kv") {
        if (method === "GET") {
          const ns = url.searchParams.get("namespace") ?? undefined;
          const keysParam = url.searchParams.get("keys");
          const keys = keysParam ? keysParam.split(",").filter(Boolean) : undefined;
          return json(res, 200, kvStore.get(actor, id, { namespace: ns, keys }));
        }
        const kvBody = await readBody(req, 72_000) as Record<string, unknown>;
        if (method === "PUT") {
          return json(res, 200, kvStore.set(actor, id, {
            namespace: kvBody?.namespace,
            entries: (kvBody?.entries ?? {}) as Record<string, unknown>,
            expectedRevision: typeof kvBody?.expectedRevision === "number" ? kvBody.expectedRevision : undefined,
          }));
        }
        if (method === "DELETE") {
          return json(res, 200, kvStore.delete(actor, id, {
            namespace: kvBody?.namespace,
            keys: Array.isArray(kvBody?.keys) ? kvBody.keys as string[] : [],
            expectedRevision: typeof kvBody?.expectedRevision === "number" ? kvBody.expectedRevision : undefined,
          }));
        }
        throw appFailure(405, "Method not allowed.");
      }
      if (action === "publish-release") {
        assertOwner();
        if (method !== "POST") throw appFailure(405, "Method not allowed.");
        return json(res, 201, await deps.apps.publishReleaseToHub(owner, id, await readBody(req, 8192)));
      }
      if (action === "auto-update") {
        assertOwner();
        if (method !== "PUT") throw appFailure(405, "Method not allowed.");
        return json(res, 200, { app: deps.apps.setAppAutoUpdate(owner, id, await readBody(req, 4096)) });
      }
      if (method === "GET" && !action) {
        const meta = typeof deps.apps.documentMeta === "function" ? deps.apps.documentMeta(actor, id) : null;
        if (meta) {
          res.setHeader("cache-control", "private, no-cache");
          res.setHeader("etag", meta.etag);
          if (matchesIfNoneMatch(req.headers["if-none-match"], meta.etag)) {
            res.statusCode = 304;
            res.end();
            return;
          }
        }
        return json(res, 200, deps.apps.document(actor, id));
      }
      if (method === "GET" && action === "state") return json(res, 200, await deps.apps.state(actor, id));
      if (method === "GET" && action === "update") {
        assertOwnerOrPwa();
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        if (res.destroyed) abort.abort();
        let result: MiniAppUpdateCheckResult;
        try {
          if (abort.signal.aborted) return;
          result = await deps.apps.checkUpdate(ownerOrPwa, id, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) return;
          throw error;
        } finally { res.off("close", onClose); }
        if (abort.signal.aborted || res.destroyed) return;
        return json(res, 200, result);
      }
      if (method !== "POST") throw appFailure(405, "Method not allowed.");
      if (action === "bootstrap") {
        const parsed = BOOTSTRAP_BODY.safeParse((await readBody(req, 8192)) ?? {});
        if (!parsed.success) throw appFailure(400, "Invalid Mini App bootstrap request.");
        const { knownEtag, knownRevision, knownTemplateVersion } = parsed.data;
        const state = await deps.apps.state(actor, id);
        const meta = typeof deps.apps.documentMeta === "function" ? deps.apps.documentMeta(actor, id) : null;
        const etag = meta?.etag ?? null;
        const notModified = knownEtag !== undefined
          ? Boolean(etag && matchesIfNoneMatch(knownEtag, etag))
          : knownRevision !== undefined && knownTemplateVersion !== undefined
            && knownRevision === state.revision && knownTemplateVersion === state.templateVersion;
        res.setHeader("cache-control", "private, no-cache");
        if (etag) res.setHeader("etag", etag);
        const doc = notModified ? null : deps.apps.document(actor, id);
        const basePayload: MiniAppBootstrapResponse = { state, document: doc, notModified, etag };
        const payload = await attachBootstrapInitialData(basePayload, {
          actor,
          appId: id,
          state,
          app: meta?.app ?? null,
          bindings: meta?.bindings ?? null,
          document: doc,
          request: parsed.data,
          queryBatch: typeof deps.apps.queryBatch === "function" ? (a, appId, body) => deps.apps.queryBatch(a, appId, body) : undefined,
          dashboardRead: typeof deps.apps.dashboardRead === "function" ? (a, appId, body) => deps.apps.dashboardRead(a, appId, body) : undefined,
          kvStore,
        });
        return json(res, 200, payload);
      }
      if (action === "dashboard") return json(res, 200, await deps.apps.dashboardRead(actor, id, await readBody(req, 4096)));
      if (action === "query" || action === "query-batch" || action === "action") {
        const body: unknown = await readBody(req, action === "query-batch" ? 64 * 1024 : 20_000);
        if (action === "query") return json(res, 200, await deps.apps.query(actor, id, body));
        if (action === "query-batch") return json(res, 200, await deps.apps.queryBatch(actor, id, body));
        return json(res, 200, await actionBridge.invoke(actor, id, body));
      }
      if (action === "update") {
        assertOwnerOrPwa();
        const body: unknown = await readBody(req, 20_000);
        const abort = new AbortController();
        const onClose = () => abort.abort();
        res.once("close", onClose);
        if (res.destroyed) abort.abort();
        let result: Awaited<ReturnType<MiniApps["applyUpdate"]>>;
        try {
          if (abort.signal.aborted) return;
          result = await deps.apps.applyUpdate(ownerOrPwa, id, body, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) return;
          throw error;
        } finally { res.off("close", onClose); }
        if (abort.signal.aborted || res.destroyed) return;
        return json(res, 200, result);
      }
      if (action === "publish" || action === "grants" || action === "rollback" || action === "archive") {
        assertOwner();
        const body: unknown = await readBody(req, action === "publish" ? 900_000 : 20_000);
        if (action === "publish") return json(res, 200, await deps.apps.publish(owner, body, id));
        if (action === "grants") return json(res, 200, deps.apps.updateGrants(owner, id, body));
        if (action === "rollback") return json(res, 200, await deps.apps.rollback(owner, id, body));
        return json(res, 200, deps.apps.archive(owner, id, body));
      }
      throw appFailure(404, "Mini App action not found.");
    } catch (error) {
      const failure = miniAppError(error);
      return json(res, failure.status, { error: failure.error, ...(failure.code ? { code: failure.code } : {}) });
    }
  };
}

export interface MiniAppsInternalContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof sendJson;
  botId: string;
  threadId: string;
  readBody(): Promise<unknown>;
  requireActive(): void;
  writeAllowed(): boolean;
  folders?: BotFolders;
}

const MAX_MINI_APP_HTML_BYTES = 512 * 1024;
const MAX_MINI_APP_JSON_BYTES = 768 * 1024;

async function readBotContainedText(requested: string, folders: BotFolders | undefined, maxBytes: number, allowedExts: readonly string[]): Promise<string> {
  if (!folders) throw appFailure(400, "Local file loading is unavailable in this environment.");
  let target: string;
  try {
    target = await botFileSource(requested, folders);
  } catch (error) {
    if (error instanceof PageBundleError) throw appFailure(error.status, error.message);
    throw error;
  }
  const ext = extname(target).toLowerCase();
  if (!allowedExts.includes(ext)) {
    throw appFailure(400, `Expected one of ${allowedExts.join(", ")} for ${requested}.`);
  }
  const { roots, vmWorkspace } = await folders();
  const root = (await canonicalRoots(vmWorkspace ? [vmWorkspace, ...roots] : roots)).find((each) => containedBy(each, target));
  if (!root) throw appFailure(403, "Only files in your working folder can be published. Copy the file into your workspace first.");
  const info = await stat(target).catch(() => null);
  if (!info?.isFile()) throw appFailure(404, `File not found at ${requested}.`);
  if (info.size > maxBytes) throw appFailure(413, `File is ${info.size} bytes; maximum allowed is ${maxBytes} bytes.`);
  const bytes = await readContained(target, root).catch(() => null);
  if (!bytes) throw appFailure(409, "The file moved while it was being read. Retry publishing.");
  return bytes.toString("utf8");
}

async function resolveBotPublication(raw: unknown, folders: BotFolders | undefined): Promise<{ appId?: string; publication: unknown }> {
  const body = z.object({
    app_id: z.uuid().optional(),
    publication: z.record(z.string(), z.unknown()).optional(),
    publication_file: z.string().trim().min(1).max(4096).optional(),
    html_file: z.string().trim().min(1).max(4096).optional(),
  }).strict().safeParse(raw);
  if (!body.success) {
    throw appFailure(400, "mini_app_publish takes publication or publication_file, and optionally app_id and html_file.");
  }
  const { app_id: appId, publication: inlinePub, publication_file: publicationFile, html_file: htmlFile } = body.data;
  if (!inlinePub && !publicationFile) {
    throw appFailure(400, "mini_app_publish takes publication or publication_file, and optionally app_id and html_file.");
  }
  let merged: Record<string, unknown>;
  if (publicationFile) {
    const jsonText = await readBotContainedText(publicationFile, folders, MAX_MINI_APP_JSON_BYTES, [".json"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw appFailure(400, "publication_file must contain valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw appFailure(400, "publication_file must contain a JSON publication object.");
    }
    const fromFile = parsed as Record<string, unknown>;
    const filePub = fromFile.publication && typeof fromFile.publication === "object" && !Array.isArray(fromFile.publication)
      ? fromFile.publication as Record<string, unknown>
      : fromFile;
    merged = { ...filePub, ...inlinePub };
  } else {
    merged = { ...inlinePub! };
  }
  const fileHtmlPath = typeof merged.html_file === "string" && merged.html_file.trim()
    ? merged.html_file.trim()
    : htmlFile;
  const nestedPublicationFile = typeof merged.publication_file === "string" && merged.publication_file.trim()
    ? merged.publication_file.trim()
    : undefined;
  if ("html_file" in merged) delete merged.html_file;
  if ("publication_file" in merged) delete merged.publication_file;
  if (nestedPublicationFile && !publicationFile) {
    const jsonText = await readBotContainedText(nestedPublicationFile, folders, MAX_MINI_APP_JSON_BYTES, [".json"]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw appFailure(400, "publication_file must contain valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw appFailure(400, "publication_file must contain a JSON publication object.");
    }
    const fromFile = parsed as Record<string, unknown>;
    const filePub = fromFile.publication && typeof fromFile.publication === "object" && !Array.isArray(fromFile.publication)
      ? fromFile.publication as Record<string, unknown>
      : fromFile;
    merged = { ...filePub, ...merged };
  }
  const resolvedHtmlPath = typeof merged.html_file === "string" && merged.html_file.trim()
    ? merged.html_file.trim()
    : fileHtmlPath;
  if ("html_file" in merged) delete merged.html_file;
  if (resolvedHtmlPath) {
    merged.html = await readBotContainedText(resolvedHtmlPath, folders, MAX_MINI_APP_HTML_BYTES, [".html", ".htm"]);
  }
  return { appId, publication: merged };
}

export function createMiniAppsInternalRoutes(deps: MiniAppRouteDeps) {
  return async (ctx: MiniAppsInternalContext): Promise<typeof PASS | void> => {
    const name = Object.entries(MINI_APP_TOOL_ROUTES).find(([, route]) => ctx.path === `/api/internal/${route}`)?.[0];
    if (!name || ctx.method !== "POST") return PASS;
    const readOnly = name === "mini_app_info";
    const assertActive = () => {
      ctx.requireActive();
      const bot = deps.bots().find((candidate) => candidate.id === ctx.botId);
      if (!deps.localEnabled() || !bot || !allowsTool(bot.toolScope, { kind: "mcp", server: "agents", name })) throw appFailure(403, "This Mini App tool is disabled for this bot.");
      if (!readOnly && !ctx.writeAllowed()) throw appFailure(403, "This turn may only read Mini Apps.");
    };
    let ownDataset: string | undefined;
    const actor: MiniAppActor = { botId: ctx.botId, writeAllowed: !readOnly, assertActive,
      canBind: (id) => id === ownDataset };
    try {
      assertActive();
      const raw = await ctx.readBody();
      assertActive();
      if (name === "mini_app_info") {
        const info = z.object({ app_id: z.uuid().optional(), guide: z.boolean().optional() }).strict().safeParse(raw);
        if (!info.success) throw appFailure(400, "mini_app_info takes an optional app_id and guide.");
        const result = info.data.app_id ? deps.apps.document(actor, info.data.app_id)
          : { apps: deps.apps.list(actor), dashboards: deps.apps.dashboardCatalog(actor) };
        return ctx.json(ctx.res, 200, { ...result, ...(info.data.guide ? { guide: MINI_APP_AUTHOR_GUIDE } : {}) });
      }
      if (name === "mini_app_connect") {
        if (!CONNECT.safeParse(raw).success) throw appFailure(400, "mini_app_connect connects only this bot's Data and takes no arguments.");
        const dataset = await deps.data.promoteForBot(ctx.botId, MINI_APPS_OWNER);
        assertActive();
        return ctx.json(ctx.res, 200, { dataset: await datasetInfo(deps.data, dataset.datasetId) });
      }
      if (name === "mini_app_report") {
        const input = parseReportTool(raw);
        const routines = deps.routines();
        const isRoutine = routines?.isActiveThread(ctx.threadId) ?? false;
        const activeRoutine = isRoutine ? routines!.runForThread(ctx.threadId) : null;
        if (isRoutine && (!activeRoutine || activeRoutine.botId !== ctx.botId || activeRoutine.target !== "bot" || activeRoutine.runOn !== "maus")) {
          throw appFailure(403, "This Automation has no matching producer Bot.");
        }
        const nominalAt = activeRoutine?.scheduledFor ?? null;
        const result = input.action === "prepare"
          ? await deps.reports.prepare(ctx.botId, input.kind, nominalAt)
          : await deps.reports.publish(ctx.botId, input.kind, input.edition, nominalAt, assertActive);
        assertActive();
        return ctx.json(ctx.res, 200, result);
      }
      if (name === "mini_app_publish") {
        const resolved = await resolveBotPublication(raw, ctx.folders);
        assertActive();
        const publication = parsePublish(resolved.publication);
        if (publication.shippedTemplateKind !== undefined) throw appFailure(403, "Only the workspace owner can identify a shipped template.");
        if (publication.bindings.length) ownDataset = (await deps.data.promoteForBot(ctx.botId, MINI_APPS_OWNER)).datasetId;
        assertActive();
        return ctx.json(ctx.res, 200, await deps.apps.publish(actor, publication, resolved.appId));
      }
      const body = INTERNAL_ID.extend({ requestKey: z.string(), expectedRevision: z.number(), ...(name === "mini_app_rollback" ? { templateVersion: z.number() } : {}) }).safeParse(raw);
      if (!body.success) throw appFailure(400, "Pass app_id, requestKey and expectedRevision, and the templateVersion for rollback.");
      const { app_id: id, ...input } = body.data;
      if (name === "mini_app_rollback") {
        ownDataset = (await deps.data.promoteForBot(ctx.botId, MINI_APPS_OWNER)).datasetId;
        assertActive();
      }
      return ctx.json(ctx.res, 200, name === "mini_app_rollback" ? await deps.apps.rollback(actor, id, input) : deps.apps.archive(actor, id, input));
    } catch (error) {
      const failure = miniAppError(error);
      return ctx.json(ctx.res, failure.status, { error: failure.error, ...(failure.code ? { code: failure.code } : {}) });
    }
  };
}
