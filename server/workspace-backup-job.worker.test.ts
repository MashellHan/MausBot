import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { JOB_SCHEMA_SQL } from "./workspace-backup-job-store.ts";
import { snapshotCoreChunk } from "./workspace-backup-scanner.ts";
import { computeKeyCheck } from "./workspace-backup-v2-format.ts";

const WORKER_URL = new URL("./workspace-backup-job.worker.ts", import.meta.url);
const TIMEOUT_MS = 120_000;
const dirs: string[] = [];

function makeTempDir(prefix = "omb-job-worker-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function seedJobDb(opts: {
  dataDir: string; jobDir: string; jobId: string; masterKey: Buffer;
  phase?: string; strictQuiesce?: boolean; withJobRow?: boolean;
}): { salt: Buffer } {
  const salt = randomBytes(16);
  mkdirSync(join(opts.jobDir, "chunks"), { recursive: true });
  const db = new DatabaseSync(join(opts.jobDir, "state.db"));
  const counters = { skippedLinks: 0, skippedDependencies: 0, skippedWorkLinks: 0, copiedLinks: 0, leftLinks: [], leftProfiles: [], moved: [], walked: [], bots: 1, groups: 0, threads: 0, messages: 0, concurrentSkipped: 0, concurrentExamples: [] };
  try {
    db.exec(JOB_SCHEMA_SQL);
    if (opts.withJobRow !== false) {
      const now = Date.now();
      db.prepare(
        `INSERT INTO job (id, request_id, owner, status, phase, created_at, created_at_iso, updated_at, expires_at,
          salt_hex, key_check, source_data_dir, app_version, client_state_json, counters_json, strict_quiesce, chunk_max_entries, chunk_max_bytes)
         VALUES (?, ?, 'owner-a', 'running', ?, ?, ?, ?, ?, ?, ?, ?, '0.1.0-test', '{}', ?, ?, 10, 1048576)`,
      ).run(
        opts.jobId, randomUUID(), opts.phase ?? "scanning", now, new Date(now).toISOString(), now, now + 60_000,
        salt.toString("hex"), computeKeyCheck(opts.masterKey, opts.jobId, salt), opts.dataDir,
        JSON.stringify(counters), opts.strictQuiesce ? 1 : 0,
      );
    }
  } finally { db.close(); }
  return { salt };
}

async function runWorker(workerData: Record<string, unknown>) {
  const messages: Array<Record<string, unknown>> = [];
  const worker = new Worker(WORKER_URL, { workerData, execArgv: [] });
  await new Promise<void>((resolve, reject) => {
    worker.on("message", (msg: Record<string, unknown>) => messages.push(msg));
    worker.once("error", reject);
    worker.once("exit", () => resolve());
  });
  return messages;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("workspace-backup-job.worker", () => {
  it("fails with missing job state error and zeroes shared masterKey buffer", async () => {
    const dataDir = makeTempDir();
    const jobDir = join(dataDir, "job");
    const jobId = randomUUID();
    const sharedKey = new Uint8Array(new SharedArrayBuffer(32)).fill(0x5a);
    seedJobDb({ dataDir, jobDir, jobId, masterKey: Buffer.from(sharedKey), withJobRow: false });

    const messages = await runWorker({
      dataDir, jobDir, jobId, masterKey: sharedKey,
      controlBuffer: new SharedArrayBuffer(4), strictQuiesce: false, chunkMaxEntries: 10, chunkMaxBytes: 1048576,
    });
    expect(messages.at(-1)).toEqual({ type: "done", outcome: "failed", error: "Backup job state is missing." });
    expect(sharedKey.every((b) => b === 0)).toBe(true);
  }, TIMEOUT_MS);

  it("runs scanning, packing, and finalizing end-to-end and cleans core-stage", async () => {
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, "bots.json"), JSON.stringify([{ id: "bot-1", threadId: "t-1" }]));
    writeFileSync(join(dataDir, "groups.json"), JSON.stringify([]));
    mkdirSync(join(dataDir, "workspaces", "bot-1"), { recursive: true });
    writeFileSync(join(dataDir, "workspaces", "bot-1", "hello.txt"), "worker-payload");

    const jobDir = join(dataDir, "job");
    const jobId = randomUUID();
    const masterKey = randomBytes(32);
    const { salt } = seedJobDb({ dataDir, jobDir, jobId, masterKey, phase: "scanning" });
    mkdirSync(join(jobDir, "core-stage"), { recursive: true });
    const db = new DatabaseSync(join(jobDir, "state.db"));
    try { await snapshotCoreChunk({ db, dataDir, jobDir, jobId, salt, masterKey }); } finally { db.close(); }

    const messages = await runWorker({
      dataDir, jobDir, jobId, masterKey: new Uint8Array(masterKey),
      controlBuffer: new SharedArrayBuffer(4), strictQuiesce: false, chunkMaxEntries: 10, chunkMaxBytes: 1048576,
    });
    expect(messages.some((m) => m.type === "progress")).toBe(true);
    expect(messages.at(-1)).toMatchObject({ type: "done", outcome: "ready" });
    expect(existsSync(join(jobDir, "chunks", "index.ombpart"))).toBe(true);
    expect(existsSync(join(jobDir, "core-stage"))).toBe(false);

    const checkDb = new DatabaseSync(join(jobDir, "state.db"), { readOnly: true });
    try {
      const row = checkDb.prepare("SELECT status, header_hex, footer_hex, etag, total_archive_bytes FROM job WHERE id = ?").get(jobId) as {
        status: string; header_hex: string; footer_hex: string; etag: string; total_archive_bytes: number;
      };
      expect(row.status).toBe("ready");
      expect(row.header_hex.length).toBeGreaterThan(0);
      expect(row.footer_hex.length).toBeGreaterThan(0);
      expect(row.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
      expect(row.total_archive_bytes).toBeGreaterThan(0);
    } finally { checkDb.close(); }
  }, TIMEOUT_MS);

  it("handles control buffer pause and cancel interruptions", async () => {
    for (const [signal, expected] of [[1, "paused"], [2, "cancelled"]] as const) {
      const dataDir = makeTempDir();
      const jobDir = join(dataDir, "job");
      const jobId = randomUUID();
      const masterKey = randomBytes(32);
      seedJobDb({ dataDir, jobDir, jobId, masterKey, phase: "scanning" });
      const controlBuffer = new SharedArrayBuffer(4);
      Atomics.store(new Int32Array(controlBuffer), 0, signal);

      const messages = await runWorker({
        dataDir, jobDir, jobId, masterKey: new Uint8Array(masterKey),
        controlBuffer, strictQuiesce: false, chunkMaxEntries: 10, chunkMaxBytes: 1048576,
      });
      expect(messages.at(-1)).toEqual({ type: "done", outcome: expected });
      const db = new DatabaseSync(join(jobDir, "state.db"), { readOnly: true });
      try {
        expect((db.prepare("SELECT status FROM job WHERE id = ?").get(jobId) as { status: string }).status).toBe(expected);
      } finally { db.close(); }
    }
  }, TIMEOUT_MS);

  it("skips vanished files when strictQuiesce is false and fails when strictQuiesce is true", async () => {
    for (const strictQuiesce of [false, true]) {
      const dataDir = makeTempDir();
      const jobDir = join(dataDir, "job");
      const jobId = randomUUID();
      const masterKey = randomBytes(32);
      seedJobDb({ dataDir, jobDir, jobId, masterKey, phase: "packing", strictQuiesce });
      const db = new DatabaseSync(join(jobDir, "state.db"));
      try {
        db.prepare("INSERT INTO chunks (chunk_index, kind, status, entries_count, files_count, dirs_count, plain_bytes, file_name) VALUES (1, 'bulk', 'pending', 1, 1, 0, 12, '000001.ombpart')").run();
        db.prepare("INSERT INTO entries (path, path_lower, fs_path, type, size, mode, chunk_index) VALUES ('workspaces/bot-1/vanished.txt', 'workspaces/bot-1/vanished.txt', ?, 'file', 12, 384, 1)")
          .run(join(dataDir, "workspaces", "bot-1", "vanished.txt"));
      } finally { db.close(); }

      const messages = await runWorker({
        dataDir, jobDir, jobId, masterKey: new Uint8Array(masterKey),
        controlBuffer: new SharedArrayBuffer(4), strictQuiesce, chunkMaxEntries: 10, chunkMaxBytes: 1048576,
      });
      const last = messages.at(-1) as { outcome: string; error?: string; summary?: { warnings: string[] } };
      if (strictQuiesce) {
        expect(last.outcome).toBe("failed");
        expect(last.error).toMatch(/workspace file changed during backup/i);
      } else {
        expect(last.outcome).toBe("ready");
        expect(last.summary?.warnings.some((w) => w.includes("changed or were removed"))).toBe(true);
      }
    }
  }, TIMEOUT_MS);
});
