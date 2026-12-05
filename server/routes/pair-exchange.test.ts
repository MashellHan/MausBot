import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { EnvironmentDescriptor } from "../environment.ts";
import type { PublicSession } from "../sessions.ts";
import { handlePairExchangeRoute, type PairExchangeRouteDeps } from "./pair-exchange.ts";

const ENVIRONMENT: EnvironmentDescriptor = {
  environmentId: "env-1",
  label: "My Mac",
  platform: "darwin",
  version: "1.0.0",
  capabilities: {
    remoteSessions: true,
    selfUpdate: "desktop-managed",
    jobs: true,
  },
};

const SESSION: PublicSession = {
  id: "sess-1",
  label: "Phone",
  scopes: ["admin", "client"],
  createdAt: 1_000,
  lastSeenAt: 1_000,
  expiresAt: Date.now() + 60_000,
};

interface InvokeResult {
  handled: boolean;
  status?: number;
  body?: unknown;
  headers: Map<string, unknown>;
}

async function invoke(
  deps: PairExchangeRouteDeps,
  input: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown> | null;
  },
): Promise<InvokeResult> {
  const headers = new Map<string, unknown>();
  let status: number | undefined;
  let replyBody: unknown;
  const req = {
    headers: input.headers ?? { "content-type": "application/json" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  const res = {
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
    },
  } as unknown as ServerResponse;

  const handled = await handlePairExchangeRoute(req, res, input.path, input.method, {
    ...deps,
    readBody: async () => input.body ?? null,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
    },
  });
  return { handled, status, body: replyBody, headers };
}

function makeDeps(overrides: Partial<PairExchangeRouteDeps> = {}) {
  const sessions = {
    previewBrowserSignIn: vi.fn(),
    exchange: vi.fn(),
    authenticate: vi.fn(),
    revoke: vi.fn(),
  };
  const onTeamSession = vi.fn();
  const relay = {
    pairingRefusal: vi.fn((): string | null => null),
    pairedOver: vi.fn(() => ({})),
  };

  const deps: PairExchangeRouteDeps = {
    rejectPreGate: () => false,
    readBody: async () => null,
    json: () => {},
    sessions: sessions as unknown as PairExchangeRouteDeps["sessions"],
    cloudTeamName: null,
    onTeamSession,
    environment: () => ENVIRONMENT,
    sessionCookieName: "omb_session",
    phoneRelay: () => null,
    serverName: () => "My Mac",
    ...overrides,
  };

  return { deps, sessions, onTeamSession, relay };
}

describe("handlePairExchangeRoute", () => {
  it("returns false for unrelated routes", async () => {
    const { deps } = makeDeps();
    const res = await invoke(deps, { method: "GET", path: "/api/auth/pair" });
    expect(res.handled).toBe(false);
  });

  describe("POST /api/auth/pair", () => {
    it("stops when pre-gate rejects and rejects non-JSON content-type with 415", async () => {
      const rejected = makeDeps({ rejectPreGate: () => true });
      const r1 = await invoke(rejected.deps, { method: "POST", path: "/api/auth/pair" });
      expect(r1.handled).toBe(true);
      expect(r1.status).toBeUndefined();

      const { deps } = makeDeps();
      const r2 = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        headers: { "content-type": "text/plain" },
      });
      expect(r2.handled).toBe(true);
      expect(r2.status).toBe(415);
      expect(r2.body).toMatchObject({ code: "pairing_bad_request" });
    });

    it("handles browser preview hit (with team label) and expired miss (401)", async () => {
      const { deps, sessions } = makeDeps({ cloudTeamName: "Acme" });
      sessions.previewBrowserSignIn.mockReturnValueOnce({ label: "Browser", expiresAt: 2000 }).mockReturnValueOnce(null);

      const hit = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        body: { code: "ABCD-EFGH", browser: true, preview: true },
      });
      expect(hit.status).toBe(200);
      expect(hit.body).toEqual({ label: "Browser", expiresAt: 2000, team: "Acme" });

      const miss = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        body: { code: "EXPIRED", browser: true, preview: true },
      });
      expect(miss.status).toBe(401);
      expect(miss.body).toMatchObject({ code: "pairing_link_expired" });
    });

    it("requires cookie: true for browser sign-in and revokes previous browser session on cookie issue", async () => {
      const { deps, sessions, onTeamSession } = makeDeps({ cloudTeamName: "Acme" });

      const noCookie = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        body: { code: "ABCD-EFGH", browser: true },
      });
      expect(noCookie.status).toBe(400);
      expect(noCookie.body).toMatchObject({ code: "pairing_bad_request" });

      sessions.exchange.mockReturnValueOnce({ ok: true, token: "tok-new", session: SESSION });
      sessions.authenticate.mockReturnValueOnce({ id: "sess-old" });
      const withCookie = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        headers: { "content-type": "application/json", cookie: "omb_session=tok-old", host: "maus.example.com", "x-forwarded-proto": "https" },
        body: { code: "ABCD-EFGH", browser: true, cookie: true, label: "Chrome" },
      });
      expect(withCookie.status).toBe(200);
      expect(withCookie.body).toEqual({ session: SESSION, environment: ENVIRONMENT });
      expect(onTeamSession).toHaveBeenCalledWith(SESSION);
      expect(sessions.revoke).toHaveBeenCalledWith("sess-old");
      expect(String(withCookie.headers.get("set-cookie"))).toContain("omb_session=tok-new");
    });

    it("returns token response for non-cookie exchange and forwards refusals", async () => {
      const { deps, sessions } = makeDeps();
      sessions.exchange
        .mockReturnValueOnce({ ok: true, token: "tok-1", session: SESSION })
        .mockReturnValueOnce({ ok: false, status: 401, code: "pairing_code_wrong", error: "wrong code" });

      const ok = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        body: { code: "ABCD-EFGH", label: "CLI" },
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ token: "tok-1", session: SESSION, environment: ENVIRONMENT });

      const refused = await invoke(deps, {
        method: "POST",
        path: "/api/auth/pair",
        body: { code: "BAD" },
      });
      expect(refused.status).toBe(401);
      expect(refused.body).toMatchObject({ error: "wrong code", code: "pairing_code_wrong" });
    });
  });

  describe("POST /api/pair", () => {
    it("rejects non-JSON content-type, invalid DPoP key, and relay QR-only refusals", async () => {
      const { deps, relay } = makeDeps({ phoneRelay: () => relay });

      const badCt = await invoke(deps, {
        method: "POST",
        path: "/api/pair",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(badCt.status).toBe(415);

      const badDpop = await invoke(deps, {
        method: "POST",
        path: "/api/pair",
        body: { credential: "omb_pair_abc", dpopPublicKey: { kty: "RSA" } },
      });
      expect(badDpop.status).toBe(400);
      expect(badDpop.body).toMatchObject({ error: "invalid DPoP public key", code: "pairing_bad_request" });

      relay.pairingRefusal.mockReturnValueOnce("Scan the QR code to pair over relay");
      const qrOnly = await invoke(deps, {
        method: "POST",
        path: "/api/pair",
        body: { code: "ABCD-EFGH" },
      });
      expect(qrOnly.status).toBe(400);
      expect(qrOnly.body).toEqual({ error: "Scan the QR code to pair over relay", code: "pairing_qr_only" });
    });

    it("returns companion PairResponse with relay e2e descriptor on success", async () => {
      const { deps, sessions, relay } = makeDeps({ phoneRelay: () => relay });
      sessions.exchange.mockReturnValueOnce({ ok: true, token: "tok-phone", session: SESSION });
      relay.pairedOver.mockReturnValueOnce({ e2e: { node: "node-1" } });

      const res = await invoke(deps, {
        method: "POST",
        path: "/api/pair",
        body: { credential: "omb_pair_secret", deviceName: "iPhone", pairRequestId: "req-12345678" },
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        token: "tok-phone",
        device: {
          id: "sess-1",
          name: "Phone",
          createdAt: 1_000,
          lastSeenAt: 1_000,
        },
        serverName: "My Mac",
        e2e: { node: "node-1" },
      });
    });
  });
});
