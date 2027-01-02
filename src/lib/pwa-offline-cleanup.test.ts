import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./drafts.ts", () => {
  throw new Error("Offline chunk load failed: drafts");
});
vi.mock("../components/mini-apps/mini-app-pwa-idb.ts", () => {
  throw new Error("Offline chunk load failed: mini-app-pwa-idb");
});
vi.mock("../components/mini-apps/mini-app-client-cache.ts", () => {
  throw new Error("Offline chunk load failed: mini-app-client-cache");
});

import { clearPwaAuth, resetPwaConfigForTests } from "./pwa-config";

afterEach(() => {
  resetPwaConfigForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("offline clearPwaAuth storage fallbacks", () => {
  it("removes omb-unsent-sends and deletes omb-pwa-miniapp-cache-v1 when dynamic imports fail offline", async () => {
    const store = new Map<string, string>([
      ["omb-unsent-sends", JSON.stringify([{ sendId: "offline-secret", text: "sensitive" }])],
    ]);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });

    const deletedDbs: string[] = [];
    const fakeIdb = {
      open: () => {
        const req: {
          result?: unknown;
          onsuccess: ((ev: Event) => void) | null;
          onerror: ((ev: Event) => void) | null;
          onupgradeneeded: ((ev: Event) => void) | null;
        } = { onsuccess: null, onerror: null, onupgradeneeded: null };
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => false },
            createObjectStore: () => ({}),
            close: () => {},
          };
          req.onsuccess?.(new Event("success"));
        });
        return req;
      },
      deleteDatabase: (name: string) => {
        deletedDbs.push(name);
        const req: { onsuccess: ((ev: Event) => void) | null; onerror: ((ev: Event) => void) | null; onblocked: ((ev: Event) => void) | null } = {
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          req.onsuccess?.(new Event("success"));
        });
        return req;
      },
    } as unknown as IDBFactory;

    await clearPwaAuth(fakeIdb);

    expect(store.has("omb-unsent-sends")).toBe(false);
    expect(deletedDbs).toContain("omb-pwa-miniapp-cache-v1");
  });
});
