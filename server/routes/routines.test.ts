import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VisibleSet } from "../bot-visibility.ts";
import { CLOUD_NOBODY_KEY, CLOUD_OUTSIDE_KEY } from "../cloud-sharing.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine, RoutineRun } from "../routines.ts";
import { createRoutineRoutes, type RoutineRouteDeps } from "./routines.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const OWNER_AUTH = { kind: "session", session: { id: "s1", scopes: ["admin"] } } as unknown as RequestAuth;
const GUEST_AUTH = { kind: "session", session: { id: "s2", scopes: [] } } as unknown as RequestAuth;

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "rt-1",
    name: "Morning brief",
    prompt: "Summarize inbox",
    target: "bot",
    botId: "bot-1",
    runOn: "maus",
    enabled: true,
    schedule: { type: "daily", hour: 9, minute: 0 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as unknown as Routine;
}

function makeRun(overrides: Partial<RoutineRun> = {}): RoutineRun {
  return {
    id: "run-1",
    routineId: "rt-1",
    botId: "bot-1",
    status: "completed",
    scheduledFor: 1_000,
    ...overrides,
  } as unknown as RoutineRun;
}

async function createFixture(options: {
  auth?: RequestAuth;
  routines?: Routine[];
  runs?: RoutineRun[];
  moveFrozen?: boolean;
  standIns?: Array<[string, { name: string }]>;
  cloudHome?: boolean;
  cloudTeam?: boolean;
  cloudOwnerKey?: string | null;
  cloudOwnerSession?: (auth: RequestAuth) => boolean;
  visible?: Partial<VisibleSet>;
  hiddenRoutineTarget?: (body: unknown, visible: VisibleSet) => string | null;
  teamBodyRefusal?: (auth: RequestAuth, body: unknown) => { status: number; error: string } | null;
  cloudRoutineAuthors?: RoutineRouteDeps["cloudRoutineAuthors"];
  phoneRoutineAuthors?: RoutineRouteDeps["phoneRoutineAuthors"];
  phoneRoutineEdited?: RoutineRouteDeps["phoneRoutineEdited"];
  ownHomeOwner?: (auth: RequestAuth) => boolean;
  routineLending?: boolean;
} = {}) {
  const list = [...(options.routines ?? [makeRoutine()])];
  const runs = [...(options.runs ?? [makeRun()])];
  const writersSeen: string[] = [];
  const ownerStartedRoutineRuns = new Set<string>();

  const manager = {
    listRoutines: vi.fn(() => list),
    listRuns: vi.fn(() => runs),
    occurrences: vi.fn(() => [{ id: "occ-1", routineId: "rt-1", scheduledFor: 1_000, status: "done", lastStartAt: 1_000, lease: null }]),
    create: vi.fn((input: Record<string, unknown>) => {
      const created = makeRoutine({ id: "rt-new", name: String(input.name ?? "New"), botId: String(input.botId ?? "bot-1") });
      list.push(created);
      return created;
    }),
    wakeHold: vi.fn(() => ({ hold: true, until: 5_000 })),
    runNow: vi.fn((id: string) => (list.some((r) => r.id === id) ? makeRun({ id: `run-${id}`, routineId: id, status: "running" }) : null)),
    update: vi.fn((id: string, patch: Record<string, unknown>) => {
      const existing = list.find((r) => r.id === id);
      if (!existing) return null;
      Object.assign(existing, patch);
      return existing;
    }),
    remove: vi.fn((id: string) => {
      const idx = list.findIndex((r) => r.id === id);
      if (idx < 0) return false;
      list.splice(idx, 1);
      return true;
    }),
    markAllSeen: vi.fn((filter: (run: RoutineRun) => boolean) => runs.filter(filter)),
    cancelRun: vi.fn(async (id: string) => runs.find((r) => r.id === id) ?? null),
    markSeen: vi.fn((id: string) => runs.find((r) => r.id === id) ?? null),
  };

  const routes = [createRoutineRoutes({
    routines: () => manager as unknown as ReturnType<RoutineRouteDeps["routines"]>,
    visibleFor: () => ({
      everything: false,
      filtersThreads: false,
      bot: () => true,
      group: () => true,
      thread: () => true,
      hides: () => false,
      routineShown: () => true,
      ...options.visible,
    } as unknown as VisibleSet),
    hiddenRoutineTarget: options.hiddenRoutineTarget ?? (() => null),
    teamRoutines: {
      bodyRefusal: options.teamBodyRefusal ?? (() => null),
      justMe: (_auth, body) => body,
    },
    standIns: () => new Map(options.standIns ?? []),
    routineModelChecks: {
      check: (raw) => ({ ok: true, selection: raw as never }),
      bot: () => null,
      engineSwitchNeedsAsk: () => false,
    },
    withRoutineWriter: (writer, work) => {
      writersSeen.push(writer);
      return work();
    },
    actorKey: (auth) => (auth === OWNER_AUTH ? "p_owner" : "p_guest"),
    cloudHome: options.cloudHome ?? false,
    cloudTeam: options.cloudTeam ?? false,
    cloudOwnerKey: options.cloudOwnerKey ?? null,
    cloudOwnerSession: options.cloudOwnerSession ?? ((auth) => auth === OWNER_AUTH),
    cloudOwnerPerson: (person) => person === (options.cloudOwnerKey ?? "p_owner"),
    ownerOrAdmin: (auth) => auth === OWNER_AUTH,
    ownHomeOwner: options.ownHomeOwner ?? ((auth) => auth === OWNER_AUTH),
    routineLending: () => options.routineLending ?? false,
    cloudRoutineAuthors: options.cloudRoutineAuthors ?? null,
    phoneRoutineAuthors: options.phoneRoutineAuthors ?? null,
    phoneRoutineEdited: options.phoneRoutineEdited ?? vi.fn(),
    moveFrozen: () => options.moveFrozen ?? false,
    botsWorking: () => false,
    ownerStartedRoutineRuns,
  })];

  const auth = options.auth ?? OWNER_AUTH;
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

  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  return { call, manager, writersSeen, ownerStartedRoutineRuns };
}

describe("createRoutineRoutes", () => {
  it("lists visible routines, runs, optional occurrence history, and respects moveFreeze on wake", async () => {
    const { call } = await createFixture({
      routines: [
        makeRoutine({ id: "rt-vis", botId: "bot-vis", resultsThreadId: "hidden-thread" }),
        makeRoutine({ id: "rt-hid", botId: "bot-hid" }),
      ],
      runs: [
        makeRun({ id: "run-vis", routineId: "rt-vis", botId: "bot-vis" }),
        makeRun({ id: "run-hid", routineId: "rt-hid", botId: "bot-hid" }),
      ],
      visible: {
        filtersThreads: true,
        bot: (id) => id === "bot-vis",
        hides: (id) => id === "hidden-thread",
      },
      moveFrozen: false,
    });

    const listed = await call("GET", "/api/routines?history=rt-vis");
    expect(listed.status).toBe(200);
    expect((listed.body.routines as Array<Record<string, unknown>>).map((r) => r.id)).toEqual(["rt-vis"]);
    expect((listed.body.routines as Array<Record<string, unknown>>)[0]?.resultsThreadId).toBeUndefined();
    expect((listed.body.runs as Array<Record<string, unknown>>).map((r) => r.id)).toEqual(["run-vis"]);
    expect(listed.body.occurrences).toEqual([{ id: "occ-1", scheduledFor: 1_000, status: "done" }]);

    const wakeOpen = await call("GET", "/api/routines/wake");
    expect(wakeOpen).toEqual({ status: 200, body: { hold: true, until: 5_000 } });

    const frozen = await createFixture({ moveFrozen: true });
    expect(await frozen.call("GET", "/api/routines/wake")).toEqual({ status: 200, body: { hold: false } });
  });

  it("creates routines with stand-in, visibility, and team refusals, recording cloud and phone authorship", async () => {
    const cloudRoutineAuthors = {
      record: vi.fn(),
      wrote: vi.fn(),
      writer: vi.fn(),
      recorded: vi.fn(() => false),
      authored: vi.fn(() => false),
      forget: vi.fn(),
      remove: vi.fn(),
    };
    const phoneRoutineAuthors = { record: vi.fn(), authored: vi.fn(() => false), remove: vi.fn() };

    const blockedStandIn = await createFixture({ standIns: [["bot-away", { name: "Away Bot" }]] });
    const standInRes = await blockedStandIn.call("POST", "/api/routines", { name: "A", botId: "bot-away" });
    expect(standInRes.status).toBe(409);

    const blockedHidden = await createFixture({ hiddenRoutineTarget: () => "no such bot" });
    expect(await blockedHidden.call("POST", "/api/routines", { name: "A", botId: "bot-1" })).toEqual({
      status: 404,
      body: { error: "no such bot" },
    });

    const blockedTeam = await createFixture({ teamBodyRefusal: () => ({ status: 403, error: "not yours" }) });
    expect(await blockedTeam.call("POST", "/api/routines", { name: "A", botId: "bot-1" })).toEqual({
      status: 403,
      body: { error: "not yours" },
    });

    const { call, writersSeen } = await createFixture({ cloudRoutineAuthors, phoneRoutineAuthors });
    const created = await call("POST", "/api/routines", { name: "Daily", botId: "bot-1" });
    expect(created.status).toBe(201);
    expect(writersSeen).toEqual(["p_owner"]);
    expect(cloudRoutineAuthors.record).toHaveBeenCalledTimes(1);
    expect(cloudRoutineAuthors.wrote).toHaveBeenCalledWith("rt-new", "p_owner");
    expect(phoneRoutineAuthors.record).toHaveBeenCalledTimes(1);
  });

  it("tracks owner-started runs on POST /run and preserves cloud authorship transitions on PATCH and DELETE", async () => {
    const cloudRoutineAuthors = {
      record: vi.fn(),
      wrote: vi.fn(),
      writer: vi.fn(() => CLOUD_OUTSIDE_KEY),
      recorded: vi.fn(() => false),
      authored: vi.fn(() => false),
      forget: vi.fn(),
      remove: vi.fn(),
    };
    const phoneRoutineEdited = vi.fn();

    const { call, ownerStartedRoutineRuns, writersSeen } = await createFixture({
      cloudHome: true,
      cloudOwnerKey: "p_owner",
      cloudRoutineAuthors,
      phoneRoutineEdited,
    });

    const runRes = await call("POST", "/api/routines/rt-1/run");
    expect(runRes.status).toBe(201);
    expect(ownerStartedRoutineRuns.has("run-rt-1")).toBe(true);
    expect(await call("POST", "/api/routines/missing/run")).toEqual({ status: 404, body: { error: "no such routine" } });

    // Owner toggling enabled without rewriting prompt keeps CLOUD_OUTSIDE_KEY writer and does not re-author
    const toggled = await call("PATCH", "/api/routines/rt-1", { enabled: false });
    expect(toggled.status).toBe(200);
    expect(writersSeen.at(-1)).toBe(CLOUD_OUTSIDE_KEY);
    expect(cloudRoutineAuthors.record).not.toHaveBeenCalled();

    // Owner rewriting prompt renews ownership
    const rewritten = await call("PATCH", "/api/routines/rt-1", { prompt: "New instructions" });
    expect(rewritten.status).toBe(200);
    expect(writersSeen.at(-1)).toBe("p_owner");
    expect(cloudRoutineAuthors.record).toHaveBeenCalledTimes(1);
    expect(phoneRoutineEdited).toHaveBeenCalledWith(OWNER_AUTH, expect.objectContaining({ id: "rt-1" }), true);

    // Non-owner edit forgets owner authorship and records actor key when prompt changes
    const guestFixture = await createFixture({
      auth: GUEST_AUTH,
      cloudHome: true,
      cloudOwnerKey: "p_owner",
      cloudRoutineAuthors,
    });
    const guestPatch = await guestFixture.call("PATCH", "/api/routines/rt-1", { name: "Renamed", prompt: "Guest instructions" });
    expect(guestPatch.status).toBe(200);
    expect(cloudRoutineAuthors.forget).toHaveBeenCalledWith("rt-1");
    expect(cloudRoutineAuthors.wrote).toHaveBeenCalledWith("rt-1", "p_guest");

    // Delete removes routine and author record
    expect(await call("DELETE", "/api/routines/rt-1")).toEqual({ status: 200, body: { ok: true } });
    expect(cloudRoutineAuthors.remove).toHaveBeenCalledWith("rt-1");
    expect(await call("DELETE", "/api/routines/rt-1")).toEqual({ status: 404, body: { error: "no such routine" } });
  });

  it("marks visible runs seen, cancels or marks individual runs, and passes through unmatched routes", async () => {
    const { call, manager } = await createFixture({
      runs: [
        makeRun({ id: "run-1", botId: "bot-1" }),
        makeRun({ id: "run-2", botId: "bot-hidden" }),
      ],
      visible: { bot: (id) => id === "bot-1" },
    });

    const seenAll = await call("POST", "/api/routine-runs/seen-all");
    expect(seenAll.status).toBe(200);
    expect((seenAll.body.runs as Array<Record<string, unknown>>).map((r) => r.id)).toEqual(["run-1"]);

    expect(await call("POST", "/api/routine-runs/run-1/cancel")).toEqual({
      status: 200,
      body: { run: expect.objectContaining({ id: "run-1" }) },
    });
    expect(manager.cancelRun).toHaveBeenCalledWith("run-1");

    expect(await call("POST", "/api/routine-runs/run-1/seen")).toEqual({
      status: 200,
      body: { run: expect.objectContaining({ id: "run-1" }) },
    });
    expect(manager.markSeen).toHaveBeenCalledWith("run-1");

    expect(await call("POST", "/api/routine-runs/missing/cancel")).toEqual({
      status: 404,
      body: { error: "no such active run" },
    });

    expect(await call("DELETE", "/api/routines")).toEqual({ status: 404, body: { error: "not routed" } });
    expect(await call("GET", "/api/routine-runs/run-1/cancel")).toEqual({ status: 404, body: { error: "not routed" } });
    expect(CLOUD_NOBODY_KEY).toMatch(/^p_/);
  });

  it("enforces routineLendRefusal on POST and PATCH when useLentComputer is set", async () => {
    const { call } = await createFixture({
      auth: GUEST_AUTH,
      routineLending: true,
      ownHomeOwner: (auth) => auth === OWNER_AUTH,
      routines: [makeRoutine({ id: "rt-lent", useLentComputer: true })],
    });
    const postRes = await call("POST", "/api/routines", { name: "Lent", prompt: "Do work", botId: "bot-1", useLentComputer: true });
    expect(postRes.status).toBe(403);
    const patchRes = await call("PATCH", "/api/routines/rt-lent", { prompt: "Changed" });
    expect(patchRes.status).toBe(403);
    const offRes = await call("PATCH", "/api/routines/rt-lent", { useLentComputer: false });
    expect(offRes.status).toBe(200);
  });
});
