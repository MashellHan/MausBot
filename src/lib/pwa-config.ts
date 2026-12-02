// Remote PWA pairing, IndexedDB (`omb-pwa-v1`) auth store, authenticated fetch wrappers, and blob media cache.
import type { PwaPairingPayload } from "../../shared/pwa-bridge.ts";
import { clearPwaMemoryCaches } from "./pwa-cache.ts";
import {
  OMB_PWA_AUTH_ACTIVE_KEY,
  OMB_PWA_AUTH_STORE,
  OMB_PWA_DB_NAME,
  OMB_PWA_DB_VERSION,
  OMB_PWA_OUTBOX_LEASES_STORE,
  OMB_PWA_OUTBOX_STORE,
  OMB_PWA_OUTBOX_THREAD_INDEX,
  OMB_PWA_PREFS_STORE,
  OMB_PWA_SNAPSHOT_STORE,
  clearAllStoredPwaData,
  clearLastPwaAuthResetNotice,
  clearStoredDpopKeys,
  deleteBackupAuth,
  deleteDpopKey,
  getLastPwaAuthResetNotice,
  ignoreWebStorageError,
  openPwaDb,
  readDpopKey,
  readStoredAuthState,
  recordAuthResetNotice,
  resolveIdbFactory,
  writeBackupAuth,
  writeDpopKey,
  writeStoredAuth,
  type PwaAuthResetCode,
  type PwaAuthResetNotice,
  type StoredAuthReadResult,
} from "./pwa-auth-store.ts";
import {
  OMB_PWA_DPOP_STORE,
  exportDpopPublicJwk,
  generateDpopKeyPair,
  prepareDpopSignedFetch,
  type GeneratedDpopKey,
} from "./pwa-dpop.ts";
import { randomUuid } from "./random-uuid.ts";
import {
  clearCachedMediaBlob,
  downloadRemoteUrl,
  resolveRemoteMediaUrl,
  revokeMediaBlobCache,
} from "./pwa-media.ts";
import {
  getActiveDpopKey,
  getPwaAuth,
  isElectronDesktop,
  isJsonResponse,
  isRelayMediaPath,
  isRelayTarget,
  isRemoteClientSession,
  isRemotePwaMode,
  remoteFetch,
  remoteFetchInit,
  remoteUrl,
  setActiveDpopKey,
  setActivePwaAuth,
  type PwaAuthRecord,
} from "./pwa-transport.ts";

export {
  OMB_PWA_AUTH_ACTIVE_KEY,
  OMB_PWA_AUTH_STORE,
  OMB_PWA_DB_NAME,
  OMB_PWA_DB_VERSION,
  OMB_PWA_DPOP_STORE,
  OMB_PWA_OUTBOX_LEASES_STORE,
  OMB_PWA_OUTBOX_STORE,
  OMB_PWA_OUTBOX_THREAD_INDEX,
  OMB_PWA_PREFS_STORE,
  OMB_PWA_SNAPSHOT_STORE,
  clearCachedMediaBlob,
  clearLastPwaAuthResetNotice,
  deleteDpopKey,
  downloadRemoteUrl,
  getActiveDpopKey,
  getLastPwaAuthResetNotice,
  getPwaAuth,
  isJsonResponse,
  isRelayMediaPath,
  isRelayTarget,
  isRemoteClientSession,
  isRemotePwaMode,
  openPwaDb,
  readDpopKey,
  remoteFetch,
  remoteFetchInit,
  remoteUrl,
  resolveRemoteMediaUrl,
  revokeMediaBlobCache,
  setActiveDpopKey,
  writeDpopKey,
  type PwaAuthRecord,
  type PwaAuthResetCode,
  type PwaAuthResetNotice,
};

export function defaultDeviceLabel(userAgent: string = typeof navigator !== "undefined" ? navigator.userAgent : ""): string {
  const browser = /Edg\//.test(userAgent) ? "Edge" : /OPR\//.test(userAgent) ? "Opera" : /Chrome\//.test(userAgent) ? "Chrome" : /Firefox\//.test(userAgent) ? "Firefox" : /Safari\//.test(userAgent) ? "Safari" : "Browser";
  const os = /iPhone/.test(userAgent) ? "iPhone" : /iPad/.test(userAgent) ? "iPad" : /Android/.test(userAgent) ? "Android" : /Mac OS X/.test(userAgent) ? "Mac" : /Windows/.test(userAgent) ? "Windows" : /Linux/.test(userAgent) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export const DEFAULT_PWA_RELAY_ORIGIN = "https://relay.mxhan.com";

const PAIR_REQUEST_PREFIX = "omb.pwa.pairRequest.";
const IDB_RETRY_DELAYS_MS = [150, 350, 750] as const;

export type PwaPairingBootResult =
  | { status: "none" }
  | { status: "existing"; auth: PwaAuthRecord }
  | { status: "paired"; auth: PwaAuthRecord }
  | { status: "confirm"; existing: PwaAuthRecord; payload: PwaPairingPayload }
  | { status: "storage-error"; error: string }
  | { status: "failed"; error: string };

export interface RelayValidationOptions {
  allowedOrigins?: readonly string[];
  allowLoopbackHttp?: boolean;
}

export interface ActivatePairingOptions extends RelayValidationOptions {
  fetchImpl?: typeof fetch;
  deviceName?: string;
  idb?: IDBFactory;
  now?: () => number;
}

let initPromise: Promise<PwaAuthRecord | null> | null = null;
let lastInitTransientError = false;
const memoryPairRequests = new Map<string, string>();

export function makePwaOwnerKey(relayUrl: string, environmentId: string, sessionId: string): string {
  return `${relayUrl}::${environmentId}::${sessionId}`;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function configuredRelayOrigins(): string[] {
  const out = new Set<string>([DEFAULT_PWA_RELAY_ORIGIN]);
  const envRaw = (import.meta as { env?: Record<string, unknown> }).env?.VITE_PWA_ALLOWED_RELAY_ORIGINS;
  if (typeof envRaw === "string") {
    for (const part of envRaw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      try { out.add(new URL(trimmed).origin); } catch (err) { ignoreWebStorageError("allowed relay env", err); }
    }
  }
  if (typeof location !== "undefined" && typeof location.origin === "string" && location.origin !== "null") {
    try {
      const loc = new URL(location.origin);
      if (loc.protocol === "https:" || (loc.protocol === "http:" && isLoopbackHost(loc.hostname))) {
        out.add(loc.origin);
      }
    } catch (err) { ignoreWebStorageError("location origin", err); }
  }
  return [...out];
}

export function validateRelayUrl(
  raw: string,
  options: RelayValidationOptions = {},
): { ok: true; origin: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Relay URL is missing." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Relay URL is invalid." };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: "Relay URL must be a plain origin." };
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return { ok: false, error: "Relay URL must not include a path." };
  }
  const loopback = isLoopbackHost(parsed.hostname);
  const allowLoopback =
    options.allowLoopbackHttp ??
    (typeof location !== "undefined" && typeof location.hostname === "string" && isLoopbackHost(location.hostname));
  if (parsed.protocol === "http:") {
    if (!loopback || !allowLoopback) {
      return { ok: false, error: "Relay URL must use https://." };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, error: "Relay URL must use https://." };
  }

  const allowed = options.allowedOrigins ?? configuredRelayOrigins();
  if (options.allowedOrigins) {
    if (!allowed.includes(parsed.origin)) {
      return { ok: false, error: `Relay origin ${parsed.origin} is not allowed.` };
    }
  } else if (!allowed.includes(parsed.origin) && !(loopback && allowLoopback)) {
    return { ok: false, error: `Relay origin ${parsed.origin} is not allowed.` };
  }
  return { ok: true, origin: parsed.origin };
}

function isValidStoredAuth(value: unknown): value is PwaAuthRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Partial<PwaAuthRecord>;
  return (
    typeof r.ownerKey === "string" &&
    r.ownerKey.length > 0 &&
    typeof r.relayUrl === "string" &&
    r.relayUrl.length > 0 &&
    validateRelayUrl(r.relayUrl).ok &&
    typeof r.token === "string" &&
    r.token.length > 0 &&
    typeof r.deviceId === "string" &&
    r.deviceId.length > 0 &&
    typeof r.environmentId === "string" &&
    r.environmentId.length > 0 &&
    typeof r.sessionId === "string" &&
    r.sessionId.length > 0 &&
    typeof r.serverName === "string" &&
    Array.isArray(r.scopes) &&
    typeof r.pairedAt === "number" &&
    (r.dpopBound === undefined || typeof r.dpopBound === "boolean")
  );
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function parsePwaPairHash(
  rawHash: string,
  options: RelayValidationOptions = {},
): { ok: true; payload: PwaPairingPayload } | { ok: false; error: string } {
  const match = /(?:^|[#&])pair=([^&]+)/.exec(rawHash);
  if (!match) return { ok: false, error: "Invalid pairing link." };
  const decoded = decodeBase64UrlUtf8(match[1]);
  if (!decoded) return { ok: false, error: "Pairing link is corrupted." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false, error: "Pairing link is corrupted." };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Pairing link is invalid." };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.relayUrl !== "string") {
    return { ok: false, error: "Pairing link is missing a relay URL." };
  }
  const relay = validateRelayUrl(record.relayUrl, options);
  if (!relay.ok) return relay;
  if (typeof record.credential !== "string" || !record.credential.startsWith("omb_pair_")) {
    return { ok: false, error: "Pairing link credential is invalid." };
  }
  if (record.defaultBotId !== undefined && (typeof record.defaultBotId !== "string" || !/^[\w-]{1,128}$/.test(record.defaultBotId))) {
    return { ok: false, error: "Pairing link bot ID is invalid." };
  }
  return {
    ok: true,
    payload: {
      relayUrl: relay.origin,
      credential: record.credential,
      ...(typeof record.defaultBotId === "string" ? { defaultBotId: record.defaultBotId } : {}),
    },
  };
}

export function takePwaPairFromLocation(
  options: RelayValidationOptions = {},
): ReturnType<typeof parsePwaPairHash> | null {
  if (typeof location === "undefined" || typeof location.hash !== "string") return null;
  if (!/[#&]pair=/.test(location.hash)) return null;
  const rawHash = location.hash;
  if (typeof history !== "undefined" && typeof history.replaceState === "function") {
    history.replaceState(null, "", location.pathname + location.search);
  }
  return parsePwaPairHash(rawHash, options);
}

async function pairAttemptKey(relayUrl: string, credential: string): Promise<string> {
  const input = `${relayUrl}\0${credential}`;
  if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.digest === "function") {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

async function getOrCreatePairRequestId(relayUrl: string, credential: string): Promise<string> {
  const key = `${PAIR_REQUEST_PREFIX}${await pairAttemptKey(relayUrl, credential)}`;
  try {
    const storage = globalThis.sessionStorage;
    if (storage && typeof storage.getItem === "function" && typeof storage.setItem === "function") {
      const existing = storage.getItem(key);
      if (existing) return existing;
      const created = randomUuid();
      storage.setItem(key, created);
      return created;
    }
  } catch (err) { ignoreWebStorageError("read pair request", err); }
  const existing = memoryPairRequests.get(key);
  if (existing) return existing;
  const created = randomUuid();
  memoryPairRequests.set(key, created);
  return created;
}

async function clearPairRequestId(relayUrl: string, credential: string): Promise<void> {
  const key = `${PAIR_REQUEST_PREFIX}${await pairAttemptKey(relayUrl, credential)}`;
  memoryPairRequests.delete(key);
  try {
    globalThis.sessionStorage?.removeItem(key);
  } catch (err) { ignoreWebStorageError("clear pair request", err); }
}

export async function setPwaAuth(
  record: PwaAuthRecord,
  idbFactory?: IDBFactory,
  dpopPrivateKey?: CryptoKey | null,
): Promise<void> {
  if (getPwaAuth()?.ownerKey !== record.ownerKey) {
    revokeMediaBlobCache();
  }
  let persistedInIdb = false;
  try {
    persistedInIdb = await writeStoredAuth(record, idbFactory);
  } catch {
    // Restricted Safari/WebKit storage can reject IndexedDB writes; fall back to localStorage/in-memory auth below.
  }
  if (idbFactory === undefined) {
    if (persistedInIdb) deleteBackupAuth();
    else writeBackupAuth(record);
  }
  setActivePwaAuth(record, dpopPrivateKey ?? null);
  lastInitTransientError = false;
  clearLastPwaAuthResetNotice();
  initPromise = Promise.resolve(record);
}

export async function clearPwaAuth(idbFactory?: IDBFactory): Promise<void> {
  const activeOwnerKey = getPwaAuth()?.ownerKey ?? null;
  setActivePwaAuth(null);
  setActiveDpopKey(null);
  lastInitTransientError = false;
  initPromise = Promise.resolve(null);
  revokeMediaBlobCache();
  clearPwaMemoryCaches();
  if (idbFactory === undefined) {
    deleteBackupAuth();
  }
  const stored = activeOwnerKey ? null : await readStoredAuthState(isValidStoredAuth, idbFactory);
  const storedOwnerKey = activeOwnerKey ?? (stored?.status === "ok" ? stored.record.ownerKey : null);
  if (storedOwnerKey) {
    await deleteDpopKey(storedOwnerKey, idbFactory);
  }
  await clearStoredDpopKeys(idbFactory);
  await clearAllStoredPwaData(idbFactory);
}

function isTransientAuthReadError(result: StoredAuthReadResult): boolean {
  return result.status === "error" || (result.status === "ok" && result.dpop?.status === "error");
}

function isMissingDpopKeyResult(result: StoredAuthReadResult): boolean {
  return result.status === "ok" && result.record.dpopBound === true && result.dpop?.status === "missing";
}

export function initPwaAuth(idbFactory?: IDBFactory): Promise<PwaAuthRecord | null> {
  if (isElectronDesktop()) {
    setActivePwaAuth(null);
    return Promise.resolve(null);
  }
  if (initPromise) return initPromise;
  lastInitTransientError = false;
  const resetPending = (transientError = true) => {
    if (initPromise === pending) {
      initPromise = null;
      setActivePwaAuth(null);
      lastInitTransientError = transientError;
    }
    return null;
  };
  const pending: Promise<PwaAuthRecord | null> = (async () => {
    let result = await readStoredAuthState(isValidStoredAuth, idbFactory);
    for (const delayMs of IDB_RETRY_DELAYS_MS) {
      // iOS WebKit can briefly return a missing CryptoKeyPair or transient IDB error right after cold launch or SW reload.
      if (!isTransientAuthReadError(result) && !isMissingDpopKeyResult(result)) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      result = await readStoredAuthState(isValidStoredAuth, idbFactory);
    }
    if (isTransientAuthReadError(result)) {
      recordAuthResetNotice({ code: "idb_transient_error", at: Date.now() });
      return resetPending(true);
    }
    if (result.status !== "ok") {
      setActivePwaAuth(null);
      return null;
    }
    if (result.record.dpopBound === true) {
      if (result.dpop?.status === "ok" && result.dpop.pair.privateKey) {
        clearLastPwaAuthResetNotice();
        setActivePwaAuth(result.record, result.dpop.pair.privateKey);
        return result.record;
      }
      // Keep the auth record in IndexedDB so a transient iOS WebKit key-deserialization glitch does not wipe pairing;
      // drop only stale localStorage backup if IndexedDB itself lost the key.
      if (idbFactory === undefined) {
        deleteBackupAuth();
      }
      recordAuthResetNotice({ code: "dpop_key_missing", at: Date.now() });
      return resetPending(false);
    }
    clearLastPwaAuthResetNotice();
    setActivePwaAuth(result.record, null);
    return result.record;
  })().catch(() => resetPending(true));
  initPromise = pending;
  return pending;
}

export function pwaReady(): Promise<PwaAuthRecord | null> {
  if (isElectronDesktop()) return Promise.resolve(null);
  if (initPromise) return initPromise;
  const current = getPwaAuth();
  if (current) return Promise.resolve(current);
  if (!resolveIdbFactory()) return Promise.resolve(null);
  return initPwaAuth();
}

export function resetPwaConfigForTests(): void {
  setActivePwaAuth(null);
  setActiveDpopKey(null);
  initPromise = null;
  lastInitTransientError = false;
  recordAuthResetNotice(null);
  memoryPairRequests.clear();
  revokeMediaBlobCache();
}

export async function activatePwaPairing(
  payload: PwaPairingPayload,
  options: ActivatePairingOptions = {},
): Promise<{ ok: true; auth: PwaAuthRecord } | { ok: false; error: string; status?: number; code?: string }> {
  const relay = validateRelayUrl(payload.relayUrl, options);
  if (!relay.ok) return { ok: false, error: relay.error };
  const fetchImpl = options.fetchImpl ?? fetch;
  const pairRequestId = await getOrCreatePairRequestId(relay.origin, payload.credential);
  const deviceName = options.deviceName ?? defaultDeviceLabel();
  const stagingKey = `pending:${pairRequestId}`;
  let generated: GeneratedDpopKey | null = null;
  const stagedPair = await readDpopKey(stagingKey, options.idb);
  if (stagedPair) {
    const publicJwk = await exportDpopPublicJwk(stagedPair.publicKey);
    if (publicJwk) {
      generated = { keyPair: stagedPair, publicJwk };
    } else {
      await deleteDpopKey(stagingKey, options.idb);
    }
  }
  if (!generated) {
    const fresh = await generateDpopKeyPair();
    if (fresh && (await writeDpopKey(stagingKey, fresh.keyPair, options.idb))) {
      generated = fresh;
    }
  }

  let cleanupStaging = false;
  try {
    let pairRes: Response;
    try {
      pairRes = await fetchImpl(`${relay.origin}/api/pair`, {
        method: "POST",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          credential: payload.credential,
          deviceName,
          pairRequestId,
          ...(generated ? { dpopPublicKey: generated.publicJwk } : {}),
        }),
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not reach relay.",
      };
    }

    const pairBody = isJsonResponse(pairRes)
      ? ((await pairRes.json().catch(() => null)) as Record<string, unknown> | null)
      : null;
    if (!pairRes.ok) {
      if (pairRes.status === 400 || pairRes.status === 401 || pairRes.status === 403 || pairRes.status === 415) {
        cleanupStaging = true;
        await clearPairRequestId(relay.origin, payload.credential);
      }
      const errText =
        typeof pairBody?.error === "string"
          ? pairBody.error
          : `Pairing failed (${pairRes.status})`;
      return {
        ok: false,
        error: errText,
        status: pairRes.status,
        ...(typeof pairBody?.code === "string" ? { code: pairBody.code } : {}),
      };
    }

    const token = typeof pairBody?.token === "string" ? pairBody.token : "";
    const device = pairBody?.device && typeof pairBody.device === "object" ? (pairBody.device as Record<string, unknown>) : null;
    const deviceId = typeof device?.id === "string" ? device.id : "";
    const serverName = typeof pairBody?.serverName === "string" ? pairBody.serverName : "";
    if (!token || !deviceId) {
      cleanupStaging = true;
      await clearPairRequestId(relay.origin, payload.credential);
      return { ok: false, error: "Relay returned an invalid pairing response." };
    }

    const sessionUrl = `${relay.origin}/api/auth/session`;
    const envUrl = `${relay.origin}/.well-known/openmausbot/environment`;
    const baseVerifyInit: RequestInit = {
      credentials: "omit",
      headers: { authorization: `Bearer ${token}` },
    };
    let sessionRes: Response;
    let envRes: Response;
    try {
      const [sessionInit, envInit] = generated
        ? await Promise.all([
            prepareDpopSignedFetch({
              privateKey: generated.keyPair.privateKey,
              url: sessionUrl,
              init: baseVerifyInit,
            }),
            prepareDpopSignedFetch({
              privateKey: generated.keyPair.privateKey,
              url: envUrl,
              init: baseVerifyInit,
            }),
          ])
        : [baseVerifyInit, baseVerifyInit];
      [sessionRes, envRes] = await Promise.all([
        fetchImpl(sessionUrl, sessionInit),
        fetchImpl(envUrl, envInit),
      ]);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not verify paired session.",
      };
    }

    if (!sessionRes.ok || !isJsonResponse(sessionRes)) {
      if (sessionRes.status === 400 || sessionRes.status === 401 || sessionRes.status === 403) {
        cleanupStaging = true;
        await clearPairRequestId(relay.origin, payload.credential);
      }
      return { ok: false, error: "Paired session verification failed.", status: sessionRes.status };
    }
    if (!envRes.ok || !isJsonResponse(envRes)) {
      if (envRes.status === 400 || envRes.status === 401 || envRes.status === 403) {
        cleanupStaging = true;
        await clearPairRequestId(relay.origin, payload.credential);
      }
      return { ok: false, error: "Server environment verification failed.", status: envRes.status };
    }

    const sessionBody = (await sessionRes.json().catch(() => null)) as Record<string, unknown> | null;
    const envBody = (await envRes.json().catch(() => null)) as Record<string, unknown> | null;
    const sessionId = typeof sessionBody?.id === "string" ? sessionBody.id : "";
    const sessionEnvId = typeof sessionBody?.environmentId === "string" ? sessionBody.environmentId : "";
    const envId = typeof envBody?.environmentId === "string" ? envBody.environmentId : "";
    const scopes = Array.isArray(sessionBody?.scopes)
      ? sessionBody.scopes.filter((s): s is string => typeof s === "string")
      : [];

    if (
      sessionBody?.kind !== "session" ||
      !sessionId ||
      !scopes.includes("client") ||
      !sessionEnvId ||
      !envId ||
      sessionEnvId !== envId
    ) {
      cleanupStaging = true;
      await clearPairRequestId(relay.origin, payload.credential);
      return { ok: false, error: "Server returned an unexpected session or environment identity." };
    }

    const record: PwaAuthRecord = {
      ownerKey: makePwaOwnerKey(relay.origin, envId, sessionId),
      relayUrl: relay.origin,
      token,
      deviceId,
      environmentId: envId,
      sessionId,
      serverName: serverName || (typeof envBody?.label === "string" ? envBody.label : "OpenMausBot"),
      scopes,
      ...(payload.defaultBotId ? { defaultBotId: payload.defaultBotId } : {}),
      dpopBound: Boolean(generated),
      pairedAt: (options.now ?? Date.now)(),
    };

    if (generated) {
      const persisted = await writeDpopKey(record.ownerKey, generated.keyPair, options.idb);
      if (!persisted) {
        cleanupStaging = true;
        await clearPairRequestId(relay.origin, payload.credential);
        return { ok: false, error: "Could not persist device signing key in browser storage." };
      }
    }
    cleanupStaging = true;
    await setPwaAuth(record, options.idb, generated?.keyPair.privateKey ?? null);
    await clearPairRequestId(relay.origin, payload.credential);
    return { ok: true, auth: record };
  } finally {
    if (cleanupStaging && generated) {
      await deleteDpopKey(stagingKey, options.idb);
    }
  }
}

export async function bootstrapPwaConfig(options: ActivatePairingOptions = {}): Promise<PwaPairingBootResult> {
  if (isElectronDesktop()) return { status: "none" };
  try {
    const parsedPair = takePwaPairFromLocation(options);
    const existing = await initPwaAuth(options.idb);
    if (!parsedPair) {
      if (existing) return { status: "existing", auth: existing };
      if (lastInitTransientError) {
        return {
          status: "storage-error",
          error: "Browser storage is temporarily busy. Reload to restore your paired session without re-pairing.",
        };
      }
      return { status: "none" };
    }
    if (!parsedPair.ok) {
      return { status: "failed", error: parsedPair.error };
    }
    if (existing) {
      return { status: "confirm", existing, payload: parsedPair.payload };
    }
    const activated = await activatePwaPairing(parsedPair.payload, options);
    if (!activated.ok) {
      return { status: "failed", error: activated.error };
    }
    return { status: "paired", auth: activated.auth };
  } catch (error) {
    return { status: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}
