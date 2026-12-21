import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "../shared/runtime-events.ts";
import { SYSTEM_PERMISSIONS, resolveSystemPermissions, type ResolvedSystemPermission, type SystemPermissionId } from "../shared/permissions.ts";
import { DEFAULT_LOCAL_CODESIGN_IDENTITY, inspectInstalledAppSigning, parseCodesignAuthority, prepareCodesignSigning } from "../scripts/desktop-delivery-fast.mjs";
import { primaryPermissionActionId } from "../src/components/SystemPermissionCard.tsx";
import { liveReplies, noteLiveReplyEvent, resetLiveReplies } from "../src/state/live-reply.ts";
import { createLocalUsageGithubReader } from "./local-usage-github.ts";
import { createLocalUsageProvider } from "./local-usage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { TurnAllowStore } from "./turn-allow.ts";
import { createTraceRecorder } from "./usage-trace/recorder.ts";
import { daysBetween, flushSpans, readSpans } from "./usage-trace/spans.ts";

const tempDirs: string[] = [];
const chinaDay = (ts: number) => new Date(ts + 8 * 3_600_000).toISOString().slice(0, 10);
const dayShift = (date: string, offset: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLocalUsageSnapshot(asOf: number, prs = 1) {
  const end = chinaDay(asOf);
  const zero = { prs: 0, knownPrs: 0, commits: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, newTokens: 0 };
  const daily = Array.from({ length: 31 }, (_, i) => ({
    day: dayShift(end, i - 30),
    tokenStatus: "ready",
    categories: {
      work: { prs, knownPrs: prs, commits: 2, input: 10, output: 4, cacheRead: 50, cacheWrite: 3, reasoning: 2, newTokens: 14 },
      personal: zero,
      unclassified: zero,
    },
  }));
  return {
    version: 1, updatedAt: asOf, timeZone: "Asia/Shanghai", status: "ready",
    sources: [{ status: "ok" }], prSources: [{ status: "ok" }],
    prCoverage: { work: "ready", personal: "ready", unclassified: "ready" }, daily,
  };
}

function makeGithubSnapshot(asOfIso: string, knownPrs = 1) {
  const endDay = chinaDay(Date.parse(asOfIso));
  const startDay = dayShift(endDay, -6);
  const srcId = "a".repeat(64);
  const repoId = "b".repeat(64);
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = dayShift(startDay, i);
    const count = day === endDay ? knownPrs : 0;
    return {
      day, capturedAt: asOfIso, status: "partial", inProgress: day === endDay,
      rawPrs: count, excludedForkPrs: 0, knownPrs: count, profilePrs: count, profileCommits: count, chinaCommits: null,
      repositories: day === endDay ? [{ id: repoId, name: "example/repo", category: "work", knownPrs: count, profileCommits: count }] : [],
    };
  });
  return {
    version: 1, metricDefinition: "github-profile-v1", qualification: "nonfork-at-capture",
    asOfAt: asOfIso, capturedAt: asOfIso,
    dateBasis: { prs: "created-at/Asia-Shanghai", commits: "github-profile-day" },
    operationWindow: { timeZone: "Asia/Shanghai", startDay, endDay, todayPartial: true },
    activeSourceIds: [srcId],
    sources: [{ id: srcId, host: "github.com", status: "partial", hasRestrictedContributions: false, restrictedContributions: 0, account: srcId, days }],
  };
}

afterEach(async () => {
  resetLiveReplies();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) await removeTempDir(dir);
});

describe("TurnAllowStore per-turn and late-response boundaries", () => {
  it("clears only the targeted turnId on a thread and ignores late responses after consumePending", () => {
    const store = new TurnAllowStore();
    store.grant("thread-1", "turn-old", "tool:claude:read");
    store.stagePending("thread-1", "req-old", "turn-old", "tool:claude:grep");
    store.grant("thread-1", "turn-new", "tool:claude:read");
    store.stagePending("thread-1", "req-new", "turn-new", "tool:claude:glob");

    store.clearTurn("thread-1", "turn-old");
    expect(store.allows("thread-1", "turn-old", "tool:claude:read")).toBe(false);
    expect(store.consumePending("thread-1", "req-old")).toBeUndefined();
    expect(store.allows("thread-1", "turn-new", "tool:claude:read")).toBe(true);

    expect(store.consumePending("thread-1", "req-new")?.turnId).toBe("turn-new");
    const latePending = store.consumePending("thread-1", "req-new");
    store.grantIfAllowed(latePending, true, "allowed-once", "allow", true);
    expect(store.allows("thread-1", "turn-new", "tool:claude:glob")).toBe(false);
  });
});

describe("Usage reader stat cache invalidation, trace LRU, and live-reply bounds", () => {
  it("drops cached usage snapshots on ENOENT or corrupt JSON, recovers on rewrite, and flips github stale on day rollover", async () => {
    const dir = await makeTempDir("omb-qa-usage-");
    const localFile = join(dir, "latest.json");
    const ghFile = join(dir, "github-profile-v1.json");
    const asOfIso = "2026-06-15T15:55:00.000Z";
    const asOf = Date.parse(asOfIso);
    let nowMs = asOf + 60_000;

    await writeFile(localFile, JSON.stringify(makeLocalUsageSnapshot(asOf, 2)));
    await writeFile(ghFile, JSON.stringify(makeGithubSnapshot(asOfIso, 3)));
    const provider = createLocalUsageProvider({
      file: localFile, mergedFile: join(dir, "absent-merged.json"),
      githubFile: join(dir, "absent-gh.json"), contributionsFile: join(dir, "absent-contrib.json"),
      teamPrProvider: { getOptional: async () => undefined }, now: () => nowMs,
    });
    const readGh = createLocalUsageGithubReader(ghFile, () => nowMs);
    const parseSpy = vi.spyOn(JSON, "parse");

    expect((await provider.get()).status).toBe("ready");
    expect((await readGh())?.status).toBe("partial");
    expect(parseSpy).toHaveBeenCalledTimes(2);

    nowMs = Date.parse("2026-06-15T16:02:00.000Z");
    expect((await readGh())?.status).toBe("stale");
    expect(parseSpy).toHaveBeenCalledTimes(2);

    nowMs = asOf + 120_000;
    await rm(localFile);
    await writeFile(ghFile, "{broken-json");
    expect((await provider.get()).status).toBe("stale");
    expect((await readGh())?.status).toBe("stale");

    await writeFile(localFile, JSON.stringify(makeLocalUsageSnapshot(asOf, 5)));
    await writeFile(ghFile, JSON.stringify(makeGithubSnapshot(asOfIso, 6)));
    const recoveredLocal = await provider.get();
    const recoveredGh = await readGh();
    expect(recoveredLocal.status).toBe("ready");
    expect(recoveredLocal.windows?.["1"].prs).toBe(5);
    expect(recoveredGh?.status).toBe("partial");
    expect(recoveredGh?.windows?.["1"].knownPrs).toBe(6);
  });

  it("keeps touched threadTotals in LRU order and sweeps live turns after 61s when live.size > 64", async () => {
    const dir = await makeTempDir("omb-qa-trace-");
    const t0 = Date.UTC(2026, 9, 22, 9, 0, 0);
    let clock = t0;
    let seq = 0;
    const ev = (threadId: string, turnId: string, ms: number, body: Record<string, unknown>): RuntimeEvent =>
      ({ eventId: `ev-${++seq}`, provider: "codex", threadId, turnId, createdAt: new Date(t0 + ms).toISOString(), ...body } as RuntimeEvent);

    const recorder = createTraceRecorder({ dataDir: dir, now: () => clock });
    for (let i = 0; i < 66; i += 1) recorder.observe(ev(`live-${i}`, "t1", 0, { type: "turn.started" }));
    clock = t0 + 30 * 60_000 + 1;
    recorder.observe(ev("live-0", "t1", 30 * 60_000 + 1, { type: "thread.token-usage.updated", input: 1, cachedInput: 0, output: 1 }));
    clock = t0 + 31 * 60_000 + 2;
    recorder.observe(ev("live-trigger", "t1", 31 * 60_000 + 2, { type: "turn.started" }));
    expect(recorder.liveTurnOf("live-1")).toBeUndefined();

    for (let i = 0; i < 5_000; i += 1) {
      recorder.observe(ev(`codex-${i}`, "c1", 32 * 60_000, { type: "turn.started" }));
      recorder.observe(ev(`codex-${i}`, "c1", 32 * 60_000 + 1, { type: "thread.token-usage.updated", input: 100, cachedInput: 0, output: 10 }));
    }
    recorder.observe(ev("codex-0", "c2", 32 * 60_000 + 5, { type: "turn.started" }));
    recorder.observe(ev("codex-0", "c2", 32 * 60_000 + 6, { type: "thread.token-usage.updated", input: 150, cachedInput: 0, output: 20 }));
    recorder.observe(ev("codex-0", "c2", 32 * 60_000 + 7, { type: "turn.completed", ok: true }));
    recorder.observe(ev("codex-5000", "c1", 32 * 60_000 + 8, { type: "turn.started" }));
    recorder.observe(ev("codex-5000", "c1", 32 * 60_000 + 9, { type: "thread.token-usage.updated", input: 10, cachedInput: 0, output: 1 }));
    await flushSpans(dir);
    const spans = (await readSpans(dir, daysBetween(t0, t0 + 35 * 60_000), new Set(["codex-0:c2"]))).get("codex-0:c2")!;
    expect(spans.find((s) => s.kind === "step")?.tokens).toMatchObject({ input: 50, output: 10 });
  });

  it("preserves LRU-touched live-reply threads and skips empty turnMeta creation", () => {
    let seq = 0;
    const send = (threadId: string, body: Record<string, unknown>) =>
      noteLiveReplyEvent({ eventId: `lr-${++seq}`, provider: "claudeAgent", threadId, createdAt: "2026-11-11T12:00:00.000Z", ...body } as RuntimeEvent);

    send("t-0", { type: "turn.started", turnId: "turn-0", replyToId: "u-0" });
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "hi ", turnId: "turn-0", itemId: "i-0" });
    for (let i = 1; i < 200; i += 1) {
      send(`t-${i}`, { type: "turn.started", turnId: "turn-1" });
      send(`t-${i}`, { type: "content.delta", streamKind: "assistant_text", delta: "ok ", turnId: "turn-1", itemId: `i-${i}` });
    }
    send("t-0", { type: "content.delta", streamKind: "assistant_text", delta: "there ", turnId: "turn-0", itemId: "i-0" });
    send("t-200", { type: "content.delta", streamKind: "assistant_text", delta: "new ", turnId: "turn-1", itemId: "i-200" });
    expect(liveReplies("t-1")).toEqual([]);
    expect(liveReplies("t-0")[0]?.replyToId).toBe("u-0");
  });
});

describe("macOS Automation pending state transitions and primary action fallback", () => {
  it("keeps automation pending on single missing prerequisite, transitions across recovery, and skips pending in primary action", () => {
    const automationStatus = (context: Parameters<typeof resolveSystemPermissions>[0]) =>
      resolveSystemPermissions(context).find((entry) => entry.definition.id === "automation")?.status;

    expect(automationStatus({ platform: "darwin", desktopBridge: true, localComputer: { available: false, reasonCode: "permissions-required", message: "Accessibility required" } })).toBe("pending");
    expect(automationStatus({ platform: "darwin", desktopBridge: true, localComputer: { available: false, reasonCode: "permissions-required", message: "Screen Recording required" } })).toBe("pending");
    expect(automationStatus({ platform: "darwin", desktopBridge: true, localComputer: { available: false, reasonCode: "permissions-required", message: "Apple events (-1743)" } })).toBe("missing");
    expect(automationStatus({ platform: "darwin", desktopBridge: true, localComputer: { available: true } })).toBe("granted");
    expect(automationStatus({ platform: "darwin", desktopBridge: true, localComputer: { available: true }, missingHints: new Set<SystemPermissionId>(["automation"]) })).toBe("missing");

    const makeEntry = (id: SystemPermissionId, status: ResolvedSystemPermission["status"]): ResolvedSystemPermission => ({
      definition: SYSTEM_PERMISSIONS.find((item) => item.id === id)!, status, highlighted: false,
    });
    expect(primaryPermissionActionId([makeEntry("automation", "pending"), makeEntry("microphone", "unavailable")], true, true)).toBe("microphone");
  });
});

describe("Codesign authority parsing, inspection error handling, and explicitKeychain guard", () => {
  it("handles mixed/multi-chain codesign output, spawn failures, and refuses fallback for explicitKeychain", () => {
    expect(parseCodesignAuthority("Authority=Leaf Cert\nAuthority=Root CA\n")).toEqual({ stable: true, authority: "Leaf Cert", adhoc: false });
    expect(parseCodesignAuthority("Authority=Leaf Cert\nSignature=adhoc\n")).toEqual({ stable: false, authority: "Leaf Cert", adhoc: true });
    expect(parseCodesignAuthority("Authority=   \n")).toEqual({ stable: false, authority: null, adhoc: false });

    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true, spawn: () => ({ error: new Error("ENOENT"), status: null, stderr: "", stdout: "" }) as never,
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: false });
    expect(inspectInstalledAppSigning("/Applications/MausBot.app", {
      fileExists: () => true, spawn: () => { throw new Error("spawn exploded"); },
    })).toEqual({ exists: true, stable: false, authority: null, adhoc: false });

    expect(() => prepareCodesignSigning(
      { identity: DEFAULT_LOCAL_CODESIGN_IDENTITY, stable: true, source: "dedicated-keychain", explicitKeychain: true, keychain: "/tmp/custom.keychain-db", passFile: "/tmp/custom.pass" },
      { fileExists: () => true, readFile: () => "pw\n", spawn: () => ({ status: 51, stderr: "", stdout: "", error: undefined }) as never, allowAdhocFallback: true, installedAppStable: false },
    )).toThrow(/Failed to unlock dedicated codesign keychain/);

    expect(() => prepareCodesignSigning(
      { identity: "-", stable: false, source: "adhoc" },
      { targetApp: "/Applications/MausBot.app", inspectAppSigning: () => ({ exists: true, stable: true, authority: DEFAULT_LOCAL_CODESIGN_IDENTITY, adhoc: false }) },
    )).toThrow(/--allow-adhoc-fallback/);
  });
});
