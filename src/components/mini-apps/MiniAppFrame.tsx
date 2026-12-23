import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { appVersion } from "@/lib/app-links";
import { activeLocale } from "@/lib/i18n";
import { isRemotePwaMode, remoteFetch } from "@/lib/pwa-transport";
import { copyText } from "@/lib/copy-text";
import { api, ApiError } from "@/state/store";
import { utf8Bytes } from "../../../shared/app";
import { LOCAL_AGENT_ACTIVITY_HISTORY_CURSOR, LOCAL_AGENT_PANE_ID, LOCAL_AGENT_TEAM_ID } from "../../../shared/local-dashboard";
import type { MiniAppDataBinding, MiniAppNamedQuery } from "../../../shared/mini-app-data";
import type { MiniAppDashboardReadResult, MiniAppDashboardRequest, MiniAppDashboardResource, MiniAppDocument, MiniAppQuery, MiniAppQueryBatchRequest, MiniAppQueryBatchResult, MiniAppQueryOptions,
  MiniAppQueryResult, MiniAppState } from "../../../shared/mini-apps";
import { mountAppFrame, type AppFrameHost } from "../app/app-frame-host";
import { appHostContext, appMaxHeight, appThemeContext } from "../app/app-host-context";
import { githubMediaUrlAllowed, isEligibleGithubActivityDocument, parseGithubSelection,
  type GithubActivitySelection } from "./github-activity-host";
import { isManagedHongguoDocument, mountManagedHongguoFrame } from "./hongguo-frame-host";
import { AgentRoleEditor, type AgentRoleEditorSelection } from "./AgentRoleEditor";
import { MiniAppSiteOverlay } from "./MiniAppSiteOverlay";
import { isCustomLocalMiniApp, miniAppFrameDocument } from "./mini-app-document";
import { createMiniAppSitePresentation, managedMiniAppSites, normalizeManagedMiniAppSites, resolveAllowedMiniAppSites, sameManagedMiniAppSites, type MiniAppSite, type MiniAppSiteView } from "./mini-app-site";
import { miniAppClientCache } from "./mini-app-client-cache";
import { canRunMiniAppFrame, isLocalDesktopMiniAppOwner, isTrustedDesktopMiniAppPage, miniAppNativeFrameGuard } from "./native-frame-guard";
import { miniAppPerfTelemetry } from "./mini-app-telemetry";
import { useMiniAppBridgeChannel } from "./extensions/host";
import { miniAppExtensionRegistry } from "./extensions/registry";
import type { MiniAppBridgeChannel } from "./extensions/types";
import "./extensions/bridge-builtin";
import {
  buildMausRpcError,
  buildMausRpcSuccess,
  isMausRpcEnvelope,
  mapStatusToMausErrorCode,
  parseMausRpcNotification,
  parseMausRpcRequest,
  type MausAppErrorCode,
} from "../../../shared/mini-app-rpc";

const MAX_ARGUMENT_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 1_000_000;
const MAX_READS_PER_MINUTE = 240;
const CLIPBOARD_TEXT_MAX_CHARS = 256 * 1024;
export const MINI_APP_FRAME_NAME_PREFIX = "maus-mini-app:";
const ALLOWED_GITHUB_MEDIA_MIME = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "video/mp4", "video/webm",
]);

type FrameQuery = { mausMiniApp: 1; type: "query"; id: string; queryId: string; parameters: Record<string, string | string[]>; options?: MiniAppQueryOptions };
type FrameDashboard = { mausMiniApp: 1; type: "dashboard-read"; id: string; selection: MiniAppDashboardRequest };
type FrameMediaRead = { mausMiniApp: 1; type: "media-read"; id: string; url: string; sha256: string };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function declaredQuery(bindings: MiniAppDataBinding[], queryId: string): { binding: MiniAppDataBinding; query: MiniAppNamedQuery } | null {
  const found = bindings.flatMap((binding) => Object.hasOwn(binding.queries, queryId) ? [{ binding, query: binding.queries[queryId]! }] : []);
  return found.length === 1 ? found[0]! : null;
}

function parseFrameQuery(value: unknown, bindings: MiniAppDataBinding[]): { request: FrameQuery; binding: MiniAppDataBinding } | null {
  if (!record(value) || value.mausMiniApp !== 1 || value.type !== "query" || typeof value.id !== "string" || value.id.length > 100
    || !value.id || typeof value.queryId !== "string" || !record(value.parameters)) return null;
  const declared = declaredQuery(bindings, value.queryId);
  if (!declared) return null;
  for (const [key, parameter] of Object.entries(value.parameters)) {
    if (!Object.hasOwn(declared.query.parameters, key)) return null;
    if (typeof parameter !== "string" && (!Array.isArray(parameter) || !parameter.every((item) => typeof item === "string"))) return null;
  }
  const options = value.options;
  if (options !== undefined && (!record(options) || Object.keys(options).some((key) => key !== "cursor" && key !== "expectedDataRevision")
    || (options.cursor !== undefined && (typeof options.cursor !== "string" || options.cursor.length > 4_096))
    || (options.expectedDataRevision !== undefined && (!Number.isSafeInteger(options.expectedDataRevision) || Number(options.expectedDataRevision) < 0)))) return null;
  try {
    if (utf8Bytes(JSON.stringify({ queryId: value.queryId, parameters: value.parameters, options })) > MAX_ARGUMENT_BYTES) return null;
  } catch { return null; }
  return { request: value as FrameQuery, binding: declared.binding };
}

function parseFrameDashboard(value: unknown): FrameDashboard | null {
  if (!record(value) || value.mausMiniApp !== 1 || value.type !== "dashboard-read" || typeof value.id !== "string"
    || !value.id || value.id.length > 100 || !record(value.selection)) return null;
  const selection = value.selection;
  const activityFields = ["resource", "agentId", "occupantId"];
  if (selection.resource === "activity" && selection.history === 1) {
    activityFields.push("history");
    if (selection.before !== undefined) {
      if (typeof selection.before !== "string" || !LOCAL_AGENT_ACTIVITY_HISTORY_CURSOR.test(selection.before)) return null;
      activityFields.push("before");
    }
  }
  const fields: Record<string, string[]> = {
    teams: ["resource"], usage: ["resource"], activity: activityFields,
    configuration: ["resource", "agentId", "occupantId"], "team-rules": ["resource", "teamId"],
    skill: ["resource", "agentId", "occupantId", "skillId"],
  };
  if (typeof selection.resource !== "string" || !Object.hasOwn(fields, selection.resource)
    || Object.keys(selection).length !== fields[selection.resource]!.length
    || Object.keys(selection).some((key) => !fields[String(selection.resource)]!.includes(key))) return null;
  if ((selection.resource === "activity" && (typeof selection.agentId !== "string" || !LOCAL_AGENT_PANE_ID.test(selection.agentId))
      || (selection.resource === "configuration" || selection.resource === "skill")
        && (typeof selection.agentId !== "string" || !LOCAL_AGENT_PANE_ID.test(selection.agentId)))
    || (selection.resource === "activity" || selection.resource === "configuration" || selection.resource === "skill")
      && (typeof selection.occupantId !== "string" || !/^o[0-9a-f]{16}$/.test(selection.occupantId))
    || selection.resource === "team-rules" && (typeof selection.teamId !== "string" || !LOCAL_AGENT_TEAM_ID.test(selection.teamId))
    || selection.resource === "skill" && (typeof selection.skillId !== "string" || !/^s[0-9a-f]{16}$/.test(selection.skillId))) return null;
  try { if (utf8Bytes(JSON.stringify(selection)) > 512) return null; } catch { return null; }
  return value as FrameDashboard;
}

function parseFrameMediaRead(value: unknown): FrameMediaRead | null {
  if (!record(value) || value.mausMiniApp !== 1 || value.type !== "media-read"
    || typeof value.id !== "string" || !value.id || value.id.length > 100
    || typeof value.url !== "string" || !githubMediaUrlAllowed(value.url)
    || typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)) {
    return null;
  }
  return value as FrameMediaRead;
}

function isAgentRoleEditorApp(app: MiniAppDocument["app"]): boolean {
  return app.dashboardIdentity === "agent-team" && app.release?.packageId === "mashellhan.agent-team"
    && app.dashboard?.kind === "agent-team" && app.dashboard.renderer === "html"
    && (app.dashboard.resources as readonly string[]).includes("configuration");
}

export interface MiniAppFrameMount {
  readonly iframe: HTMLIFrameElement;
  update(state: MiniAppState, document?: MiniAppDocument): void;
  setGithubSelection(selection: GithubActivitySelection | null): void;
  setGithubView(view: "videos" | "saved" | null): void;
  contextChanged(width: number): void;
  goBack(): void;
  refresh(refreshKey: number): void;
  agentRoleChanged(): void;
  retire(): void;
}

export function mountMiniAppFrame(options: {
  container: HTMLElement;
  document: MiniAppDocument;
  state: MiniAppState;
  storageKey?: string | null;
  onRevoked(): void;
  onChanged?(): void;
  onRuntimeReady?(info: { appId: string; revision: number; templateVersion: number }): void;
  onAgentRoleEdit?(selection: AgentRoleEditorSelection): void;
  site?: MiniAppSite; sites?: readonly MiniAppSite[];
  onSiteView?(view: MiniAppSiteView): void;
  hongguo?: boolean;
  refreshKey?: number;
  githubSelection?: GithubActivitySelection | null;
  githubView?: "videos" | "saved" | null;
  onGithubSelectionChange?(selection: GithubActivitySelection): void;
  onNavStateChange?(canGoBack: boolean): void;
  bridgeChannel?: MiniAppBridgeChannel | null;
}): MiniAppFrameMount {
  if (!canRunMiniAppFrame()) throw new Error("This Mini App requires the guarded desktop window.");
  const { container } = options;
  let document = options.document;
  let state = options.state;
  let currentGithubSelection = options.githubSelection ?? null;
  let currentGithubView = options.githubView ?? null;
  let frameInitialized = false;
  let runtimeReadyNotified = false;
  let active = true;
  let host: AppFrameHost | null = null;
  const installed = document.app;
  const trustedDesktopWindow = () => miniAppNativeFrameGuard() && isTrustedDesktopMiniAppPage();
  const localWindow = () => miniAppNativeFrameGuard() && isLocalDesktopMiniAppOwner();
  const allowedSites = resolveAllowedMiniAppSites(trustedDesktopWindow(), document, options);
  const hongguo = trustedDesktopWindow() && options.hongguo === true && isManagedHongguoDocument(document);
  const roleEditor = localWindow() && window.ogb?.platform === "darwin" && !!options.onAgentRoleEdit && isAgentRoleEditorApp(installed);
  const openerAvailable = typeof window.ogb?.openExternal === "function" || isRemotePwaMode();
  const frameDocument = miniAppFrameDocument(document, openerAvailable, { sites: allowedSites, hongguo, roleEditor });
  let hongguoMount: ReturnType<typeof mountManagedHongguoFrame> | undefined;
  let refreshKey = options.refreshKey ?? 0;
  const scopeCurrent = () => active && trustedDesktopWindow() && !!host && host.iframe.parentNode === container && host.iframe.srcdoc === frameDocument.srcdoc
    && state.status === "active" && state.appId === installed.id && state.revision === installed.revision && state.templateVersion === installed.templateVersion
    && document.app.id === installed.id && document.app.revision === installed.revision && document.app.templateVersion === installed.templateVersion
    && sameManagedMiniAppSites(managedMiniAppSites(document), allowedSites);
  const controllers = new Map<AbortController, string[]>();
  const dashboardControllers = new Map<AbortController, string>();
  const mediaControllers = new Map<AbortController, string>();
  const usageFrame = document.app.dashboard?.kind === "usage" && document.app.dashboard.renderer === "html";
  const usageFrameVisible = () => container.ownerDocument.visibilityState === "visible"
    && container.clientWidth > 0 && container.clientHeight > 0;
  let recentReads: number[] = [];
  let lastEngagedActionAt = -Infinity;
  const clearActionBatch = () => { lastEngagedActionAt = -Infinity; };
  const postHostSelection = (selection: GithubActivitySelection | null) => {
    if (!active || !frameInitialized || !selection || !isEligibleGithubActivityDocument(document) || !canRunMiniAppFrame()) return;
    host?.iframe.contentWindow?.postMessage({
      mausMiniApp: 1,
      type: "host-selection",
      editionKey: selection.editionKey,
      repo: selection.repo,
    }, "*");
  };
  const postHostGithubView = (view: "videos" | "saved" | null) => {
    if (!active || !frameInitialized || !view || !isEligibleGithubActivityDocument(document) || !canRunMiniAppFrame()) return;
    host?.iframe.contentWindow?.postMessage({
      mausMiniApp: 1,
      type: "host-github-view",
      view,
    }, "*");
  };
  const sitePresentation = allowedSites.length > 0 ? createMiniAppSitePresentation({ sites: allowedSites, isCurrent: scopeCurrent,
    onView: (view) => options.onSiteView?.(view),
    onGithubSelection(selection) {
      currentGithubSelection = selection;
      postHostSelection(selection);
      options.onGithubSelectionChange?.(selection);
    },
  }) : undefined;
  const retireScoped = () => { sitePresentation?.retire(); hongguoMount?.retire(); };
  let bridgeHandle: ReturnType<typeof miniAppExtensionRegistry.mountBridges> | null = null;
  const reply = (id: string, result?: MiniAppQueryResult, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "query-result", id, ...(error ? { error } : { result }) }, "*");
  };
  const replyBatch = (id: string, result?: MiniAppQueryResult[], error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "query-batch-result", id, ...(error ? { error } : { result }) }, "*");
  };
  const acceptsDashboardRequest = (resource: MiniAppDashboardResource) => {
    const { app, bindings } = document;
    const dashboard = app.dashboard;
    return canRunMiniAppFrame() && state.appId === app.id && state.status === "active"
      && app.status === "active" && state.revision === app.revision && state.templateVersion === app.templateVersion
      && dashboard?.renderer === "html" && dashboard.kind === app.dashboardIdentity
      && (dashboard.resources as readonly MiniAppDashboardResource[]).includes(resource)
      && (resource !== "usage" || frameInitialized && usageFrameVisible() && bindings.length === 0 && state.data.length === 0
        && (isRemotePwaMode() || isTrustedDesktopMiniAppPage()));
  };
  const replyDashboard = (id: string, result?: MiniAppDashboardReadResult, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "dashboard-result", id, ...(error ? { error } : { result }) }, "*");
  };
  const cancelDashboardReads = (error: string) => {
    for (const [controller, id] of dashboardControllers) {
      dashboardControllers.delete(controller);
      controller.abort();
      replyDashboard(id, undefined, error);
    }
  };
  const cancelHiddenUsageReads = () => {
    if (!usageFrameVisible()) cancelDashboardReads("This Activities frame is hidden.");
  };
  const usageFrameSize = usageFrame && typeof ResizeObserver !== "undefined" ? new ResizeObserver(cancelHiddenUsageReads) : null;
  if (usageFrame) {
    usageFrameSize?.observe(container);
    container.ownerDocument.addEventListener("visibilitychange", cancelHiddenUsageReads);
  }
  const replyMedia = (id: string, payload?: { mimeType: string; bytes: ArrayBuffer; sha256: string }, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "media-result", id, ...(error ? { error } : payload) }, "*");
  };
  const replyRpcSuccess = (id: string, result: unknown) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage(buildMausRpcSuccess(id, result), "*");
  };
  const replyRpcError = (id: string, code: MausAppErrorCode, message: string, status?: number) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage(buildMausRpcError(id, code, message, status), "*");
  };
  const replyKv = (id: string, result?: unknown, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "kv-result", id, ...(error ? { error } : { result }) }, "*");
  };
  const replyVault = (id: string, result?: unknown, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "vault-result", id, ...(error ? { error } : { result }) }, "*");
  };
  const replyAction = (id: string, result?: unknown, error?: string, code?: string, status?: number) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({
      mausMiniApp: 1,
      type: "action-result",
      id,
      ...(error
        ? {
            error,
            ...(code ? { code } : {}),
            ...(typeof status === "number" ? { status } : {}),
          }
        : { result }),
    }, "*");
  };
  const replyClipboard = (id: string, ok: boolean, error?: string) => {
    if (!active) return;
    host?.iframe.contentWindow?.postMessage({
      mausMiniApp: 1,
      type: "clipboard-result",
      id,
      ok,
      ...(error ? { error } : {}),
    }, "*");
  };
  const handle = (event: MessageEvent) => {
    if (!active || !host || !host.iframe.contentWindow || event.source !== host.iframe.contentWindow) return;
    if (sitePresentation?.receive(event, host.iframe, frameInitialized)) return;
    if (record(event.data) && event.data.jsonrpc === "2.0" && event.data.method === "ui/notifications/initialized") {
      frameInitialized = true;
      miniAppPerfTelemetry().markIframeInit(document.app.id);
      postHostSelection(currentGithubSelection);
      postHostGithubView(currentGithubView);
      bridgeHandle?.onInitialized?.();
      return;
    }
    if (bridgeHandle?.onMessage?.(event)) return;
    if (isMausRpcEnvelope(event.data)) {
      if (event.origin !== "null") return;
      const notification = parseMausRpcNotification(event.data);
      if (notification) {
        if (notification.method === "maus/notifications/ready") {
          if (!runtimeReadyNotified && canRunMiniAppFrame() && frameInitialized
            && state.status === "active" && document.app.status === "active"
            && state.appId === document.app.id && state.revision === document.app.revision
            && state.templateVersion === document.app.templateVersion
            && Boolean((document.app as { release?: unknown }).release)) {
            runtimeReadyNotified = true;
            options.onRuntimeReady?.({
              appId: document.app.id,
              revision: document.app.revision,
              templateVersion: document.app.templateVersion,
            });
          }
        }
        return;
      }
      const parsedRpc = parseMausRpcRequest(event.data);
      if (!parsedRpc.ok) {
        if (parsedRpc.id) replyRpcError(parsedRpc.id, parsedRpc.code, parsedRpc.message);
        return;
      }
      const rpcReq = parsedRpc.request;
      if (rpcReq.method === "maus/dashboard.read") {
        const legacy = parseFrameDashboard({ mausMiniApp: 1, type: "dashboard-read", id: rpcReq.id, selection: rpcReq.params.selection });
        if (!legacy) return replyRpcError(rpcReq.id, "INVALID_REQUEST", "This dashboard resource or its parameters are unavailable.");
        if (!acceptsDashboardRequest(legacy.selection.resource)) {
          return replyRpcError(rpcReq.id, "UNAVAILABLE", "This dashboard is unavailable. Refresh and try again.");
        }
        const now = Date.now();
        recentReads = recentReads.filter((at) => now - at < 60_000);
        if (recentReads.length >= MAX_READS_PER_MINUTE) return replyRpcError(rpcReq.id, "RATE_LIMITED", "Too many reads. Wait a minute and try again.", 429);
        recentReads.push(now);
        const controller = new AbortController();
        dashboardControllers.set(controller, rpcReq.id);
        const revision = state.revision;
        void api<MiniAppDashboardReadResult>(`/api/mini-apps/${encodeURIComponent(document.app.id)}/dashboard`, {
          method: "POST", body: JSON.stringify({ ...legacy.selection, expectedRevision: revision }), signal: controller.signal, timeoutMs: 15_000,
        }).then((result) => {
          if (!active || state.revision !== revision || controller.signal.aborted) return;
          if (!acceptsDashboardRequest(legacy.selection.resource) || result.appId !== document.app.id || result.revision !== revision
            || result.resource !== legacy.selection.resource || utf8Bytes(JSON.stringify(result)) > MAX_RESULT_BYTES) {
            return replyRpcError(rpcReq.id, "REVISION_CONFLICT", "This dashboard changed while its data was being read.", 409);
          }
          replyRpcSuccess(rpcReq.id, result);
        }).catch((error: unknown) => {
          if (!active || controller.signal.aborted) return;
          const status = error instanceof ApiError ? error.status : undefined;
          if (status === 401 || status === 403 || (usageFrame && status === 404)) options.onRevoked();
          else if (usageFrame && status === 409) options.onChanged?.();
          replyRpcError(rpcReq.id, mapStatusToMausErrorCode(status), error instanceof Error ? error.message : "The dashboard read failed. Try again.", status);
        }).finally(() => dashboardControllers.delete(controller));
        return;
      }
      return replyRpcError(rpcReq.id, "UNAVAILABLE", `Method '${rpcReq.method}' is not enabled for this Mini App.`);
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && (event.data.type === "vault-read" || event.data.type === "vault-write" || event.data.type === "vault-delete")) {
      const id = typeof event.data.id === "string" && event.data.id.length <= 100 ? event.data.id : "";
      if (!id) return;
      if (event.origin !== "null" || !canRunMiniAppFrame() || state.status !== "active" || document.app.status !== "active" || state.revision !== document.app.revision || document.app.slug !== "knowledge-base") {
        return replyVault(id, undefined, "Knowledge-base vault is unavailable.");
      }
      const vaultUrl = `/api/mini-apps/${encodeURIComponent(document.app.id)}/vault`;
      if (event.data.type === "vault-read") {
        void api(vaultUrl, { method: "GET", timeoutMs: 15_000 })
          .then((res) => replyVault(id, res))
          .catch((err: unknown) => {
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
            replyVault(id, undefined, err instanceof Error ? err.message : "Failed to read knowledge-base vault.");
          });
        return;
      }
      if (event.data.type === "vault-write") {
        const doc = record(event.data.doc) ? event.data.doc : null;
        if (!doc) return replyVault(id, undefined, "Vault document payload must be an object.");
        void api(vaultUrl, { method: "PUT", body: JSON.stringify(doc), timeoutMs: 15_000 })
          .then((res) => replyVault(id, res))
          .catch((err: unknown) => {
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
            replyVault(id, undefined, err instanceof Error ? err.message : "Failed to save knowledge-base document.");
          });
        return;
      }
      const filePath = typeof event.data.filePath === "string" ? event.data.filePath : "";
      void api(vaultUrl, { method: "DELETE", body: JSON.stringify({ filePath }), timeoutMs: 15_000 })
        .then((res) => replyVault(id, res))
        .catch((err: unknown) => {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
          replyVault(id, undefined, err instanceof Error ? err.message : "Failed to delete knowledge-base document.");
        });
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && (event.data.type === "kv-get" || event.data.type === "kv-set" || event.data.type === "kv-delete")) {
      const id = typeof event.data.id === "string" && event.data.id.length <= 100 ? event.data.id : "";
      if (!id) return;
      if (event.origin !== "null" || !canRunMiniAppFrame() || state.status !== "active" || document.app.status !== "active" || state.revision !== document.app.revision) {
        return replyKv(id, undefined, "Preferences storage is unavailable.");
      }
      const namespace = event.data.namespace === "view-state" ? "view-state" : "prefs";
      const appUrl = `/api/mini-apps/${encodeURIComponent(document.app.id)}/kv`;
      if (event.data.type === "kv-get") {
        const params = new URLSearchParams({ namespace });
        if (Array.isArray(event.data.keys)) params.set("keys", event.data.keys.filter((k): k is string => typeof k === "string").join(","));
        void api<{ entries: Record<string, unknown> }>(`${appUrl}?${params.toString()}`, { method: "GET", timeoutMs: 10_000 })
          .then((res) => replyKv(id, res.entries))
          .catch((err: unknown) => {
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
            replyKv(id, undefined, err instanceof Error ? err.message : "Failed to read preferences.");
          });
        return;
      }
      if (event.data.type === "kv-set") {
        const entries = record(event.data.entries) ? event.data.entries : null;
        if (!entries) return replyKv(id, undefined, "KV entries must be an object.");
        void api<{ entries: Record<string, unknown> }>(appUrl, {
          method: "PUT",
          body: JSON.stringify({ namespace, entries, expectedRevision: state.revision }),
          timeoutMs: 10_000,
        }).then(() => replyKv(id, undefined))
          .catch((err: unknown) => {
            if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
            replyKv(id, undefined, err instanceof Error ? err.message : "Failed to save preferences.");
          });
        return;
      }
      const keys = Array.isArray(event.data.keys) ? event.data.keys.filter((k): k is string => typeof k === "string") : [];
      void api<{ entries: Record<string, unknown> }>(appUrl, {
        method: "DELETE",
        body: JSON.stringify({ namespace, keys, expectedRevision: state.revision }),
        timeoutMs: 10_000,
      }).then(() => replyKv(id, undefined))
        .catch((err: unknown) => {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) options.onRevoked();
          replyKv(id, undefined, err instanceof Error ? err.message : "Failed to delete preferences.");
        });
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "clipboard-write") {
      const id = typeof event.data.id === "string" && event.data.id && event.data.id.length <= 100 ? event.data.id : "";
      if (!id) return;
      if (event.origin !== "null" || !canRunMiniAppFrame() || !frameInitialized
        || state.status !== "active" || document.app.status !== "active"
        || state.appId !== document.app.id || state.revision !== document.app.revision) {
        return replyClipboard(id, false, "Clipboard access is unavailable.");
      }
      const visible = frameVisibleInForeground();
      const engaged = visible && typeof (host as { engaged?: () => boolean }).engaged === "function"
        ? (host as { engaged: () => boolean }).engaged() : false;
      if (!engaged) {
        return replyClipboard(id, false, "Interact with this Mini App before copying.");
      }
      const text = event.data.text;
      if (typeof text !== "string" || text.length === 0 || text.length > CLIPBOARD_TEXT_MAX_CHARS) {
        return replyClipboard(id, false, "Clipboard text is empty or too long.");
      }
      void copyText(text, { preserveWhitespace: true }).then((result) => {
        if (!active) return;
        if (result === "copied") replyClipboard(id, true);
        else replyClipboard(id, false, "Failed to write to clipboard.");
      }).catch(() => {
        if (!active) return;
        replyClipboard(id, false, "Failed to write to clipboard.");
      });
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "action-invoke") {
      const id = typeof event.data.id === "string" && event.data.id.length <= 100 ? event.data.id : "";
      if (!id) return;
      if (event.origin !== "null" || !canRunMiniAppFrame() || !frameInitialized || state.status !== "active" || document.app.status !== "active") {
        console.warn("[mini-app:action]", "action_unavailable", { appId: document.app.id, id });
        return replyAction(id, undefined, "Mini App actions are unavailable.", "action_unavailable", 503);
      }
      if (state.revision !== document.app.revision) {
        console.warn("[mini-app:action]", "revision_conflict", { appId: document.app.id, expectedRevision: state.revision, documentRevision: document.app.revision });
        return replyAction(id, undefined, "Mini App actions are unavailable.", "revision_conflict", 409);
      }
      const visible = frameVisibleInForeground();
      const hostEngaged = visible && typeof (host as { engaged?: () => boolean }).engaged === "function"
        ? (host as { engaged: () => boolean }).engaged() : false;
      const batchEngaged = visible && Date.now() - lastEngagedActionAt <= 15_000
        && (isTouchOrRemotePwa() || container.ownerDocument.hasFocus());
      if (!hostEngaged && !batchEngaged) {
        console.warn("[mini-app:action]", "not_engaged", { appId: document.app.id, hasFocus: container.ownerDocument.hasFocus(), visibility: container.ownerDocument.visibilityState });
        return replyAction(id, undefined, "Interact with this Mini App before invoking an action.", "not_engaged", 403);
      }
      if (hostEngaged) lastEngagedActionAt = Date.now();
      const requestKey = typeof event.data.requestKey === "string" && event.data.requestKey.length >= 4
        ? event.data.requestKey
        : `act-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      void api(`/api/mini-apps/${encodeURIComponent(document.app.id)}/action`, {
        method: "POST", body: JSON.stringify({ expectedRevision: state.revision, requestKey, action: event.data.action }), timeoutMs: 15_000,
      }).then((res) => { if (active) replyAction(id, res); }).catch((err: unknown) => {
        if (!active) return;
        const apiError = err instanceof ApiError ? err : null;
        const errorCode = apiError && typeof apiError.body?.code === "string" ? apiError.body.code : undefined;
        const errorStatus = apiError?.status;
        const actionDenied = apiError?.status === 403
          && (errorCode === "capability_denied" || errorCode === "missing_responsible_bot" || errorCode === "dataset_not_bound");
        if (apiError && (apiError.status === 401 || (apiError.status === 403 && !actionDenied))) options.onRevoked();
        const structuredCode = errorCode ?? (errorStatus === 409 ? "revision_conflict" : errorStatus === 403 ? "write_refused" : undefined);
        console.warn("[mini-app:action]", structuredCode ?? "api_error", { appId: document.app.id, status: errorStatus, message: err instanceof Error ? err.message : String(err) });
        replyAction(id, undefined, err instanceof Error ? err.message : "The Mini App action failed.", structuredCode, errorStatus);
      });
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "agent-md-edit") {
      const { id, selection } = event.data;
      if (typeof id !== "string" || !id || id.length > 100) return;
      if (!roleEditor || !scopeCurrent() || !frameInitialized || !usageFrameVisible() || event.origin !== "null"
          || Object.keys(event.data).length !== 4 || !record(selection) || Object.keys(selection).length !== 2
          || typeof selection.agentId !== "string" || selection.agentId.length > 64 || !LOCAL_AGENT_PANE_ID.test(selection.agentId)
          || typeof selection.occupantId !== "string" || !/^o[0-9a-f]{16}$/.test(selection.occupantId)) {
        return replyDashboard(id, undefined, "Agent MD editing is unavailable.");
      }
      options.onAgentRoleEdit?.({ agentId: selection.agentId, occupantId: selection.occupantId, appId: installed.id, revision: installed.revision });
      return replyDashboard(id);
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "nav-state") { if (frameInitialized && event.origin === "null" && typeof event.data.canGoBack === "boolean") options.onNavStateChange?.(event.data.canGoBack); return; }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "runtime-ready") {
      if (event.origin !== "null" || Object.keys(event.data).length !== 2) return;
      if (runtimeReadyNotified || !canRunMiniAppFrame() || !frameInitialized
        || state.status !== "active" || document.app.status !== "active"
        || state.appId !== document.app.id || state.revision !== document.app.revision
        || state.templateVersion !== document.app.templateVersion
        || !(document.app as { release?: unknown }).release) {
        return;
      }
      runtimeReadyNotified = true;
      miniAppPerfTelemetry().markReady(document.app.id);
      options.onRuntimeReady?.({
        appId: document.app.id,
        revision: document.app.revision,
        templateVersion: document.app.templateVersion,
      });
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "selection") {
      if (!canRunMiniAppFrame() || !isEligibleGithubActivityDocument(document) || state.status !== "active"
        || state.appId !== document.app.id || state.revision !== document.app.revision) return;
      if (sitePresentation && (event.origin !== "null" || !scopeCurrent() || !usageFrameVisible())) return;
      const parsedSelection = parseGithubSelection(event.data);
      if (parsedSelection && (!sitePresentation || sitePresentation.setGithubSelection(parsedSelection))) {
        currentGithubSelection = parsedSelection;
        options.onGithubSelectionChange?.(parsedSelection);
      }
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "media-read") {
      const request = parseFrameMediaRead(event.data);
      if (!request) {
        if (typeof event.data.id === "string") replyMedia(event.data.id, undefined, "This media request is unavailable.");
        return;
      }
      if (!canRunMiniAppFrame() || !isEligibleGithubActivityDocument(document) || state.status !== "active"
        || state.appId !== document.app.id || state.revision !== document.app.revision
        || (sitePresentation && (!scopeCurrent() || !usageFrameVisible() || event.origin !== "null"))) {
        return replyMedia(request.id, undefined, "GitHub Activity media is unavailable.");
      }
      const now = Date.now();
      recentReads = recentReads.filter((at) => now - at < 60_000);
      if (recentReads.length >= MAX_READS_PER_MINUTE) return replyMedia(request.id, undefined, "Too many reads. Wait a minute and try again.");
      recentReads.push(now);
      const controller = new AbortController();
      mediaControllers.set(controller, request.id);
      const revision = state.revision;
      const mediaEndpoint = `/api/mini-apps/${encodeURIComponent(document.app.id)}/github-activity/media?expectedRevision=${revision}&url=${encodeURIComponent(request.url)}&sha256=${encodeURIComponent(request.sha256)}`;
      const timeoutSignal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20_000) : undefined;
      const signal = timeoutSignal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, timeoutSignal]) : controller.signal;
      void remoteFetch(mediaEndpoint, { method: "GET", signal }).then(async (response) => {
        if (!response.ok) {
          const rawBody: unknown = await response.json().catch(() => null);
          const errorBody = record(rawBody) ? rawBody : undefined;
          const message = typeof errorBody?.error === "string" ? errorBody.error : `${response.status} ${response.statusText}`;
          throw new ApiError(message, response.status, errorBody);
        }
        const mimeType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
        if (!ALLOWED_GITHUB_MEDIA_MIME.has(mimeType)) throw new Error("Unsupported media content type.");
        const bytes = await response.arrayBuffer();
        if (!active || state.revision !== revision || controller.signal.aborted) return;
        if (!canRunMiniAppFrame()) return replyMedia(request.id, undefined, "This Mini App requires the guarded desktop window.");
        if (sitePresentation && (!scopeCurrent() || !usageFrameVisible())) return replyMedia(request.id, undefined, "GitHub Activity media is unavailable.");
        replyMedia(request.id, { mimeType, bytes, sha256: request.sha256 });
      }).catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        const policyDenied = error instanceof ApiError && error.status === 403
          && error.body?.code === "github_media_policy_denied";
        if (error instanceof ApiError && (error.status === 401 || (error.status === 403 && !policyDenied))) {
          options.onRevoked();
        }
        replyMedia(request.id, undefined, error instanceof Error ? error.message : "The media read failed. Try again.");
      }).finally(() => mediaControllers.delete(controller));
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "dashboard-read") {
      const request = parseFrameDashboard(event.data);
      if (!request) {
        if (typeof event.data.id === "string") replyDashboard(event.data.id, undefined, "This dashboard resource or its parameters are unavailable.");
        return;
      }
      if (!acceptsDashboardRequest(request.selection.resource)) {
        return replyDashboard(request.id, undefined, "This dashboard is unavailable. Refresh and try again.");
      }
      const now = Date.now();
      recentReads = recentReads.filter((at) => now - at < 60_000);
      if (recentReads.length >= MAX_READS_PER_MINUTE) return replyDashboard(request.id, undefined, "Too many reads. Wait a minute and try again.");
      recentReads.push(now);
      const controller = new AbortController();
      dashboardControllers.set(controller, request.id);
      const revision = state.revision;
      void api<MiniAppDashboardReadResult>(`/api/mini-apps/${encodeURIComponent(document.app.id)}/dashboard`, {
        method: "POST", body: JSON.stringify({ ...request.selection, expectedRevision: revision }), signal: controller.signal, timeoutMs: 15_000,
      }).then((result) => {
        if (!active || state.revision !== revision || controller.signal.aborted) return;
        if (!acceptsDashboardRequest(request.selection.resource) || result.appId !== document.app.id || result.revision !== revision
          || result.resource !== request.selection.resource || utf8Bytes(JSON.stringify(result)) > MAX_RESULT_BYTES) {
          return replyDashboard(request.id, undefined, "This dashboard changed while its data was being read.");
        }
        replyDashboard(request.id, result);
      }).catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        if (error instanceof ApiError) {
          if (error.status === 401 || error.status === 403 || (usageFrame && error.status === 404)) options.onRevoked();
          else if (usageFrame && error.status === 409) options.onChanged?.();
        }
        replyDashboard(request.id, undefined, error instanceof Error ? error.message : "The dashboard read failed. Try again.");
      }).finally(() => dashboardControllers.delete(controller));
      return;
    }
    if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "query-batch") {
      const reqId = typeof event.data.id === "string" && event.data.id && event.data.id.length <= 100 ? event.data.id : null;
      if (!reqId) return;
      if (!Array.isArray(event.data.queries) || event.data.queries.length < 1 || event.data.queries.length > 16) {
        return replyBatch(reqId, undefined, "This query batch is invalid.");
      }
      if (!canRunMiniAppFrame()) return replyBatch(reqId, undefined, "This Mini App requires the guarded desktop window.");
      if (state.appId !== document.app.id || state.status !== "active" || document.app.status !== "active") {
        return replyBatch(reqId, undefined, "This app is archived and cannot read data.");
      }
      if (state.revision !== document.app.revision) return replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
      const items: Array<{ queryId: string; parameters: Record<string, string | string[]>; cursor?: string; expectedDataRevision: number; datasetId: string }> = [];
      for (const rawItem of event.data.queries) {
        const parsedItem = parseFrameQuery({ mausMiniApp: 1, type: "query", id: reqId, ...(record(rawItem) ? rawItem : {}) }, document.bindings);
        if (!parsedItem) return replyBatch(reqId, undefined, "This query or its parameters are unavailable.");
        const itemDataRev = state.data.find((entry) => entry.datasetId === parsedItem.binding.datasetId)?.revision;
        if (itemDataRev === undefined) return replyBatch(reqId, undefined, "This app's data is unavailable. Refresh and try again.");
        if (parsedItem.request.options?.expectedDataRevision !== undefined && parsedItem.request.options.expectedDataRevision !== itemDataRev) {
          return replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
        }
        items.push({
          queryId: parsedItem.request.queryId,
          parameters: parsedItem.request.parameters,
          ...(parsedItem.request.options?.cursor ? { cursor: parsedItem.request.options.cursor } : {}),
          expectedDataRevision: itemDataRev,
          datasetId: parsedItem.binding.datasetId,
        });
      }
      const now = Date.now();
      recentReads = recentReads.filter((at) => now - at < 60_000);
      if (recentReads.length >= MAX_READS_PER_MINUTE) return replyBatch(reqId, undefined, "Too many reads. Wait a minute and try again.");
      recentReads.push(now);
      const controller = new AbortController();
      controllers.set(controller, [reqId]);
      const revision = state.revision;
      const body: MiniAppQueryBatchRequest = {
        expectedRevision: revision,
        queries: items.map(({ datasetId: _datasetId, ...rest }) => rest),
      };
      void api<MiniAppQueryBatchResult>(`/api/mini-apps/${encodeURIComponent(document.app.id)}/query-batch`, {
        method: "POST", body: JSON.stringify(body), signal: controller.signal, timeoutMs: 15_000,
      }).then((response) => {
        if (!active || state.revision !== revision || controller.signal.aborted) return;
        if (!canRunMiniAppFrame()) return replyBatch(reqId, undefined, "This Mini App requires the guarded desktop window.");
        const pages: MiniAppQueryResult[] = [];
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]!;
          if (state.data.find((entry) => entry.datasetId === item.datasetId)?.revision !== item.expectedDataRevision) {
            return replyBatch(reqId, undefined, "Data changed while this report was being read. Refresh and try again.");
          }
          const entry = response.results[i];
          if (!entry || !entry.ok) return replyBatch(reqId, undefined, entry && !entry.ok ? entry.error : "The data read failed. Try again.");
          if (!Array.isArray(entry.result.columns) || !Array.isArray(entry.result.rows) || entry.result.rows.length > 100
            || entry.result.revision !== item.expectedDataRevision || utf8Bytes(JSON.stringify(entry.result)) > MAX_RESULT_BYTES) {
            return replyBatch(reqId, undefined, "This result is too large. Narrow the query or use the next page.");
          }
          pages.push(entry.result);
        }
        replyBatch(reqId, pages);
      }).catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) options.onRevoked();
        replyBatch(reqId, undefined, error instanceof Error ? error.message : "The data read failed. Try again.");
      }).finally(() => controllers.delete(controller));
      return;
    }
    const parsed = parseFrameQuery(event.data, document.bindings);
    if (!parsed) {
      if (record(event.data) && event.data.mausMiniApp === 1 && event.data.type === "query" && typeof event.data.id === "string") {
        reply(event.data.id, undefined, "This query or its parameters are unavailable.");
      }
      return;
    }
    const { request, binding } = parsed;
    if (!canRunMiniAppFrame()) return reply(request.id, undefined, "This Mini App requires the guarded desktop window.");
    if (state.appId !== document.app.id || state.status !== "active" || document.app.status !== "active") {
      return reply(request.id, undefined, "This app is archived and cannot read data.");
    }
    if (state.revision !== document.app.revision) return reply(request.id, undefined, "Data changed while this report was being read. Refresh and try again.");
    const dataRevision = state.data.find((entry) => entry.datasetId === binding.datasetId)?.revision;
    if (dataRevision === undefined) return reply(request.id, undefined, "This app's data is unavailable. Refresh and try again.");
    if (request.options?.expectedDataRevision !== undefined && request.options.expectedDataRevision !== dataRevision) {
      return reply(request.id, undefined, "Data changed while this report was being read. Refresh and try again.");
    }
    const now = Date.now();
    recentReads = recentReads.filter((at) => now - at < 60_000);
    if (recentReads.length >= MAX_READS_PER_MINUTE) return reply(request.id, undefined, "Too many reads. Wait a minute and try again.");
    const queryCache = miniAppClientCache(options.storageKey ?? null);
    const cacheKey = queryCache.queryKey({
      appId: document.app.id,
      appRevision: state.revision,
      datasetId: binding.datasetId,
      dataRevision,
      queryId: request.queryId,
      parameters: request.parameters,
      cursor: request.options?.cursor,
    });
    const cachedResult = queryCache.getQuery(cacheKey);
    if (cachedResult) {
      return reply(request.id, cachedResult);
    }
    recentReads.push(now);
    const controller = new AbortController();
    controllers.set(controller, [request.id]);
    const revision = state.revision;
    const body: MiniAppQuery = {
      queryId: request.queryId,
      parameters: request.parameters,
      expectedRevision: revision,
      expectedDataRevision: dataRevision,
      ...(request.options?.cursor ? { cursor: request.options.cursor } : {}),
    };
    void api<MiniAppQueryResult>(`/api/mini-apps/${encodeURIComponent(document.app.id)}/query`, {
      method: "POST", body: JSON.stringify(body), signal: controller.signal, timeoutMs: 15_000,
    }).then((result) => {
      if (!active || state.revision !== revision || state.data.find((entry) => entry.datasetId === binding.datasetId)?.revision !== dataRevision) return;
      if (!canRunMiniAppFrame()) return reply(request.id, undefined, "This Mini App requires the guarded desktop window.");
      if (!Array.isArray(result.columns) || !Array.isArray(result.rows) || result.rows.length > 100 || result.revision !== dataRevision
        || utf8Bytes(JSON.stringify(result)) > MAX_RESULT_BYTES) return reply(request.id, undefined, "This result is too large. Narrow the query or use the next page.");
      queryCache.setQuery(cacheKey, { appId: document.app.id, datasetId: binding.datasetId, dataRevision }, result);
      reply(request.id, result);
    }).catch((error: unknown) => {
      if (!active || controller.signal.aborted) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        queryCache.clear();
        options.onRevoked();
      }
      reply(request.id, undefined, error instanceof Error ? error.message : "The data read failed. Try again.");
    }).finally(() => controllers.delete(controller));
  };
  window.addEventListener("message", handle);
  const onActionVisibility = () => { if (container.ownerDocument.visibilityState !== "visible") clearActionBatch(); };
  container.ownerDocument.addEventListener("visibilitychange", onActionVisibility);
  window.addEventListener("blur", clearActionBatch);
  const isTouchOrRemotePwa = () => isRemotePwaMode()
    || Boolean(container.ownerDocument.defaultView?.matchMedia?.("(pointer: coarse)").matches)
    || (container.ownerDocument.defaultView?.navigator?.maxTouchPoints ?? 0) > 0;
  const frameVisibleInForeground = () => {
    if (!active || !frameInitialized || !canRunMiniAppFrame()) return false;
    if (state.status !== "active" || document.app.status !== "active" || state.revision !== document.app.revision) return false;
    if (container.ownerDocument.visibilityState !== "visible") return false;
    const iframe = host?.iframe;
    if (!iframe?.isConnected) return false;
    const box = iframe.getBoundingClientRect();
    return (box.width > 0 && box.height > 0) || (iframe.clientWidth > 0 && iframe.clientHeight > 0) || (container.clientWidth > 0 && container.clientHeight > 0);
  };
  const foregroundEngaged = () => isTouchOrRemotePwa() && frameVisibleInForeground();
  host = mountAppFrame({
    container, doc: frameDocument, title: document.app.title, frameName: `${MINI_APP_FRAME_NAME_PREFIX}${document.app.id}`, height: 160, fill: true, allowFullscreen: true,
    foregroundEngaged,
    ...(isRemotePwaMode() ? { sandboxShellUrl: "/mini-app-frame.html" } : {}),
    hostContext: appHostContext({ width: container.clientWidth || 400, maxHeight: appMaxHeight() }), hostVersion: appVersion(),
    adapter: {
      callRpc: async () => { throw new Error("Generic app tools are unavailable."); },
      sendMessage: async () => { throw new Error("Chat is unavailable from a Mini App."); },
      openLink: async (url) => {
        const canOpenExternal = typeof window.ogb?.openExternal === "function";
        if (!active || !frameDocument.can.openLinks || state.status !== "active" || !canRunMiniAppFrame() || (!canOpenExternal && !isRemotePwaMode()))
          throw new Error("Links are unavailable from this Mini App.");
        let parsed: URL;
        try { parsed = new URL(url); } catch { throw new Error(isCustomLocalMiniApp(document.app) ? "Only HTTPS links can be opened from this Mini App." : "Only http and https links can be opened."); }
        if (parsed.username || parsed.password || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
          throw new Error("Only http and https links can be opened.");
        }
        if (isCustomLocalMiniApp(document.app) && parsed.protocol !== "https:") {
          throw new Error("Only HTTPS links can be opened from this Mini App.");
        }
        if (canOpenExternal) {
          if (!await window.ogb!.openExternal!(url)) throw new Error("The source link could not be opened.");
        } else {
          if (!window.open(url, "_blank", "noopener,noreferrer")) throw new Error("The source link could not be opened.");
        }
      },
      setContext: async () => { throw new Error("Model context is unavailable from a Mini App."); },
      resize: () => {},
      teardownRequested: () => { retireScoped(); host?.retire(); },
    },
  });
  if (hongguo) hongguoMount = mountManagedHongguoFrame({ container, iframe: host.iframe, document, getState: () => state,
    isInitialized: () => frameInitialized, visible: true, refreshKey,
    onRefused: (status) => status === 401 || status === 403 ? options.onRevoked() : options.onChanged?.(),
  });
  bridgeHandle = miniAppExtensionRegistry.mountBridges({
    document,
    state,
    iframe: host.iframe,
    channel: options.bridgeChannel ?? null,
    getInitialized: () => frameInitialized,
    postToFrame: (message) => {
      if (active) host?.iframe.contentWindow?.postMessage(message, "*");
    },
  });
  return {
    iframe: host.iframe,
    update(next, nextDocument) {
      const nextDoc = nextDocument && nextDocument.app.id === document.app.id ? nextDocument : undefined;
      const docChanged = !!nextDoc && (
        nextDoc.app.revision !== document.app.revision
        || nextDoc.app.templateVersion !== document.app.templateVersion
        || nextDoc.app.status !== document.app.status
      );
      const stateChanged = next.appId !== state.appId || next.templateVersion !== state.templateVersion || next.revision !== state.revision || next.status !== state.status || next.data.length !== state.data.length
        || next.data.some((entry, index) => entry.datasetId !== state.data[index]?.datasetId || entry.revision !== state.data[index]?.revision);
      if (!active || (!docChanged && !stateChanged)) return;
      state = next;
      if (nextDoc) document = nextDoc;
      bridgeHandle?.onUpdate?.(state, document);
      sitePresentation?.checkCurrent();
      hongguoMount?.update({ visible: true, refreshKey });
      if (!stateChanged) return;
      for (const [controller, ids] of controllers) { controller.abort(); for (const id of ids) { reply(id, undefined, "Data changed while this report was being read. Refresh and try again."); replyBatch(id, undefined, "Data changed while this report was being read. Refresh and try again."); } }
      cancelDashboardReads("This dashboard changed. Refresh and try again.");
      for (const [controller, id] of mediaControllers) { controller.abort(); replyMedia(id, undefined, "Data changed while this media was being read. Refresh and try again."); }
      host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "data-changed" }, "*");
    },
    setGithubSelection(selection) {
      currentGithubSelection = selection;
      postHostSelection(selection);
    },
    setGithubView(view) {
      currentGithubView = view;
      postHostGithubView(view);
    },
    goBack() { if (active && frameInitialized) host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "nav-back" }, "*"); },
    contextChanged(width) {
      host?.contextChanged({ ...appThemeContext(), locale: activeLocale(), containerDimensions: { width, maxHeight: appMaxHeight() } });
    },
    refresh(next) {
      if (next === refreshKey) return;
      refreshKey = next;
      hongguoMount?.update({ visible: true, refreshKey });
      if (active && frameInitialized && !hongguo) {
        host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "data-changed" }, "*");
      }
    },
    agentRoleChanged() {
      if (roleEditor && scopeCurrent()) host?.iframe.contentWindow?.postMessage({ mausMiniApp: 1, type: "data-changed" }, "*");
    },
    retire() {
      if (!active) return;
      bridgeHandle?.dispose?.();
      retireScoped();
      for (const [controller, ids] of controllers) { controller.abort(); for (const id of ids) { reply(id, undefined, "This app was closed."); replyBatch(id, undefined, "This app was closed."); } }
      cancelDashboardReads("This app was closed.");
      usageFrameSize?.disconnect();
      if (usageFrame) container.ownerDocument.removeEventListener("visibilitychange", cancelHiddenUsageReads);
      for (const [controller, id] of mediaControllers) { controller.abort(); replyMedia(id, undefined, "This app was closed."); }
      active = false;
      clearActionBatch();
      container.ownerDocument.removeEventListener("visibilitychange", onActionVisibility);
      window.removeEventListener("blur", clearActionBatch);
      window.removeEventListener("message", handle);
      host?.retire();
    },
  };
}

export function MiniAppFrame({ document, state, storageKey, onRevoked, onChanged, onRuntimeReady, site, sites, hongguo, refreshKey = 0, githubSelection, githubView, onGithubSelectionChange, onSiteUrlChange, onInAppBackChange }: {
  document: MiniAppDocument;
  state: MiniAppState;
  storageKey?: string | null;
  onRevoked(): void;
  onChanged?(): void;
  onRuntimeReady?(info: { appId: string; revision: number; templateVersion: number }): void;
  site?: MiniAppSite; sites?: readonly MiniAppSite[];
  hongguo?: boolean;
  refreshKey?: number;
  githubSelection?: GithubActivitySelection | null;
  githubView?: "videos" | "saved" | null;
  onGithubSelectionChange?(selection: GithubActivitySelection): void;
  onSiteUrlChange?(url: string): void;
  onInAppBackChange?(goBack: (() => void) | null): void;
}) {
  const bridgeChannel = useMiniAppBridgeChannel();
  const box = useRef<HTMLDivElement>(null);
  const [siteView, setSiteView] = useState<MiniAppSiteView>();
  const [roleEditor, setRoleEditor] = useState<AgentRoleEditorSelection | null>(null);
  const [frameCanGoBack, setFrameCanGoBack] = useState(false);
  const [overlayGoBack, setOverlayGoBack] = useState<(() => void) | null>(null);
  const inAppBackRef = useRef(onInAppBackChange);
  inAppBackRef.current = onInAppBackChange;
  const mount = useRef<MiniAppFrameMount | null>(null);
  const revoked = useRef(onRevoked);
  const dashboardChanged = useRef(onChanged);
  const runtimeReadyRef = useRef(onRuntimeReady);
  const selectionRef = useRef(githubSelection ?? null);
  const githubViewRef = useRef(githubView ?? null);
  const selectionChangeRef = useRef(onGithubSelectionChange);
  revoked.current = onRevoked;
  dashboardChanged.current = onChanged;
  runtimeReadyRef.current = onRuntimeReady;
  selectionRef.current = githubSelection ?? null;
  githubViewRef.current = githubView ?? null;
  selectionChangeRef.current = onGithubSelectionChange;
  const bindings = JSON.stringify(document.bindings);
  const effectiveResponsibleBotId = document.app.responsibleBotId
    ?? document.app.publisherBotIds?.find((id): id is string => typeof id === "string" && id.length > 0)
    ?? null;
  const actionsMeta = JSON.stringify({
    responsibleBotId: effectiveResponsibleBotId,
    publisherBotIds: document.app.publisherBotIds ?? [],
    capabilities: document.app.capabilities ?? [],
  });
  const frameAllowed = canRunMiniAppFrame();
  const resolvedSites = normalizeManagedMiniAppSites({ site, sites }), sitesKey = resolvedSites.join(",");
  const scopeRevision = resolvedSites.length > 0 || hongguo || isAgentRoleEditorApp(document.app) ? document.app.revision : null;

  useLayoutEffect(() => {
    setRoleEditor(null);
    setFrameCanGoBack(false);
    setOverlayGoBack(null);
    if (!frameAllowed || !box.current) return;
    const current = mountMiniAppFrame({
      container: box.current,
      document,
      state,
      storageKey,
      onRevoked: () => revoked.current(),
      onChanged: () => dashboardChanged.current?.(),
      onRuntimeReady: (info) => runtimeReadyRef.current?.(info),
      onAgentRoleEdit: (selection) => setRoleEditor((current) => current ?? selection),
      site, sites: resolvedSites, onSiteView: setSiteView, hongguo, refreshKey,
      githubSelection: selectionRef.current,
      githubView: githubViewRef.current,
      onGithubSelectionChange: (selection) => selectionChangeRef.current?.(selection),
      onNavStateChange: setFrameCanGoBack,
      bridgeChannel,
    });
    mount.current = current;
    const changed = () => current.contextChanged(Math.round(box.current?.clientWidth || 400));
    const skin = typeof MutationObserver === "undefined" ? null : new MutationObserver(changed);
    skin?.observe(window.document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(changed);
    sized?.observe(box.current);
    window.addEventListener("resize", changed);
    return () => { skin?.disconnect(); sized?.disconnect(); window.removeEventListener("resize", changed); current.retire(); if (mount.current === current) mount.current = null; };
  }, [document.app.id, document.app.templateVersion, document.html, bindings, actionsMeta, frameAllowed, sitesKey, hongguo, scopeRevision, bridgeChannel]);

  useLayoutEffect(() => { mount.current?.update(state, document); }, [state, document]);
  useEffect(() => { mount.current?.refresh(refreshKey); }, [refreshKey]);
  useEffect(() => { mount.current?.setGithubSelection(githubSelection ?? null); }, [githubSelection?.editionKey, githubSelection?.repo]);
  useEffect(() => { mount.current?.setGithubView(githubView ?? null); }, [githubView]);
  useEffect(() => {
    const handler = overlayGoBack ?? (frameCanGoBack ? () => mount.current?.goBack() : null);
    inAppBackRef.current?.(handler);
    return () => inAppBackRef.current?.(null);
  }, [overlayGoBack, frameCanGoBack]);
  if (!frameAllowed) return null;
  const contents = <div ref={box} className="min-h-0 min-w-0 flex-1" data-testid="mini-app-frame" />;
  return resolvedSites.length > 0 ? <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    {contents}
    <MiniAppSiteOverlay frameBox={box} view={siteView} onSiteUrlChange={onSiteUrlChange} onInAppBackChange={(fn) => setOverlayGoBack(() => fn)} />
  </div> : <>{contents}{roleEditor && roleEditor.appId === document.app.id && roleEditor.revision === document.app.revision
    && state.status === "active" && state.revision === roleEditor.revision
    && <AgentRoleEditor selection={roleEditor} onClose={() => setRoleEditor(null)} onSaved={() => mount.current?.agentRoleChanged()} />}</>;
}
