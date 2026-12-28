import { afterEach, describe, expect, it, vi } from "vitest";
import { OMB_PWA_OUTBOX_THREAD_INDEX } from "@/lib/pwa-config";
import { ApiError } from "./api";
import {
  classifyOutboxError,
  jitteredAutoRetryDelayMs,
  makeOutboxLeaseKey,
  makeOutboxLockName,
  OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY,
  OUTBOX_ATTACHMENT_UPLOAD_TIMEOUT_MS,
  OUTBOX_AUTO_RETRY_DELAYS_MS,
  OUTBOX_LEASE_CHANNEL,
  OUTBOX_LEASE_RENEW_INTERVAL_MS,
  OUTBOX_LEASE_TTL_MS,
  OUTBOX_MAX_AUTO_ATTEMPTS,
  OUTBOX_TEXT_POST_TIMEOUT_MS,
  outboxRecordToOptimisticMessage,
  readAllOutboxFromStore,
  readThreadOutboxFromStore,
  requestPromise,
  StaleOutboxLeaseError,
  transactionDone,
  type OutboxRecord,
} from "./pwa-outbox-types";

function makeRecord(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    sendId: "send-1",
    ownerKey: "owner-a",
    threadId: "thread-1",
    targetKind: "bot",
    targetId: "bot-1",
    seq: 1,
    text: "raw hello",
    status: "queued",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    attemptCount: 0,
    ...overrides,
  };
}

function fakeRequest<T>(trigger: (req: IDBRequest<T>) => void): IDBRequest<T> {
  const req = {
    result: undefined as unknown as T,
    error: null as DOMException | null,
    onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
  } as unknown as IDBRequest<T>;
  queueMicrotask(() => trigger(req));
  return req;
}

describe("pwa-outbox-types", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("constants, keys, and StaleOutboxLeaseError", () => {
    it("exports coherent timeout, retry, lease, and key helpers", () => {
      expect(OUTBOX_TEXT_POST_TIMEOUT_MS).toBe(20_000);
      expect(OUTBOX_ATTACHMENT_UPLOAD_TIMEOUT_MS).toBe(60_000);
      expect(OUTBOX_LEASE_TTL_MS).toBe(30_000);
      expect(OUTBOX_LEASE_RENEW_INTERVAL_MS).toBe(10_000);
      expect(OUTBOX_ATTACHMENT_UPLOAD_CONCURRENCY).toBe(2);
      expect(OUTBOX_AUTO_RETRY_DELAYS_MS).toEqual([1_000, 3_000, 8_000]);
      expect(OUTBOX_MAX_AUTO_ATTEMPTS).toBe(3);
      expect(OUTBOX_LEASE_CHANNEL).toBe("omb-outbox-lease");

      expect(makeOutboxLeaseKey("owner-1", "thread-9")).toBe("owner-1::thread-9");
      expect(makeOutboxLockName("owner-1", "thread-9")).toBe("omb-outbox:owner-1:thread-9");

      const err = new StaleOutboxLeaseError("owner-1::thread-9");
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe("StaleOutboxLeaseError");
      expect(err.message).toBe("Stale outbox lease for owner-1::thread-9");
    });
  });

  describe("classifyOutboxError", () => {
    it("classifies 401 ApiError as auth and preserves code from body or error", () => {
      const err = new ApiError("Session expired", 401, { code: "session_revoked" });
      expect(classifyOutboxError(err)).toEqual({
        kind: "auth",
        code: "session_revoked",
        message: "Session expired",
      });

      const emptyMsg = new ApiError("", 401);
      expect(classifyOutboxError(emptyMsg)).toEqual({
        kind: "auth",
        message: "HTTP 401",
      });
    });

    it("classifies 408, 425, 429, and 5xx ApiError as retryable with retryAfterMs", () => {
      for (const status of [408, 425, 429, 500, 502, 503, 504]) {
        const err = new ApiError("Busy", status, { code: "overloaded" }, 2_500);
        expect(classifyOutboxError(err)).toEqual({
          kind: "retryable",
          retryAfterMs: 2_500,
          code: "overloaded",
          message: "Busy",
        });
      }
      // Unlisted non-4xx status (e.g. 599) falls through to retryable.
      expect(classifyOutboxError(new ApiError("Upstream", 599))).toEqual({
        kind: "retryable",
        message: "Upstream",
      });
    });

    it("classifies 409 ApiError as retryable only for allowlisted busy codes and terminal otherwise", () => {
      for (const code of ["settling", "thread_busy", "guarded_busy"]) {
        expect(classifyOutboxError(new ApiError("Try later", 409, { code }))).toEqual({
          kind: "retryable",
          code,
          message: "Try later",
        });
      }

      expect(classifyOutboxError(new ApiError("Conflict", 409, { code: "duplicate_conflict" }))).toEqual({
        kind: "terminal",
        code: "duplicate_conflict",
        message: "Conflict",
      });
      expect(classifyOutboxError(new ApiError("Plain conflict", 409))).toEqual({
        kind: "terminal",
        message: "Plain conflict",
      });
    });

    it("classifies other 4xx ApiError as terminal and non-ApiError failures as retryable", () => {
      expect(classifyOutboxError(new ApiError("Bad request", 400, { code: "invalid_payload" }))).toEqual({
        kind: "terminal",
        code: "invalid_payload",
        message: "Bad request",
      });
      expect(classifyOutboxError(new ApiError("Forbidden", 403))).toEqual({
        kind: "terminal",
        message: "Forbidden",
      });

      const netErr = Object.assign(new TypeError("Failed to fetch"), { code: "ECONNRESET" });
      expect(classifyOutboxError(netErr)).toEqual({
        kind: "retryable",
        code: "ECONNRESET",
        message: "Failed to fetch",
      });

      expect(classifyOutboxError(null)).toEqual({ kind: "retryable", message: "Network error" });
      expect(classifyOutboxError(undefined)).toEqual({ kind: "retryable", message: "Network error" });
      expect(classifyOutboxError("offline")).toEqual({ kind: "retryable", message: "offline" });
    });
  });

  describe("jitteredAutoRetryDelayMs", () => {
    it("applies +/-15% jitter, clamps attempt index and random bounds, and honors retryAfterMs", () => {
      expect(jitteredAutoRetryDelayMs(0, undefined, () => 0)).toBe(850);
      expect(jitteredAutoRetryDelayMs(0, undefined, () => 0.5)).toBe(1_000);
      expect(jitteredAutoRetryDelayMs(0, undefined, () => 1)).toBe(1_150);

      // Out-of-bounds attempt index and random values clamp cleanly.
      expect(jitteredAutoRetryDelayMs(-5, undefined, () => -2)).toBe(850);
      expect(jitteredAutoRetryDelayMs(99, undefined, () => 5)).toBe(9_200);

      // Retry-After acts as a floor without shrinking larger jittered delays.
      expect(jitteredAutoRetryDelayMs(0, 4_500, () => 1)).toBe(4_500);
      expect(jitteredAutoRetryDelayMs(2, 500, () => 0.5)).toBe(8_000);
    });
  });

  describe("IndexedDB request, transaction, and store read helpers", () => {
    it("resolves and rejects requestPromise on success and error", async () => {
      const okReq = fakeRequest<string>((req) => {
        (req as { result: string }).result = "ok";
        req.onsuccess?.(new Event("success"));
      });
      await expect(requestPromise(okReq)).resolves.toBe("ok");

      const errWithDom = fakeRequest<string>((req) => {
        (req as { error: Error }).error = new Error("quota exceeded");
        req.onerror?.(new Event("error"));
      });
      await expect(requestPromise(errWithDom)).rejects.toThrow("quota exceeded");

      const errWithoutDom = fakeRequest<string>((req) => {
        req.onerror?.(new Event("error"));
      });
      await expect(requestPromise(errWithoutDom)).rejects.toThrow("IndexedDB request failed");
    });

    it("resolves and rejects transactionDone on complete, error, and abort", async () => {
      const makeTx = (trigger: (tx: IDBTransaction) => void) => {
        const tx = {
          error: null as DOMException | null,
          oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
          onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
          onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
        } as unknown as IDBTransaction;
        queueMicrotask(() => trigger(tx));
        return tx;
      };

      await expect(transactionDone(makeTx((tx) => tx.oncomplete?.(new Event("complete"))))).resolves.toBeUndefined();
      await expect(transactionDone(makeTx((tx) => {
        (tx as { error: Error }).error = new Error("disk full");
        tx.onerror?.(new Event("error"));
      }))).rejects.toThrow("disk full");
      await expect(transactionDone(makeTx((tx) => tx.onerror?.(new Event("error"))))).rejects.toThrow("IndexedDB transaction failed");
      await expect(transactionDone(makeTx((tx) => tx.onabort?.(new Event("abort"))))).rejects.toThrow("IndexedDB transaction aborted");
    });

    it("reads all records via getAll and falls back cleanly when unavailable or non-array", async () => {
      const r1 = makeRecord({ sendId: "s1", seq: 2 });
      const storeWithRows = {
        getAll: () => fakeRequest((req) => {
          (req as { result: unknown }).result = [r1];
          req.onsuccess?.(new Event("success"));
        }),
      } as unknown as IDBObjectStore;
      expect(await readAllOutboxFromStore(storeWithRows)).toEqual([r1]);

      const storeNonArray = {
        getAll: () => fakeRequest((req) => {
          (req as { result: unknown }).result = null;
          req.onsuccess?.(new Event("success"));
        }),
      } as unknown as IDBObjectStore;
      expect(await readAllOutboxFromStore(storeNonArray)).toEqual([]);

      expect(await readAllOutboxFromStore({} as IDBObjectStore)).toEqual([]);
    });

    it("reads thread records via indexed range when available and sorts by seq", async () => {
      const boundSpy = vi.fn((lower: unknown, upper: unknown) => ({ lower, upper }));
      vi.stubGlobal("IDBKeyRange", { bound: boundSpy });

      const r2 = makeRecord({ sendId: "s2", seq: 2 });
      const r1 = makeRecord({ sendId: "s1", seq: 1 });
      const idxGetAll = vi.fn((_range: unknown) => fakeRequest((req) => {
        (req as { result: OutboxRecord[] }).result = [r2, r1];
        req.onsuccess?.(new Event("success"));
      }));
      const store = {
        indexNames: { contains: (name: string) => name === OMB_PWA_OUTBOX_THREAD_INDEX },
        index: vi.fn(() => ({ getAll: idxGetAll })),
      } as unknown as IDBObjectStore;

      const rows = await readThreadOutboxFromStore(store, "owner-a", "thread-1");
      expect(boundSpy).toHaveBeenCalledWith(["owner-a", "thread-1", 0], ["owner-a", "thread-1", Number.MAX_SAFE_INTEGER]);
      expect(idxGetAll).toHaveBeenCalledTimes(1);
      expect(rows.map((r) => r.sendId)).toEqual(["s1", "s2"]);
    });

    it("falls back to full-store scan and filters by ownerKey/threadId when index or IDBKeyRange is missing", async () => {
      const matchLate = makeRecord({ sendId: "m2", seq: 5 });
      const matchEarly = makeRecord({ sendId: "m1", seq: 2 });
      const otherOwner = makeRecord({ sendId: "o1", ownerKey: "owner-b", seq: 1 });
      const otherThread = makeRecord({ sendId: "t2", threadId: "thread-2", seq: 1 });

      const makeScanStore = (withIndexWithoutGetAll: boolean) => ({
        indexNames: { contains: () => withIndexWithoutGetAll },
        index: () => ({}),
        getAll: () => fakeRequest((req) => {
          (req as { result: OutboxRecord[] }).result = [matchLate, otherOwner, otherThread, matchEarly];
          req.onsuccess?.(new Event("success"));
        }),
      }) as unknown as IDBObjectStore;

      // Without IDBKeyRange defined
      vi.stubGlobal("IDBKeyRange", undefined);
      const scannedNoRange = await readThreadOutboxFromStore(makeScanStore(false), "owner-a", "thread-1");
      expect(scannedNoRange.map((r) => r.sendId)).toEqual(["m1", "m2"]);

      // With IDBKeyRange defined but index lacks getAll
      vi.stubGlobal("IDBKeyRange", { bound: vi.fn() });
      const scannedNoIdxGetAll = await readThreadOutboxFromStore(makeScanStore(true), "owner-a", "thread-1");
      expect(scannedNoIdxGetAll.map((r) => r.sendId)).toEqual(["m1", "m2"]);
    });
  });

  describe("outboxRecordToOptimisticMessage", () => {
    it("prefers composedText over text and propagates optional fields and parentId", () => {
      const composed = outboxRecordToOptimisticMessage(
        makeRecord({
          sendId: "abc",
          text: "plain",
          composedText: "with attachment note",
          replyToId: "msg-9",
          mode: "goal",
          createdAt: 42_000,
        }),
        "parent-7",
      );
      expect(composed).toEqual({
        id: "optimistic-abc",
        role: "user",
        kind: "text",
        text: "with attachment note",
        at: 42_000,
        parentId: "parent-7",
        replyToId: "msg-9",
        sendId: "abc",
        channelMode: "goal",
        outboxRestored: true,
      });

      const plain = outboxRecordToOptimisticMessage(makeRecord({ sendId: "xyz", text: "plain only" }));
      expect(plain.text).toBe("plain only");
      expect(plain.parentId).toBeNull();
      expect(plain.id).toBe("optimistic-xyz");
      expect(plain.outboxRestored).toBe(true);
    });
  });
});
