// GET    /api/connectors/tools
// GET    /api/connectors
// POST   /api/connectors/:slug/authorize
// DELETE /api/connectors/:slug/accounts/:accountId
// DELETE /api/connectors/:slug
// GET|POST /api/bots/:botId/connector-cards/:messageId/(authorize|status|resume|dismiss)
import type { IncomingMessage } from "node:http";
import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type * as Composio from "../composio.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { AppConfig } from "../config.ts";
import { createConnectCardWatch, type CardPlace } from "../host/connect-card-watch.ts";
import { isGithubSignInCard } from "../host/github-sign-in-cards.ts";
import { isMcpSignInCard } from "../host/mcp-sign-in-cards.ts";
import type { SignedOutApps } from "../host/signed-out-apps.ts";
import { atLeast } from "../../shared/bot-access.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { Message, Store } from "../store.ts";
import { userError } from "../user-errors.ts";
import type { createSettingsApps } from "./settings-own-apps.ts";
import { PASS, type RouteHandler } from "./table.ts";

type CardReply = { status: number; body: Record<string, unknown> };
type SettingsApps = ReturnType<typeof createSettingsApps>;
type ConnectionStatusMap = Awaited<ReturnType<typeof Composio.connectionStatus>>;

export interface ConnectorRouteDeps {
  cfg(): AppConfig;
  store: Pick<Store, "patchMessage">;
  composio: Pick<
    typeof Composio,
    | "CURATED_SLUGS"
    | "connectorAvailability"
    | "listConnectorTools"
    | "connectionStatus"
    | "authorizeService"
    | "removeAccount"
    | "removeService"
    | "normalizeAccountAlias"
    | "connectionsOwner"
    | "ownerChanges"
  >;
  settingsApps?: Pick<SettingsApps, "status" | "authorize" | "remove">;
  nativeToolListing(): Record<string, unknown>;
  managedPolicy: { appRefusal(slug: string): string | null | undefined };
  routineHolds(): { connections(change: "added" | "removed"): unknown } | null | undefined;
  /** The session as it is now; null once it ended. */
  session(id: string): SessionRecord | null;
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "bot" | "level" | "hides">;
  /** Whether work may start here now with nobody asking for it. */
  mayCarryOn(): boolean;
  /** One account of an app was removed here, or all of them. */
  accountsRemoved?(app: string, accountId?: string): void;
  /** Absent on a team's place. */
  signedOut?: Pick<SignedOutApps, "removed" | "signingIn" | "makeRoom"> | null;
  connectionHealth: {
    added(kind: "app", slug: string, email: string | null): void;
    removed(kind: "app", slug: string): void;
  };
  connectCardSettle: {
    services(status: Awaited<ReturnType<typeof Composio.connectionStatus>>): void;
    card(slug: string, alias?: string): void;
  };
  connectorMessage(botId: string, threadId: string, messageId: string): Message | null;
  githubSignInCards: {
    route(
      action: string,
      method: string,
      ctx: { auth: RequestAuth; threadId: string; message: Message & { connector: ConnectorCardData } },
    ): Promise<CardReply>;
  };
  mcpSignInCards: {
    route(
      action: string,
      method: string,
      ctx: { auth: RequestAuth; req: IncomingMessage; threadId: string; message: Message & { connector: ConnectorCardData } },
    ): Promise<CardReply>;
  };
  maybeResumeConnectors(threadId: string, resumeKey: string): boolean;
  releaseCardNode(threadId: string, messageId: string, reason: string): void;
}

function changedByAnswer(cardWhenAsked: ConnectorCardData, now: ConnectorCardData | undefined, answer: Pick<ConnectorCardData, "status" | "error">): ConnectorCardData | null {
  if (!now || now.dismissed || now.superseded || now.alias !== cardWhenAsked.alias) return null;
  if (now.stopped && !cardWhenAsked.stopped) return null;
  const connectedMeanwhile = now.status === "connected" && cardWhenAsked.status !== "connected";
  if (connectedMeanwhile && answer.status !== "connected") return null;
  if (now.status === answer.status && now.error === answer.error) return null;
  return { ...now, status: answer.status, error: answer.error };
}

/** Security: whether whoever pressed Connect could press it now, as the request gate and the route would judge it. */
function pressStands(deps: Pick<ConnectorRouteDeps, "session" | "visibleFor" | "managedPolicy">, auth: RequestAuth, at: CardPlace, slug: string): boolean {
  let now = auth;
  if (auth.kind === "session") {
    const session = deps.session(auth.session.id);
    if (!session) return false;
    now = { ...auth, session, scopes: session.scopes };
  }
  if (!now.scopes.includes("admin") || deps.managedPolicy.appRefusal(slug)) return false;
  const visible = deps.visibleFor(now);
  return visible.bot(at.botId) && atLeast(visible.level(at.botId), "chat") && !visible.hides(at.threadId);
}

export function createConnectorRoutes(deps: ConnectorRouteDeps): RouteHandler {
  const {
    store,
    composio,
    settingsApps,
    managedPolicy,
    connectionHealth,
    connectCardSettle,
    connectorMessage,
    githubSignInCards,
    mcpSignInCards,
    maybeResumeConnectors,
    releaseCardNode,
  } = deps;
  const cardAt = (at: CardPlace) => connectorMessage(at.botId, at.threadId, at.messageId)?.connector;

  function settleCard(at: CardPlace, asked: ConnectorCardData, status: ConnectionStatusMap) {
    const service = status[asked.slug];
    // A different active account must never complete a second-account card; missing alias metadata stays pending.
    const account = asked.alias
      ? service?.accounts?.find((item) => item.alias?.trim().toLowerCase() === asked.alias!.toLowerCase())
      : undefined;
    const state = asked.alias ? {
      connected: /^active$/i.test(account?.status ?? ""),
      pending: /^(initiated|initializing|pending)$/i.test(account?.status ?? ""),
      status: account?.status ?? "not_connected",
    } : service;
    const failed = /failed|expired|revoked|error/i.test(state?.status ?? "");
    const now = cardAt(at);
    const next = changedByAnswer(asked, now, {
      status: state?.connected ? "connected" : failed ? "failed" : "authorizing",
      error: failed ? `Connection ${state?.status ?? "failed"}` : undefined,
    });
    if (next) store.patchMessage(at.threadId, at.messageId, { connector: next });
    if (state?.connected) {
      maybeResumeConnectors(at.threadId, asked.resumeKey);
      connectCardSettle.card(asked.slug, asked.alias);
    }
    return { state, now };
  }

  const watch = createConnectCardWatch<ConnectionStatusMap>({
    card: cardAt,
    read: (slugs) => composio.connectionStatus(deps.cfg(), slugs),
    settle: settleCard,
    ready: deps.mayCarryOn,
  });

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    const cfg = deps.cfg();

    if (method === "GET" && path === "/api/connectors/tools") {
      const availability = composio.connectorAvailability(cfg);
      const nativeTools = deps.nativeToolListing();
      if (availability !== "configured") {
        return json(res, 200, { configured: Object.keys(nativeTools).length > 0, services: nativeTools });
      }
      try {
        return json(res, 200, { configured: true, services: { ...await composio.listConnectorTools(cfg), ...nativeTools } });
      } catch (e) {
        return json(res, 502, { configured: true, services: {}, error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (method === "GET" && path === "/api/connectors") {
      const services = (url.searchParams.get("services") ?? "").split(",").filter(Boolean);
      const availability = composio.connectorAvailability(cfg);
      if (availability !== "configured") {
        return json(res, 200, {
          configured: false,
          credentialStore: availability === "unreadable" ? "unavailable" : "ok",
          services: {},
        });
      }
      const status = await composio.connectionStatus(cfg, services.length ? services : composio.CURATED_SLUGS);
      if (services.length) connectCardSettle.services(status); // Settings polls these after Connect: older open cards stop waiting.
      return json(res, 200, { configured: true, ...(settingsApps ? await settingsApps.status(auth, status) : { services: status }) });
    }

    let m = path.match(/^\/api\/connectors\/([\w-]+)\/authorize$/);
    if (m && method === "POST") {
      const body = await readBody(req);
      const refused = managedPolicy.appRefusal(m[1]!);
      if (refused) return json(res, 403, { error: refused, code: "managed_policy" });
      const own = await settingsApps?.authorize(auth, m[1]!, body.alias as string | undefined);
      if (own) return json(res, own.status, own.body);
      deps.signedOut?.signingIn(m[1]!);
      const started = await composio.authorizeService(cfg, m[1]!, body.alias as string | undefined);
      void deps.routineHolds()?.connections("added");
      connectionHealth.added("app", m[1]!, auth.kind === "session" ? auth.session.email ?? null : null);
      return json(res, 200, started);
    }

    m = path.match(/^\/api\/connectors\/([\w-]+)\/accounts\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/);
    if (m && method === "DELETE") {
      const own = await settingsApps?.remove(auth, m[1]!);
      if (own) return json(res, own.status, own.body);
      const removed = await composio.removeAccount(cfg, m[1]!, m[2]!);
      if (!deps.signedOut?.removed(m[1]!, m[2]!)) {
        deps.accountsRemoved?.(m[1]!, m[2]!);
        void deps.routineHolds()?.connections("removed");
      }
      return json(res, 200, removed);
    }

    m = path.match(/^\/api\/connectors\/([\w-]+)$/);
    if (m && method === "DELETE") {
      const own = await settingsApps?.remove(auth, m[1]!);
      if (own) return json(res, own.status, own.body);
      const removed = await composio.removeService(cfg, m[1]!);
      void deps.routineHolds()?.connections("removed");
      connectionHealth.removed("app", m[1]!);
      return json(res, 200, removed);
    }

    // The browser auth URL goes only to this local UI and is never stored in the transcript.
    m = path.match(/^\/api\/bots\/([\w-]+)\/connector-cards\/([\w-]+)\/(authorize|status|resume|dismiss)$/);
    if (m) {
      const body = method === "POST" ? await readBody(req) : {};
      const threadId = String(method === "GET" ? url.searchParams.get("threadId") ?? "" : body.threadId ?? "");
      const botId = m[1]!;
      const message = connectorMessage(botId, threadId, m[2]!);
      if (!message?.connector) return json(res, 404, { error: "no such connection request" });
      if (isGithubSignInCard(message)) {
        res.setHeader("Cache-Control", "no-store");
        const answer = await githubSignInCards.route(m[3]!, method, { auth, threadId, message });
        return json(res, answer.status, answer.body);
      }
      if (isMcpSignInCard(message)) {
        res.setHeader("Cache-Control", "no-store");
        const answer = await mcpSignInCards.route(m[3]!, method, { auth, req, threadId, message });
        return json(res, answer.status, answer.body);
      }
      const connector = message.connector;
      const at: CardPlace = { botId, threadId, messageId: message.id };
      // Members reach authorize for an MCP server's Sign in card; connecting an app stays an admin's.
      if (m[3] === "authorize" && !auth.scopes.includes("admin")) {
        return json(res, 403, userError("serverError.auth.lacksScope", { scope: "admin" }));
      }
      if (m[3] === "authorize" && method === "POST") {
        const refused = managedPolicy.appRefusal(connector.slug);
        if (refused) return json(res, 403, { error: refused, code: "managed_policy" });
        const alias = composio.normalizeAccountAlias(typeof body.alias === "string" ? body.alias : undefined) ?? connector.alias;
        const authorizing: ConnectorCardData = { ...connector, alias, status: "authorizing", error: undefined, dismissed: false };
        store.patchMessage(threadId, message.id, { connector: authorizing });
        const ownerChanges = composio.ownerChanges();
        try {
          if (connector.signedOut && await deps.signedOut?.makeRoom(authorizing) === false) {
            const { state } = settleCard(at, authorizing, await composio.connectionStatus(cfg, [connector.slug]));
            return json(res, 200, { connected: Boolean(state?.connected) });
          }
          deps.signedOut?.signingIn(connector.slug);
          const started = await composio.authorizeService(cfg, connector.slug, alias);
          // Read only now: starting a sign-in can give a project key its first Composio user.
          const owner = composio.connectionsOwner(cfg);
          watch.pressed(at, authorizing, () => composio.ownerChanges() === ownerChanges && composio.connectionsOwner(deps.cfg()) === owner && pressStands(deps, auth, at, connector.slug));
          void deps.routineHolds()?.connections("added");
          connectionHealth.added("app", connector.slug, auth.kind === "session" ? auth.session.email ?? null : null);
          return json(res, 200, started);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const failed = changedByAnswer(authorizing, cardAt(at), { status: "failed", error: detail.slice(0, 180) });
          if (failed) store.patchMessage(threadId, message.id, { connector: { ...failed, alias: connector.alias, dismissed: connector.dismissed } });
          throw error;
        }
      }
      if (m[3] === "status" && method === "GET") {
        watch.asked(at);
        const { state, now } = settleCard(at, connector, await composio.connectionStatus(cfg, [connector.slug]));
        if (now && now.alias !== connector.alias) return json(res, 200, { connected: now.status === "connected", pending: now.status === "authorizing", status: now.status });
        return json(res, 200, { connected: Boolean(state?.connected), pending: Boolean(state?.pending), status: state?.status });
      }
      if (m[3] === "resume" && method === "POST") {
        const resumed = maybeResumeConnectors(threadId, connector.resumeKey);
        return resumed
          ? json(res, 200, { resumed: true })
          : json(res, 409, { error: "finish connecting every requested app first" });
      }
      if (m[3] === "dismiss" && method === "POST") {
        store.patchMessage(threadId, message.id, { connector: { ...connector, dismissed: true } });
        releaseCardNode(threadId, message.id, "The connection request was dismissed");
        return json(res, 200, { dismissed: true });
      }
      return json(res, 405, { error: "method not allowed" });
    }

    return PASS;
  };
}
