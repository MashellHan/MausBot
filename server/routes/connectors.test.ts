import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Message } from "../store.ts";
import { createConnectorRoutes, type ConnectorRouteDeps } from "./connectors.ts";
import { PASS, type RouteContext } from "./table.ts";

function makeCardMessage(overrides: Partial<ConnectorCardData> = {}, id = "msg-1"): Message & { connector: ConnectorCardData } {
  return {
    id,
    role: "bot",
    kind: "connector",
    at: 1_000,
    connector: {
      slug: "gmail",
      label: "Gmail",
      status: "required",
      resumeKey: "resume-1",
      ...overrides,
    },
  } as Message & { connector: ConnectorCardData };
}

function setup(overrides: {
  composio?: Partial<ConnectorRouteDeps["composio"]>;
  settingsApps?: ConnectorRouteDeps["settingsApps"];
  nativeToolListing?: () => Record<string, unknown>;
  appRefusal?: (slug: string) => string | null;
  connectorMessage?: ConnectorRouteDeps["connectorMessage"];
  maybeResumeConnectors?: ConnectorRouteDeps["maybeResumeConnectors"];
} = {}) {
  const patchMessage = vi.fn();
  const connections = vi.fn();
  const added = vi.fn();
  const removed = vi.fn();
  const settleServices = vi.fn();
  const settleCard = vi.fn();
  const githubRoute = vi.fn(async () => ({ status: 200, body: { provider: "github" } }));
  const mcpRoute = vi.fn(async () => ({ status: 200, body: { provider: "mcp" } }));
  const releaseCardNode = vi.fn();
  const maybeResumeConnectors = vi.fn(overrides.maybeResumeConnectors ?? (() => true));
  const composio: ConnectorRouteDeps["composio"] = {
    CURATED_SLUGS: ["gmail", "slack"],
    connectorAvailability: vi.fn(() => "configured" as const),
    listConnectorTools: vi.fn(async () => ({ gmail: { tools: ["send_email"] } }) as never),
    connectionStatus: vi.fn(async () => ({
      gmail: { connected: true, pending: false, status: "ACTIVE", accounts: [{ alias: "work", status: "ACTIVE" }] },
    }) as never),
    authorizeService: vi.fn(async () => ({ url: "https://auth.example/start" }) as never),
    removeAccount: vi.fn(async () => ({ ok: true }) as never),
    removeService: vi.fn(async () => ({ ok: true }) as never),
    normalizeAccountAlias: vi.fn((alias?: string | null) => alias?.trim() || undefined),
    ...overrides.composio,
  };

  const handler = createConnectorRoutes({
    cfg: () => ({}),
    store: { patchMessage },
    composio,
    ...(overrides.settingsApps ? { settingsApps: overrides.settingsApps } : {}),
    nativeToolListing: overrides.nativeToolListing ?? (() => ({ email: { tools: ["read_mail"] } })),
    managedPolicy: { appRefusal: vi.fn(overrides.appRefusal ?? (() => null)) },
    routineHolds: () => ({ connections }),
    connectionHealth: { added, removed },
    connectCardSettle: { services: settleServices, card: settleCard },
    connectorMessage: vi.fn(overrides.connectorMessage ?? (() => makeCardMessage())),
    githubSignInCards: { route: githubRoute },
    mcpSignInCards: { route: mcpRoute },
    maybeResumeConnectors,
    releaseCardNode,
  });

  const call = async (
    method: string,
    rawPath: string,
    options: { body?: Record<string, unknown>; auth?: RequestAuth } = {},
  ) => {
    const url = new URL(rawPath, "http://127.0.0.1");
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; } } as unknown as ServerResponse;
    const json = vi.fn();
    const auth: RequestAuth = options.auth ?? {
      kind: "session",
      via: "cookie",
      scopes: ["admin"],
      session: { id: "s1", email: "owner@example.com" } as never,
    };
    const out = await handler({
      req: {} as IncomingMessage,
      res,
      url,
      path: url.pathname,
      method,
      auth,
      json,
      readBody: vi.fn(async () => options.body ?? {}),
    } as unknown as RouteContext);
    return {
      out,
      headers,
      answer: json.mock.calls[0] as [unknown, number, Record<string, unknown>] | undefined,
    };
  };

  return {
    composio,
    patchMessage,
    connections,
    added,
    removed,
    settleServices,
    settleCard,
    githubRoute,
    mcpRoute,
    maybeResumeConnectors,
    releaseCardNode,
    call,
  };
}

describe("createConnectorRoutes", () => {
  it("lists connector tools merged with native tools, handles unconfigured fallback, and surfaces 502 on upstream failure", async () => {
    const { call, composio } = setup();
    const ok = await call("GET", "/api/connectors/tools");
    expect(ok.answer?.[1]).toBe(200);
    expect(ok.answer?.[2]).toEqual({
      configured: true,
      services: { gmail: { tools: ["send_email"] }, email: { tools: ["read_mail"] } },
    });

    const unconfigured = setup({
      composio: { connectorAvailability: () => "unconfigured" },
      nativeToolListing: () => ({}),
    });
    expect((await unconfigured.call("GET", "/api/connectors/tools")).answer?.slice(1)).toEqual([
      200,
      { configured: false, services: {} },
    ]);

    vi.mocked(composio.listConnectorTools).mockRejectedValueOnce(new Error("upstream timeout"));
    expect((await call("GET", "/api/connectors/tools")).answer?.slice(1)).toEqual([
      502,
      { configured: true, services: {}, error: "upstream timeout" },
    ]);
  });

  it("returns connector statuses, settles open cards when services query is present, and handles unconfigured/unreadable states", async () => {
    const { call, composio, settleServices } = setup();
    const all = await call("GET", "/api/connectors");
    expect(all.answer?.[1]).toBe(200);
    expect(composio.connectionStatus).toHaveBeenCalledWith({}, ["gmail", "slack"]);
    expect(settleServices).not.toHaveBeenCalled();

    const filtered = await call("GET", "/api/connectors?services=gmail,notion");
    expect(filtered.answer?.[1]).toBe(200);
    expect(composio.connectionStatus).toHaveBeenLastCalledWith({}, ["gmail", "notion"]);
    expect(settleServices).toHaveBeenCalledTimes(1);

    const unreadable = setup({ composio: { connectorAvailability: () => "unreadable" } });
    expect((await unreadable.call("GET", "/api/connectors")).answer?.slice(1)).toEqual([
      200,
      { configured: false, credentialStore: "unavailable", services: {} },
    ]);
  });

  it("authorizes and removes services/accounts while enforcing managed policy and notifying routineHolds + connectionHealth", async () => {
    const { call, composio, connections, added, removed } = setup();

    const authRes = await call("POST", "/api/connectors/gmail/authorize", { body: { alias: "work" } });
    expect(authRes.answer?.slice(1)).toEqual([200, { url: "https://auth.example/start" }]);
    expect(composio.authorizeService).toHaveBeenCalledWith({}, "gmail", "work");
    expect(connections).toHaveBeenCalledWith("added");
    expect(added).toHaveBeenCalledWith("app", "gmail", "owner@example.com");

    const delAccount = await call("DELETE", "/api/connectors/gmail/accounts/acc_1");
    expect(delAccount.answer?.slice(1)).toEqual([200, { ok: true }]);
    expect(composio.removeAccount).toHaveBeenCalledWith({}, "gmail", "acc_1");
    expect(connections).toHaveBeenCalledWith("removed");

    const delService = await call("DELETE", "/api/connectors/gmail");
    expect(delService.answer?.slice(1)).toEqual([200, { ok: true }]);
    expect(composio.removeService).toHaveBeenCalledWith({}, "gmail");
    expect(removed).toHaveBeenCalledWith("app", "gmail");

    const refused = setup({ appRefusal: () => "Blocked by policy" });
    expect((await refused.call("POST", "/api/connectors/gmail/authorize")).answer?.slice(1)).toEqual([
      403,
      { error: "Blocked by policy", code: "managed_policy" },
    ]);
  });

  it("delegates status, authorize, and remove to settingsApps when provided", async () => {
    const status = vi.fn(async () => ({ services: { gmail: { connected: true, pending: false, status: "ACTIVE", accounts: [], own: true as const } }, ownApps: true as const }));
    const authorize = vi.fn(async () => ({ status: 200, body: { url: "https://own.example/auth" } }));
    const remove = vi.fn(async () => ({ status: 200, body: { ok: true, own: true } }));
    const { call, composio } = setup({ settingsApps: { status, authorize, remove } });

    expect((await call("GET", "/api/connectors")).answer?.slice(1)).toEqual([
      200,
      { configured: true, services: { gmail: { connected: true, pending: false, status: "ACTIVE", accounts: [], own: true } }, ownApps: true },
    ]);
    expect(status).toHaveBeenCalledTimes(1);

    expect((await call("POST", "/api/connectors/gmail/authorize", { body: { alias: "me" } })).answer?.slice(1)).toEqual([
      200,
      { url: "https://own.example/auth" },
    ]);
    expect(composio.authorizeService).not.toHaveBeenCalled();

    expect((await call("DELETE", "/api/connectors/gmail/accounts/acc_1")).answer?.slice(1)).toEqual([200, { ok: true, own: true }]);
    expect((await call("DELETE", "/api/connectors/gmail")).answer?.slice(1)).toEqual([200, { ok: true, own: true }]);
    expect(composio.removeAccount).not.toHaveBeenCalled();
    expect(composio.removeService).not.toHaveBeenCalled();
  });

  it("routes github and mcp sign-in cards with Cache-Control: no-store and handles 404 for missing cards", async () => {
    const missing = setup({ connectorMessage: () => null });
    expect((await missing.call("POST", "/api/bots/bot-1/connector-cards/missing/authorize", { body: { threadId: "t1" } })).answer?.slice(1)).toEqual([
      404,
      { error: "no such connection request" },
    ]);

    const gh = setup({ connectorMessage: () => makeCardMessage({ source: "github" }) });
    const ghRes = await gh.call("POST", "/api/bots/bot-1/connector-cards/msg-1/authorize", { body: { threadId: "t1" } });
    expect(ghRes.headers["cache-control"]).toBe("no-store");
    expect(ghRes.answer?.slice(1)).toEqual([200, { provider: "github" }]);
    expect(gh.githubRoute).toHaveBeenCalledTimes(1);

    const mcp = setup({ connectorMessage: () => makeCardMessage({ source: "mcp" }) });
    const mcpRes = await mcp.call("GET", "/api/bots/bot-1/connector-cards/msg-1/status?threadId=t1");
    expect(mcpRes.headers["cache-control"]).toBe("no-store");
    expect(mcpRes.answer?.slice(1)).toEqual([200, { provider: "mcp" }]);
    expect(mcp.mcpRoute).toHaveBeenCalledTimes(1);
  });

  it("handles app connector-card authorize, alias-scoped status, resume, dismiss, and admin/method guards", async () => {
    const { call, composio, patchMessage, maybeResumeConnectors, settleCard, releaseCardNode } = setup({
      connectorMessage: () => makeCardMessage({ alias: "work" }),
    });

    // Non-admin member cannot authorize an app card.
    const forbidden = await call("POST", "/api/bots/bot-1/connector-cards/msg-1/authorize", {
      body: { threadId: "t1" },
      auth: { kind: "session", via: "cookie", scopes: ["client"], session: { id: "m1" } as never },
    });
    expect(forbidden.answer?.[1]).toBe(403);

    // Authorize transitions card to authorizing and persists failed status on throw.
    const okAuth = await call("POST", "/api/bots/bot-1/connector-cards/msg-1/authorize", { body: { threadId: "t1", alias: "work" } });
    expect(okAuth.answer?.slice(1)).toEqual([200, { url: "https://auth.example/start" }]);
    expect(patchMessage).toHaveBeenCalledWith("t1", "msg-1", {
      connector: expect.objectContaining({ alias: "work", status: "authorizing", dismissed: false }),
    });

    vi.mocked(composio.authorizeService).mockRejectedValueOnce(new Error("OAuth exploded"));
    await expect(call("POST", "/api/bots/bot-1/connector-cards/msg-1/authorize", { body: { threadId: "t1" } })).rejects.toThrow("OAuth exploded");
    expect(patchMessage).toHaveBeenLastCalledWith("t1", "msg-1", {
      connector: expect.objectContaining({ status: "failed", error: "OAuth exploded" }),
    });

    // Status matches alias-specific account, patches connected, resumes, and settles card.
    const statusRes = await call("GET", "/api/bots/bot-1/connector-cards/msg-1/status?threadId=t1");
    expect(statusRes.answer?.slice(1)).toEqual([200, { connected: true, pending: false, status: "ACTIVE" }]);
    expect(maybeResumeConnectors).toHaveBeenCalledWith("t1", "resume-1");
    expect(settleCard).toHaveBeenCalledWith("gmail", "work");

    // Resume returns 200 when ready, 409 when pending apps remain.
    expect((await call("POST", "/api/bots/bot-1/connector-cards/msg-1/resume", { body: { threadId: "t1" } })).answer?.slice(1)).toEqual([
      200,
      { resumed: true },
    ]);
    maybeResumeConnectors.mockReturnValueOnce(false);
    expect((await call("POST", "/api/bots/bot-1/connector-cards/msg-1/resume", { body: { threadId: "t1" } })).answer?.[1]).toBe(409);

    // Dismiss patches dismissed=true and releases the parked coordinator card node.
    expect((await call("POST", "/api/bots/bot-1/connector-cards/msg-1/dismiss", { body: { threadId: "t1" } })).answer?.slice(1)).toEqual([
      200,
      { dismissed: true },
    ]);
    expect(releaseCardNode).toHaveBeenCalledWith("t1", "msg-1", "The connection request was dismissed");

    // Wrong HTTP method returns 405.
    expect((await call("GET", "/api/bots/bot-1/connector-cards/msg-1/dismiss?threadId=t1")).answer?.[1]).toBe(405);
  });

  it("declines unrelated routes with PASS", async () => {
    const { call } = setup();
    for (const [method, path] of [
      ["GET", "/api/connectors/catalog"],
      ["GET", "/api/connectors/connected"],
      ["POST", "/api/connectors"],
      ["GET", "/api/bots/bot-1/computer"],
    ] as const) {
      expect((await call(method, path)).out).toBe(PASS);
    }
  });
});
