import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { WireMessage } from "../../shared/wire.ts";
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
  signedOut?: ConnectorRouteDeps["signedOut"];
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
    connectionsOwner: vi.fn(() => "owner-1"),
    ownerChanges: vi.fn(() => 0),
    ...overrides.composio,
  };

  const accountsRemoved = vi.fn();
  const handler = createConnectorRoutes({
    cfg: () => ({}),
    store: { patchMessage },
    composio,
    ...(overrides.settingsApps ? { settingsApps: overrides.settingsApps } : {}),
    nativeToolListing: overrides.nativeToolListing ?? (() => ({ email: { tools: ["read_mail"] } })),
    managedPolicy: { appRefusal: vi.fn(overrides.appRefusal ?? (() => null)) },
    routineHolds: () => ({ connections }),
    accountsRemoved,
    ...(overrides.signedOut ? { signedOut: overrides.signedOut } : {}),
    session: () => ({ id: "s1", scopes: ["admin"] } as never),
    visibleFor: () => ({ bot: () => true, level: () => "chat", hides: () => false }),
    mayCarryOn: () => false,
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
    accountsRemoved,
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

function cardSetup(connector: Partial<ConnectorCardData> = {}, signedOut?: ConnectorRouteDeps["signedOut"]) {
  let card: ConnectorCardData | null = { slug: "gmail", label: "Gmail", description: "", status: "authorizing", resumeKey: "request-1", ...connector };
  const asked: Array<{ answer(status: string, accounts?: unknown[]): void; refuse(): void }> = [];
  const composioAnswer = () => new Promise<any>((resolve, reject) => {
    asked.push({ answer: (status, accounts) => resolve({ gmail: { connected: status === "ACTIVE", pending: status === "INITIATED", status, accounts } }), refuse: () => reject(new Error("refused")) });
  });
  const change = (patch: Partial<ConnectorCardData>) => { card = { ...card!, ...patch }; };
  const patchMessage = vi.fn((_thread: string, _id: string, patch: Partial<WireMessage>) => { card = patch.connector!; });
  const settled = vi.fn();
  const cardAuth = { kind: "session", session: { id: "s1", email: "ada@acme.test" }, scopes: ["admin"] } as unknown as RequestAuth;
  const route = createConnectorRoutes({
    cfg: () => ({}),
    managedPolicy: { appRefusal: () => null },
    routineHolds: () => ({ connections: () => {} }),
    connectionHealth: { added: () => {}, removed: () => {} },
    composio: { connectionStatus: composioAnswer, authorizeService: composioAnswer, normalizeAccountAlias: (alias?: string) => alias, connectionsOwner: () => "ada", ownerChanges: () => 0 },
    session: () => ({ id: "s1", scopes: ["admin"] }),
    visibleFor: () => ({ bot: () => true, level: () => "chat", hides: () => false }),
    mayCarryOn: () => false, signedOut,
    connectorMessage: () => card && { id: "card-1", kind: "connector", connector: card } as WireMessage,
    store: { patchMessage }, connectCardSettle: { card: settled, services: () => {} },
    maybeResumeConnectors: () => { if (card?.status === "connected" && !card.dismissed && !card.stopped) change({ resumed: true }); return true; },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, action: string, body = {}) => {
    const path = `/api/bots/iris/connector-cards/card-1/${action}`;
    const json = vi.fn();
    await route({ req: {} as IncomingMessage, res: {} as ServerResponse, path, method, auth: cardAuth, json, readBody: async () => ({ threadId: "t1", ...body }), url: new URL(`http://localhost${path}?threadId=t1`) } as unknown as RouteContext);
    return json.mock.calls[0]?.[2];
  };
  return { asked, call, card: () => card, settled };
}

it("keeps what rests on a signed-out account when it is removed: the person may be signing in again", async () => {
  const signingIn = vi.fn();
  const { call, accountsRemoved, connections } = setup({
    signedOut: { removed: (_app, id) => id === "ca_1", signingIn, makeRoom: async () => true },
  });
  await call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  expect(accountsRemoved).not.toHaveBeenCalled();
  expect(connections).not.toHaveBeenCalled();
  await call("DELETE", "/api/connectors/gmail/accounts/ca_2");
  expect(accountsRemoved.mock.calls).toEqual([["gmail", "ca_2"]]);
  expect(connections.mock.calls).toEqual([["removed"]]);
});

it("tells that a sign-in to an app began, and nothing of a person's own", async () => {
  const signingIn = vi.fn();
  const team = setup({ signedOut: { removed: (_app, id) => id === "ca_1", signingIn, makeRoom: async () => true } });
  const ownSigningIn = vi.fn();
  const own = setup({
    settingsApps: { status: vi.fn(), authorize: vi.fn(async () => ({ status: 200, body: {} })), remove: vi.fn(async () => ({ status: 200, body: {} })) },
    signedOut: { removed: () => false, signingIn: ownSigningIn, makeRoom: async () => true },
  });
  await team.call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  expect(signingIn).not.toHaveBeenCalled();
  await team.call("POST", "/api/connectors/gmail/authorize");
  expect(signingIn.mock.calls).toEqual([["gmail"]]);
  await own.call("POST", "/api/connectors/gmail/authorize");
  expect(ownSigningIn).not.toHaveBeenCalled();
});

describe("Reconnect on the card of an app that was signed out", () => {
  const reconnect = (makeRoom: () => Promise<boolean>) => {
    const made = vi.fn(makeRoom), began = vi.fn();
    return { made, began, ...cardSetup({ status: "required", signedOut: true, alias: "Work" }, { makeRoom: made, removed: () => false, signingIn: began }) };
  };

  it("makes room for the new sign-in before it starts it", async () => {
    const { made, began, asked, call, card } = reconnect(async () => true);
    const pressing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ slug: "gmail", alias: "Work" }));
    expect(began).toHaveBeenCalledWith("gmail");
    expect(card()).toMatchObject({ status: "authorizing", signedOut: true });
    asked[0]!.refuse();
    await expect(pressing).rejects.toThrow("refused");
  });

  it("starts none when the account works again, and shows it connected", async () => {
    const { asked, call, card, settled } = reconnect(async () => false);
    const pressing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]!.answer("ACTIVE", [{ alias: "Work", status: "ACTIVE" }]);
    expect(await pressing).toEqual({ connected: true });
    expect(asked).toHaveLength(1);
    expect(card()).toMatchObject({ status: "connected" });
    expect(settled).toHaveBeenCalledWith("gmail", "Work");
  });

  it("says on the card why it could not", async () => {
    const { asked, call, card } = reconnect(async () => { throw new Error("The connected apps could not be read."); });
    await expect(call("POST", "authorize")).rejects.toThrow("could not be read");
    expect(asked).toEqual([]);
    expect(card()).toMatchObject({ status: "failed", error: "The connected apps could not be read.", alias: "Work" });
  });
});

describe("a sign-in finished with nobody looking at its card", () => {
  type Account = { alias?: string; status: string };
  const MINUTE = 60_000;
  const auth = { kind: "session", session: { id: "s1", email: "ada@acme.test" }, scopes: ["admin"] } as unknown as RequestAuth;

  function pressed(connector: Partial<ConnectorCardData> = {}) {
    const cards = new Map<string, ConnectorCardData>([["card-1", { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "request-1", ...connector }]]);
    const world = { account: { status: "INITIATED" } as Account, owner: "ada", ownerChanges: 0, duringSignIn: (): void | Promise<void> => {}, session: true, scopes: ["admin"], sees: true, level: "chat", hidden: false, refused: null as string | null, ready: true, down: false };
    const carriedOn = vi.fn(), settled = vi.fn(), reads = vi.fn();
    let held: Promise<void> | null = null;
    const route = createConnectorRoutes({
      cfg: () => ({}), managedPolicy: { appRefusal: () => world.refused }, routineHolds: () => ({ connections: () => {} }), connectionHealth: { added: () => false },
      composio: {
        authorizeService: async () => { await world.duringSignIn(); return { url: "https://sign-in.example" }; },
        normalizeAccountAlias: (alias?: string) => alias, connectionsOwner: () => world.owner, ownerChanges: () => world.ownerChanges,
        connectionStatus: async (_cfg: unknown, slugs: string[]) => {
          reads(slugs);
          await held;
          if (world.down) throw new Error("HTTP 429");
          const { status } = world.account;
          return Object.fromEntries(slugs.map((slug) => [slug, { connected: status === "ACTIVE", pending: status === "INITIATED", status, accounts: [world.account] }]));
        },
      },
      session: () => world.session ? { id: "s1", scopes: world.scopes } : null,
      visibleFor: () => ({ bot: () => world.sees, level: () => world.level, hides: () => world.hidden }),
      mayCarryOn: () => world.ready,
      connectorMessage: (_bot: string, _thread: string, id: string) => cards.has(id) ? { id, kind: "connector", connector: cards.get(id) } as WireMessage : null,
      store: { patchMessage: (_thread: string, id: string, patch: Partial<WireMessage>) => { cards.set(id, patch.connector!); } },
      connectCardSettle: { card: settled },
      maybeResumeConnectors: (_thread: string, key: string) => {
        for (const [id, card] of cards) if (card.resumeKey === key && card.status === "connected" && !card.resumed && !card.stopped) { cards.set(id, { ...card, resumed: true }); carriedOn(key); }
        return true;
      },
    } as unknown as ConnectorRouteDeps);
    const call = async (method: string, action: string, id = "card-1", alias?: string) => {
      const path = `/api/bots/iris/connector-cards/${id}/${action}`;
      await route({ req: {}, res: {}, path, method, auth, json: vi.fn(), readBody: async () => ({ threadId: "t1", ...(alias ? { alias } : {}) }), url: new URL(`http://localhost${path}?threadId=t1`) } as unknown as RouteContext);
    };
    return {
      world, cards, carriedOn, settled, reads, call, connect: (id?: string, alias?: string) => call("POST", "authorize", id, alias),
      change: (patch: Partial<ConnectorCardData>) => { cards.set("card-1", { ...cards.get("card-1")!, ...patch }); },
      holdReads: () => { let release!: () => void; held = new Promise((resolve) => { release = resolve; }); return release; },
    };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("carries on once, settles the same app's other cards as an open card does, and asks no more", async () => {
    const h = pressed();
    await h.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn.mock.calls).toEqual([["request-1"]]);
    expect(h.settled.mock.calls).toEqual([["gmail", undefined]]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(h.reads).toHaveBeenCalledOnce();
  });

  it("adds no check while a screen asks", async () => {
    const h = pressed();
    await h.connect();
    for (let i = 0; i < 45; i++) { await vi.advanceTimersByTimeAsync(4_000); await h.call("GET", "status"); }
    expect(h.reads).toHaveBeenCalledTimes(45);
  });

  it("carries on once when a screen and the server notice together", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    const release = h.holdReads();
    await vi.advanceTimersByTimeAsync(10_000);
    const screen = h.call("GET", "status");
    expect(h.reads).toHaveBeenCalledTimes(2);
    release();
    await screen;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("asks less often after two minutes and stops when the link has run out", async () => {
    const h = pressed();
    await h.connect();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(12);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(31);
    expect(vi.getTimerCount()).toBe(0);
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(31);
    expect(h.carriedOn).not.toHaveBeenCalled();
  });

  it("says the sign-in ran out when the service does", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "EXPIRED" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.cards.get("card-1")).toMatchObject({ status: "failed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks nothing after a machine slept past the link", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  const ends: Array<[string, (h: ReturnType<typeof pressed>) => void]> = [
    ["the card was dismissed", (h) => h.change({ dismissed: true })],
    ["a newer card replaced it", (h) => h.change({ superseded: true })],
    ["it is for another account now", (h) => h.change({ alias: "work" })],
    ["the chat or bot is gone", (h) => { h.cards.clear(); }],
    ["the apps are another person's", (h) => { h.world.owner = "grace"; }],
    ["the session ended", (h) => { h.world.session = false; }],
    ["the person is no longer an admin", (h) => { h.world.scopes = ["client"]; }],
    ["the person no longer sees the bot", (h) => { h.world.sees = false; }],
    ["the person may only view the bot", (h) => { h.world.level = "view"; }],
    ["the person no longer sees the chat", (h) => { h.world.hidden = true; }],
    ["the app is no longer allowed", (h) => { h.world.refused = "not allowed"; }],
  ];
  it.each(ends)("neither asks nor carries on once %s", async (_name, end) => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    end(h);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(ends)("does not carry on when, while it asks, %s", async (_name, end) => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    const release = h.holdReads();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.reads).toHaveBeenCalledOnce();
    end(h);
    release();
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(h.settled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the connection of a stopped card, as an open card does, and carries nothing on", async () => {
    const h = pressed();
    await h.connect();
    h.change({ stopped: true });
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.cards.get("card-1")).toMatchObject({ status: "connected", stopped: true });
    expect(h.reads).toHaveBeenCalledOnce();
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("carries on when starting the sign-in gave the key its first Composio user, not when it moved to another", async () => {
    const first = pressed(), moved = pressed();
    first.world.duringSignIn = () => { first.world.owner = "ada, named"; };
    moved.world.duringSignIn = () => { moved.world.owner = "grace"; moved.world.ownerChanges += 1; };
    for (const h of [first, moved]) { h.world.account = { status: "ACTIVE" }; await h.connect(); }
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(first.carriedOn).toHaveBeenCalledOnce();
    expect(moved.carriedOn).not.toHaveBeenCalled();
  });

  it("follows the later of two presses when the earlier one's sign-in starts last", async () => {
    const h = pressed();
    let start!: () => void;
    h.world.duringSignIn = () => new Promise((resolve) => { start = resolve; });
    const earlier = h.connect("card-1", "home");
    await vi.waitFor(() => expect(start).toBeDefined());
    h.world.duringSignIn = () => {};
    await h.connect("card-1", "work");
    start();
    await earlier;
    h.world.account = { alias: "work", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.cards.get("card-1")).toMatchObject({ alias: "work", status: "connected" });
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("does not take another account of the same app for the one asked for", async () => {
    const h = pressed({ alias: "work" });
    await h.connect();
    h.world.account = { alias: "home", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.carriedOn).not.toHaveBeenCalled();
    h.world.account = { alias: "Work", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("keeps its pace and says nothing while the service refuses, then carries on", async () => {
    const said = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
    const h = pressed();
    await h.connect();
    h.world.down = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(6);
    expect(h.cards.get("card-1")).toMatchObject({ status: "authorizing", error: undefined });
    h.world.down = false;
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });

  it("waits without asking while the server may not start work", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    h.world.ready = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    h.world.ready = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("asks once for every waiting card, one watch each, and follows at most fifty", async () => {
    const h = pressed();
    for (let i = 0; i < 60; i++) {
      h.cards.set(`many-${i}`, { slug: `app-${i}`, label: "App", description: "", status: "required", resumeKey: `many-${i}` });
      await h.connect(`many-${i}`);
      await h.connect(`many-${i}`);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.reads).toHaveBeenCalledOnce();
    expect(h.reads.mock.calls[0]![0]).toEqual(Array.from({ length: 50 }, (_, i) => `app-${i + 10}`));
  });
});
