import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CLOUD_COMPUTER_BUSY_ERROR } from "../../shared/computer-contention.ts";
import type { ControlSnapshot } from "../computer-control.ts";
import type { AppConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import type { TeamComputerRecord } from "../team-computers.ts";
import { createBotComputerRoutes, type BotComputerRoutesDeps } from "./bot-computer.ts";
import { PASS } from "./table.ts";

const LEASE_SCHEMA = z.string().min(16).max(120).regex(/^[A-Za-z0-9_-]+$/);
const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin"] };
const SESSION_AUTH: RequestAuth = {
  kind: "session",
  via: "cookie",
  scopes: ["admin"],
  session: { id: "sess-1" } as Extract<RequestAuth, { kind: "session" }>["session"],
};

const BASE_SNAPSHOT: ControlSnapshot = { held: false, helpReason: null, heldSinceMs: null };

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Maus",
    threadId: "thread-1",
    computer: "cloud",
    cloudBackend: "box",
    busy: false,
    ...overrides,
  } as BotRecord;
}

function makeHarness(overrides: Partial<BotComputerRoutesDeps> = {}) {
  const bot = makeBot();
  const releaseLifecycle = vi.fn();
  const releaseTeamLifecycle = vi.fn();
  const boatApi = {
    MAX_REMOTE_COMMAND_LENGTH: 16,
    boatStatus: vi.fn(async () => ({ configured: true, ready: true })),
    screenshotBoat: vi.fn(async () => ({ ok: true, image: "png" })),
    joinReadyBoat: vi.fn(async () => ({ joinUrl: "https://box/ready" })),
    joinBoat: vi.fn(async () => ({ joinUrl: "https://box/join" })),
    sleepBoat: vi.fn(async () => ({ sleeping: true })),
    provisionBoat: vi.fn(async () => ({ provisioned: true })),
    execOnBoat: vi.fn(async () => ({ stdout: "ok" })),
  };
  const vpsApi = {
    vpsComputerStatus: vi.fn(async () => ({ configured: true, ready: true })),
    closeVpsDesktopTunnel: vi.fn(() => ({ closed: true })),
    vpsComputerScreenshot: vi.fn(async () => ({ ok: true, vps: true })),
    vpsComputerJoin: vi.fn(async () => ({ joinUrl: "http://127.0.0.1:6080" })),
    vpsComputerAction: vi.fn(async () => ({ ok: true })),
  };
  const resetCloudComputer = vi.fn(async () => ({ ok: true as const }));
  const deps: BotComputerRoutesDeps = {
    cfg: {} as AppConfig,
    store: {
      bot: vi.fn((id) => (id === bot.id ? bot : null)),
      projectBotForTask: vi.fn((id, tid) => (id === bot.id && tid === "thread-1" ? bot : null)),
    },
    computerPreviewBot: vi.fn((id) => (id === bot.id ? bot : null)),
    computerPreviewSurface: vi.fn(async () => "cloud"),
    inheritedTeamComputer: vi.fn(() => undefined),
    vpsConfigForBot: vi.fn((cfg) => cfg),
    hidesThread: vi.fn(() => false),
    sharedVm: {
      shown: vi.fn((snapshot) => snapshot),
      botSnapshot: vi.fn(() => BASE_SNAPSHOT),
      release: vi.fn(() => ({ snapshot: BASE_SNAPSHOT, released: true })),
      check: vi.fn(() => ({ ...BASE_SNAPSHOT, owned: true })),
      holdKey: vi.fn(() => "bot-1"),
      takeRefusal: vi.fn(() => null),
      armed: vi.fn(() => false),
    },
    botComputerControlKey: vi.fn((b) => b.id),
    controlLeaseIdSchema: LEASE_SCHEMA,
    cloudComputerPower: { renew: vi.fn(), used: vi.fn() },
    computerControl: {
      snapshot: vi.fn(() => BASE_SNAPSHOT),
      take: vi.fn(() => ({ ...BASE_SNAPSHOT, held: true, heldSinceMs: 10 })),
      release: vi.fn(() => BASE_SNAPSHOT),
      acquireLease: vi.fn(() => ({ snapshot: { ...BASE_SNAPSHOT, held: true, heldSinceMs: 10 }, owned: true, acquired: true })),
    },
    boatLifecycleBusyBots: new Set<string>(),
    desktopViewer: { closeForOwner: vi.fn(() => 0) },
    vpsJoinRequests: new Map<string, Promise<void>>(),
    computerProviderConfigTransitions: new Set(),
    providerTransitionMessage: vi.fn((p) => `${p} transitioning`),
    computerPreviews: { capture: vi.fn(async (_key, fn) => fn()) },
    claimTeamComputerLifecycle: vi.fn(() => releaseTeamLifecycle),
    claimBotComputerLifecycle: vi.fn(() => releaseLifecycle),
    activeVpsThreads: new Set<string>(),
    botHasActiveTurn: vi.fn(() => false),
    managedBoatOwners: vi.fn(() => []),
    claimManagedBoatMutation: vi.fn(() => vi.fn()),
    boatApi: boatApi as unknown as BotComputerRoutesDeps["boatApi"],
    vpsApi: vpsApi as unknown as BotComputerRoutesDeps["vpsApi"],
    resetCloudComputer,
    ...overrides,
  };

  const handler = createBotComputerRoutes(deps);

  async function call(
    method: string,
    rawUrl: string,
    opts: { body?: unknown; headers?: Record<string, string>; auth?: RequestAuth } = {},
  ) {
    const headersMap = new Map<string, string>();
    const res = {
      setHeader: (name: string, value: string) => headersMap.set(name.toLowerCase(), value),
    } as unknown as ServerResponse;
    let status: number | undefined;
    let payload: unknown;
    const url = new URL(rawUrl, "http://127.0.0.1:4173");
    const result = await handler({
      req: { headers: opts.headers ?? { "content-type": "application/json" } } as IncomingMessage,
      res,
      url,
      path: url.pathname,
      method,
      auth: opts.auth ?? LOOPBACK_AUTH,
      json: (_res, code, data) => {
        status = code;
        payload = data;
      },
      readBody: async () => opts.body ?? {},
    });
    return { result, status, payload, headers: headersMap };
  }

  return { deps, call, boatApi, vpsApi, resetCloudComputer, releaseLifecycle, releaseTeamLifecycle };
}

describe("createBotComputerRoutes", () => {
  it("returns PASS for unrelated routes", async () => {
    const { call } = makeHarness();
    const res = await call("GET", "/api/bots/bot-1/other");
    expect(res.result).toBe(PASS);
  });

  describe("GET /api/bots/:id/computer", () => {
    it("returns non-cloud surface when threadId resolves away from cloud", async () => {
      const { call } = makeHarness({ computerPreviewSurface: vi.fn(async () => "vm") });
      const res = await call("GET", "/api/bots/bot-1/computer?threadId=thread-1");
      expect(res.status).toBe(200);
      expect(res.payload).toEqual({ surface: "vm", configured: false, backend: "box" });
    });

    it("returns team computer status when inherited", async () => {
      const team: TeamComputerRecord = { id: "tc-1", name: "Shared Desk" } as TeamComputerRecord;
      const { call, boatApi } = makeHarness({ inheritedTeamComputer: vi.fn(() => team) });
      const res = await call("GET", "/api/bots/bot-1/computer");
      expect(res.status).toBe(200);
      expect(boatApi.boatStatus).toHaveBeenCalledWith({}, "computer_tc-1");
      expect(res.payload).toMatchObject({ surface: "cloud", backend: "box", teamComputer: { id: "tc-1", name: "Shared Desk" } });
    });

    it("routes to vps or box status based on cloudBackend", async () => {
      const vpsBot = makeBot({ cloudBackend: "vps" });
      const { call, vpsApi } = makeHarness({ computerPreviewBot: vi.fn(() => vpsBot) });
      const res = await call("GET", "/api/bots/bot-1/computer");
      expect(res.status).toBe(200);
      expect(vpsApi.vpsComputerStatus).toHaveBeenCalled();
      expect(res.payload).toMatchObject({ surface: "cloud", backend: "vps" });
    });
  });

  describe("GET/POST /api/bots/:id/computer/control", () => {
    it("enforces JSON content-type, valid lease id, and phone VM lease requirement", async () => {
      const { call } = makeHarness();
      expect((await call("POST", "/api/bots/bot-1/computer/control", { headers: { "content-type": "text/plain" } })).status).toBe(415);
      expect((await call("POST", "/api/bots/bot-1/computer/control", { body: { action: "take", controlLeaseId: "short" } })).status).toBe(400);

      const phoneHarness = makeHarness({
        sharedVm: {
          shown: vi.fn((s) => s),
          botSnapshot: vi.fn(() => BASE_SNAPSHOT),
          release: vi.fn(() => ({ snapshot: BASE_SNAPSHOT, released: true })),
          check: vi.fn(() => ({ ...BASE_SNAPSHOT, owned: true })),
          holdKey: vi.fn(() => "desktop:local/shared"),
          takeRefusal: vi.fn(() => null),
          armed: vi.fn(() => true),
        },
      });
      const phoneRes = await phoneHarness.call("POST", "/api/bots/bot-1/computer/control", { body: { action: "take" } });
      expect(phoneRes.status).toBe(400);
      expect(phoneRes.payload).toEqual({
        error: "A phone's take of a Local VM needs a controlLeaseId, so its hold can lapse when the phone goes away",
      });
    });

    it("allows lease release even when the named task is gone, while rejecting take", async () => {
      const { call, deps } = makeHarness();
      const leaseId = "lease_0123456789abcdef";
      const takeGone = await call("POST", "/api/bots/bot-1/computer/control?threadId=deleted-thread", {
        body: { action: "take", controlLeaseId: leaseId },
      });
      expect(takeGone.status).toBe(404);

      const releaseGone = await call("POST", "/api/bots/bot-1/computer/control?threadId=deleted-thread", {
        body: { action: "release", controlLeaseId: leaseId },
      });
      expect(releaseGone.status).toBe(200);
      expect(deps.cloudComputerPower.renew).toHaveBeenCalledWith("bot-1");
      expect(releaseGone.payload).toMatchObject({ released: true });
    });

    it("acquires lease and checks busy lifecycle guard on take", async () => {
      const busyHarness = makeHarness({ boatLifecycleBusyBots: new Set(["bot-1"]) });
      const busyRes = await busyHarness.call("POST", "/api/bots/bot-1/computer/control", { body: { action: "take" } });
      expect(busyRes.status).toBe(409);

      const { call, deps } = makeHarness();
      const leaseId = "lease_0123456789abcdef";
      const ok = await call("POST", "/api/bots/bot-1/computer/control", {
        body: { action: "take", controlLeaseId: leaseId },
      });
      expect(ok.status).toBe(200);
      expect(deps.computerControl.acquireLease).toHaveBeenCalledWith("bot-1", leaseId, { armed: false });
      expect(ok.payload).toMatchObject({ held: true, owned: true, acquired: true });
    });
  });

  describe("POST /api/bots/:id/computer/viewer-close", () => {
    it("closes session viewers and delegates to VPS tunnel close when backend is vps", async () => {
      const { call, deps } = makeHarness({ desktopViewer: { closeForOwner: vi.fn(() => 2) } });
      const boxRes = await call("POST", "/api/bots/bot-1/computer/viewer-close", { auth: SESSION_AUTH });
      expect(boxRes.status).toBe(200);
      expect(deps.desktopViewer.closeForOwner).toHaveBeenCalledWith("sess-1", "bot-1");
      expect(boxRes.payload).toEqual({ closed: true });

      const vpsBot = makeBot({ cloudBackend: "vps" });
      const vpsHarness = makeHarness({ computerPreviewBot: vi.fn(() => vpsBot) });
      const vpsRes = await vpsHarness.call("POST", "/api/bots/bot-1/computer/viewer-close");
      expect(vpsRes.status).toBe(200);
      expect(vpsHarness.vpsApi.closeVpsDesktopTunnel).toHaveBeenCalledWith("bot-1");
    });
  });

  describe("POST /api/bots/:id/computer/:action", () => {
    it("enforces team computer guards, control-held check on join, and screenshot power usage", async () => {
      const team: TeamComputerRecord = { id: "tc-1", name: "Shared Desk" } as TeamComputerRecord;
      const { call, deps, boatApi } = makeHarness({ inheritedTeamComputer: vi.fn(() => team) });

      expect((await call("POST", "/api/bots/bot-1/computer/provision")).status).toBe(409);
      expect((await call("POST", "/api/bots/bot-1/computer/exec")).status).toBe(409);
      expect((await call("POST", "/api/bots/bot-1/computer/join")).status).toBe(409);

      const shot = await call("POST", "/api/bots/bot-1/computer/screenshot");
      expect(shot.status).toBe(200);
      expect(shot.headers.get("cache-control")).toBe("private, no-store");
      expect(boatApi.screenshotBoat).toHaveBeenCalledWith({}, "computer_tc-1");
      expect(deps.cloudComputerPower.used).toHaveBeenCalledWith("computer_tc-1");
    });

    it("rewrites remote VPS joinUrl to desktopViewerUrl and enforces VPS guards", async () => {
      const vpsBot = makeBot({ cloudBackend: "vps", computer: undefined, autoStartVps: false });
      const { call, vpsApi, releaseLifecycle } = makeHarness({
        store: {
          bot: vi.fn(() => vpsBot),
          projectBotForTask: vi.fn(() => vpsBot),
        },
        computerPreviewBot: vi.fn(() => vpsBot),
      });

      const provisionDenied = await call("POST", "/api/bots/bot-1/computer/provision");
      expect(provisionDenied.status).toBe(409);
      expect(releaseLifecycle).toHaveBeenCalledTimes(1);

      const joinRemote = await call("POST", "/api/bots/bot-1/computer/join", { auth: SESSION_AUTH });
      expect(joinRemote.status).toBe(200);
      expect(vpsApi.vpsComputerJoin).toHaveBeenCalledWith({}, "bot-1", undefined, true);
      expect(joinRemote.payload).toEqual({
        joinUrl: "/desktop-viewer#target=vps%2Fbot-1&threadId=thread-1",
      });
    });

    it("handles box busy turn, command length, remove (202), and join/sleep power tracking", async () => {
      const busyHarness = makeHarness({ botHasActiveTurn: vi.fn(() => true) });
      const sleepBusy = await busyHarness.call("POST", "/api/bots/bot-1/computer/sleep");
      expect(sleepBusy.status).toBe(409);
      expect(sleepBusy.payload).toEqual({ error: CLOUD_COMPUTER_BUSY_ERROR });

      const { call, deps, boatApi, resetCloudComputer, releaseLifecycle } = makeHarness();
      const tooLong = await call("POST", "/api/bots/bot-1/computer/exec", { body: { command: "x".repeat(20) } });
      expect(tooLong.status).toBe(400);

      const removed = await call("POST", "/api/bots/bot-1/computer/remove");
      expect(removed.status).toBe(202);
      expect(resetCloudComputer).toHaveBeenCalled();

      const slept = await call("POST", "/api/bots/bot-1/computer/sleep");
      expect(slept.status).toBe(200);
      expect(boatApi.sleepBoat).toHaveBeenCalled();
      expect(releaseLifecycle).toHaveBeenCalledTimes(1);
      expect(deps.cloudComputerPower.used).not.toHaveBeenCalled();

      const joined = await call("POST", "/api/bots/bot-1/computer/join");
      expect(joined.status).toBe(200);
      expect(boatApi.joinBoat).toHaveBeenCalled();
      expect(deps.cloudComputerPower.used).toHaveBeenCalledWith("bot-1");
    });
  });
});
