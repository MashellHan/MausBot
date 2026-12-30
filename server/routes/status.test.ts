import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as activity from "../activity.ts";
import * as adminActivity from "../admin-activity.ts";
import * as brand from "../brand.ts";
import * as browserEngine from "../browser-engine.ts";
import { DATA_DIR, EVENTS_DIR, NATIVE_DIR, type AppConfig } from "../config.ts";
import * as decisionLog from "../decision-log.ts";
import * as nativeDriver from "../drivers/native.ts";
import * as enterprise from "../enterprise.ts";
import * as fleetClient from "../fleet-client.ts";
import * as includedServices from "../included-services.ts";
import * as keyRejections from "../key-rejections.ts";
import * as planUsage from "../plan-usage.ts";
import * as providerKeyCheck from "../provider-key-check.ts";
import * as research from "../research.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord, GroupRecord, TaskRecord } from "../store.ts";
import * as threadEvents from "../thread-events.ts";
import type { ConfigStatus } from "./config.ts";
import { createStatusRoutes, type StatusRouteDeps } from "./status.ts";
import { PASS, type RouteContext } from "./table.ts";

vi.mock("../activity.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../activity.ts")>();
  return { ...actual, readBotActivity: vi.fn(() => []) };
});

vi.mock("../admin-activity.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../admin-activity.ts")>();
  return {
    ...actual,
    flushAdminActivity: vi.fn(async () => undefined),
    readAdminActivityRange: vi.fn(() => []),
  };
});

vi.mock("../brand.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../brand.ts")>();
  return {
    ...actual,
    loadBrand: vi.fn(() => ({
      brand: { name: "AcmeBot" },
      source: "file" as const,
      file: "/srv/data/brand.json",
      notice: "internal loader note",
    })),
    publicBrandResponse: vi.fn(() => ({
      brand: { name: "AcmeBot" },
      source: "file" as const,
    })),
  };
});

vi.mock("../browser-engine.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser-engine.ts")>();
  return {
    ...actual,
    browserEngineStatus: vi.fn(() => ({
      kind: "unavailable" as const,
      reason: "agent-browser is not installed on this machine yet",
      installable: true,
    })),
    resolveAgentBrowserBinary: vi.fn(() => null),
    installAgentBrowserBinary: vi.fn(async () => "/opt/agent-browser"),
    ensureChrome: vi.fn(async () => undefined),
  };
});

vi.mock("../decision-log.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../decision-log.ts")>();
  return {
    ...actual,
    boundRetentionDays: vi.fn(() => 180),
    flushDecisionLog: vi.fn(async () => undefined),
    readDecisionRange: vi.fn(() => []),
    readDecisions: vi.fn(() => []),
  };
});

vi.mock("../drivers/native.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../drivers/native.ts")>();
  return { ...actual, flushNativeLog: vi.fn() };
});

vi.mock("../enterprise.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../enterprise.ts")>();
  return {
    ...actual,
    editionStatus: vi.fn(() => ({
      edition: "enterprise" as const,
      customer: "Acme Corp",
      features: ["admin", "whitelabel"],
      expiresAt: "2027-01-15",
      expiresInDays: 10,
      graceEndsAt: "2027-01-22",
      notice: "OMB_LICENSE_KEY expires soon",
    })),
    entitled: vi.fn(() => true),
  };
});

vi.mock("../fleet-client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fleet-client.ts")>();
  return {
    ...actual,
    fleetSocketPath: vi.fn(() => "/run/openmausbot/fleet.sock"),
    fleetAvailable: vi.fn(() => true),
    fleetRequest: vi.fn(async () => ({ status: 200, body: { workspaces: [] } })),
  };
});

vi.mock("../included-services.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../included-services.ts")>();
  return { ...actual, tregProviderApi: vi.fn(() => "https://api.treg.to") };
});

vi.mock("../key-rejections.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../key-rejections.ts")>();
  return {
    ...actual,
    noteKeyAccepted: vi.fn(),
    noteKeyRejected: vi.fn(),
  };
});

vi.mock("../plan-usage.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plan-usage.ts")>();
  return {
    ...actual,
    loadPlanUsage: vi.fn(async () => ({ fetchedAt: "2026-12-30T00:00:00.000Z", providers: [] })),
    planAccountsFromInstances: vi.fn(() => []),
  };
});

vi.mock("../provider-key-check.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../provider-key-check.ts")>();
  return {
    ...actual,
    checkProviderKey: vi.fn(async () => ({ ok: true as const, check: "models" as const, models: ["gpt-6"] })),
  };
});

vi.mock("../research.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../research.ts")>();
  return {
    ...actual,
    checkTregKey: vi.fn(async () => ({ ok: true, check: "treg" as const, balanceUsd: 12.5 })),
  };
});

vi.mock("../thread-events.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../thread-events.ts")>();
  return {
    ...actual,
    readThreadEvents: vi.fn(() => ({ entries: [], total: { runtime: 0, native: 0 } })),
  };
});

const readBotActivityMock = vi.mocked(activity.readBotActivity);
const flushAdminActivityMock = vi.mocked(adminActivity.flushAdminActivity);
const readAdminActivityRangeMock = vi.mocked(adminActivity.readAdminActivityRange);
const loadBrandMock = vi.mocked(brand.loadBrand);
const publicBrandResponseMock = vi.mocked(brand.publicBrandResponse);
const browserEngineStatusMock = vi.mocked(browserEngine.browserEngineStatus);
const resolveAgentBrowserBinaryMock = vi.mocked(browserEngine.resolveAgentBrowserBinary);
const installAgentBrowserBinaryMock = vi.mocked(browserEngine.installAgentBrowserBinary);
const ensureChromeMock = vi.mocked(browserEngine.ensureChrome);
const boundRetentionDaysMock = vi.mocked(decisionLog.boundRetentionDays);
const flushDecisionLogMock = vi.mocked(decisionLog.flushDecisionLog);
const readDecisionRangeMock = vi.mocked(decisionLog.readDecisionRange);
const readDecisionsMock = vi.mocked(decisionLog.readDecisions);
const flushNativeLogMock = vi.mocked(nativeDriver.flushNativeLog);
const editionStatusMock = vi.mocked(enterprise.editionStatus);
const entitledMock = vi.mocked(enterprise.entitled);
const fleetSocketPathMock = vi.mocked(fleetClient.fleetSocketPath);
const fleetAvailableMock = vi.mocked(fleetClient.fleetAvailable);
const fleetRequestMock = vi.mocked(fleetClient.fleetRequest);
const tregProviderApiMock = vi.mocked(includedServices.tregProviderApi);
const noteKeyAcceptedMock = vi.mocked(keyRejections.noteKeyAccepted);
const noteKeyRejectedMock = vi.mocked(keyRejections.noteKeyRejected);
const loadPlanUsageMock = vi.mocked(planUsage.loadPlanUsage);
const planAccountsFromInstancesMock = vi.mocked(planUsage.planAccountsFromInstances);
const checkProviderKeyMock = vi.mocked(providerKeyCheck.checkProviderKey);
const checkTregKeyMock = vi.mocked(research.checkTregKey);
const readThreadEventsMock = vi.mocked(threadEvents.readThreadEvents);

const ownerLoopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const serviceLoopbackAuth: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const serviceAdminLoopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], trust: "service" };
const companionLoopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" };

function makeSessionAuth(
  scopes: ("admin" | "client")[],
  sessionOverrides: Record<string, unknown> = {},
): RequestAuth {
  return {
    kind: "session",
    via: "bearer",
    scopes,
    session: {
      id: "sess-1",
      label: "Client",
      scopes,
      createdAt: 1,
      lastSeenAt: 1,
      expiresAt: 10_000,
      ...sessionOverrides,
    },
  } as unknown as RequestAuth;
}

const adminSessionAuth = makeSessionAuth(["admin", "client"]);
const memberSessionAuth = makeSessionAuth(["client"]);
const nonTeamPwaSessionAuth = makeSessionAuth(["client"], { pwa: true });
const teamPwaSessionAuth = makeSessionAuth(["client"], { pwa: true, teamRole: "member" });

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FixtureOptions {
  cfg?: AppConfig;
  bots?: BotRecord[];
  tasksByBot?: Record<string, TaskRecord[]>;
  groupsByThread?: Record<string, GroupRecord>;
  deps?: Partial<StatusRouteDeps>;
}

function fixture(options: FixtureOptions = {}) {
  const bots = options.bots ?? [
    { id: "bot-1", name: "Scout", threadId: "thread-main" } as BotRecord,
  ];
  const tasksByBot = options.tasksByBot ?? {
    "bot-1": [
      { id: "t-1", threadId: "thread-main", resumeCursors: {}, title: "Main", createdAt: 1 } as unknown as TaskRecord,
      { id: "t-2", threadId: "thread-private", resumeCursors: {}, title: "Private", createdAt: 2 } as unknown as TaskRecord,
      { id: "t-3", threadId: "thread-shared", resumeCursors: {}, title: "Shared", createdAt: 3 } as unknown as TaskRecord,
    ],
  };
  const groupsByThread = options.groupsByThread ?? {};

  let currentInstall: Promise<void> | null = null;
  const installErrors: Array<string | null> = [];
  const broadcasts: Array<Record<string, unknown>> = [];
  const configStatus = vi.fn<StatusRouteDeps["configStatus"]>(() => ({ browserEngine: { installing: Boolean(currentInstall) } }) as unknown as ConfigStatus);

  const deps: StatusRouteDeps = {
    store: {
      bot: (id: string) => bots.find((b) => b.id === id) ?? null,
      bots,
      tasks: (botId: string) => tasksByBot[botId] ?? [],
      groupByThread: (threadId: string) => groupsByThread[threadId],
    },
    cfg: options.cfg ?? {},
    staticDir: "/srv/static",
    sharedWorkspaceFullAccessEnabled: () => false,
    adminActivityRecording: () => true,
    configStatus,
    broadcast: (payload) => broadcasts.push(payload),
    browserEngineInstall: {
      get: () => currentInstall,
      set: (install) => {
        currentInstall = install;
      },
    },
    browserEngineInstallError: {
      set: (error) => {
        installErrors.push(error);
      },
    },
    ...options.deps,
  };

  const handler = createStatusRoutes(deps);

  const call = async (
    method: string,
    path: string,
    opts: {
      body?: unknown;
      auth?: RequestAuth;
      headers?: IncomingHttpHeaders;
      query?: string;
    } = {},
  ) => {
    const headers = new Map<string, string | string[]>();
    const sent: Array<{ status: number; body: unknown }> = [];
    let rawStatus: number | undefined;
    let rawBody: string | undefined;
    const readBodyCalls: number[] = [];

    const res = {
      setHeader: (name: string, value: string | string[]) => {
        headers.set(name.toLowerCase(), value);
      },
      writeHead: (code: number, extra?: Record<string, string>) => {
        rawStatus = code;
        if (extra) {
          for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), v);
        }
      },
      end: (chunk?: string) => {
        rawBody = chunk;
      },
    } as unknown as ServerResponse;

    const url = new URL(`http://localhost${path}${opts.query ? `?${opts.query}` : ""}`);
    const out = await handler({
      req: { headers: opts.headers ?? {} } as unknown as IncomingMessage,
      res,
      url,
      path,
      method,
      auth: opts.auth ?? ownerLoopbackAuth,
      json: ((_res: ServerResponse, status: number, response: unknown) => {
        sent.push({ status, body: response });
      }) as RouteContext["json"],
      readBody: (async (_req: IncomingMessage, maxBytes?: number) => {
        readBodyCalls.push(maxBytes ?? -1);
        return opts.body ?? {};
      }) as RouteContext["readBody"],
    });

    return {
      out,
      response: sent[0],
      rawStatus,
      rawBody,
      headers,
      readBodyCalls,
    };
  };

  return {
    deps,
    broadcasts,
    installErrors,
    configStatus,
    getInstall: () => currentInstall,
    call,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  browserEngineStatusMock.mockReturnValue({
    kind: "unavailable",
    reason: "agent-browser is not installed on this machine yet",
    installable: true,
  });
  resolveAgentBrowserBinaryMock.mockReturnValue(null);
  installAgentBrowserBinaryMock.mockResolvedValue("/opt/agent-browser");
  ensureChromeMock.mockResolvedValue(undefined);
  entitledMock.mockReturnValue(true);
  fleetSocketPathMock.mockReturnValue("/run/openmausbot/fleet.sock");
  fleetAvailableMock.mockReturnValue(true);
  fleetRequestMock.mockResolvedValue({ status: 200, body: { workspaces: [] } });
  editionStatusMock.mockReturnValue({
    edition: "enterprise",
    customer: "Acme Corp",
    features: ["admin", "whitelabel"],
    expiresAt: "2027-01-15",
    expiresInDays: 10,
    graceEndsAt: "2027-01-22",
    notice: "OMB_LICENSE_KEY expires soon",
  });
  loadBrandMock.mockReturnValue({
    brand: { name: "AcmeBot" },
    source: "file",
    file: "/srv/data/brand.json",
    notice: "internal loader note",
  });
  publicBrandResponseMock.mockReturnValue({
    brand: { name: "AcmeBot" },
    source: "file",
  });
  tregProviderApiMock.mockReturnValue("https://api.treg.to");
  checkTregKeyMock.mockResolvedValue({ ok: true, check: "treg", balanceUsd: 12.5 });
  checkProviderKeyMock.mockResolvedValue({ ok: true, check: "models", models: ["gpt-6"] });
  readDecisionsMock.mockReturnValue([]);
  readDecisionRangeMock.mockReturnValue([]);
  readAdminActivityRangeMock.mockReturnValue([]);
  boundRetentionDaysMock.mockReturnValue(180);
  readBotActivityMock.mockReturnValue([]);
  readThreadEventsMock.mockReturnValue({ entries: [], total: { runtime: 0, native: 0 } });
  loadPlanUsageMock.mockResolvedValue({ fetchedAt: "2026-12-30T00:00:00.000Z", providers: [] });
  planAccountsFromInstancesMock.mockReturnValue([]);
});

describe("createStatusRoutes", () => {
  it("returns PASS for unmatched paths and methods", async () => {
    const { call } = fixture();
    expect((await call("POST", "/api/health")).out).toBe(PASS);
    expect((await call("GET", "/api/browser-engine/install")).out).toBe(PASS);
    expect((await call("GET", "/api/keys/test")).out).toBe(PASS);
    expect((await call("GET", "/api/unmatched")).out).toBe(PASS);
  });

  describe("GET /api/health", () => {
    it("reports pid, static flag, and sharedWorkspaceFullAccess only when enabled", async () => {
      const fOff = fixture({ deps: { staticDir: null, sharedWorkspaceFullAccessEnabled: () => false } });
      const off = await fOff.call("GET", "/api/health");
      expect(off.response?.status).toBe(200);
      expect(off.response?.body).toMatchObject({
        app: "openmausbot",
        pid: process.pid,
        static: false,
        capabilities: {
          guardedMessages: 1,
          guardedRequests: 1,
          guardedFullAccess: 1,
          guardedOnBehalfOf: 1,
          tagAnswers: 1,
        },
      });
      const offBody = off.response?.body as { capabilities: Record<string, unknown> } | undefined;
      expect(offBody?.capabilities).not.toHaveProperty("sharedWorkspaceFullAccess");

      const fOn = fixture({ deps: { staticDir: "/srv/static", sharedWorkspaceFullAccessEnabled: () => true } });
      const on = await fOn.call("GET", "/api/health");
      expect(on.response?.body).toMatchObject({
        static: true,
        capabilities: { sharedWorkspaceFullAccess: 1 },
      });
    });
  });

  describe("POST /api/browser-engine/install", () => {
    it("rejects non-JSON content-type with 415 as a CSRF gate without starting an install", async () => {
      const { call, broadcasts, getInstall } = fixture();
      for (const contentType of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
        const res = await call("POST", "/api/browser-engine/install", {
          headers: contentType === undefined ? {} : { "content-type": contentType },
        });
        expect(res.response).toEqual({ status: 415, body: { error: "content-type must be application/json" } });
      }
      expect(browserEngineStatusMock).not.toHaveBeenCalled();
      expect(installAgentBrowserBinaryMock).not.toHaveBeenCalled();
      expect(ensureChromeMock).not.toHaveBeenCalled();
      expect(broadcasts).toHaveLength(0);
      expect(getInstall()).toBeNull();
    });

    it("rejects un-installable browser engine status with 409 and returns its reason", async () => {
      browserEngineStatusMock.mockReturnValue({
        kind: "unavailable",
        reason: "The desktop browser bundle is incomplete.",
        installable: false,
      });
      const { call, broadcasts, getInstall } = fixture();
      const res = await call("POST", "/api/browser-engine/install", {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
      expect(res.response).toEqual({ status: 409, body: { error: "The desktop browser bundle is incomplete." } });
      expect(installAgentBrowserBinaryMock).not.toHaveBeenCalled();
      expect(ensureChromeMock).not.toHaveBeenCalled();
      expect(broadcasts).toHaveLength(0);
      expect(getInstall()).toBeNull();
    });

    it("coalesces concurrent requests into a single-flight install and broadcasts on start and settle", async () => {
      const binaryGate = deferred<string>();
      const chromeGate = deferred<void>();
      installAgentBrowserBinaryMock.mockReturnValue(binaryGate.promise);
      ensureChromeMock.mockReturnValue(chromeGate.promise);

      const { call, broadcasts, installErrors, getInstall } = fixture();

      const first = await call("POST", "/api/browser-engine/install", {
        headers: { "content-type": "Application/JSON; charset=utf-8" },
      });
      expect(first.response).toEqual({ status: 202, body: { installing: true } });
      const activeInstall = getInstall();
      expect(activeInstall).not.toBeNull();
      expect(broadcasts).toHaveLength(1);
      expect(broadcasts[0]).toMatchObject({ kind: "config", browserEngine: { installing: true } });
      expect(installErrors).toEqual([null]);

      const second = await call("POST", "/api/browser-engine/install", {
        headers: { "content-type": "application/json" },
      });
      expect(second.response).toEqual({ status: 202, body: { installing: true } });
      expect(getInstall()).toBe(activeInstall);
      expect(browserEngineStatusMock).toHaveBeenCalledTimes(1);
      expect(installAgentBrowserBinaryMock).toHaveBeenCalledTimes(1);
      expect(broadcasts).toHaveLength(1);

      binaryGate.resolve("/opt/agent-browser");
      await Promise.resolve();
      chromeGate.resolve();
      await activeInstall;

      expect(ensureChromeMock).toHaveBeenCalledWith("/opt/agent-browser", expect.objectContaining({ log: expect.any(Function) }));
      expect(getInstall()).toBeNull();
      expect(installErrors).toEqual([null, null]);
      expect(broadcasts).toHaveLength(2);
      expect(broadcasts[1]).toMatchObject({ kind: "config", browserEngine: { installing: false } });
    });

    it("reuses an existing binary, captures install errors (Error and non-Error), clears active promise, and broadcasts on settle", async () => {
      resolveAgentBrowserBinaryMock.mockReturnValue("/usr/local/bin/agent-browser");
      ensureChromeMock.mockRejectedValueOnce(new Error("download checksum mismatch"));

      const { call, broadcasts, installErrors, getInstall } = fixture();
      const first = await call("POST", "/api/browser-engine/install", {
        headers: { "content-type": "application/json" },
      });
      expect(first.response).toEqual({ status: 202, body: { installing: true } });
      await getInstall();

      expect(installAgentBrowserBinaryMock).not.toHaveBeenCalled();
      expect(ensureChromeMock).toHaveBeenCalledWith("/usr/local/bin/agent-browser", expect.anything());
      expect(installErrors).toEqual([null, "download checksum mismatch"]);
      expect(getInstall()).toBeNull();
      expect(broadcasts).toHaveLength(2);

      ensureChromeMock.mockRejectedValueOnce("socket closed");
      await call("POST", "/api/browser-engine/install", {
        headers: { "content-type": "application/json" },
      });
      await getInstall();
      expect(installErrors).toEqual([null, "download checksum mismatch", null, "socket closed"]);
      expect(getInstall()).toBeNull();
      expect(broadcasts).toHaveLength(4);
    });
  });

  describe("/api/fleet/*", () => {
    it("enforces the enterprise admin entitlement with 403 before touching the fleet socket", async () => {
      entitledMock.mockReturnValue(false);
      const { call } = fixture();
      const res = await call("GET", "/api/fleet");
      expect(entitledMock).toHaveBeenCalledWith("admin");
      expect(res.response).toEqual({
        status: 403,
        body: { error: "Workspaces need an enterprise licence with the admin feature." },
      });
      expect(fleetAvailableMock).not.toHaveBeenCalled();
      expect(fleetRequestMock).not.toHaveBeenCalled();
    });

    it("returns 404 when the fleet agent socket is unavailable", async () => {
      fleetSocketPathMock.mockReturnValue("/custom/fleet.sock");
      fleetAvailableMock.mockReturnValue(false);
      const { call } = fixture();
      const res = await call("GET", "/api/fleet");
      expect(fleetAvailableMock).toHaveBeenCalledWith("/custom/fleet.sock");
      expect(res.response?.status).toBe(404);
      expect(res.response?.body).toEqual({
        error: "No fleet agent on this server. Run `openmausbot fleet init --domain … --operator <this user>` as root.",
      });
      expect(fleetRequestMock).not.toHaveBeenCalled();
    });

    it("returns 405 for unsupported fleet methods or subroute combinations", async () => {
      const { call } = fixture();
      for (const [method, path] of [
        ["POST", "/api/fleet"],
        ["DELETE", "/api/fleet"],
        ["GET", "/api/fleet/workspaces"],
        ["GET", "/api/fleet/upgrade"],
        ["GET", "/api/fleet/workspaces/acme"],
        ["POST", "/api/fleet/workspaces/acme"],
        ["GET", "/api/fleet/workspaces/acme/users"],
        ["DELETE", "/api/fleet/workspaces/acme/suspend"],
      ] as const) {
        const res = await call(method, path);
        expect(res.response).toEqual({ status: 405, body: { error: "no such fleet operation" } });
      }
      expect(fleetRequestMock).not.toHaveBeenCalled();
      expect((await call("GET", "/api/fleet/unknown")).out).toBe(PASS);
      expect((await call("POST", "/api/fleet/workspaces/UPPERCASE/suspend")).out).toBe(PASS);
    });

    it("forwards valid fleet operations with expected body limits, sets cache-control: no-store, and defaults null reply body", async () => {
      fleetRequestMock
        .mockResolvedValueOnce({ status: 200, body: { workspaces: ["acme"] } })
        .mockResolvedValueOnce({ status: 201, body: { slug: "acme" } })
        .mockResolvedValueOnce({ status: 202, body: { upgraded: true } })
        .mockResolvedValueOnce({ status: 200, body: { updated: true } })
        .mockResolvedValueOnce({ status: 200, body: null })
        .mockResolvedValueOnce({ status: 200, body: { resumed: true } })
        .mockResolvedValueOnce({ status: 200, body: { deleted: true } });

      const { call } = fixture();

      const listRes = await call("GET", "/api/fleet");
      expect(listRes.headers.get("cache-control")).toBe("no-store");
      expect(listRes.response).toEqual({ status: 200, body: { workspaces: ["acme"] } });
      expect(listRes.readBodyCalls).toEqual([]);
      expect(fleetRequestMock).toHaveBeenNthCalledWith(1, "/run/openmausbot/fleet.sock", "GET", "/workspaces", undefined);

      const createPayload = { slug: "acme", domain: "acme.example.com" };
      const createRes = await call("POST", "/api/fleet/workspaces", { body: createPayload });
      expect(createRes.readBodyCalls).toEqual([256 * 1024]);
      expect(createRes.response).toEqual({ status: 201, body: { slug: "acme" } });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(2, "/run/openmausbot/fleet.sock", "POST", "/workspaces", createPayload);

      const upgradeRes = await call("POST", "/api/fleet/upgrade");
      expect(upgradeRes.readBodyCalls).toEqual([]);
      expect(upgradeRes.response).toEqual({ status: 202, body: { upgraded: true } });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(3, "/run/openmausbot/fleet.sock", "POST", "/upgrade", undefined);

      const usersPayload = { admins: ["a@example.com"] };
      const usersRes = await call("POST", "/api/fleet/workspaces/acme/users", { body: usersPayload });
      expect(usersRes.readBodyCalls).toEqual([8192]);
      expect(usersRes.response).toEqual({ status: 200, body: { updated: true } });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(4, "/run/openmausbot/fleet.sock", "POST", "/workspaces/acme/users", usersPayload);

      const suspendRes = await call("POST", "/api/fleet/workspaces/acme/suspend");
      expect(suspendRes.readBodyCalls).toEqual([]);
      expect(suspendRes.response).toEqual({ status: 200, body: {} });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(5, "/run/openmausbot/fleet.sock", "POST", "/workspaces/acme/suspend", undefined);

      const resumeRes = await call("POST", "/api/fleet/workspaces/acme/resume");
      expect(resumeRes.readBodyCalls).toEqual([]);
      expect(resumeRes.response).toEqual({ status: 200, body: { resumed: true } });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(6, "/run/openmausbot/fleet.sock", "POST", "/workspaces/acme/resume", undefined);

      const deletePayload = { purge: true };
      const deleteRes = await call("DELETE", "/api/fleet/workspaces/acme", { body: deletePayload });
      expect(deleteRes.readBodyCalls).toEqual([8192]);
      expect(deleteRes.response).toEqual({ status: 200, body: { deleted: true } });
      expect(fleetRequestMock).toHaveBeenNthCalledWith(7, "/run/openmausbot/fleet.sock", "DELETE", "/workspaces/acme", deletePayload);
    });

    it("maps fleet upstream transport errors to 502 with cache-control: no-store", async () => {
      fleetRequestMock.mockRejectedValueOnce(new Error("the fleet agent did not answer in time"));
      const { call } = fixture();
      const first = await call("GET", "/api/fleet");
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(first.response).toEqual({ status: 502, body: { error: "the fleet agent did not answer in time" } });

      fleetRequestMock.mockRejectedValueOnce("ECONNRESET");
      const second = await call("POST", "/api/fleet/upgrade");
      expect(second.response).toEqual({ status: 502, body: { error: "ECONNRESET" } });
    });
  });

  describe("GET /api/edition and GET /api/brand", () => {
    it("returns full edition status to admin callers and redacts expiry/grace/notice for members", async () => {
      const { call } = fixture();

      const adminRes = await call("GET", "/api/edition", { auth: adminSessionAuth });
      expect(adminRes.response).toEqual({
        status: 200,
        body: {
          edition: "enterprise",
          customer: "Acme Corp",
          features: ["admin", "whitelabel"],
          expiresAt: "2027-01-15",
          expiresInDays: 10,
          graceEndsAt: "2027-01-22",
          notice: "OMB_LICENSE_KEY expires soon",
        },
      });

      const memberRes = await call("GET", "/api/edition", { auth: memberSessionAuth });
      expect(memberRes.response).toEqual({
        status: 200,
        body: {
          edition: "enterprise",
          customer: "Acme Corp",
          features: ["admin", "whitelabel"],
          expiresAt: "2027-01-15",
        },
      });
      expect(memberRes.response?.body).not.toHaveProperty("expiresInDays");
      expect(memberRes.response?.body).not.toHaveProperty("graceEndsAt");
      expect(memberRes.response?.body).not.toHaveProperty("notice");
    });

    it("reveals host brand path and notice only to owner-trust loopback admin callers", async () => {
      const { call } = fixture();

      const loopbackAdmin = await call("GET", "/api/brand", { auth: ownerLoopbackAuth });
      expect(loadBrandMock).toHaveBeenCalledTimes(1);
      expect(publicBrandResponseMock).not.toHaveBeenCalled();
      expect(loopbackAdmin.response).toEqual({
        status: 200,
        body: {
          brand: { name: "AcmeBot" },
          source: "file",
          file: "/srv/data/brand.json",
          notice: "internal loader note",
        },
      });

      for (const nonRevealingAuth of [
        adminSessionAuth,
        memberSessionAuth,
        serviceLoopbackAuth,
        serviceAdminLoopbackAuth,
        { kind: "loopback", scopes: ["client"] } as RequestAuth,
      ]) {
        loadBrandMock.mockClear();
        publicBrandResponseMock.mockClear();
        const res = await call("GET", "/api/brand", { auth: nonRevealingAuth });
        expect(loadBrandMock).not.toHaveBeenCalled();
        expect(publicBrandResponseMock).toHaveBeenCalledTimes(1);
        expect(res.response).toEqual({
          status: 200,
          body: { brand: { name: "AcmeBot" }, source: "file" },
        });
        expect(res.response?.body).not.toHaveProperty("file");
        expect(res.response?.body).not.toHaveProperty("notice");
      }
    });
  });

  describe("POST /api/keys/test", () => {
    it("blocks paired devices from probing saved keys (via companionDevice auth or x-openmausbot-companion header)", async () => {
      const { call } = fixture({
        cfg: {
          openai: { key: "sk-saved-secret" },
          treg: { key: "treg-saved-secret" },
        },
      });

      const viaAuth = await call("POST", "/api/keys/test", {
        auth: companionLoopbackAuth,
        body: { provider: "openai" },
      });
      expect(viaAuth.response).toEqual({ status: 400, body: { error: "Paste a key to test." } });

      const viaHeader = await call("POST", "/api/keys/test", {
        auth: ownerLoopbackAuth,
        headers: { "x-openmausbot-companion": "1" },
        body: { provider: "treg" },
      });
      expect(viaHeader.response).toEqual({ status: 400, body: { error: "Paste a key to test." } });

      const nonStringKey = await call("POST", "/api/keys/test", {
        auth: companionLoopbackAuth,
        body: { provider: "openai", key: 123 },
      });
      expect(nonStringKey.response).toEqual({ status: 400, body: { error: "Paste a key to test." } });

      const emptyKey = await call("POST", "/api/keys/test", {
        auth: companionLoopbackAuth,
        body: { provider: "openai", key: "   " },
      });
      expect(emptyKey.response).toEqual({ status: 400, body: { error: "No key to test. Paste one or save one first." } });

      expect(checkProviderKeyMock).not.toHaveBeenCalled();
      expect(checkTregKeyMock).not.toHaveBeenCalled();
    });

    it("restricts paired-device URL overrides to openaiCompat with valid https URLs (SSRF guard)", async () => {
      const { call } = fixture({
        cfg: {
          openaiCompat: { key: "sk-saved", url: "https://saved.example.com/v1" },
        },
      });

      const openaiAttempt = await call("POST", "/api/keys/test", {
        auth: companionLoopbackAuth,
        body: { provider: "openai", key: "sk-pasted", url: "https://attacker.example.com/v1" },
      });
      expect(openaiAttempt.response?.status).toBe(200);
      expect(checkProviderKeyMock).toHaveBeenLastCalledWith({
        provider: "openai",
        key: "sk-pasted",
        url: undefined,
      });

      for (const badUrl of [
        "http://127.0.0.1:8080/v1",
        "http://169.254.169.254/latest/meta-data",
        "https://user:pass@internal.example.com/v1",
        "https://example.com/v1?x=1",
        "https://example.com/v1#frag",
        `https://example.com/${"a".repeat(2040)}`,
      ]) {
        await call("POST", "/api/keys/test", {
          auth: companionLoopbackAuth,
          body: { provider: "openaiCompat", key: "sk-pasted", url: badUrl },
        });
        expect(checkProviderKeyMock).toHaveBeenLastCalledWith({
          provider: "openaiCompat",
          key: "sk-pasted",
          url: "https://saved.example.com/v1",
        });
      }

      const okPhoneUrl = await call("POST", "/api/keys/test", {
        headers: { "x-openmausbot-companion": "1" },
        body: { provider: "openaiCompat", key: "sk-pasted", url: "  https://api.custom.example/v1  " },
      });
      expect(okPhoneUrl.response?.status).toBe(200);
      expect(checkProviderKeyMock).toHaveBeenLastCalledWith({
        provider: "openaiCompat",
        key: "sk-pasted",
        url: "https://api.custom.example/v1",
      });

      await call("POST", "/api/keys/test", {
        auth: ownerLoopbackAuth,
        body: { provider: "openaiCompat", key: "sk-local", url: "http://127.0.0.1:11434/v1" },
      });
      expect(checkProviderKeyMock).toHaveBeenLastCalledWith({
        provider: "openaiCompat",
        key: "sk-local",
        url: "http://127.0.0.1:11434/v1",
      });
    });

    it("enforces provider allowlist, key type, presence, and 512-char bound for both provider keys and treg", async () => {
      const { call } = fixture();

      expect((await call("POST", "/api/keys/test", { body: { provider: "unknown", key: "sk-1" } })).response?.status).toBe(400);
      expect((await call("POST", "/api/keys/test", { body: { provider: "openai", key: 42 } })).response).toEqual({
        status: 400,
        body: { error: "key must be a string" },
      });
      expect((await call("POST", "/api/keys/test", { body: { provider: "treg", key: 42 } })).response).toEqual({
        status: 400,
        body: { error: "key must be a string" },
      });
      expect((await call("POST", "/api/keys/test", { body: { provider: "openai" } })).response).toEqual({
        status: 400,
        body: { error: "No key to test. Paste one or save one first." },
      });
      expect((await call("POST", "/api/keys/test", { body: { provider: "treg" } })).response).toEqual({
        status: 400,
        body: { error: "No key to test. Paste one or save one first." },
      });

      const tooLongProvider = await call("POST", "/api/keys/test", {
        body: { provider: "openai", key: "k".repeat(513) },
      });
      expect(tooLongProvider.response).toEqual({ status: 400, body: { error: "That does not look like an API key." } });

      const tooLongTreg = await call("POST", "/api/keys/test", {
        body: { provider: "treg", key: "t".repeat(513) },
      });
      expect(tooLongTreg.response).toEqual({ status: 400, body: { error: "That does not look like a treg key." } });

      const exactKey = "k".repeat(512);
      const exactProvider = await call("POST", "/api/keys/test", {
        body: { provider: "openai", key: `  ${exactKey}  ` },
      });
      expect(exactProvider.response?.status).toBe(200);
      expect(exactProvider.headers.get("cache-control")).toBe("no-store");
      expect(checkProviderKeyMock).toHaveBeenCalledWith({ provider: "openai", key: exactKey, url: undefined });

      const exactTregKey = "t".repeat(512);
      const exactTreg = await call("POST", "/api/keys/test", {
        body: { provider: "treg", key: exactTregKey },
      });
      expect(exactTreg.response).toEqual({ status: 200, body: { ok: true, check: "treg", balanceUsd: 12.5 } });
      expect(exactTreg.headers.get("cache-control")).toBe("no-store");
      expect(checkTregKeyMock).toHaveBeenCalledWith(exactTregKey, { api: "https://api.treg.to" });
    });

    it("falls back to saved config key for non-paired callers and triggers noteKeyAccepted/noteKeyRejected except for anthropic", async () => {
      const { call } = fixture({
        cfg: {
          openai: { key: "  sk-saved-openai  " },
          treg: { key: "  treg-saved  " },
          anthropic: { key: "sk-ant-saved" },
        },
      });

      checkProviderKeyMock.mockResolvedValueOnce({ ok: true, check: "models", models: ["gpt-6"] });
      const accepted = await call("POST", "/api/keys/test", { body: { provider: "openai" } });
      expect(accepted.response?.status).toBe(200);
      expect(noteKeyAcceptedMock).toHaveBeenCalledWith("https://api.openai.com/v1", "sk-saved-openai");
      expect(noteKeyRejectedMock).not.toHaveBeenCalled();

      vi.clearAllMocks();
      checkProviderKeyMock.mockResolvedValueOnce({ ok: false, reason: "rejected", status: 401 });
      const rejected = await call("POST", "/api/keys/test", {
        body: { provider: "openaiCompat", key: "sk-bad", url: "https://proxy.example.com/v1/" },
      });
      expect(rejected.response).toEqual({ status: 200, body: { ok: false, reason: "rejected", status: 401 } });
      expect(noteKeyRejectedMock).toHaveBeenCalledWith("https://proxy.example.com/v1", "sk-bad");
      expect(noteKeyAcceptedMock).not.toHaveBeenCalled();

      vi.clearAllMocks();
      checkProviderKeyMock.mockResolvedValueOnce({ ok: false, reason: "unreachable" });
      await call("POST", "/api/keys/test", { body: { provider: "openai", key: "sk-temp" } });
      expect(noteKeyAcceptedMock).not.toHaveBeenCalled();
      expect(noteKeyRejectedMock).not.toHaveBeenCalled();

      vi.clearAllMocks();
      checkProviderKeyMock
        .mockResolvedValueOnce({ ok: true, check: "models", models: ["claude-sonnet-5"] })
        .mockResolvedValueOnce({ ok: false, reason: "rejected", status: 401 });
      await call("POST", "/api/keys/test", { body: { provider: "anthropic" } });
      await call("POST", "/api/keys/test", { body: { provider: "anthropic", key: "sk-ant-bad" } });
      expect(noteKeyAcceptedMock).not.toHaveBeenCalled();
      expect(noteKeyRejectedMock).not.toHaveBeenCalled();

      const savedTreg = await call("POST", "/api/keys/test", { body: { provider: "treg" } });
      expect(savedTreg.response?.status).toBe(200);
      expect(checkTregKeyMock).toHaveBeenCalledWith("treg-saved", { api: "https://api.treg.to" });
    });
  });

  describe("GET /api/bots/:id/activity", () => {
    it("enforces ownerOrAdmin or non-team PWA session with 403", async () => {
      const { call } = fixture();

      for (const deniedAuth of [memberSessionAuth, serviceLoopbackAuth, teamPwaSessionAuth]) {
        const res = await call("GET", "/api/bots/bot-1/activity", { auth: deniedAuth });
        expect(res.response).toEqual({ status: 403, body: { error: "forbidden: admin scope required" } });
      }
      expect(readBotActivityMock).not.toHaveBeenCalled();

      for (const allowedAuth of [ownerLoopbackAuth, adminSessionAuth, nonTeamPwaSessionAuth]) {
        readBotActivityMock.mockClear();
        const res = await call("GET", "/api/bots/bot-1/activity", { auth: allowedAuth });
        expect(res.response?.status).toBe(200);
        expect(readBotActivityMock).toHaveBeenCalledTimes(1);
      }
    });

    it("returns 404 for unknown bot, 400 for invalid limit, and filters private threads via threadShown", async () => {
      const threadShown = vi.fn((_auth: RequestAuth) => (threadId: string) => threadId !== "thread-private");
      const sampleRows = [{ at: "2026-12-30T01:00:00.000Z", threadId: "thread-main", tool: "Read", app: null, label: "Read a file", outcome: "ran" as const }];
      readBotActivityMock.mockReturnValue(sampleRows);

      const { call } = fixture({ deps: { threadShown } });

      expect((await call("GET", "/api/bots/missing/activity")).response).toEqual({
        status: 404,
        body: { error: "no such bot" },
      });

      for (const badLimit of ["0", "-5", "1.5", "abc"]) {
        const res = await call("GET", "/api/bots/bot-1/activity", { query: `limit=${badLimit}` });
        expect(res.response).toEqual({ status: 400, body: { error: "limit must be a positive whole number" } });
      }
      expect(readBotActivityMock).not.toHaveBeenCalled();

      const ok = await call("GET", "/api/bots/bot-1/activity", { query: "limit=50", auth: adminSessionAuth });
      expect(threadShown).toHaveBeenCalledWith(adminSessionAuth);
      expect(readBotActivityMock).toHaveBeenCalledWith({
        dataDir: DATA_DIR,
        eventsDir: EVENTS_DIR,
        botId: "bot-1",
        threadIds: ["thread-main", "thread-shared"],
        limit: 50,
      });
      expect(ok.response).toEqual({ status: 200, body: { rows: sampleRows } });

      await call("GET", "/api/bots/bot-1/activity");
      expect(readBotActivityMock).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 300 }));
    });
  });

  describe("GET /api/decisions and GET /api/decisions.csv", () => {
    const rawDecision: decisionLog.DecisionRow = {
      at: "2026-12-20T12:00:00.000Z",
      threadId: "thread-private",
      botId: "bot-private",
      botName: "Private Maus",
      tool: "Bash",
      summary: "cat /secret/file",
      rule: "allow-bash",
      requestId: "req-1",
      decision: "user-approved",
      source: "user",
      actor: { kind: "session", sessionId: "s-1", label: "Alice", email: "alice@example.com" },
    };

    const redactRow = (row: decisionLog.DecisionRow): decisionLog.DecisionRow => ({
      at: row.at,
      threadId: "",
      botId: "private",
      botName: "Private bot",
      tool: row.tool,
      decision: row.decision,
      source: row.source,
      actor: row.actor,
    });

    it("validates limit, flushes decision log, and applies records.decisionRow redaction on GET /api/decisions", async () => {
      readDecisionsMock.mockReturnValue([rawDecision]);
      const decisionRow = vi.fn(() => redactRow);
      const { call } = fixture({
        deps: {
          records: {
            decisionRow,
            adminActionShown: () => () => true,
          },
        },
      });

      for (const badLimit of ["0", "-1", "2.5", "nan"]) {
        const res = await call("GET", "/api/decisions", { query: `limit=${badLimit}` });
        expect(res.response).toEqual({ status: 400, body: { error: "limit must be a positive whole number" } });
      }
      expect(flushDecisionLogMock).not.toHaveBeenCalled();

      const res = await call("GET", "/api/decisions", { query: "limit=25", auth: adminSessionAuth });
      expect(flushDecisionLogMock).toHaveBeenCalledWith(DATA_DIR);
      expect(readDecisionsMock).toHaveBeenCalledWith(DATA_DIR, 25);
      expect(decisionRow).toHaveBeenCalledWith(adminSessionAuth);
      expect(res.response).toEqual({
        status: 200,
        body: { decisions: [redactRow(rawDecision)] },
      });
      expect(JSON.stringify(res.response?.body)).not.toContain("cat /secret/file");

      await call("GET", "/api/decisions");
      expect(readDecisionsMock).toHaveBeenLastCalledWith(DATA_DIR, 200);
    });

    it("validates date range on GET /api/decisions.csv and emits redacted CSV with no-store and Content-Disposition", async () => {
      readDecisionRangeMock.mockReturnValue([rawDecision]);
      const { call } = fixture({
        deps: {
          records: {
            decisionRow: () => redactRow,
            adminActionShown: () => () => true,
          },
        },
      });

      for (const badQuery of [
        "from=not-a-date&to=2026-12-20",
        "from=2026-02-31&to=2026-03-01",
        "from=2026-12-25&to=2026-12-20",
        "from=2025-01-01&to=2026-12-20",
      ]) {
        const res = await call("GET", "/api/decisions.csv", { query: badQuery });
        expect(res.response).toEqual({
          status: 400,
          body: { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" },
        });
      }
      expect(flushDecisionLogMock).not.toHaveBeenCalled();

      const csvRes = await call("GET", "/api/decisions.csv", { query: "from=2026-12-01&to=2026-12-30" });
      expect(flushDecisionLogMock).toHaveBeenCalledWith(DATA_DIR);
      expect(csvRes.rawStatus).toBe(200);
      expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(csvRes.headers.get("content-disposition")).toBe('attachment; filename="decisions-2026-12-01-2026-12-30.csv"');
      expect(csvRes.headers.get("cache-control")).toBe("no-store");
      expect(csvRes.rawBody).toContain("time,decision,source,bot,tool,summary,rule,unattended,answered_by,thread,request\n");
      expect(csvRes.rawBody).toContain("Private bot");
      expect(csvRes.rawBody).not.toContain("cat /secret/file");
      expect(csvRes.rawBody).not.toContain("thread-private");
      expect(csvRes.rawBody).not.toContain("req-1");

      const defaultRangeRes = await call("GET", "/api/decisions.csv");
      expect(defaultRangeRes.rawStatus).toBe(200);
      expect(defaultRangeRes.headers.get("cache-control")).toBe("no-store");
      expect(defaultRangeRes.headers.get("content-disposition")).toMatch(/^attachment; filename="decisions-\d{4}-\d{2}-01-\d{4}-\d{2}-\d{2}\.csv"$/);
    });
  });

  describe("GET /api/admin-activity and GET /api/admin-activity.csv", () => {
    const decisionEntry: decisionLog.DecisionRow = {
      at: "2026-12-20T12:00:00.000Z",
      threadId: "thread-private",
      botId: "bot-private",
      botName: "Private Maus",
      tool: "Bash",
      summary: "secret command",
      decision: "user-approved",
      source: "user",
      actor: { kind: "session", sessionId: "s-1", label: "Alice", email: "alice@example.com" },
    };
    const visibleAction: adminActivity.AdminActionRow = {
      at: "2026-12-21T08:00:00.000Z",
      category: "bot",
      action: "bot.update",
      target: { kind: "bot", id: "bot-team", name: "Team Bot" },
      changed: ["approvalMode"],
      actor: { kind: "session", sessionId: "s-2", label: "Bob", email: "bob@example.com" },
    };
    const hiddenAction: adminActivity.AdminActionRow = {
      at: "2026-12-21T09:00:00.000Z",
      category: "bot",
      action: "bot.update",
      target: { kind: "bot", id: "bot-private", name: "Private Bot" },
      changed: ["soul"],
      actor: { kind: "session", sessionId: "s-1", label: "Alice", email: "alice@example.com" },
    };

    it("validates date range and what filter before flushing logs", async () => {
      const { call } = fixture();

      const badRange = await call("GET", "/api/admin-activity", { query: "from=2026-12-25&to=2026-12-20" });
      expect(badRange.response).toEqual({
        status: 400,
        body: { error: "from and to must be dates (YYYY-MM-DD), from no later than to, at most a year apart" },
      });

      const overYear = await call("GET", "/api/admin-activity.csv", { query: "from=2025-01-01&to=2026-12-30" });
      expect(overYear.response?.status).toBe(400);

      const badWhat = await call("GET", "/api/admin-activity", { query: "from=2026-12-01&to=2026-12-30&what=invalid" });
      expect(badWhat.response).toEqual({
        status: 400,
        body: { error: "what must be all, approvals, decisions, config, people, session, webhook, mcp, engine, bot, budget or visibility" },
      });

      expect(flushAdminActivityMock).not.toHaveBeenCalled();
      expect(flushDecisionLogMock).not.toHaveBeenCalled();
    });

    it("flushes logs, redacts decisions, filters hidden admin actions, enforces limit bounds, and sets cache-control: no-store", async () => {
      readDecisionRangeMock.mockReturnValue([decisionEntry]);
      readAdminActivityRangeMock.mockReturnValue([visibleAction, hiddenAction]);
      boundRetentionDaysMock.mockReturnValue(90);

      const { call } = fixture({
        deps: {
          adminActivityRecording: () => false,
          records: {
            decisionRow: () => (row) => ({ ...row, summary: undefined, threadId: "", botId: "private", botName: "Private bot" }),
            adminActionShown: () => (row) => row.target?.id !== "bot-private",
          },
        },
      });

      const res = await call("GET", "/api/admin-activity", {
        query: "from=2026-12-01&to=2026-12-30&limit=1",
      });
      expect(flushAdminActivityMock).toHaveBeenCalledWith(DATA_DIR);
      expect(flushDecisionLogMock).toHaveBeenCalledWith(DATA_DIR);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.response?.status).toBe(200);
      const body = res.response?.body as {
        entries: adminActivity.ActivityEntry[];
        total: number;
        retentionDays: number;
        recording: boolean;
      };
      expect(body.total).toBe(2);
      expect(body.entries).toHaveLength(1);
      expect(body.entries[0]).toMatchObject({ type: "admin", who: "bob@example.com", action: "bot.update" });
      expect(body.retentionDays).toBe(90);
      expect(body.recording).toBe(false);

      const fallbackRes = await call("GET", "/api/admin-activity", {
        query: "from=2026-12-01&to=2026-12-30&limit=-10",
      });
      const fallbackBody = fallbackRes.response?.body as { entries: adminActivity.ActivityEntry[]; total: number };
      expect(fallbackBody.total).toBe(2);
      expect(fallbackBody.entries).toHaveLength(2);
      expect(JSON.stringify(fallbackBody.entries)).not.toContain("secret command");
      expect(JSON.stringify(fallbackBody.entries)).not.toContain("bot-private");
    });

    it("emits redacted admin activity CSV with Content-Disposition and Cache-Control: no-store", async () => {
      readDecisionRangeMock.mockReturnValue([decisionEntry]);
      readAdminActivityRangeMock.mockReturnValue([visibleAction, hiddenAction]);

      const { call } = fixture({
        deps: {
          records: {
            decisionRow: () => (row) => ({ ...row, summary: undefined, threadId: "", botId: "private", botName: "Private bot" }),
            adminActionShown: () => (row) => row.target?.id !== "bot-private",
          },
        },
      });

      const csvRes = await call("GET", "/api/admin-activity.csv", {
        query: "from=2026-12-01&to=2026-12-30&what=all",
      });
      expect(csvRes.rawStatus).toBe(200);
      expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(csvRes.headers.get("content-disposition")).toBe('attachment; filename="activity-2026-12-01-2026-12-30.csv"');
      expect(csvRes.headers.get("cache-control")).toBe("no-store");
      expect(csvRes.rawBody).toContain("time,type,who,what,action,target,changed,before,after,bot,tool,summary,thread\n");
      expect(csvRes.rawBody).toContain("Team Bot");
      expect(csvRes.rawBody).toContain("Private bot");
      expect(csvRes.rawBody).not.toContain("secret command");
      expect(csvRes.rawBody).not.toContain("Private Bot");
    });
  });

  describe("GET /api/threads/:id/events and GET /api/plan-usage", () => {
    it("validates thread existence and limit on GET /api/threads/:id/events before flushing native logs", async () => {
      const { call } = fixture({
        groupsByThread: {
          "group-thread": { id: "g-1", threadId: "group-thread" } as GroupRecord,
        },
      });

      expect((await call("GET", "/api/threads/unknown-thread/events")).response).toEqual({
        status: 404,
        body: { error: "no such thread" },
      });
      expect((await call("GET", "/api/threads/thread-main/events", { query: "limit=0" })).response).toEqual({
        status: 400,
        body: { error: "limit must be a positive whole number" },
      });
      expect(flushNativeLogMock).not.toHaveBeenCalled();

      const groupRes = await call("GET", "/api/threads/group-thread/events", { query: "limit=40" });
      expect(groupRes.response?.status).toBe(200);
      expect(flushNativeLogMock).toHaveBeenCalledWith("group-thread");
      expect(readThreadEventsMock).toHaveBeenCalledWith({
        eventsDir: EVENTS_DIR,
        nativeDir: NATIVE_DIR,
        threadId: "group-thread",
        limit: 40,
      });
    });

    it("filters failed grok rows on GET /api/plan-usage, notifies planUsageRead only when not grok-only, and sets no-store", async () => {
      const planUsageRead = vi.fn();
      const claudeRefresh = { signedOut: vi.fn(() => false), renewed: vi.fn() };
      planAccountsFromInstancesMock.mockReturnValue([
        { id: "c1", name: "Claude", driver: "claude", environment: {} },
        { id: "g1", name: "Grok", driver: "grok", environment: {} },
      ]);
      const report: planUsage.PlanUsageReport = {
        fetchedAt: "2026-12-30T00:00:00.000Z",
        providers: [
          { id: "c1", name: "Claude", driver: "claude", ok: false, error: "offline", plan: null, fiveHour: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, extra: [], models: [] },
          { id: "g1", name: "Grok", driver: "grok", ok: false, error: "pending", plan: null, fiveHour: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null }, extra: [], models: [] },
          { id: "g2", name: "Grok OK", driver: "grok", ok: true, error: null, plan: "pro", fiveHour: { available: true, remainingPercent: 80, usedPercent: 20, resetsAt: null }, weekly: { available: true, remainingPercent: 90, usedPercent: 10, resetsAt: null }, extra: [], models: [] },
        ],
      };
      loadPlanUsageMock.mockResolvedValue(report);

      const { call } = fixture({ deps: { planUsageRead, claudeRefresh } });

      const full = await call("GET", "/api/plan-usage", { query: "refresh=1&manual=1" });
      expect(full.headers.get("cache-control")).toBe("no-store");
      expect(full.response?.status).toBe(200);
      expect(loadPlanUsageMock).toHaveBeenCalledWith(expect.objectContaining({
        waitForGrok: false,
        refresh: true,
        signIn: claudeRefresh,
      }));
      expect(planUsageRead).toHaveBeenCalledWith(report);
      const fullBody = full.response?.body as planUsage.PlanUsageReport | undefined;
      expect(fullBody?.providers.map((p) => p.id)).toEqual(["c1", "g2"]);

      planUsageRead.mockClear();
      loadPlanUsageMock.mockClear();
      await call("GET", "/api/plan-usage", { query: "grok=1" });
      expect(loadPlanUsageMock).toHaveBeenCalledWith(expect.objectContaining({
        waitForGrok: true,
        refresh: false,
        signIn: undefined,
        accounts: [expect.objectContaining({ id: "g1", driver: "grok" })],
      }));
      expect(planUsageRead).not.toHaveBeenCalled();
    });
  });
});
