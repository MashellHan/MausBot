import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpOAuthRecord } from "./mcp-oauth-store.ts";
import { McpRenewals, TokenRequest, sameSignIn, type McpRefreshResult } from "./mcp-oauth-renewals.ts";

function makeRecord(overrides: Partial<McpOAuthRecord> = {}): McpOAuthRecord {
  return {
    url: "https://mcp.example.com/sse",
    state: "signed-in",
    signedInAt: 1_700_000_000_000,
    tokens: {
      access: "access-old",
      refresh: "refresh-1",
      expiresAt: Date.now() + 60_000,
    },
    ...overrides,
  };
}

describe("server/mcp-oauth-renewals", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sameSignIn requires defined record and deep structural equality", () => {
    const base = makeRecord();
    expect(sameSignIn(undefined, base)).toBe(false);
    expect(sameSignIn(structuredClone(base), base)).toBe(true);
    expect(sameSignIn(makeRecord({ signedInAt: 1_700_000_000_001 }), base)).toBe(false);
    expect(sameSignIn(makeRecord({ tokens: { access: "other", refresh: "refresh-1" } }), base)).toBe(false);
  });

  it("TokenRequest tracks unsent state and only aborts when requests opened without sending headers", async () => {
    const req = new TokenRequest(5_000);
    expect(req.surelyUnsent).toBe(false);
    expect(req.abandonUnsent()).toBe(false);
    expect(req.signal.aborted).toBe(false);

    const handle = {};
    req.requests.add(handle);
    expect(req.surelyUnsent).toBe(true);
    expect(req.abandonUnsent()).toBe(true);
    expect(req.signal.aborted).toBe(true);

    // Once markSent() resolves, request is no longer surelyUnsent and abandonUnsent() returns false
    const sentReq = new TokenRequest(5_000);
    sentReq.requests.add({});
    let sentResolved = false;
    void sentReq.sent.then(() => {
      sentResolved = true;
    });
    sentReq.markSent();
    await sentReq.sent;
    expect(sentResolved).toBe(true);
    expect(sentReq.surelyUnsent).toBe(false);
    expect(sentReq.abandonUnsent()).toBe(false);
    expect(sentReq.signal.aborted).toBe(false);
  });

  it("deduplicates concurrent renewals for the same sign-in key and cleans up underWay after settlement", async () => {
    const renewals = new McpRenewals(50);
    const record = makeRecord();
    let resolveFirst!: (result: McpRefreshResult) => void;
    const renewFn = vi.fn(
      () =>
        new Promise<McpRefreshResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const r1 = renewals.run("mail", record, renewFn);
    const r2 = renewals.run("mail", structuredClone(record), renewFn);
    expect(r2).toBe(r1);
    expect(renewFn).toHaveBeenCalledTimes(1);

    // Different server name or different record produces a distinct renewal
    const other = renewals.run("calendar", record, async () => ({ token: "cal-new", outcome: "refreshed" }));
    expect(other).not.toBe(r1);
    expect(await renewals.token(other, () => true)).toBe("cal-new");

    resolveFirst({ token: "mail-new", outcome: "refreshed" });
    expect(await renewals.token(r1, () => true)).toBe("mail-new");

    // Once settled, a subsequent run starts fresh
    const r3 = renewals.run("mail", record, async () => ({ token: "mail-next", outcome: "refreshed" }));
    expect(r3).not.toBe(r1);
    expect(await renewals.token(r3, () => true)).toBe("mail-next");
  });

  it("after an unconnected renewal, lends unexpired access token on reconnect timeout, tracks gaveOut, and clears on outcome or forget", async () => {
    vi.useFakeTimers();
    const renewals = new McpRenewals(50);
    const record = makeRecord({
      tokens: {
        access: "access-lent",
        refresh: "refresh-1",
        expiresAt: Date.now() + 60_000,
      },
    });

    // First renewal ends unconnected -> marks server/key in unconnected map
    const first = renewals.run("mail", record, async () => ({
      token: null,
      outcome: "unreachable",
      unconnected: true,
    }));
    expect(await renewals.token(first, () => true)).toBeNull();

    // Second renewal hangs without connecting -> after reconnectWaitMs, lends old access token
    let resolveSlow!: (result: McpRefreshResult) => void;
    const second = renewals.run(
      "mail",
      record,
      () =>
        new Promise<McpRefreshResult>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const tokenPromise = renewals.token(second, () => true);
    await vi.advanceTimersByTimeAsync(60);
    expect(await tokenPromise).toBe("access-lent");
    expect(renewals.gaveOut("mail", record, "access-lent")).toBe(true);
    expect(renewals.gaveOut("mail", record, "wrong-token")).toBe(false);
    expect(renewals.gaveOut("mail", makeRecord({ signedInAt: 1 }), "access-lent")).toBe(false);

    // Once connected/settled with outcome, unconnected mark clears
    resolveSlow({ token: "access-fresh", outcome: "refreshed" });
    await second.done;

    // Next slow renewal waits for completion because unconnected mark was cleared
    let resolveThird!: (result: McpRefreshResult) => void;
    const third = renewals.run(
      "mail",
      record,
      () =>
        new Promise<McpRefreshResult>((resolve) => {
          resolveThird = resolve;
        }),
    );
    let settled = false;
    const thirdToken = renewals.token(third, () => true).then((v) => {
      settled = true;
      return v;
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(false);
    resolveThird({ token: "access-3", outcome: "refreshed" });
    expect(await thirdToken).toBe("access-3");

    // forget() clears both unconnected and lent tracking
    renewals.forget("mail");
    expect(renewals.gaveOut("mail", record, "access-lent")).toBe(false);
  });

  it("refuses lending expired tokens or stale sign-ins, and waits for answer when request connects before reconnectWaitMs", async () => {
    vi.useFakeTimers();
    const renewals = new McpRenewals(50);
    const expiredRecord = makeRecord({
      tokens: { access: "expired-tok", refresh: "r-exp", expiresAt: Date.now() - 10 },
    });

    await renewals.run("srv", expiredRecord, async () => ({
      token: null,
      outcome: "unreachable",
      unconnected: true,
    })).done;

    let resolveA!: (r: McpRefreshResult) => void;
    const a = renewals.run("srv", expiredRecord, () => new Promise((res) => { resolveA = res; }));
    const aTok = renewals.token(a, () => true);
    await vi.advanceTimersByTimeAsync(60);
    expect(await aTok).toBeNull();
    resolveA({ token: null, outcome: "expired" });
    await a.done;

    // Valid token but current() returns false -> returns null and does not record lent
    const liveRecord = makeRecord({
      tokens: { access: "live-tok", refresh: "r-live", expiresAt: Date.now() + 30_000 },
    });
    await renewals.run("srv2", liveRecord, async () => ({
      token: null,
      outcome: "unreachable",
      unconnected: true,
    })).done;
    let resolveB!: (r: McpRefreshResult) => void;
    const b = renewals.run("srv2", liveRecord, () => new Promise((res) => { resolveB = res; }));
    const bTok = renewals.token(b, () => false);
    await vi.advanceTimersByTimeAsync(60);
    expect(await bTok).toBeNull();
    expect(renewals.gaveOut("srv2", liveRecord, "live-tok")).toBe(false);
    resolveB({ token: null, outcome: "unreachable", unconnected: true });
    await b.done;

    // If request.markSent() fires within reconnectWaitMs, waits for done even if slow
    let resolveC!: (r: McpRefreshResult) => void;
    const c = renewals.run("srv2", liveRecord, (req) => {
      setTimeout(() => req.markSent(), 10);
      return new Promise((res) => { resolveC = res; });
    });
    let cDone = false;
    const cTok = renewals.token(c, () => true).then((v) => { cDone = true; return v; });
    await vi.advanceTimersByTimeAsync(100);
    expect(cDone).toBe(false);
    resolveC({ token: "slow-fresh", outcome: "refreshed" });
    expect(await cTok).toBe("slow-fresh");
  });

  it("abandonUnsent reports only surely-unsent requests with refresh tokens and isolates callback errors", async () => {
    const renewals = new McpRenewals(50);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    let r1!: (v: McpRefreshResult) => void;
    let r2!: (v: McpRefreshResult) => void;
    let r3!: (v: McpRefreshResult) => void;
    let r4!: (v: McpRefreshResult) => void;

    const unsentWithRefresh = renewals.run(
      "a-unsent",
      makeRecord({ tokens: { access: "a", refresh: "ref-a" } }),
      (req) => {
        req.requests.add({});
        return new Promise((res) => { r1 = res; });
      },
    );
    const throwingCallbackTarget = renewals.run(
      "b-throw",
      makeRecord({ tokens: { access: "b", refresh: "ref-b" } }),
      (req) => {
        req.requests.add({});
        return new Promise((res) => { r2 = res; });
      },
    );
    const alreadySent = renewals.run(
      "c-sent",
      makeRecord({ tokens: { access: "c", refresh: "ref-c" } }),
      (req) => {
        req.requests.add({});
        req.markSent();
        return new Promise((res) => { r3 = res; });
      },
    );
    const noRefresh = renewals.run(
      "d-noref",
      makeRecord({ tokens: { access: "d" } }),
      (req) => {
        req.requests.add({});
        return new Promise((res) => { r4 = res; });
      },
    );

    const preserved: Array<[string, string]> = [];
    renewals.abandonUnsent((name, refresh) => {
      preserved.push([name, refresh]);
      if (name === "b-throw") throw new Error("disk full");
    });

    expect(preserved).toEqual([
      ["a-unsent", "ref-a"],
      ["b-throw", "ref-b"],
    ]);
    expect(unsentWithRefresh.request.signal.aborted).toBe(true);
    expect(throwingCallbackTarget.request.signal.aborted).toBe(true);
    expect(alreadySent.request.signal.aborted).toBe(false);
    expect(noRefresh.request.signal.aborted).toBe(false);
    expect(errSpy).toHaveBeenCalledWith("mcp sign-in: b-throw may need a new sign-in after the restart", "disk full");

    r1({ token: null, outcome: "unreachable", unconnected: true });
    r2({ token: null, outcome: "unreachable", unconnected: true });
    r3({ token: "c-new", outcome: "refreshed" });
    r4({ token: null, outcome: "expired" });
    await Promise.all([unsentWithRefresh.done, throwingCallbackTarget.done, alreadySent.done, noRefresh.done]);
  });
});
