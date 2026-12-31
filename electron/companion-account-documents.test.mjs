import { describe, expect, it } from "vitest";
import {
  COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD,
  COMPANION_ACCOUNT_EMAIL_FIELD,
  COMPANION_ACCOUNT_TOKEN_FIELD,
  COMPANION_ACCOUNT_USER_ID_FIELD,
  COMPANION_CLIENT_INSTANCE_FIELD,
  COMPANION_ENDPOINT_PAUSED_FIELD,
  COMPANION_ENDPOINT_RELEASE_PENDING_FIELD,
  COMPANION_INSTALLATION_CREDENTIAL_FIELD,
  COMPANION_INSTALLATION_EXPIRY_FIELD,
  COMPANION_INSTALLATION_ID_FIELD,
  COMPANION_TUNNEL_RETIRED_FIELD,
  COMPANION_TUNNEL_WAITING_FIELD,
  UUID,
  accountProblem,
  companionAccountCleanupPending,
  companionTunnelRetired,
  ownString,
  publicState,
  storedAccount,
  withAuthenticatedAccount,
  withInstallationCredentials,
  withProvisionedAccount,
  withoutCompanionAccount,
} from "./companion-account-documents.mjs";
import {
  MANAGED_COMPANION_ENDPOINT_FIELD,
  MANAGED_COMPANION_ORIGIN_VERSION,
  MANAGED_COMPANION_ORIGIN_VERSION_FIELD,
  MANAGED_COMPANION_RELEASE_AT_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
} from "./managed-companion-tunnel.mjs";

const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const OTHER_UUID = "aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee";
const VALID_CREDENTIAL = `omb_install_${"A".repeat(22)}.${"B".repeat(43)}`;
const VALID_CONNECTOR_TOKEN = "connector_token_".padEnd(64, "x");

describe("electron/companion-account-documents", () => {
  describe("ownString and UUID helpers", () => {
    it("reads string fields safely and validates UUID v1-v8 format", () => {
      expect(ownString({ a: "ok", n: 42 }, "a")).toBe("ok");
      expect(ownString({ a: "ok", n: 42 }, "n")).toBe("");
      expect(ownString(null, "a")).toBe("");
      expect(ownString(undefined, "a")).toBe("");
      expect(UUID.test(VALID_UUID)).toBe(true);
      expect(UUID.test("not-a-uuid")).toBe(false);
    });
  });

  describe("storedAccount", () => {
    it("normalizes email, preserves valid installation fields, and drops malformed installation values", () => {
      const valid = storedAccount({
        [COMPANION_ACCOUNT_EMAIL_FIELD]: "  User@Example.COM ",
        [COMPANION_ACCOUNT_USER_ID_FIELD]: "usr_123",
        [COMPANION_ACCOUNT_TOKEN_FIELD]: "tok_abc",
        [COMPANION_INSTALLATION_ID_FIELD]: VALID_UUID,
        [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: VALID_CREDENTIAL,
      });
      expect(valid).toEqual({
        email: "user@example.com",
        userId: "usr_123",
        accountToken: "tok_abc",
        installationId: VALID_UUID,
        installationCredential: VALID_CREDENTIAL,
      });

      const sanitized = storedAccount({
        [COMPANION_ACCOUNT_EMAIL_FIELD]: "user@example.com",
        [COMPANION_ACCOUNT_USER_ID_FIELD]: "usr_123",
        [COMPANION_INSTALLATION_ID_FIELD]: "bad-id",
        [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: "omb_install_short.bad",
      });
      expect(sanitized).toEqual({
        email: "user@example.com",
        userId: "usr_123",
        accountToken: "",
        installationId: "",
        installationCredential: "",
      });
    });

    it("returns null when email is invalid, userId is empty, or userId exceeds 256 chars", () => {
      expect(storedAccount(null)).toBeNull();
      expect(storedAccount({ [COMPANION_ACCOUNT_EMAIL_FIELD]: "bad-email", [COMPANION_ACCOUNT_USER_ID_FIELD]: "u1" })).toBeNull();
      expect(storedAccount({ [COMPANION_ACCOUNT_EMAIL_FIELD]: "a@b.co", [COMPANION_ACCOUNT_USER_ID_FIELD]: "" })).toBeNull();
      expect(
        storedAccount({
          [COMPANION_ACCOUNT_EMAIL_FIELD]: "a@b.co",
          [COMPANION_ACCOUNT_USER_ID_FIELD]: "u".repeat(257),
        }),
      ).toBeNull();
    });
  });

  describe("cleanup and tunnel retired flags", () => {
    it("reports cleanupPending only for strict boolean true and tunnelRetired only when signed in without active tunnel", () => {
      expect(companionAccountCleanupPending({ [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true })).toBe(true);
      expect(companionAccountCleanupPending({ [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: "true" })).toBe(false);
      expect(companionAccountCleanupPending(undefined)).toBe(false);

      const baseSignedIn = {
        [COMPANION_ACCOUNT_EMAIL_FIELD]: "user@example.com",
        [COMPANION_ACCOUNT_USER_ID_FIELD]: "usr_1",
        [COMPANION_TUNNEL_RETIRED_FIELD]: true,
      };
      expect(companionTunnelRetired(baseSignedIn)).toBe(true);
      expect(companionTunnelRetired({ [COMPANION_TUNNEL_RETIRED_FIELD]: true })).toBe(false);
      expect(
        companionTunnelRetired({
          ...baseSignedIn,
          [MANAGED_COMPANION_ENDPOINT_FIELD]: "https://host.example.com",
          [MANAGED_COMPANION_TOKEN_FIELD]: VALID_CONNECTOR_TOKEN,
          [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
        }),
      ).toBe(false);
    });
  });

  describe("document transitions", () => {
    it("withInstallationCredentials stores integer expiry and deletes non-integer expiry", () => {
      const withExpiry = withInstallationCredentials(
        { existing: 1 },
        { installation: { id: VALID_UUID }, credential: VALID_CREDENTIAL, credentialExpiresAt: 1_700_000_000 },
      );
      expect(withExpiry).toEqual({
        existing: 1,
        [COMPANION_INSTALLATION_ID_FIELD]: VALID_UUID,
        [COMPANION_INSTALLATION_CREDENTIAL_FIELD]: VALID_CREDENTIAL,
        [COMPANION_INSTALLATION_EXPIRY_FIELD]: 1_700_000_000,
      });

      const cleared = withInstallationCredentials(withExpiry, {
        installation: { id: OTHER_UUID },
        credential: VALID_CREDENTIAL,
        credentialExpiresAt: Number.NaN,
      });
      expect(cleared[COMPANION_INSTALLATION_ID_FIELD]).toBe(OTHER_UUID);
      expect(COMPANION_INSTALLATION_EXPIRY_FIELD in cleared).toBe(false);
    });

    it("withAuthenticatedAccount preserves valid clientInstanceId, fills missing/invalid one, and toggles cleanupPending", () => {
      const initial = withAuthenticatedAccount(
        { [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true },
        {
          accountToken: "tok_1",
          user: { id: "u1", email: "user@example.com" },
          clientInstanceId: VALID_UUID,
        },
      );
      expect(initial[COMPANION_CLIENT_INSTANCE_FIELD]).toBe(VALID_UUID);
      expect(COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD in initial).toBe(false);

      const preserved = withAuthenticatedAccount(initial, {
        accountToken: "tok_2",
        user: { id: "u2", email: "other@example.com" },
        clientInstanceId: OTHER_UUID,
        preserveCleanupPending: true,
      });
      expect(preserved[COMPANION_CLIENT_INSTANCE_FIELD]).toBe(VALID_UUID);
      expect(preserved[COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]).toBe(true);
    });

    it("withProvisionedAccount writes tunnel + account fields and clears stale pending/paused/retired flags", () => {
      const provisioned = withProvisionedAccount(
        {
          unrelatedKey: "keep",
          [COMPANION_CLIENT_INSTANCE_FIELD]: VALID_UUID,
          [COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD]: true,
          [COMPANION_ENDPOINT_RELEASE_PENDING_FIELD]: true,
          [COMPANION_ENDPOINT_PAUSED_FIELD]: true,
          [COMPANION_TUNNEL_RETIRED_FIELD]: true,
          [COMPANION_TUNNEL_WAITING_FIELD]: true,
          [MANAGED_COMPANION_RELEASE_AT_FIELD]: 12345,
        },
        {
          accountToken: "tok_live",
          user: { id: "u_live", email: "live@example.com" },
          installation: {
            installation: { id: OTHER_UUID },
            credential: VALID_CREDENTIAL,
            credentialExpiresAt: 1_800_000_000,
          },
          provision: {
            endpoint: { url: "https://tunnel.example.com/" },
            connectorToken: VALID_CONNECTOR_TOKEN,
          },
        },
      );

      expect(provisioned.unrelatedKey).toBe("keep");
      expect(provisioned[COMPANION_ACCOUNT_TOKEN_FIELD]).toBe("tok_live");
      expect(provisioned[MANAGED_COMPANION_ENDPOINT_FIELD]).toBe("https://tunnel.example.com");
      expect(provisioned[MANAGED_COMPANION_ORIGIN_VERSION_FIELD]).toBe(MANAGED_COMPANION_ORIGIN_VERSION);
      for (const clearedField of [
        COMPANION_ACCOUNT_CLEANUP_PENDING_FIELD,
        COMPANION_ENDPOINT_RELEASE_PENDING_FIELD,
        COMPANION_ENDPOINT_PAUSED_FIELD,
        COMPANION_TUNNEL_RETIRED_FIELD,
        COMPANION_TUNNEL_WAITING_FIELD,
        MANAGED_COMPANION_RELEASE_AT_FIELD,
      ]) {
        expect(clearedField in provisioned).toBe(false);
      }

      // Sign-out removes companion + tunnel fields while preserving clientInstanceId and unrelated secrets
      const signedOut = withoutCompanionAccount(provisioned);
      expect(signedOut).toEqual({
        unrelatedKey: "keep",
        [COMPANION_CLIENT_INSTANCE_FIELD]: VALID_UUID,
      });
    });
  });

  describe("accountProblem and publicState", () => {
    it("maps known control-plane error codes and falls back to failed for unknown codes", () => {
      expect(accountProblem("control_plane_unavailable")).toBe("unreachable");
      expect(accountProblem("invalid_otp")).toBe("sign_in");
      expect(accountProblem("endpoint_capacity")).toBe("busy");
      expect(accountProblem("installation_limit_reached")).toBe("limit");
      expect(accountProblem("update_required")).toBe("update");
      expect(accountProblem("never_seen_before")).toBe("failed");
      expect(accountProblem(undefined)).toBe("failed");
    });

    it("freezes publicState and strictly filters problem, endpoint, email, message length, flags, and retryAt", () => {
      const ok = publicState({
        available: 1,
        status: "connected",
        email: "  Ada@Example.COM ",
        endpoint: "https://phone.example.com/",
        message: "Connected cleanly",
        paused: true,
        tunnelRetired: true,
        problem: "busy",
        retryAt: 1_750_000_000,
      });
      expect(Object.isFrozen(ok)).toBe(true);
      expect(ok).toEqual({
        available: true,
        status: "connected",
        problem: "busy",
        paused: true,
        tunnelRetired: true,
        email: "ada@example.com",
        endpoint: "https://phone.example.com",
        message: "Connected cleanly",
        retryAt: 1_750_000_000,
      });

      const rejected = publicState({
        available: 0,
        status: "error",
        email: "not-an-email",
        endpoint: "http://insecure.example.com/",
        message: "x".repeat(281),
        paused: "yes",
        tunnelRetired: 1,
        problem: "raw_internal_error_code",
        retryAt: 12.5,
      });
      expect(rejected).toEqual({ available: false, status: "error" });

      expect(publicState({ available: true, status: "signed_in", endpoint: "https://a.example.com/path" }).endpoint).toBeUndefined();
      expect(publicState({ available: true, status: "signed_in", endpoint: "https://a.example.com/?q=1" }).endpoint).toBeUndefined();
      expect(publicState({ available: true, status: "signed_in", message: "" }).message).toBeUndefined();
    });
  });
});
