import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";
import {
  cardOwner,
  McpOAuthError,
  McpSignInError,
  type McpAuthState,
  type McpOAuthManager,
  type McpSignInStatus,
} from "../mcp-oauth.ts";
import type { StoredRemoteMcpServer } from "../mcp-registry.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import {
  createMcpSignInCards,
  isCardOwnerLive,
  isMcpSignInCard,
  type McpSignInCardDeps,
} from "./mcp-sign-in-cards.ts";

const ADMIN_LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const CLIENT_LOOPBACK: RequestAuth = { kind: "loopback", scopes: ["client"] };
const COMPANION_LOOPBACK: RequestAuth = {
  kind: "loopback",
  scopes: ["admin", "client"],
  companionDevice: "iphone-1",
};

function sessionAuth(email: string, scopes: readonly ("admin" | "client")[] = ["client"]): RequestAuth {
  return {
    kind: "session",
    via: "cookie",
    scopes,
    session: {
      id: `sess-${email}`,
      tokenHash: "a".repeat(64),
      label: email,
      scopes: [...scopes],
      createdAt: 1,
      lastSeenAt: 1,
      expiresAt: 1_000_000,
      email,
    },
  };
}

function fakeReq(headers: Record<string, string> = { host: "127.0.0.1:4321" }): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

function makeOAuthMock() {
  const start = vi.fn(
    async (): Promise<McpSignInStatus> => ({
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: "https://auth.example.com/authorize?state=abc",
      expiresAt: "2026-12-05T12:00:00Z",
    }),
  );
  const waiting = vi.fn((): { loopback: boolean } | null => null);
  const cancelFlow = vi.fn();
  const authState = vi.fn((): McpAuthState => "needs-sign-in");
  return {
    manager: { start, waiting, cancelFlow, authState } as unknown as McpOAuthManager,
    start,
    waiting,
    cancelFlow,
    authState,
  };
}

function makeHarness(overrides: Partial<McpSignInCardDeps> = {}) {
  const threads = new Map<string, Message[]>();
  let seq = 1;
  const store: McpSignInCardDeps["store"] = {
    messagesFor: (threadId) => threads.get(threadId) ?? [],
    appendMessage: (threadId, message) => {
      const created: Message = { ...message, id: `msg-${seq++}`, at: seq };
      const list = threads.get(threadId) ?? [];
      list.push(created);
      threads.set(threadId, list);
      return created;
    },
    patchMessage: (threadId, messageId, patch) => {
      const list = threads.get(threadId) ?? [];
      const idx = list.findIndex((row) => row.id === messageId);
      if (idx === -1) return null;
      list[idx] = { ...list[idx]!, ...patch };
      return list[idx]!;
    },
  };

  const sharedOAuth = makeOAuthMock();
  const personalOAuth = makeOAuthMock();
  const serverEntry: StoredRemoteMcpServer = {
    type: "http",
    url: "https://mcp.linear.app/sse",
    headers: {},
    enabled: true,
  };
  let mcpServers: Record<string, unknown> = { linear: serverEntry };

  const answer = vi.fn(() => true);
  const followCard = vi.fn();
  const changed = vi.fn();

  const deps: McpSignInCardDeps = {
    store,
    cfg: () => ({ mcpServers }),
    mcpOAuth: sharedOAuth.manager,
    personal: () => [],
    turnPerson: () => null,
    oauthFor: () => personalOAuth.manager,
    personName: () => "Alice",
    publicOrigins: () => [],
    language: () => "en",
    answer,
    followCard,
    threadVisible: () => true,
    changed,
    ...overrides,
  };

  const cards = createMcpSignInCards(deps);
  return {
    cards,
    deps,
    threads,
    sharedOAuth,
    personalOAuth,
    serverEntry,
    setServers(next: Record<string, unknown>) {
      mcpServers = next;
    },
    answer,
    followCard,
    changed,
  };
}

describe("isMcpSignInCard & isCardOwnerLive", () => {
  it("recognizes MCP connector cards and tracks live card owners", () => {
    const h = makeHarness();
    const normal: Message = { id: "m1", role: "bot", kind: "text", text: "hi", at: 1 };
    const composioCard: Message = {
      id: "m2",
      role: "bot",
      kind: "connector",
      text: "",
      at: 2,
      connector: { source: "composio", slug: "slack", label: "Slack", description: "Connect Slack", status: "required", resumeKey: "k1" },
    };
    const mcpCard: Message = {
      id: "m3",
      role: "bot",
      kind: "connector",
      text: "",
      at: 3,
      connector: { source: "mcp", slug: "linear", label: "Linear", description: "Sign in to Linear", status: "required", resumeKey: "k2" },
    };
    const dismissedCard: Message = {
      id: "m4",
      role: "bot",
      kind: "connector",
      text: "",
      at: 4,
      connector: { source: "mcp", slug: "linear", label: "Linear", description: "Sign in to Linear", status: "required", resumeKey: "k3", dismissed: true },
    };
    h.threads.set("th-1", [normal, composioCard, mcpCard, dismissedCard]);

    expect(isMcpSignInCard(undefined)).toBe(false);
    expect(isMcpSignInCard(normal)).toBe(false);
    expect(isMcpSignInCard(composioCard)).toBe(false);
    expect(isMcpSignInCard(mcpCard)).toBe(true);

    expect(isCardOwnerLive(h.deps.store, "loopback")).toBe(false);
    expect(isCardOwnerLive(h.deps.store, "card:nocolon")).toBe(false);
    expect(isCardOwnerLive(h.deps.store, cardOwner("th-1", "m2"))).toBe(false);
    expect(isCardOwnerLive(h.deps.store, cardOwner("th-1", "m3"))).toBe(true);
    expect(isCardOwnerLive(h.deps.store, cardOwner("th-1", "m4"))).toBe(false);
  });
});

describe("createMcpSignInCards.request", () => {
  it("posts a sign-in card and supersedes an earlier open card from the same bot", () => {
    const h = makeHarness();

    const first = h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    expect(first).toEqual({ posted: true });
    const firstCard = h.threads.get("th-1")![0]!;
    expect(firstCard.connector).toMatchObject({ source: "mcp", slug: "linear", status: "required" });

    // A second request supersedes the first open card, cancels its flow, and forwards parked turns.
    const second = h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    expect(second).toEqual({ posted: true });
    const list = h.threads.get("th-1")!;
    expect(list).toHaveLength(2);
    expect(list[0]!.connector).toMatchObject({ dismissed: true, superseded: true });
    expect(h.sharedOAuth.cancelFlow).toHaveBeenCalledWith("linear", cardOwner("th-1", firstCard.id));
    expect(h.followCard).toHaveBeenCalledWith("th-1", firstCard.id, list[1]!.id);
  });

  it("refuses posting a personal MCP sign-in card in a shared chat without a single turn person", () => {
    const h = makeHarness({ personal: () => ["linear"], turnPerson: () => null });
    const res = h.cards.request({ bot: { name: "Helper" }, threadId: "th-shared" }, "linear", h.serverEntry);
    expect(res).toMatchObject({ status: 409 });
    expect("error" in res && res.error).toContain("each person's own");
    expect(h.threads.get("th-shared")).toBeUndefined();
  });
});

describe("createMcpSignInCards.route", () => {
  it("returns 404 when the message is not an MCP card or the thread is hidden, and 405 for unsupported verbs", async () => {
    const h = makeHarness({ threadVisible: () => false });
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = h.threads.get("th-1")![0]!;

    expect(
      await h.cards.route("status", "GET", { auth: ADMIN_LOOPBACK, req: fakeReq(), threadId: "th-1", message: card }),
    ).toEqual({ status: 404, body: { error: "no such connection request" } });

    const visible = makeHarness();
    visible.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", visible.serverEntry);
    const visibleCard = visible.threads.get("th-1")![0]!;
    expect(
      await visible.cards.route("status", "POST", {
        auth: ADMIN_LOOPBACK,
        req: fakeReq(),
        threadId: "th-1",
        message: visibleCard,
      }),
    ).toEqual({ status: 405, body: { error: "method not allowed" } });
  });

  it("authorizes on loopback, enforces admin/personal ownership, and handles remote browser constraints", async () => {
    const h = makeHarness({ publicOrigins: () => ["https://home.example.com"] });
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = h.threads.get("th-1")![0]!;

    // Non-admin cannot authorize a shared server.
    const nonAdmin = await h.cards.route("authorize", "POST", {
      auth: CLIENT_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card,
    });
    expect(nonAdmin.status).toBe(409);

    // Admin loopback authorizes successfully and marks the card authorizing.
    const ok = await h.cards.route("authorize", "POST", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card,
    });
    expect(ok).toEqual({ status: 200, body: { url: "https://auth.example.com/authorize?state=abc" } });
    expect(h.threads.get("th-1")![0]!.connector?.status).toBe("authorizing");
    expect(h.sharedOAuth.start).toHaveBeenCalledWith(
      "linear",
      "https://mcp.linear.app/sse",
      undefined,
      cardOwner("th-1", card.id),
      { remote: false },
    );

    // Remote browser cancels a waiting loopback flow and passes the public origin.
    h.sharedOAuth.waiting.mockReturnValue({ loopback: true });
    const companionOk = await h.cards.route("authorize", "POST", {
      auth: COMPANION_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: h.threads.get("th-1")![0]!,
    });
    expect(companionOk.status).toBe(200);
    expect(h.sharedOAuth.cancelFlow).toHaveBeenCalledWith("linear", cardOwner("th-1", card.id));
    expect(h.sharedOAuth.start).toHaveBeenLastCalledWith(
      "linear",
      "https://mcp.linear.app/sse",
      undefined,
      cardOwner("th-1", card.id),
      { remote: true, origin: "https://home.example.com" },
    );
  });

  it("enforces personal MCP server authorization by turn person", async () => {
    const aliceAuth = sessionAuth("alice@co.com", ["client"]);
    const bobAuth = sessionAuth("bob@co.com", ["admin", "client"]);
    const aliceKey = personKey({ id: "sess-alice@co.com", email: "alice@co.com" });

    const h = makeHarness({
      personal: () => ["linear"],
      turnPerson: () => aliceKey,
      publicOrigins: () => ["https://team.example.com"],
    });
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-alice" }, "linear", h.serverEntry);
    const card = h.threads.get("th-alice")![0]!;

    // Even an admin cannot authorize Alice's personal server on her behalf.
    const bobRes = await h.cards.route("authorize", "POST", {
      auth: bobAuth,
      req: fakeReq({ host: "team.example.com", origin: "https://team.example.com" }),
      threadId: "th-alice",
      message: card,
    });
    expect(bobRes.status).toBe(409);

    // Alice herself authorizes through her personal OAuth manager.
    const aliceRes = await h.cards.route("authorize", "POST", {
      auth: aliceAuth,
      req: fakeReq({ host: "team.example.com", origin: "https://team.example.com" }),
      threadId: "th-alice",
      message: card,
    });
    expect(aliceRes.status).toBe(200);
    expect(h.personalOAuth.start).toHaveBeenCalledTimes(1);
    expect(h.sharedOAuth.start).not.toHaveBeenCalled();
  });

  it("handles unreachable servers, pasteBack flows, and OAuth/SignIn errors on authorize", async () => {
    const h = makeHarness();
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = () => h.threads.get("th-1")![0]!;

    // Paste-back flow cancels and asks user to sign in from Settings.
    h.sharedOAuth.start.mockResolvedValueOnce({
      phase: "waiting",
      flowId: "f-paste",
      authorizationUrl: "https://auth.example.com/paste",
      expiresAt: "2026-12-05T12:00:00Z",
      pasteBack: true,
    });
    const pasteRes = await h.cards.route("authorize", "POST", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card(),
    });
    expect(pasteRes.status).toBe(409);
    expect(h.sharedOAuth.cancelFlow).toHaveBeenCalledWith("linear", cardOwner("th-1", card().id));

    // Transient McpSignInError returns its status without failing the card.
    h.sharedOAuth.start.mockRejectedValueOnce(new McpSignInError("already starting", 409));
    expect(
      await h.cards.route("authorize", "POST", {
        auth: ADMIN_LOOPBACK,
        req: fakeReq(),
        threadId: "th-1",
        message: card(),
      }),
    ).toEqual({ status: 409, body: { error: "already starting" } });

    // Transient McpOAuthError (not-oauth) returns 400 and leaves card retryable.
    h.sharedOAuth.start.mockRejectedValueOnce(new McpOAuthError("not-oauth", "discovery timed out"));
    expect(
      await h.cards.route("authorize", "POST", {
        auth: ADMIN_LOOPBACK,
        req: fakeReq(),
        threadId: "th-1",
        message: card(),
      }),
    ).toEqual({ status: 400, body: { error: "discovery timed out", code: "not-oauth" } });
    expect(card().connector?.status).toBe("required");

    // Permanent McpOAuthError (no-registration) marks the card failed and answers parked turns.
    h.sharedOAuth.start.mockRejectedValueOnce(new McpOAuthError("no-registration", "client registration disabled"));
    const noReg = await h.cards.route("authorize", "POST", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card(),
    });
    expect(noReg).toEqual({
      status: 400,
      body: { error: "client registration disabled", code: "no-registration" },
    });
    expect(card().connector).toMatchObject({ status: "failed", error: "client registration disabled", resumed: true });
    expect(h.answer).toHaveBeenCalledWith(
      "th-1",
      card().id,
      "OpenMausBot MCP sign-in for linear: client registration disabled Nothing was signed in.",
    );

    // Removed server also fails card and returns 409.
    h.setServers({});
    const gone = await h.cards.route("authorize", "POST", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card(),
    });
    expect(gone.status).toBe(409);
  });

  it("reports status, expires orphaned authorizing cards, and supports resume and dismiss", async () => {
    const h = makeHarness();
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = () => h.threads.get("th-1")![0]!;

    // Simulate an authorizing card whose flow vanished after restart.
    h.deps.store.patchMessage("th-1", card().id, {
      connector: { ...card().connector!, status: "authorizing" },
    });
    const expiredStatus = await h.cards.route("status", "GET", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card(),
    });
    expect(expiredStatus).toEqual({ status: 200, body: { connected: false, pending: false, status: "required" } });
    expect(card().connector?.status).toBe("required");
    expect(card().connector?.error).toBeTruthy();

    // Resume before connected returns 409.
    expect(
      await h.cards.route("resume", "POST", {
        auth: ADMIN_LOOPBACK,
        req: fakeReq(),
        threadId: "th-1",
        message: card(),
      }),
    ).toEqual({ status: 409, body: { error: "finish signing in first" } });

    // Once signed-in, status transitions card to connected, notifies changed, and resumes the parked turn.
    h.sharedOAuth.authState.mockReturnValue("signed-in");
    const connectedStatus = await h.cards.route("status", "GET", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card(),
    });
    expect(connectedStatus).toEqual({ status: 200, body: { connected: true, pending: false, status: "connected" } });
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.answer).toHaveBeenCalledTimes(1);
    expect(card().connector).toMatchObject({ status: "connected", resumed: true });

    // Idempotent resume returns 200 without answering a second time.
    expect(
      await h.cards.route("resume", "POST", {
        auth: ADMIN_LOOPBACK,
        req: fakeReq(),
        threadId: "th-1",
        message: card(),
      }),
    ).toEqual({ status: 200, body: { resumed: true } });
    expect(h.answer).toHaveBeenCalledTimes(1);
  });

  it("dismisses an open card, cancels its flow, and tells the parked turn the person did not sign in", async () => {
    const h = makeHarness();
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = h.threads.get("th-1")![0]!;

    const res = await h.cards.route("dismiss", "POST", {
      auth: ADMIN_LOOPBACK,
      req: fakeReq(),
      threadId: "th-1",
      message: card,
    });
    expect(res).toEqual({ status: 200, body: { dismissed: true } });
    expect(h.sharedOAuth.cancelFlow).toHaveBeenCalledWith("linear", cardOwner("th-1", card.id));
    expect(h.answer).toHaveBeenCalledWith(
      "th-1",
      card.id,
      "OpenMausBot MCP sign-in for linear: The person didn't sign in. The server stays on but signed out.",
    );
    expect(h.threads.get("th-1")![0]!.connector).toMatchObject({ dismissed: true, resumed: true });
  });
});

describe("createMcpSignInCards.settled & parkedAnswer", () => {
  it("handles succeeded, expired, failed, and cancelled settlement callbacks", () => {
    const h = makeHarness();
    h.cards.request({ bot: { name: "Helper" }, threadId: "th-1" }, "linear", h.serverEntry);
    const card = () => h.threads.get("th-1")![0]!;
    const owner = cardOwner("th-1", card().id);

    h.cards.settled("linear", "expired", owner);
    expect(card().connector?.status).toBe("required");
    expect(card().connector?.error).toBeTruthy();

    h.cards.settled("linear", "cancelled", owner);
    expect(card().connector?.status).toBe("required");
    expect(card().connector?.error).toBeUndefined();

    h.cards.settled("linear", "succeeded", owner);
    expect(card().connector).toMatchObject({ status: "connected", resumed: true });
    expect(h.changed).toHaveBeenCalledTimes(1);
    expect(h.answer).toHaveBeenCalledTimes(1);
  });

  it("builds parkedAnswer strings for connected, disabled, failed, and dismissed cards", () => {
    const h = makeHarness();
    const base: ConnectorCardData = {
      source: "mcp",
      slug: "linear",
      label: "Linear",
      description: "Sign in to Linear",
      status: "required",
      resumeKey: "k",
    };

    expect(h.cards.parkedAnswer(base)).toBeNull();
    expect(h.cards.parkedAnswer({ ...base, superseded: true, dismissed: true })).toBeNull();
    expect(h.cards.parkedAnswer({ ...base, status: "connected", resumed: true })).toBeNull();

    expect(h.cards.parkedAnswer({ ...base, status: "connected" })).toContain("Its tools are yours from this turn.");

    h.setServers({ linear: { ...h.serverEntry, enabled: false } });
    expect(h.cards.parkedAnswer({ ...base, status: "connected" })).toContain("Call mcp_server with action enable");

    expect(h.cards.parkedAnswer({ ...base, status: "failed", error: "no registration" })).toBe(
      "OpenMausBot MCP sign-in for linear: no registration Nothing was signed in.",
    );
    expect(h.cards.parkedAnswer({ ...base, dismissed: true })).toBe(
      "OpenMausBot MCP sign-in for linear: The person didn't sign in. The server stays on but signed out.",
    );
  });
});
