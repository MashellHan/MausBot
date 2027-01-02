import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPwaAuth,
  hasPwaPairedHint,
  isStaticPwaHost,
  resetPwaConfigForTests,
  setPwaAuth,
  type PwaAuthRecord,
} from "./pwa-config";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => { data.delete(key); },
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

const sampleAuth: PwaAuthRecord = {
  ownerKey: "https://relay.mxhan.com::env-1::sess-1",
  relayUrl: "https://relay.mxhan.com",
  token: "tok-123",
  deviceId: "dev-1",
  environmentId: "env-1",
  sessionId: "sess-1",
  serverName: "Home Mac",
  scopes: ["client"],
  pairedAt: 1_700_000_000_000,
};

afterEach(() => {
  resetPwaConfigForTests();
  vi.unstubAllGlobals();
});

describe("isStaticPwaHost", () => {
  it("recognizes Cloudflare Pages and mausbot.mxhan.com static PWA hosts", () => {
    expect(isStaticPwaHost("mymausbot.pages.dev")).toBe(true);
    expect(isStaticPwaHost("preview-123.mymausbot.pages.dev")).toBe(true);
    expect(isStaticPwaHost("mausbot.mxhan.com")).toBe(true);
    expect(isStaticPwaHost("MAUSBOT.MXHAN.COM.")).toBe(true);
  });

  it("never classifies loopback, LAN, Tailnet, or Electron desktop as static PWA", () => {
    expect(isStaticPwaHost("127.0.0.1")).toBe(false);
    expect(isStaticPwaHost("localhost")).toBe(false);
    expect(isStaticPwaHost("[::1]")).toBe(false);
    expect(isStaticPwaHost("192.168.1.20")).toBe(false);
    expect(isStaticPwaHost("mac.tailnet-abc.ts.net")).toBe(false);
    expect(isStaticPwaHost("")).toBe(false);

    vi.stubGlobal("window", { ogb: { home: {} } });
    expect(isStaticPwaHost("mymausbot.pages.dev")).toBe(false);
  });
});

describe("hasPwaPairedHint", () => {
  it("sets and clears the non-secret paired hint across setPwaAuth and clearPwaAuth", async () => {
    const storage = createMemoryStorage();
    vi.stubGlobal("localStorage", storage);
    expect(hasPwaPairedHint()).toBe(false);

    await setPwaAuth(sampleAuth, undefined, null, { skipIdbWrite: true });
    expect(hasPwaPairedHint()).toBe(true);
    expect(storage.getItem("omb.pwa.paired.v1")).toBe("1");

    await clearPwaAuth();
    expect(hasPwaPairedHint()).toBe(false);
    expect(storage.getItem("omb.pwa.paired.v1")).toBeNull();
  });
});
