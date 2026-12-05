// Automatic same-account Tailscale peer authentication for desktop-to-desktop sync.
// Security: only accepts connections from a direct Tailscale peer (never Funnel or public proxies),
// verifies the caller's source IP via Tailscale's local daemon (`tailscale whois --json`), and confirms
// the peer belongs to the same non-tagged Tailscale user (or matching signed-in account email) as this machine.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";

import {
  bareAddress,
  inTailscaleRange,
  isTailnetName,
  onTailnet,
  tailscaleCliCandidates,
  tailscaleEnvironment,
} from "../electron/tailnet.mjs";

export { tailscaleEnvironment };

export interface TailscaleIdentity {
  userId: string | null;
  loginName: string | null;
  displayName: string | null;
  nodeId?: string | null;
  nodeName: string | null;
  hostName: string | null;
  dnsName: string | null;
  addresses?: string[];
  sharee: boolean;
  tagged: boolean;
}

export interface TailnetPeerVerification {
  ok: true;
  peer: TailscaleIdentity;
  self: TailscaleIdentity;
}

export type TailnetPeerRefusal = {
  ok: false;
  status: number;
  code: string;
  error: string;
};

const MAC_APP_BINARIES = (home: string) => [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  path.join(home, "Applications", "Tailscale.app", "Contents", "MacOS", "Tailscale"),
];

function isTaggedLogin(rawLogin: unknown): boolean {
  return typeof rawLogin === "string" && rawLogin.trim().toLowerCase() === "tagged-devices";
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.includes("@") && !/\s/.test(trimmed) ? trimmed : null;
}

function normalizeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d{1,32}$/.test(value.trim())) return value.trim();
  return null;
}

function normalizeNodeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function normalizeTailnetAddresses(values: unknown): string[] {
  const unique: string[] = [];
  for (const raw of Array.isArray(values) ? values : []) {
    const bare = bareAddress(String(raw ?? "").split("/")[0]);
    if (inTailscaleRange(bare) && !unique.includes(bare)) unique.push(bare);
  }
  return unique;
}

function normalizeDns(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim().toLowerCase().replace(/\.$/, "");
  return isTailnetName(clean) ? clean : null;
}

function cleanLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().slice(0, 80);
  return trimmed || fallback;
}

/** Parses `tailscale status --json` to extract this machine's own Tailscale user identity. */
export function parseTailscaleSelfIdentity(stdout: string): TailscaleIdentity | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(String(stdout ?? "")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.BackendState !== "Running") return null;
  const self = parsed.Self && typeof parsed.Self === "object" && !Array.isArray(parsed.Self)
    ? parsed.Self as Record<string, unknown>
    : null;
  if (!self) return null;
  const userId = normalizeId(self.UserID);
  const users = parsed.User && typeof parsed.User === "object" && !Array.isArray(parsed.User)
    ? parsed.User as Record<string, Record<string, unknown>>
    : {};
  const profile = userId ? users[userId] : undefined;
  const rawLogin = profile?.LoginName;
  const loginName = normalizeEmail(rawLogin);
  const displayName = typeof profile?.DisplayName === "string" && profile.DisplayName.trim()
    ? profile.DisplayName.trim().slice(0, 120)
    : null;
  const dnsName = normalizeDns(self.DNSName);
  const hostName = cleanLabel(self.HostName, dnsName?.split(".")[0] ?? "This computer");
  const tags = Array.isArray(self.Tags) ? self.Tags.filter((tag) => typeof tag === "string" && tag.trim()) : [];
  return {
    userId,
    loginName,
    displayName,
    nodeId: normalizeNodeId(self.ID),
    nodeName: dnsName,
    hostName,
    dnsName,
    addresses: normalizeTailnetAddresses(self.TailscaleIPs),
    sharee: self.ShareeNode === true,
    tagged: tags.length > 0 || isTaggedLogin(rawLogin),
  };
}

/** Parses `tailscale whois --json <ip>` to extract the remote peer's Tailscale user identity. */
export function parseTailscaleWhois(stdout: string): TailscaleIdentity | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(String(stdout ?? "")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const node = parsed.Node && typeof parsed.Node === "object" && !Array.isArray(parsed.Node)
    ? parsed.Node as Record<string, unknown>
    : null;
  const profile = parsed.UserProfile && typeof parsed.UserProfile === "object" && !Array.isArray(parsed.UserProfile)
    ? parsed.UserProfile as Record<string, unknown>
    : null;
  if (!node || !profile) return null;
  const userId = normalizeId(profile.ID ?? node.User);
  const rawLogin = profile.LoginName;
  const loginName = normalizeEmail(rawLogin);
  const displayName = typeof profile.DisplayName === "string" && profile.DisplayName.trim()
    ? profile.DisplayName.trim().slice(0, 120)
    : null;
  const dnsName = normalizeDns(node.Name);
  const hostinfo = node.Hostinfo && typeof node.Hostinfo === "object" && !Array.isArray(node.Hostinfo)
    ? node.Hostinfo as Record<string, unknown>
    : null;
  const hostName = cleanLabel(hostinfo?.Hostname ?? node.ComputedName, dnsName?.split(".")[0] ?? "Tailscale peer");
  const tags = Array.isArray(node.Tags) ? node.Tags.filter((tag) => typeof tag === "string" && tag.trim()) : [];
  return {
    userId,
    loginName,
    displayName,
    nodeId: normalizeNodeId(node.StableID ?? node.ID),
    nodeName: dnsName,
    hostName,
    dnsName,
    addresses: normalizeTailnetAddresses(node.Addresses),
    sharee: node.ShareeNode === true,
    tagged: tags.length > 0 || isTaggedLogin(rawLogin),
  };
}

function readEnvPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== "win32") return env.PATH ?? "";
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && typeof value === "string" && value) return value;
  }
  return "";
}

export function findTailscaleBinary({
  exists = fs.existsSync,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  interfaces = os.networkInterfaces,
}: {
  exists?: (target: string) => boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  interfaces?: () => NodeJS.Dict<Array<{ address: string }>>;
} = {}): string | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const findOnPath = (name: string): string | null => {
    for (const rawDir of readEnvPath(env, platform).split(pathDelimiter)) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const candidate = pathMod.join(dir, name);
      if (exists(candidate)) return candidate;
    }
    return null;
  };
  for (const candidate of tailscaleCliCandidates({ env, platform })) {
    if (candidate === "tailscale" || candidate === "tailscale.exe") {
      const hit = findOnPath(candidate);
      if (hit) return hit;
    } else if (exists(candidate)) {
      return candidate;
    }
  }
  if (platform === "darwin" && onTailnet(interfaces())) {
    for (const candidate of MAC_APP_BINARIES(home)) {
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function execTailscale(binary: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, env: tailscaleEnvironment(), windowsHide: true },
      (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }),
    );
  });
}

function headerFirst(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? raw.trim() : "";
}

function parseServedHost(servedOrigin: string | null | undefined): { host: string; hostname: string } | null {
  if (typeof servedOrigin !== "string" || !servedOrigin.trim()) return null;
  try {
    const parsed = new URL(servedOrigin);
    if (parsed.protocol !== "https:") return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (!isTailnetName(hostname)) return null;
    return { host: parsed.host.toLowerCase(), hostname };
  } catch {
    return null;
  }
}

function requestHostMatchesServed(hostHeader: string, served: { host: string; hostname: string }): boolean {
  const value = hostHeader.trim().toLowerCase();
  if (!value) return false;
  if (value === served.host) return true;
  if (served.host === served.hostname && value === `${served.hostname}:443`) return true;
  return false;
}

export interface TailnetRequestPeerInfo {
  ip: string;
  viaServe: boolean;
  headerLogin: string | null;
}

/**
 * Extracts the connecting Tailscale peer IP and proxy metadata from a request.
 * Accepts direct Tailnet listener connections (remoteAddress in 100.64/10 or fd7a:115c:a1e0::/48)
 * OR local `tailscale serve` proxy requests ONLY when `servedOrigin` is actively configured,
 * `Tailscale-Funnel-Request` is absent, `Host` strictly matches the configured `*.ts.net` name,
 * `Tailscale-User-Login` is present, and `X-Forwarded-For` ends in a Tailscale IP.
 */
export function tailnetRequestPeerInfo(
  req: IncomingMessage,
  options: { servedOrigin?: string | null } = {},
): TailnetRequestPeerInfo | null {
  if (req.headers["tailscale-funnel-request"] !== undefined) return null;
  const remote = bareAddress(req.socket?.remoteAddress);
  if (inTailscaleRange(remote)) {
    return { ip: remote, viaServe: false, headerLogin: null };
  }
  const loopback = remote === "127.0.0.1" || remote === "::1";
  if (!loopback) return null;
  const served = parseServedHost(options.servedOrigin);
  if (!served) return null;
  if (!requestHostMatchesServed(headerFirst(req.headers.host), served)) return null;
  const rawHeaderLogin = headerFirst(req.headers["tailscale-user-login"]);
  const headerLogin = normalizeEmail(rawHeaderLogin);
  if (!headerLogin || isTaggedLogin(rawHeaderLogin)) return null;
  const rawForwarded = req.headers["x-forwarded-for"];
  const forwarded = Array.isArray(rawForwarded) ? rawForwarded.join(",") : String(rawForwarded ?? "");
  const hops = forwarded ? forwarded.split(",").map((part) => bareAddress(part)).filter(Boolean) : [];
  const lastHop = hops.at(-1) ?? "";
  if (!inTailscaleRange(lastHop)) return null;
  return { ip: lastHop, viaServe: true, headerLogin };
}

/**
 * Extracts the direct Tailscale peer IP from a request.
 * Loopback-proxied requests require an active `servedOrigin`, matching `*.ts.net` Host,
 * `Tailscale-User-Login`, no `Tailscale-Funnel-Request`, and a tailnet `X-Forwarded-For`.
 */
export function tailnetRequestPeerIp(
  req: IncomingMessage,
  options: { servedOrigin?: string | null } = {},
): string | null {
  return tailnetRequestPeerInfo(req, options)?.ip ?? null;
}

/**
 * Verifies that an incoming HTTP request came from another computer owned by the same user on the same Tailnet.
 * Fails closed on any missing identity, Funnel/public proxy hop, self-originated request, shared/tagged node,
 * or mismatched account email.
 */
export async function verifySameAccountTailnetPeer(
  req: IncomingMessage,
  options: {
    servedOrigin?: string | null;
    claimedAccountEmail?: string | null;
    localAccountEmail?: string | null;
    run?: (args: string[]) => Promise<{ ok: boolean; stdout: string }>;
  } = {},
): Promise<TailnetPeerVerification | TailnetPeerRefusal> {
  const peerInfo = tailnetRequestPeerInfo(req, { servedOrigin: options.servedOrigin });
  if (!peerInfo) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_peer_required",
      error: "Automatic peer sign-in requires a direct Tailscale connection.",
    };
  }
  const peerIp = peerInfo.ip;

  let run = options.run;
  if (!run) {
    const binary = findTailscaleBinary();
    if (!binary) {
      return {
        ok: false,
        status: 503,
        code: "tailscale_unavailable",
        error: "Tailscale is not available on this computer.",
      };
    }
    run = (args) => execTailscale(binary, args);
  }

  const [selfRes, peerRes] = await Promise.all([
    run(["status", "--json"]),
    run(["whois", "--json", peerIp]),
  ]);

  const self = selfRes.ok ? parseTailscaleSelfIdentity(selfRes.stdout) : null;
  const peer = peerRes.ok ? parseTailscaleWhois(peerRes.stdout) : null;
  if (!self || !peer) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_identity_unverified",
      error: "Could not verify the connecting computer's Tailscale identity.",
    };
  }

  const selfIps = new Set(self.addresses ?? []);
  const isSelfIp = selfIps.has(peerIp) || (peer.addresses ?? []).some((ip) => selfIps.has(ip));
  const isSelfDns = Boolean(self.dnsName && peer.dnsName && self.dnsName === peer.dnsName);
  const isSelfNode = Boolean(self.nodeId && peer.nodeId && self.nodeId === peer.nodeId);
  if (isSelfIp || isSelfDns || isSelfNode) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_peer_self",
      error: "Automatic peer sign-in is only for other computers on your Tailscale network.",
    };
  }

  if (peerInfo.viaServe) {
    const served = parseServedHost(options.servedOrigin);
    if (!served || (self.dnsName && served.hostname !== self.dnsName)) {
      return {
        ok: false,
        status: 403,
        code: "tailnet_peer_required",
        error: "Automatic peer sign-in requires a direct Tailscale connection.",
      };
    }
    if (!peer.loginName || peerInfo.headerLogin !== peer.loginName) {
      return {
        ok: false,
        status: 403,
        code: "tailnet_identity_unverified",
        error: "Could not verify the connecting computer's Tailscale identity.",
      };
    }
  }

  if (self.sharee || peer.sharee || self.tagged || peer.tagged) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_peer_not_personal",
      error: "Automatic peer sign-in is limited to personal devices owned by the same Tailscale user.",
    };
  }

  const sameUserId = Boolean(self.userId && peer.userId && self.userId === peer.userId);
  const sameLogin = Boolean(self.loginName && peer.loginName && self.loginName === peer.loginName);
  if (!sameUserId && !sameLogin) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_user_mismatch",
      error: "This computer belongs to a different Tailscale user.",
    };
  }

  // If both computers are signed in to a MausBot account, require the same account email as an extra check.
  const localEmail = normalizeEmail(options.localAccountEmail);
  const claimedEmail = normalizeEmail(options.claimedAccountEmail);
  if (localEmail && claimedEmail && localEmail !== claimedEmail) {
    return {
      ok: false,
      status: 403,
      code: "account_mismatch",
      error: "Sign in with the same account on both computers to sync automatically.",
    };
  }

  return { ok: true, peer, self };
}

export async function handleTailnetPeerAuthRoute(
  req: IncomingMessage,
  res: import("node:http").ServerResponse,
  deps: {
    rejectPreGate: () => boolean;
    unsupported: boolean;
    sharingEnabled?: boolean;
    servedOrigin?: string | null;
    source: string;
    sessions: {
      attemptAllowed(source: string): { ok: true } | { ok: false; retryAfterMs: number };
      noteFailure(source: string): void;
      clearFailures(source: string): void;
      issue(input: { label: string; scopes: Array<"admin" | "client">; userId?: string; email?: string; cookieOnly?: true; tailnetPeer?: true }): { token: string; session: { id: string; expiresAt: number } };
      authenticate(token: string | undefined): { id: string } | null;
      revoke(id: string): void;
    };
    readBody: (req: IncomingMessage, limit: number) => Promise<Record<string, unknown> | null>;
    localAccountEmail: string | null;
    environment: () => unknown;
    sessionCookieName: string;
    parseCookies: (header: string | undefined) => Map<string, string>;
    requestOrigin: (req: IncomingMessage) => string | null;
    serializeSessionCookie: (name: string, token: string, opts: { secure: boolean; maxAgeSeconds: number }) => string;
    cookieMaxAgeSeconds: (session: { expiresAt: number }) => number;
    json: (res: import("node:http").ServerResponse, status: number, body: unknown) => void;
    verifyPeer?: typeof verifySameAccountTailnetPeer;
  },
): Promise<void> {
  if (deps.rejectPreGate()) return;
  if (deps.unsupported) {
    return deps.json(res, 403, { error: "Automatic Tailscale peer sign-in is only available on personal computers.", code: "tailnet_peer_unsupported" });
  }
  if (deps.sharingEnabled !== true) {
    return deps.json(res, 403, { error: "Share this computer over Tailscale in Settings to allow automatic peer sign-in.", code: "tailnet_share_disabled" });
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    return deps.json(res, 415, { error: "send the peer request as JSON (content-type: application/json)", code: "pairing_bad_request" });
  }
  const allowed = deps.sessions.attemptAllowed(deps.source);
  if (!allowed.ok) {
    return deps.json(res, 429, { error: "too many peer sign-in attempts; wait a moment and try again", retryAfterMs: allowed.retryAfterMs, code: "tailnet_rate_limited" });
  }
  const body = await deps.readBody(req, 8_192);
  if (body?.cookie === false) {
    return deps.json(res, 400, { error: "Automatic Tailscale peer sign-in issues an HttpOnly session cookie only.", code: "tailnet_cookie_required" });
  }
  const requestedLabel = typeof body?.label === "string" ? body.label.trim().slice(0, 80) : "";
  const claimedEmail = typeof body?.email === "string" ? body.email : null;
  const verify = deps.verifyPeer ?? verifySameAccountTailnetPeer;
  const verified = await verify(req, {
    servedOrigin: deps.servedOrigin,
    claimedAccountEmail: claimedEmail,
    localAccountEmail: deps.localAccountEmail,
  });
  if (!verified.ok) {
    deps.sessions.noteFailure(deps.source);
    console.warn(`tailnet peer auth refused from ${deps.source}: ${verified.code}`);
    return deps.json(res, verified.status, { error: verified.error, code: verified.code });
  }
  deps.sessions.clearFailures(deps.source);
  const label = requestedLabel || verified.peer.hostName || "Tailscale computer";
  const issued = deps.sessions.issue({
    label,
    scopes: ["admin", "client"],
    cookieOnly: true,
    tailnetPeer: true,
    // Omit `email` on personal tailnet-peer sessions: SessionRegistry.revalidateEmailSessions()
    // treats any non-team/non-portal session with `email` as an email-allowlist session and revokes it
    // when signIn.admins/members is empty.
    ...(verified.peer.userId ? { userId: `tailscale:${verified.peer.userId}` } : {}),
  });
  const environment = deps.environment();
  const previous = deps.sessions.authenticate(deps.parseCookies(req.headers.cookie).get(deps.sessionCookieName));
  if (previous && previous.id !== issued.session.id) deps.sessions.revoke(previous.id);
  const secure = deps.requestOrigin(req)?.startsWith("https://") === true;
  res.setHeader("set-cookie", deps.serializeSessionCookie(deps.sessionCookieName, issued.token, { secure, maxAgeSeconds: deps.cookieMaxAgeSeconds(issued.session) }));
  return deps.json(res, 200, { session: issued.session, environment });
}
