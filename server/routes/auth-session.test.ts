import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { createAuthSessionRoutes, type AuthSessionRouteDeps } from "./auth-session.ts";
import { PASS } from "./table.ts";

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function makeSessionRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "sess-1",
    label: "Laptop",
    scopes: ["admin", "client"],
    createdAt: 1000,
    lastSeenAt: 1000,
    expiresAt: 999999,
    email: "alice@example.com",
    ...overrides,
  } as SessionRecord;
}

function makeSessionAuth(record = makeSessionRecord()): RequestAuth {
  return {
    kind: "session",
    scopes: ["admin", "client"],
    via: "cookie",
    session: record,
  };
}

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
  headers: Map<string, string | string[]>;
}

async function invoke(
  deps: AuthSessionRouteDeps,
  input: { method: string; path: string; body?: unknown; auth?: RequestAuth },
): Promise<InvokeResult> {
  const handler = createAuthSessionRoutes(deps);
  let status: number | undefined;
  let replyBody: unknown;
  const headers = new Map<string, string | string[]>();
  const url = new URL(input.path, "http://127.0.0.1");
  const out = await handler({
    req: { headers: {} } as IncomingMessage,
    res: {
      setHeader: (name: string, value: string | string[]) => {
        headers.set(name.toLowerCase(), value);
      },
    } as unknown as ServerResponse,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? LOOPBACK_AUTH,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
    },
    readBody: async () => input.body,
  });
  return { passed: out === PASS, status, body: replyBody, headers };
}

function makeDeps(overrides: Partial<AuthSessionRouteDeps> = {}) {
  const revoke = vi.fn((id: string) => id === "sess-1");
  const sessions = {
    issueStreamTicket: vi.fn(() => ({ ticket: "ticket-1", expiresAt: 12345 })),
    revoke,
    removeDevice: revoke,
    isLive: vi.fn(() => true),
    openPairing: vi.fn(() => ({
      id: "pair-1",
      code: "ABCDEFGH",
      credential: `omb_pair_${"a".repeat(43)}`,
      expiresAt: 55555,
    })),
    openPairings: vi.fn(() => [{ id: "pair-1", label: "Phone", scopes: ["client"], createdAt: 1, expiresAt: 2 }]),
    cancelPairing: vi.fn((id: string) => id === "pair-1"),
    list: vi.fn(() => [{ id: "sess-1", label: "Laptop" }]),
  };

  const deps: AuthSessionRouteDeps = {
    environmentId: "env-1",
    sessionCookie: "omb_session",
    sessions: sessions as unknown as AuthSessionRouteDeps["sessions"],
    hostedWorkspace: false,
    cloudHome: false,
    cloudPersonal: false,
    teamSignInFor: () => ({}),
    ownHomeOwner: () => false,
    ownerLends: () => false,
    ownerLending: { computers: true },
    teamSessionInfo: () => undefined,
    openedTeamThreads: () => [],
    isCloudGuest: () => false,
    openedGuestThreads: () => [],
    reactorBy: () => "user",
    speakerFor: () => null,
    publicUrl: () => "https://maus.example.com",
    pairingLinkBase: (pub) => pub,
    serverName: () => "My Mac",
    phoneRelay: () => null,
    phoneSecretsReady: () => true,
    sessionPersonName: () => "Alice",
    sessionPerson: () => "person:alice",
    ...overrides,
  };

  return { deps, sessions };
}

describe("createAuthSessionRoutes", () => {
  it("returns PASS for unrelated paths and methods", async () => {
    const { deps } = makeDeps();
    expect((await invoke(deps, { method: "POST", path: "/api/auth/session" })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/health" })).passed).toBe(true);
  });

  describe("GET /api/auth/session", () => {
    it("returns loopback session descriptor", async () => {
      const { deps } = makeDeps();
      const result = await invoke(deps, { method: "GET", path: "/api/auth/session" });

      expect(result.passed).toBe(false);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        kind: "loopback",
        scopes: ["admin", "client"],
        environmentId: "env-1",
      });
    });

    it("returns signed-in session descriptor with optional team and own-home fields", async () => {
      const { deps } = makeDeps({
        cloudHome: true,
        ownHomeOwner: () => true,
        ownerLends: () => true,
        reactorBy: () => "alice",
      });
      const result = await invoke(deps, {
        method: "GET",
        path: "/api/auth/session",
        auth: makeSessionAuth(),
      });

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        kind: "session",
        id: "sess-1",
        label: "Laptop",
        environmentId: "env-1",
        email: "alice@example.com",
        cloudHome: true,
        own: true,
        lending: { computers: true },
        reactor: "alice",
      });
    });
  });

  describe("POST /api/auth/stream-ticket and /api/auth/logout", () => {
    it("returns null ticket for loopback and issues stream ticket for session auth", async () => {
      const { deps, sessions } = makeDeps();
      const loopback = await invoke(deps, { method: "POST", path: "/api/auth/stream-ticket" });
      expect(loopback.status).toBe(200);
      expect(loopback.body).toEqual({ ticket: null, reason: "loopback needs no ticket" });
      expect(sessions.issueStreamTicket).not.toHaveBeenCalled();

      const signed = await invoke(deps, {
        method: "POST",
        path: "/api/auth/stream-ticket",
        auth: makeSessionAuth(),
      });
      expect(signed.status).toBe(200);
      expect(signed.body).toEqual({ ticket: "ticket-1", expiresAt: 12345 });
      expect(sessions.issueStreamTicket).toHaveBeenCalledWith("sess-1");
    });

    it("revokes session and clears session cookie on logout", async () => {
      const { deps, sessions } = makeDeps();
      const result = await invoke(deps, {
        method: "POST",
        path: "/api/auth/logout",
        auth: makeSessionAuth(),
      });

      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(sessions.revoke).toHaveBeenCalledWith("sess-1");
      expect(String(result.headers.get("set-cookie"))).toContain("omb_session=");
    });
  });

  describe("pairing routes", () => {
    it("rejects pairing creation when session was revoked before body completed", async () => {
      const { deps, sessions } = makeDeps();
      sessions.isLive.mockReturnValue(false);

      const result = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pairing",
        auth: makeSessionAuth(),
        body: { label: "Phone" },
      });

      expect(result.status).toBe(401);
      expect(sessions.openPairing).not.toHaveBeenCalled();
    });

    it("creates pairing code with link and phone invite URL", async () => {
      const { deps } = makeDeps();
      const result = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pairing",
        body: { label: "Phone" },
      });

      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        id: "pair-1",
        code: "ABCD-EFGH",
        credential: `omb_pair_${"a".repeat(43)}`,
        url: "https://maus.example.com/pair#code=ABCD-EFGH",
        serverName: "My Mac",
        phoneSecrets: true,
        hint: null,
      });
      expect((result.body as { inviteUrl: unknown }).inviteUrl).toMatch(/^openmausbot:\/\/pair\?/);
    });

    it("returns 403 when pairing is refused on a cloud personal workspace", async () => {
      const { deps, sessions } = makeDeps();
      sessions.openPairing.mockImplementation(() => {
        const err = new Error("Pairing is disabled on personal cloud workspaces") as Error & { code: string };
        err.code = "cloud_personal";
        throw err;
      });

      const result = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pairing",
        body: { label: "Phone" },
      });

      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({
        code: "cloud_personal",
        error: "Pairing is disabled on personal cloud workspaces",
      });
    });

    it("lists open pairings and cancels existing or missing pairing codes", async () => {
      const { deps } = makeDeps();
      const listed = await invoke(deps, { method: "GET", path: "/api/auth/pairing" });
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({ publicUrl: "https://maus.example.com" });

      const cancelled = await invoke(deps, { method: "DELETE", path: "/api/auth/pairing/pair-1" });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body).toEqual({ ok: true });

      const missing = await invoke(deps, { method: "DELETE", path: "/api/auth/pairing/unknown" });
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: "no such pairing code" });
    });
  });

  describe("session list and revocation routes", () => {
    it("lists sessions and clears cookie only when revoking the current session", async () => {
      const { deps } = makeDeps();
      const listed = await invoke(deps, {
        method: "GET",
        path: "/api/auth/sessions",
        auth: makeSessionAuth(),
      });
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({ sessions: [{ id: "sess-1", label: "Laptop" }], current: "sess-1" });

      const revokedCurrent = await invoke(deps, {
        method: "DELETE",
        path: "/api/auth/sessions/sess-1",
        auth: makeSessionAuth(),
      });
      expect(revokedCurrent.status).toBe(200);
      expect(String(revokedCurrent.headers.get("set-cookie"))).toContain("omb_session=");

      const otherDeps = makeDeps();
      otherDeps.sessions.revoke.mockReturnValue(true);
      const revokedOther = await invoke(otherDeps.deps, {
        method: "DELETE",
        path: "/api/auth/sessions/sess-2",
        auth: makeSessionAuth(),
      });
      expect(revokedOther.status).toBe(200);
      expect(revokedOther.headers.get("set-cookie")).toBeUndefined();

      const missing = await invoke(deps, { method: "DELETE", path: "/api/auth/sessions/nope" });
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ error: "no such session" });
    });
  });
});
