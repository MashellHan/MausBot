import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { passwordKey } from "./workspace-backup-common.ts";
import { JOB_SCHEMA_SQL, jobsBaseDir, openJobDb } from "./workspace-backup-job-store.ts";
import { WorkspaceBackupJobManager } from "./workspace-backup-jobs.ts";
import { NO_ROOM_TEXT } from "./workspace-backup-transfer.ts";
import { computeKeyCheck } from "./workspace-backup-v2-format.ts";

const PASSWORD = "test-backup-password-123";
const TIMEOUT_MS = 120_000;
const dirs: string[] = [];
const managers: WorkspaceBackupJobManager[] = [];

function makeTempDir(prefix = "omb-backup-jobs-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeManager(dataDir: string, extra: Partial<ConstructorParameters<typeof WorkspaceBackupJobManager>[0]> = {}): WorkspaceBackupJobManager {
  const manager = new WorkspaceBackupJobManager({ dataDir, appVersion: "0.1.0-test", chunkMaxEntries: 10, ...extra });
  managers.push(manager);
  return manager;
}

function seedWorkspace(dataDir: string): void {
  writeFileSync(join(dataDir, "bots.json"), JSON.stringify([{ id: "bot-1", threadId: "t-1" }]));
  writeFileSync(join(dataDir, "groups.json"), JSON.stringify([]));
  const wsDir = join(dataDir, "workspaces", "bot-1");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "note.txt"), "backup payload");
}

async function seedPersistedJob(
  dataDir: string,
  opts: { jobId?: string; requestId?: string; owner?: string; status: string; phase?: string; expiresAt?: number; commitCore?: boolean },
): Promise<{ jobId: string; requestId: string; jobDir: string }> {
  const jobId = opts.jobId ?? randomUUID();
  const requestId = opts.requestId ?? randomUUID();
  const owner = opts.owner ?? "owner-a";
  const jobDir = join(jobsBaseDir(dataDir, true), jobId);
  mkdirSync(join(jobDir, "chunks"), { recursive: true });
  const salt = randomBytes(16);
  const key = await passwordKey(PASSWORD, salt);
  const keyCheck = computeKeyCheck(key, jobId, salt);
  key.fill(0);
  const now = Date.now();
  const counters = {
    skippedLinks: 0, skippedDependencies: 0, skippedWorkLinks: 0, copiedLinks: 0,
    leftLinks: [], leftProfiles: [], moved: [], walked: [],
    bots: 1, groups: 0, threads: 0, messages: 0, concurrentSkipped: 0, concurrentExamples: [],
  };
  const db = new DatabaseSync(join(jobDir, "state.db"));
  try {
    db.exec(JOB_SCHEMA_SQL);
    db.prepare(
      `INSERT INTO job (id, request_id, owner, status, phase, created_at, created_at_iso, updated_at, expires_at,
        salt_hex, key_check, source_data_dir, app_version, client_state_json, counters_json, strict_quiesce, chunk_max_entries, chunk_max_bytes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0.1.0-test', '{}', ?, 0, 10, 1048576)`,
    ).run(jobId, requestId, owner, opts.status, opts.phase ?? "scanning", now, new Date(now).toISOString(), now, opts.expiresAt ?? now + 60_000, salt.toString("hex"), keyCheck, dataDir, JSON.stringify(counters));
    if (opts.commitCore !== false) {
      db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, cipher_bytes, cipher_sha256, file_name, committed_at) VALUES (0, 'core', 'committed', 1, 1, 0, 10, 64, ?, '000000.ombpart', ?)").run("a".repeat(64), now);
    }
  } finally {
    db.close();
  }
  return { jobId, requestId, jobDir };
}

async function waitUntilReady(manager: WorkspaceBackupJobManager, owner: string, requestId: string) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const status = manager.getStatus(owner, requestId);
    if (status && status.state !== "running") return status;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for backup job");
    await new Promise((r) => setTimeout(r, 25));
  }
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("WorkspaceBackupJobManager", () => {
  it("recovers running jobs to paused_needs_key, cleans tmp files, and sweeps corrupted job dirs on startup", async () => {
    const dataDir = makeTempDir();
    const { jobId, requestId, jobDir } = await seedPersistedJob(dataDir, { status: "running", phase: "packing" });
    writeFileSync(join(jobDir, "chunks", "000001.ombpart.tmp"), "partial");
    mkdirSync(join(jobDir, "core-stage"), { recursive: true });
    const badDir = join(jobsBaseDir(dataDir, true), randomUUID());
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "junk.txt"), "no db");

    const manager = makeManager(dataDir);
    const status = manager.getStatus("owner-a", requestId);
    expect(status).toMatchObject({ state: "paused_needs_key", pauseReason: "interrupted", resumable: true });
    expect(existsSync(join(jobDir, "chunks", "000001.ombpart.tmp"))).toBe(false);
    expect(existsSync(join(jobDir, "core-stage"))).toBe(false);
    expect(existsSync(badDir)).toBe(false);

    const db = openJobDb(jobDir, true);
    try {
      const row = db.prepare("SELECT status, pause_reason FROM job WHERE id = ?").get(jobId) as { status: string; pause_reason: string };
      expect(row).toEqual({ status: "paused_needs_key", pause_reason: "interrupted" });
    } finally {
      db.close();
    }
  });

  it("enforces disk space preflight and strict owner isolation across status, active, and download", async () => {
    const dataDir = makeTempDir();
    seedWorkspace(dataDir);
    const lowDisk = makeManager(dataDir, { freeBytes: () => 64 * 1024 ** 2 - 1 });
    await expect(lowDisk.start({
      requestId: randomUUID(), owner: "owner-a", password: PASSWORD, clientState: {}, exclusive: (work) => work(),
    })).rejects.toMatchObject({ message: NO_ROOM_TEXT, status: 413 });

    const manager = makeManager(dataDir, { freeBytes: () => 512 * 1024 ** 2 });
    const requestId = randomUUID();
    await manager.start({ requestId, owner: "owner-a", password: PASSWORD, clientState: {}, exclusive: (work) => work() });
    const done = await waitUntilReady(manager, "owner-a", requestId);
    expect(done.state).toBe("ready");
    if (done.state !== "ready") return;

    expect(manager.getStatus("owner-b", requestId)).toBeNull();
    expect(manager.getActiveForOwner("owner-b")).toBeNull();
    expect(manager.getActiveForOwner("owner-a")?.requestId).toBe(requestId);
    expect(manager.getDownload(done.id, "owner-b")).toBeNull();
  }, TIMEOUT_MS);

  it("returns downloadable V2 archive segments, updates expiry, and defers deletion until release and sweep", async () => {
    const dataDir = makeTempDir();
    seedWorkspace(dataDir);
    const manager = makeManager(dataDir, { readyTtlMs: 5_000 });
    const requestId = randomUUID();
    await manager.start({ requestId, owner: "owner-a", password: PASSWORD, clientState: {}, exclusive: (work) => work() });
    const done = await waitUntilReady(manager, "owner-a", requestId);
    expect(done.state).toBe("ready");
    if (done.state !== "ready") return;

    const download = manager.getDownload(done.id, "owner-a");
    expect(download).not.toBeNull();
    if (!download) return;
    expect(download.totalBytes).toBeGreaterThan(0);
    expect(download.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(download.segments.length).toBeGreaterThanOrEqual(4);
    download.touchExpiry();

    const jobDir = join(jobsBaseDir(dataDir), done.id);
    const wdb = openJobDb(jobDir);
    try {
      wdb.prepare("UPDATE job SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, done.id);
    } finally {
      wdb.close();
    }

    manager.sweep();
    expect(existsSync(jobDir)).toBe(true);
    download.release();
    manager.sweep();
    expect(existsSync(jobDir)).toBe(false);
  }, TIMEOUT_MS);

  it("validates resume passwords with lockout, supports cancel, enforces maxJobs quota, and shuts down cleanly", async () => {
    const dataDir = makeTempDir();
    seedWorkspace(dataDir);
    await seedPersistedJob(dataDir, { status: "failed", owner: "owner-a" });
    await seedPersistedJob(dataDir, { status: "failed", owner: "owner-a" });
    const paused = await seedPersistedJob(dataDir, { status: "paused_needs_key", phase: "scanning", owner: "owner-a" });

    const manager = makeManager(dataDir, { maxJobs: 3 });
    for (let i = 0; i < 3; i++) {
      await expect(manager.resume({ owner: "owner-a", requestId: paused.requestId, password: `wrong-backup-password-${i}` }))
        .rejects.toMatchObject({ status: 400 });
    }
    await expect(manager.resume({ owner: "owner-a", requestId: paused.requestId, password: PASSWORD }))
      .rejects.toMatchObject({ status: 429 });

    const paused2 = await seedPersistedJob(dataDir, { status: "paused_needs_key", phase: "scanning", owner: "owner-b" });
    const manager2 = makeManager(dataDir, { maxJobs: 3 });
    const resumed = await manager2.resume({ owner: "owner-b", requestId: paused2.requestId, password: PASSWORD });
    expect(["running", "ready"]).toContain(resumed.state);
    const finished = await waitUntilReady(manager2, "owner-b", paused2.requestId);
    expect(finished.state).toBe("ready");

    await manager2.cancel("owner-b", paused2.requestId);
    expect(manager2.getStatus("owner-b", paused2.requestId)).toBeNull();
    expect(existsSync(paused2.jobDir)).toBe(false);

    const quotaDir = makeTempDir();
    seedWorkspace(quotaDir);
    await seedPersistedJob(quotaDir, { status: "failed" });
    await seedPersistedJob(quotaDir, { status: "failed" });
    const quotaMgr = makeManager(quotaDir, { maxJobs: 2 });
    const req3 = randomUUID();
    await quotaMgr.start({ requestId: req3, owner: "owner-a", password: PASSWORD, clientState: {}, exclusive: (work) => work() });
    expect((await waitUntilReady(quotaMgr, "owner-a", req3)).state).toBe("ready");
    await quotaMgr.shutdown();
    expect(quotaMgr.hasActiveWork()).toBe(false);
  }, TIMEOUT_MS);
});
