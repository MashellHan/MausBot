import type { IncomingMessage } from "node:http";
import { phonePairingLink } from "../../shared/pairing-link.ts";
import type { LoopbackSessionResponse, SignedInSessionResponse } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { clearSessionCookie } from "../request-auth.ts";
import { pairingRequest } from "../pairing-request.ts";
import { formatPairingCode, type SessionRecord, type SessionRegistry } from "../sessions.ts";
import { userErrorFields } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface AuthSessionRouteDeps {
  environmentId: string;
  sessionCookie: string;
  sessions: Pick<
    SessionRegistry,
    "issueStreamTicket" | "revoke" | "removeDevice" | "isLive" | "openPairing" | "openPairings" | "cancelPairing" | "list"
  >;
  hostedWorkspace: boolean;
  cloudHome: boolean;
  cloudPersonal: boolean;
  teamSignInFor(session: SessionRecord): Record<string, unknown>;
  ownHomeOwner(auth: RequestAuth): boolean;
  ownerLends(): boolean;
  ownerLending: SignedInSessionResponse["lending"];
  teamSessionInfo(session: SessionRecord): SignedInSessionResponse["team"] | undefined;
  openedTeamThreads(auth: Extract<RequestAuth, { kind: "session" }>): string[];
  isCloudGuest(auth: RequestAuth): boolean;
  openedGuestThreads(auth: Extract<RequestAuth, { kind: "session" }>): string[];
  reactorBy(auth: RequestAuth): string;
  speakerFor(auth: RequestAuth): string | null;
  publicUrl(): string | null;
  pairingLinkBase(publicOrigin: string | null, req: IncomingMessage, auth: RequestAuth): string | null;
  serverName(): string;
  phoneRelay(): {
    invite(credential: string, serverName: string, base: string | null): string | null;
    status(): unknown;
  } | null;
  phoneSecretsReady(): boolean;
  sessionPersonName(session: SessionRecord): string;
  sessionPerson(auth: Extract<RequestAuth, { kind: "session" }>): string;
}

export function createAuthSessionRoutes(deps: AuthSessionRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method === "GET" && path === "/api/auth/session") {
      if (auth.kind === "loopback") {
        const speaker = deps.speakerFor(auth);
        return json(res, 200, {
          kind: "loopback",
          scopes: auth.scopes,
          environmentId: deps.environmentId,
          ...(auth.trust ? { trust: auth.trust } : {}),
          ...(speaker ? { speaker } : {}),
        } satisfies LoopbackSessionResponse);
      }
      const teamInfo = deps.teamSessionInfo(auth.session);
      const reactor = deps.reactorBy(auth);
      const speaker = deps.speakerFor(auth);
      return json(res, 200, {
        kind: "session",
        id: auth.session.id,
        label: auth.session.label,
        scopes: auth.scopes,
        expiresAt: auth.session.expiresAt,
        via: auth.via,
        environmentId: deps.environmentId,
        person: deps.sessionPerson(auth),
        ...(auth.session.email ? { email: auth.session.email } : {}),
        ...(auth.session.owner ? { owner: auth.session.owner } : {}),
        ...(deps.hostedWorkspace ? { hosted: true } : {}),
        ...(deps.cloudHome ? { cloudHome: true } : {}),
        ...deps.teamSignInFor(auth.session),
        ...(deps.ownHomeOwner(auth) ? { own: true, ...(deps.ownerLends() ? { lending: deps.ownerLending } : {}) } : {}),
        ...(teamInfo ? { team: teamInfo, openedThreads: deps.openedTeamThreads(auth) } : {}),
        ...(deps.cloudPersonal && deps.isCloudGuest(auth) ? { cloudGuest: true, openedThreads: deps.openedGuestThreads(auth) } : {}),
        ...(reactor !== "user" ? { reactor } : {}),
        ...(speaker ? { speaker } : {}),
      } satisfies SignedInSessionResponse);
    }

    if (method === "POST" && path === "/api/auth/stream-ticket") {
      if (auth.kind === "loopback") return json(res, 200, { ticket: null, reason: "loopback needs no ticket" });
      return json(res, 200, deps.sessions.issueStreamTicket(auth.session.id));
    }

    if (method === "POST" && path === "/api/auth/logout") {
      if (auth.kind === "session") deps.sessions.revoke(auth.session.id);
      res.setHeader("set-cookie", clearSessionCookie(deps.sessionCookie));
      return json(res, 200, { ok: true });
    }

    if (method === "POST" && path === "/api/auth/pairing") {
      const body = await readBody(req);
      // A session revoked while a slow client sends the body must not mint a replacement session.
      if (auth.kind === "session" && !deps.sessions.isLive(auth.session.id)) {
        return json(res, 401, { error: "Your session ended. Sign in again before creating a pairing code." });
      }
      const requested = pairingRequest(body);
      if ("error" in requested) return json(res, 400, requested);
      let opened: ReturnType<AuthSessionRouteDeps["sessions"]["openPairing"]>;
      try {
        opened = deps.sessions.openPairing(requested.installation && !requested.renewal ? { ...requested, restore: true } : requested);
      } catch (error) {
        const refused = (error as { code?: unknown }).code;
        if (refused === "cloud_personal" || refused === "installation_removed") {
          return json(res, 403, { error: (error as Error).message, code: refused, ...userErrorFields(error) });
        }
        throw error;
      }
      const base = deps.pairingLinkBase(deps.publicUrl(), req, auth);
      const code = formatPairingCode(opened.code);
      // `inviteUrl` is the custom scheme the native companion scanners accept; they cannot take a typed code.
      const serverName = deps.serverName();
      const relay = deps.phoneRelay();
      const invite =
        relay?.invite(opened.credential, serverName, base) ??
        (base ? phonePairingLink({ address: base, token: opened.credential, name: serverName }) : null);
      return json(res, 200, {
        id: opened.id,
        code,
        credential: opened.credential,
        expiresAt: opened.expiresAt,
        url: base ? `${base}/pair#code=${code}` : null,
        inviteUrl: invite,
        serverName,
        ...(relay ? { relay: relay.status() } : {}),
        phoneSecrets: deps.phoneSecretsReady(),
        hint: base
          ? null
          : "this server has no public address to put in a link: set OMB_PUBLIC_URL, or open /pair on the address you use and type the code",
      });
    }

    if (method === "GET" && path === "/api/auth/pairing") {
      const relay = deps.phoneRelay();
      return json(res, 200, {
        pairings: deps.sessions.openPairings(),
        publicUrl: deps.publicUrl(),
        ...(relay ? { relay: relay.status() } : {}),
      });
    }

    let match = path.match(/^\/api\/auth\/pairing\/([\w-]+)$/);
    if (match && method === "DELETE") {
      const cancelled = deps.sessions.cancelPairing(match[1]);
      return json(res, cancelled ? 200 : 404, cancelled ? { ok: true } : { error: "no such pairing code" });
    }

    if (method === "GET" && path === "/api/auth/sessions") {
      return json(res, 200, {
        sessions: deps.sessions.list(deps.sessionPersonName),
        current: auth.kind === "session" ? auth.session.id : null,
      });
    }

    match = path.match(/^\/api\/auth\/sessions\/([\w-]+)$/);
    if (match && method === "DELETE") {
      const revoked = deps.sessions.removeDevice(match[1]);
      if (auth.kind === "session" && auth.session.id === match[1]) {
        res.setHeader("set-cookie", clearSessionCookie(deps.sessionCookie));
      }
      return json(res, revoked ? 200 : 404, revoked ? { ok: true } : { error: "no such session" });
    }

    return PASS;
  };
}
