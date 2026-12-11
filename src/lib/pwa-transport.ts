// DOM-free remote PWA transport helpers shared by renderer modules that also typecheck under tsconfig.server.json.
import { resolvePeerApiPath } from "./active-peer.ts";
import { prepareDpopSignedFetch } from "./pwa-dpop.ts";

export interface PwaAuthRecord {
  ownerKey: string;
  relayUrl: string;
  token: string;
  deviceId: string;
  environmentId: string;
  sessionId: string;
  serverName: string;
  scopes: string[];
  defaultBotId?: string;
  dpopBound?: boolean;
  pairedAt: number;
}

let activeAuth: PwaAuthRecord | null = null;
let activeDpopPrivateKey: CryptoKey | null = null;
let dpopClockOffsetMs = 0;
let macOffline = false;
const macOfflineListeners = new Set<() => void>();

export function setDpopClockOffsetMs(offsetMs: number): void {
  dpopClockOffsetMs = Number.isFinite(offsetMs) ? offsetMs : 0;
}

export function getDpopClockOffsetMs(): number {
  return dpopClockOffsetMs;
}

export function requestPersistentPwaStorage(): void {
  try {
    const nav = globalThis.navigator as { storage?: { persist?: () => Promise<boolean> } } | undefined;
    const storage = nav?.storage;
    if (storage && typeof storage.persist === "function") {
      void storage.persist().catch(() => undefined);
    }
  } catch {}
}

function parseServerDateOffsetMs(res: Pick<Response, "headers">, nowMs = Date.now()): number | null {
  const rawDate = res.headers.get("date");
  if (!rawDate) return null;
  const parsed = Date.parse(rawDate);
  return Number.isFinite(parsed) ? parsed - nowMs : null;
}

async function isDpopTimestampRejection(res: Response): Promise<boolean> {
  if (res.status !== 401 || !isJsonResponse(res) || typeof res.clone !== "function") return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return typeof body?.error === "string" && /dpop.*timestamp/i.test(body.error);
  } catch {
    return false;
  }
}

async function isDpopReplayRejection(res: Response): Promise<boolean> {
  if (res.status !== 401 || !isJsonResponse(res) || typeof res.clone !== "function") return false;
  try {
    const body = (await res.clone().json()) as { error?: unknown } | null;
    return typeof body?.error === "string" && /dpop.*replay/i.test(body.error);
  } catch {
    return false;
  }
}

export async function fetchWithDpopClockRetry(input: {
  privateKey: CryptoKey;
  url: string;
  init?: RequestInit;
  fetchImpl?: typeof fetch;
}): Promise<Response> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const method = (input.init?.method ?? "GET").toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const sendSigned = (clockOffsetMs: number): Promise<Response> =>
    prepareDpopSignedFetch({
      privateKey: input.privateKey,
      url: input.url,
      init: input.init,
      nowMs: Date.now() + clockOffsetMs,
    }).then((signedInit) => fetchImpl(input.url, signedInit));

  const initialOffsetMs = dpopClockOffsetMs;
  const res = await sendSigned(initialOffsetMs);
  if (res.status !== 401) return res;

  if (isIdempotent && (await isDpopReplayRejection(res))) {
    return sendSigned(dpopClockOffsetMs);
  }
  const offsetMs = parseServerDateOffsetMs(res);
  if (offsetMs === null || !(await isDpopTimestampRejection(res))) return res;
  // Compare against the offset actually used for this request so concurrent startup calls still retry after another call updates dpopClockOffsetMs.
  if (Math.abs(offsetMs - initialOffsetMs) < 1000 && Math.abs(dpopClockOffsetMs - initialOffsetMs) < 1000) {
    return res;
  }
  dpopClockOffsetMs = offsetMs;
  return sendSigned(dpopClockOffsetMs);
}
export function setActiveDpopKey(key: CryptoKey | null): void {
  activeDpopPrivateKey = key;
}

export function getActiveDpopKey(): CryptoKey | null {
  return activeDpopPrivateKey;
}

export function isMacOffline(): boolean {
  return macOffline;
}

export function setMacOffline(value: boolean): void {
  if (macOffline === value) return;
  macOffline = value;
  for (const listener of macOfflineListeners) listener();
}

export function subscribeMacOffline(listener: () => void): () => void {
  macOfflineListeners.add(listener);
  return () => macOfflineListeners.delete(listener);
}

export function isElectronDesktop(): boolean {
  const win = (globalThis as { window?: { ogb?: unknown } }).window;
  return Boolean(win?.ogb);
}

export function getPwaAuth(): PwaAuthRecord | null {
  if (isElectronDesktop()) return null;
  return activeAuth;
}

export function setActivePwaAuth(
  record: PwaAuthRecord | null,
  dpopPrivateKey?: CryptoKey | null,
): void {
  activeAuth = record;
  if (!record) {
    activeDpopPrivateKey = null;
    dpopClockOffsetMs = 0;
    setMacOffline(false);
  } else if (dpopPrivateKey !== undefined) {
    activeDpopPrivateKey = dpopPrivateKey;
    requestPersistentPwaStorage();
  } else {
    requestPersistentPwaStorage();
  }
}

export function isRemotePwaMode(): boolean {
  return getPwaAuth() !== null;
}

export function isRemoteClientSession(): boolean {
  const win = (globalThis as { window?: { ogb?: { remoteClient?: { active?: boolean } } } }).window;
  return win?.ogb?.remoteClient?.active === true || isRemotePwaMode();
}

export function isJsonResponse(res: Pick<Response, "headers">): boolean {
  const contentType = res.headers.get("content-type") ?? "";
  return /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType);
}

export function isRelayTarget(path: string): boolean {
  const auth = getPwaAuth();
  if (!auth) return false;
  if (path.startsWith("/") && !path.startsWith("//")) return true;
  return path.startsWith(`${auth.relayUrl}/`) || path === auth.relayUrl;
}

export function isRelayMediaPath(path: string | null | undefined): boolean {
  if (!path) return false;
  if (path.startsWith("blob:") || path.startsWith("data:")) return false;
  const auth = getPwaAuth();
  if (!auth) return false;
  if (path.startsWith("/api/")) return true;
  return path.startsWith(`${auth.relayUrl}/api/`);
}

export function remoteUrl(path: string): string {
  const peerAwarePath = resolvePeerApiPath(path);
  const auth = getPwaAuth();
  if (!auth) return peerAwarePath;
  if (peerAwarePath.startsWith("/") && !peerAwarePath.startsWith("//")) {
    return `${auth.relayUrl}${peerAwarePath}`;
  }
  return peerAwarePath;
}

export function remoteFetchInit(init?: RequestInit): RequestInit {
  const auth = getPwaAuth();
  if (!auth) return init ?? {};
  const headers = new Headers(init?.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${auth.token}`);
  }
  return {
    ...init,
    headers,
    credentials: "omit",
  };
}

export function remoteFetch(
  path: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  if (!isRemotePwaMode() || !isRelayTarget(path)) {
    return init === undefined ? fetchImpl(path) : fetchImpl(path, init);
  }
  const resolvedUrl = remoteUrl(path);
  const baseInit = remoteFetchInit(init);
  const handleResponse = (res: Response): Response => {
    if (res.ok) {
      setMacOffline(false);
    } else if (res.status === 503 && isJsonResponse(res) && typeof res.clone === "function") {
      void res.clone().json().then(
        (body: unknown) => {
          if (body && typeof body === "object" && (body as { code?: unknown }).code === "mac_offline") {
            setMacOffline(true);
          }
        },
        () => {},
      );
    }
    return res;
  };
  const dpopKey = activeDpopPrivateKey;
  if (dpopKey === null) {
    return fetchImpl(resolvedUrl, baseInit).then(handleResponse);
  }
  return fetchWithDpopClockRetry({
    privateKey: dpopKey,
    url: resolvedUrl,
    init: baseInit,
    fetchImpl,
  }).then(handleResponse);
}
