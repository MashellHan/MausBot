import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { BotRecord, MessageRecord } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createDesktopControlTestingRoutes, type DesktopControlTestingRouteDeps } from "./desktop-control-testing.ts";
import { PASS } from "./table.ts";

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const SESSION_AUTH: RequestAuth = {
  kind: "session",
  via: "bearer",
  scopes: ["admin", "client"],
  session: {
    id: "sess-1",
    label: "Browser",
    scopes: ["admin", "client"],
    createdAt: "2026-12-05T00:00:00.000Z",
    expiresAt: "2026-12-06T00:00:00.000Z",
    lastSeenAt: "2026-12-05T00:00:00.000Z",
  },
};

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
}

async function invoke(
  deps: DesktopControlTestingRouteDeps,
  input: { method: string; path: string; body?: unknown; auth?: RequestAuth; headers?: Record<string, string | string[]> },
): Promise<InvokeResult> {
  const handler = createDesktopControlTestingRoutes(deps);
  let status: number | undefined;
  let replyBody: unknown;
  const url = new URL(input.path, "http://127.0.0.1");
  const out = await handler({
    req: { headers: input.headers ?? {} } as unknown as IncomingMessage,
    res: {} as ServerResponse,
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
  return { passed: out === PASS, status, body: replyBody };
}

function makeDeps(overrides: Partial<DesktopControlTestingRouteDeps> = {}) {
  const sharedComputerControl = {
    acquire: vi.fn(() => null as string | null),
    release: vi.fn(),
    renew: vi.fn(),
  };
  const orgLibrary = {
    applyRelay: vi.fn(() => ({ ok: true as const })),
    settled: vi.fn(async () => {}),
    lastReport: vi.fn(() => ({ applied: 1 })),
  };
  const activeInternalGenerationByThread = new Map<string, string>();
  const standInRoots = new Set<string>();
  const coordinator = {
    node: vi.fn(() => undefined as { status: string } | undefined),
    beginTurn: vi.fn(),
  };
  const bot = { id: "bot-1", name: "Helper", threadId: "thread-1" } as unknown as BotRecord;
  const latestMessage = { role: "user", kind: "text", text: "Check status" } as unknown as MessageRecord;
  const beginInternalCapabilityGeneration = vi.fn(() => "gen-new");
  const mintInternalCapability = vi.fn(() => "cap-token-123");

  const deps: DesktopControlTestingRouteDeps = {
    sharedComputersEnabled: () => true,
    desktopManaged: false,
    sharedComputerControl,
    computerRefusal: () => null,
    orgLibrary: () => orgLibrary as unknown as ReturnType<DesktopControlTestingRouteDeps["orgLibrary"]>,
    maxCommsDepth: 1,
    store: {
      bot: (id) => (id === "bot-1" ? bot : undefined),
      activePath: () => [latestMessage],
      projectBotForTask: () => undefined,
    },
    activeInternalGenerationByThread,
    standInRoots,
    coordinator: coordinator as unknown as DesktopControlTestingRouteDeps["coordinator"],
    beginInternalCapabilityGeneration,
    connectorThread: () => undefined,
    handoffOpener: () => undefined,
    delegatedRoomLevel: () => "ask",
    approvalModeForTurn: () => "auto",
    requestWorkOrigin: () => ({ kind: "user" }) as ReturnType<DesktopControlTestingRouteDeps["requestWorkOrigin"]>,
    mintInternalCapability,
    env: () => ({}),
    ...overrides,
  };

  return {
    deps,
    sharedComputerControl,
    orgLibrary,
    activeInternalGenerationByThread,
    standInRoots,
    coordinator,
    beginInternalCapabilityGeneration,
    mintInternalCapability,
  };
}

describe("createDesktopControlTestingRoutes", () => {
  it("passes unrelated routes and disabled shared-computer-control requests", async () => {
    const { deps } = makeDeps({ sharedComputersEnabled: () => false, desktopManaged: false });
    expect((await invoke(deps, { method: "GET", path: "/api/health" })).passed).toBe(true);
    expect((await invoke(deps, { method: "POST", path: "/api/desktop/shared-computer-control", body: {} })).passed).toBe(true);
  });

  describe("POST /api/desktop/shared-computer-control", () => {
    it("rejects non-loopback auth, validates lease body, and handles acquire/renew/release", async () => {
      const { deps, sharedComputerControl } = makeDeps();
      const id = randomUUID();

      const nonLoopback = await invoke(deps, {
        method: "POST",
        path: "/api/desktop/shared-computer-control",
        auth: SESSION_AUTH,
        body: { id, action: "acquire" },
      });
      expect(nonLoopback.status).toBe(403);

      const badBody = await invoke(deps, {
        method: "POST",
        path: "/api/desktop/shared-computer-control",
        body: { id: "not-a-uuid", action: "acquire" },
      });
      expect(badBody.status).toBe(400);

      expect((await invoke(deps, { method: "POST", path: "/api/desktop/shared-computer-control", body: { id, action: "acquire" } })).status).toBe(200);
      expect((await invoke(deps, { method: "POST", path: "/api/desktop/shared-computer-control", body: { id, action: "renew" } })).status).toBe(200);
      expect((await invoke(deps, { method: "POST", path: "/api/desktop/shared-computer-control", body: { id, action: "release" } })).status).toBe(200);
      expect(sharedComputerControl.acquire).toHaveBeenCalledWith(id);
      expect(sharedComputerControl.renew).toHaveBeenCalledWith(id);
      expect(sharedComputerControl.release).toHaveBeenCalledWith(id);
    });

    it("returns 403 for managed policy refusal and 409 when busy", async () => {
      const id = randomUUID();
      const refused = makeDeps({ computerRefusal: () => "Blocked by organization policy" });
      const refusedRes = await invoke(refused.deps, {
        method: "POST",
        path: "/api/desktop/shared-computer-control",
        body: { id, action: "acquire" },
      });
      expect(refusedRes.status).toBe(403);
      expect(refusedRes.body).toEqual({ error: "Blocked by organization policy", code: "managed_policy" });

      const busy = makeDeps();
      busy.sharedComputerControl.acquire.mockReturnValue("Helper is using this computer");
      const busyRes = await invoke(busy.deps, {
        method: "POST",
        path: "/api/desktop/shared-computer-control",
        body: { id, action: "acquire" },
      });
      expect(busyRes.status).toBe(409);
      expect(busyRes.body).toEqual({ error: "Helper is using this computer", code: "bot" });
    });
  });

  describe("POST /api/testing/org-library", () => {
    it("returns 404 when key is short, missing, or mismatched", async () => {
      const { deps } = makeDeps({ env: () => ({ OMB_TEST_ORG_LIBRARY_KEY: "short" }) });
      const shortKey = await invoke(deps, {
        method: "POST",
        path: "/api/testing/org-library",
        headers: { "x-openmausbot-test-org-library": "short" },
      });
      expect(shortKey.status).toBe(404);
    });

    it("applies relay library when key matches", async () => {
      const key = "a".repeat(32);
      const { deps, orgLibrary } = makeDeps({ env: () => ({ OMB_TEST_ORG_LIBRARY_KEY: key }) });
      const res = await invoke(deps, {
        method: "POST",
        path: "/api/testing/org-library",
        headers: { "x-openmausbot-test-org-library": key },
        body: { library: { version: 1 } },
      });
      expect(res.status).toBe(200);
      expect(orgLibrary.applyRelay).toHaveBeenCalledWith({ version: 1 });
      expect(orgLibrary.settled).toHaveBeenCalledTimes(1);
      expect(res.body).toEqual({ ok: true, report: { applied: 1 } });
    });
  });

  describe("POST /api/testing/internal-capability", () => {
    it("returns 404 without matching key and 400 for invalid payload or unknown bot", async () => {
      const key = "cap-test-key";
      const { deps } = makeDeps({ env: () => ({ OMB_TEST_INTERNAL_CAPABILITY_KEY: key }) });

      expect((await invoke(deps, { method: "POST", path: "/api/testing/internal-capability", body: {} })).status).toBe(404);
      expect(
        (
          await invoke(deps, {
            method: "POST",
            path: "/api/testing/internal-capability",
            headers: { "x-openmausbot-test-capability": key },
            body: { botId: "missing", threadId: "thread-1" },
          })
        ).status,
      ).toBe(400);
    });

    it("begins a stand-in root turn and mints capability token when no live generation exists", async () => {
      const key = "cap-test-key";
      const { deps, standInRoots, coordinator, mintInternalCapability } = makeDeps({
        env: () => ({ OMB_TEST_INTERNAL_CAPABILITY_KEY: key }),
      });

      const res = await invoke(deps, {
        method: "POST",
        path: "/api/testing/internal-capability",
        headers: { "x-openmausbot-test-capability": key },
        body: { botId: "bot-1", threadId: "thread-1", kind: "data", deliversSavedFiles: true },
      });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ token: "cap-token-123" });
      expect(standInRoots.has("gen-new")).toBe(true);
      expect(coordinator.beginTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "gen-new",
          address: { botId: "bot-1", threadId: "thread-1" },
          brief: "Check status",
          level: "auto",
        }),
      );
      expect(mintInternalCapability).toHaveBeenCalledWith(
        expect.objectContaining({
          botId: "bot-1",
          threadId: "thread-1",
          kind: "data",
          deliversSavedFiles: true,
          generation: "gen-new",
        }),
      );
    });

    it("reuses active live generation without creating a stand-in root", async () => {
      const key = "cap-test-key";
      const { deps, activeInternalGenerationByThread, coordinator, beginInternalCapabilityGeneration, mintInternalCapability } = makeDeps({
        env: () => ({ OMB_TEST_INTERNAL_CAPABILITY_KEY: key }),
      });
      activeInternalGenerationByThread.set("thread-1", "gen-live");
      coordinator.node.mockReturnValue({ status: "running" });

      const res = await invoke(deps, {
        method: "POST",
        path: "/api/testing/internal-capability",
        headers: { "x-openmausbot-test-capability": key },
        body: { botId: "bot-1", threadId: "thread-1" },
      });

      expect(res.status).toBe(201);
      expect(beginInternalCapabilityGeneration).not.toHaveBeenCalled();
      expect(coordinator.beginTurn).not.toHaveBeenCalled();
      expect(mintInternalCapability).toHaveBeenCalledWith(expect.objectContaining({ generation: "gen-live" }));
    });
  });
});
