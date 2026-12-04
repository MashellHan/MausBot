// Automatic same-account Tailscale peer authentication for desktop-to-desktop sync.
// Security: only accepts connections from a direct Tailscale peer (never Funnel or public proxies),
// verifies the caller's source IP via Tailscale's local daemon (`tailscale whois --json`), and confirms
// the peer belongs to the same non-tagged Tailscale user (or matching signed-in account email) as this machine.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage } from "node:http";

import { bareAddress, inTailscaleRange, isTailnetName, onTailnet } from "../electron/tailnet.mjs";

const TAILSCALE_CLI_PATHS = [
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
  "/run/current-system/sw/bin/tailscale",
  "C:\\Program Files\\Tailscale\\tailscale.exe",
  "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
  "tailscale",
] as const;

const tailscaleEnvironment = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...env,
  PATH: [env.PATH ?? "", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(path.delimiter),
  TAILSCALE_BE_CLI: "1",
});

export interface TailscaleIdentity {
  userId: string | null;
  loginName: string | null;
  displayName: string | null;
  nodeName: string | null;
  hostName: string | null;
  dnsName: string | null;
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

const NON_PERSONAL_LOGIN = /@github$|tagged-devices/i;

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
  const loginName = normalizeEmail(profile?.LoginName);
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
    nodeName: dnsName,
    hostName,
    dnsName,
    sharee: self.ShareeNode === true,
    tagged: tags.length > 0 || (loginName !== null && NON_PERSONAL_LOGIN.test(loginName)),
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
  const loginName = normalizeEmail(profile.LoginName);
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
    nodeName: dnsName,
    hostName,
    dnsName,
    sharee: node.ShareeNode === true,
    tagged: tags.length > 0 || (loginName !== null && NON_PERSONAL_LOGIN.test(loginName)),
  };
}

function findTailscaleBinary({
  exists = fs.existsSync,
  env = process.env,
  home = os.homedir(),
  platform = process.platform,
  interfaces = os.networkInterfaces,
} = {}): string | null {
  const onPath = (name: string) => (env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => exists(path.join(dir, name)));
  for (const candidate of TAILSCALE_CLI_PATHS) {
    if (candidate === "tailscale") {
      if (onPath(platform === "win32" ? "tailscale.exe" : "tailscale")) return candidate;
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

/**
 * Extracts the direct Tailscale peer IP from a request.
 * Accepts direct Tailnet listener connections (remoteAddress in 100.64/10 or fd7a:115c:a1e0::/48)
 * OR local `tailscale serve` proxy requests (loopback remoteAddress with Tailscale-User-Login + tailnet X-Forwarded-For,
 * explicitly rejecting public Tailscale Funnel requests whose X-Forwarded-For is outside Tailscale's range).
 */
export function tailnetRequestPeerIp(req: IncomingMessage): string | null {
  const remote = bareAddress(req.socket?.remoteAddress);
  if (inTailscaleRange(remote)) return remote;
  const loopback = remote === "127.0.0.1" || remote === "::1";
  if (!loopback) return null;
  // Local `tailscale serve` proxies from loopback and sets X-Forwarded-For to the peer's Tailscale IP.
  // Tailscale Funnel sets X-Forwarded-For to a public client IP and omits Tailscale-User-Login.
  const forwarded = headerFirst(req.headers["x-forwarded-for"]);
  const hops = forwarded ? forwarded.split(",").map((part) => bareAddress(part)).filter(Boolean) : [];
  const lastHop = hops.at(-1) ?? "";
  if (inTailscaleRange(lastHop)) return lastHop;
  return null;
}

/**
 * Verifies that an incoming HTTP request came from another computer owned by the same user on the same Tailnet.
 * Fails closed on any missing identity, Funnel/public proxy hop, shared/tagged node, or mismatched account email.
 */
export async function verifySameAccountTailnetPeer(
  req: IncomingMessage,
  options: {
    claimedAccountEmail?: string | null;
    localAccountEmail?: string | null;
    run?: (args: string[]) => Promise<{ ok: boolean; stdout: string }>;
  } = {},
): Promise<TailnetPeerVerification | TailnetPeerRefusal> {
  const peerIp = tailnetRequestPeerIp(req);
  if (!peerIp) {
    return {
      ok: false,
      status: 403,
      code: "tailnet_peer_required",
      error: "Automatic peer sign-in requires a direct Tailscale connection.",
    };
  }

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
    source: string;
    sessions: {
      attemptAllowed(source: string): { ok: true } | { ok: false; retryAfterMs: number };
      noteFailure(source: string): void;
      clearFailures(source: string): void;
      issue(input: { label: string; scopes: Array<"admin" | "client">; userId?: string; email?: string }): { token: string; session: { id: string; expiresAt: number } };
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
  },
): Promise<void> {
  if (deps.rejectPreGate()) return;
  if (deps.unsupported) {
    return deps.json(res, 403, { error: "Automatic Tailscale peer sign-in is only available on personal computers.", code: "tailnet_peer_unsupported" });
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    return deps.json(res, 415, { error: "send the peer request as JSON (content-type: application/json)", code: "pairing_bad_request" });
  }
  const allowed = deps.sessions.attemptAllowed(deps.source);
  if (!allowed.ok) {
    return deps.json(res, 429, { error: "too many peer sign-in attempts; wait a moment and try again", retryAfterMs: allowed.retryAfterMs, code: "tailnet_rate_limited" });
  }
  const body = await deps.readBody(req, 8_192);
  const wantsCookie = body?.cookie !== false;
  const requestedLabel = typeof body?.label === "string" ? body.label.trim().slice(0, 80) : "";
  const claimedEmail = typeof body?.email === "string" ? body.email : null;
  const verified = await verifySameAccountTailnetPeer(req, {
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
    ...(verified.peer.loginName ? { email: verified.peer.loginName } : {}),
    ...(verified.peer.userId ? { userId: `tailscale:${verified.peer.userId}` } : {}),
  });
  const environment = deps.environment();
  if (wantsCookie) {
    const previous = deps.sessions.authenticate(deps.parseCookies(req.headers.cookie).get(deps.sessionCookieName));
    if (previous && previous.id !== issued.session.id) deps.sessions.revoke(previous.id);
    const secure = deps.requestOrigin(req)?.startsWith("https://") === true;
    res.setHeader("set-cookie", deps.serializeSessionCookie(deps.sessionCookieName, issued.token, { secure, maxAgeSeconds: deps.cookieMaxAgeSeconds(issued.session) }));
    return deps.json(res, 200, { session: issued.session, environment });
  }
  return deps.json(res, 200, { token: issued.token, session: issued.session, environment });
}
