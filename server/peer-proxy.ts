// Loopback-only peer directory and transparent HTTP/SSE proxy for verified same-account Tailnet peers.
// Security: never exposed to remote sessions, service-trust loopback, or companion devices; peer credentials
// stay in the server process and are never returned to renderer JS.
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { PROXY_HEADERS } from "./request-auth.ts";
import type { RequestAuth } from "./request-auth.ts";

export interface VerifiedPeerInput {
  id: string;
  name: string;
  origin: string;
  online: boolean;
  platform?: string;
  cookie?: string;
  headers?: Record<string, string>;
}

export interface PeerDirectoryEntry {
  id: string;
  name: string;
  local: boolean;
  online: boolean;
  platform?: string;
}

export interface PeerBotSummary {
  id: string;
  peerId: string;
  peerName: string;
  name: string;
  section?: string | null;
  title?: string | null;
  color?: string;
  mascotBody?: string;
  mascotFaceColor?: string;
  chiefOfStaff?: boolean;
  threadId?: string | null;
  unread?: number;
  busy?: boolean;
  activity?: string | null;
  defaultBot?: boolean;
  hasConversation?: boolean;
}

export interface PeerProxyPeer extends VerifiedPeerInput {
  origin: string;
}

const PEER_ID_RE = /^[\w-]{1,128}$/;
const MAX_PEERS = 64;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  ...PROXY_HEADERS,
  "host",
  "cookie",
  "authorization",
  "content-length",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "set-cookie",
  "set-cookie2",
  "www-authenticate",
  "content-length",
  "content-encoding",
  "cache-control",
  "strict-transport-security",
]);

function normalizeOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function cleanText(raw: unknown, max: number): string {
  return typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
}

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const lower = key.trim().toLowerCase();
    if (!lower || !/^[a-z0-9-]+$/.test(lower) || HOP_BY_HOP_HEADERS.has(lower) || lower === "host" || lower === "content-length") continue;
    out[lower] = value.replace(/[\r\n]+/g, " ").trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function isLoopbackOwnerAuth(auth: RequestAuth, remoteAddress?: string): boolean {
  if (auth.kind !== "loopback") return false;
  if (auth.trust === "service" || auth.companionDevice !== undefined) return false;
  if (!auth.scopes.includes("admin")) return false;
  if (remoteAddress !== undefined && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress)) {
    return false;
  }
  return true;
}

/** Validates and extracts the `/api/...` target path after `/api/peers/:peerId/proxy`, rejecting traversal or scheme injection. */
export function resolvePeerProxyTarget(rawPathname: string, rawSearch: string): { peerId: string; targetPathAndQuery: string } | { status: 400 | 404; error: string } | null {
  const match = /^\/api\/peers\/([^/]+)\/proxy(\/.*)?$/.exec(rawPathname);
  if (!match) return null;
  const peerId = match[1]!;
  if (!PEER_ID_RE.test(peerId) || peerId === "." || peerId === "..") {
    return { status: 404, error: "unknown peer" };
  }
  const rest = match[2] ?? "";
  if (rest !== "/api" && !rest.startsWith("/api/")) {
    return { status: 400, error: "proxy path must target /api/*" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    return { status: 400, error: "invalid proxy path" };
  }
  if (
    rest.includes("\\") ||
    decoded.includes("\\") ||
    rest.startsWith("//") ||
    decoded.startsWith("//") ||
    decoded.includes("://") ||
    /%2(?:e|f)|%5c/i.test(rest) ||
    /%2(?:e|f)|%5c/i.test(decoded) ||
    /[\r\n\0]/.test(decoded) ||
    /[\r\n\0]/.test(rawSearch)
  ) {
    return { status: 400, error: "invalid proxy path" };
  }
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    return { status: 400, error: "path traversal is not allowed" };
  }
  const targetPathAndQuery = `${rest}${rawSearch}`;
  let parsed: URL;
  try {
    parsed = new URL(targetPathAndQuery, "http://peer.invalid");
  } catch {
    return { status: 400, error: "invalid proxy path" };
  }
  if (parsed.origin !== "http://peer.invalid" || (parsed.pathname !== "/api" && !parsed.pathname.startsWith("/api/"))) {
    return { status: 400, error: "invalid proxy path" };
  }
  return { peerId, targetPathAndQuery };
}

function summarizeUnread(bot: Record<string, unknown>): number {
  const tasks = Array.isArray(bot.tasks) ? bot.tasks : [];
  if (tasks.length > 0) {
    let count = 0;
    for (const task of tasks) {
      if (!task || typeof task !== "object") continue;
      const item = task as Record<string, unknown>;
      if (item.routineRunId !== undefined || item.archivedAt !== undefined) continue;
      if (item.unread === true) count += 1;
    }
    if (count > 0) return count;
  }
  return bot.unread === true ? 1 : 0;
}

function summarizeBusy(bot: Record<string, unknown>): boolean {
  if (bot.busy === true) return true;
  const tasks = Array.isArray(bot.tasks) ? bot.tasks : [];
  return tasks.some((task) => {
    if (!task || typeof task !== "object") return false;
    const item = task as Record<string, unknown>;
    return item.routineRunId === undefined && item.archivedAt === undefined && (item.busy === true || item.activity === "working");
  });
}

function summarizeActivity(bot: Record<string, unknown>, busy: boolean): string | null {
  if (typeof bot.activity === "string" && bot.activity.trim()) return bot.activity.trim();
  const tasks = Array.isArray(bot.tasks) ? bot.tasks : [];
  for (const task of tasks) {
    if (!task || typeof task !== "object") continue;
    const item = task as Record<string, unknown>;
    if (item.routineRunId === undefined && item.archivedAt === undefined && typeof item.activity === "string" && item.activity.trim()) {
      return item.activity.trim();
    }
  }
  return busy ? "working" : null;
}

function summarizeHasConversation(bot: Record<string, unknown>): boolean {
  if (typeof bot.hasConversation === "boolean") return bot.hasConversation;
  const tasks = Array.isArray(bot.tasks) ? bot.tasks : [];
  if (tasks.length > 1) return true;
  const messages = Array.isArray(bot.messages) ? bot.messages : [];
  if (messages.some((msg) => Boolean(msg && typeof msg === "object" && (msg as { role?: unknown }).role === "user"))) {
    return true;
  }
  if (bot.unread === true || bot.busy === true) return true;
  return tasks.some((task) => {
    if (!task || typeof task !== "object") return false;
    const item = task as Record<string, unknown>;
    return Boolean(item.unread || item.busy || item.lastReadMessageId);
  });
}

export function summarizePeerBots(body: unknown, peer: { id: string; name: string }): PeerBotSummary[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const rawBots = (body as { bots?: unknown }).bots;
  if (!Array.isArray(rawBots)) return [];
  const out: PeerBotSummary[] = [];
  for (const raw of rawBots) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const bot = raw as Record<string, unknown>;
    if (typeof bot.id !== "string" || !PEER_ID_RE.test(bot.id)) continue;
    if (bot.hidden === true || bot.sidebarHidden === true || bot.movedTo) continue;
    const name = cleanText(bot.name, 80);
    if (!name) continue;
    const busy = summarizeBusy(bot);
    out.push({
      id: bot.id,
      peerId: peer.id,
      peerName: peer.name,
      name,
      section: typeof bot.section === "string" && bot.section.trim() ? bot.section.trim() : null,
      title: typeof bot.title === "string" && bot.title.trim() ? bot.title.trim() : null,
      ...(typeof bot.color === "string" ? { color: bot.color } : {}),
      ...(typeof bot.mascotBody === "string" ? { mascotBody: bot.mascotBody } : {}),
      ...(typeof bot.mascotFaceColor === "string" ? { mascotFaceColor: bot.mascotFaceColor } : {}),
      ...(bot.chiefOfStaff === true ? { chiefOfStaff: true } : {}),
      threadId: typeof bot.threadId === "string" ? bot.threadId : null,
      unread: summarizeUnread(bot),
      busy,
      activity: summarizeActivity(bot, busy),
      ...(bot.defaultBot ? { defaultBot: true } : {}),
      hasConversation: summarizeHasConversation(bot),
    });
  }
  return out;
}

export class PeerProxyRegistry {
  private peers = new Map<string, PeerProxyPeer>();

  /** Replaces the verified same-account peer set from the trusted desktop parent process. */
  replace(rawPeers: unknown): void {
    const next = new Map<string, PeerProxyPeer>();
    if (!Array.isArray(rawPeers)) {
      this.peers = next;
      return;
    }
    for (const raw of rawPeers.slice(0, MAX_PEERS)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id || id === "local" || !PEER_ID_RE.test(id)) continue;
      const origin = normalizeOrigin(entry.origin);
      if (!origin) continue;
      const name = cleanText(entry.name, 80) || id;
      const platform = cleanText(entry.platform, 32);
      const cookie = typeof entry.cookie === "string" && entry.cookie.trim() ? entry.cookie.replace(/[\r\n]+/g, "").trim() : undefined;
      const headers = sanitizeHeaders(entry.headers);
      next.set(id, {
        id,
        name,
        origin,
        online: entry.online === true,
        ...(platform ? { platform } : {}),
        ...(cookie ? { cookie } : {}),
        ...(headers ? { headers } : {}),
      });
    }
    this.peers = next;
  }

  receive(message: unknown): boolean {
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    const msg = message as { type?: unknown; peers?: unknown };
    if (msg.type !== "openmausbot:tailnet-peers") return false;
    this.replace(msg.peers);
    return true;
  }

  list(): PeerProxyPeer[] {
    return [...this.peers.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  get(peerId: string): PeerProxyPeer | undefined {
    return this.peers.get(peerId);
  }
}

function parseConnectionHeaderTokens(headers: IncomingHttpHeaders): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "connection" || v === undefined) continue;
    const values = Array.isArray(v) ? v : [v];
    for (const raw of values) {
      for (const part of raw.split(",")) {
        const token = part.trim().toLowerCase();
        if (token) tokens.add(token);
      }
    }
  }
  return tokens;
}

export function buildUpstreamHeaders(
  incomingHeaders: IncomingHttpHeaders,
  peer: PeerProxyPeer,
  localDeviceLabel: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const connectionTokens = parseConnectionHeaderTokens(incomingHeaders);
  for (const [key, value] of Object.entries(incomingHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      STRIPPED_REQUEST_HEADERS.has(lower) ||
      connectionTokens.has(lower) ||
      lower.startsWith("x-openmausbot-") ||
      lower.startsWith("x-omb-")
    ) {
      continue;
    }
    headers[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  if (peer.headers) {
    for (const [key, value] of Object.entries(peer.headers)) {
      headers[key.toLowerCase()] = value;
    }
  }
  if (peer.cookie) {
    headers.cookie = peer.cookie;
  }
  headers.origin = peer.origin;
  const device = cleanText(localDeviceLabel, 80);
  if (device) {
    headers["x-omb-from-device"] = device;
  }
  return headers;
}

export function copyUpstreamResponseHeaders(upstreamHeaders: Headers, res: ServerResponse): void {
  const connectionTokens = new Set(
    (upstreamHeaders.get("connection") ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      STRIPPED_RESPONSE_HEADERS.has(lower) ||
      connectionTokens.has(lower) ||
      lower.startsWith("access-control-")
    ) {
      return;
    }
    res.setHeader(key, value);
  });
}

export async function readRawRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}
