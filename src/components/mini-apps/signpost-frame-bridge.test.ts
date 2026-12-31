// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MiniAppDocument, MiniAppState } from "../../../shared/mini-apps";

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}));

vi.mock("@/state/store", async () => {
  const { ApiError } = await import("@/state/api");
  return {
    api: apiMock,
    ApiError,
  };
});

import { ApiError } from "@/state/api";
import {
  SIGNPOST_BRIDGE_TIMEOUT_MS,
  SIGNPOST_MINI_APP_SLUG,
  handleSignpostFrameMessage,
  handleVaultFrameMessage,
} from "./signpost-frame-bridge";

function makeDoc(overrides: Partial<MiniAppDocument["app"]> = {}): MiniAppDocument {
  return {
    app: {
      id: "app/signpost-1",
      slug: SIGNPOST_MINI_APP_SLUG,
      title: "Signpost",
      description: "",
      status: "active",
      revision: 3,
      templateVersion: 1,
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
    html: "<html></html>",
    bindings: [],
  } as unknown as MiniAppDocument;
}

function makeState(overrides: Partial<MiniAppState> = {}): MiniAppState {
  return {
    appId: "app/signpost-1",
    status: "active",
    revision: 3,
    templateVersion: 1,
    data: [],
    ...overrides,
  } as unknown as MiniAppState;
}

function makeEvent(data: unknown, origin = "null"): MessageEvent {
  return { data, origin } as unknown as MessageEvent;
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

describe("src/components/mini-apps/signpost-frame-bridge", () => {
  let postToFrame: ReturnType<typeof vi.fn<(message: Record<string, unknown>) => void>>;
  let onRevoked: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    vi.clearAllMocks();
    postToFrame = vi.fn<(message: Record<string, unknown>) => void>();
    onRevoked = vi.fn<() => void>();
  });

  describe("handleVaultFrameMessage", () => {
    it("ignores non-protocol or unrelated messages and swallows missing/overlong ids", () => {
      const document = makeDoc({ slug: "knowledge-base" });
      const state = makeState();
      const base = { document, state, canRunFrame: true, isActive: () => true, postToFrame, onRevoked };

      expect(handleVaultFrameMessage({ ...base, event: makeEvent(null) })).toBe(false);
      expect(handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 2, type: "vault-read", id: "1" }) })).toBe(false);
      expect(handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "signpost-run", id: "1" }) })).toBe(false);

      expect(handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-read", id: "" }) })).toBe(true);
      expect(handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-read", id: "x".repeat(101) }) })).toBe(true);
      expect(apiMock).not.toHaveBeenCalled();
      expect(postToFrame).not.toHaveBeenCalled();
    });

    it("rejects vault requests failing origin, capability, status, revision, or slug guards", () => {
      const cases = [
        { origin: "https://evil.example", canRunFrame: true, doc: makeDoc({ slug: "knowledge-base" }), state: makeState() },
        { origin: "null", canRunFrame: false, doc: makeDoc({ slug: "knowledge-base" }), state: makeState() },
        { origin: "null", canRunFrame: true, doc: makeDoc({ slug: "knowledge-base", status: "archived" }), state: makeState() },
        { origin: "null", canRunFrame: true, doc: makeDoc({ slug: "knowledge-base" }), state: makeState({ revision: 99 }) },
        { origin: "null", canRunFrame: true, doc: makeDoc({ slug: "other-app" }), state: makeState() },
      ];

      cases.forEach((c, idx) => {
        const handled = handleVaultFrameMessage({
          event: makeEvent({ mausMiniApp: 1, type: "vault-read", id: `v-${idx}` }, c.origin),
          document: c.doc,
          state: c.state,
          canRunFrame: c.canRunFrame,
          isActive: () => true,
          postToFrame,
          onRevoked,
        });
        expect(handled).toBe(true);
        expect(postToFrame).toHaveBeenLastCalledWith({
          mausMiniApp: 1,
          type: "vault-result",
          id: `v-${idx}`,
          error: "Knowledge-base vault is unavailable.",
        });
      });
      expect(apiMock).not.toHaveBeenCalled();
    });

    it("routes vault-read, vault-write, and vault-delete to encoded /vault endpoint, validates doc object, and triggers onRevoked on 401/403", async () => {
      const document = makeDoc({ id: "app/kb 1", slug: "knowledge-base" });
      const state = makeState({ appId: "app/kb 1" });
      let active = true;
      const base = { document, state, canRunFrame: true, isActive: () => active, postToFrame, onRevoked };

      // Invalid doc payload for vault-write
      handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-write", id: "w-bad", doc: ["not-obj"] }) });
      expect(postToFrame).toHaveBeenLastCalledWith({
        mausMiniApp: 1,
        type: "vault-result",
        id: "w-bad",
        error: "Vault document payload must be an object.",
      });
      expect(apiMock).not.toHaveBeenCalled();

      // Successful vault-read + vault-write + vault-delete
      apiMock
        .mockResolvedValueOnce({ files: ["a.md"] })
        .mockResolvedValueOnce({ saved: true })
        .mockRejectedValueOnce(new ApiError("Forbidden", 403));

      handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-read", id: "r1" }) });
      handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-write", id: "w1", doc: { path: "a.md" } }) });
      handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-delete", id: "d1", filePath: "a.md" }) });
      await flush();

      expect(apiMock).toHaveBeenNthCalledWith(1, "/api/mini-apps/app%2Fkb%201/vault", { method: "GET", timeoutMs: 15_000 });
      expect(apiMock).toHaveBeenNthCalledWith(2, "/api/mini-apps/app%2Fkb%201/vault", {
        method: "PUT",
        body: JSON.stringify({ path: "a.md" }),
        timeoutMs: 15_000,
      });
      expect(apiMock).toHaveBeenNthCalledWith(3, "/api/mini-apps/app%2Fkb%201/vault", {
        method: "DELETE",
        body: JSON.stringify({ filePath: "a.md" }),
        timeoutMs: 15_000,
      });
      expect(onRevoked).toHaveBeenCalledTimes(1);
      expect(postToFrame).toHaveBeenCalledWith({ mausMiniApp: 1, type: "vault-result", id: "r1", result: { files: ["a.md"] } });
      expect(postToFrame).toHaveBeenCalledWith({ mausMiniApp: 1, type: "vault-result", id: "w1", result: { saved: true } });
      expect(postToFrame).toHaveBeenCalledWith({ mausMiniApp: 1, type: "vault-result", id: "d1", error: "Forbidden" });

      // Suppresses reply when frame became inactive mid-flight
      let resolveLate!: (value: unknown) => void;
      apiMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
      handleVaultFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "vault-read", id: "r-late" }) });
      active = false;
      resolveLate({ files: [] });
      await flush();
      expect(postToFrame).not.toHaveBeenCalledWith(expect.objectContaining({ id: "r-late" }));
    });
  });

  describe("handleSignpostFrameMessage", () => {
    it("enforces null origin, state/app/revision match, and excludes dashboard/native/template apps", () => {
      const ineligible = [
        { origin: "https://example.com", canRunFrame: true, doc: makeDoc(), state: makeState() },
        { origin: "null", canRunFrame: true, doc: makeDoc(), state: makeState({ appId: "other-id" }) },
        { origin: "null", canRunFrame: true, doc: makeDoc({ dashboardIdentity: "usage" }), state: makeState() },
        { origin: "null", canRunFrame: true, doc: makeDoc({ nativeIdentity: "hongguo" }), state: makeState() },
        { origin: "null", canRunFrame: true, doc: makeDoc({ shippedTemplateKind: "bookkeeping" }), state: makeState() },
      ];

      ineligible.forEach((c, idx) => {
        const handled = handleSignpostFrameMessage({
          event: makeEvent({ mausMiniApp: 1, type: "signpost-snapshot", id: `s-${idx}` }, c.origin),
          document: c.doc,
          state: c.state,
          canRunFrame: c.canRunFrame,
          isActive: () => true,
          postToFrame,
          onRevoked,
        });
        expect(handled).toBe(true);
        expect(postToFrame).toHaveBeenLastCalledWith({
          mausMiniApp: 1,
          type: "signpost-result",
          id: `s-${idx}`,
          error: "Signpost host bridge is unavailable.",
          code: "signpost_unavailable",
          status: 403,
        });
      });
      expect(apiMock).not.toHaveBeenCalled();
    });

    it("routes signpost-snapshot and signpost-run, validates payload object, forwards ApiError code/status, and revokes on 401", async () => {
      const document = makeDoc();
      const state = makeState();
      const base = { document, state, canRunFrame: true, isActive: () => true, postToFrame, onRevoked };

      // Invalid payload on signpost-run -> 400 signpost_invalid_request
      handleSignpostFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "signpost-run", id: "bad-p", payload: "oops" }) });
      expect(postToFrame).toHaveBeenLastCalledWith({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "bad-p",
        error: "Signpost request payload must be an object.",
        code: "signpost_invalid_request",
        status: 400,
      });

      apiMock
        .mockResolvedValueOnce({ accounts: [] })
        .mockRejectedValueOnce(new ApiError("Expired session", 401, { code: "session_expired" }))
        .mockRejectedValueOnce("non-error failure");

      handleSignpostFrameMessage({ ...base, event: makeEvent({ mausMiniApp: 1, type: "signpost-snapshot", id: "snap-1" }) });
      handleSignpostFrameMessage({
        ...base,
        event: makeEvent({ mausMiniApp: 1, type: "signpost-run", id: "run-1", payload: { action: "check" } }),
      });
      handleSignpostFrameMessage({
        ...base,
        event: makeEvent({ mausMiniApp: 1, type: "signpost-run", id: "run-2", payload: { action: "probe" } }),
      });
      await flush();

      expect(apiMock).toHaveBeenNthCalledWith(1, "/api/mini-apps/app%2Fsignpost-1/signpost", {
        method: "GET",
        timeoutMs: SIGNPOST_BRIDGE_TIMEOUT_MS,
      });
      expect(apiMock).toHaveBeenNthCalledWith(2, "/api/mini-apps/app%2Fsignpost-1/signpost", {
        method: "POST",
        body: JSON.stringify({ action: "check" }),
        timeoutMs: SIGNPOST_BRIDGE_TIMEOUT_MS,
      });
      expect(onRevoked).toHaveBeenCalledTimes(1);
      expect(postToFrame).toHaveBeenCalledWith({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "snap-1",
        result: { accounts: [] },
      });
      expect(postToFrame).toHaveBeenCalledWith({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "run-1",
        error: "Expired session",
        code: "session_expired",
        status: 401,
      });
      expect(postToFrame).toHaveBeenCalledWith({
        mausMiniApp: 1,
        type: "signpost-result",
        id: "run-2",
        error: "Signpost operation failed.",
      });
    });
  });
});
