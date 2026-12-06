import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { browserEngineEncryptionKey } from "../../browser-engine.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import type { CdpBrowser } from "../cdp/browser.ts";
import { remountCookies, snapshotCookies, type StoredCookie } from "./cookie-jar.ts";
import { profileDir } from "./profile.ts";

interface CdpCall {
  method: string;
  params: Record<string, unknown>;
  options?: { timeoutMs?: number };
}

function makeFakeBrowser(handlers: {
  getCookies?: () => StoredCookie[];
  setCookies?: (cookies: Record<string, unknown>[]) => void;
}) {
  const calls: CdpCall[] = [];
  const browser = {
    connection: {
      root: {
        async send(method: string, params: Record<string, unknown> = {}, options?: { timeoutMs?: number }) {
          calls.push({ method, params, options });
          if (method === "Storage.getCookies") {
            return { cookies: handlers.getCookies ? handlers.getCookies() : [] };
          }
          if (method === "Storage.setCookies") {
            const cookies = (params.cookies as Record<string, unknown>[] | undefined) ?? [];
            handlers.setCookies?.(cookies);
            return {};
          }
          throw new Error(`Unexpected CDP method: ${method}`);
        },
      },
    },
  } as unknown as CdpBrowser;
  return { browser, calls };
}

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omb-cookie-jar-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

describe("chrome cookie-jar", () => {
  it("snapshots live persistable cookies into an encrypted jar and deduplicates by identity", async () => {
    const dataDir = scratch();
    const nowSec = 1_700_000_000;
    const { browser, calls } = makeFakeBrowser({
      getCookies: () => [
        { name: "sid", value: "old-secret", domain: "app.example.com", path: "/", session: true },
        { name: "sid", value: "new-secret", domain: "app.example.com", path: "/", session: true, httpOnly: true },
        { name: "expired-at-now", value: "drop", domain: "example.com", path: "/", expires: nowSec },
        { name: "future", value: "keep", domain: ".example.com", path: "/app", expires: nowSec + 60, secure: true, sameSite: "Lax" },
        { name: "session-with-past-exp", value: "keep-session", domain: "session.example.com", path: "", session: true, expires: 10 },
        { name: "partitioned", value: "drop", domain: "example.com", path: "/", partitionKey: { topLevelSite: "https://a.test" } },
        { name: "opaque-part", value: "drop", domain: "example.com", path: "/", partitionKeyOpaque: false },
        { name: "", value: "drop", domain: "example.com", path: "/" },
        { name: "no-domain", value: "drop", domain: "", path: "/" },
      ],
    });

    const count = await snapshotCookies(browser, dataDir, "bot:alice", nowSec);
    expect(count).toBe(3);
    expect(calls).toEqual([{ method: "Storage.getCookies", params: {}, options: { timeoutMs: 2_000 } }]);

    const jarFile = join(profileDir(dataDir, "bot:alice"), "omb-cookies.enc");
    expect(existsSync(jarFile)).toBe(true);
    const raw = readFileSync(jarFile, "utf8");
    expect(raw).not.toContain("new-secret");
    expect(raw).not.toContain("keep-session");
    const parsed = JSON.parse(raw) as { v: number; iv: string; tag: string; data: string };
    expect(parsed.v).toBe(1);
    expect(typeof parsed.iv).toBe("string");
    expect(typeof parsed.tag).toBe("string");
    expect(typeof parsed.data).toBe("string");
    if (process.platform !== "win32") {
      expect(statSync(jarFile).mode & 0o777).toBe(0o600);
    }

    // Remount into a fresh browser and verify deduplication and normalization.
    const { browser: freshBrowser, calls: remountCalls } = makeFakeBrowser({ getCookies: () => [] });
    const restored = await remountCookies(freshBrowser, dataDir, "bot:alice", nowSec);
    expect(restored).toBe(3);
    const setCall = remountCalls.find((c) => c.method === "Storage.setCookies");
    expect(setCall?.params.cookies).toEqual([
      {
        name: "sid",
        value: "new-secret",
        url: "http://app.example.com/",
        path: "/",
        secure: false,
        httpOnly: true,
      },
      {
        name: "future",
        value: "keep",
        domain: ".example.com",
        path: "/app",
        secure: true,
        httpOnly: false,
        sameSite: "Lax",
        expires: nowSec + 60,
      },
      {
        name: "session-with-past-exp",
        value: "keep-session",
        url: "http://session.example.com/",
        path: "/",
        secure: false,
        httpOnly: false,
      },
    ]);
  });

  it("respects shouldWrite=false and removes existing jar when snapshotting zero cookies", async () => {
    const dataDir = scratch();
    const nowSec = 1_700_000_000;
    const { browser: first } = makeFakeBrowser({
      getCookies: () => [{ name: "a", value: "1", domain: "example.com", path: "/", session: true }],
    });
    expect(await snapshotCookies(first, dataDir, "bot:bob", nowSec)).toBe(1);
    const jarFile = join(profileDir(dataDir, "bot:bob"), "omb-cookies.enc");
    expect(existsSync(jarFile)).toBe(true);

    // Aborted write leaves existing jar untouched and returns 0.
    const { browser: empty } = makeFakeBrowser({ getCookies: () => [] });
    expect(await snapshotCookies(empty, dataDir, "bot:bob", nowSec, () => false)).toBe(0);
    expect(existsSync(jarFile)).toBe(true);

    // Committed empty snapshot removes the jar file.
    expect(await snapshotCookies(empty, dataDir, "bot:bob", nowSec, () => true)).toBe(0);
    expect(existsSync(jarFile)).toBe(false);
  });

  it("rejects invalid profile keys", async () => {
    const dataDir = scratch();
    const { browser } = makeFakeBrowser({ getCookies: () => [] });
    await expect(snapshotCookies(browser, dataDir, "invalid-key")).rejects.toThrow(/profile key/);
    await expect(remountCookies(browser, dataDir, "invalid-key")).rejects.toThrow(/profile key/);
  });

  it("does not clobber live non-partitioned cookies but remounts when only partitioned live cookie exists", async () => {
    const dataDir = scratch();
    const nowSec = 1_700_000_000;
    const { browser: seed } = makeFakeBrowser({
      getCookies: () => [
        { name: "keep-live", value: "stored", domain: "example.com", path: "/", session: true },
        { name: "remount-me", value: "stored-2", domain: "example.com", path: "/sub", secure: true, sameSite: "None", expires: nowSec + 100 },
        { name: "insecure-none", value: "stored-3", domain: "example.com", path: "relative", secure: false, sameSite: "None", session: true },
        { name: "strict-cookie", value: "stored-4", domain: "example.com", path: "/s", secure: true, sameSite: "Strict", session: true },
      ],
    });
    expect(await snapshotCookies(seed, dataDir, "bot:clobber", nowSec)).toBe(4);

    const { browser: target, calls } = makeFakeBrowser({
      getCookies: () => [
        { name: "keep-live", value: "newer-live", domain: "example.com", path: "/" },
        { name: "remount-me", value: "partitioned-live", domain: "example.com", path: "/sub", partitionKey: { topLevelSite: "https://other.test" } },
      ],
    });
    const written = await remountCookies(target, dataDir, "bot:clobber", nowSec);
    expect(written).toBe(3);

    const setCall = calls.find((c) => c.method === "Storage.setCookies");
    expect(setCall?.params.cookies).toEqual([
      {
        name: "remount-me",
        value: "stored-2",
        url: "https://example.com/sub",
        path: "/sub",
        secure: true,
        httpOnly: false,
        sameSite: "None",
        expires: nowSec + 100,
      },
      {
        name: "insecure-none",
        value: "stored-3",
        url: "http://example.com/",
        path: "/",
        secure: false,
        httpOnly: false,
      },
      {
        name: "strict-cookie",
        value: "stored-4",
        url: "https://example.com/s",
        path: "/s",
        secure: true,
        httpOnly: false,
        sameSite: "Strict",
      },
    ]);
  });

  it("returns 0 without calling CDP when jar is missing, expired, corrupt, tampered, or encrypted with another key", async () => {
    const dataDir = scratch();
    const { browser, calls } = makeFakeBrowser({});

    // Missing jar
    expect(await remountCookies(browser, dataDir, "bot:missing", 1_700_000_000)).toBe(0);
    expect(calls).toHaveLength(0);

    // Expired by remount time
    const { browser: expSeed } = makeFakeBrowser({
      getCookies: () => [{ name: "exp", value: "v", domain: "example.com", path: "/", expires: 1_700_000_050 }],
    });
    expect(await snapshotCookies(expSeed, dataDir, "bot:expired", 1_700_000_000)).toBe(1);
    expect(await remountCookies(browser, dataDir, "bot:expired", 1_700_000_050)).toBe(0);
    expect(calls).toHaveLength(0);

    // Corrupt / wrong version / non-array plaintext / tampered auth tag
    const jarFile = join(profileDir(dataDir, "bot:corrupt"), "omb-cookies.enc");
    mkdirSync(dirname(jarFile), { recursive: true });
    writeFileSync(jarFile, "not-json");
    expect(await remountCookies(browser, dataDir, "bot:corrupt")).toBe(0);

    writeFileSync(jarFile, JSON.stringify({ v: 2, iv: "a", tag: "b", data: "c" }));
    expect(await remountCookies(browser, dataDir, "bot:corrupt")).toBe(0);

    writeFileSync(jarFile, JSON.stringify({ v: 1, iv: "a", tag: "b", data: "c" }));
    expect(await remountCookies(browser, dataDir, "bot:corrupt")).toBe(0);

    // Valid AES-256-GCM envelope whose decrypted payload is an object instead of an array
    const key = Buffer.from(browserEngineEncryptionKey(dataDir), "hex");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify({ notAnArray: true }), "utf8"), cipher.final()]);
    writeFileSync(
      jarFile,
      JSON.stringify({
        v: 1,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: ct.toString("base64"),
      }),
    );
    expect(await remountCookies(browser, dataDir, "bot:corrupt")).toBe(0);

    // Encrypted under a different dataDir key
    const otherDir = scratch();
    const { browser: otherSeed } = makeFakeBrowser({
      getCookies: () => [{ name: "x", value: "y", domain: "example.com", path: "/", session: true }],
    });
    await snapshotCookies(otherSeed, otherDir, "bot:other");
    const otherJar = join(profileDir(otherDir, "bot:other"), "omb-cookies.enc");
    const localJar = join(profileDir(dataDir, "bot:other"), "omb-cookies.enc");
    mkdirSync(dirname(localJar), { recursive: true });
    writeFileSync(localJar, readFileSync(otherJar, "utf8"));
    expect(await remountCookies(browser, dataDir, "bot:other")).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("retries cookie-by-cookie via cdpSink when batch setCookies fails and returns only written count", async () => {
    const dataDir = scratch();
    const nowSec = 1_700_000_000;
    const { browser: seed } = makeFakeBrowser({
      getCookies: () => [
        { name: "ok1", value: "1", domain: "example.com", path: "/", session: true },
        { name: "bad", value: "2", domain: "example.com", path: "/", session: true },
        { name: "ok2", value: "3", domain: "example.com", path: "/", session: true },
      ],
    });
    expect(await snapshotCookies(seed, dataDir, "bot:retry", nowSec)).toBe(3);

    const { browser: target, calls } = makeFakeBrowser({
      getCookies: () => [],
      setCookies: (cookies) => {
        if (cookies.length > 1 || cookies[0]?.name === "bad") {
          throw new Error("refused");
        }
      },
    });
    const written = await remountCookies(target, dataDir, "bot:retry", nowSec);
    expect(written).toBe(2);
    expect(calls.filter((c) => c.method === "Storage.setCookies")).toHaveLength(4);
  });

  it("skips Storage.setCookies when all stored cookies are already present live", async () => {
    const dataDir = scratch();
    const nowSec = 1_700_000_000;
    const { browser: seed } = makeFakeBrowser({
      getCookies: () => [{ name: "present", value: "1", domain: "example.com", path: "/", session: true }],
    });
    await snapshotCookies(seed, dataDir, "bot:all-present", nowSec);

    const { browser: target, calls } = makeFakeBrowser({
      getCookies: () => [{ name: "present", value: "2", domain: "example.com", path: "/" }],
    });
    expect(await remountCookies(target, dataDir, "bot:all-present", nowSec)).toBe(0);
    expect(calls.map((c) => c.method)).toEqual(["Storage.getCookies"]);
  });
});
