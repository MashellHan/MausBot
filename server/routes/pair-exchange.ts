import type { IncomingMessage, ServerResponse } from "node:http";
import type { PairingErrorCode } from "../../shared/pairing-code.ts";
import type { AuthPairResponse, PairResponse } from "../../shared/wire.ts";
import type { EnvironmentDescriptor } from "../environment.ts";
import type { PhoneRelay } from "../phone-relay.ts";
import { isPwaBridgeRequest, pwaBridgePairingRefusal } from "../pwa-bridge.ts";
import { parseDpopPublicJwk } from "../pwa-dpop.ts";
import {
  pairingWireFromRequest,
  parseCookies,
  requestOrigin,
  requestSource,
  serializeSessionCookie,
} from "../request-auth.ts";
import { cookieMaxAgeSeconds, type PublicSession, type SessionRegistry } from "../sessions.ts";
import { refusalBody, userError } from "../user-errors.ts";

export interface PairExchangeRouteDeps {
  rejectPreGate(req: IncomingMessage, res: ServerResponse): boolean;
  readBody(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown> | null>;
  json(res: ServerResponse, status: number, body: unknown): void;
  sessions: Pick<SessionRegistry, "previewBrowserSignIn" | "exchange" | "authenticate" | "revoke">;
  extensionOrigins?(): ReadonlySet<string>;
  cloudTeamName: string | null;
  onTeamSession?(session: PublicSession): void;
  environment(): EnvironmentDescriptor;
  sessionCookieName: string;
  phoneRelay(): Pick<PhoneRelay, "pairingRefusal" | "pairedOver"> | null;
  serverName(): string;
}

export async function handlePairExchangeRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  deps: PairExchangeRouteDeps,
): Promise<boolean> {
  if (method === "POST" && path === "/api/auth/pair") {
    if (deps.rejectPreGate(req, res)) return true;
    // JSON only: a cross-site HTML form cannot send this content type without a preflight, so no unused code is planted as a session.
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      deps.json(res, 415, {
        error: "send the pairing code as JSON (content-type: application/json)",
        code: "pairing_bad_request" satisfies PairingErrorCode,
      });
      return true;
    }
    const body = await deps.readBody(req, 8_192);
    const code = typeof body?.code === "string" ? body.code : "";
    const wantsCookie = body?.cookie === true;
    const label = typeof body?.label === "string" ? body.label : "";
    const attemptId = typeof body?.attemptId === "string" ? body.attemptId : undefined;
    // A browser sign-in redeems only a window opened for one, and only into this browser's cookie.
    const browser = body?.browser === true;
    if (browser && body?.preview === true) {
      // Shown before the person continues; redeems nothing.
      const preview = deps.sessions.previewBrowserSignIn(code);
      deps.json(
        res,
        preview ? 200 : 401,
        preview
          ? { ...preview, ...(deps.cloudTeamName ? { team: deps.cloudTeamName } : {}) }
          : { ...userError("serverError.pair.linkExpired"), code: "pairing_link_expired" satisfies PairingErrorCode },
      );
      return true;
    }
    if (browser && !wantsCookie) {
      deps.json(res, 400, {
        error: "a browser sign-in sets this browser's cookie; send cookie: true",
        code: "pairing_bad_request" satisfies PairingErrorCode,
      });
      return true;
    }
    const installation = typeof body?.installation === "string" ? body.installation : undefined;
    const verifier = typeof body?.verifier === "string" ? body.verifier : undefined;
    const result = deps.sessions.exchange({
      code,
      label,
      attemptId,
      browser,
      installation,
      verifier,
      fromExtension: deps.extensionOrigins?.().has(String(req.headers.origin ?? "").toLowerCase()) ?? false,
      ...pairingWireFromRequest(req),
    });
    if (!result.ok) {
      console.warn(`pairing refused from ${requestSource(req)}: ${result.error}`);
      deps.json(res, result.status, { ...refusalBody(result), code: result.code });
      return true;
    }
    if (deps.cloudTeamName) deps.onTeamSession?.(result.session);
    const environment = deps.environment();
    if (wantsCookie) {
      const previous = browser ? deps.sessions.authenticate(parseCookies(req.headers.cookie).get(deps.sessionCookieName)) : null;
      if (previous && previous.id !== result.session.id) deps.sessions.revoke(previous.id);
      const secure = requestOrigin(req)?.startsWith("https://") === true;
      res.setHeader(
        "set-cookie",
        serializeSessionCookie(deps.sessionCookieName, result.token, {
          secure,
          maxAgeSeconds: cookieMaxAgeSeconds(result.session),
        }),
      );
      deps.json(res, 200, { session: result.session, environment });
      return true;
    }
    deps.json(res, 200, { token: result.token, session: result.session, environment } satisfies AuthPairResponse);
    return true;
  }

  // The companion apps' pairing route: same window, lockout and single-use exchange as /api/auth/pair; redeeming the credential IS the sign-in.
  if (method === "POST" && path === "/api/pair") {
    if (deps.rejectPreGate(req, res)) return true;
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
      deps.json(res, 415, {
        error: "send the pairing credential as JSON (content-type: application/json)",
        code: "pairing_bad_request" satisfies PairingErrorCode,
      });
      return true;
    }
    const body = await deps.readBody(req, 8_192);
    const credential = typeof body?.credential === "string" ? body.credential : typeof body?.code === "string" ? body.code : "";
    const label = typeof body?.deviceName === "string" ? body.deviceName : "";
    const attemptId = typeof body?.pairRequestId === "string" ? body.pairRequestId : undefined;
    const dpopJwk = body?.dpopPublicKey === undefined ? undefined : parseDpopPublicJwk(body.dpopPublicKey);
    if (dpopJwk === null) {
      deps.json(res, 400, { error: "invalid DPoP public key", code: "pairing_bad_request" satisfies PairingErrorCode });
      return true;
    }
    const relay = deps.phoneRelay();
    const relayRefusal = relay?.pairingRefusal(req, credential) ?? pwaBridgePairingRefusal(req, credential);
    if (relayRefusal) {
      deps.json(res, 400, { error: relayRefusal, code: "pairing_qr_only" satisfies PairingErrorCode });
      return true;
    }
    const paired = deps.sessions.exchange({
      code: credential,
      label,
      attemptId,
      ...pairingWireFromRequest(req, body?.platform),
      ...(isPwaBridgeRequest(req) ? { pwa: true } : {}),
      ...(dpopJwk ? { dpopJwk } : {}),
    });
    if (!paired.ok) {
      console.warn(`pairing refused from ${requestSource(req)}: ${paired.error}`);
      deps.json(res, paired.status, { ...refusalBody(paired), code: paired.code });
      return true;
    }
    // The shape the companion apps decode: token, device and serverName are required.
    deps.json(res, 200, {
      token: paired.token,
      device: {
        id: paired.session.id,
        name: paired.session.label,
        createdAt: paired.session.createdAt,
        lastSeenAt: paired.session.lastSeenAt,
      },
      serverName: deps.serverName(),
      ...relay?.pairedOver(req),
    } satisfies PairResponse);
    return true;
  }

  return false;
}
