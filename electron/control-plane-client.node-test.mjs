import assert from "node:assert/strict";
import test from "node:test";

import {
  ControlPlaneError,
  createControlPlaneClient,
  normalizeAccountEmail,
  normalizeControlPlaneURL,
} from "./control-plane-client.mjs";

const BASE_URL = "https://accounts.openmausbot.com";
const ACCOUNT_TOKEN = `signed.${"a".repeat(40)}`;
const INSTALL_CREDENTIAL = `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`;
const INSTALL_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const CONNECTOR_TOKEN = `eyJ${"x".repeat(60)}`;

const jsonResponse = (body, { status = 200, headers = {} } = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

test("ControlPlaneError clamps retryAfterMs, validates requestId UUID, and guards tunnel reason", () => {
  const valid = new ControlPlaneError("relay_capable", 409, REQUEST_ID, 60_000, "retired");
  assert.equal(valid.name, "ControlPlaneError");
  assert.equal(valid.code, "relay_capable");
  assert.equal(valid.status, 409);
  assert.equal(valid.requestId, REQUEST_ID);
  assert.equal(valid.retryAfterMs, 60_000);
  assert.equal(valid.tunnel, "retired");

  // Retry-after clamped at 24h; negative/non-integer/NaN values become 0
  const clamped = new ControlPlaneError("rate_limited", 429, "not-a-uuid", 999_999_999, "retired");
  assert.equal(clamped.requestId, "");
  assert.equal(clamped.retryAfterMs, 24 * 60 * 60 * 1_000);
  assert.equal(clamped.tunnel, null);

  const negative = new ControlPlaneError("relay_capable", 409, "", -100, "unknown");
  assert.equal(negative.retryAfterMs, 0);
  assert.equal(negative.tunnel, null);
});

test("normalizeControlPlaneURL and normalizeAccountEmail enforce strict origin and email boundaries", () => {
  assert.equal(normalizeControlPlaneURL("https://accounts.openmausbot.com/"), BASE_URL);
  assert.equal(normalizeControlPlaneURL("http://localhost:8787"), "http://localhost:8787");
  assert.equal(normalizeControlPlaneURL("http://[::1]:8787/"), "http://[::1]:8787");
  assert.equal(normalizeControlPlaneURL("http://127.0.0.1:8787"), "http://127.0.0.1:8787");

  for (const bad of [
    "",
    "   ",
    null,
    123,
    "not-a-url",
    "http://accounts.openmausbot.com",
    "https://accounts.openmausbot.com/v1",
    "https://accounts.openmausbot.com?x=1",
    "https://accounts.openmausbot.com#frag",
    "https://user:pass@accounts.openmausbot.com",
  ]) {
    assert.equal(normalizeControlPlaneURL(bad), "");
  }

  assert.equal(normalizeAccountEmail("  Ada@Example.Test "), "ada@example.test");
  assert.equal(normalizeAccountEmail("a@b.c"), "a@b.c");
  assert.equal(normalizeAccountEmail("missing-domain@"), "");
  assert.equal(normalizeAccountEmail("no-dot@localhost"), "");
  assert.equal(normalizeAccountEmail(`${"a".repeat(250)}@b.com`), "");
  assert.equal(normalizeAccountEmail(null), "");

  assert.throws(
    () => createControlPlaneClient({ baseURL: "http://evil.example" }),
    (err) => err instanceof ControlPlaneError && err.code === "control_plane_unavailable",
  );
});

test("statusErrorCode mapping, retry-after parsing, and 204/empty response handling", async () => {
  const cases = [
    [400, "invalid_request"],
    [422, "invalid_request"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [405, "method_not_allowed"],
    [409, "conflict"],
    [413, "request_too_large"],
    [415, "unsupported_media_type"],
    [429, "rate_limited"],
    [502, "control_plane_unavailable"],
    [418, "request_failed"],
  ];

  for (const [status, expectedCode] of cases) {
    const client = createControlPlaneClient({
      baseURL: BASE_URL,
      fetchImpl: async () =>
        jsonResponse(
          { error: "NOT_VALID_UPPERCASE_CODE" },
          {
            status,
            headers: {
              "x-request-id": REQUEST_ID,
              "retry-after": status === 429 ? "120" : "Wed, 21 Oct 2026 07:28:00 GMT",
            },
          },
        ),
    });
    await assert.rejects(
      () => client.health(),
      (err) =>
        err instanceof ControlPlaneError &&
        err.code === expectedCode &&
        err.status === status &&
        err.requestId === REQUEST_ID &&
        err.retryAfterMs === (status === 429 ? 120_000 : 0),
    );
  }

  // Non-object JSON (array) rejected when allowEmpty is false
  const badShape = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async () => jsonResponse(["unexpected"]),
  });
  await assert.rejects(
    () => badShape.me(ACCOUNT_TOKEN),
    (err) => err instanceof ControlPlaneError && err.code === "invalid_response",
  );
});

test("OTP validation, verifyOTP mismatch rejection, me(), and signOut() guards", async () => {
  const calls = [];
  const client = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, origin: init.headers.get("origin"), auth: init.headers.get("authorization") });
      if (url.endsWith("/api/auth/sign-in/email-otp")) {
        return jsonResponse(
          { user: { id: "u-1", email: "other@example.test" } },
          { headers: { "set-auth-token": ACCOUNT_TOKEN } },
        );
      }
      if (url.endsWith("/v1/me")) {
        return jsonResponse({ user: { id: "u-1", email: "ada@example.test" } });
      }
      return jsonResponse({ ok: true });
    },
  });

  await assert.rejects(() => client.requestOTP("bad-email"), (e) => e.code === "invalid_email");
  await assert.rejects(() => client.verifyOTP("bad-email", "12345678"), (e) => e.code === "invalid_email");
  await assert.rejects(() => client.verifyOTP("ada@example.test", "1234"), (e) => e.code === "invalid_otp");
  await assert.rejects(() => client.verifyOTP("ada@example.test", "1".repeat(40)), (e) => e.code === "invalid_otp");

  // Email mismatch in verifyOTP response must fail closed with invalid_response
  await assert.rejects(
    () => client.verifyOTP("ada@example.test", "1234 5678"),
    (e) => e instanceof ControlPlaneError && e.code === "invalid_response",
  );

  // me() validates token and returns validated user
  await assert.rejects(() => client.me("short"), (e) => e.code === "signed_out" && e.status === 401);
  assert.deepEqual(await client.me(ACCOUNT_TOKEN), { id: "u-1", email: "ada@example.test" });

  // signOut() ignores invalid tokens without network calls and sends Origin header for Better Auth
  const before = calls.length;
  await client.signOut("short");
  assert.equal(calls.length, before);
  await client.signOut(ACCOUNT_TOKEN);
  assert.equal(calls.at(-1).url, `${BASE_URL}/api/auth/sign-out`);
  assert.equal(calls.at(-1).origin, BASE_URL);
  assert.equal(calls.at(-1).auth, `Bearer ${ACCOUNT_TOKEN}`);
});

test("ensureInstallation propagates non-401 outages, falls back on 401, and handles credential validation", async () => {
  // Invalid clientInstanceId fails immediately
  const noopClient = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async () => {
      throw new Error("should not call fetch");
    },
  });
  await assert.rejects(
    () => noopClient.ensureInstallation({ accountToken: ACCOUNT_TOKEN, clientInstanceId: "-bad-leading-dash" }),
    (e) => e.code === "invalid_client_identity",
  );

  // Non-401 error on /v1/installations/self must NOT rotate or re-register
  const outageClient = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async () => jsonResponse({ error: "control_plane_unavailable" }, { status: 503 }),
  });
  await assert.rejects(
    () =>
      outageClient.ensureInstallation({
        accountToken: ACCOUNT_TOKEN,
        currentCredential: INSTALL_CREDENTIAL,
        clientInstanceId: "box-1",
      }),
    (e) => e.code === "control_plane_unavailable" && e.status === 503,
  );

  // 401 on /v1/installations/self falls through to listing and registering a new installation
  const newCred = `omb_install_${"c".repeat(22)}.${"d".repeat(43)}`;
  const seenPaths = [];
  const recoverClient = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      seenPaths.push(`${init.method} ${pathname}`);
      if (pathname === "/v1/installations/self") {
        return jsonResponse({ error: "unauthorized" }, { status: 401 });
      }
      if (pathname === "/v1/installations" && init.method === "GET") {
        return jsonResponse({ installations: [] });
      }
      if (pathname === "/v1/installations" && init.method === "POST") {
        return jsonResponse(
          {
            installation: { id: INSTALL_ID, clientInstanceId: "box-1", name: null, platform: "darwin" },
            credential: newCred,
            credentialExpiresAt: "not-an-integer",
          },
          { status: 201 },
        );
      }
      throw new Error(`unexpected ${pathname}`);
    },
  });

  const recovered = await recoverClient.ensureInstallation({
    accountToken: ACCOUNT_TOKEN,
    currentCredential: INSTALL_CREDENTIAL,
    clientInstanceId: "box-1",
    platform: "darwin",
  });
  assert.deepEqual(seenPaths, ["GET /v1/installations/self", "GET /v1/installations", "POST /v1/installations"]);
  assert.equal(recovered.credential, newCred);
  assert.equal(recovered.credentialExpiresAt, null);
  assert.equal(recovered.installation.name, "This computer");
});

test("getEndpoint, deleteEndpoint, ensureEndpoint, relayToken, and revokeInstallation validate inputs and responses", async () => {
  const requests = [];
  let getEndpointPayload = { endpoint: null };
  const client = createControlPlaneClient({
    baseURL: BASE_URL,
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      requests.push({ method: init.method, pathname, body: init.body ? JSON.parse(init.body) : undefined });
      if (pathname === "/v1/installations/self/endpoint" && init.method === "GET") {
        return jsonResponse(getEndpointPayload);
      }
      if (pathname === "/v1/installations/self/endpoint" && init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (pathname === "/v1/installations/self/endpoint" && init.method === "POST") {
        return jsonResponse({ endpoint: { url: "https://c-edge.openmausbot.com" }, connectorToken: CONNECTOR_TOKEN });
      }
      if (pathname === "/v1/installations/self/relay-token") {
        return jsonResponse({ token: "relay.jwt", hostId: "h1", nodes: [], expiresAt: 100, refreshAfter: 50 });
      }
      if (pathname === `/v1/installations/${INSTALL_ID}` && init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: "not_found" }, { status: 404 });
    },
  });

  // Invalid credentials fail closed with signed_out 401
  await assert.rejects(() => client.getEndpoint("bad"), (e) => e.code === "signed_out" && e.status === 401);
  await assert.rejects(() => client.deleteEndpoint("bad"), (e) => e.code === "signed_out" && e.status === 401);
  await assert.rejects(() => client.ensureEndpoint("bad"), (e) => e.code === "signed_out" && e.status === 401);
  await assert.rejects(
    () => client.relayToken("bad", { appVersion: "1.0.0", devices: { e2e: 1, legacy: 0 } }),
    (e) => e.code === "signed_out" && e.status === 401,
  );
  await assert.rejects(
    () => client.relayToken(INSTALL_CREDENTIAL, { appVersion: "", devices: { e2e: 1, legacy: 0 } }),
    (e) => e.code === "invalid_request",
  );
  await assert.rejects(
    () => client.revokeInstallation(ACCOUNT_TOKEN, "not-a-uuid"),
    (e) => e.code === "signed_out" && e.status === 401,
  );

  // getEndpoint handles null, valid status, unknown status normalization, and invalid HTTP endpoint URL
  assert.equal(await client.getEndpoint(INSTALL_CREDENTIAL), null);

  getEndpointPayload = { endpoint: { url: "https://c-edge.openmausbot.com/", status: "ready" } };
  assert.deepEqual(await client.getEndpoint(INSTALL_CREDENTIAL), {
    url: "https://c-edge.openmausbot.com",
    status: "ready",
  });

  getEndpointPayload = { endpoint: { url: "https://c-edge.openmausbot.com", status: "weird_status" } };
  assert.deepEqual(await client.getEndpoint(INSTALL_CREDENTIAL), {
    url: "https://c-edge.openmausbot.com",
    status: "unknown",
  });

  getEndpointPayload = { endpoint: { url: "http://insecure.example", status: "ready" } };
  await assert.rejects(() => client.getEndpoint(INSTALL_CREDENTIAL), (e) => e.code === "invalid_response");

  // ensureEndpoint bounds legacyDevices (0..100) and drops out-of-range values
  await client.ensureEndpoint(INSTALL_CREDENTIAL, { appVersion: "1.2.3", legacyDevices: 101 });
  assert.deepEqual(requests.at(-1).body, { appVersion: "1.2.3" });
  await client.ensureEndpoint(INSTALL_CREDENTIAL, { appVersion: "1.2.3", legacyDevices: 2 });
  assert.deepEqual(requests.at(-1).body, { appVersion: "1.2.3", legacyDevices: 2 });

  // deleteEndpoint and revokeInstallation succeed on 204 No Content
  await client.deleteEndpoint(INSTALL_CREDENTIAL);
  await client.revokeInstallation(ACCOUNT_TOKEN, INSTALL_ID);
  assert.ok(requests.some((r) => r.method === "DELETE" && r.pathname === "/v1/installations/self/endpoint"));
  assert.ok(requests.some((r) => r.method === "DELETE" && r.pathname === `/v1/installations/${INSTALL_ID}`));
});
