import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { createDialer } from "../bot-link/dial.ts";
import type { BotLink } from "../bot-link/link.ts";
import {
  BOTS_PATH,
  FILE_PATH,
  LEVEL_HEADER,
  PAIR_PATH,
  PROTOCOL_LEVEL,
  STATE_PATH,
  SYNC_PATH,
} from "../bot-link/protocol.ts";
import type { RequestAuth } from "../request-auth.ts";
import {
  createBotLinkRoutes,
  isBotLinkHeldPath,
  linkSessionRefusal,
  linkSessionUser,
  type BotLinkRouteDeps,
} from "./bot-link.ts";
import { PASS } from "./table.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-bot-link-route-"));
  tempDirs.push(dir);
  return dir;
}

const LOOPBACK_AUTH: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function sessionAuth(id = "sess-link", userId?: string): RequestAuth {
  return {
    kind: "session",
    via: "bearer",
    scopes: ["client"],
    session: {
      id,
      tokenHash: "b".repeat(64),
      label: "Bot link",
      scopes: ["client"],
      createdAt: 1,
      lastSeenAt: 1,
      expiresAt: 1_000_000,
      ...(userId ? { userId } : {}),
    },
  };
}

interface InvokeResult {
  passed: boolean;
  status?: number;
  body?: unknown;
  headers: Map<string, string>;
  rawBody: Buffer;
}

async function invoke(
  deps: BotLinkRouteDeps,
  input: {
    method: string;
    path: string;
    body?: unknown;
    streamBody?: Buffer;
    headers?: Record<string, string>;
    auth?: RequestAuth;
  },
): Promise<InvokeResult> {
  const handler = createBotLinkRoutes(deps);
  const headers = new Map<string, string>();
  let status: number | undefined;
  let replyBody: unknown;
  const chunks: Buffer[] = [];
  const url = new URL(input.path, "http://127.0.0.1");

  const reqStream = input.streamBody ? Readable.from([input.streamBody]) : new PassThrough();
  if (!input.streamBody) reqStream.end();
  const req = Object.assign(reqStream, {
    headers: input.headers ?? {},
  }) as unknown as IncomingMessage;

  const resEmitter = new PassThrough();
  resEmitter.on("data", (chunk: Buffer) => chunks.push(chunk));
  const res = Object.assign(resEmitter, {
    headersSent: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v);
      }
      return this;
    },
  }) as unknown as ServerResponse;

  const out = await handler({
    req,
    res,
    url,
    path: url.pathname,
    method: input.method,
    auth: input.auth ?? LOOPBACK_AUTH,
    json: (_res, code, body) => {
      status = code;
      replyBody = body;
      resEmitter.end();
    },
    readBody: async () => input.body,
  });

  return {
    passed: out === PASS,
    status,
    body: replyBody,
    headers,
    rawBody: Buffer.concat(chunks),
  };
}

function makeDeps(overrides: Partial<BotLinkRouteDeps> = {}) {
  const outboundListeners = new Set<(peer: string) => void>();
  let roleValue: "off" | "dialer" | "acceptor" = "off";
  let dialValue: { origin: string; token: string } | null = null;
  let dialerAsleep = false;
  let peerBySession: Record<string, string> = {};

  const linkMock = {
    role: vi.fn(() => roleValue),
    status: vi.fn(() => ({ role: roleValue, linked: roleValue !== "off" })),
    dial: vi.fn(() => dialValue),
    turnOn: vi.fn(() => {
      roleValue = "dialer";
    }),
    turnOff: vi.fn(() => {
      roleValue = "off";
      dialValue = null;
    }),
    pair: vi.fn((): { peer: string; replaced?: string } | null => {
      roleValue = "acceptor";
      return { peer: "peer-1" };
    }),
    unpair: vi.fn(),
    linked: vi.fn(() => []),
    peerOfSession: vi.fn((sessionId: string) => peerBySession[sessionId] ?? null),
    setOnline: vi.fn(),
    setLevel: vi.fn(),
    sessionStarted: vi.fn(),
    receive: vi.fn(),
    has: vi.fn(() => true),
    hasOutgoing: vi.fn(() => false),
    outgoing: vi.fn(() => []),
    onOutgoing: vi.fn((listener: (peer: string) => void) => {
      outboundListeners.add(listener);
      return () => outboundListeners.delete(listener);
    }),
    holds: vi.fn(() => false),
    outgoingFile: vi.fn((): { path: string } | undefined => undefined),
    incoming: vi.fn((): string | null => null),
  };

  const dialerMock = {
    state: vi.fn(() => ({ asleep: dialerAsleep, connected: false })),
    start: vi.fn(),
    stop: vi.fn(async () => {}),
    sleep: vi.fn(() => {
      dialerAsleep = true;
    }),
    tellEnded: vi.fn(async () => {}),
  };

  const deps: BotLinkRouteDeps = {
    link: linkMock as unknown as BotLink,
    dialer: dialerMock as unknown as ReturnType<typeof createDialer>,
    environmentId: "env-self",
    local: vi.fn(() => true),
    owner: vi.fn(() => true),
    issue: vi.fn(() => ({ token: "tok-issued-1234567890", sessionId: "sess-issued" })),
    revoke: vi.fn(),
    power: vi.fn(() => null),
    turnedOn: vi.fn(),
    seenMs: 5_000,
    ...overrides,
  };

  return {
    deps,
    linkMock,
    dialerMock,
    setRole(next: "off" | "dialer" | "acceptor") {
      roleValue = next;
    },
    setDial(next: { origin: string; token: string } | null) {
      dialValue = next;
    },
    setDialerAsleep(next: boolean) {
      dialerAsleep = next;
    },
    setPeerSession(sessionId: string, peer: string | null) {
      if (peer === null) delete peerBySession[sessionId];
      else peerBySession[sessionId] = peer;
    },
    emitOutgoing(peer: string) {
      for (const listener of outboundListeners) listener(peer);
    },
  };
}

describe("bot-link session scope & path guards", () => {
  it("formats linkSessionUser with 200-char cap and identifies held sync paths", () => {
    expect(linkSessionUser("mac-1")).toBe("bot-link:mac-1");
    expect(linkSessionUser("x".repeat(300)).length).toBe(200);
    expect(isBotLinkHeldPath(SYNC_PATH)).toBe(true);
    expect(isBotLinkHeldPath(PAIR_PATH)).toBe(false);
    expect(isBotLinkHeldPath(FILE_PATH)).toBe(false);
  });

  it("restricts bot-link sessions exclusively to POST /sync and GET|PUT /file", () => {
    // Non-link sessions are untouched.
    expect(linkSessionRefusal({}, "GET", "/api/bots")).toBeNull();
    expect(linkSessionRefusal({ userId: "user-123" }, "DELETE", "/api/bots/1")).toBeNull();

    const linkSession = { userId: linkSessionUser("mac-1") };
    expect(linkSessionRefusal(linkSession, "POST", SYNC_PATH)).toBeNull();
    expect(linkSessionRefusal(linkSession, "GET", FILE_PATH)).toBeNull();
    expect(linkSessionRefusal(linkSession, "PUT", FILE_PATH)).toBeNull();

    // Everything else is refused regardless of scopes.
    expect(linkSessionRefusal(linkSession, "GET", SYNC_PATH)).toBe(
      "This sign-in is only for the link between a computer and its Cloud.",
    );
    expect(linkSessionRefusal(linkSession, "DELETE", FILE_PATH)).toBeTruthy();
    expect(linkSessionRefusal(linkSession, "POST", PAIR_PATH)).toBeTruthy();
    expect(linkSessionRefusal(linkSession, "GET", "/api/bots")).toBeTruthy();
  });
});

describe("createBotLinkRoutes", () => {
  it("returns PASS for unrelated paths", async () => {
    const { deps } = makeDeps();
    expect((await invoke(deps, { method: "GET", path: "/api/health" })).passed).toBe(true);
    expect((await invoke(deps, { method: "GET", path: "/api/bots" })).passed).toBe(true);
  });

  describe("GET /api/bot-link/bots", () => {
    it("enforces local-only access, method check, and projects linked bot metadata", async () => {
      const h = makeDeps();
      h.linkMock.linked.mockReturnValue([
        {
          id: "link-abcd1234-b1",
          peer: "abcd1234",
          place: { id: "cloud-1", name: "My Cloud" },
          kind: "cloud",
          online: true,
          bot: {
            id: "b1",
            name: "Planner",
            title: "Lead",
            color: "#112233",
            mascotBody: "round",
            mascotFaceColor: "#ffffff",
            chief: true,
            threadId: "th-1",
          },
        },
      ] as never);

      const ok = await invoke(h.deps, { method: "GET", path: BOTS_PATH });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(ok.body).toEqual({
        bots: [
          {
            id: "link-abcd1234-b1",
            home: { id: "cloud-1", key: "abcd1234", kind: "cloud", name: "My Cloud", online: true },
            botId: "b1",
            name: "Planner",
            title: "Lead",
            color: "#112233",
            mascotBody: "round",
            mascotFaceColor: "#ffffff",
            chiefOfStaff: true,
            threadId: "th-1",
          },
        ],
      });

      expect((await invoke(h.deps, { method: "POST", path: BOTS_PATH })).status).toBe(405);

      const nonLocal = makeDeps({ local: vi.fn(() => false) });
      expect((await invoke(nonLocal.deps, { method: "GET", path: BOTS_PATH })).status).toBe(403);
    });
  });

  describe("/api/bot-link state switch", () => {
    const validTurnOn = {
      on: true,
      origin: "https://home.example.com",
      token: "t".repeat(24),
      name: "Work Mac",
      cloud: { id: "cloud-1", name: "My Cloud" },
      account: "user@example.com",
    };

    it("enforces local auth, GET status, method 405, schema 400, https/loopback origin rule, and acceptor conflict", async () => {
      const nonLocal = makeDeps({ local: vi.fn(() => false) });
      expect((await invoke(nonLocal.deps, { method: "GET", path: STATE_PATH })).status).toBe(403);

      const h = makeDeps();
      expect((await invoke(h.deps, { method: "GET", path: STATE_PATH })).status).toBe(200);
      expect((await invoke(h.deps, { method: "DELETE", path: STATE_PATH })).status).toBe(405);
      expect((await invoke(h.deps, { method: "PUT", path: STATE_PATH, body: { nope: true } })).status).toBe(400);

      // Non-HTTPS non-loopback origin is rejected with 400.
      expect(
        await invoke(h.deps, {
          method: "PUT",
          path: STATE_PATH,
          body: { ...validTurnOn, origin: "http://remote.example.com" },
        }),
      ).toMatchObject({ status: 400, body: { error: "The Cloud's address must be https." } });

      // Loopback HTTP is permitted.
      expect(
        await invoke(h.deps, {
          method: "PUT",
          path: STATE_PATH,
          body: { ...validTurnOn, origin: "http://127.0.0.1:4321" },
        }),
      ).toMatchObject({ status: 200 });

      // Acceptor role cannot switch into dialer mode.
      const acc = makeDeps();
      acc.setRole("acceptor");
      expect((await invoke(acc.deps, { method: "PUT", path: STATE_PATH, body: validTurnOn })).status).toBe(409);
    });

    it("handles turning on, sleep/awake notifications, and turning off without waking a sleeping Cloud", async () => {
      const h = makeDeps();

      const onRes = await invoke(h.deps, { method: "PUT", path: STATE_PATH, body: validTurnOn });
      expect(onRes.status).toBe(200);
      expect(h.linkMock.turnOn).toHaveBeenCalledWith({
        self: { id: "env-self", name: "Work Mac" },
        origin: "https://home.example.com",
        token: validTurnOn.token,
        peer: validTurnOn.cloud,
        account: "user@example.com",
      });
      expect(h.deps.turnedOn).toHaveBeenCalledTimes(1);
      expect(h.dialerMock.start).toHaveBeenCalledTimes(1);
      expect(h.dialerMock.tellEnded).toHaveBeenCalledWith("https://home.example.com");

      // Matching dial origin receives sleep/awake transitions.
      h.setDial({ origin: "https://home.example.com", token: validTurnOn.token });
      await invoke(h.deps, {
        method: "PUT",
        path: STATE_PATH,
        body: { cloud: "asleep", origin: "https://home.example.com" },
      });
      expect(h.dialerMock.sleep).toHaveBeenCalledTimes(1);

      // Turning off while Cloud is asleep does NOT call tellEnded again.
      h.dialerMock.tellEnded.mockClear();
      await invoke(h.deps, { method: "PUT", path: STATE_PATH, body: { on: false } });
      expect(h.dialerMock.stop).toHaveBeenCalledTimes(1);
      expect(h.linkMock.turnOff).toHaveBeenCalledWith(false);
      expect(h.dialerMock.tellEnded).not.toHaveBeenCalled();

      // Turning off while Cloud is awake notifies tellEnded.
      h.setRole("dialer");
      h.setDial({ origin: "https://home.example.com", token: validTurnOn.token });
      h.setDialerAsleep(false);
      await invoke(h.deps, { method: "PUT", path: STATE_PATH, body: { on: false } });
      expect(h.dialerMock.tellEnded).toHaveBeenCalledWith("https://home.example.com");
    });
  });

  describe("/api/bot-link/pair", () => {
    const validPair = { computer: { id: "mac-1", name: "Work Mac" }, name: "My Cloud" };

    it("enforces owner auth, pairs a computer, revokes replaced sessions, and handles cap/role conflicts", async () => {
      const nonOwner = makeDeps({ owner: vi.fn(() => false) });
      expect((await invoke(nonOwner.deps, { method: "POST", path: PAIR_PATH, body: validPair })).status).toBe(403);

      const h = makeDeps();
      expect((await invoke(h.deps, { method: "GET", path: PAIR_PATH })).status).toBe(405);
      expect((await invoke(h.deps, { method: "POST", path: PAIR_PATH, body: {} })).status).toBe(400);

      h.linkMock.pair.mockReturnValueOnce({ peer: "peer-1", replaced: "sess-old" });
      const paired = await invoke(h.deps, { method: "POST", path: PAIR_PATH, body: validPair });
      expect(paired).toMatchObject({
        status: 200,
        body: { token: "tok-issued-1234567890", place: { id: "env-self", name: "My Cloud" } },
      });
      expect(h.deps.issue).toHaveBeenCalledWith(LOOPBACK_AUTH, "Bot link · Work Mac", "mac-1");
      expect(h.deps.revoke).toHaveBeenCalledWith("sess-old");
      expect(h.deps.turnedOn).toHaveBeenCalledTimes(1);

      // When at peer capacity, pair returns null and revokes the freshly issued session.
      h.linkMock.pair.mockReturnValueOnce(null);
      const full = await invoke(h.deps, { method: "POST", path: PAIR_PATH, body: validPair });
      expect(full.status).toBe(409);
      expect(h.deps.revoke).toHaveBeenCalledWith("sess-issued");

      // DELETE unpairs a specific computer when acceptor.
      h.setRole("acceptor");
      const del = await invoke(h.deps, { method: "DELETE", path: `${PAIR_PATH}?computer=mac-1` });
      expect(del).toMatchObject({ status: 200, body: { ok: true } });
      expect(h.linkMock.unpair).toHaveBeenCalledWith("mac-1");

      // Dialer cannot accept pairs.
      h.setRole("dialer");
      expect((await invoke(h.deps, { method: "POST", path: PAIR_PATH, body: validPair })).status).toBe(409);
    });
  });

  describe("/api/bot-link/sync & /api/bot-link/file", () => {
    it("refuses sync/file when session is not a live paired link", async () => {
      const h = makeDeps();
      expect((await invoke(h.deps, { method: "POST", path: SYNC_PATH, auth: LOOPBACK_AUTH })).status).toBe(403);
      expect((await invoke(h.deps, { method: "POST", path: SYNC_PATH, auth: sessionAuth("unknown") })).status).toBe(403);
    });

    it("handles sync validation, sleeping power response, protocol level negotiation, and outgoing frames", async () => {
      const h = makeDeps();
      h.setPeerSession("sess-link", "peer-1");
      const auth = sessionAuth("sess-link", linkSessionUser("mac-1"));

      expect((await invoke(h.deps, { method: "GET", path: SYNC_PATH, auth })).status).toBe(405);
      expect((await invoke(h.deps, { method: "POST", path: SYNC_PATH, auth, body: { bad: 1 } })).status).toBe(400);

      // Normal sync receives frames, sets level header, and returns session + outgoing frames.
      h.linkMock.outgoing.mockReturnValue([{ seq: 1, frame: { t: "bye" } }] as never);
      const ok = await invoke(h.deps, {
        method: "POST",
        path: SYNC_PATH,
        auth,
        headers: { [LEVEL_HEADER]: "2" },
        body: { ack: 0, frames: [{ t: "bye" }], wait: 0, fresh: true },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get(LEVEL_HEADER)).toBe(String(PROTOCOL_LEVEL));
      expect(h.linkMock.setLevel).toHaveBeenCalledWith("peer-1", 2);
      expect(h.linkMock.sessionStarted).toHaveBeenCalledWith("peer-1");
      expect(h.linkMock.receive).toHaveBeenCalledWith("peer-1", [{ t: "bye" }]);
      expect(ok.body).toMatchObject({ frames: [{ seq: 1, frame: { t: "bye" } }] });

      // When Cloud power is sleeping, sync answers asleep (503).
      const sleeping = makeDeps({
        power: () => ({ sleeping: () => true, sleepSignal: () => new AbortController().signal }),
      });
      sleeping.setPeerSession("sess-link", "peer-1");
      const asleepRes = await invoke(sleeping.deps, {
        method: "POST",
        path: SYNC_PATH,
        auth,
        body: { ack: 0, frames: [], wait: 0 },
      });
      expect(asleepRes.status).toBe(503);
    });

    it("handles file probe, download, missing file 404, upload PUT, and unwanted file 409", async () => {
      const dir = makeTempDir();
      const outPath = join(dir, "out.bin");
      const inPath = join(dir, "in.bin");
      writeFileSync(outPath, "hello-link-file", "utf8");

      const h = makeDeps();
      h.setPeerSession("sess-link", "peer-1");
      const auth = sessionAuth("sess-link", linkSessionUser("mac-1"));

      // Invalid query returns 400.
      expect((await invoke(h.deps, { method: "GET", path: FILE_PATH, auth })).status).toBe(400);

      // Probe returns holds() verdict.
      h.linkMock.holds.mockReturnValueOnce(true);
      const probe = await invoke(h.deps, {
        method: "GET",
        path: `${FILE_PATH}?id=h1&way=sent&index=0&name=out.bin&bytes=15&probe=1`,
        auth,
      });
      expect(probe).toMatchObject({ status: 200, body: { have: true } });

      // GET streams outgoing file bytes.
      h.linkMock.outgoingFile.mockReturnValueOnce({ path: outPath });
      const download = await invoke(h.deps, {
        method: "GET",
        path: `${FILE_PATH}?id=h1&way=sent&index=0&name=out.bin`,
        auth,
      });
      expect(download.status).toBe(200);
      expect(download.rawBody.toString("utf8")).toBe("hello-link-file");

      // Missing outgoing file returns 404.
      expect(
        (await invoke(h.deps, { method: "GET", path: `${FILE_PATH}?id=h1&way=sent&index=0&name=out.bin`, auth })).status,
      ).toBe(404);

      // Unsupported method returns 405.
      expect(
        (await invoke(h.deps, { method: "DELETE", path: `${FILE_PATH}?id=h1&way=sent&index=0&name=out.bin`, auth })).status,
      ).toBe(405);

      // PUT rejected with 409 when incoming() declines.
      expect(
        (await invoke(h.deps, {
          method: "PUT",
          path: `${FILE_PATH}?id=h1&way=returned&index=0&name=in.bin`,
          auth,
          streamBody: Buffer.from("payload"),
        })).status,
      ).toBe(409);

      // PUT streams incoming bytes to target path.
      h.linkMock.incoming.mockReturnValueOnce(inPath);
      const upload = await invoke(h.deps, {
        method: "PUT",
        path: `${FILE_PATH}?id=h1&way=returned&index=0&name=in.bin`,
        auth,
        streamBody: Buffer.from("uploaded-bytes"),
      });
      expect(upload).toMatchObject({ status: 200, body: { ok: true } });
      expect(readFileSync(inPath, "utf8")).toBe("uploaded-bytes");
    });

    it("wakes a held sync when outgoing frames arrive", async () => {
      const h = makeDeps();
      h.setPeerSession("sess-link", "peer-1");
      const auth = sessionAuth("sess-link", linkSessionUser("mac-1"));

      let ready = false;
      h.linkMock.hasOutgoing.mockImplementation(() => ready);
      h.linkMock.outgoing.mockImplementation(() => (ready ? [{ seq: 2, frame: { t: "done", id: "h-1" } }] : []) as never);

      const handler = createBotLinkRoutes(h.deps);
      let status: number | undefined;
      let replyBody: unknown;
      const req = Object.assign(new PassThrough(), { headers: {} }) as unknown as IncomingMessage;
      req.end();
      const resEmitter = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        setHeader: vi.fn(),
      });
      const res = resEmitter as unknown as ServerResponse;

      const pending = handler({
        req,
        res,
        url: new URL(SYNC_PATH, "http://127.0.0.1"),
        path: SYNC_PATH,
        method: "POST",
        auth,
        json: (_res, code, body) => {
          status = code;
          replyBody = body;
          resEmitter.writableEnded = true;
        },
        readBody: async () => ({ ack: 1, frames: [], wait: 2_000 }),
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      ready = true;
      h.emitOutgoing("peer-1");
      await pending;

      expect(status).toBe(200);
      expect(replyBody).toMatchObject({ frames: [{ seq: 2, frame: { t: "done", id: "h-1" } }] });
    });
  });
});
