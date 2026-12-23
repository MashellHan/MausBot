import { api, ApiError } from "@/state/store";
import type { MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";

export const SIGNPOST_MINI_APP_SLUG = "signpost";
export const SIGNPOST_BRIDGE_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isEligibleSignpostMiniApp(app: MiniAppDocument["app"]): boolean {
  return app.status === "active"
    && app.slug === SIGNPOST_MINI_APP_SLUG
    && !app.dashboardIdentity
    && !app.nativeIdentity
    && !app.shippedTemplateKind;
}

export function handleVaultFrameMessage(options: {
  event: MessageEvent;
  document: MiniAppDocument;
  state: MiniAppState;
  canRunFrame: boolean;
  isActive: () => boolean;
  postToFrame: (message: Record<string, unknown>) => void;
  onRevoked: () => void;
}): boolean {
  const { event, document, state, canRunFrame, isActive, postToFrame, onRevoked } = options;
  if (!isRecord(event.data) || event.data.mausMiniApp !== 1) return false;
  const type = event.data.type;
  if (type !== "vault-read" && type !== "vault-write" && type !== "vault-delete") return false;
  const id = typeof event.data.id === "string" && event.data.id.length <= 100 ? event.data.id : "";
  if (!id) return true;
  const reply = (result?: unknown, error?: string) => {
    if (!isActive()) return;
    postToFrame({ mausMiniApp: 1, type: "vault-result", id, ...(error ? { error } : { result }) });
  };
  if (event.origin !== "null" || !canRunFrame || state.status !== "active" || document.app.status !== "active"
      || state.revision !== document.app.revision || document.app.slug !== "knowledge-base") {
    reply(undefined, "Knowledge-base vault is unavailable.");
    return true;
  }
  const vaultUrl = `/api/mini-apps/${encodeURIComponent(document.app.id)}/vault`;
  const onError = (err: unknown, fallback: string) => {
    if (!isActive()) return;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) onRevoked();
    reply(undefined, err instanceof Error ? err.message : fallback);
  };
  if (type === "vault-read") {
    void api(vaultUrl, { method: "GET", timeoutMs: 15_000 }).then((res) => reply(res)).catch((err: unknown) => onError(err, "Failed to read knowledge-base vault."));
    return true;
  }
  if (type === "vault-write") {
    const doc = isRecord(event.data.doc) ? event.data.doc : null;
    if (!doc) { reply(undefined, "Vault document payload must be an object."); return true; }
    void api(vaultUrl, { method: "PUT", body: JSON.stringify(doc), timeoutMs: 15_000 }).then((res) => reply(res)).catch((err: unknown) => onError(err, "Failed to save knowledge-base document."));
    return true;
  }
  const filePath = typeof event.data.filePath === "string" ? event.data.filePath : "";
  void api(vaultUrl, { method: "DELETE", body: JSON.stringify({ filePath }), timeoutMs: 15_000 }).then((res) => reply(res)).catch((err: unknown) => onError(err, "Failed to delete knowledge-base document."));
  return true;
}

export function handleSignpostFrameMessage(options: {
  event: MessageEvent;
  document: MiniAppDocument;
  state: MiniAppState;
  canRunFrame: boolean;
  isActive: () => boolean;
  postToFrame: (message: Record<string, unknown>) => void;
  onRevoked: () => void;
}): boolean {
  const { event, document, state, canRunFrame, isActive, postToFrame, onRevoked } = options;
  if (!isRecord(event.data) || event.data.mausMiniApp !== 1) return false;
  const type = event.data.type;
  if (type !== "signpost-snapshot" && type !== "signpost-run") return false;

  const id = typeof event.data.id === "string" && event.data.id.length > 0 && event.data.id.length <= 100
    ? event.data.id
    : "";
  if (!id) return true;

  const reply = (result?: unknown, error?: string, code?: string, status?: number) => {
    if (!isActive()) return;
    postToFrame({
      mausMiniApp: 1,
      type: "signpost-result",
      id,
      ...(error
        ? {
            error,
            ...(code ? { code } : {}),
            ...(typeof status === "number" ? { status } : {}),
          }
        : { result }),
    });
  };

  if (event.origin !== "null"
      || !canRunFrame
      || state.status !== "active"
      || state.appId !== document.app.id
      || state.revision !== document.app.revision
      || !isEligibleSignpostMiniApp(document.app)) {
    reply(undefined, "Signpost host bridge is unavailable.", "signpost_unavailable", 403);
    return true;
  }

  const endpoint = `/api/mini-apps/${encodeURIComponent(document.app.id)}/signpost`;
  const handleError = (err: unknown, fallback: string) => {
    if (!isActive()) return;
    const apiError = err instanceof ApiError ? err : null;
    const code = apiError && typeof apiError.body?.code === "string" ? apiError.body.code : undefined;
    const status = apiError?.status;
    if (apiError && (apiError.status === 401 || apiError.status === 403)) onRevoked();
    reply(undefined, err instanceof Error ? err.message : fallback, code, status);
  };

  if (type === "signpost-snapshot") {
    void api(endpoint, { method: "GET", timeoutMs: SIGNPOST_BRIDGE_TIMEOUT_MS })
      .then((res) => reply(res))
      .catch((err: unknown) => handleError(err, "Failed to read Signpost snapshot."));
    return true;
  }

  const payload = isRecord(event.data.payload) ? event.data.payload : null;
  if (!payload) {
    reply(undefined, "Signpost request payload must be an object.", "signpost_invalid_request", 400);
    return true;
  }
  void api(endpoint, { method: "POST", body: JSON.stringify(payload), timeoutMs: SIGNPOST_BRIDGE_TIMEOUT_MS })
    .then((res) => reply(res))
    .catch((err: unknown) => handleError(err, "Signpost operation failed."));
  return true;
}
