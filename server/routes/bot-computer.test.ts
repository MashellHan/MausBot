import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { VisibleSet } from "../bot-visibility.ts";
import type { ControlSnapshot } from "../computer-control.ts";
import type { AppConfig } from "../config.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import type { TeamComputerRecord } from "../team-computers.ts";
import { createBotComputerRoutes, type BotComputerRouteDeps, type RemoteComputerProvider } from "./bot-computer.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const SESSION_AUTH = { kind: "session", scopes: ["admin", "client"], session: { id: "sess-1", scopes: ["admin", "client"] } } as unknown as RequestAuth;

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id: "bot-1",
    name: "Maus",
    threadId: "thread-1",
    computer: "cloud",
    cloudBackend: "box",
    busy: false,
    ...overrides,
  } as unknown as BotRecord;
}

function makeSnapshot(overrides: Partial<ControlSnapshot> = {}): ControlSnapshot {
  return {
    held: false,
    holder: null,
    waiting: false,
    ...overrides,
  } as unknown as ControlSnapshot;
}

async function createFixture(options: {
  bot?: BotRecord | undefined;
  projectTask?: boolean;
  surface?: string;
  teamComputer?: TeamComputerRecord;
  busyBots?: string[];
  transitions?: RemoteComputerProvider[];
  takeRefusal?: string | null;
  holdKey?: string | null;
  armed?: boolean;
  held?: boolean;
  botHasActiveTurn?: boolean;
  auth?: RequestAuth;
} = {}) {
  const bot = "bot" in options ? options.bot : makeBot();
  const closedForOwner = vi.fn(() => 1);
  const renew = vi.fn();
  const used = vi.fn();
  const take = vi.fn(() => makeSnapshot({ held: true }));
  const release = vi.fn(() => makeSnapshot({ held: false }));
  const acquireLease = vi.fn(() => ({ snapshot: makeSnapshot({ held: true }), owned: true, acquired: true }));
  const sharedRelease = vi.fn(() => ({ snapshot: makeSnapshot({ held: false }), released: true }));
  const sharedCheck = vi.fn(() => ({ ...makeSnapshot({ held: true }), owned: true }));

  const deps: BotComputerRouteDeps = {
    cfg: () => ({} as AppConfig),
    bot: (id) => (bot && bot.id === id ? bot : undefined),
    projectBotForTask: (id) => (bot && bot.id === id && options.projectTask !== false ? bot : undefined),
    computerPreviewBot: (id) => (bot && bot.id === id ? bot : undefined),
    computerPreviewSurface: async () => options.surface ?? "cloud",
    inheritedTeamComputer: () => options.teamComputer,
    teamComputerOwner: (id) => `team-${id}`,
    botComputerControlKey: (b) => b.id,
    visibleFor: () => ({ hides: () => false } as unknown as VisibleSet),
    sharedVm: {
      shown: <T extends ControlSnapshot>(snap: T) => snap,
      botSnapshot: () => makeSnapshot({ held: options.held ?? false }),
      release: sharedRelease,
      check: sharedCheck,
      holdKey: () => ("holdKey" in options ? options.holdKey! : "bot-1"),
      takeRefusal: () => options.takeRefusal ?? null,
      armed: () => options.armed ?? false,
      computerKind: () => "vm",
    },
    computerControl: {
      snapshot: () => makeSnapshot({ held: options.held ?? false }),
      release,
      releaseLease: vi.fn(() => ({ snapshot: makeSnapshot({ held: false }), released: true })),
      beat: vi.fn(() => true),
      take,
      acquireLease,
    },
    cloudComputerPower: { renew, used },
    desktopViewer: { closeForOwner: closedForOwner },
    desktopViewerUrl: (target) => `/viewer/${target}`,
    computerPreviews: { capture: <T>(_key: string, work: () => Promise<T>) => work() },
    boatLifecycleBusyBots: new Set(options.busyBots ?? []),
    vpsJoinRequests: new Map(),
    computerProviderConfigTransitions: new Set(options.transitions ?? []),
    providerTransitionMessage: (p) => `${p} provider changing`,
    claimTeamComputerLifecycle: () => () => {},
    claimBotComputerLifecycle: () => () => {},
    activeVpsThreads: new Map(),
    botHasActiveTurn: () => options.botHasActiveTurn ?? false,
    cloudComputerBusyError: "cloud computer busy",
    managedBoatOwners: () => [],
    claimManagedBoatMutation: () => () => {},
    controlLeaseIdSchema: z.string().min(16).max(120).regex(/^[A-Za-z0-9_-]+$/),
  };

  const routes = [createBotComputerRoutes(deps)];
  const auth = options.auth ?? SESSION_AUTH;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })
      .then((answered) => {
        if (!answered) json(res, 404, { error: "not routed" });
      });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, body?: unknown, contentType = "application/json") => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined || method === "POST" ? { "content-type": contentType } : {},
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return { call, closedForOwner, renew, take, release, acquireLease, sharedRelease, sharedCheck };
}

describe("createBotComputerRoutes", () => {
  it("returns non-cloud surface early on GET /computer and 404 for unknown bots", async () => {
    const missing = await createFixture({ bot: undefined });
    expect(await missing.call("GET", "/api/bots/missing/computer")).toEqual({ status: 404, body: { error: "no such bot" } });

    const localSurface = await createFixture({ surface: "local" });
    expect(await localSurface.call("GET", "/api/bots/bot-1/computer?threadId=thread-1")).toEqual({
      status: 200,
      body: { surface: "local", configured: false, backend: "box" },
    });
  });

  it("handles GET/POST/invalid methods and lease validation on /computer/control", async () => {
    const { call, take, release, acquireLease, sharedRelease, sharedCheck, renew } = await createFixture();

    expect(await call("GET", "/api/bots/bot-1/computer/control")).toEqual({
      status: 200,
      body: { held: false, holder: null, waiting: false },
    });

    expect(await call("PUT", "/api/bots/bot-1/computer/control")).toEqual({
      status: 405,
      body: { error: "method not allowed" },
    });

    expect(await call("POST", "/api/bots/bot-1/computer/control", "{}", "text/plain")).toEqual({
      status: 415,
      body: { error: "content-type must be application/json" },
    });

    expect(await call("POST", "/api/bots/bot-1/computer/control", { action: "take", controlLeaseId: "short" })).toEqual({
      status: 400,
      body: { error: "controlLeaseId is invalid" },
    });

    expect(await call("POST", "/api/bots/bot-1/computer/control", { action: "bogus" })).toEqual({
      status: 400,
      body: { error: "action must be take, release, or check" },
    });

    const taken = await call("POST", "/api/bots/bot-1/computer/control", { action: "take" });
    expect(taken.status).toBe(200);
    expect(take).toHaveBeenCalledWith("bot-1", "vm");

    const leased = await call("POST", "/api/bots/bot-1/computer/control", {
      action: "take",
      controlLeaseId: "lease_1234567890abcd",
    });
    expect(leased.status).toBe(200);
    expect(leased.body.acquired).toBe(true);
    expect(acquireLease).toHaveBeenCalledWith("bot-1", "lease_1234567890abcd", { armed: false, computer: "vm" });

    expect((await call("POST", "/api/bots/bot-1/computer/control", {
      action: "check",
      controlLeaseId: "lease_1234567890abcd",
    })).status).toBe(200);
    expect(sharedCheck).toHaveBeenCalled();

    const released = await call("POST", "/api/bots/bot-1/computer/control", {
      action: "release",
      controlLeaseId: "lease_1234567890abcd",
    });
    expect(released.status).toBe(200);
    expect(released.body.released).toBe(true);
    expect(renew).toHaveBeenCalledWith("bot-1");
    expect(sharedRelease).toHaveBeenCalled();

    expect((await call("POST", "/api/bots/bot-1/computer/control", { action: "release" })).status).toBe(200);
    expect(release).toHaveBeenCalledWith("bot-1");
  });

  it("enforces busy, armed phone lease, and gone-task guards on /computer/control", async () => {
    const busy = await createFixture({ busyBots: ["bot-1"] });
    expect((await busy.call("POST", "/api/bots/bot-1/computer/control", { action: "take" })).status).toBe(409);

    const armedPhone = await createFixture({ armed: true });
    expect((await armedPhone.call("POST", "/api/bots/bot-1/computer/control", { action: "take" })).status).toBe(400);

    const goneTask = await createFixture({ projectTask: false });
    expect(await goneTask.call("POST", "/api/bots/bot-1/computer/control?threadId=gone-1", { action: "take" })).toEqual({
      status: 404,
      body: { error: "no such task" },
    });
    expect((await goneTask.call("POST", "/api/bots/bot-1/computer/control?threadId=gone-1", {
      action: "release",
      controlLeaseId: "lease_1234567890abcd",
    })).status).toBe(200);
  });

  it("closes desktop viewers on POST /viewer-close and guards mutations on /computer/:verb", async () => {
    const { call, closedForOwner } = await createFixture();
    expect(await call("POST", "/api/bots/bot-1/computer/viewer-close", {}, "text/plain")).toEqual({
      status: 415,
      body: { error: "content-type must be application/json" },
    });
    expect(await call("POST", "/api/bots/bot-1/computer/viewer-close", {})).toEqual({
      status: 200,
      body: { closed: true },
    });
    expect(closedForOwner).toHaveBeenCalledWith("sess-1", "bot-1");

    const transitioning = await createFixture({ transitions: ["box"] });
    expect(await transitioning.call("POST", "/api/bots/bot-1/computer/provision", {})).toEqual({
      status: 409,
      body: { error: "box provider changing" },
    });

    const team = await createFixture({ teamComputer: { id: "tc-1", name: "Shared" } as TeamComputerRecord, held: false });
    expect(await team.call("POST", "/api/bots/bot-1/computer/provision", {})).toEqual({
      status: 409,
      body: { error: "Manage this shared computer from the Team map" },
    });
    expect(await team.call("POST", "/api/bots/bot-1/computer/join", {})).toEqual({
      status: 409,
      body: { error: "Take control before opening this shared desktop" },
    });

    const activeTurn = await createFixture({ botHasActiveTurn: true });
    expect(await activeTurn.call("POST", "/api/bots/bot-1/computer/sleep", {})).toEqual({
      status: 409,
      body: { error: "cloud computer busy" },
    });

    const autoBot = await createFixture({ bot: makeBot({ computer: undefined }) });
    expect(await autoBot.call("POST", "/api/bots/bot-1/computer/provision", {})).toEqual({
      status: 409,
      body: { error: "Choose Cloud computer before changing or opening this cloud computer. Auto only checks existing computer state." },
    });

    expect(await call("GET", "/api/bots/bot-1/other")).toEqual({ status: 404, body: { error: "not routed" } });
  });
});
