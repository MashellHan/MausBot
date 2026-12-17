import { describe, expect, it } from "vitest";
import {
  PWA_LAST_PLACE_STORAGE_PREFIX,
  clearAllPwaLastPlacesSync,
  deletePwaLastPlaceSync,
  hasPwaDeepLinkInLocation,
  normalizePwaLastPlace,
  pwaLastPlaceStorageKey,
  readPwaLastPlaceSync,
  resolvePwaLaunchPlace,
  samePwaLastPlace,
  writePwaLastPlaceSync,
  type PwaLastPlace,
} from "./pwa-last-place";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

describe("pwa-last-place normalization & equality", () => {
  it("normalizes valid places and rejects invalid shapes or oversized ids", () => {
    expect(normalizePwaLastPlace(null)).toBeNull();
    expect(normalizePwaLastPlace([])).toBeNull();
    expect(normalizePwaLastPlace({ kind: "unknown" })).toBeNull();
    expect(normalizePwaLastPlace({ kind: "home" })).toEqual({ kind: "home" });
    expect(normalizePwaLastPlace({ kind: "notifications" })).toEqual({ kind: "notifications" });
    expect(normalizePwaLastPlace({ kind: "profile" })).toEqual({ kind: "profile" });

    expect(normalizePwaLastPlace({ kind: "chat", selectedId: "" })).toBeNull();
    expect(normalizePwaLastPlace({ kind: "chat", selectedId: "x".repeat(257) })).toBeNull();
    expect(normalizePwaLastPlace({ kind: "chat", selectedId: "bot-1", threadId: "t-1" })).toEqual({
      kind: "chat",
      selectedId: "bot-1",
      threadId: "t-1",
    });
    expect(normalizePwaLastPlace({ kind: "chat", selectedId: "bot-1", threadId: "" })).toEqual({
      kind: "chat",
      selectedId: "bot-1",
    });

    expect(normalizePwaLastPlace({ kind: "mini-apps" })).toEqual({ kind: "mini-apps", appId: null });
    expect(normalizePwaLastPlace({ kind: "mini-apps", appId: "" })).toEqual({ kind: "mini-apps", appId: null });
    expect(normalizePwaLastPlace({ kind: "mini-apps", appId: "x".repeat(257) })).toEqual({
      kind: "mini-apps",
      appId: null,
    });
    expect(normalizePwaLastPlace({ kind: "mini-apps", appId: "weather" })).toEqual({
      kind: "mini-apps",
      appId: "weather",
    });
  });

  it("compares places accurately across kinds and optional fields", () => {
    expect(samePwaLastPlace(null, undefined)).toBe(false);
    expect(samePwaLastPlace(null, null)).toBe(true);
    expect(samePwaLastPlace({ kind: "home" }, { kind: "home" })).toBe(true);
    expect(samePwaLastPlace({ kind: "home" }, { kind: "profile" })).toBe(false);
    expect(
      samePwaLastPlace({ kind: "chat", selectedId: "b1" }, { kind: "chat", selectedId: "b1", threadId: undefined }),
    ).toBe(true);
    expect(
      samePwaLastPlace({ kind: "chat", selectedId: "b1", threadId: "t1" }, { kind: "chat", selectedId: "b1" }),
    ).toBe(false);
    expect(samePwaLastPlace({ kind: "mini-apps" }, { kind: "mini-apps", appId: null })).toBe(true);
    expect(samePwaLastPlace({ kind: "mini-apps", appId: "a" }, { kind: "mini-apps", appId: "b" })).toBe(false);
  });
});

describe("pwa-last-place sync storage helpers", () => {
  it("writes, reads, and degrades gracefully on corrupted JSON or mismatched fields", () => {
    const storage = createMemoryStorage();
    const owner = "user@relay";
    const key = pwaLastPlaceStorageKey(owner);
    expect(key).toBe(`${PWA_LAST_PLACE_STORAGE_PREFIX}${owner}`);

    const written = writePwaLastPlaceSync(owner, { kind: "chat", selectedId: "b1", threadId: "t1" }, 12345, storage);
    expect(written).toEqual({
      ownerKey: owner,
      place: { kind: "chat", selectedId: "b1", threadId: "t1" },
      updatedAt: 12345,
    });
    expect(readPwaLastPlaceSync(owner, storage)).toEqual(written);

    expect(writePwaLastPlaceSync("", { kind: "home" }, 100, storage)).toBeNull();
    expect(writePwaLastPlaceSync(owner, { kind: "bogus" } as unknown as PwaLastPlace, 100, storage)).toBeNull();
    expect(readPwaLastPlaceSync("", storage)).toBeNull();

    storage.setItem(key, "{not-valid-json");
    expect(readPwaLastPlaceSync(owner, storage)).toBeNull();

    storage.setItem(key, JSON.stringify({ ownerKey: "other", place: { kind: "home" }, updatedAt: 100 }));
    expect(readPwaLastPlaceSync(owner, storage)).toBeNull();

    storage.setItem(key, JSON.stringify({ ownerKey: owner, place: { kind: "home" }, updatedAt: Number.NaN }));
    expect(readPwaLastPlaceSync(owner, storage)).toBeNull();

    storage.setItem(key, JSON.stringify({ ownerKey: owner, place: { kind: "chat", selectedId: "" }, updatedAt: 100 }));
    expect(readPwaLastPlaceSync(owner, storage)).toBeNull();
  });

  it("deletes single owner entry and clears only prefixed entries without throwing on storage errors", () => {
    const storage = createMemoryStorage({
      [pwaLastPlaceStorageKey("o1")]: "1",
      [pwaLastPlaceStorageKey("o2")]: "2",
      "unrelated.key": "keep",
    });

    deletePwaLastPlaceSync("", storage);
    deletePwaLastPlaceSync("o1", storage);
    expect(storage.dump()).toEqual({
      [pwaLastPlaceStorageKey("o2")]: "2",
      "unrelated.key": "keep",
    });

    clearAllPwaLastPlacesSync(storage);
    expect(storage.dump()).toEqual({ "unrelated.key": "keep" });

    const throwingStorage = {
      get length() {
        return 1;
      },
      key() {
        throw new Error("SecurityError");
      },
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
      removeItem() {
        throw new Error("SecurityError");
      },
    };

    expect(readPwaLastPlaceSync("o1", throwingStorage)).toBeNull();
    expect(writePwaLastPlaceSync("o1", { kind: "home" }, 999, throwingStorage)).toEqual({
      ownerKey: "o1",
      place: { kind: "home" },
      updatedAt: 999,
    });
    expect(() => deletePwaLastPlaceSync("o1", throwingStorage)).not.toThrow();
    expect(() => clearAllPwaLastPlacesSync(throwingStorage)).not.toThrow();
  });
});

describe("hasPwaDeepLinkInLocation", () => {
  it("detects non-empty deep-link query params and ignores empty/unrelated ones", () => {
    expect(hasPwaDeepLinkInLocation("")).toBe(false);
    expect(hasPwaDeepLinkInLocation("?tab=home")).toBe(false);
    expect(hasPwaDeepLinkInLocation("?bot=%20%20")).toBe(false);
    expect(hasPwaDeepLinkInLocation("?bot=bot-1")).toBe(true);
    expect(hasPwaDeepLinkInLocation("?thread=t-1")).toBe(true);
    expect(hasPwaDeepLinkInLocation("?group=g-1")).toBe(true);
    expect(hasPwaDeepLinkInLocation("?notificationId=n-1")).toBe(true);
  });
});

describe("resolvePwaLaunchPlace", () => {
  const bots = [
    { id: "bot-hidden", hidden: true, threadId: "t-hidden" },
    { id: "bot-1", hidden: false, threadId: "t-1", tasks: [{ threadId: "task-1" }] as never[] },
    { id: "bot-2", hidden: false, threadId: "t-2" },
  ];
  const groups = [{ id: "group-1", threadId: "gt-1", tasks: [{ threadId: "gtask-1" }] as never[] }];

  it("prioritizes visible queryBotId and deep links over saved lastPlace", () => {
    expect(
      resolvePwaLaunchPlace({
        queryBotId: "bot-2",
        hasDeepLink: true,
        lastPlace: { kind: "home" },
        lastBotId: "bot-1",
        bots,
        groups,
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-2", source: "query" });

    expect(
      resolvePwaLaunchPlace({
        queryBotId: "bot-hidden",
        hasDeepLink: true,
        lastPlace: { kind: "notifications" },
        lastBotId: "bot-1",
        lastThreadId: "task-1",
        bots,
        groups,
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-1", threadId: "task-1", source: "last" });
  });

  it("respects phoneLayout for home/profile and preserves mini-apps/notifications", () => {
    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "home" },
        defaultBotId: "bot-2",
        bots,
        phoneLayout: true,
      }),
    ).toEqual({ kind: "home", selectedId: "bot-2", source: "last-place" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "profile" },
        defaultBotId: "bot-2",
        bots,
        phoneLayout: false,
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-2", source: "default" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "mini-apps", appId: "notes" },
        bots,
      }),
    ).toEqual({ kind: "mini-apps", appId: "notes", selectedId: "bot-1", source: "last-place" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "notifications" },
        groups,
      }),
    ).toEqual({ kind: "notifications", selectedId: "group-1", source: "last-place" });
  });

  it("handles saved chat targets across live validation, pre-snapshot boot, and deleted/hidden fallback", () => {
    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "group-1", threadId: "gtask-1" },
        bots,
        groups,
      }),
    ).toEqual({ kind: "chat", selectedId: "group-1", threadId: "gtask-1", source: "last-place" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "bot-1", threadId: "stale-thread" },
        bots,
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-1", source: "last-place" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "bot-pending", threadId: "t-pending" },
        bots: [],
        groups: [],
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-pending", threadId: "t-pending", source: "last-place" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "bot-hidden" },
        bots,
        phoneLayout: true,
      }),
    ).toEqual({ kind: "home", selectedId: "bot-1", source: "fallback-home" });

    expect(
      resolvePwaLaunchPlace({
        lastPlace: { kind: "chat", selectedId: "bot-deleted" },
        bots,
        phoneLayout: false,
      }),
    ).toEqual({ kind: "chat", selectedId: "bot-1", source: "first" });
  });
});
