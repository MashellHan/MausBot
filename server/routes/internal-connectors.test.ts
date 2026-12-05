import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { createDraftGuard } from "../email-draft-card.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, Message } from "../store.ts";
import {
  createInternalConnectorsRoutes,
  type InternalConnectorsCapability,
  type InternalConnectorsComposio,
  type InternalConnectorsRoutesDeps,
} from "./internal-connectors.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const makeBot = (id: string, extra: Partial<BotRecord> = {}): BotRecord => ({
  id,
  threadId: `${id}-thread`,
  name: "Scout",
  title: "",
  description: "",
  soul: "",
  notifications: true,
  color: "teal",
  unread: false,
  createdAt: 1,
  resumeCursors: {},
  modelSelection: { instanceId: "claude", model: "sonnet" },
  ...extra,
});

const emptyCfg = {} as AppConfig;

interface ServeOptions {
  capability?: Partial<InternalConnectorsCapability>;
  bot?: InternalConnectorsRoutesDeps["bot"];
  sendsFreely?: () => boolean;
  linkHeld?: (threadId: string) => boolean;
  refusesProactiveConnectorCall?: InternalConnectorsRoutesDeps["refusesProactiveConnectorCall"];
  confinesProactive?: InternalConnectorsRoutesDeps["confinesProactive"];
  managedAppsCallRefusal?: InternalConnectorsRoutesDeps["managedAppsCallRefusal"];
  relayActor?: InternalConnectorsRoutesDeps["teamConnections"]["relayActor"];
  callRefusal?: InternalConnectorsRoutesDeps["teamConnections"]["callRefusal"];
  hold?: InternalConnectorsRoutesDeps["outboundHold"]["hold"];
  beforeDispatch?: InternalConnectorsRoutesDeps["outboundHold"]["beforeDispatch"];
  requestCard?: InternalConnectorsRoutesDeps["connectorCardRequests"]["request"];
  configured?: InternalConnectorsComposio["configured"];
  connectedServiceSlugs?: InternalConnectorsComposio["connectedServiceSlugs"];
  connectedServices?: InternalConnectorsComposio["connectedServices"];
  relayMcp?: InternalConnectorsComposio["relayMcp"];
  prepareConnectorFiles?: NonNullable<InternalConnectorsRoutesDeps["prepareConnectorFiles"]>;
  requireActive?: () => void;
  isActive?: () => boolean;
}

async function serve(options: ServeOptions = {}) {
  const scout = makeBot("scout");
  const capability: InternalConnectorsCapability = {
    botId: "scout",
    threadId: "scout-thread",
    generation: "gen-1",
    ...options.capability,
  };
  let bodyReader: (() => Promise<unknown>) | undefined;
  const requireActive = vi.fn<() => void>(options.requireActive ?? (() => undefined));
  const isActive = vi.fn<() => boolean>(options.isActive ?? (() => true));
  const appendDecision = vi.fn<NonNullable<InternalConnectorsRoutesDeps["appendDecision"]>>();
  const appCall = vi.fn<InternalConnectorsRoutesDeps["connectionHealth"]["appCall"]>();
  const showDraftAnswer = vi.fn<NonNullable<InternalConnectorsRoutesDeps["showDraftAnswer"]>>();
  const hold = vi.fn<InternalConnectorsRoutesDeps["outboundHold"]["hold"]>(options.hold ?? (async () => ({ ok: true as const, approved: false })));
  const beforeDispatch = vi.fn<InternalConnectorsRoutesDeps["outboundHold"]["beforeDispatch"]>(options.beforeDispatch ?? (() => undefined));
  const requestCard = vi.fn<InternalConnectorsRoutesDeps["connectorCardRequests"]["request"]>(options.requestCard ?? (async () => ({
    status: 200 as const,
    body: { messageIds: ["msg-1"] },
  })));
  const configured = vi.fn<InternalConnectorsComposio["configured"]>(options.configured ?? (() => true));
  const connectedServiceSlugs = vi.fn<InternalConnectorsComposio["connectedServiceSlugs"]>(options.connectedServiceSlugs ?? (async () => ["gmail", "slack"]));
  const connectedServices = vi.fn<InternalConnectorsComposio["connectedServices"]>(options.connectedServices ?? (async () => ({})));
  const defaultRelayMcp: InternalConnectorsComposio["relayMcp"] = async (_cfg, payload, _sessionId, beforeSend) => {
    const next = await beforeSend?.();
    const sent = next !== undefined ? next : payload;
    return {
      status: 200,
      contentType: "application/json",
      transportSessionId: "sess-up-1",
      bytes: new TextEncoder().encode(JSON.stringify({
        jsonrpc: "2.0",
        id: (sent as { id?: unknown })?.id ?? null,
        result: { content: [{ type: "text", text: "ok" }], echoed: sent },
      })),
    };
  };
  const relayMcp = vi.fn<InternalConnectorsComposio["relayMcp"]>(options.relayMcp ?? defaultRelayMcp);
  const relayActor = vi.fn<InternalConnectorsRoutesDeps["teamConnections"]["relayActor"]>(options.relayActor ?? (() => ({})));
  const callRefusal = vi.fn<InternalConnectorsRoutesDeps["teamConnections"]["callRefusal"]>(options.callRefusal ?? (async () => null));
  const via = vi.fn<InternalConnectorsRoutesDeps["teamConnections"]["via"]>(() => [emptyCfg, undefined]);
  const messages: Message[] = [];
  const draftStore: InternalConnectorsRoutesDeps["draftStore"] = {
    messagesFor: () => messages,
    appendMessage: (_threadId, message) => {
      const created = { id: `m-${messages.length + 1}`, at: 1, ...message } as Message;
      messages.push(created);
      return created;
    },
    patchMessage: () => null,
  };

  const deps: InternalConnectorsRoutesDeps = {
    capability,
    readBody: async () => (bodyReader ? bodyReader() : {}),
    requireActive,
    isActive,
    cfg: () => emptyCfg,
    dataDir: "/tmp/omb-data",
    attachmentsDir: "/tmp/omb-attachments",
    appDataDirs: ["/tmp/omb-data"],
    guestRoot: "/home/cua/workspace",
    bot: options.bot ?? ((id) => (id === "scout" ? scout : null)),
    draftStore,
    messageFileRoots: () => ["/tmp/omb-workspace"],
    localVmTarget: () => undefined,
    sendsFreely: options.sendsFreely ?? (() => false),
    linkHeld: options.linkHeld ?? (() => false),
    refusesProactiveConnectorCall: options.refusesProactiveConnectorCall ?? (() => false),
    confinesProactive: options.confinesProactive ?? (() => false),
    managedAppsCallRefusal: options.managedAppsCallRefusal ?? (() => undefined),
    teamConnections: {
      relayActor,
      via,
      callRefusal,
    },
    outboundHold: {
      hold,
      beforeDispatch,
    },
    draftGuard: createDraftGuard(),
    connectionHealth: {
      appCall,
    },
    connectorCardRequests: {
      request: requestCard,
    },
    conversationLanguage: () => "en",
    composio: {
      configured,
      connectedServiceSlugs,
      connectedServices,
      relayMcp,
    },
    appendDecision,
    showDraftAnswer,
    ...(options.prepareConnectorFiles ? { prepareConnectorFiles: options.prepareConnectorFiles } : {}),
  };

  const routes = [createInternalConnectorsRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
    bodyReader = () => readBody(req);
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) {
      json(res, 404, { pass: true });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      headers: response.headers,
      body: await response.json() as Record<string, unknown>,
    };
  };

  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    return {
      status: response.status,
      body: await response.json() as Record<string, unknown>,
    };
  };

  return {
    post,
    get,
    capability,
    requireActive,
    isActive,
    appendDecision,
    appCall,
    showDraftAnswer,
    hold,
    beforeDispatch,
    requestCard,
    configured,
    connectedServiceSlugs,
    connectedServices,
    relayMcp,
    relayActor,
    callRefusal,
  };
}

describe("createInternalConnectorsRoutes", () => {
  it("returns PASS for unrelated paths and methods", async () => {
    const { get, post } = await serve();
    expect(await get("/api/internal/connectors/mcp")).toEqual({ status: 404, body: { pass: true } });
    const other = await post("/api/internal/other", {});
    expect({ status: other.status, body: other.body }).toEqual({ status: 404, body: { pass: true } });
  });

  describe("POST /api/internal/connectors/request", () => {
    it("delegates to connectorCardRequests with capability, body, and requireActive", async () => {
      const { post, requestCard, capability, requireActive } = await serve({
        requestCard: async () => ({ status: 200, body: { messageIds: ["card-9"], nothingToSignIn: true } }),
      });

      const response = await post("/api/internal/connectors/request", {
        botId: "scout",
        threadId: "scout-thread",
        resumeKey: "resume_1234",
        slugs: ["gmail"],
      });

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ messageIds: ["card-9"], nothingToSignIn: true });
      expect(requestCard).toHaveBeenCalledWith(
        capability,
        { botId: "scout", threadId: "scout-thread", resumeKey: "resume_1234", slugs: ["gmail"] },
        requireActive,
      );
    });
  });

  describe("POST /api/internal/connectors/mcp", () => {
    it("returns 403 when sender is missing, composio is disabled, or composio is not configured", async () => {
      const missingBot = await serve({ bot: () => null });
      expect((await missingBot.post("/api/internal/connectors/mcp", { jsonrpc: "2.0", id: 1 })).status).toBe(403);

      const disabledBot = await serve({ bot: () => makeBot("scout", { composio: false }) });
      const disabledRes = await disabledBot.post("/api/internal/connectors/mcp", { jsonrpc: "2.0", id: 1 });
      expect(disabledRes.status).toBe(403);
      expect(disabledRes.body).toEqual({ error: "connected apps are not enabled for this bot" });

      const unconfigured = await serve({ configured: () => false });
      expect((await unconfigured.post("/api/internal/connectors/mcp", { jsonrpc: "2.0", id: 1 })).status).toBe(403);
    });

    it("returns JSON-RPC error when teamConnections.relayActor refuses the turn", async () => {
      const { post, relayMcp } = await serve({
        relayActor: () => ({ refusal: "This turn no longer acts for Ada." }),
      });

      const res = await post("/api/internal/connectors/mcp", { jsonrpc: "2.0", id: 7, method: "tools/list" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: { content: [{ type: "text", text: "This turn no longer acts for Ada." }], isError: true },
      });
      expect(relayMcp).not.toHaveBeenCalled();
    });

    it("denies unrecognized tools/call frames when connectorTools grants are configured", async () => {
      const { post, appendDecision, relayMcp } = await serve({
        bot: () => makeBot("scout", { connectorTools: { gmail: { tools: ["GMAIL_LIST_MESSAGES"] } } }),
      });

      const res = await post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: "u1",
        method: "tools/call",
        params: {},
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: "u1",
        result: { isError: true },
      });
      expect(appendDecision).toHaveBeenCalledWith("/tmp/omb-data", expect.objectContaining({
        threadId: "scout-thread",
        botId: "scout",
        botName: "Scout",
        tool: "tools/call",
        decision: "auto-denied",
        source: "connector-scope",
        rule: "connectorTools",
      }));
      expect(relayMcp).not.toHaveBeenCalled();
    });

    it("returns 403 when connected apps are disabled while fetching connectedServiceSlugs", async () => {
      let calls = 0;
      const { post, relayMcp } = await serve({
        bot: () => {
          calls += 1;
          return calls === 1 ? makeBot("scout") : makeBot("scout", { composio: false });
        },
      });

      const res = await post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "GMAIL_LIST_MESSAGES", arguments: {} },
      });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "connected apps are no longer enabled for this bot" });
      expect(relayMcp).not.toHaveBeenCalled();
    });

    it("denies tools outside connectorTools grants and logs each denial", async () => {
      const { post, appendDecision, relayMcp } = await serve({
        bot: () => makeBot("scout", { connectorTools: { gmail: { tools: ["GMAIL_LIST_MESSAGES"] } } }),
      });

      const res = await post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 3,
        result: { isError: true },
      });
      expect(appendDecision).toHaveBeenCalledWith("/tmp/omb-data", expect.objectContaining({
        tool: "GMAIL_SEND_EMAIL",
        summary: "tool is not in this service's grant",
        decision: "auto-denied",
        source: "connector-scope",
        rule: "connectorTools.gmail",
      }));
      expect(relayMcp).not.toHaveBeenCalled();
    });

    it("refuses calls blocked by proactive fence, managed policy, link limits, or read-only scopes", async () => {
      const proactiveBlocked = await serve({ refusesProactiveConnectorCall: () => true });
      const proactiveRes = await proactiveBlocked.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });
      expect(proactiveRes.status).toBe(200);
      expect(proactiveRes.body).toMatchObject({ jsonrpc: "2.0", id: 10, result: { isError: true } });
      expect(proactiveBlocked.relayMcp).not.toHaveBeenCalled();

      const policyBlocked = await serve({ managedAppsCallRefusal: () => "Blocked by policy." });
      const policyRes = await policyBlocked.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "GMAIL_LIST_MESSAGES", arguments: {} },
      });
      expect(policyRes.body).toEqual({
        jsonrpc: "2.0",
        id: 11,
        result: { content: [{ type: "text", text: "Blocked by policy." }], isError: true },
      });
      expect(policyBlocked.relayMcp).not.toHaveBeenCalled();

      const linkBlocked = await serve({ linkHeld: () => true });
      const linkRes = await linkBlocked.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });
      expect(linkRes.body).toMatchObject({ jsonrpc: "2.0", id: 12, result: { isError: true } });
      expect(linkBlocked.relayMcp).not.toHaveBeenCalled();

      const scopeBlocked = await serve({
        bot: () => makeBot("scout", { connectorScopes: { apps: { gmail: "read" } } }),
      });
      const scopeRes = await scopeBlocked.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });
      expect(scopeRes.body).toMatchObject({ jsonrpc: "2.0", id: 13, result: { isError: true } });
      expect(scopeBlocked.appendDecision).toHaveBeenCalledWith("/tmp/omb-data", expect.objectContaining({
        tool: "GMAIL_SEND_EMAIL",
        decision: "auto-denied",
        source: "connector-scope",
        rule: "scope:gmail:write",
      }));
      expect(scopeBlocked.relayMcp).not.toHaveBeenCalled();
    });

    it("refuses outbound calls rejected by outboundHold.hold or outboundHold.beforeDispatch", async () => {
      const deniedHold = await serve({
        hold: async () => ({ ok: false, text: "User declined outbound send." }),
      });
      const deniedRes = await deniedHold.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.com" } },
      });
      expect(deniedRes.body).toEqual({
        jsonrpc: "2.0",
        id: 20,
        result: { content: [{ type: "text", text: "User declined outbound send." }], isError: true },
      });
      expect(deniedHold.hold).toHaveBeenCalledTimes(1);
      expect(deniedHold.relayMcp).not.toHaveBeenCalled();

      const changedPolicy = await serve({
        hold: async () => ({ ok: true, approved: false }),
        beforeDispatch: () => {
          throw new Error("The outbound policy changed.");
        },
      });
      const changedRes = await changedPolicy.post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.com" } },
      });
      expect(changedRes.body).toEqual({
        jsonrpc: "2.0",
        id: 21,
        result: { content: [{ type: "text", text: "The outbound policy changed." }], isError: true },
      });
      expect(changedPolicy.beforeDispatch).toHaveBeenCalledTimes(1);
    });

    it("relays allowed tool calls, forwards mcp-session-id, records health and draft answers, and applies file uploads", async () => {
      const upload = vi.fn(async () => ({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "GMAIL_LIST_MESSAGES", arguments: { staged: true } },
      }));
      const { post, appendDecision, relayMcp, showDraftAnswer, appCall, requireActive } = await serve({
        capability: { connectorsFor: "person-ada" },
        prepareConnectorFiles: async () => ({
          files: [],
          upload,
          cardCalls: <T extends { arguments?: unknown }>(calls: T[]) => calls,
        }),
      });

      const res = await post(
        "/api/internal/connectors/mcp",
        {
          jsonrpc: "2.0",
          id: 30,
          method: "tools/call",
          params: { name: "GMAIL_LIST_MESSAGES", arguments: {} },
        },
        { "mcp-session-id": "client-sess-1" },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("mcp-session-id")).toBe("sess-up-1");
      expect(res.body).toMatchObject({
        jsonrpc: "2.0",
        id: 30,
        result: {
          echoed: {
            params: { name: "GMAIL_LIST_MESSAGES", arguments: { staged: true } },
          },
        },
      });
      expect(upload).toHaveBeenCalledTimes(1);
      expect(requireActive).toHaveBeenCalledTimes(3);
      expect(relayMcp).toHaveBeenCalledWith(
        emptyCfg,
        expect.objectContaining({ id: 30, method: "tools/call" }),
        "client-sess-1",
        expect.any(Function),
        undefined,
        undefined,
      );
      expect(appendDecision).toHaveBeenCalledWith("/tmp/omb-data", expect.objectContaining({
        tool: "GMAIL_LIST_MESSAGES",
        decision: "auto-approved",
        source: "connector-scope",
      }));
      expect(showDraftAnswer).toHaveBeenCalledTimes(1);
      expect(appCall).toHaveBeenCalledWith(expect.objectContaining({
        person: "person-ada",
        slugs: ["GMAIL_LIST_MESSAGES"],
        status: 200,
        contentType: "application/json",
      }));
    });

    it("refuses dispatch when bot permissions change before beforeSend runs", async () => {
      let reads = 0;
      const { post } = await serve({
        bot: () => {
          reads += 1;
          // 1: initial check, 2: after connectedServiceSlugs, 3: inside beforeSend
          return reads < 3
            ? makeBot("scout", { connectorScopes: { apps: { gmail: "write" } } })
            : makeBot("scout", { connectorScopes: { apps: { gmail: "read" } } });
        },
      });

      const res = await post("/api/internal/connectors/mcp", {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: { recipient_email: "a@example.com" } },
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        jsonrpc: "2.0",
        id: 40,
        result: {
          content: [{ type: "text", text: "This bot's connected-app permissions changed. The call was not run." }],
          isError: true,
        },
      });
    });
  });
});
