import { afterEach, describe, expect, it, vi } from "vitest";
import { OMB_PWA_OUTBOX_LEASES_STORE, OMB_PWA_OUTBOX_STORE } from "@/lib/pwa-config";
import { createOutboxLeaseCoordinator } from "./pwa-outbox-lease";
import {
  OUTBOX_LEASE_CHANNEL,
  OUTBOX_LEASE_TTL_MS,
  StaleOutboxLeaseError,
  makeOutboxLeaseKey,
  makeOutboxLockName,
  requestPromise,
  type OutboxLeaseHandle,
  type OutboxLeaseRecord,
  type OutboxRuntimeDeps,
} from "./pwa-outbox-types";

interface FakeIdbHarness {
  stores: Map<string, Map<string, unknown>>;
  openDb: () => Promise<IDBDatabase | null>;
  closeCount: () => number;
  abortCount: () => number;
  failNextTx: (error: DOMException) => void;
}

function createFakeIdbHarness(): FakeIdbHarness {
  const stores = new Map<string, Map<string, unknown>>([
    [OMB_PWA_OUTBOX_LEASES_STORE, new Map()],
    [OMB_PWA_OUTBOX_STORE, new Map()],
  ]);
  let closed = 0;
  let abortedCount = 0;
  let nextTxError: DOMException | null = null;

  const ensureStore = (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    return store;
  };

  const openDb = async (): Promise<IDBDatabase> => {
    const db = {
      close: () => {
        closed += 1;
      },
      transaction: (_storeNames: string | string[], _mode?: IDBTransactionMode) => {
        let aborted = false;
        let completed = false;
        let pendingOps = 0;
        let commitScheduled = false;
        const failErr = nextTxError;
        nextTxError = null;

        const maybeCommit = () => {
          if (commitScheduled || aborted || completed || pendingOps > 0) return;
          commitScheduled = true;
          Promise.resolve()
            .then(() => Promise.resolve())
            .then(() => Promise.resolve())
            .then(() => {
              commitScheduled = false;
              if (!aborted && !completed && pendingOps === 0) {
                completed = true;
                if (failErr) {
                  tx.error = failErr;
                  tx.onerror?.(new Event("error"));
                } else {
                  tx.oncomplete?.(new Event("complete"));
                }
              }
            });
        };

        const tx: {
          error: DOMException | null;
          oncomplete: ((ev: Event) => void) | null;
          onerror: ((ev: Event) => void) | null;
          onabort: ((ev: Event) => void) | null;
          abort: () => void;
          objectStore: (name: string) => IDBObjectStore;
        } = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          abort: () => {
            if (aborted) return;
            aborted = true;
            abortedCount += 1;
            queueMicrotask(() => tx.onabort?.(new Event("abort")));
          },
          objectStore: (name: string) => {
            const store = ensureStore(name);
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
              get: (key: IDBValidKey) => schedule(() => store.get(String(key))),
              put: (value: unknown, key?: IDBValidKey) =>
                schedule(() => {
                  const k = key !== undefined ? String(key) : String((value as { sendId?: string }).sendId ?? "");
                  store.set(k, value);
                  return k;
                }),
              delete: (key: IDBValidKey) =>
                schedule(() => {
                  store.delete(String(key));
                  return undefined;
                }),
            } as unknown as IDBObjectStore;
          },
        };
        return tx as unknown as IDBTransaction;
      },
    };
    return db as unknown as IDBDatabase;
  };

  return {
    stores,
    openDb,
    closeCount: () => closed,
    abortCount: () => abortedCount,
    failNextTx: (error: DOMException) => {
      nextTxError = error;
    },
  };
}

class FakeBroadcastHub {
  readonly channels = new Set<FakeBroadcastChannel>();
  readonly messages: Array<{ channelName: string; data: unknown }> = [];

  create = (name: string): BroadcastChannel => {
    const ch = new FakeBroadcastChannel(this, name);
    this.channels.add(ch);
    return ch as unknown as BroadcastChannel;
  };
}

class FakeBroadcastChannel {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  closed = false;

  constructor(
    private readonly hub: FakeBroadcastHub,
    readonly name: string,
  ) {}

  postMessage(data: unknown): void {
    this.hub.messages.push({ channelName: this.name, data });
    for (const peer of Array.from(this.hub.channels)) {
      if (peer === this || peer.closed || peer.name !== this.name) continue;
      peer.onmessage?.({ data } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    this.hub.channels.delete(this);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createOutboxLeaseCoordinator", () => {
  const ownerKey = "owner-1";
  const threadId = "thread-1";
  const leaseKey = makeOutboxLeaseKey(ownerKey, threadId);

  it("acquires a new lease, rejects active foreign leases, and allows same-owner, expired, or forced takeover", async () => {
    const idb = createFakeIdbHarness();
    let now = 10_000;
    const tabA = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });
    const tabB = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-b",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });

    const handleA = await tabA.claimIdbLease(ownerKey, threadId, false);
    expect(handleA).toMatchObject({
      ownerKey,
      threadId,
      leaseKey,
      leaseOwner: "tab-a",
    });
    expect(handleA!.leaseToken).toBeTruthy();
    expect(idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.get(leaseKey)).toEqual({
      leaseOwner: "tab-a",
      leaseToken: handleA!.leaseToken,
      leaseExpiresAt: 10_000 + OUTBOX_LEASE_TTL_MS,
    });

    // Active foreign lease blocks non-forced claim.
    expect(await tabB.claimIdbLease(ownerKey, threadId, false)).toBeNull();

    // Same owner can re-acquire/refresh its own lease with a new token and extended expiry.
    now = 12_000;
    const refreshedA = await tabA.claimIdbLease(ownerKey, threadId, false);
    expect(refreshedA).not.toBeNull();
    expect(refreshedA!.leaseToken).not.toBe(handleA!.leaseToken);
    expect(idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.get(leaseKey)).toEqual({
      leaseOwner: "tab-a",
      leaseToken: refreshedA!.leaseToken,
      leaseExpiresAt: 12_000 + OUTBOX_LEASE_TTL_MS,
    });

    // Expired lease allows another tab to take over without forcing.
    now = 12_000 + OUTBOX_LEASE_TTL_MS;
    const handleB = await tabB.claimIdbLease(ownerKey, threadId, false);
    expect(handleB).toMatchObject({ leaseOwner: "tab-b", leaseKey });

    // Forced takeover succeeds even while foreign lease is unexpired.
    now = 12_000 + OUTBOX_LEASE_TTL_MS + 100;
    const forcedA = await tabA.claimIdbLease(ownerKey, threadId, true);
    expect(forcedA).toMatchObject({ leaseOwner: "tab-a", leaseKey });
    expect(idb.closeCount()).toBe(5);
  });

  it("releases only when owner and token match, and broadcasts release notification", async () => {
    const idb = createFakeIdbHarness();
    const hub = new FakeBroadcastHub();
    const now = 20_000;
    const coordinator = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: hub.create }),
    });

    const handle = (await coordinator.claimIdbLease(ownerKey, threadId, false))!;
    const leases = idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!;

    // Mismatched token must not delete the active lease record.
    await coordinator.releaseIdbLease({ ...handle, leaseToken: "wrong-token" });
    expect(leases.get(leaseKey)).toBeDefined();

    // Mismatched owner must not delete the active lease record.
    await coordinator.releaseIdbLease({ ...handle, leaseOwner: "tab-other" });
    expect(leases.get(leaseKey)).toBeDefined();

    // Matching owner + token deletes record and posts released event.
    await coordinator.releaseIdbLease(handle);
    expect(leases.has(leaseKey)).toBe(false);
    expect(hub.messages.at(-1)).toEqual({
      channelName: OUTBOX_LEASE_CHANNEL,
      data: { type: "released", leaseKey },
    });
  });

  it("renews the lease and executes fenced mutations, or aborts with StaleOutboxLeaseError on mismatch/expiry", async () => {
    const idb = createFakeIdbHarness();
    let now = 30_000;
    const coordinator = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });

    const handle = (await coordinator.claimIdbLease(ownerKey, threadId, false))!;
    now = 35_000;

    const written = await coordinator.mutateWithFencedLease(handle, async (outboxStore, ts) => {
      await requestPromise(outboxStore.put({ sendId: "s-1", ts }, "s-1"));
      return `ok:${ts}`;
    });
    expect(written).toBe("ok:35000");
    expect(idb.stores.get(OMB_PWA_OUTBOX_STORE)!.get("s-1")).toEqual({ sendId: "s-1", ts: 35_000 });
    expect(idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.get(leaseKey)).toEqual({
      leaseOwner: "tab-a",
      leaseToken: handle.leaseToken,
      leaseExpiresAt: 35_000 + OUTBOX_LEASE_TTL_MS,
    });

    // Expired lease throws StaleOutboxLeaseError and aborts the transaction without invoking mutator.
    now = 35_000 + OUTBOX_LEASE_TTL_MS;
    const mutatorSpy = vi.fn();
    await expect(coordinator.mutateWithFencedLease(handle, mutatorSpy)).rejects.toThrow(StaleOutboxLeaseError);
    expect(mutatorSpy).not.toHaveBeenCalled();
    expect(idb.abortCount()).toBe(1);

    // Foreign takeover also triggers StaleOutboxLeaseError.
    now = 35_000 + 100;
    idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.set(leaseKey, {
      leaseOwner: "tab-b",
      leaseToken: "other-token",
      leaseExpiresAt: now + OUTBOX_LEASE_TTL_MS,
    } satisfies OutboxLeaseRecord);
    await expect(coordinator.mutateWithFencedLease(handle, mutatorSpy)).rejects.toThrow(StaleOutboxLeaseError);
    expect(idb.abortCount()).toBe(2);

    // Missing lease record triggers StaleOutboxLeaseError.
    idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.delete(leaseKey);
    await expect(coordinator.mutateWithFencedLease(handle, mutatorSpy)).rejects.toThrow(StaleOutboxLeaseError);
    expect(idb.abortCount()).toBe(3);
  });

  it("serializes same-thread work via in-tab mutex and Web Locks API, releasing the lease even on error", async () => {
    const idb = createFakeIdbHarness();
    const lockNames: string[] = [];
    const order: string[] = [];
    const locks = {
      request: vi.fn(async (name: string, opts: { mode: "exclusive" }, cb: () => Promise<unknown>) => {
        expect(opts).toEqual({ mode: "exclusive" });
        lockNames.push(name);
        return cb();
      }),
    };
    const coordinator = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => 40_000,
      openDb: idb.openDb,
      getDeps: () => ({ locks, createBroadcastChannel: () => null }),
    });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = coordinator.withThreadLease(ownerKey, threadId, async (lease) => {
      expect(lease?.leaseOwner).toBe("tab-a");
      order.push("start-1");
      await firstGate;
      order.push("end-1");
      throw new Error("boom-1");
    });

    const p2 = coordinator.withThreadLease(ownerKey, threadId, async (lease) => {
      expect(lease?.leaseOwner).toBe("tab-a");
      order.push("start-2");
      return "done-2";
    });

    await vi.waitFor(() => expect(order).toEqual(["start-1"]));
    releaseFirst();

    await expect(p1).rejects.toThrow("boom-1");
    expect(await p2).toBe("done-2");
    expect(order).toEqual(["start-1", "end-1", "start-2"]);
    expect(lockNames).toEqual([makeOutboxLockName(ownerKey, threadId), makeOutboxLockName(ownerKey, threadId)]);
    expect(idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.has(leaseKey)).toBe(false);
  });

  it("wakes fallback waiter immediately on BroadcastChannel release and falls back to timer polling on expiry", async () => {
    const idb = createFakeIdbHarness();
    const hub = new FakeBroadcastHub();
    let now = 50_000;
    const tabA = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: hub.create }),
    });
    const tabB = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-b",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: hub.create }),
    });

    const held = (await tabA.claimIdbLease(ownerKey, threadId, false))!;
    let acquiredByB: OutboxLeaseHandle | null = null;
    const waiter = tabB.withThreadLease(ownerKey, threadId, async (lease) => {
      acquiredByB = lease;
      return "b-ran";
    });

    // Wait until tabB has subscribed to BroadcastChannel after its initial claim returns null.
    await vi.waitFor(() => expect(hub.channels.size).toBe(1));

    // Unrelated channel message must not prematurely wake tabB.
    const [waitChannel] = Array.from(hub.channels);
    waitChannel!.onmessage?.({ data: { type: "released", leaseKey: "other-key" } } as MessageEvent);
    await Promise.resolve();
    expect(acquiredByB).toBeNull();

    // Releasing tabA's lease broadcasts the matching key and unblocks tabB without waiting for expiry.
    await tabA.releaseIdbLease(held);
    expect(await waiter).toBe("b-ran");
    expect(acquiredByB).toMatchObject({ leaseOwner: "tab-b", leaseKey });
    expect(hub.channels.size).toBe(0);

    // Without BroadcastChannel, polling timer takes over once the foreign lease expires.
    vi.useFakeTimers();
    const tabC = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-c",
      now: () => now,
      openDb: idb.openDb,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });
    idb.stores.get(OMB_PWA_OUTBOX_LEASES_STORE)!.set(leaseKey, {
      leaseOwner: "tab-dead",
      leaseToken: "dead-token",
      leaseExpiresAt: now + OUTBOX_LEASE_TTL_MS,
    } satisfies OutboxLeaseRecord);

    let cAcquired = false;
    const pollPromise = tabC.withThreadLease(ownerKey, threadId, async (lease) => {
      cAcquired = Boolean(lease && lease.leaseOwner === "tab-c");
      return "c-ran";
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(cAcquired).toBe(false);

    now += OUTBOX_LEASE_TTL_MS;
    await vi.advanceTimersByTimeAsync(120);
    expect(await pollPromise).toBe("c-ran");
    expect(cAcquired).toBe(true);
  });

  it("handles IndexedDB unavailability, transaction errors, BroadcastChannel failures, and clearInTabMutexes cleanly", async () => {
    const openFail = vi.fn(async () => {
      throw new Error("idb blocked");
    });
    const nullOpen = vi.fn(async () => null);
    const deps: OutboxRuntimeDeps = {
      locks: null,
      createBroadcastChannel: () => ({
        postMessage: () => {
          throw new Error("channel closed");
        },
        close: () => {
          throw new Error("close failed");
        },
        onmessage: null,
      } as unknown as BroadcastChannel),
    };

    const failCoord = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => 60_000,
      openDb: openFail,
      getDeps: () => deps,
    });
    expect(await failCoord.claimIdbLease(ownerKey, threadId, false)).toBeNull();
    await expect(
      failCoord.releaseIdbLease({
        ownerKey,
        threadId,
        leaseKey,
        leaseOwner: "tab-a",
        leaseToken: "tok",
      }),
    ).resolves.toBeUndefined();

    const nullCoord = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => 60_000,
      openDb: nullOpen,
      getDeps: () => deps,
    });
    await expect(
      nullCoord.mutateWithFencedLease(
        { ownerKey, threadId, leaseKey, leaseOwner: "tab-a", leaseToken: "tok" },
        () => "never",
      ),
    ).rejects.toThrow("IndexedDB unavailable");

    // releaseIdbLease swallows transaction errors and BroadcastChannel throw, while still closing db.
    const idb = createFakeIdbHarness();
    const resilient = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => 60_000,
      openDb: idb.openDb,
      getDeps: () => deps,
    });
    const handle = (await resilient.claimIdbLease(ownerKey, threadId, false))!;
    idb.failNextTx(new DOMException("tx failed", "AbortError"));
    await expect(resilient.releaseIdbLease(handle)).resolves.toBeUndefined();
    expect(idb.closeCount()).toBe(2);

    // clearInTabMutexes resets internal mutex map cleanly.
    resilient.clearInTabMutexes();
    expect(await resilient.withThreadLease(ownerKey, threadId, async () => "ok")).toBe("ok");
  });

  it("degrades immediately without polling when navigator.locks and IndexedDB are unavailable", async () => {
    vi.useFakeTimers();
    const openNull = vi.fn(async () => null);
    const openReject = vi.fn(async () => {
      throw new Error("idb unavailable");
    });

    const nullCoord = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-a",
      now: () => 70_000,
      openDb: openNull,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });
    const observedNullLease = await nullCoord.withThreadLease(ownerKey, threadId, async (lease) => lease);
    expect(observedNullLease).toBeNull();
    expect(openNull).toHaveBeenCalledTimes(1);

    const rejectCoord = createOutboxLeaseCoordinator({
      tabLeaseOwner: "tab-b",
      now: () => 70_000,
      openDb: openReject,
      getDeps: () => ({ locks: null, createBroadcastChannel: () => null }),
    });
    const observedRejectLease = await rejectCoord.withThreadLease(ownerKey, threadId, async (lease) => lease);
    expect(observedRejectLease).toBeNull();
    expect(openReject).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
