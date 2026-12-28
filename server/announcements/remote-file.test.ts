import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ANNOUNCEMENTS_DISABLE_ENV,
  REMOTE_FILE_RETRY_MS,
  REMOTE_FILE_TTL_MS,
  RemoteJsonFile,
  type RemoteFileOptions,
  type RemoteFileSpec,
  type RemoteParse,
} from "./remote-file.ts";

type SampleDoc = { updatedAt: string; items: string[] };

const NOW = Date.parse("2026-12-10T12:00:00Z");
const TEST_URL = "https://example.invalid/announcements/sample.json";
const BUNDLED: SampleDoc = { updatedAt: "2026-11-01T00:00:00Z", items: ["bundled"] };
const scratch: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omb-remote-file-"));
  scratch.push(dir);
  return dir;
};
const doc = (updatedAt: string, items: string[] = []): SampleDoc => ({ updatedAt, items });
const jsonResponse = (body: unknown, init: ResponseInit = { status: 200 }) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), init);

const defaultParse: RemoteParse<SampleDoc> = (value) => {
  if (!value || typeof value !== "object") return { ok: false, error: "not an object" };
  const record = value as { updatedAt?: unknown; items?: unknown };
  if (typeof record.updatedAt !== "string" || Number.isNaN(Date.parse(record.updatedAt))) return { ok: false, error: "invalid updatedAt" };
  if (!Array.isArray(record.items) || !record.items.every((entry) => typeof entry === "string")) return { ok: false, error: "invalid items" };
  const items: string[] = [];
  const skipped: string[] = [];
  for (const entry of record.items) {
    if (entry.startsWith("skip:")) skipped.push(entry.slice(5));
    else items.push(entry);
  }
  return { ok: true, value: { updatedAt: record.updatedAt, items }, skipped };
};

function trackedStream(chunks: Uint8Array[], onCancel: () => void, stayOpen = false): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]!);
      else if (!stayOpen) controller.close();
    },
    cancel: onCancel,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function writeCache(cachePath: string, payload: unknown): void {
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, typeof payload === "string" ? payload : JSON.stringify(payload));
}

function createSubject(config: {
  dir?: string; cachePath?: string; env?: NodeJS.ProcessEnv; fetch?: typeof fetch;
  maxBytes?: number; timeoutMs?: number; parse?: RemoteParse<SampleDoc>;
} = {}) {
  const dir = config.dir ?? makeTempDir();
  const cachePath = config.cachePath ?? join(dir, "cache", "sample.json");
  let time = NOW;
  const log = vi.fn<(message: string) => void>();
  const options: RemoteFileOptions = {
    dataDir: dir, env: config.env ?? {}, fetch: config.fetch, now: () => time, log,
    ...(config.maxBytes !== undefined ? { maxBytes: config.maxBytes } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  };
  const spec: RemoteFileSpec<SampleDoc> = {
    name: "sample", url: TEST_URL, cachePath, bundled: BUNDLED, maxBytes: 1024,
    parse: config.parse ?? defaultParse, updatedAt: (value) => value.updatedAt,
  };
  return {
    file: new RemoteJsonFile(options, spec),
    cachePath, log,
    advance: (ms: number) => { time += ms; },
    setTime: (ms: number) => { time = ms; },
  };
}

describe("RemoteJsonFile contracts", () => {
  it("disables refresh/ready under OMB_DISABLE_ANNOUNCEMENTS=1 while current() returns bundled or cached copy", async () => {
    expect(createSubject({ env: { [ANNOUNCEMENTS_DISABLE_ENV]: "0" } }).file.disabled).toBe(false);
    const fetchMock = vi.fn<typeof fetch>();

    const bundledOnly = createSubject({ env: { [ANNOUNCEMENTS_DISABLE_ENV]: "1" }, fetch: fetchMock });
    expect(bundledOnly.file.disabled).toBe(true);
    expect(bundledOnly.file.current()).toEqual(BUNDLED);
    expect(await bundledOnly.file.refresh({ force: true })).toEqual(BUNDLED);
    await bundledOnly.file.ready(50);

    const dir = makeTempDir();
    const cachePath = join(dir, "sample.json");
    const cached = doc("2026-12-01T00:00:00Z", ["from-disk"]);
    writeCache(cachePath, { fetchedAtMs: NOW - 1_000, feed: cached });
    const withCache = createSubject({ dir, cachePath, env: { [ANNOUNCEMENTS_DISABLE_ENV]: "1" }, fetch: fetchMock });
    expect(withCache.file.current()).toEqual(cached);
    expect(await withCache.file.refresh({ force: true })).toEqual(cached);
    await withCache.file.ready(50);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads valid newer disk cache once, restores finite fetchedAtMs, and ignores older/oversized/malformed/unparseable caches", async () => {
    const cached = doc("2026-12-01T00:00:00Z", ["cached"]);
    const remote = doc("2026-12-05T00:00:00Z", ["remote"]);

    const fetchFinite = vi.fn<typeof fetch>(async () => jsonResponse(remote));
    const sFinite = createSubject({ fetch: fetchFinite });
    writeCache(sFinite.cachePath, { fetchedAtMs: NOW - 10_000, feed: cached });
    expect(sFinite.file.current()).toEqual(cached);
    expect(await sFinite.file.refresh()).toEqual(cached);
    expect(fetchFinite).not.toHaveBeenCalled();

    const fetchNonFinite = vi.fn<typeof fetch>(async () => jsonResponse(remote));
    const sNonFinite = createSubject({ fetch: fetchNonFinite });
    writeCache(sNonFinite.cachePath, { fetchedAtMs: "bad", feed: cached });
    expect(sNonFinite.file.current()).toEqual(cached);
    expect(await sNonFinite.file.refresh()).toEqual(remote);
    expect(fetchNonFinite).toHaveBeenCalledTimes(1);

    const older = createSubject();
    writeCache(older.cachePath, { fetchedAtMs: NOW, feed: doc("2026-10-01T00:00:00Z", ["old"]) });
    expect(older.file.current()).toEqual(BUNDLED);
    expect(older.log).not.toHaveBeenCalled();

    const oversized = createSubject({ maxBytes: 64 });
    writeCache(oversized.cachePath, " ".repeat(129));
    expect(oversized.file.current()).toEqual(BUNDLED);
    expect(oversized.log).not.toHaveBeenCalled();

    const malformed = createSubject();
    writeCache(malformed.cachePath, "{broken");
    expect(malformed.file.current()).toEqual(BUNDLED);
    expect(malformed.log).toHaveBeenCalledWith(expect.stringMatching(/\[sample\] could not read the cached copy/));

    const badSchema = createSubject();
    writeCache(badSchema.cachePath, { fetchedAtMs: NOW, feed: { updatedAt: "bad-date", items: [] } });
    expect(badSchema.file.current()).toEqual(BUNDLED);
    expect(badSchema.log).toHaveBeenCalledWith("[sample] ignoring the cached copy (invalid updatedAt)");

    const parseSpy = vi.fn(defaultParse);
    const once = createSubject({ parse: parseSpy });
    expect(once.file.current()).toEqual(BUNDLED);
    writeCache(once.cachePath, { fetchedAtMs: NOW, feed: doc("2026-12-09T00:00:00Z", ["late"]) });
    expect(once.file.current()).toEqual(BUNDLED);
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("enforces TTL and retry backoff, expires future timestamps on clock rollback, and honors force", async () => {
    const okFetch = vi.fn<typeof fetch>(async () => jsonResponse(doc("2026-12-02T00:00:00Z", ["v1"])));
    const sOk = createSubject({ fetch: okFetch });
    await sOk.file.refresh({ ttlMs: 10_000 });
    sOk.advance(9_999);
    await sOk.file.refresh({ ttlMs: 10_000 });
    expect(okFetch).toHaveBeenCalledTimes(1);
    await sOk.file.refresh({ force: true, ttlMs: 10_000 });
    expect(okFetch).toHaveBeenCalledTimes(2);
    sOk.advance(10_000);
    await sOk.file.refresh({ ttlMs: 10_000 });
    expect(okFetch).toHaveBeenCalledTimes(3);
    sOk.setTime(NOW - 5_000);
    await sOk.file.refresh({ ttlMs: 10_000 });
    expect(okFetch).toHaveBeenCalledTimes(4);

    const failFetch = vi.fn<typeof fetch>(async () => { throw new Error("network down"); });
    const sFail = createSubject({ fetch: failFetch });
    await sFail.file.refresh();
    sFail.advance(REMOTE_FILE_RETRY_MS - 1);
    await sFail.file.refresh();
    expect(failFetch).toHaveBeenCalledTimes(1);
    await sFail.file.refresh({ force: true });
    expect(failFetch).toHaveBeenCalledTimes(2);
    sFail.advance(REMOTE_FILE_RETRY_MS);
    await sFail.file.refresh();
    expect(failFetch).toHaveBeenCalledTimes(3);
    sFail.setTime(NOW - 1);
    await sFail.file.refresh();
    expect(failFetch).toHaveBeenCalledTimes(4);
  });

  it("deduplicates concurrent refresh calls and clears inflight in finally", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(async () => jsonResponse(doc("2026-12-04T00:00:00Z", ["third"])));
    const s = createSubject({ fetch: fetchMock });

    const [p1, p2, p3] = [s.file.refresh(), s.file.refresh(), s.file.refresh()];
    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const fresh = doc("2026-12-03T00:00:00Z", ["first"]);
    first.resolve(jsonResponse(fresh));
    expect(await Promise.all([p1, p2, p3])).toEqual([fresh, fresh, fresh]);

    const failing = s.file.refresh({ force: true });
    second.reject(new Error("boom"));
    expect(await failing).toEqual(fresh);
    expect(await s.file.refresh({ force: true })).toEqual(doc("2026-12-04T00:00:00Z", ["third"]));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("sends anonymous GET options and enforces status, size, streaming, JSON, parse, and timeout guards", async () => {
    const okFetch = vi.fn<typeof fetch>(async () => jsonResponse(doc("2026-12-02T00:00:00Z", ["ok"])));
    await createSubject({ fetch: okFetch }).file.refresh();
    const [url, init] = okFetch.mock.calls[0]!;
    expect(url).toBe(TEST_URL);
    expect(init).toMatchObject({ headers: { accept: "application/json", "user-agent": "OpenMausBot" }, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" });
    expect(Object.keys(init!.headers as Record<string, string>).sort()).toEqual(["accept", "user-agent"]);

    const flushCancel = () => new Promise<void>((resolve) => setImmediate(resolve));
    const enc = new TextEncoder();
    const cancelStatus = vi.fn();
    const sStatus = createSubject({ fetch: vi.fn<typeof fetch>(async () => new Response(trackedStream([enc.encode("err")], cancelStatus), { status: 503 })) });
    expect(await sStatus.file.refresh()).toEqual(BUNDLED);
    await flushCancel();
    expect(cancelStatus).toHaveBeenCalledTimes(1);
    expect(sStatus.log).toHaveBeenCalledWith("[sample] could not refresh the sample (HTTP 503); keeping the current copy");

    const cancelDeclared = vi.fn();
    const sDeclared = createSubject({ maxBytes: 64, fetch: vi.fn<typeof fetch>(async () => new Response(trackedStream([enc.encode("ok")], cancelDeclared), { status: 200, headers: { "content-length": "65" } })) });
    expect(await sDeclared.file.refresh()).toEqual(BUNDLED);
    await flushCancel();
    expect(cancelDeclared).toHaveBeenCalledTimes(1);
    expect(sDeclared.log).toHaveBeenCalledWith("[sample] could not refresh the sample (larger than 64 bytes); keeping the current copy");

    const cancelStream = vi.fn();
    const sStream = createSubject({ maxBytes: 32, fetch: vi.fn<typeof fetch>(async () => new Response(trackedStream([enc.encode("a".repeat(20)), enc.encode("b".repeat(20))], cancelStream, true), { status: 200 })) });
    expect(await sStream.file.refresh()).toEqual(BUNDLED);
    expect(cancelStream).toHaveBeenCalledTimes(1);
    expect(sStream.log).toHaveBeenCalledWith("[sample] could not refresh the sample (larger than 32 bytes); keeping the current copy");

    const sJson = createSubject({ fetch: vi.fn<typeof fetch>(async () => jsonResponse("{not-json")) });
    expect(await sJson.file.refresh()).toEqual(BUNDLED);
    expect(sJson.log).toHaveBeenCalledWith("[sample] could not refresh the sample (not valid JSON); keeping the current copy");

    const sParse = createSubject({ fetch: vi.fn<typeof fetch>(async () => jsonResponse({ updatedAt: "2026-12-01T00:00:00Z", items: [1] })) });
    expect(await sParse.file.refresh()).toEqual(BUNDLED);
    expect(sParse.log).toHaveBeenCalledWith("[sample] could not refresh the sample (invalid items); keeping the current copy");

    vi.useFakeTimers();
    const sTimeout = createSubject({
      timeoutMs: 250,
      fetch: vi.fn<typeof fetch>((_input, reqInit) => new Promise<Response>((_res, rej) => { reqInit?.signal?.addEventListener("abort", () => rej(new Error("aborted"))); })),
    });
    const pending = sTimeout.file.refresh();
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toEqual(BUNDLED);
    expect(sTimeout.log).toHaveBeenCalledWith("[sample] could not refresh the sample (it did not answer in time); keeping the current copy");
  });

  it("blocks older downloads, logs skipped items, writes cache atomically, and tolerates unwritable cachePath", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(doc("2026-12-06T00:00:00Z", ["keep", "skip:bad.0"])))
      .mockResolvedValueOnce(jsonResponse(doc("2026-12-01T00:00:00Z", ["stale"])));
    const s = createSubject({ fetch: fetchMock });

    const expected = doc("2026-12-06T00:00:00Z", ["keep"]);
    expect(await s.file.refresh()).toEqual(expected);
    expect(s.log).toHaveBeenCalledWith("[sample] skipping bad.0");
    expect(existsSync(s.cachePath)).toBe(true);
    expect(readdirSync(dirname(s.cachePath))).toEqual(["sample.json"]);
    expect(JSON.parse(readFileSync(s.cachePath, "utf8"))).toEqual({ fetchedAtMs: NOW, feed: expected });

    expect(await s.file.refresh({ force: true })).toEqual(expected);
    expect(s.log).toHaveBeenCalledWith("[sample] ignoring a downloaded copy older than the current one (2026-12-01T00:00:00Z)");
    expect(JSON.parse(readFileSync(s.cachePath, "utf8"))).toEqual({ fetchedAtMs: NOW, feed: expected });

    const dir = makeTempDir();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "blocks-mkdir");
    const updated = doc("2026-12-07T00:00:00Z", ["in-memory"]);
    const sUnwritable = createSubject({ dir, cachePath: join(blocker, "sample.json"), fetch: vi.fn<typeof fetch>(async () => jsonResponse(updated)) });
    expect(await sUnwritable.file.refresh()).toEqual(updated);
    expect(sUnwritable.file.current()).toEqual(updated);
    expect(sUnwritable.log).toHaveBeenCalledWith(expect.stringMatching(/\[sample\] could not save the downloaded sample/));
  });

  it("ready(firstWaitMs) returns immediately when fetchedAtMs is set, and on cold start resolves early or after firstWaitMs", async () => {
    vi.useFakeTimers();

    const warmFetch = deferred<Response>();
    const warmMock = vi.fn<typeof fetch>(() => warmFetch.promise);
    const cached = doc("2026-12-01T00:00:00Z", ["cached"]);
    const warm = createSubject({ fetch: warmMock });
    writeCache(warm.cachePath, { fetchedAtMs: NOW - REMOTE_FILE_TTL_MS * 2, feed: cached });
    await warm.file.ready(5_000);
    expect(warmMock).toHaveBeenCalledTimes(1);
    expect(warm.file.current()).toEqual(cached);
    warmFetch.resolve(jsonResponse(doc("2026-12-08T00:00:00Z", ["refreshed"])));
    await warm.file.refresh();
    expect(warm.file.current().items).toEqual(["refreshed"]);

    const fastFetch = deferred<Response>();
    const coldFast = createSubject({ fetch: vi.fn<typeof fetch>(() => fastFetch.promise) });
    let fastSettled = false;
    const fastReady = coldFast.file.ready(3_000).then(() => { fastSettled = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(fastSettled).toBe(false);
    fastFetch.resolve(jsonResponse(doc("2026-12-09T00:00:00Z", ["fast"])));
    await fastReady;
    expect(fastSettled).toBe(true);
    expect(coldFast.file.current().items).toEqual(["fast"]);

    const slowFetch = deferred<Response>();
    const coldSlow = createSubject({ fetch: vi.fn<typeof fetch>(() => slowFetch.promise) });
    let slowSettled = false;
    const slowReady = coldSlow.file.ready(500).then(() => { slowSettled = true; });
    await vi.advanceTimersByTimeAsync(499);
    expect(slowSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await slowReady;
    expect(slowSettled).toBe(true);
    expect(coldSlow.file.current()).toEqual(BUNDLED);
    slowFetch.resolve(jsonResponse(doc("2026-12-09T00:00:00Z", ["late"])));
    await coldSlow.file.refresh();
    expect(coldSlow.file.current().items).toEqual(["late"]);
  });
});
