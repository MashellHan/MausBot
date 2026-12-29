// A loopback stand-in for the Cloud's relay (the box dialect, as included cloud computers reach Boat) plays a computer
// whose machine is gone. No network, no real computer; the data folder is the test's own.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "./config.ts";

type Box = { id: string; name: string; state: string; error?: string; hydrated?: boolean; lastSnapshotStatus?: string; replace?: string; stateSince?: string; resumedAt?: string };
type Seen = { method: string; path: string; headers: IncomingMessage["headers"] };

const ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
let made = 0;
const newId = () => `bx_${String(made++).padStart(8, "0").split("").map((digit) => ALPHABET[Number(digit)]).join("")}`;
const opId = (boxId: string) => `bdop_${Buffer.from(boxId.padEnd(16, "x")).toString("hex").slice(0, 32)}`;

let server: Server;
let boxes: Box[] = [];
let requests: Seen[] = [];
let commandStatus = new Map<string, number>();
let boxReadStatus = new Map<string, number>();
let listStatus = 200;
let deleteCompletes = true;
let resumeAnswers = new Set<string>();
let deleteDelayMs = 0;
let autoOn = true;
let stalls: number[] = [];
let turnBusy = new Set<string>();
let otherBotUsed = new Set<string>();
let claimBlocked = new Set<string>();
let claimsHeld = new Set<string>();
let deleteFails = new Set<string>();
let createdIds: Array<[string, string]> = [];
let onBoxRead: (() => void) | null = null;
const teamOwners = new Set<string>();
const watched = new Set<string>();
const deleteSpans: Array<{ boxId: string; start: number; end: number }> = [];
/** The recovery's requests to the stand-in: each answer is read whole before the recovery sees it. */
let inFlight = 0, sent = 0;
const pendingDeletes = new Set<string>();

const send = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://relay.test");
      const path = url.pathname.replace(/^\/relay\/api\/box\/v1/, "");
      requests.push({ method: req.method ?? "GET", path, headers: req.headers });
      const body = raw ? JSON.parse(raw) : {};
      const method = req.method;
      if (path === "/boxes" && method === "GET") {
        if (listStatus !== 200) return send(res, listStatus, { ok: false, code: "upstream_unavailable", message: "Cloud computers could not be reached." });
        return send(res, 200, { ok: true, boxes, pageInfo: { nextCursor: null } });
      }
      if (path === "/boxes" && method === "POST") {
        const box = { id: newId(), name: "", state: "ready" };
        boxes.push(box);
        return send(res, 200, { ok: true, box });
      }
      const operation = /^\/deletion-operations\/([^/]+)$/.exec(path);
      if (operation && method === "GET") {
        const target = [...pendingDeletes].find((id) => opId(id) === operation[1]);
        const status = target && !deleteCompletes ? "pending" : "completed";
        if (target && status === "completed") { pendingDeletes.delete(target); boxes = boxes.filter((box) => box.id !== target); }
        return send(res, 200, { ok: true, operation: { id: operation[1], kind: "box", targetId: target ?? "", status } });
      }
      const match = /^\/boxes\/([^/]+)(?:\/(stop|resume|commands|desktop))?$/.exec(path);
      const box = match ? boxes.find((candidate) => candidate.id === match[1]) : undefined;
      if (!match || !box) return send(res, 404, { ok: false, code: "not_found", message: "That cloud computer does not exist." });
      const action = match[2];
      if (!action && method === "GET") {
        onBoxRead?.();
        const status = boxReadStatus.get(box.id) ?? 200;
        return status === 200 ? send(res, 200, { ok: true, box }) : send(res, status, { ok: false, code: "upstream_unavailable" });
      }
      if (!action && method === "PATCH") { box.name = body.name; return send(res, 200, { ok: true, box }); }
      if (!action && method === "DELETE") {
        if (deleteFails.has(box.id)) return send(res, 502, { ok: false, code: "upstream_unavailable", message: "Delete failed" });
        if (req.headers["x-ascii-confirm-delete"] !== box.id) return send(res, 409, { ok: false, code: "confirmation_required" });
        const start = Date.now();
        setTimeout(() => {
          if (deleteCompletes) boxes = boxes.filter((candidate) => candidate.id !== box.id);
          else pendingDeletes.add(box.id);
          deleteSpans.push({ boxId: box.id, start, end: Date.now() });
          send(res, 202, { ok: true, operation: { id: opId(box.id), kind: "box", targetId: box.id, status: deleteCompletes ? "completed" : "pending" } });
        }, deleteDelayMs);
        return;
      }
      if (action === "stop") { box.state = "archived"; return send(res, 200, { ok: true, box }); }
      if (action === "resume") {
        box.state = "ready";
        if (resumeAnswers.has(box.id)) commandStatus.delete(box.id);
        return send(res, 200, { ok: true, box });
      }
      if (action === "commands") {
        const status = commandStatus.get(box.id) ?? 200;
        // The relay's answer when Boat's gateway cannot reach the machine.
        return status === 200 ? send(res, 200, { exitCode: 0, stdout: "captured", stderr: "" })
          : send(res, status, { ok: false, code: "upstream_unavailable", message: "Cloud computers could not be reached. Try again in a minute." });
      }
      if (action === "desktop") return send(res, 200, { desktopUrl: "https://desktop.test/view" });
      return send(res, 404, { ok: false });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  vi.stubEnv("OMB_CLOUD_BOAT_URL", `http://127.0.0.1:${port}/relay/api/box/v1`);
  vi.stubEnv("OMB_CLOUD_BOAT_TOKEN", "box_omb_synthetic");
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    inFlight++;
    try {
      const res = await realFetch(...args);
      return new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers: res.headers });
    } finally { inFlight--; sent++; }
  });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const cfg = {} as AppConfig;
let boat: typeof import("./boat.ts");
let recoveryModule: typeof import("./boat-recovery.ts");
let healthModule: typeof import("./boat-health.ts");
let words: typeof import("../shared/cloud-computer-recovery.ts");
let journal: typeof import("./boat-delete-journal.ts");
let at = 10_000_000;
const now = () => at;
let told: Array<[string, string]>;
let recovery: import("./boat-recovery.ts").BoatRecovery;
let health: import("./boat-health.ts").BoatHealth;
let file: string;

async function load() {
  vi.resetModules();
  boat = await import("./boat.ts");
  recoveryModule = await import("./boat-recovery.ts");
  healthModule = await import("./boat-health.ts");
  words = await import("../shared/cloud-computer-recovery.ts");
  journal = await import("./boat-delete-journal.ts");
}
function start(over: Partial<import("./boat-recovery.ts").BoatRecoveryDeps> = {}) {
  told = [];
  health = healthModule.createBoatHealth(now);
  recovery = recoveryModule.createBoatRecovery({ cfg: () => cfg, tell: (owner, line) => told.push([owner, line]), log: () => {}, file, now, health, pollMs: 5, recheckMs: 20,
    claim: (owner) => {
      if (claimBlocked.has(owner)) throw new Error("busy");
      claimsHeld.add(owner);
      return () => { claimsHeld.delete(owner); };
    },
    turnRunning: (owner) => turnBusy.has(owner),
    usedByOther: (owner) => otherBotUsed.has(owner),
    created: (owner, boxId) => { createdIds.push([owner, boxId]); },
    stalled: (from, to) => stalls.some((at) => from <= at && at <= to), autoReplace: () => autoOn, eligible: (owner) => !teamOwners.has(owner), personActive: (owner) => watched.has(owner),
    // One probe stands for the wait, so a restart that does not help is judged at once.
    readiness: { awaitAnswer: async (_cfg, boxId) => ((await boat.probeBoat(cfg, boxId)) === true ? { ok: true, waitedMs: 0 } : { ok: false, phase: "waking", waitedMs: 0 }) },
    ...over });
}

beforeEach(async () => {
  boxes = []; requests = []; commandStatus = new Map(); boxReadStatus = new Map(); listStatus = 200; deleteCompletes = true; resumeAnswers = new Set();
  pendingDeletes.clear();
  deleteDelayMs = 0; autoOn = true; stalls = []; deleteSpans.length = 0; teamOwners.clear(); watched.clear();
  turnBusy = new Set(); otherBotUsed = new Set(); claimBlocked = new Set(); claimsHeld = new Set(); deleteFails = new Set(); createdIds = []; onBoxRead = null;
  at += 24 * 60 * 60_000;
  file = join(mkdtempSync(join(tmpdir(), "omb-repl-")), "boat-replacements.json");
  await load();
  start();
});
afterEach(async () => {
  recovery.close();
  await quiet();
});

let bots = 0;
async function botWith(state: string, extra: Partial<Box> = {}) {
  const botId = `bot-dead-${bots++}`;
  const box = { id: newId(), name: await boat.boatNameFor(botId), state, ...extra };
  boxes.push(box);
  return { botId, box };
}
/** As a turn's start does: provision, then look the computer up. */
const provisioned = async (botId: string) => {
  const created = await boat.provisionBoat(cfg, botId, "Bot");
  await boat.findBoat(cfg, botId);
  return created;
};
const deletes = () => requests.filter((request) => request.method === "DELETE");
const until = async (check: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) if (check()) return;
  throw new Error("timed out");
};
/** A probe that is in flight while the clock jumps took that long, as far as the recovery can tell, so it counts as one
 * this process held up. The jump waits for a moment with no request in flight. */
const jump = async (ms: number) => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await until(() => inFlight === 0);
  at += ms;
};
/** A closed recovery's work under way still finishes: the next test starts once it has sent nothing for a while. */
const quiet = async () => {
  for (let seen = -1, end = Date.now() + 10_000; (seen !== sent || inFlight > 0) && Date.now() < end;) {
    seen = sent;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
/** Three probes with no answer over more than ten minutes, as the health check records them. */
const stopsAnswering = (boxId: string) => {
  health.unanswered(boxId);
  at += 30_000;
  health.unanswered(boxId);
  at += 11 * 60_000;
  health.unanswered(boxId);
};

const stops = () => requests.filter((request) => request.method === "POST" && request.path.endsWith("/stop"));
const DEAD_CONFIRM = 31 * 60_000;
/** The provider's `error` must be read twice, half an hour apart, before the computer is deleted by itself. */
async function deadTwice(botId: string) {
  const before = deletes().length;
  await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
  expect(deletes()).toHaveLength(before);
  at += DEAD_CONFIRM;
}

describe("a cloud computer the provider reports in error", () => {
  it("is never shown or used as ready, is replaced once it stays in error, and the bot and the person are told once", async () => {
    const { botId, box } = await botWith("error", { error: "machine unreachable: 278 consecutive /health failures" });
    expect(await boat.findBoat(cfg, botId)).toBeNull();
    expect(boat.deadBoatOf(botId)).toEqual({ boxId: box.id, name: box.name });
    expect(boat.boatTurnLifecycleAction("error")).toBe("provision");
    expect((await boat.boatStatus(cfg, botId)).box).toBeNull();
    await expect(boat.joinBoat(cfg, botId)).rejects.toThrow(/no computer yet/);

    await deadTwice(botId);
    expect(told).toEqual([[botId, "needsPerson"]]);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]!.headers["x-ascii-confirm-delete"]).toBe(box.id);
    expect(told).toEqual([[botId, "needsPerson"], [botId, "replaced"]]);
    expect(recovery.status(botId)?.state).toBe("replaced");

    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED);
    expect(recovery.notice(created.boxId)).toBeNull();
    expect(told).toHaveLength(2);
    expect(deletes()).toHaveLength(1);
  });

  it("is not deleted while the provider's list fails", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    listStatus = 502;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow();
    expect(deletes()).toHaveLength(0);
  });

  it("is kept when it answered a command moments ago", async () => {
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    health.answered(box.id);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NOT_RESPONDING);
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([]);
  });

  it("is replaced at most once an hour per bot, then left and said so", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    const second = await provisioned(botId);
    boxes.find((box) => box.id === second.boxId)!.state = "error";
    at += 60_000;
    expect(await boat.findBoat(cfg, botId)).toBeNull();
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(/at most once an hour/);
    expect(deletes()).toHaveLength(1);
    expect(told.filter(([, line]) => line === "capped")).toHaveLength(1);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(/at most once an hour/);
    expect(told.filter(([, line]) => line === "capped")).toHaveLength(1);

    at += 30 * 60_000;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(2);
  });

  it("is deleted by itself at most once an hour for the whole installation, whoever's computer it is", async () => {
    const first = await botWith("error");
    const second = await botWith("error");
    await boat.findBoat(cfg, first.botId);
    await boat.findBoat(cfg, second.botId);
    await expect(boat.provisionBoat(cfg, first.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_DEAD_WAITING);
    at += DEAD_CONFIRM;
    await expect(boat.provisionBoat(cfg, first.botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([first.box.id]);
    at += 61 * 60_000;
    await expect(boat.provisionBoat(cfg, second.botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(2);
  });

  it("finishes after a crash between the delete and the new computer, telling each side once", async () => {
    deleteCompletes = false;
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETING });
    expect(told).toEqual([[botId, "needsPerson"], [botId, "replaced"]]);

    recovery.close();
    await load();
    start();
    deleteCompletes = true;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(deletes()).toHaveLength(1);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED);
    expect(told).toEqual([]);
  });

  it("keeps every guard for a replacement recorded before its delete was sent, without counting it twice", async () => {
    const { botId, box } = await botWith("error");
    writeFileSync(file, JSON.stringify([{ owner: botId, boxId: box.id, at: now() - 60_000 }]));
    recovery.close();
    start();
    await boat.findBoat(cfg, botId);
    await deadTwice(botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toMatchObject({ code: journal.BOAT_DELETION_FINISHED });
    expect(deletes()).toHaveLength(1);
    const created = await provisioned(botId);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED);
  });
});

describe("a cloud computer that says it is ready but does not answer", () => {
  it("is restarted first, then replaced while another computer answers, and calls to it are refused meanwhile", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING);
    await until(() => recovery.status(botId)?.state === "replaced");
    const order = requests.filter((request) => request.path.startsWith(`/boxes/${box.id}`)).map((request) => `${request.method} ${request.path.replace(`/boxes/${box.id}`, "") || "/"}`);
    expect(order.indexOf("POST /commands")).toBeLessThan(order.indexOf("POST /stop"));
    expect(order.indexOf("POST /resume")).toBeGreaterThan(order.indexOf("POST /stop"));
    expect(order.indexOf("DELETE /")).toBeGreaterThan(order.indexOf("POST /resume"));
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    expect(told).toEqual([[botId, "replaced"]]);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING);
    expect(boxes.some((candidate) => candidate.id === witness.box.id)).toBe(true);
  });

  it("does not restart from a fresh probe that ran far past its timeout here", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    const realProbe = boat.probeBoat;
    const probe = vi.spyOn(boat, "probeBoat").mockImplementation(async (...args) => {
      const answer = await realProbe(...args);
      at += healthModule.DEAD_COMPUTER.probeTimeoutMs * 2 + 5_001;
      return answer;
    });
    try {
      stopsAnswering(box.id);
      health.answered(witness.box.id);
      await until(() => requests.some((request) => request.path === `/boxes/${box.id}/commands`));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(stops()).toHaveLength(0);
      expect(deletes()).toHaveLength(0);
    } finally {
      probe.mockRestore();
    }
  });

  it("is kept when the restart brings it back, and the bot hears that once", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "restarted"]]);
    expect(recovery.notice(box.id)).toBe(words.CLOUD_COMPUTER_RESTARTED);
    expect(recovery.notice(box.id)).toBeNull();
    expect(recovery.refusal(box.id, "before")).toBeNull();
    expect(recovery.stuck(botId)).toBe(false);
  });

  it("is not stopped when a fresh probe answers: three failed probes may have been this home's own outage", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId) === null && requests.some((request) => request.path === `/boxes/${box.id}/commands`));
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("does not restart or replace while this process reports an event-loop stall", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    const historical = at;
    stalls.push(historical);
    await until(() => requests.some((request) => request.path === `/boxes/${box.id}/commands`));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    at += 1_000;
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stalls).toContain(historical);
    expect(stops()).toHaveLength(1);
  });

  it("continues to replacement after a recorded historical stall when a fresh probe is clean", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    health.unanswered(box.id);
    stalls.push(at + 1);
    at += 30_000;
    health.unanswered(box.id);
    at += 11 * 60_000;
    health.answered(witness.box.id);
    health.unanswered(box.id);
    await until(() => recovery.status(botId)?.state === "replaced");
    expect(stalls).toHaveLength(1);
    expect(stops()).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
  });

  it("is restarted, which keeps its files, but never deleted when no other computer answers: it then waits for the person", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(recovery.verdict(botId)).toBe("restart-failed");
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "needsPerson"]]);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(recovery.refusal(box.id, "before")).toBeNull();
    expect(recovery.stuck(botId)).toBe(true);
  });

  it("is neither restarted nor deleted while the provider's list fails", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    listStatus = 502;
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_UNREACHABLE);
  });

  it("is left alone, not even restarted, while the provider cannot say what it is", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    boxReadStatus.set(box.id, 502);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("is not restarted or deleted while a person has its desktop open or used it in the last ten minutes", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    watched.add(botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);

    const other = await botWith("ready");
    commandStatus.set(other.box.id, 502);
    await boat.findBoat(cfg, other.botId);
    stopsAnswering(other.box.id);
    health.personUsed(other.box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(other.botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });

  it("restarts at most one computer of the installation by itself in ten minutes", async () => {
    const first = await botWith("ready");
    const second = await botWith("ready");
    const witness = await botWith("ready");
    for (const { botId, box } of [first, second]) { commandStatus.set(box.id, 502); await boat.findBoat(cfg, botId); }
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    at += 30_000;
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    at += 11 * 60_000;
    health.answered(witness.box.id);
    for (const box of [first.box, second.box]) health.unanswered(box.id);
    const settled = (botId: string) => ["needs-person", "replaced", "capped"].includes(recovery.status(botId)?.state ?? "");
    await until(() => settled(first.botId) && settled(second.botId));
    expect(stops()).toHaveLength(1);
  });

  it("is replaced only once the provider's error is seen twice half an hour apart, and without a restart", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    await boat.findBoat(cfg, botId);
    box.state = "error";
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(deletes()).toHaveLength(0);
    await jump(DEAD_CONFIRM);
    health.answered(witness.box.id);
    health.unanswered(box.id);
    await until(() => recovery.status(botId)?.state === "replaced");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(1);
  });
});

describe("a cloud computer that is ready, silent, and still restoring its disk", () => {
  /** Three probes with no answer over a little more than a minute: silent, and not for long. */
  const justStoppedAnswering = (boxId: string) => {
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
  };

  it("is waited for, not restarted, and the bot is told it is restoring", async () => {
    const { botId, box } = await botWith("ready", { hydrated: false, lastSnapshotStatus: "in_progress" });
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    justStoppedAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restoring");
    expect(stops()).toHaveLength(0);
    expect(recovery.refusal(box.id, "before")).toBe(words.CLOUD_COMPUTER_RESTORING);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_STILL_RESTORING);
    expect(recovery.verdict(botId)).toBeNull();
    expect(told).toEqual([]);
    expect(recovery.stuck(botId)).toBe(true);
  });

  it("is restarted once the restore has taken more than ten minutes", async () => {
    const { botId, box } = await botWith("ready", { hydrated: false, lastSnapshotStatus: "in_progress" });
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(deletes()).toHaveLength(0);
  });

  it("is restarted without that wait when the provider does not say it is restoring", async () => {
    const { botId, box } = await botWith("ready", { hydrated: true });
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    justStoppedAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });
});

describe("before a silent computer is restarted by itself", () => {
  const silentForAMinute = (boxId: string) => {
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
    at += 35_000;
    health.unanswered(boxId);
  };

  it("nothing is restarted when the installation's other computers were probed and none answered: the trouble is the provider's", async () => {
    const { botId, box } = await botWith("ready");
    const other = await botWith("ready");
    commandStatus.set(box.id, 502);
    commandStatus.set(other.box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.unanswered(other.box.id);
    await until(() => recovery.status(botId)?.state === "unreachable");
    expect(stops()).toHaveLength(0);
    expect(told).toEqual([[botId, "unreachable"]]);
    expect(recovery.verdict(botId)).toBeNull();
  });

  it("with no other computer to compare against, it waits for five minutes of silence, looking again meanwhile", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    silentForAMinute(box.id);
    await until(() => requests.filter((request) => request.path === `/boxes/${box.id}/commands`).length >= 3);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    expect(stops()).toHaveLength(0);
    await jump(5 * 60_000);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });

  it("with another computer answering, it is restarted after the first minute", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    silentForAMinute(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(stops()).toHaveLength(1);
  });

  it("a state that cannot be read is unknown, never a reason to restart", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    recovery.close();
    told = [];
    recovery = recoveryModule.createBoatRecovery({ cfg: () => cfg, tell: (owner, line) => told.push([owner, line]), log: () => {}, file, now, health, pollMs: 5, recheckMs: 20,
      autoReplace: () => false, read: async () => null,
      readiness: { awaitAnswer: async () => ({ ok: false, phase: "waking", waitedMs: 0 }) } });
    silentForAMinute(box.id);
    health.answered(witness.box.id);
    await until(() => requests.filter((request) => request.path === `/boxes/${box.id}/commands`).length >= 3);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    expect(stops()).toHaveLength(0);
    await jump(11 * 60_000);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(0);
    expect(deletes()).toHaveLength(0);
  });
});

describe("why a silent computer was left as it is", () => {
  it("dates its answer, so a wait that began later does not take it for its own", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-failed");
    expect(recovery.verdict(botId, at)).toBe("restart-failed");
    expect(recovery.verdict(botId, at + 1)).toBeNull();
  });

  it("says a person was using it", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    watched.add(botId);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "person-busy");
    expect(stops()).toHaveLength(0);
  });

  it("says a restart did not help, and keeps saying that while the computer stays silent", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-failed" && recovery.status(botId)?.state === "needs-person");
    await jump(20 * 60_000);
    health.unanswered(box.id);
    await until(() => recovery.status(botId)?.state === "not-responding");
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(recovery.verdict(botId)).toBe("restart-failed");
    expect(stops()).toHaveLength(1);
  });

  it("says it was restarted too recently when it goes silent again within the hour, and nothing once it answers", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    resumeAnswers.add(box.id);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.status(botId)?.state === "restarted");
    expect(recovery.verdict(botId)).toBeNull();
    resumeAnswers.delete(box.id);
    commandStatus.set(box.id, 502);
    await jump(20 * 60_000);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "restart-limited" && recovery.status(botId)?.state === "needs-person");
    expect(stops()).toHaveLength(1);
    commandStatus.delete(box.id);
    health.answered(box.id);
    await jump(61 * 60_000);
    expect(recovery.status(botId)).toBeNull();
    expect(recovery.verdict(botId)).toBeNull();
  });

  it("says a team's shared computer is never restarted by itself", async () => {
    const { botId, box } = await botWith("ready");
    teamOwners.add(botId);
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    await until(() => recovery.verdict(botId) === "shared");
    expect(stops()).toHaveLength(0);
  });
});

describe("a team's shared cloud computer", () => {
  for (const on of [false, true]) {
    it(`is never stopped or deleted by itself, with automatic replacement ${on ? "on" : "off"}`, async () => {
      autoOn = on;
      const { botId, box } = await botWith("ready");
      const witness = await botWith("ready");
      teamOwners.add(botId);
      commandStatus.set(box.id, 502);
      await boat.findBoat(cfg, botId);
      stopsAnswering(box.id);
      health.answered(witness.box.id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(recovery.status(botId)?.state).toBe("needs-person");
      expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_TEAM_NOT_RESPONDING);

      box.state = "error";
      expect(await boat.findBoat(cfg, botId)).toBeNull();
      at += DEAD_CONFIRM;
      for (let i = 0; i < 2; i++) await expect(boat.provisionBoat(cfg, botId, "Team")).rejects.toThrow(words.CLOUD_COMPUTER_TEAM_NOT_RESPONDING);
      expect(stops()).toHaveLength(0);
      expect(deletes()).toHaveLength(0);
      expect(told).toEqual([[botId, "teamNotResponding"]]);
    });
  }
});

describe("what counts as an answer", () => {
  it("is only the computer's own: a refusal neither answers nor fails, so it never stands witness", async () => {
    const { box } = await botWith("ready");
    const other = await botWith("ready");
    commandStatus.set(other.box.id, 409);
    const refused = await boat.runCommand(cfg, other.box.id, "true");
    expect(refused.unanswered).toBeUndefined();
    expect(healthModule.boatHealth.answeredWithin(other.box.id, 60_000)).toBe(false);
    expect(healthModule.boatHealth.otherAnsweredWithin(box.id, 60_000)).toBe(false);
    expect(await boat.probeBoat(cfg, other.box.id)).toBeNull();
    commandStatus.delete(other.box.id);
    await boat.runCommand(cfg, other.box.id, "true");
    expect(healthModule.boatHealth.otherAnsweredWithin(box.id, 60_000)).toBe(true);
  });
});

describe("the desktop link", () => {
  it("still opens while a computer is marked not responding, so the person can save files first", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      for (const offset of [0, 30_000, 70_000]) { clock.mockReturnValue(realNow + offset); healthModule.boatHealth.unanswered(box.id); }
    } finally { clock.mockRestore(); }
    expect(healthModule.boatHealth.notRespondingSince(box.id)).not.toBeNull();
    expect((await boat.joinReadyBoat(cfg, botId)).joinUrl).toBe("https://desktop.test/view");
  });
});

describe("one failed command", () => {
  it("changes nothing: the next call goes through and nothing is restarted or deleted", async () => {
    const { botId, box } = await botWith("ready");
    await boat.findBoat(cfg, botId);
    commandStatus.set(box.id, 502);
    const out = await boat.runCommand(cfg, box.id, "xdotool getdisplaygeometry");
    expect(out).toMatchObject({ ok: false, unanswered: true });
    commandStatus.delete(box.id);
    await until(() => requests.filter((request) => request.path.endsWith("/commands")).length >= 2);
    expect(recovery.status(botId)).toBeNull();
    expect(recovery.refusal(box.id, "before")).toBeNull();
    expect(requests.some((request) => request.path.endsWith("/stop") || request.method === "DELETE")).toBe(false);
    expect(healthModule.boatHealth.notRespondingSince(box.id)).toBeNull();
  });
});

describe("the computer panel's Restart computer and Replace computer", () => {
  it("restart stops and starts the computer and reports that it answers", async () => {
    const { botId, box } = await botWith("ready");
    expect(await recovery.restart(botId)).toEqual({ answers: true });
    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual(expect.arrayContaining([`POST /boxes/${box.id}/stop`, `POST /boxes/${box.id}/resume`]));
    expect(recovery.status(botId)).toMatchObject({ state: "restarted", manual: true });
    expect(told).toEqual([]);
  });

  it("restart says when the computer still does not answer, and deletes nothing", async () => {
    const { botId, box } = await botWith("ready");
    commandStatus.set(box.id, 502);
    expect(await recovery.restart(botId)).toEqual({ answers: false });
    expect(deletes()).toHaveLength(0);
  });

  it("refuses to restart a computer the provider reports in error", async () => {
    const { botId } = await botWith("error");
    await expect(recovery.restart(botId)).rejects.toThrow(/replace it instead/);
  });

  it("replace deletes through the same path, needs no hourly allowance, and the bot hears it was the person's", async () => {
    const { botId, box } = await botWith("ready");
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    expect(recovery.status(botId)).toMatchObject({ state: "replaced", manual: true });
    expect(told).toEqual([]);
    const created = await provisioned(botId);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED_BY_PERSON);
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes()).toHaveLength(2);
  });

  it("replace also takes a computer the provider reports in error", async () => {
    const { botId, box } = await botWith("error");
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
  });
});

describe("a start the Admin refuses right after a replacement", () => {
  it("tells the bot the computer is being replaced, not that the plan is full", async () => {
    const { botId } = await botWith("ready");
    await recovery.replace(botId);
    const refusal = boat.boatRefusal(429, "boat create", { ok: false, code: "limit_reached", reason: "at_once", limit: 1, used: 1 }, true);
    expect(recovery.claimSentence(botId, refusal)).toBe(words.CLOUD_COMPUTER_NOT_RESPONDING);
    expect(recovery.claimSentence("another-bot", refusal)).toBeUndefined();
  });
});

describe("with automatic replacement off, the default", () => {
  beforeEach(() => { autoOn = false; });

  it("is off unless the environment or config.json turns it on, and the environment wins", () => {
    const on = recoveryModule.cloudComputerAutoReplace;
    expect(on({}, {})).toBe(false);
    expect(on({ features: { cloudComputerAutoReplace: true } }, {})).toBe(true);
    expect(on({}, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "1" })).toBe(true);
    expect(on({ features: { cloudComputerAutoReplace: true } }, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "0" })).toBe(false);
    expect(on({}, { OMB_CLOUD_COMPUTER_AUTO_REPLACE: "yes" })).toBe(false);
  });

  it("never deletes a computer the provider reports in error: the bot and the person hear it once", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    for (let i = 0; i < 3; i++) { await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON); at += DEAD_CONFIRM; }
    expect(deletes()).toHaveLength(0);
    expect(requests.some((request) => request.method === "POST" && request.path === "/boxes")).toBe(false);
    expect(told).toEqual([[botId, "needsPerson"]]);
    expect(recovery.status(botId)?.state).toBe("needs-person");
  });

  it("still restarts a computer that stopped answering, but never deletes it after ten minutes", async () => {
    const { botId, box } = await botWith("ready");
    const witness = await botWith("ready");
    commandStatus.set(box.id, 502);
    await boat.findBoat(cfg, botId);
    stopsAnswering(box.id);
    health.answered(witness.box.id);
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(stops().map((request) => request.path)).toEqual([`/boxes/${box.id}/stop`]);
    expect(requests.some((request) => request.path === `/boxes/${box.id}/resume`)).toBe(true);
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "needsPerson"]]);
    expect(recovery.refusal(box.id, "after")).toBe(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(recovery.refusal(box.id, "before")).toBeNull();
    await jump(6 * 60_000);
    health.answered(witness.box.id);
    health.unanswered(box.id);
    expect(recovery.status(botId)?.state).toBe("not-responding");
    await until(() => recovery.status(botId)?.state === "needs-person");
    expect(deletes()).toHaveLength(0);
    expect(told).toEqual([[botId, "needsPerson"]]);
  });

  it("does not reach the hourly limit either: nothing is deleted, so nothing is counted", async () => {
    const { botId } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    at += 2 * 60 * 60_000;
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(deletes()).toHaveLength(0);
    expect(told.filter(([, line]) => line === "capped")).toEqual([]);
  });

  it("Replace computer still deletes it and the next start makes a new one", async () => {
    const { botId, box } = await botWith("error");
    await boat.findBoat(cfg, botId);
    await expect(boat.provisionBoat(cfg, botId, "Bot")).rejects.toThrow(words.CLOUD_COMPUTER_NEEDS_PERSON);
    expect(await recovery.replace(botId)).toEqual({ replaced: true });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    const created = await provisioned(botId);
    expect(created.boxId).not.toBe(box.id);
    expect(recovery.notice(created.boxId)).toBe(words.CLOUD_COMPUTER_REPLACED_BY_PERSON);
  });
});

describe("deletes from this installation", () => {
  it("are sent one at a time, whoever asks for them, with each one fenced on disk before it waits", async () => {
    deleteDelayMs = 300;
    const first = await botWith("ready");
    const second = await botWith("ready");
    await boat.findBoat(cfg, first.botId);
    await boat.findBoat(cfg, second.botId);
    const both = Promise.all([recovery.replace(first.botId), recovery.replace(second.botId)]);
    await until(() => deletes().length === 1);
    expect(journal.getBoatDeletion(second.box.id)).toBeTruthy();
    await both;
    expect(deleteSpans).toHaveLength(2);
    const [a, b] = deleteSpans;
    expect(b!.start).toBeGreaterThanOrEqual(a!.end);
  });
});

describe("a cloud computer that never wakes", () => {
  const HOUR = 60 * 60_000;
  const WHY = "it stayed stuck stopping 3 times in a row over 70 minutes";

  it("replaces the stuck computer, creates a new one for the bot, and tells the bot and the person once", async () => {
    const { botId, box } = await botWith("archiving");
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    expect(deletes().map((request) => request.headers["x-ascii-confirm-delete"])).toEqual([box.id]);
    expect(boxes.some((candidate) => candidate.id === box.id)).toBe(false);
    const fresh = await boat.findBoat(cfg, botId);
    expect(fresh).toBeTruthy();
    expect(fresh!.id).not.toBe(box.id);
    expect(createdIds).toEqual([[botId, fresh!.id]]);
    expect(told).toEqual([[botId, "replaced"]]);
    expect(recovery.notice(fresh!.id)).toBe(words.CLOUD_COMPUTER_REPLACED);
    expect(recovery.notice(fresh!.id)).toBeNull();
    expect(claimsHeld.has(botId)).toBe(false);
    expect(recovery.replacing(botId)).toBeNull();
  });

  it("is never replaced while a turn runs, a person is active, another bot holds it, for a team computer, or with auto-replace off", async () => {
    const { botId, box } = await botWith("archiving");
    turnBusy.add(botId);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    turnBusy.clear();
    watched.add(botId);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    watched.clear();
    otherBotUsed.add(botId);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    otherBotUsed.clear();
    teamOwners.add(botId);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a team's shared computer is never replaced by itself" });
    teamOwners.clear();
    autoOn = false;
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "automatic replacement is off" });
    expect(deletes()).toHaveLength(0);
  });

  it("is never replaced on a person's own provider key, nor while the relay holds replacements", async () => {
    const { botId, box } = await botWith("archiving", { replace: "hold" });
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "the Cloud's relay holds automatic replacements now" });
    delete box.replace;
    const ownKey = { box: { token: "box_own_key" } } as AppConfig;
    recovery.close();
    start({ cfg: () => ownKey });
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a computer on the person's own provider key is never replaced by itself for not waking" });
    expect(deletes()).toHaveLength(0);
  });

  it("is left as it is once the run that asked for it is stopped, or when auto-replace flips off or someone starts using it while checked", async () => {
    const { botId, box } = await botWith("archiving");
    const controller = new AbortController();
    controller.abort();
    await expect(recovery.neverWakes(botId, box.id, { why: WHY, signal: controller.signal })).resolves.toEqual({ kind: "kept", why: "the run that asked for it was stopped" });
    onBoxRead = () => { autoOn = false; };
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "automatic replacement is off" });
    autoOn = true;
    onBoxRead = () => { watched.add(botId); };
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "a person or a turn is using it" });
    expect(deletes()).toHaveLength(0);
  });

  it("is held for its bot while replaced, and left alone when another change already holds its lane", async () => {
    const { botId, box } = await botWith("archiving");
    claimBlocked.add(botId);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "it is being changed" });
    claimBlocked.clear();
    let sawReplacing: Promise<void> | null = null;
    let sawClaim = false;
    onBoxRead = () => { sawReplacing = recovery.replacing(botId); sawClaim = claimsHeld.has(botId); };
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    expect(sawClaim).toBe(true);
    expect(sawReplacing).toBeTruthy();
    expect(recovery.replacing(botId)).toBeNull();
  });

  it("is left as it is when a last look finds it ready, gone, unreadable, or moved on from its stop", async () => {
    const ready = await botWith("ready");
    await expect(recovery.neverWakes(ready.botId, ready.box.id, { why: WHY })).resolves.toEqual({ kind: "answers" });
    await expect(recovery.neverWakes("bot-missing", "bx_23456789", { why: WHY })).resolves.toEqual({ kind: "gone" });
    const unread = await botWith("archiving");
    boxReadStatus.set(unread.box.id, 502);
    await expect(recovery.neverWakes(unread.botId, unread.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "its state could not be read" });
    const moved = await botWith("archiving", { stateSince: new Date(at - 10_000).toISOString() });
    await expect(recovery.neverWakes(moved.botId, moved.box.id, { why: WHY, last: { at: at - 60_000, reason: "still_stopping", retry: "later", newComputerHelps: false, state: "archiving", stateSince: at - 2 * HOUR } }))
      .resolves.toEqual({ kind: "kept", why: "something woke it, or it left its stop, since its last wait" });
    expect(deletes()).toHaveLength(0);
  });

  it("is replaced at most once per bot in six hours, and at most three times a day in this installation", async () => {
    const first = await botWith("archiving");
    await expect(recovery.neverWakes(first.botId, first.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    const fresh = (await boat.findBoat(cfg, first.botId))!;
    boxes.find((candidate) => candidate.id === fresh.id)!.state = "archiving";
    at += 2 * HOUR;
    await expect(recovery.neverWakes(first.botId, fresh.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "this bot's computer was already replaced for not waking in the last 6 hours" });
    const second = await botWith("archiving");
    await expect(recovery.neverWakes(second.botId, second.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    at += 2 * HOUR;
    const third = await botWith("archiving");
    await expect(recovery.neverWakes(third.botId, third.box.id, { why: WHY })).resolves.toEqual({ kind: "replaced" });
    at += 2 * HOUR;
    const fourth = await botWith("archiving");
    await expect(recovery.neverWakes(fourth.botId, fourth.box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "this installation already replaced 3 computers for not waking today" });
  });

  it("counts a fenced deletion that failed against the wake limit so it is not retried endlessly", async () => {
    const { botId, box } = await botWith("archiving");
    deleteFails.add(box.id);
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toEqual({ kind: "kept", why: "it was not replaced (failed)" });
    expect(journal.getBoatDeletion(box.id)).toBeTruthy();
    await expect(recovery.neverWakes(botId, box.id, { why: WHY })).resolves.toMatchObject({ kind: "kept", why: expect.stringContaining("in the last 6 hours") });
  });
});
