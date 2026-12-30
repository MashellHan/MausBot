import type { DatabaseSync } from "node:sqlite";

import { escapeNotes, quoteInNote } from "./peer-provenance.ts";
import { RESTART_RECOVERY_DEFAULTS, type RestartRecoveryConfig } from "./restart-recovery-config.ts";
import { serverLine, type ServerLineKey } from "./server-lines.ts";

export type BackgroundTaskKind = "subagent" | "self_thread" | "background_command";
export type BackgroundTaskStatus = "running" | "interrupted" | "recovered" | "completed" | "failed" | "expired" | "dismissed";

export interface BackgroundTaskRecord {
  id: string;
  parentBotId: string;
  parentThreadId: string;
  childBotId: string | null;
  childThreadId: string | null;
  turnId: string | null;
  itemId: string | null;
  kind: BackgroundTaskKind;
  role: string;
  taskSummary: string;
  workingDir: string;
  status: BackgroundTaskStatus;
  recoveryAttempts: number;
  maxRecoveries: number;
  startedAt: number;
  updatedAt: number;
  interruptedAt: number | null;
  recoveredAt: number | null;
  completedAt: number | null;
  errorText: string | null;
}

export interface TrackStartInput {
  id: string;
  parentBotId: string;
  parentThreadId: string;
  childBotId?: string | null;
  childThreadId?: string | null;
  turnId?: string | null;
  itemId?: string | null;
  kind: BackgroundTaskKind;
  role?: string;
  taskSummary?: string;
  workingDir: string;
  maxAutoRecoveries?: number;
  maxRecoveries?: number;
  now?: number;
}

export interface BootRecoveryGroup {
  parentBotId: string;
  parentThreadId: string;
  tasks: BackgroundTaskRecord[];
}

export interface BootRecoveryPlan {
  wakeups: BootRecoveryGroup[];
  notices: Array<BootRecoveryGroup & { reason: "disabled" | "thread_opt_out" | "expired" | "limit_reached" }>;
  skippedOwned: BackgroundTaskRecord[];
  expiredCount: number;
}

export interface RestartRecoveryStoreDeps {
  database(): DatabaseSync;
  write<T>(fn: (db: DatabaseSync) => T): T;
  now?: () => number;
}

export interface ClassifiedBackgroundTool {
  kind: BackgroundTaskKind;
  role: string;
  taskSummary: string;
  /** True for async launcher tools (e.g. `invoke_subagent`) whose tool call finishes as soon as the worker starts. */
  asyncLaunch?: boolean;
}

const PRUNE_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
const TERMINAL_STATUSES = ["completed", "failed", "expired", "dismissed", "recovered"] as const;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS background_tasks (
  id TEXT PRIMARY KEY,
  parent_bot_id TEXT NOT NULL,
  parent_thread_id TEXT NOT NULL,
  child_bot_id TEXT,
  child_thread_id TEXT,
  turn_id TEXT,
  item_id TEXT,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  task_summary TEXT NOT NULL DEFAULT '',
  working_dir TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  recovery_attempts INTEGER NOT NULL DEFAULT 0,
  max_recoveries INTEGER NOT NULL DEFAULT 3,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  interrupted_at INTEGER,
  recovered_at INTEGER,
  completed_at INTEGER,
  error_text TEXT
);
CREATE INDEX IF NOT EXISTS idx_bg_tasks_parent_status ON background_tasks(parent_thread_id, status);
CREATE INDEX IF NOT EXISTS idx_bg_tasks_status ON background_tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_bg_tasks_child_thread ON background_tasks(child_thread_id);
CREATE TABLE IF NOT EXISTS restart_recovery_threads (
  thread_id TEXT PRIMARY KEY,
  auto_recover INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
`;

type BackgroundTaskRow = {
  id: string;
  parent_bot_id: string;
  parent_thread_id: string;
  child_bot_id: string | null;
  child_thread_id: string | null;
  turn_id: string | null;
  item_id: string | null;
  kind: BackgroundTaskKind;
  role: string;
  task_summary: string;
  working_dir: string;
  status: BackgroundTaskStatus;
  recovery_attempts: number;
  max_recoveries: number;
  started_at: number;
  updated_at: number;
  interrupted_at: number | null;
  recovered_at: number | null;
  completed_at: number | null;
  error_text: string | null;
};

function rowToRecord(row: BackgroundTaskRow): BackgroundTaskRecord {
  return {
    id: row.id,
    parentBotId: row.parent_bot_id,
    parentThreadId: row.parent_thread_id,
    childBotId: row.child_bot_id,
    childThreadId: row.child_thread_id,
    turnId: row.turn_id,
    itemId: row.item_id,
    kind: row.kind,
    role: row.role,
    taskSummary: row.task_summary,
    workingDir: row.working_dir,
    status: row.status,
    recoveryAttempts: row.recovery_attempts,
    maxRecoveries: row.max_recoveries,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    interruptedAt: row.interrupted_at,
    recoveredAt: row.recovered_at,
    completedAt: row.completed_at,
    errorText: row.error_text,
  };
}

export function sanitizeRecoveryText(text: string, max = 280): string {
  return escapeNotes(quoteInNote(text, max));
}

function parseInputObject(input: unknown): Record<string, unknown> | null {
  if (!input) return null;
  if (typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function pickString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  const lowerIndex = new Map<string, string>();
  for (const existing of Object.keys(obj)) lowerIndex.set(existing.toLowerCase(), existing);
  for (const key of keys) {
    const actualKey = key in obj ? key : lowerIndex.get(key.toLowerCase());
    if (!actualKey) continue;
    const val = obj[actualKey];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function pickBoolean(obj: Record<string, unknown> | null, keys: readonly string[]): boolean {
  if (!obj) return false;
  const lowerIndex = new Map<string, string>();
  for (const existing of Object.keys(obj)) lowerIndex.set(existing.toLowerCase(), existing);
  for (const key of keys) {
    const actualKey = key in obj ? key : lowerIndex.get(key.toLowerCase());
    if (actualKey && obj[actualKey] === true) return true;
  }
  return false;
}

const SUBAGENT_TOOL_RE = /^(?:run\s+)?(?:[^\s]+(?:__|:|\.))?(?:task|agent|spawn_subagent|invoke_subagent|subagent)$/i;
const ASYNC_SUBAGENT_TOOL_RE = /^(?:run\s+)?(?:[^\s]+(?:__|:|\.))?(?:spawn_subagent|invoke_subagent)$/i;
const SHELL_TOOL_RE = /^(?:run\s+)?(?:[^\s]+(?:__|:|\.))?(?:bash|shell|exec_command|run_command|commandexecution|terminal)$/i;

export function classifyBackgroundTool(toolTitle: string, input: unknown): ClassifiedBackgroundTool | null {
  const title = toolTitle.trim();
  if (!title) return null;
  const obj = parseInputObject(input);
  const normalized = title.toLowerCase();

  if (SUBAGENT_TOOL_RE.test(normalized)) {
    const role = pickString(obj, ["subagent_type", "role", "type_name", "typename", "name"]) ?? title;
    const summary = pickString(obj, ["description", "prompt", "task"]) ?? role;
    const asyncLaunch = ASYNC_SUBAGENT_TOOL_RE.test(normalized)
      || pickBoolean(obj, ["run_in_background", "background", "async", "detached"]);
    return {
      kind: "subagent",
      role: sanitizeRecoveryText(role, 80),
      taskSummary: sanitizeRecoveryText(summary, 280),
      ...(asyncLaunch ? { asyncLaunch: true } : {}),
    };
  }

  const commandText = pickString(obj, ["command", "commandline", "cmd", "script"]);
  const hasBgFlag = pickBoolean(obj, ["run_in_background", "background", "detached", "is_background", "isdaemon"]);
  if (hasBgFlag && (SHELL_TOOL_RE.test(normalized) || commandText !== undefined)) {
    const role = pickString(obj, ["description", "role", "toolsummary"]) ?? "background shell";
    return {
      kind: "background_command",
      role: sanitizeRecoveryText(role, 80),
      taskSummary: sanitizeRecoveryText(commandText ?? title, 280),
    };
  }

  return null;
}

export function buildRecoveryWakeupPrompt(tasks: readonly BackgroundTaskRecord[]): string {
  const lines = tasks.map((task, idx) => {
    const label = task.kind === "self_thread" ? "parallel thread" : task.kind === "subagent" ? "subagent" : "background task";
    const where = task.workingDir ? `workingDir: ${sanitizeRecoveryText(task.workingDir, 300)}` : "workingDir: (default)";
    const target = task.childThreadId ? `, threadId: ${sanitizeRecoveryText(task.childThreadId, 80)}` : "";
    const role = sanitizeRecoveryText(task.role || task.kind, 80);
    const summary = sanitizeRecoveryText(task.taskSummary || "Interrupted task", 280);
    return `${idx + 1}. [${label}] role: ${role} — ${summary} (${where}${target})`;
  });
  return [
    "[From OpenMausBot (restart recovery)]",
    "OpenMausBot restarted while the following background tasks or subtasks were still running:",
    ...lines,
    "First inspect existing files, commits, or outputs in each workingDir above to verify what is already complete, avoid repeating finished steps, and then resume and finish the remaining work.",
  ].join("\n");
}

export function buildRecoveryBlockedNotice(
  tasks: readonly BackgroundTaskRecord[],
  reason: "disabled" | "thread_opt_out" | "expired" | "limit_reached",
  language?: string,
): string {
  const headerKey: ServerLineKey = reason === "limit_reached"
    ? "server.restartRecovery.blocked.limitReached"
    : reason === "expired"
      ? "server.restartRecovery.blocked.expired"
      : "server.restartRecovery.blocked.disabled";
  const header = serverLine(language, headerKey);
  const defaultFolder = serverLine(language, "server.restartRecovery.blocked.defaultFolder");
  const list = tasks.map(t => `• ${sanitizeRecoveryText(t.role || t.kind, 60)}: ${sanitizeRecoveryText(t.taskSummary, 160)} (${sanitizeRecoveryText(t.workingDir || defaultFolder, 160)})`).join("\n");
  const footer = serverLine(language, "server.restartRecovery.blocked.replyToContinue");
  return `${header}\n${list}\n${footer}`;
}

export class RestartRecoveryStore {
  private readonly deps: RestartRecoveryStoreDeps;
  private preparedDb: DatabaseSync | null = null;
  private readonly now: () => number;

  constructor(deps: RestartRecoveryStoreDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private ensureDb(): DatabaseSync {
    const db = this.deps.database();
    if (this.preparedDb !== db) {
      db.exec(SCHEMA_SQL);
      this.preparedDb = db;
    }
    return db;
  }

  private write<T>(fn: (db: DatabaseSync) => T): T {
    this.ensureDb();
    return this.deps.write(fn);
  }

  trackStart(input: TrackStartInput): BackgroundTaskRecord {
    const ts = input.now ?? this.now();
    const record: BackgroundTaskRecord = {
      id: input.id,
      parentBotId: input.parentBotId,
      parentThreadId: input.parentThreadId,
      childBotId: input.childBotId ?? null,
      childThreadId: input.childThreadId ?? null,
      turnId: input.turnId ?? null,
      itemId: input.itemId ?? null,
      kind: input.kind,
      role: sanitizeRecoveryText(input.role ?? input.kind, 80),
      taskSummary: sanitizeRecoveryText(input.taskSummary ?? "", 280),
      workingDir: input.workingDir,
      status: "running",
      recoveryAttempts: 0,
      maxRecoveries: input.maxAutoRecoveries ?? input.maxRecoveries ?? RESTART_RECOVERY_DEFAULTS.maxAutoRecoveries,
      startedAt: ts,
      updatedAt: ts,
      interruptedAt: null,
      recoveredAt: null,
      completedAt: null,
      errorText: null,
    };
    this.write((db) => {
      db.prepare(`
        INSERT INTO background_tasks (
          id, parent_bot_id, parent_thread_id, child_bot_id, child_thread_id,
          turn_id, item_id, kind, role, task_summary, working_dir, status,
          recovery_attempts, max_recoveries, started_at, updated_at,
          interrupted_at, recovered_at, completed_at, error_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, ?, ?, ?, NULL, NULL, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          task_summary = excluded.task_summary,
          working_dir = excluded.working_dir,
          status = 'running',
          completed_at = NULL,
          error_text = NULL
      `).run(
        record.id,
        record.parentBotId,
        record.parentThreadId,
        record.childBotId,
        record.childThreadId,
        record.turnId,
        record.itemId,
        record.kind,
        record.role,
        record.taskSummary,
        record.workingDir,
        record.maxRecoveries,
        record.startedAt,
        record.updatedAt,
      );
    });
    return record;
  }

  trackComplete(id: string, at?: number): boolean {
    const ts = at ?? this.now();
    return this.write((db) => {
      const res = db.prepare(`
        UPDATE background_tasks
        SET status = 'completed', completed_at = ?, updated_at = ?
        WHERE id = ? AND status IN ('running', 'interrupted', 'recovered')
      `).run(ts, ts, id);
      return Number(res.changes) > 0;
    });
  }

  trackFail(id: string, errorText?: string, at?: number): boolean {
    const ts = at ?? this.now();
    const cleanErr = errorText ? sanitizeRecoveryText(errorText, 240) : null;
    return this.write((db) => {
      const res = db.prepare(`
        UPDATE background_tasks
        SET status = 'failed', error_text = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND status IN ('running', 'interrupted', 'recovered')
      `).run(cleanErr, ts, ts, id);
      return Number(res.changes) > 0;
    });
  }

  markTurnSettled(threadId: string, ok: boolean, errorText?: string, at?: number, options?: { keepTaskIds?: ReadonlySet<string> }): number {
    const ts = at ?? this.now();
    const cleanErr = errorText ? sanitizeRecoveryText(errorText, 240) : null;
    const keepIds = options?.keepTaskIds && options.keepTaskIds.size > 0 ? [...options.keepTaskIds] : [];
    return this.write((db) => {
      // Child self-threads settle when their own turn completes.
      const childRes = db.prepare(`
        UPDATE background_tasks
        SET status = ?, error_text = COALESCE(?, error_text), completed_at = ?, updated_at = ?
        WHERE child_thread_id = ? AND status IN ('running', 'interrupted', 'recovered')
      `).run(ok ? "completed" : "failed", ok ? null : cleanErr, ts, ts, threadId);

      // In-turn tool/subagent rows do not survive past a normal turn completion, except async-launched workers
      // that continue running in the background after their launch turn ends.
      const keepClause = keepIds.length > 0 ? ` AND id NOT IN (${keepIds.map(() => "?").join(", ")})` : "";
      const toolRes = db.prepare(`
        UPDATE background_tasks
        SET status = ?, error_text = COALESCE(?, error_text), completed_at = ?, updated_at = ?
        WHERE parent_thread_id = ? AND kind IN ('subagent', 'background_command') AND status = 'running'${keepClause}
      `).run(ok ? "completed" : "failed", ok ? null : cleanErr, ts, ts, threadId, ...keepIds);

      // Recovery wakeups transition recovered rows to completed/failed once the parent recovery turn settles.
      const recoveredRes = db.prepare(`
        UPDATE background_tasks
        SET status = ?, error_text = COALESCE(?, error_text), completed_at = ?, updated_at = ?
        WHERE parent_thread_id = ? AND status = 'recovered'
      `).run(ok ? "completed" : "failed", ok ? null : cleanErr, ts, ts, threadId);

      return Number(childRes.changes) + Number(toolRes.changes) + Number(recoveredRes.changes);
    });
  }

  dismissThreadTasks(threadId: string, at?: number): number {
    const ts = at ?? this.now();
    return this.write((db) => {
      const res = db.prepare(`
        UPDATE background_tasks
        SET status = 'dismissed', updated_at = ?, completed_at = COALESCE(completed_at, ?)
        WHERE (parent_thread_id = ? OR child_thread_id = ?) AND status IN ('running', 'interrupted', 'recovered')
      `).run(ts, ts, threadId, threadId);
      return Number(res.changes);
    });
  }

  dismissTask(taskId: string, at?: number): boolean {
    const ts = at ?? this.now();
    return this.write((db) => {
      const res = db.prepare(`
        UPDATE background_tasks
        SET status = 'dismissed', updated_at = ?, completed_at = COALESCE(completed_at, ?)
        WHERE id = ? AND status IN ('running', 'interrupted', 'recovered')
      `).run(ts, ts, taskId);
      return Number(res.changes) > 0;
    });
  }

  deleteByBot(botId: string): number {
    return this.write((db) => {
      const res = db.prepare(`DELETE FROM background_tasks WHERE parent_bot_id = ? OR child_bot_id = ?`).run(botId, botId);
      return Number(res.changes);
    });
  }

  deleteByThread(threadId: string): number {
    return this.write((db) => {
      const res = db.prepare(`DELETE FROM background_tasks WHERE parent_thread_id = ? OR child_thread_id = ?`).run(threadId, threadId);
      db.prepare(`DELETE FROM restart_recovery_threads WHERE thread_id = ?`).run(threadId);
      return Number(res.changes);
    });
  }

  setThreadAutoRecover(threadId: string, enabled: boolean, at?: number): void {
    const ts = at ?? this.now();
    this.write((db) => {
      db.prepare(`
        INSERT INTO restart_recovery_threads (thread_id, auto_recover, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET auto_recover = excluded.auto_recover, updated_at = excluded.updated_at
      `).run(threadId, enabled ? 1 : 0, ts);
    });
  }

  getThreadAutoRecover(threadId: string): boolean {
    const db = this.ensureDb();
    const row = db.prepare(`SELECT auto_recover FROM restart_recovery_threads WHERE thread_id = ?`).get(threadId) as { auto_recover: number } | undefined;
    return row ? row.auto_recover === 1 : true;
  }

  getTask(taskId: string): BackgroundTaskRecord | null {
    const db = this.ensureDb();
    const row = db.prepare(`SELECT * FROM background_tasks WHERE id = ?`).get(taskId) as BackgroundTaskRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listTasks(filter: { threadId?: string; status?: BackgroundTaskStatus; limit?: number } = {}): BackgroundTaskRecord[] {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.threadId) {
      clauses.push(`(parent_thread_id = ? OR child_thread_id = ?)`);
      params.push(filter.threadId, filter.threadId);
    }
    if (filter.status) {
      clauses.push(`status = ?`);
      params.push(filter.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 500));
    params.push(limit);
    const rows = db.prepare(`SELECT * FROM background_tasks ${where} ORDER BY updated_at DESC, started_at DESC LIMIT ?`).all(...params) as BackgroundTaskRow[];
    return rows.map(rowToRecord);
  }

  pruneOldTasks(maxAgeMs = PRUNE_MAX_AGE_MS, at?: number): number {
    const cutoff = (at ?? this.now()) - maxAgeMs;
    const placeholders = TERMINAL_STATUSES.map(() => "?").join(", ");
    return this.write((db) => {
      const res = db.prepare(`DELETE FROM background_tasks WHERE status IN (${placeholders}) AND updated_at < ?`).run(...TERMINAL_STATUSES, cutoff);
      return Number(res.changes);
    });
  }

  /** Refunds one attempt when a recovered dispatch had to be deferred (e.g., thread blocked or queue failed). */
  revertRecovered(ids: readonly string[], at?: number): number {
    if (!ids.length) return 0;
    const ts = at ?? this.now();
    const placeholders = ids.map(() => "?").join(", ");
    return this.write((db) => {
      const res = db.prepare(`
        UPDATE background_tasks
        SET status = 'interrupted',
            recovery_attempts = MAX(0, recovery_attempts - 1),
            recovered_at = NULL,
            updated_at = ?
        WHERE id IN (${placeholders}) AND status = 'recovered'
      `).run(ts, ...ids);
      return Number(res.changes);
    });
  }

  /** Consumes eligible interrupted background tasks for a Runtime-owned thread so its restartNote carries their workingDir/roles without double-waking. */
  consumeInterruptedForThread(parentThreadId: string, config: RestartRecoveryConfig, at?: number): BackgroundTaskRecord[] {
    const ts = at ?? this.now();
    const maxAgeMs = config.maxAgeHours * 3_600_000;
    return this.write((db) => {
      db.prepare(`
        UPDATE background_tasks
        SET status = 'interrupted', interrupted_at = COALESCE(interrupted_at, ?)
        WHERE parent_thread_id = ? AND status IN ('running', 'recovered')
      `).run(ts, parentThreadId);

      const rows = db.prepare(`
        SELECT * FROM background_tasks
        WHERE parent_thread_id = ? AND status = 'interrupted'
        ORDER BY started_at ASC
      `).all(parentThreadId) as BackgroundTaskRow[];

      const consumed: BackgroundTaskRecord[] = [];
      for (const row of rows) {
        const record = rowToRecord(row);
        if (ts - (record.updatedAt || record.startedAt) > maxAgeMs) {
          db.prepare(`UPDATE background_tasks SET status = 'expired', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, record.id);
          continue;
        }
        const effectiveMax = Math.min(config.maxAutoRecoveries, record.maxRecoveries);
        if (!config.enabled || record.recoveryAttempts >= effectiveMax) {
          db.prepare(`UPDATE background_tasks SET status = 'dismissed', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, record.id);
          continue;
        }
        db.prepare(`
          UPDATE background_tasks
          SET status = 'recovered', recovery_attempts = recovery_attempts + 1, recovered_at = ?, updated_at = ?
          WHERE id = ?
        `).run(ts, ts, record.id);
        consumed.push({ ...record, status: "recovered", recoveryAttempts: record.recoveryAttempts + 1, recoveredAt: ts, updatedAt: ts });
      }
      return consumed;
    });
  }

  planBootReconciliation(options: {
    config: RestartRecoveryConfig;
    ownedThreadIds: ReadonlySet<string>;
    threadExists: (botId: string, threadId: string) => boolean;
    at?: number;
  }): BootRecoveryPlan {
    const ts = options.at ?? this.now();
    const maxAgeMs = options.config.maxAgeHours * 3_600_000;

    return this.write((db) => {
      db.prepare(`
        UPDATE background_tasks
        SET status = 'interrupted', interrupted_at = COALESCE(interrupted_at, ?)
        WHERE status IN ('running', 'recovered')
      `).run(ts);

      const rows = db.prepare(`
        SELECT * FROM background_tasks
        WHERE status = 'interrupted'
        ORDER BY parent_thread_id ASC, started_at ASC
      `).all() as BackgroundTaskRow[];

      const autoMap = new Map<string, boolean>();
      const optRows = db.prepare(`SELECT thread_id, auto_recover FROM restart_recovery_threads`).all() as Array<{ thread_id: string; auto_recover: number }>;
      for (const opt of optRows) autoMap.set(opt.thread_id, opt.auto_recover === 1);

      const byParent = new Map<string, BackgroundTaskRecord[]>();
      const skippedOwned: BackgroundTaskRecord[] = [];
      let expiredCount = 0;

      for (const row of rows) {
        const task = rowToRecord(row);
        if (!options.threadExists(task.parentBotId, task.parentThreadId)) {
          db.prepare(`UPDATE background_tasks SET status = 'dismissed', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, task.id);
          continue;
        }
        if (options.ownedThreadIds.has(task.parentThreadId)) {
          skippedOwned.push(task);
          continue;
        }
        const key = `${task.parentBotId}\0${task.parentThreadId}`;
        const list = byParent.get(key) ?? [];
        list.push(task);
        byParent.set(key, list);
      }

      const wakeups: BootRecoveryPlan["wakeups"] = [];
      const notices: BootRecoveryPlan["notices"] = [];

      for (const tasks of byParent.values()) {
        const { parentBotId, parentThreadId } = tasks[0]!;
        const fresh: BackgroundTaskRecord[] = [];
        const expired: BackgroundTaskRecord[] = [];
        for (const task of tasks) {
          const anchor = task.updatedAt || task.startedAt;
          if (ts - anchor > maxAgeMs) {
            db.prepare(`UPDATE background_tasks SET status = 'expired', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, task.id);
            expiredCount += 1;
            expired.push({ ...task, status: "expired", updatedAt: ts, completedAt: ts });
          } else {
            fresh.push(task);
          }
        }

        if (fresh.length === 0) {
          if (expired.length > 0) notices.push({ parentBotId, parentThreadId, tasks: expired, reason: "expired" });
          continue;
        }

        if (!options.config.enabled) {
          for (const t of fresh) db.prepare(`UPDATE background_tasks SET status = 'dismissed', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, t.id);
          notices.push({ parentBotId, parentThreadId, tasks: fresh, reason: "disabled" });
          continue;
        }

        if (autoMap.get(parentThreadId) === false) {
          for (const t of fresh) db.prepare(`UPDATE background_tasks SET status = 'dismissed', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, t.id);
          notices.push({ parentBotId, parentThreadId, tasks: fresh, reason: "thread_opt_out" });
          continue;
        }

        const eligible: BackgroundTaskRecord[] = [];
        const exhausted: BackgroundTaskRecord[] = [];
        for (const task of fresh) {
          const effectiveMax = Math.min(options.config.maxAutoRecoveries, task.maxRecoveries);
          if (task.recoveryAttempts < effectiveMax) eligible.push(task);
          else exhausted.push(task);
        }

        if (eligible.length > 0) {
          const recovered: BackgroundTaskRecord[] = [];
          for (const task of eligible) {
            db.prepare(`
              UPDATE background_tasks
              SET status = 'recovered', recovery_attempts = recovery_attempts + 1, recovered_at = ?, updated_at = ?
              WHERE id = ?
            `).run(ts, ts, task.id);
            recovered.push({ ...task, status: "recovered", recoveryAttempts: task.recoveryAttempts + 1, recoveredAt: ts, updatedAt: ts });
          }
          wakeups.push({ parentBotId, parentThreadId, tasks: recovered });
        }

        if (exhausted.length > 0) {
          for (const t of exhausted) db.prepare(`UPDATE background_tasks SET status = 'dismissed', updated_at = ?, completed_at = ? WHERE id = ?`).run(ts, ts, t.id);
          if (eligible.length === 0) notices.push({ parentBotId, parentThreadId, tasks: exhausted, reason: "limit_reached" });
        }
      }

      return { wakeups, notices, skippedOwned, expiredCount };
    });
  }
}
