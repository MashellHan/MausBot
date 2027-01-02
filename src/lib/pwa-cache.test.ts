import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, ConfigStatus, Group, Message } from "@/state/store";
import {
  makePwaOwnerKey,
  OMB_PWA_DB_NAME,
  OMB_PWA_DB_VERSION,
  OMB_PWA_DPOP_STORE,
  openPwaDb,
} from "./pwa-config";
import {
  clearAllPwaLastPlacesSync,
  clearPwaSnapshotCachePreservingAuth,
  deletePwaOwnerCache,
  forgetDeletedPwaBot,
  patchPwaPrefs,
  preloadPwaBootCache,
  PWA_SNAPSHOT_MESSAGE_LIMIT,
  PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT,
  PWA_SNAPSHOT_TASK_LIMIT,
  readPwaLastPlaceSync,
  readPwaPrefs,
  readPwaSnapshot,
  rememberPwaLastPlace,
  resetPwaCacheForTests,
  resolvePwaLaunchPlace,
  resolvePwaLaunchSelection,
  togglePinnedPwaBot,
  trimBotForSnapshot,
  trimGroupForSnapshot,
  writePwaLastPlaceSync,
  writePwaPrefs,
  writePwaSnapshot,
} from "./pwa-cache";
import {
  SW_RELOAD_COOLDOWN_MS,
  canTriggerSwControllerReload,
  registerPwaServiceWorker,
  resetPwaSwForTests,
  shouldRegisterPwaServiceWorker,
} from "./pwa-sw";
import { setActivePwaAuth } from "./pwa-transport";

function createFakeIdbFactory(): IDBFactory {
  const stores = new Map<string, Map<string, unknown>>();
  const ensureStore = (name: string) => {
    let map = stores.get(name);
    if (!map) {
      map = new Map();
      stores.set(name, map);
    }
    return map;
  };
  return {
    open(_name: string) {
      const openReq: {
        result?: IDBDatabase;
        error?: DOMException | null;
        onupgradeneeded: ((ev: IDBVersionChangeEvent) => void) | null;
        onsuccess: ((ev: Event) => void) | null;
        onerror: ((ev: Event) => void) | null;
      } = { onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = {
        objectStoreNames: { contains: (name: string) => stores.has(name) },
        createObjectStore: (name: string) => {
          ensureStore(name);
          return { createIndex: () => ({}) } as unknown as IDBObjectStore;
        },
        close: () => {},
        transaction: (storeNames: string | string[]) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
            onabort: null as ((ev: Event) => void) | null,
            objectStore: (name: string) => {
              if (!names.includes(name)) throw new Error(`Missing store ${name}`);
              const store = ensureStore(name);
              return {
                getAll: () => {
                  const req = {
                    result: undefined as unknown,
                    error: null as DOMException | null,
                    onsuccess: null as ((ev: Event) => void) | null,
                    onerror: null as ((ev: Event) => void) | null,
                  };
                  queueMicrotask(() => {
                    req.result = [...store.values()];
                    req.onsuccess?.(new Event("success"));
                  });
                  return req as unknown as IDBRequest;
                },
                get: (key: string) => {
                  const req = {
                    result: undefined as unknown,
                    error: null as DOMException | null,
                    onsuccess: null as ((ev: Event) => void) | null,
                    onerror: null as ((ev: Event) => void) | null,
                  };
                  queueMicrotask(() => {
                    req.result = store.get(key);
                    req.onsuccess?.(new Event("success"));
                  });
                  return req as unknown as IDBRequest;
                },
                put: (value: unknown, key: string) => {
                  const req = {
                    result: key,
                    error: null as DOMException | null,
                    onsuccess: null as ((ev: Event) => void) | null,
                    onerror: null as ((ev: Event) => void) | null,
                  };
                  queueMicrotask(() => {
                    store.set(key, structuredClone(value));
                    req.onsuccess?.(new Event("success"));
                    tx.oncomplete?.(new Event("complete"));
                  });
                  return req as unknown as IDBRequest;
                },
                delete: (key: string) => {
                  const req = {
                    result: undefined,
                    error: null as DOMException | null,
                    onsuccess: null as ((ev: Event) => void) | null,
                    onerror: null as ((ev: Event) => void) | null,
                  };
                  queueMicrotask(() => {
                    store.delete(key);
                    req.onsuccess?.(new Event("success"));
                    tx.oncomplete?.(new Event("complete"));
                  });
                  return req as unknown as IDBRequest;
                },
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
}

function makeMessage(index: number): Message {
  return { id: `m-${index}`, role: "user", kind: "text", text: `msg ${index}`, at: 1_000 + index };
}

function makeBot(id: string, messageCount = 2): Bot {
  return {
    id,
    threadId: `thread-${id}`,
    name: id,
    title: "",
    description: "",
    notifications: false,
    color: "blue",
    unread: false,
    busy: true,
    turnStartedAt: 1234,
    waitingForTeammates: true,
    awaitingThreadSnapshot: true,
    switchingTo: "other-thread",
    modelSelection: { instanceId: "inst-1", model: "gpt-6" },
    messages: Array.from({ length: messageCount }, (_, i) => makeMessage(i)),
    tasks: [{ threadId: `thread-${id}`, title: "Main", createdAt: 10, updatedAt: 10, busy: true, turnStartedAt: 1234, waitingForTeammates: true }],
  };
}

function makeGroup(id: string, messageCount = 2): Group {
  return {
    id,
    threadId: `group-thread-${id}`,
    name: id,
    memberIds: ["accounting"],
    defaultResponder: { kind: "everyone" },
    bulletin: "",
    createdAt: 10,
    unread: false,
    busyBotId: "accounting",
    turnStartedAt: 1234,
    messages: Array.from({ length: messageCount }, (_, i) => makeMessage(i)),
  };
}

describe("pwa-cache", () => {
  afterEach(() => {
    setActivePwaAuth(null);
    resetPwaCacheForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("partitions snapshot and prefs strictly by ownerKey so a re-paired session never sees prior data", async () => {
    const idb = createFakeIdbFactory();
    const ownerA = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-a");
    const ownerB = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-b");

    await writePwaPrefs({
      ownerKey: ownerA,
      pinnedBotId: "accounting",
      openPinnedOnLaunch: true,
      lastBotId: "accounting",
      lastThreadId: "thread-accounting",
      updatedAt: 100,
    }, idb);
    await writePwaSnapshot({
      ownerKey: ownerA,
      savedAt: 200,
      bots: [makeBot("accounting", 75)],
      groups: [makeGroup("room-1", 60)],
      sections: ["Finance"],
      config: { setup: false } as unknown as ConfigStatus,
    }, idb);

    expect(await readPwaSnapshot(ownerB, idb)).toBeNull();
    expect(await readPwaPrefs(ownerB, idb)).toBeNull();
    expect(await preloadPwaBootCache({ ownerKey: ownerB, defaultBotId: "general" }, { idb })).toBeNull();

    const snapA = await readPwaSnapshot(ownerA, idb);
    expect(snapA).not.toBeNull();
    expect(snapA!.bots[0]!.messages).toHaveLength(PWA_SNAPSHOT_MESSAGE_LIMIT);
    expect(snapA!.bots[0]!.messages[0]!.id).toBe(`m-${75 - PWA_SNAPSHOT_MESSAGE_LIMIT}`);
    expect(snapA!.bots[0]!.hasMore).toBe(true);
    expect(snapA!.bots[0]!.busy).toBe(false);
    expect(snapA!.bots[0]!.awaitingThreadSnapshot).toBeUndefined();
    expect(snapA!.groups[0]!.messages).toHaveLength(PWA_SNAPSHOT_MESSAGE_LIMIT);
    expect(snapA!.groups[0]!.hasMore).toBe(true);
    expect(snapA!.groups[0]!.busyBotId).toBeNull();

    await deletePwaOwnerCache(ownerB, idb);
    expect(await readPwaSnapshot(ownerA, idb)).not.toBeNull();
    await deletePwaOwnerCache(ownerA, idb);
    expect(await readPwaSnapshot(ownerA, idb)).toBeNull();
    expect(await readPwaPrefs(ownerA, idb)).toBeNull();
  });

  it("resets transient running flags and strips optimistic rows when trimming bots and groups", () => {
    const botWithOptimistic = {
      ...makeBot("b1", 10),
      tasks: [
        { threadId: "thread-b1", title: "Main", createdAt: 10, updatedAt: 10, busy: true, turnStartedAt: 1234, waitingForTeammates: true },
        { threadId: "routine-done", title: "Routine done", createdAt: 11, updatedAt: 11, routineRunId: "run-1", busy: false },
        { threadId: "routine-live", title: "Routine live", createdAt: 12, updatedAt: 12, routineRunId: "run-2", busy: true },
      ],
      messages: [
        ...makeBot("b1", 10).messages,
        { id: "optimistic-pending-1", role: "user" as const, kind: "text" as const, text: "queued", at: 9_999, sendId: "pending-1" },
      ],
    };
    const trimmedBot = trimBotForSnapshot(botWithOptimistic, 5);
    expect(trimmedBot.messages).toHaveLength(5);
    expect(trimmedBot.messages.some((m) => m.id.startsWith("optimistic-"))).toBe(false);
    expect(trimmedBot.hasMore).toBe(true);
    expect(trimmedBot.busy).toBe(false);
    expect(trimmedBot.turnStartedAt).toBeNull();
    expect(trimmedBot.waitingForTeammates).toBe(false);
    expect(trimmedBot.tasks?.[0]?.busy).toBe(false);
    expect(trimmedBot.tasks?.map((task) => task.threadId)).toEqual(["thread-b1", "routine-live"]);

    const groupWithOptimistic = {
      ...makeGroup("g1", 3),
      messages: [
        ...makeGroup("g1", 3).messages,
        { id: "optimistic-pending-2", role: "user" as const, kind: "text" as const, text: "queued", at: 9_999, sendId: "pending-2" },
      ],
    };
    const trimmedGroup = trimGroupForSnapshot(groupWithOptimistic, 5);
    expect(trimmedGroup.messages).toHaveLength(3);
    expect(trimmedGroup.messages.some((m) => m.id.startsWith("optimistic-"))).toBe(false);
    expect(trimmedGroup.hasMore).toBe(false);
    expect(trimmedGroup.busyBotId).toBeNull();
  });

  it("applies selection precedence: ?bot= -> lastPlace/lastBotId (not locked by pinnedBotId) -> defaultBotId -> first", () => {
    const bots = [
      makeBot("general"),
      { ...makeBot("accounting"), tasks: [{ threadId: "thread-accounting", title: "Main", createdAt: 1, updatedAt: 1 }, { threadId: "t-acc-2", title: "Tax", createdAt: 2, updatedAt: 2 }] },
      makeBot("ops"),
    ];
    const groups = [makeGroup("finance-room")];

    expect(resolvePwaLaunchSelection({
      queryBotId: "ops",
      prefs: { ownerKey: "k", pinnedBotId: "accounting", openPinnedOnLaunch: true, lastBotId: "general", updatedAt: 1 },
      defaultBotId: "general",
      bots,
      groups,
    })).toEqual({ selectedId: "ops", source: "query" });

    // Historical pinnedBotId must not override the user's last visited conversation.
    expect(resolvePwaLaunchSelection({
      queryBotId: "missing",
      prefs: { ownerKey: "k", pinnedBotId: "accounting", openPinnedOnLaunch: true, lastBotId: "general", updatedAt: 1 },
      defaultBotId: "general",
      bots,
      groups,
    })).toEqual({ selectedId: "general", source: "last" });

    expect(resolvePwaLaunchSelection({
      prefs: { ownerKey: "k", pinnedBotId: "accounting", openPinnedOnLaunch: false, lastBotId: "accounting", lastThreadId: "t-acc-2", updatedAt: 1 },
      defaultBotId: "general",
      bots,
      groups,
    })).toEqual({ selectedId: "accounting", threadId: "t-acc-2", source: "last" });

    expect(resolvePwaLaunchSelection({
      prefs: {
        ownerKey: "k",
        pinnedBotId: "accounting",
        openPinnedOnLaunch: true,
        lastBotId: "general",
        lastPlace: { kind: "chat", selectedId: "finance-room", threadId: "group-thread-finance-room" },
        updatedAt: 2,
      },
      defaultBotId: "general",
      bots,
      groups,
    })).toEqual({ selectedId: "finance-room", threadId: "group-thread-finance-room", source: "last" });

    expect(resolvePwaLaunchSelection({
      prefs: null,
      defaultBotId: "ops",
      bots,
      groups,
    })).toEqual({ selectedId: "ops", source: "default" });

    expect(resolvePwaLaunchSelection({
      prefs: null,
      bots,
      groups,
    })).toEqual({ selectedId: "general", source: "first" });
  });

  it("toggles pinned bot via 1-tap togglePinnedPwaBot", async () => {
    const idb = createFakeIdbFactory();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-pin");
    await patchPwaPrefs(ownerKey, { lastBotId: "general" }, idb);

    const pinned = await togglePinnedPwaBot("accounting", ownerKey, idb);
    expect(pinned?.pinnedBotId).toBe("accounting");
    expect(pinned?.openPinnedOnLaunch).toBe(true);

    const unpinned = await togglePinnedPwaBot("accounting", ownerKey, idb);
    expect(unpinned?.pinnedBotId).toBeUndefined();
  });

  it("merges newer localStorage lastPlace mirror over older IndexedDB prefs and keeps owners isolated", async () => {
    const lsStore = new Map<string, string>();
    const fakeStorage = {
      get length() { return lsStore.size; },
      key: (i: number) => [...lsStore.keys()][i] ?? null,
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v); },
      removeItem: (k: string) => { lsStore.delete(k); },
    };
    vi.stubGlobal("localStorage", fakeStorage);

    const idb = createFakeIdbFactory();
    const ownerA = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-mirror-a");
    const ownerB = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-mirror-b");

    await writePwaPrefs({
      ownerKey: ownerA,
      pinnedBotId: "accounting",
      openPinnedOnLaunch: true,
      lastBotId: "general",
      lastPlace: { kind: "chat", selectedId: "general", threadId: "thread-general" },
      updatedAt: 100,
    }, idb);
    await writePwaSnapshot({
      ownerKey: ownerA,
      savedAt: 100,
      bots: [makeBot("general"), makeBot("accounting")],
      groups: [],
      sections: [],
      config: null,
    }, idb);

    // Simulate iOS swipe-kill where sync localStorage mirror wrote newer place (mini-apps) than IDB.
    writePwaLastPlaceSync(ownerA, { kind: "mini-apps", appId: "tracker" }, 500);
    writePwaLastPlaceSync(ownerB, { kind: "profile" }, 600);
    expect(readPwaLastPlaceSync(ownerA)?.place).toEqual({ kind: "mini-apps", appId: "tracker" });
    expect(readPwaLastPlaceSync(ownerB)?.place).toEqual({ kind: "profile" });

    // preloadPwaBootCache merges mirror when default IDB is used; custom idb still preserves IDB lastPlace.
    const bootWithIdb = await preloadPwaBootCache({ ownerKey: ownerA, defaultBotId: "general" }, { idb });
    expect(bootWithIdb?.prefs?.lastPlace).toEqual({ kind: "chat", selectedId: "general", threadId: "thread-general" });

    // rememberPwaLastPlace updates IDB + activePrefs immediately.
    rememberPwaLastPlace(ownerA, { kind: "notifications" }, { idbFactory: idb, now: () => 900 });
    await new Promise((r) => setTimeout(r, 10));
    const storedAfter = await readPwaPrefs(ownerA, idb);
    expect(storedAfter?.lastPlace).toEqual({ kind: "notifications" });

    // Resolve deep-link vs lastPlace vs fallback.
    expect(resolvePwaLaunchPlace({
      hasDeepLink: true,
      lastPlace: { kind: "notifications" },
      lastBotId: "accounting",
      bots: [makeBot("general"), makeBot("accounting")],
      groups: [],
      phoneLayout: true,
    })).toEqual({ kind: "chat", selectedId: "accounting", source: "last" });

    clearAllPwaLastPlacesSync();
    expect(readPwaLastPlaceSync(ownerA)).toBeNull();
    expect(readPwaLastPlaceSync(ownerB)).toBeNull();
  });

  it("reconciles a newer localStorage lastPlace mirror back into IndexedDB on boot so IDB never stays stale", async () => {
    const lsStore = new Map<string, string>();
    const fakeStorage = {
      get length() { return lsStore.size; },
      key: (i: number) => [...lsStore.keys()][i] ?? null,
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, v); },
      removeItem: (k: string) => { lsStore.delete(k); },
    };
    const idb = createFakeIdbFactory();
    vi.stubGlobal("localStorage", fakeStorage);
    vi.stubGlobal("indexedDB", idb);

    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-1", "ses-reconcile");
    setActivePwaAuth({
      ownerKey,
      relayUrl: "https://relay.mxhan.com",
      token: "tok",
      deviceId: "d1",
      environmentId: "env-1",
      sessionId: "ses-reconcile",
      serverName: "Mac",
      scopes: ["client"],
      defaultBotId: "general",
      pairedAt: 1,
    });

    // Seed older chat place in IDB, then simulate iOS swipe-kill where only localStorage mirror updated to mini-apps.
    await writePwaPrefs({
      ownerKey,
      openPinnedOnLaunch: false,
      lastBotId: "general",
      lastThreadId: "thread-general",
      lastPlace: { kind: "chat", selectedId: "general", threadId: "thread-general" },
      updatedAt: 100,
    }, idb);
    await writePwaSnapshot({
      ownerKey,
      savedAt: 100,
      bots: [makeBot("general")],
      groups: [],
      sections: [],
      config: null,
    }, idb);

    writePwaLastPlaceSync(ownerKey, { kind: "mini-apps", appId: "tracker" }, 500);

    // Cold boot reads default indexedDB + localStorage mirror, and writes the newer mirror back into IDB.
    const boot = await preloadPwaBootCache({ ownerKey, defaultBotId: "general" });
    expect(boot?.prefs?.lastPlace).toEqual({ kind: "mini-apps", appId: "tracker" });
    await new Promise((r) => setTimeout(r, 20));

    // Even if localStorage is later cleared, IDB now holds the reconciled mini-apps place (not the stale chat place).
    lsStore.clear();
    const idbRecord = await readPwaPrefs(ownerKey, idb);
    expect(idbRecord?.lastPlace).toEqual({ kind: "mini-apps", appId: "tracker" });
    expect(idbRecord?.updatedAt).toBe(500);

    // Calling rememberPwaLastPlace after a syncOnly write still flushes to IDB even if activePrefs already matches.
    rememberPwaLastPlace(ownerKey, { kind: "profile" }, { now: () => 700, syncOnly: true });
    rememberPwaLastPlace(ownerKey, { kind: "profile" }, { now: () => 701 });
    await new Promise((r) => setTimeout(r, 20));
    lsStore.clear();
    expect((await readPwaPrefs(ownerKey, idb))?.lastPlace).toEqual({ kind: "profile" });
  });

  it("registers service worker only on HTTPS production web origins", async () => {
    const register = vi.fn().mockResolvedValue({ scope: "/" });
    expect(shouldRegisterPwaServiceWorker({ protocol: "https:", isDev: false, isElectron: false, serviceWorker: { register } })).toBe(true);
    expect(shouldRegisterPwaServiceWorker({ protocol: "http:", isDev: false, isElectron: false, serviceWorker: { register } })).toBe(false);
    expect(shouldRegisterPwaServiceWorker({ protocol: "https:", isDev: true, isElectron: false, serviceWorker: { register } })).toBe(false);
    expect(shouldRegisterPwaServiceWorker({ protocol: "https:", isDev: false, isElectron: true, serviceWorker: { register } })).toBe(false);

    await registerPwaServiceWorker({ protocol: "https:", isDev: false, isElectron: false, serviceWorker: { register } });
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" });

    // Does not attach a controllerchange auto-reload listener (avoids iOS standalone WebKit reload traps).
    const addEventListener = vi.fn();
    const sharedSw = { register: vi.fn().mockResolvedValue({ scope: "/" }), addEventListener, controller: {} as ServiceWorker };
    await registerPwaServiceWorker({ protocol: "https:", isDev: false, isElectron: false, serviceWorker: sharedSw });
    await registerPwaServiceWorker({ protocol: "https:", isDev: false, isElectron: false, serviceWorker: sharedSw });
    expect(addEventListener).not.toHaveBeenCalled();

    // Promotes a waiting worker via SKIP_WAITING on registration and when returning to visible,
    // without attaching a controllerchange auto-reload listener or forcing location.reload().
    const waitingPostMessage = vi.fn();
    const update = vi.fn().mockResolvedValue(undefined);
    const visListeners: Array<() => void> = [];
    const docTarget = {
      visibilityState: "hidden" as DocumentVisibilityState,
      addEventListener: (_type: string, cb: () => void) => { visListeners.push(cb); },
      removeEventListener: vi.fn(),
    };
    const regListeners = new Map<string, () => void>();
    const waitingReg = {
      scope: "/",
      waiting: { postMessage: waitingPostMessage } as unknown as ServiceWorker,
      installing: null,
      update,
      addEventListener: (type: string, cb: () => void) => { regListeners.set(type, cb); },
    };
    let clock = 100_000;
    const swWithWaiting = {
      register: vi.fn().mockResolvedValue(waitingReg),
      addEventListener: vi.fn(),
      controller: {} as ServiceWorker,
    };
    await registerPwaServiceWorker({
      protocol: "https:",
      isDev: false,
      isElectron: false,
      serviceWorker: swWithWaiting,
      documentTarget: docTarget,
      now: () => clock,
    });
    expect(swWithWaiting.addEventListener).not.toHaveBeenCalled();
    expect(waitingPostMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(update).toHaveBeenCalledTimes(1);

    // Returning to visible promotes waiting SW again and throttles update() to once per minute.
    docTarget.visibilityState = "visible";
    clock += 10_000;
    for (const cb of visListeners) cb();
    expect(waitingPostMessage).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);

    clock += 60_000;
    for (const cb of visListeners) cb();
    expect(waitingPostMessage).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenCalledTimes(2);

    // Cooldown prevents controllerchange auto-reload loops within SW_RELOAD_COOLDOWN_MS.
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    expect(canTriggerSwControllerReload({ now: 100_000, storage })).toBe(true);
    expect(canTriggerSwControllerReload({ now: 100_000 + SW_RELOAD_COOLDOWN_MS - 1, storage })).toBe(false);
    expect(canTriggerSwControllerReload({ now: 100_000 + SW_RELOAD_COOLDOWN_MS, storage })).toBe(true);

    // Boot-mount guard: refuses to register or send SKIP_WAITING while boot is still loading dynamic chunks.
    const unmountedRegister = vi.fn().mockResolvedValue(waitingReg);
    expect(shouldRegisterPwaServiceWorker({
      protocol: "https:",
      isDev: false,
      isElectron: false,
      bootMounted: false,
      serviceWorker: { register: unmountedRegister },
    })).toBe(false);
    expect(await registerPwaServiceWorker({
      protocol: "https:",
      isDev: false,
      isElectron: false,
      bootMounted: false,
      serviceWorker: { register: unmountedRegister },
    })).toBeNull();
    expect(unmountedRegister).not.toHaveBeenCalled();

    resetPwaSwForTests();
  });

  it("keeps public/sw.js scoped to static shell caches without touching /api/* or IndexedDB", async () => {
    const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    expect(sw).toContain('pathname.startsWith("/api/")');
    expect(sw).toContain("omb-pwa-shell-");
    expect(sw).not.toContain("indexedDB");
    expect(sw).not.toContain("deleteDatabase");
    expect(OMB_PWA_DB_NAME).toBe("omb-pwa-v1");
    expect(OMB_PWA_DB_VERSION).toBe(4);
    const db = await openPwaDb(createFakeIdbFactory());
    expect(db?.objectStoreNames.contains(OMB_PWA_DPOP_STORE)).toBe(true);
    db?.close();
  });

  it("never caches or serves redirected responses for navigation or HTML fallbacks for /assets/*", async () => {
    const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    const listeners = new Map<string, (event: any) => void>();
    const cacheEntries = new Map<string, Map<string, Response>>();
    const ensureCache = (name: string) => {
      let store = cacheEntries.get(name);
      if (!store) {
        store = new Map();
        cacheEntries.set(name, store);
      }
      return {
        put: async (req: string | Request, res: Response) => {
          const key = typeof req === "string" ? req : new URL(req.url).pathname;
          store!.set(key, res);
        },
        match: async (req: string | Request) => {
          const key = typeof req === "string" ? req : new URL(req.url).pathname;
          return store!.get(key);
        },
        delete: async (req: string | Request) => {
          const key = typeof req === "string" ? req : new URL(req.url).pathname;
          return store!.delete(key);
        },
      };
    };
    cacheEntries.set("omb-pwa-shell-v29", new Map([["/index.html", new Response("stale")]]));

    const mockFetch = vi.fn(async (input: string | Request) => {
      const path = typeof input === "string" ? input : new URL(input.url).pathname;
      const headers: Record<string, string> = { "content-type": "text/html" };
      if (path === "/mini-app-frame.html" || path === "/mini-app-frame") {
        headers["content-security-policy"] = "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'";
        headers["x-frame-options"] = "SAMEORIGIN";
      }
      const res = new Response(`<html>${path}</html>`, { status: 200, headers });
      Object.defineProperty(res, "type", { value: "basic" });
      Object.defineProperty(res, "redirected", { value: path !== "/boot-theme.js" && path !== "/manifest.webmanifest" && path !== "/app-icon.svg" && path !== "/app-icon-192.png" && path !== "/app-icon-512.png" && path !== "/apple-touch-icon.png" && path !== "/" && path !== "/mini-app-frame" && path !== "/mini-app-frame.html" && !path.startsWith("/assets/") });
      return res;
    });

    const postMessage = vi.fn();
    const navigate = vi.fn(async () => null);
    const swGlobal = {
      location: { origin: "https://mausbot.mxhan.com" },
      skipWaiting: vi.fn(async () => {}),
      clients: {
        claim: vi.fn(async () => {}),
        matchAll: vi.fn(async () => [{ url: "https://mausbot.mxhan.com/", postMessage, navigate }]),
      },
      caches: {
        open: async (name: string) => ensureCache(name),
        keys: async () => Array.from(cacheEntries.keys()),
        delete: async (name: string) => cacheEntries.delete(name),
      },
      fetch: mockFetch,
      Response,
      Headers,
      URL,
      addEventListener: (type: string, handler: (event: any) => void) => {
        listeners.set(type, handler);
      },
    };

    new Function("self", "caches", "fetch", "Response", "Headers", "URL", sw)(
      swGlobal,
      swGlobal.caches,
      swGlobal.fetch,
      Response,
      Headers,
      URL,
    );

    const installPromises: Promise<unknown>[] = [];
    listeners.get("install")!({ waitUntil: (p: Promise<unknown>) => installPromises.push(p) });
    await Promise.all(installPromises);

    const precachedPaths = mockFetch.mock.calls.map((call) => String(call[0]));
    expect(precachedPaths).toContain("/");
    expect(precachedPaths).toContain("/mini-app-frame");
    expect(precachedPaths).not.toContain("/mini-app-frame.html");
    expect(precachedPaths).not.toContain("/index.html");
    expect(cacheEntries.has("omb-pwa-shell-v39")).toBe(true);
    expect(swGlobal.skipWaiting).not.toHaveBeenCalled();

    const activatePromises: Promise<unknown>[] = [];
    listeners.get("activate")!({ waitUntil: (p: Promise<unknown>) => activatePromises.push(p) });
    await Promise.all(activatePromises);
    expect(cacheEntries.has("omb-pwa-shell-v29")).toBe(false);
    expect(swGlobal.clients.claim).not.toHaveBeenCalled();

    // Online navigation serves fresh HTML within timeout (never stale cached "/") and strips `.redirected`.
    const poisoned = new Response("<html>poisoned</html>", { status: 200 });
    Object.defineProperty(poisoned, "redirected", { value: true });
    cacheEntries.get("omb-pwa-shell-v39")!.set("/", poisoned);

    let navResponsePromise!: Promise<Response>;
    const bgPromises: Promise<unknown>[] = [];
    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: "https://mausbot.mxhan.com/" },
      respondWith: (p: Promise<Response>) => { navResponsePromise = p; },
      waitUntil: (p: Promise<unknown>) => { bgPromises.push(p); },
    });
    const navResponse = await navResponsePromise;
    expect(navResponse.redirected).toBe(false);
    expect(await navResponse.text()).toBe("<html>/</html>");
    await Promise.all(bgPromises);

    // Offline navigation falls back to cached "/" and still strips `.redirected`.
    cacheEntries.get("omb-pwa-shell-v39")!.set("/", poisoned);
    mockFetch.mockRejectedValueOnce(new Error("offline"));
    let offlineNavPromise!: Promise<Response>;
    const offlineBg: Promise<unknown>[] = [];
    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: "https://mausbot.mxhan.com/" },
      respondWith: (p: Promise<Response>) => { offlineNavPromise = p; },
      waitUntil: (p: Promise<unknown>) => { offlineBg.push(p); },
    });
    const offlineNav = await offlineNavPromise;
    expect(offlineNav.redirected).toBe(false);
    expect(await offlineNav.text()).toBe("<html>poisoned</html>");
    await Promise.all(offlineBg);

    // /assets/*.js modules bypass SW interception completely so WebKit never tees response.clone() into CacheStorage.
    let jsAssetHandled = false;
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: "https://mausbot.mxhan.com/assets/App-stale.js" },
      respondWith: () => { jsAssetHandled = true; },
      waitUntil: () => {},
    });
    expect(jsAssetHandled).toBe(false);

    // SPA HTML fallback for a stale non-JS /assets/* request (e.g. font) still returns 404, clears cached "/", and notifies clients.
    let staleAssetPromise!: Promise<Response>;
    const staleWait: Promise<unknown>[] = [];
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: "https://mausbot.mxhan.com/assets/font-stale.woff2" },
      respondWith: (p: Promise<Response>) => { staleAssetPromise = p; },
      waitUntil: (p: Promise<unknown>) => { staleWait.push(p); },
    });
    const staleAsset = await staleAssetPromise;
    await Promise.all(staleWait);
    expect(staleAsset.status).toBe(404);
    expect(cacheEntries.get("omb-pwa-shell-v39")!.has("/assets/font-stale.woff2")).toBe(false);
    expect(cacheEntries.get("omb-pwa-shell-v39")!.has("/")).toBe(false);
    expect(postMessage).toHaveBeenCalledWith({ type: "omb:stale-asset-reload" });
    expect(navigate).not.toHaveBeenCalled();

    // Cold cache redirected navigation (e.g. /legacy/) must also resolve with redirected === false.
    cacheEntries.get("omb-pwa-shell-v39")!.delete("/");
    let coldNavPromise!: Promise<Response>;
    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: "https://mausbot.mxhan.com/legacy/" },
      respondWith: (p: Promise<Response>) => { coldNavPromise = p; },
      waitUntil: () => {},
    });
    const coldNav = await coldNavPromise;
    expect(coldNav.redirected).toBe(false);
    expect(await coldNav.text()).toBe("<html>/legacy/</html>");

    // Non-HTML navigation response must not overwrite cached "/", and uppercase /API/ paths are bypassed by isApiOrDynamicPath.
    cacheEntries.get("omb-pwa-shell-v39")!.delete("/");
    const nonHtmlRes = new Response("{\"not\":\"html\"}", { status: 200, headers: { "content-type": "application/json" } });
    Object.defineProperty(nonHtmlRes, "type", { value: "basic" });
    Object.defineProperty(nonHtmlRes, "redirected", { value: false });
    mockFetch.mockResolvedValueOnce(nonHtmlRes);
    let nonHtmlNavPromise!: Promise<Response>;
    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: "https://mausbot.mxhan.com/non-html" },
      respondWith: (p: Promise<Response>) => { nonHtmlNavPromise = p; },
      waitUntil: () => {},
    });
    const nonHtmlNav = await nonHtmlNavPromise;
    expect(await nonHtmlNav.text()).toBe("{\"not\":\"html\"}");
    expect(cacheEntries.get("omb-pwa-shell-v39")!.has("/")).toBe(false);

    let apiHandled = false;
    listeners.get("fetch")!({
      request: { method: "GET", mode: "cors", url: "https://mausbot.mxhan.com/API/bots" },
      respondWith: () => { apiHandled = true; },
      waitUntil: () => {},
    });
    expect(apiHandled).toBe(false);

    // /mini-app-frame and /mini-app-frame.html use a dedicated cache key and must never fall back to cached '/'.
    cacheEntries.get("omb-pwa-shell-v39")!.set("/", new Response("<html>root-spa</html>", { status: 200, headers: { "content-type": "text/html" } }));
    for (const framePath of ["/mini-app-frame", "/mini-app-frame.html"]) {
      let framePromise!: Promise<Response>;
      const frameBg: Promise<unknown>[] = [];
      listeners.get("fetch")!({
        request: { method: "GET", mode: "navigate", url: `https://mausbot.mxhan.com${framePath}` },
        respondWith: (p: Promise<Response>) => { framePromise = p; },
        waitUntil: (p: Promise<unknown>) => { frameBg.push(p); },
      });
      const frameRes = await framePromise;
      await Promise.all(frameBg);
      expect(await frameRes.text(), framePath).toBe("<html>/mini-app-frame</html>");
    }
  });

  it("handles Web Push events, replaces activity tags in place, syncs app badge, deep-links clicks, and notifies on subscription change", async () => {
    const sw = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
    const listeners = new Map<string, (event: any) => void>();
    const showNotification = vi.fn(async () => {});
    const priorClose = vi.fn();
    const getNotifications = vi.fn(async ({ tag }: { tag?: string }) =>
      tag === "omb:activity:thread-9" ? [{ tag, close: priorClose }] : [],
    );
    const subscribe = vi.fn(async () => ({
      endpoint: "https://push.example/new",
      toJSON: () => ({ endpoint: "https://push.example/new", keys: { p256dh: "p256-new", auth: "auth-new" } }),
    }));
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    const focus = vi.fn(async () => {});
    const postMessage = vi.fn();
    const openWindow = vi.fn(async () => null);
    let currentClients: Array<{ url: string; focused?: boolean; visibilityState?: string; focus?: () => Promise<unknown>; postMessage?: (msg: unknown) => void }> = [
      { url: "https://mausbot.mxhan.com/?bot=scout", focused: true, visibilityState: "visible", focus, postMessage },
    ];

    const swGlobal = {
      location: { origin: "https://mausbot.mxhan.com" },
      navigator: { setAppBadge, clearAppBadge },
      registration: {
        getNotifications,
        showNotification,
        pushManager: { subscribe },
      },
      clients: {
        claim: vi.fn(async () => {}),
        matchAll: vi.fn(async () => currentClients),
        openWindow,
      },
      caches: {
        open: vi.fn(),
        keys: vi.fn(async () => []),
        delete: vi.fn(async () => true),
      },
      fetch: vi.fn(),
      Response,
      Headers,
      URL,
      addEventListener: (type: string, handler: (event: any) => void) => {
        listeners.set(type, handler);
      },
    };

    new Function("self", "caches", "fetch", "Response", "Headers", "URL", sw)(
      swGlobal,
      swGlobal.caches,
      swGlobal.fetch,
      Response,
      Headers,
      URL,
    );

    const pushPromises: Promise<unknown>[] = [];
    listeners.get("push")!({
      data: {
        json: () => ({
          version: 1,
          id: "act-1",
          kind: "activity",
          title: "Scout is working",
          body: "Running checks",
          tag: "omb:activity:thread-9",
          botId: "scout",
          threadId: "thread-9",
          unreadCount: 3,
          ts: 1000,
        }),
      },
      waitUntil: (p: Promise<unknown>) => pushPromises.push(p),
    });
    await Promise.all(pushPromises);
    expect(showNotification).toHaveBeenCalledWith("Scout is working", expect.objectContaining({
      body: "Running checks",
      tag: "omb:activity:thread-9",
      renotify: false,
      data: expect.objectContaining({
        botId: "scout",
        threadId: "thread-9",
        kind: "activity",
        notificationId: "act-1",
        url: "https://mausbot.mxhan.com/?bot=scout&thread=thread-9&notificationId=act-1",
      }),
    }));
    expect(getNotifications).toHaveBeenCalledWith({ tag: "omb:activity:thread-9" });
    expect(getNotifications).toHaveBeenCalledWith({ tag: "openmausbot:scout" });
    expect(priorClose).toHaveBeenCalledTimes(1);
    expect(setAppBadge).toHaveBeenCalledWith(3);

    // Final "done" notification reusing the activity tag closes the prior progress banner and sets renotify: true so iOS alerts the user.
    const donePushPromises: Promise<unknown>[] = [];
    listeners.get("push")!({
      data: {
        json: () => ({
          version: 1,
          id: "done-9",
          kind: "done",
          title: "Scout",
          body: "All checks passed.",
          tag: "omb:activity:thread-9",
          botId: "scout",
          threadId: "thread-9",
          ts: 2000,
        }),
      },
      waitUntil: (p: Promise<unknown>) => donePushPromises.push(p),
    });
    await Promise.all(donePushPromises);
    expect(priorClose).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenLastCalledWith("Scout", expect.objectContaining({
      body: "All checks passed.",
      tag: "omb:activity:thread-9",
      renotify: true,
    }));

    // Malformed payload still degrades gracefully without throwing and clears badge when unreadCount is 0.
    const badPushPromises: Promise<unknown>[] = [];
    listeners.get("push")!({
      data: {
        json: () => { throw new Error("bad json"); },
        text: () => "{not-json",
      },
      waitUntil: (p: Promise<unknown>) => badPushPromises.push(p),
    });
    await Promise.all(badPushPromises);
    expect(showNotification).toHaveBeenLastCalledWith("MausBot", expect.objectContaining({ tag: "omb:fallback" }));

    const msgPromises: Promise<unknown>[] = [];
    listeners.get("message")!({
      data: { type: "omb:set-app-badge", unreadCount: 0 },
      waitUntil: (p: Promise<unknown>) => msgPromises.push(p),
    });
    await Promise.all(msgPromises);
    expect(clearAppBadge).toHaveBeenCalledOnce();

    // Clicking a notification focuses an existing window client and posts target info.
    const close = vi.fn();
    const clickPromises: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: {
        close,
        data: { botId: "scout", groupId: "room-1", threadId: "thread-9", kind: "mention", id: "n1" },
      },
      waitUntil: (p: Promise<unknown>) => clickPromises.push(p),
    });
    await Promise.all(clickPromises);
    expect(close).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({
      type: "omb:notification-click",
      target: {
        botId: "scout",
        groupId: "room-1",
        threadId: "thread-9",
        kind: "mention",
        id: "n1",
        notificationId: "n1",
        url: "https://mausbot.mxhan.com/?bot=scout&group=room-1&thread=thread-9&notificationId=n1",
      },
    });
    expect(openWindow).not.toHaveBeenCalled();

    // When no window is open, openWindow falls back to the deep-link URL.
    currentClients = [];
    const coldClickPromises: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: {
        close: vi.fn(),
        data: { botId: "scout", threadId: "thread-9" },
      },
      waitUntil: (p: Promise<unknown>) => coldClickPromises.push(p),
    });
    await Promise.all(coldClickPromises);
    expect(openWindow).toHaveBeenCalledWith("https://mausbot.mxhan.com/?bot=scout&thread=thread-9");

    // pushsubscriptionchange re-subscribes when needed and broadcasts to window clients.
    currentClients = [{ url: "https://mausbot.mxhan.com/", postMessage }];
    postMessage.mockClear();
    const subChangePromises: Promise<unknown>[] = [];
    listeners.get("pushsubscriptionchange")!({
      oldSubscription: { options: { userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) } },
      waitUntil: (p: Promise<unknown>) => subChangePromises.push(p),
    });
    await Promise.all(subChangePromises);
    expect(subscribe).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({
      type: "omb:pushsubscriptionchange",
      subscription: {
        endpoint: "https://push.example/new",
        keys: { p256dh: "p256-new", auth: "auth-new" },
      },
    });
  });

  it("forgetDeletedPwaBot clears pinnedBotId, lastBotId, and lastPlace for a deleted bot", async () => {
    const idb = createFakeIdbFactory();
    const ownerKey = makePwaOwnerKey("https://relay.example", "env-del", "sess-del");
    await writePwaPrefs(
      {
        ownerKey,
        pinnedBotId: "bot-del",
        openPinnedOnLaunch: true,
        lastBotId: "bot-del",
        lastThreadId: "t-del",
        lastPlace: { kind: "chat", selectedId: "bot-del", threadId: "t-del" },
        updatedAt: 100,
      },
      idb,
    );

    const cleaned = await forgetDeletedPwaBot(ownerKey, "bot-del", idb, () => 200);
    expect(cleaned?.pinnedBotId).toBeUndefined();
    expect(cleaned?.lastBotId).toBeUndefined();
    expect(cleaned?.lastThreadId).toBeUndefined();
    expect(cleaned?.lastPlace).toEqual({ kind: "home" });

    const stored = await readPwaPrefs(ownerKey, idb);
    expect(stored?.pinnedBotId).toBeUndefined();
    expect(stored?.lastBotId).toBeUndefined();
    expect(stored?.lastPlace).toEqual({ kind: "home" });
  });

  it("caps group tasks, strips inline png and oversized message text in snapshots, and clears snapshot cache without touching auth", async () => {
    const idb = createFakeIdbFactory();
    const ownerKey = makePwaOwnerKey("https://relay.mxhan.com", "env-cap", "ses-cap");
    const bigGroup: Group = {
      ...makeGroup("room-big", 2),
      messages: [
        { ...makeMessage(1), text: "x".repeat(PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT + 500), png: "base64-big-image" } as unknown as Group["messages"][number],
      ],
      tasks: Array.from({ length: 60 }, (_, idx) => ({
        threadId: idx === 0 ? "group-thread-room-big" : `gt-${idx}`,
        title: `Room task ${idx}`,
        createdAt: idx,
        updatedAt: idx,
        ...(idx === 5 ? { pinned: true } : {}),
      })),
    };
    const trimmedGroup = trimGroupForSnapshot(bigGroup);
    expect(trimmedGroup.tasks).toHaveLength(PWA_SNAPSHOT_TASK_LIMIT);
    expect(trimmedGroup.tasks?.some((t) => t.threadId === "group-thread-room-big")).toBe(true);
    expect(trimmedGroup.tasks?.some((t) => t.threadId === "gt-5")).toBe(true);
    expect(trimmedGroup.messages[0]!.text!.length).toBe(PWA_SNAPSHOT_MESSAGE_TEXT_LIMIT);
    expect((trimmedGroup.messages[0] as { png?: string }).png).toBeUndefined();

    // Persist snapshot + prefs and verify clearPwaSnapshotCachePreservingAuth wipes only snapshot/prefs.
    await writePwaSnapshot({ ownerKey, savedAt: 100, bots: [makeBot("b1", 2)], groups: [bigGroup], sections: [], config: null }, idb);
    await writePwaPrefs({ ownerKey, openPinnedOnLaunch: false, lastBotId: "b1", updatedAt: 100 }, idb);
    await clearPwaSnapshotCachePreservingAuth(ownerKey, idb);
    expect(await readPwaSnapshot(ownerKey, idb)).toBeNull();
    expect(await readPwaPrefs(ownerKey, idb)).toBeNull();
  });
});
