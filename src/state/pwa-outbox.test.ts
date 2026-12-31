import { afterEach, describe, expect, it, vi } from "vitest";
import { holdUnsentSend } from "@/lib/drafts";
import { ApiError } from "./api";
import {
  OMB_PWA_OUTBOX_LEASES_STORE,
  OMB_PWA_OUTBOX_STORE,
  OMB_PWA_OUTBOX_THREAD_INDEX,
  makePwaOwnerKey,
} from "@/lib/pwa-config";
import {
  OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY,
  OUTBOX_AUTO_RETRY_DELAYS_MS,
  OUTBOX_LEASE_RENEW_INTERVAL_MS,
  OUTBOX_LEASE_TTL_MS,
  StaleOutboxLeaseError,
  classifyOutboxError,
  createOutboxManager,
  jitteredAutoRetryDelayMs,
  outboxRecordToOptimisticMessage,
  type OutboxLeaseRecord,
  type OutboxRecord,
} from "./pwa-outbox";

function createFakeIdb() {
  const stores = new Map<string, Map<string, unknown>>();
  const keyPaths = new Map<string, string | undefined>();
  const ensureStore = (name: string) => {
    let map = stores.get(name);
    if (!map) {
      map = new Map();
      stores.set(name, map);
    }
    return map;
  };

  const factory = {
    open(_name: string) {
      const openReq: {
        result?: IDBDatabase;
        error: DOMException | null;
        onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
      } = {
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          ensureStore(name);
          keyPaths.set(name, opts?.keyPath);
          return {
            createIndex: () => ({}),
          } as unknown as IDBObjectStore;
        },
        close: () => {},
        transaction: (_storeNames: string | string[], _mode?: IDBTransactionMode) => {
          let aborted = false;
          let completed = false;
          let pendingOps = 0;
          let commitScheduled = false;
          const maybeCommit = () => {
            if (commitScheduled || aborted || completed || pendingOps > 0) return;
            commitScheduled = true;
            // Real IndexedDB auto-commits only after the entire microtask checkpoint drains.
            Promise.resolve()
              .then(() => Promise.resolve())
              .then(() => Promise.resolve())
              .then(() => Promise.resolve())
              .then(() => {
                commitScheduled = false;
                if (!aborted && !completed && pendingOps === 0) {
                  completed = true;
                  tx.oncomplete?.(new Event("complete"));
                }
              });
          };
          const tx: {
            oncomplete: ((ev: Event) => void) | null;
            onerror: ((ev: Event) => void) | null;
            onabort: ((ev: Event) => void) | null;
            abort: () => void;
            objectStore: (name: string) => IDBObjectStore;
          } = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              aborted = true;
              queueMicrotask(() => tx.onabort?.(new Event("abort")));
            },
            objectStore: (name: string) => {
              const store = ensureStore(name);
              const kp = keyPaths.get(name);
              const schedule = <T>(fn: () => T) => {
                pendingOps += 1;
                const req: {
                  result?: T;
                  error: DOMException | null;
                  onsuccess: ((ev: Event) => void) | null;
                  onerror: ((ev: Event) => void) | null;
                } = { error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => {
                  if (!aborted) {
                    req.result = fn();
                    req.onsuccess?.(new Event("success"));
                  }
                  pendingOps -= 1;
                  maybeCommit();
                });
                return req as unknown as IDBRequest<T>;
              };
              maybeCommit();
              return {
                indexNames: { contains: (idx: string) => idx === OMB_PWA_OUTBOX_THREAD_INDEX },
                index: () => ({
                  getAll: (range?: IDBKeyRange) =>
                    schedule(() => {
                      const values = [...store.values()] as Array<Record<string, unknown>>;
                      const filtered =
                        range && Array.isArray(range.lower)
                          ? values.filter(
                              (v) => v.ownerKey === range.lower[0] && v.threadId === range.lower[1],
                            )
                          : values;
                      return filtered.map((v) => structuredClone(v));
                    }),
                }),
                get: (key: string) => schedule(() => (store.has(key) ? structuredClone(store.get(key)) : undefined)),
                getAll: () => schedule(() => [...store.values()].map((v) => structuredClone(v))),
                put: (value: Record<string, unknown>, explicitKey?: string) =>
                  schedule(() => {
                    const k = explicitKey ?? (kp ? String(value[kp]) : "");
                    store.set(k, structuredClone(value));
                    return k;
                  }),
                delete: (key: string) =>
                  schedule(() => {
                    store.delete(key);
                    return undefined;
                  }),
              } as unknown as IDBObjectStore;
            },
          };
          return tx as unknown as IDBTransaction;
        },
      } as unknown as IDBDatabase;

      queueMicrotask(() => {
        openReq.result = db;
        openReq.onupgradeneeded?.({ target: openReq } as unknown as IDBVersionChangeEvent);
        openReq.onsuccess?.(new Event("success"));
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    readRawStore: (name: string) => ensureStore(name),
  };
}

describe("pwa-outbox", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("classifies 401 as auth, 429/5xx/retryable-409 as retryable, and terminal 4xx as terminal", () => {
    expect(classifyOutboxError(new ApiError("Unauthorized", 401))).toMatchObject({ kind: "auth" });
    expect(classifyOutboxError(new ApiError("Rate limited", 429, undefined, 4_500))).toMatchObject({
      kind: "retryable",
      retryAfterMs: 4_500,
    });
    expect(classifyOutboxError(new ApiError("Settling", 409, { code: "settling" }))).toMatchObject({
      kind: "retryable",
      code: "settling",
    });
    expect(classifyOutboxError(new ApiError("Thread busy", 409, { code: "thread_busy" }))).toMatchObject({
      kind: "retryable",
      code: "thread_busy",
    });
    expect(classifyOutboxError(new ApiError("Deleted", 409, { code: "thread_deleted" }))).toMatchObject({
      kind: "terminal",
      code: "thread_deleted",
    });
    expect(classifyOutboxError(new ApiError("Bad request", 400, { code: "invalid" }))).toMatchObject({
      kind: "terminal",
      code: "invalid",
    });
    expect(classifyOutboxError(new Error("timeout"))).toMatchObject({ kind: "retryable" });
  });

  it("applies +/-15% jitter around 1s/3s/8s while honoring Retry-After floors", () => {
    expect(jitteredAutoRetryDelayMs(0, undefined, () => 0)).toBe(Math.round(OUTBOX_AUTO_RETRY_DELAYS_MS[0] * 0.85));
    expect(jitteredAutoRetryDelayMs(1, undefined, () => 1)).toBe(Math.round(OUTBOX_AUTO_RETRY_DELAYS_MS[1] * 1.15));
    expect(jitteredAutoRetryDelayMs(0, 7_000, () => 0.5)).toBe(7_000);
  });

  it("enqueues with monotonic per-thread seq and drains strictly FIFO within a thread while allowing concurrent threads", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        order.push(`start:${body.sendId}`);
        if (body.sendId === "s1") await firstBlocked;
        order.push(`done:${body.sendId}`);
        return { threadId: body.threadId, message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 } };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    const r1 = await mgr.enqueue({ ownerKey, sendId: "s1", threadId: "t1", targetKind: "bot", targetId: "b1", text: "first" });
    const r2 = await mgr.enqueue({ ownerKey, sendId: "s2", threadId: "t1", targetKind: "bot", targetId: "b1", text: "second" });
    const r3 = await mgr.enqueue({ ownerKey, sendId: "s3", threadId: "t2", targetKind: "bot", targetId: "b2", text: "other-thread" });
    expect([r1.seq, r2.seq, r3.seq]).toEqual([1, 2, 1]);

    const drainT1 = mgr.drainThread(ownerKey, "t1");
    const drainT2 = mgr.drainThread(ownerKey, "t2");
    await drainT2;
    expect(order).toContain("done:s3");
    expect(order).not.toContain("start:s2");

    releaseFirst();
    await drainT1;
    expect(order.indexOf("done:s1")).toBeLessThan(order.indexOf("start:s2"));
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).size).toBe(0);
  });

  it("aborts fenced mutation with StaleOutboxLeaseError when another tab has taken over the lease", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    let clock = 1_000;
    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      now: () => clock,
      leaseOwner: "tab-a",
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
    });

    const lease = await mgr.claimIdbLease(ownerKey, "t1", true);
    expect(lease).not.toBeNull();
    // Simulate tab-b taking over the lease in IDB while tab-a was suspended.
    idb.readRawStore(OMB_PWA_OUTBOX_LEASES_STORE).set(lease!.leaseKey, {
      leaseOwner: "tab-b",
      leaseToken: "foreign-token",
      leaseExpiresAt: clock + 15_000,
    } satisfies OutboxLeaseRecord);

    await expect(
      mgr.mutateWithFencedLease(lease!, (store) => {
        store.put({ sendId: "should-not-write" });
      }),
    ).rejects.toBeInstanceOf(StaleOutboxLeaseError);
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).size).toBe(0);
  });

  it("auto-retries up to 3 times on 5xx, pauses on 401, and rejects terminal 409 without auto-retrying", async () => {
    vi.useFakeTimers();
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    let mode: "503" | "401" | "409-terminal" = "503";
    let attempts = 0;

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      random: () => 0.5,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: async () => {
        attempts += 1;
        if (mode === "503") throw new ApiError("Unavailable", 503);
        if (mode === "401") throw new ApiError("Unauthorized", 401);
        throw new ApiError("Thread deleted", 409, { code: "thread_deleted" });
      },
    });

    await mgr.enqueue({ ownerKey, sendId: "s-retry", threadId: "t1", targetKind: "bot", targetId: "b1", text: "hello" });
    await mgr.drainThread(ownerKey, "t1");
    expect(mgr.getRecord("s-retry")?.status).toBe("failed");

    // 3 auto-retries (1s, 3s, 8s)
    for (const delay of OUTBOX_AUTO_RETRY_DELAYS_MS) {
      await vi.advanceTimersByTimeAsync(delay + 10);
    }
    expect(attempts).toBe(4);
    expect(mgr.getRecord("s-retry")?.status).toBe("failed");

    // 401 pauses drain until explicit retry/reload
    mode = "401";
    await mgr.retrySend("s-retry");
    expect(mgr.isAuthPaused()).toBe(true);
    expect(mgr.getRecord("s-retry")?.status).toBe("failed");

    // Terminal 409 moves item to rejected and frees the next item in FIFO order
    mode = "409-terminal";
    await mgr.retrySend("s-retry");
    expect(mgr.getRecord("s-retry")?.status).toBe("rejected");
  });

  it("overlays persisted outbox rows without liveSendNonce and cleans up arrived rows or imports prior-session rows", async () => {
    const idb = createFakeIdb();
    const oldOwner = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-old");
    const newOwner = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-new");
    const dispatch = vi.fn();

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => newOwner,
      isOnline: () => false,
      dispatch,
    });

    await mgr.enqueue({ ownerKey: oldOwner, sendId: "s-prior", threadId: "t1", targetKind: "bot", targetId: "b1", text: "from old session" });
    await mgr.reloadFromDb(newOwner);
    expect(mgr.getSummary().priorSessionCount).toBe(1);

    const imported = await mgr.importPriorSession(newOwner);
    expect(imported).toBe(1);
    expect(mgr.getSummary().priorSessionCount).toBe(0);
    expect(mgr.getRecord("s-prior")?.ownerKey).toBe(newOwner);

    const optimistic = outboxRecordToOptimisticMessage(mgr.getRecord("s-prior") as OutboxRecord);
    expect(optimistic.outboxRestored).toBe(true);
    expect(optimistic.liveSendNonce).toBeUndefined();

    const state = {
      bots: [{ id: "b1", threadId: "t1", name: "Bot", title: "", description: "", color: "blue", notifications: false, unread: false, modelSelection: { instanceId: "i1", model: "m" }, messages: [] }],
      groups: [],
    } as unknown as Parameters<typeof mgr.overlayOnState>[0];
    const overlaid = mgr.overlayOnState(state);
    expect(overlaid.bots[0]!.messages.map((m) => m.id)).toEqual(["optimistic-s-prior"]);
  });

  it("drains without hanging via the lockless path when navigator.locks and IndexedDB are unavailable", async () => {
    vi.useFakeTimers();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const unavailableFactory = {
      open: () => {
        throw new Error("IndexedDB blocked");
      },
    } as unknown as IDBFactory;
    const delivered: string[] = [];

    const mgr = createOutboxManager({
      idbFactory: unavailableFactory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        delivered.push(body.sendId);
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    await mgr.enqueue({
      ownerKey,
      sendId: "s-degraded",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "hello degraded",
    });
    await mgr.drainThread(ownerKey, "t1");

    expect(delivered).toEqual(["s-degraded"]);
    expect(mgr.getRecord("s-degraded")).toBeUndefined();
    expect(mgr.getSummary()).toMatchObject({ sendingCount: 0, queuedCount: 0, failedCount: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reloads in-memory mirror from IndexedDB after StaleOutboxLeaseError so sendingCount does not stick without SSE", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    let clock = 10_000;
    let releaseTabAHttp!: () => void;
    const tabAHttpGate = new Promise<void>((resolve) => {
      releaseTabAHttp = resolve;
    });
    let tabAEnteredHttp!: () => void;
    const tabAInHttp = new Promise<void>((resolve) => {
      tabAEnteredHttp = resolve;
    });

    const tabA = createOutboxManager({
      idbFactory: idb.factory,
      now: () => clock,
      leaseOwner: "tab-a",
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        tabAEnteredHttp();
        await tabAHttpGate;
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    const tabB = createOutboxManager({
      idbFactory: idb.factory,
      now: () => clock,
      leaseOwner: "tab-b",
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 2 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    const subscriberCalls = vi.fn();
    tabA.subscribe(subscriberCalls);

    await tabA.enqueue({
      ownerKey,
      sendId: "s-takeover",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "hello multi-tab",
    });

    const tabADrain = tabA.drainThread(ownerKey, "t1");
    await tabAInHttp;
    expect(tabA.getRecord("s-takeover")?.status).toBe("sending");
    expect(tabA.getSummary().sendingCount).toBe(1);

    // Tab A's lease expires while suspended; Tab B takes over, delivers, and deletes the IDB row.
    clock += OUTBOX_LEASE_TTL_MS + 5_000;
    await tabB.drainThread(ownerKey, "t1");
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).size).toBe(0);

    // Tab A resumes without receiving an SSE frame and hits StaleOutboxLeaseError on fenced delete.
    subscriberCalls.mockClear();
    releaseTabAHttp();
    await tabADrain;

    expect(tabA.getRecord("s-takeover")).toBeUndefined();
    expect(tabA.getSummary().sendingCount).toBe(0);
    expect(subscriberCalls).toHaveBeenCalled();
  });

  it("prevents discardSend during in-flight drainThread from resurrecting records or scheduling retries", async () => {
    vi.useFakeTimers();
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const dispatch = vi.fn();
    let rejectInFlight!: (err: Error) => void;
    let enteredHttp!: () => void;
    const inHttp = new Promise<void>((resolve) => {
      enteredHttp = resolve;
    });

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      dispatch,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.sendId === "s-discard-fail") {
          enteredHttp();
          return new Promise((_, reject) => {
            rejectInFlight = reject;
          });
        }
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    await mgr.enqueue({
      ownerKey,
      sendId: "s-discard-fail",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "discard while failing",
    });
    const drainFail = mgr.drainThread(ownerKey, "t1");
    await inHttp;

    await mgr.discardSend("s-discard-fail");
    rejectInFlight(new ApiError("Unavailable", 503));
    await drainFail;

    expect(mgr.getRecord("s-discard-fail")).toBeUndefined();
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).has("s-discard-fail")).toBe(false);
    expect(mgr.getSummary()).toMatchObject({ sendingCount: 0, failedCount: 0, queuedCount: 0 });
    expect(vi.getTimerCount()).toBe(0);

    // Also verify an in-flight HTTP 200 after discardSend does not reconcile back into store/IDB.
    let resolveInFlight!: () => void;
    let enteredOkHttp!: () => void;
    const inOkHttp = new Promise<void>((resolve) => {
      enteredOkHttp = resolve;
    });
    mgr.setDeps({
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        enteredOkHttp();
        await new Promise<void>((resolve) => {
          resolveInFlight = resolve;
        });
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 2 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    dispatch.mockClear();
    await mgr.enqueue({
      ownerKey,
      sendId: "s-discard-ok",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "discard before 200",
    });
    const drainOk = mgr.drainThread(ownerKey, "t1");
    await inOkHttp;

    await mgr.discardSend("s-discard-ok");
    resolveInFlight();
    await drainOk;

    expect(mgr.getRecord("s-discard-ok")).toBeUndefined();
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).has("s-discard-ok")).toBe(false);
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "messageAdded" }));
    expect(mgr.getDiscardedCountForTests()).toBe(0);

    // Discarding an idle (non-in-flight) record must not retain any tombstone.
    await mgr.enqueue({ ownerKey, sendId: "s-idle-discard", threadId: "t1", targetKind: "bot", targetId: "b1", text: "idle" });
    await mgr.discardSend("s-idle-discard");
    expect(mgr.getRecord("s-idle-discard")).toBeUndefined();
    expect(mgr.getDiscardedCountForTests()).toBe(0);
  });

  it("stops remaining attachment uploads and prevents enqueue resurrection on concurrent discardSend", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const uploadPaths: string[] = [];
    const releases: Array<() => void> = [];
    let enteredInFlight!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      enteredInFlight = resolve;
    });

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (path: string) => {
        uploadPaths.push(path);
        if (uploadPaths.length <= OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY) {
          if (uploadPaths.length === OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY) enteredInFlight();
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
          return { path: `/data/attachments/att-${uploadPaths.length}.webp` };
        }
        return { path: "/data/attachments/att-extra.webp" };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    await mgr.enqueue({
      ownerKey,
      sendId: "s-att-discard",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "three images",
      attachments: [
        { uploadId: "u-1", name: "a.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([1])]) },
        { uploadId: "u-2", name: "b.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([2])]) },
        { uploadId: "u-3", name: "c.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([3])]) },
      ],
    });

    const drainAtt = mgr.drainThread(ownerKey, "t1");
    await inFlightStarted;
    await mgr.discardSend("s-att-discard");
    for (const release of releases) release();
    await drainAtt;

    expect(uploadPaths).toEqual(["/api/attachments?uploadId=u-1", "/api/attachments?uploadId=u-2"]);
    expect(uploadPaths).not.toContain("/api/attachments?uploadId=u-3");
    expect(mgr.getRecord("s-att-discard")).toBeUndefined();
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).has("s-att-discard")).toBe(false);
    expect(mgr.getDiscardedCountForTests()).toBe(0);

    // Concurrent discardSend while enqueue() is awaiting IDB open must not resurrect the record.
    let openCalls = 0;
    let releaseSlowOpen!: () => void;
    const slowOpenGate = new Promise<void>((resolve) => {
      releaseSlowOpen = resolve;
    });
    let enteredSlowOpen!: () => void;
    const slowOpenStarted = new Promise<void>((resolve) => {
      enteredSlowOpen = resolve;
    });
    const gatedFactory = {
      open: (name: string) => {
        openCalls += 1;
        if (openCalls !== 1) return idb.factory.open(name);
        enteredSlowOpen();
        const innerReq = idb.factory.open(name);
        const proxyReq: Record<string, unknown> = {
          error: null,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        };
        innerReq.onupgradeneeded = () => {
          proxyReq.result = innerReq.result;
          (proxyReq.onupgradeneeded as ((e: { target: unknown }) => void) | null)?.({ target: proxyReq });
        };
        innerReq.onsuccess = (ev) => {
          void slowOpenGate.then(() => {
            proxyReq.result = innerReq.result;
            (proxyReq.onsuccess as ((e: Event) => void) | null)?.(ev);
          });
        };
        return proxyReq as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const slowMgr = createOutboxManager({
      idbFactory: gatedFactory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => false,
    });

    const enqueuePromise = slowMgr.enqueue({
      ownerKey,
      sendId: "s-enqueue-race",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "discard during enqueue",
    });
    await slowOpenStarted;
    await slowMgr.discardSend("s-enqueue-race");
    releaseSlowOpen();
    await enqueuePromise;

    expect(slowMgr.getRecord("s-enqueue-race")).toBeUndefined();
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).has("s-enqueue-race")).toBe(false);
    expect(slowMgr.getDiscardedCountForTests()).toBe(0);
  });

  it("best-effort deletes remote uploaded attachments on discardSend and on in-flight upload completion after discard", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    let releaseSecond!: () => void;
    let enteredSecond!: () => void;
    const secondStarted = new Promise<void>((resolve) => { enteredSecond = resolve; });
    let calls = 0;

    try {
      const mgr = createOutboxManager({
        idbFactory: idb.factory,
        locks: null,
        createBroadcastChannel: () => null,
        getOwnerKey: () => ownerKey,
        isOnline: () => true,
        apiRequest: (async (path: string) => {
          calls += 1;
          if (calls === 1) return { path: "/data/attachments/already-up-1.webp" };
          if (calls === 2) {
            enteredSecond();
            await new Promise<void>((resolve) => { releaseSecond = resolve; });
            return { path: "/data/attachments/in-flight-2.webp" };
          }
          throw new Error(`unexpected apiRequest ${path}`);
        }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
      });

      await mgr.enqueue({
        ownerKey,
        sendId: "s-cleanup-discard",
        threadId: "t1",
        targetKind: "bot",
        targetId: "b1",
        text: "cleanup test",
        attachments: [
          { uploadId: "u-a", name: "a.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([1])]) },
          { uploadId: "u-b", name: "b.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([2])]) },
        ],
      });

      const drain = mgr.drainThread(ownerKey, "t1");
      await secondStarted;
      await mgr.discardSend("s-cleanup-discard");
      expect(fetchMock).toHaveBeenCalledWith("/api/attachments/already-up-1.webp", { method: "DELETE" });

      releaseSecond();
      await drain;
      expect(fetchMock).toHaveBeenCalledWith("/api/attachments/in-flight-2.webp", { method: "DELETE" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renews the thread lease via heartbeat during long multi-photo uploads so a 45s upload never hits StaleOutboxLeaseError", async () => {
    vi.useFakeTimers();
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    let clock = 10_000;
    const delivered: string[] = [];

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      now: () => clock,
      leaseOwner: "tab-long",
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (path: string, init?: RequestInit) => {
        if (path.startsWith("/api/attachments")) {
          // Simulate a single upload taking longer than OUTBOX_LEASE_TTL_MS while heartbeat ticks run.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, OUTBOX_LEASE_TTL_MS + 15_000);
          });
          const uploadId = new URL(path, "http://local.invalid").searchParams.get("uploadId");
          return { path: `/data/attachments/${uploadId}.webp` };
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        delivered.push(body.sendId);
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: clock },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    await mgr.enqueue({
      ownerKey,
      sendId: "s-long-upload",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "slow batch",
      attachments: [
        { uploadId: "u-slow-1", name: "1.webp", mime: "image/webp", compressedBlob: new Blob([new Uint8Array([1])]) },
      ],
    });

    const drainPromise = mgr.drainThread(ownerKey, "t1");
    for (let elapsed = 0; elapsed < OUTBOX_LEASE_TTL_MS + 20_000; elapsed += OUTBOX_LEASE_RENEW_INTERVAL_MS) {
      clock += OUTBOX_LEASE_RENEW_INTERVAL_MS;
      await vi.advanceTimersByTimeAsync(OUTBOX_LEASE_RENEW_INTERVAL_MS);
    }
    await drainPromise;

    expect(delivered).toEqual(["s-long-upload"]);
    expect(mgr.getRecord("s-long-upload")).toBeUndefined();
    expect(idb.readRawStore(OMB_PWA_OUTBOX_STORE).size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds 10-photo outbox uploads to concurrency 2 and resumes from persisted uploadedPath without re-uploading 1..5", async () => {
    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    let activeUploads = 0;
    let peakUploads = 0;
    let failSixthOnce = true;
    const uploadCounts = new Map<string, number>();
    let deliveredText = "";

    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (path: string, init?: RequestInit) => {
        if (path.startsWith("/api/attachments")) {
          const uploadId = new URL(path, "http://local.invalid").searchParams.get("uploadId") ?? "";
          activeUploads += 1;
          peakUploads = Math.max(peakUploads, activeUploads);
          uploadCounts.set(uploadId, (uploadCounts.get(uploadId) ?? 0) + 1);
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          activeUploads -= 1;
          if (uploadId === "u-6" && failSixthOnce) {
            failSixthOnce = false;
            throw new ApiError("Gateway timeout", 504);
          }
          return { path: `/data/attachments/${uploadId}.webp` };
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        deliveredText = String(body.text ?? "");
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    const attachments = Array.from({ length: 10 }, (_, idx) => ({
      uploadId: `u-${idx + 1}`,
      name: `photo-${idx + 1}.webp`,
      mime: "image/webp",
      compressedBlob: new Blob([new Uint8Array([idx + 1])]),
    }));

    await mgr.enqueue({
      ownerKey,
      sendId: "s-ten-photos",
      threadId: "t1",
      targetKind: "bot",
      targetId: "b1",
      text: "10 photos",
      attachments,
    });

    await mgr.drainThread(ownerKey, "t1");
    expect(peakUploads).toBeLessThanOrEqual(OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY);
    const failed = mgr.getRecord("s-ten-photos");
    expect(failed?.status).toBe("failed");
    const persistedBeforeRetry = (failed?.attachments ?? []).filter((att) => Boolean(att.uploadedPath)).map((att) => att.uploadId);
    expect(persistedBeforeRetry).toEqual(expect.arrayContaining(["u-1", "u-2", "u-3", "u-4", "u-5"]));

    await mgr.retrySend("s-ten-photos");
    expect(mgr.getRecord("s-ten-photos")).toBeUndefined();
    expect(peakUploads).toBeLessThanOrEqual(OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY);
    for (const id of persistedBeforeRetry) {
      expect(uploadCounts.get(id)).toBe(1);
    }
    expect(uploadCounts.get("u-6")).toBe(2);
    for (let i = 1; i <= 10; i += 1) {
      expect(deliveredText).toContain(`/data/attachments/u-${i}.webp`);
    }
  });

  it("clears lingering omb-unsent-sends entries on accepted delivery, queued delivery, discardSend, and noteArrived", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => { storage.clear(); },
    });
    const storedUnsent = () =>
      (JSON.parse(storage.get("omb-unsent-sends") ?? "[]") as Array<{ sendId: string }>).map((entry) => entry.sendId);

    const idb = createFakeIdb();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
    const mgr = createOutboxManager({
      idbFactory: idb.factory,
      locks: null,
      createBroadcastChannel: () => null,
      getOwnerKey: () => ownerKey,
      isOnline: () => true,
      apiRequest: (async (_path, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { sendId: string; threadId: string; text: string };
        if (body.sendId === "s-queued") {
          return { queued: true, threadId: body.threadId, queueId: "q-1" };
        }
        return {
          threadId: body.threadId,
          message: { id: `srv-${body.sendId}`, sendId: body.sendId, role: "user", kind: "text", text: body.text, at: 1 },
        };
      }) as NonNullable<Parameters<typeof createOutboxManager>[0]>["apiRequest"],
    });

    try {
      for (const sendId of ["s-delivered", "s-queued", "s-discarded", "s-arrived"]) {
        holdUnsentSend("bot:b1:t1", { sendId, text: sendId, requestText: sendId, threadId: "t1" });
      }
      expect(storedUnsent()).toEqual(["s-delivered", "s-queued", "s-discarded", "s-arrived"]);

      await mgr.enqueue({ ownerKey, sendId: "s-delivered", threadId: "t1", targetKind: "bot", targetId: "b1", text: "s-delivered" });
      await mgr.drainThread(ownerKey, "t1");
      expect(storedUnsent()).toEqual(["s-queued", "s-discarded", "s-arrived"]);

      await mgr.enqueue({ ownerKey, sendId: "s-queued", threadId: "t1", targetKind: "bot", targetId: "b1", text: "s-queued" });
      await mgr.drainThread(ownerKey, "t1");
      expect(storedUnsent()).toEqual(["s-discarded", "s-arrived"]);

      await mgr.enqueue({ ownerKey, sendId: "s-discarded", threadId: "t1", targetKind: "bot", targetId: "b1", text: "s-discarded" });
      await mgr.discardSend("s-discarded");
      expect(storedUnsent()).toEqual(["s-arrived"]);

      await mgr.enqueue({ ownerKey, sendId: "s-arrived", threadId: "t1", targetKind: "bot", targetId: "b1", text: "s-arrived" });
      await mgr.noteArrived("s-arrived");
      expect(storedUnsent()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
