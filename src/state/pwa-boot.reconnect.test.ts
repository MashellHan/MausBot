// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OMB_PWA_OUTBOX_LEASES_STORE, OMB_PWA_OUTBOX_STORE, makePwaOwnerKey } from "@/lib/pwa-config";
import { setActivePwaAuth } from "@/lib/pwa-transport";
import { usePwaCacheSync } from "./pwa-boot";
import { OUTBOX_LEASE_TTL_MS, createOutboxManager, defaultOutboxManager, type OutboxLeaseRecord, type OutboxRecord, type OutboxRuntimeDeps } from "./pwa-outbox";
import { initialState, type Action, type AppState, type Bot } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const OWNER = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-1");
const typedApi = (fn: (path: string, init?: RequestInit & { timeoutMs?: number }) => Promise<unknown>) =>
  fn as unknown as NonNullable<OutboxRuntimeDeps["apiRequest"]>;

function createFakeBroadcastChannelFactory() {
  type Peer = { onmessage: ((ev: MessageEvent) => void) | null; closed: boolean };
  const channels = new Map<string, Set<Peer>>(), waiters: Array<() => void> = [];
  const factory = (name: string) => {
    const group = channels.get(name) ?? channels.set(name, new Set()).get(name)!;
    let handler: ((ev: MessageEvent) => void) | null = null;
    const peer = {
      get onmessage() { return handler; },
      set onmessage(fn: ((ev: MessageEvent) => void) | null) { handler = fn; if (fn) while (waiters.length) waiters.shift()!(); },
      closed: false,
      postMessage(data: unknown) {
        if (peer.closed) return;
        for (const target of group) if (target !== peer && !target.closed) { const payload = structuredClone(data); queueMicrotask(() => { if (!target.closed) target.onmessage?.({ data: payload } as MessageEvent); }); }
      },
      close() { peer.closed = true; handler = null; group.delete(peer); },
    };
    group.add(peer);
    return peer as unknown as BroadcastChannel;
  };
  return { factory, waitForListener: () => new Promise<void>((resolve) => { waiters.push(resolve); }) };
}

function createMemoryOutboxIdb() {
  const stores = new Map<string, Map<string, unknown>>(), keyPaths = new Map<string, string | undefined>();
  const ensure = (name: string) => stores.get(name) ?? stores.set(name, new Map()).get(name)!;
  const factory = {
    open() {
      const req: Record<string, unknown> = { error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = {
        objectStoreNames: { contains: (name: string) => stores.has(name) },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => { ensure(name); keyPaths.set(name, opts?.keyPath); return { createIndex: () => ({}) } as unknown as IDBObjectStore; },
        close: () => {},
        transaction: () => {
          let aborted = false, completed = false, pending = 0, scheduled = false;
          const commit = () => {
            if (scheduled || aborted || completed || pending > 0) return;
            scheduled = true;
            Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve()).then(() => {
              scheduled = false;
              if (!aborted && !completed && pending === 0) { completed = true; (tx.oncomplete as ((ev: Event) => void) | null)?.(new Event("complete")); }
            });
          };
          const tx: Record<string, unknown> = {
            oncomplete: null, onerror: null, onabort: null,
            abort: () => { aborted = true; queueMicrotask(() => (tx.onabort as ((ev: Event) => void) | null)?.(new Event("abort"))); },
            objectStore: (name: string) => {
              const store = ensure(name), kp = keyPaths.get(name);
              const run = <T>(fn: () => T) => {
                pending += 1;
                const op: Record<string, unknown> = { error: null, onsuccess: null, onerror: null };
                queueMicrotask(() => { if (!aborted) { op.result = fn(); (op.onsuccess as ((ev: Event) => void) | null)?.(new Event("success")); } pending -= 1; commit(); });
                return op as unknown as IDBRequest<T>;
              };
              commit();
              return {
                get: (k: string) => run(() => (store.has(k) ? structuredClone(store.get(k)) : undefined)),
                getAll: () => run(() => [...store.values()].map((v) => structuredClone(v))),
                put: (v: Record<string, unknown>, k?: string) => run(() => { const key = k ?? (kp ? String(v[kp]) : ""); store.set(key, structuredClone(v)); return key; }),
                delete: (k: string) => run(() => { store.delete(k); }),
              } as unknown as IDBObjectStore;
            },
          };
          return tx as unknown as IDBTransaction;
        },
      } as unknown as IDBDatabase;
      queueMicrotask(() => { req.result = db; (req.onupgradeneeded as ((ev: IDBVersionChangeEvent) => void) | null)?.({ target: req } as unknown as IDBVersionChangeEvent); (req.onsuccess as ((ev: Event) => void) | null)?.(new Event("success")); });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
  return { factory, store: (name: string) => ensure(name) };
}

const makeBot = (id: string, threadId: string, messages: Bot["messages"] = []): Bot => ({
  id, threadId, name: id, title: "", description: "", notifications: false, color: "blue", unread: false, busy: false,
  modelSelection: { instanceId: "inst-1", model: "gpt-6" }, messages, tasks: [{ threadId, title: "Main", createdAt: 100, updatedAt: 100 }],
});

describe("PWA reconnect recovery and stale-tab lease handoff", () => {
  let root: Root | null = null, container: HTMLDivElement | null = null, restoreVisibility: (() => void) | null = null;
  const managers: Array<ReturnType<typeof createOutboxManager>> = [];
  const makeMgr = (idbFactory: IDBFactory, extra: Partial<OutboxRuntimeDeps>) => {
    const mgr = createOutboxManager({ idbFactory, locks: null, createBroadcastChannel: () => null, getOwnerKey: () => OWNER, isOnline: () => true, ...extra });
    managers.push(mgr);
    return mgr;
  };
  const srvReply = (b: { sendId: string; threadId: string; text: string }, at: number) =>
    ({ threadId: b.threadId, message: { id: `srv-${b.sendId}`, sendId: b.sendId, role: "user", kind: "text", text: b.text, at } });

  afterEach(() => {
    if (root) act(() => root!.unmount());
    container?.remove(); root = null; container = null;
    for (const mgr of managers) mgr.resetForTests();
    managers.length = 0;
    restoreVisibility?.(); restoreVisibility = null;
    defaultOutboxManager.resetForTests(); setActivePwaAuth(null);
    vi.useRealTimers(); vi.restoreAllMocks();
  });

  it("hands off expired lease from stale tab-a to tab-b without clobbering tab-b lease or duplicating sends", async () => {
    const idb = createMemoryOutboxIdb(), bc = createFakeBroadcastChannelFactory(), sent: string[] = [];
    let clock = 1_000;
    const tabAFirst = Promise.withResolvers<unknown>(), tabBSecond = Promise.withResolvers<unknown>();
    const tabA = makeMgr(idb.factory, { now: () => clock, leaseOwner: "tab-a", createBroadcastChannel: bc.factory, apiRequest: typedApi(async (_p, init) => { sent.push(`tab-a:${JSON.parse(String(init?.body ?? "{}")).sendId}`); return tabAFirst.promise; }) });
    const tabB = makeMgr(idb.factory, { now: () => clock, leaseOwner: "tab-b", createBroadcastChannel: bc.factory, apiRequest: typedApi(async (_p, init) => { const b = JSON.parse(String(init?.body ?? "{}")); sent.push(`tab-b:${b.sendId}`); if (b.sendId === "s2") await tabBSecond.promise; return srvReply(b, clock); }) });
    await tabA.enqueue({ ownerKey: OWNER, sendId: "s1", threadId: "t1", targetKind: "bot", targetId: "b1", text: "first" });
    await tabA.enqueue({ ownerKey: OWNER, sendId: "s2", threadId: "t1", targetKind: "bot", targetId: "b1", text: "second" });
    const drainA = tabA.drainThread(OWNER, "t1");
    await vi.waitFor(() => expect(sent).toEqual(["tab-a:s1"]));
    clock += OUTBOX_LEASE_TTL_MS + 100;
    const drainB = tabB.drainThread(OWNER, "t1");
    await vi.waitFor(() => expect(sent).toEqual(["tab-a:s1", "tab-b:s1", "tab-b:s2"]));
    tabAFirst.reject(new Error("suspended tab-a timeout")); await drainA;
    expect((idb.store(OMB_PWA_OUTBOX_LEASES_STORE).get(`${OWNER}::t1`) as OutboxLeaseRecord | undefined)?.leaseOwner).toBe("tab-b");
    expect(idb.store(OMB_PWA_OUTBOX_STORE).has("s1")).toBe(false);
    tabBSecond.resolve(undefined); await drainB;
    expect(idb.store(OMB_PWA_OUTBOX_STORE).size).toBe(0); expect(sent).toEqual(["tab-a:s1", "tab-b:s1", "tab-b:s2"]);
  });

  it("wakes waiting tab-b immediately via BroadcastChannel released event before TTL expires", async () => {
    const idb = createMemoryOutboxIdb(), bc = createFakeBroadcastChannelFactory(), sent: string[] = [], tabAInFlight = Promise.withResolvers<unknown>();
    let tabAOnline = true;
    const tabA = makeMgr(idb.factory, { now: () => 1_000, leaseOwner: "tab-a", createBroadcastChannel: bc.factory, isOnline: () => tabAOnline, apiRequest: typedApi(async (_p, init) => { sent.push(`tab-a:${JSON.parse(String(init?.body ?? "{}")).sendId}`); return tabAInFlight.promise; }) });
    const tabB = makeMgr(idb.factory, { now: () => 1_000, leaseOwner: "tab-b", createBroadcastChannel: bc.factory, apiRequest: typedApi(async (_p, init) => { const b = JSON.parse(String(init?.body ?? "{}")); sent.push(`tab-b:${b.sendId}`); return srvReply(b, 1_000); }) });
    await tabA.enqueue({ ownerKey: OWNER, sendId: "s1", threadId: "t1", targetKind: "bot", targetId: "b1", text: "one" });
    const drainA = tabA.drainThread(OWNER, "t1");
    await vi.waitFor(() => expect(sent).toEqual(["tab-a:s1"]));
    const listening = bc.waitForListener();
    const drainB = tabB.drainThread(OWNER, "t1", { retryFailed: true });
    await listening;
    // Failing while tab-a appears offline writes no nextRetryAt cooldown and broadcasts "released", so tab-b drains immediately.
    tabAOnline = false; tabAInFlight.reject(new Error("tab-a lost connection"));
    await Promise.all([drainA, drainB]);
    expect(sent).toEqual(["tab-a:s1", "tab-b:s1"]);
    expect(idb.store(OMB_PWA_OUTBOX_STORE).size).toBe(0);
  });

  it("recovers stale offline rows, honors nextRetryAt cooldown, and skips duplicate POST when SSE replay already delivered sendId", async () => {
    vi.useFakeTimers();
    const idb = createMemoryOutboxIdb(), posted: string[] = [], arrivedMessages: Bot["messages"] = [];
    let clock = 1_000, online = false;
    const state: AppState = { ...initialState, bots: [makeBot("b1", "t1", arrivedMessages)], selectedId: "b1" };
    const mgr = makeMgr(idb.factory, { now: () => clock, isOnline: () => online, getState: () => state, apiRequest: typedApi(async (_p, init) => { const b = JSON.parse(String(init?.body ?? "{}")); posted.push(b.sendId); return srvReply(b, clock); }) });
    const stale = await mgr.enqueue({ ownerKey: OWNER, sendId: "s-arrived", threadId: "t1", targetKind: "bot", targetId: "b1", text: "arrived via SSE" });
    idb.store(OMB_PWA_OUTBOX_STORE).set(stale.sendId, { ...stale, status: "resending" } satisfies OutboxRecord);
    await mgr.enqueue({ ownerKey: OWNER, sendId: "s-pending", threadId: "t1", targetKind: "bot", targetId: "b1", text: "still queued" });
    const cooled = await mgr.enqueue({ ownerKey: OWNER, sendId: "s-cool", threadId: "t2", targetKind: "bot", targetId: "b2", text: "cooled down" });
    idb.store(OMB_PWA_OUTBOX_STORE).set(cooled.sendId, { ...cooled, status: "failed", nextRetryAt: clock + 500 } satisfies OutboxRecord);
    await mgr.reloadFromDb(OWNER); await mgr.recoverStaleOffline();
    expect(mgr.getRecord("s-arrived")?.lastErrorCode).toBe("offline");
    expect(posted).toEqual([]);
    arrivedMessages.push({ id: "srv-arrived", sendId: "s-arrived", role: "user", kind: "text", text: "arrived via SSE", at: 1_100 });
    online = true; await mgr.handleReconnect();
    await vi.waitFor(() => expect(posted).toEqual(["s-pending"]));
    expect(mgr.getRecord("s-arrived")).toBeUndefined();
    expect(mgr.getRecord("s-cool")?.status).toBe("failed");
    clock += 600; await vi.advanceTimersByTimeAsync(600);
    await vi.waitFor(() => expect(posted).toEqual(["s-pending", "s-cool"]));
    expect(idb.store(OMB_PWA_OUTBOX_STORE).size).toBe(0);
  });

  it("drives recoverStaleOffline on offline boot and handleReconnect on visibilitychange resume via usePwaCacheSync", async () => {
    const idb = createMemoryOutboxIdb(), posted: string[] = [], actions: Action[] = [];
    let online = false, visibility: DocumentVisibilityState = "hidden";
    setActivePwaAuth({ relayUrl: "https://relay.mxhan.com", sessionId: "ses-1", deviceId: "dev-1", token: "tok", environmentId: "env-1", ownerKey: OWNER, serverName: "Mac mini", scopes: ["client"], pairedAt: 100 });
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
    const prevVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    restoreVisibility = () => { if (prevVisibility) Object.defineProperty(document, "visibilityState", prevVisibility); else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState; };
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    defaultOutboxManager.resetForTests({ idbFactory: idb.factory, locks: null, createBroadcastChannel: () => null, getOwnerKey: () => OWNER, isOnline: () => online, apiRequest: typedApi(async (_p, init) => { const b = JSON.parse(String(init?.body ?? "{}")); posted.push(b.sendId); return srvReply(b, 500); }) });
    const rec = await defaultOutboxManager.enqueue({ ownerKey: OWNER, sendId: "s-resume", threadId: "t1", targetKind: "bot", targetId: "b1", text: "resume send" });
    idb.store(OMB_PWA_OUTBOX_STORE).set(rec.sendId, { ...rec, status: "sending" } satisfies OutboxRecord);
    const state: AppState = { ...initialState, hydrated: true, cachedHydrated: true, connected: false, bots: [makeBot("b1", "t1")], selectedId: "b1" };
    function Probe() { usePwaCacheSync(state, (a) => actions.push(a), () => state); return null; }
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    act(() => root!.render(createElement(Probe)));
    await vi.waitFor(() => expect(defaultOutboxManager.getRecord("s-resume")?.lastErrorCode).toBe("offline"));
    expect(actions.some((a) => a.type === "pwaOutboxOverlay")).toBe(true); expect(posted).toEqual([]);
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 15)); expect(posted).toEqual([]);
    online = true; visibility = "visible"; document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(posted).toEqual(["s-resume"]));
    await vi.waitFor(() => expect(idb.store(OMB_PWA_OUTBOX_STORE).size).toBe(0)); expect(actions.some((a) => a.type === "messageAdded")).toBe(true);
  });
});
