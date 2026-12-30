import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EmailSignIn } from "../account-signin.ts";
import type { PublicSession } from "../sessions.ts";
import { userError } from "../user-errors.ts";
import {
  EMAIL_APP_VERIFY_PATH,
  EMAIL_START_PATH,
  EMAIL_VERIFY_PATH,
  emailSignInRoute,
  refusalCode,
  type EmailSignInRouteDeps,
} from "./email-sign-in.ts";

const EXT_ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const VALID_INSTALLATION = `mbx_${"a".repeat(22)}`;
const ENV_INFO = { id: "env-1", name: "Test Home" };

interface CallResult {
  handled: boolean;
  status: number | undefined;
  body: unknown;
  headers: Map<string, string | string[]>;
  writeHeadCalls: number;
}

function makeRequest(options: { headers?: IncomingHttpHeaders; body?: unknown; remoteAddress?: string } = {}): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage & EventEmitter;
  req.headers = { "content-type": "application/json", host: "home.example.com", ...options.headers };
  req.socket = { remoteAddress: options.remoteAddress ?? "203.0.113.10", remoteFamily: "IPv4" } as IncomingMessage["socket"];
  queueMicrotask(() => {
    if (options.body !== undefined) {
      const payload = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      req.emit("data", Buffer.from(payload, "utf8"));
    }
    req.emit("end");
  });
  return req;
}

async function call(
  deps: EmailSignInRouteDeps,
  path: string,
  options: { method?: string; headers?: IncomingHttpHeaders; body?: unknown; remoteAddress?: string; req?: IncomingMessage } = {},
): Promise<CallResult> {
  const headers = new Map<string, string | string[]>();
  let status: number | undefined;
  let body: unknown;
  let writeHeadCalls = 0;
  const res = {
    setHeader: (name: string, value: string | string[]) => headers.set(name.toLowerCase(), value),
    hasHeader: (name: string) => headers.has(name.toLowerCase()),
    writeHead: (code: number, extra?: Record<string, string>) => {
      writeHeadCalls += 1;
      status = code;
      if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), v);
    },
    end: (chunk?: string) => {
      if (chunk !== undefined) body = JSON.parse(chunk);
    },
  } as unknown as ServerResponse;
  const req = options.req ?? makeRequest(options);
  const handled = await emailSignInRoute(deps, req, res, path, options.method ?? "POST");
  return { handled, status, body, headers, writeHeadCalls };
}

function makeIssued(overrides: Partial<PublicSession> = {}): { token: string; session: PublicSession } {
  const now = Date.now();
  return {
    token: "omb_sess_test_token_123",
    session: {
      id: "sess-1",
      label: "Laptop",
      scopes: ["client"],
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + 3_600_000,
      email: "alice@example.com",
      ...overrides,
    },
  };
}

function makeDeps(overrides: Partial<EmailSignInRouteDeps> = {}) {
  const emailSignIn = {
    enabled: vi.fn<EmailSignIn["enabled"]>(() => true),
    start: vi.fn<EmailSignIn["start"]>(async () => ({ ok: true as const })),
    verify: vi.fn<EmailSignIn["verify"]>(async () => ({
      ok: true as const,
      email: "alice@example.com",
      userId: "user-1",
      scopes: ["client"],
    })),
  };
  const sessions = {
    attemptAllowed: vi.fn<EmailSignInRouteDeps["sessions"]["attemptAllowed"]>(() => ({ ok: true as const })),
    noteFailure: vi.fn<EmailSignInRouteDeps["sessions"]["noteFailure"]>(),
    clearFailures: vi.fn<EmailSignInRouteDeps["sessions"]["clearFailures"]>(),
    issue: vi.fn<EmailSignInRouteDeps["sessions"]["issue"]>(() => makeIssued()),
  };
  const target = vi.fn<EmailSignInRouteDeps["target"]>(() => "home.example.com");
  const environment = vi.fn<EmailSignInRouteDeps["environment"]>(() => ENV_INFO);
  const extensionOrigins = vi.fn<EmailSignInRouteDeps["extensionOrigins"]>(() => new Set([EXT_ORIGIN]));
  const deps: EmailSignInRouteDeps = {
    cloudHome: false,
    emailSignIn,
    sessions,
    cookieName: "omb_session_test",
    environment,
    target,
    extensionOrigins,
    ...overrides,
  };
  return { deps, emailSignIn, sessions, target, environment, extensionOrigins };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("refusalCode", () => {
  it("strips serverError. prefix and converts camelCase and dots to lowercase snake_case", () => {
    expect(refusalCode("serverError.email.codeWrong")).toBe("email_code_wrong");
    expect(refusalCode("serverError.signIn.tooMany")).toBe("sign_in_too_many");
    expect(refusalCode("serverError.email.notSetUp")).toBe("email_not_set_up");
    expect(refusalCode("plain.noPrefixKey2Test")).toBe("plain_no_prefix_key2_test");
  });

  it("returns undefined for undefined", () => {
    expect(refusalCode(undefined)).toBeUndefined();
  });
});

describe("emailSignInRoute", () => {
  describe("route matching", () => {
    it("returns false without writing a response for non-POST methods or non-matching paths", async () => {
      const { deps } = makeDeps();
      for (const [method, path] of [
        ["GET", EMAIL_START_PATH],
        ["PUT", EMAIL_VERIFY_PATH],
        ["GET", EMAIL_APP_VERIFY_PATH],
        ["POST", "/api/auth/email/other"],
        ["POST", "/api/health"],
      ] as const) {
        const res = await call(deps, path, { method });
        expect(res.handled).toBe(false);
        expect(res.writeHeadCalls).toBe(0);
        expect(res.body).toBeUndefined();
      }
    });
  });

  describe("security and pre-check guards", () => {
    it.each([EMAIL_START_PATH, EMAIL_VERIFY_PATH, EMAIL_APP_VERIFY_PATH])(
      "returns 403 cloud_personal on %s when cloudHome is true (before origin/content-type checks)",
      async (path) => {
        const { deps, emailSignIn, sessions, extensionOrigins } = makeDeps({ cloudHome: true });
        const res = await call(deps, path, { headers: { "content-type": "text/plain" } });
        expect(res.handled).toBe(true);
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ ...userError("serverError.cloud.personal"), code: "cloud_personal" });
        expect(extensionOrigins).not.toHaveBeenCalled();
        expect(emailSignIn.enabled).not.toHaveBeenCalled();
        expect(sessions.attemptAllowed).not.toHaveBeenCalled();
      },
    );

    it("rejects app-verify with 403 email_app_not_extension when origin is missing or untrusted", async () => {
      const { deps, emailSignIn } = makeDeps();
      for (const headers of [
        { "content-type": "text/plain" },
        { origin: "https://evil.example.com" },
        { origin: "chrome-extension://untrusted" },
      ]) {
        const res = await call(deps, EMAIL_APP_VERIFY_PATH, { headers });
        expect(res.handled).toBe(true);
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: "only MausBot may use the app sign-in", code: "email_app_not_extension" });
      }
      expect(emailSignIn.enabled).not.toHaveBeenCalled();
    });

    it("returns 415 for non-JSON content-type, including email_app_bad_request only on app-verify", async () => {
      const { deps, emailSignIn } = makeDeps();
      emailSignIn.enabled.mockReturnValue(false);

      const startRes = await call(deps, EMAIL_START_PATH, { headers: { "content-type": "text/plain" } });
      expect(startRes.status).toBe(415);
      expect(startRes.body).toEqual({ error: "send the sign-in request as JSON (content-type: application/json)" });
      expect((startRes.body as Record<string, unknown>).code).toBeUndefined();

      const appRes = await call(deps, EMAIL_APP_VERIFY_PATH, {
        headers: { origin: EXT_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      });
      expect(appRes.status).toBe(415);
      expect(appRes.body).toEqual({
        error: "send the sign-in request as JSON (content-type: application/json)",
        code: "email_app_bad_request",
      });
      expect(emailSignIn.enabled).not.toHaveBeenCalled();
    });

    it("returns 404 email_not_set_up when emailSignIn.enabled() is false (before rate limit)", async () => {
      const { deps, emailSignIn, sessions } = makeDeps();
      emailSignIn.enabled.mockReturnValue(false);
      sessions.attemptAllowed.mockReturnValue({ ok: false, retryAfterMs: 12_500 });

      const res = await call(deps, EMAIL_START_PATH, { headers: { "content-type": "application/json; charset=utf-8" } });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ...userError("serverError.email.notSetUp"), code: "email_not_set_up" });
      expect(sessions.attemptAllowed).not.toHaveBeenCalled();
    });

    it("returns 429 sign_in_too_many with Math.ceil(retryAfterMs / 1000) when rate limited", async () => {
      const { deps, sessions, emailSignIn } = makeDeps();
      sessions.attemptAllowed.mockReturnValue({ ok: false, retryAfterMs: 12_500 });

      const res = await call(deps, EMAIL_START_PATH, {
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "198.51.100.2, 203.0.113.77" },
      });
      expect(sessions.attemptAllowed).toHaveBeenCalledWith("203.0.113.77");
      expect(res.status).toBe(429);
      expect(res.body).toEqual({
        ...userError("serverError.signIn.tooMany", { seconds: 13 }),
        code: "sign_in_too_many",
      });
      expect(emailSignIn.start).not.toHaveBeenCalled();
    });
  });

  describe("EMAIL_START_PATH", () => {
    it("passes parsed string email (or empty string for non-string) and target(req) to start()", async () => {
      const { deps, emailSignIn, target } = makeDeps();
      const req = makeRequest({ body: { email: "alice@example.com" } });
      const okRes = await call(deps, EMAIL_START_PATH, { req });
      expect(target).toHaveBeenCalledWith(req);
      expect(emailSignIn.start).toHaveBeenCalledWith("alice@example.com", "home.example.com");
      expect(okRes.status).toBe(200);
      expect(okRes.body).toEqual({ ok: true });

      const nonStringRes = await call(deps, EMAIL_START_PATH, { body: { email: 42 } });
      expect(emailSignIn.start).toHaveBeenLastCalledWith("", "home.example.com");
      expect(nonStringRes.status).toBe(200);
    });

    it("notes failure only on 403 start failures and maps errorKey to code", async () => {
      const { deps, emailSignIn, sessions } = makeDeps();
      emailSignIn.start.mockResolvedValueOnce({ ok: false, status: 403, ...userError("serverError.email.notAllowed") });
      const res403 = await call(deps, EMAIL_START_PATH, { body: { email: "no@example.com" } });
      expect(sessions.noteFailure).toHaveBeenCalledTimes(1);
      expect(sessions.noteFailure).toHaveBeenCalledWith("203.0.113.10");
      expect(res403.status).toBe(403);
      expect(res403.body).toEqual({ ...userError("serverError.email.notAllowed"), code: "email_not_allowed" });

      for (const [status, key, code] of [
        [400, "serverError.email.invalid", "email_invalid"],
        [429, "serverError.email.tooMany", "email_too_many"],
      ] as const) {
        emailSignIn.start.mockResolvedValueOnce({ ok: false, status, ...userError(key) });
        const res = await call(deps, EMAIL_START_PATH, { body: { email: "bad" } });
        expect(res.status).toBe(status);
        expect(res.body).toEqual({ ...userError(key), code });
      }
      expect(sessions.noteFailure).toHaveBeenCalledTimes(1);
    });
  });

  describe("EMAIL_VERIFY_PATH and EMAIL_APP_VERIFY_PATH", () => {
    it("rejects app-verify with missing/invalid installation or non-chrome platform before verify()", async () => {
      const { deps, emailSignIn } = makeDeps();
      for (const body of [
        { email: "alice@example.com", code: "12345678", platform: "chrome" },
        { email: "alice@example.com", code: "12345678", installation: "mbx_short", platform: "chrome" },
        { email: "alice@example.com", code: "12345678", installation: VALID_INSTALLATION, platform: "firefox" },
      ]) {
        const res = await call(deps, EMAIL_APP_VERIFY_PATH, { headers: { origin: EXT_ORIGIN }, body });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: "the app sign-in needs this copy's installation ID and its platform",
          code: "email_app_bad_request",
        });
      }
      expect(emailSignIn.verify).not.toHaveBeenCalled();
    });

    it("notes failure only on 401/403 verify refusals, warns via console.warn, and returns mapped code", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { deps, emailSignIn, sessions } = makeDeps();
      const cases = [
        [401, userError("serverError.email.codeWrong"), "email_code_wrong", true],
        [403, userError("serverError.email.notAllowed"), "email_not_allowed", true],
        [400, userError("serverError.email.codeFormat"), "email_code_format", false],
        [500, userError("serverError.email.unavailable", { detail: "down" }), "email_unavailable", false],
      ] as const;

      let failures = 0;
      for (const [status, err, code, shouldNote] of cases) {
        emailSignIn.verify.mockResolvedValueOnce({ ok: false, status, ...err });
        const res = await call(deps, EMAIL_VERIFY_PATH, { body: { email: "alice@example.com", code: "00000000" } });
        if (shouldNote) failures += 1;
        expect(sessions.noteFailure).toHaveBeenCalledTimes(failures);
        expect(res.status).toBe(status);
        expect(res.body).toEqual({ ...err, code });
      }
      expect(warn).toHaveBeenCalledTimes(cases.length);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("email sign-in refused from 203.0.113.10:"));
    });

    it("browser verify clears failures, trims label or falls back to UA, sets Secure cookie only on HTTPS, and omits token", async () => {
      const { deps, emailSignIn, sessions } = makeDeps();
      const issued = makeIssued({ label: "My Mac" });
      sessions.issue.mockReturnValue(issued);
      const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0";

      const httpsRes = await call(deps, EMAIL_VERIFY_PATH, {
        headers: { "x-forwarded-proto": "https", "user-agent": ua },
        body: { email: "alice@example.com", code: "12345678", label: "  My Mac  " },
      });
      expect(emailSignIn.verify).toHaveBeenCalledWith("alice@example.com", "12345678");
      expect(sessions.clearFailures).toHaveBeenCalledWith("203.0.113.10");
      expect(sessions.issue).toHaveBeenCalledWith({ label: "My Mac", scopes: ["client"], userId: "user-1", email: "alice@example.com" });
      expect(sessions.issue.mock.calls[0][0]).not.toHaveProperty("installation");
      expect(String(httpsRes.headers.get("set-cookie"))).toContain("omb_session_test=omb_sess_test_token_123");
      expect(String(httpsRes.headers.get("set-cookie"))).toContain("HttpOnly");
      expect(String(httpsRes.headers.get("set-cookie"))).toContain("Secure");
      expect(httpsRes.status).toBe(200);
      expect(httpsRes.body).toEqual({ session: issued.session, environment: ENV_INFO });
      expect((httpsRes.body as Record<string, unknown>).token).toBeUndefined();

      const httpRes = await call(deps, EMAIL_VERIFY_PATH, {
        headers: { "user-agent": ua },
        body: { email: "alice@example.com", code: "12345678", label: "   " },
      });
      expect(sessions.issue).toHaveBeenLastCalledWith({
        label: "Chrome on Mac",
        scopes: ["client"],
        userId: "user-1",
        email: "alice@example.com",
      });
      expect(String(httpRes.headers.get("set-cookie"))).toContain("omb_session_test=omb_sess_test_token_123");
      expect(String(httpRes.headers.get("set-cookie"))).not.toContain("Secure");
    });

    it("app-verify clears failures, passes installation, omits set-cookie, and returns token plus admin/member role", async () => {
      const { deps, emailSignIn, sessions } = makeDeps();
      const adminIssued = makeIssued({ scopes: ["admin", "client"], installation: VALID_INSTALLATION });
      emailSignIn.verify.mockResolvedValueOnce({ ok: true, email: "admin@example.com", userId: "user-admin", scopes: ["admin", "client"] });
      sessions.issue.mockReturnValueOnce(adminIssued);

      const adminRes = await call(deps, EMAIL_APP_VERIFY_PATH, {
        headers: { origin: EXT_ORIGIN, "x-forwarded-proto": "https" },
        body: { email: "admin@example.com", code: "87654321", installation: VALID_INSTALLATION, platform: "chrome", label: "MausBot" },
      });
      expect(sessions.clearFailures).toHaveBeenCalledWith("203.0.113.10");
      expect(sessions.issue).toHaveBeenCalledWith({
        label: "MausBot",
        scopes: ["admin", "client"],
        userId: "user-admin",
        email: "admin@example.com",
        installation: VALID_INSTALLATION,
      });
      expect(adminRes.headers.get("set-cookie")).toBeUndefined();
      expect(adminRes.status).toBe(200);
      expect(adminRes.body).toEqual({ token: adminIssued.token, session: adminIssued.session, environment: ENV_INFO, role: "admin" });

      const memberIssued = makeIssued({ scopes: ["client"], installation: VALID_INSTALLATION });
      sessions.issue.mockReturnValueOnce(memberIssued);
      const memberRes = await call(deps, EMAIL_APP_VERIFY_PATH, {
        headers: { origin: EXT_ORIGIN },
        body: { email: "alice@example.com", code: "12345678", installation: VALID_INSTALLATION, platform: "chrome" },
      });
      expect(memberRes.headers.get("set-cookie")).toBeUndefined();
      expect(memberRes.status).toBe(200);
      expect(memberRes.body).toEqual({ token: memberIssued.token, session: memberIssued.session, environment: ENV_INFO, role: "member" });
    });
  });
});
