import { execFile as execFileCb, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { MiniAppDataBinding } from "../../shared/mini-app-data.ts";
import { quoteIdentifier } from "../data/sql-identifiers.ts";
import type { DataEngine } from "../data/types.ts";
import { augmentedPath } from "../env-path.ts";
import { MINI_APPS_OWNER, ensureMiniApps, type MiniAppActor } from "./registry.ts";
import {
  NUMERIC_DASHBOARD_COLUMNS,
  SIGNPOST_CONSOLE_BASE_URL,
  SIGNPOST_DASHBOARD_COLUMNS,
  SIGNPOST_DASHBOARD_SCHEMA,
  SIGNPOST_DASHBOARD_TABLE,
  SIGNPOST_DEFAULT_LOCAL_DIR,
  SIGNPOST_MINI_APP_SLUG,
  parseDashboardTsv,
  parseJsonOutput,
  parseSignpostPostRequest,
  sanitizeCheckOutcome,
  sanitizeConnection,
  sanitizeNotification,
  sanitizePendingTask,
  sanitizeSignpostHint,
  type SignpostBridgeRunner,
  type SignpostCliProbeEntry,
  type SignpostCommandResult,
  type SignpostConnectionSummary,
  type SignpostDashboardRow,
  type SignpostNotificationSummary,
  type SignpostPendingTaskSummary,
  type SignpostServiceStatus,
  type SignpostSnapshot,
} from "./signpost-contract.ts";
import { appFailure } from "./validation.ts";

export {
  SIGNPOST_CONSOLE_BASE_URL,
  SIGNPOST_DASHBOARD_COLUMNS,
  SIGNPOST_DASHBOARD_SCHEMA,
  SIGNPOST_DASHBOARD_TABLE,
  SIGNPOST_DEFAULT_LOCAL_DIR,
  SIGNPOST_MINI_APP_SLUG,
  parseDashboardTsv,
  parseSignpostPostRequest,
  sanitizeSignpostHint,
  type SignpostBridgeRunner,
  type SignpostCliProbeEntry,
  type SignpostCommandResult,
  type SignpostConnectionSummary,
  type SignpostDashboardRow,
  type SignpostNotificationSummary,
  type SignpostPendingTaskSummary,
  type SignpostPostRequest,
  type SignpostServiceStatus,
  type SignpostSnapshot,
} from "./signpost-contract.ts";

const execFileAsync = promisify(execFileCb);

const CLI_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 8_000;
const CONSOLE_START_WAIT_MS = 3_000;
const CONSOLE_POLL_INTERVAL_MS = 150;
const MAX_CLI_BUFFER_BYTES = 1024 * 1024;

function sqlLiteral(value: string | number): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(Math.trunc(value)) : "0";
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildSignpostChildEnv(
  command: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Packaged Electron utility processes expose the Electron Helper as process.execPath and
  // inherit a bare LaunchServices PATH on macOS, so Node children need ELECTRON_RUN_AS_NODE=1
  // and all children need augmentedPath() to locate user-installed CLIs (gh, az, gcloud).
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: augmentedPath() };
  if (command === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function createDefaultSignpostRunner(): SignpostBridgeRunner {
  return {
    async execFile(command, args, options = {}) {
      try {
        const { stdout, stderr } = await execFileAsync(command, args, {
          timeout: options.timeoutMs ?? CLI_TIMEOUT_MS,
          maxBuffer: MAX_CLI_BUFFER_BYTES,
          cwd: options.cwd,
          env: buildSignpostChildEnv(command),
          shell: false,
          windowsHide: true,
        });
        return { ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
      } catch (err) {
        const error = err as NodeJS.ErrnoException & {
          code?: number | string;
          stdout?: string | Buffer;
          stderr?: string | Buffer;
          killed?: boolean;
        };
        return {
          ok: false,
          code: error?.code ?? 1,
          killed: Boolean(error?.killed),
          stdout: String(error?.stdout ?? ""),
          stderr: String(error?.stderr ?? error?.message ?? ""),
        };
      }
    },

    spawnDetachedServe(cliPath, cwd) {
      const child = spawn(process.execPath, [cliPath, "serve", "--host", "127.0.0.1", "--port", "4389"], {
        cwd,
        detached: true,
        stdio: "ignore",
        env: buildSignpostChildEnv(process.execPath),
        shell: false,
        windowsHide: true,
      });
      child.unref();
    },

    async probeConsoleOverview(baseUrl, timeoutMs = 1_500) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(`${baseUrl}/api/ui/overview`, {
          method: "GET",
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) return { online: false };
        const data = await response.json().catch(() => null);
        return {
          online: true,
          ...(data && typeof data === "object" && !Array.isArray(data) ? { data: data as Record<string, unknown> } : {}),
        };
      } catch {
        return { online: false };
      } finally {
        clearTimeout(timer);
      }
    },

    async openBrowserUrl(url) {
      if (process.platform === "darwin") {
        const openEnv = buildSignpostChildEnv("open");
        try {
          await execFileAsync("open", ["-a", "Microsoft Edge", url], { timeout: 5_000, env: openEnv, shell: false, windowsHide: true });
          return { opened: true, launcher: "Microsoft Edge" };
        } catch {
          try {
            await execFileAsync("open", [url], { timeout: 5_000, env: openEnv, shell: false, windowsHide: true });
            return { opened: true, launcher: "default" };
          } catch {
            return { opened: false };
          }
        }
      }
      const cmd = process.platform === "win32" ? "cmd" : "xdg-open";
      const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
      try {
        await execFileAsync(cmd, args, { timeout: 5_000, env: buildSignpostChildEnv(cmd), shell: false, windowsHide: true });
        return { opened: true, launcher: cmd };
      } catch {
        return { opened: false };
      }
    },

    sleep(ms) {
      return new Promise((done) => setTimeout(done, ms));
    },
  };
}

interface VerifiedSignpostApp {
  id: string;
  slug: string;
  templateVersion: number;
  bindings: MiniAppDataBinding[];
}

function assertSignpostMiniApp(db: DatabaseSync, actor: MiniAppActor, appId: string): VerifiedSignpostApp {
  actor.assertActive();
  if (actor.botId) {
    throw appFailure(403, "Only the local workspace owner can access the Signpost host bridge.", "signpost_owner_only");
  }
  const row = db.prepare(`
    SELECT id, slug, status, template_version, dashboard_identity, native_identity, shipped_template_kind
    FROM mini_apps
    WHERE owner_id = ? AND id = ?
  `).get(MINI_APPS_OWNER, appId) as {
    id: string;
    slug: string;
    status: string;
    template_version: number;
    dashboard_identity: string | null;
    native_identity: string | null;
    shipped_template_kind: string | null;
  } | undefined;
  if (!row) throw appFailure(404, "Mini App not found.");
  if (row.status !== "active") {
    throw appFailure(409, "Archived Mini Apps cannot access the Signpost host bridge.", "app_archived");
  }
  if (row.slug !== SIGNPOST_MINI_APP_SLUG || row.dashboard_identity || row.native_identity || row.shipped_template_kind) {
    throw appFailure(403, "Signpost host bridge access is restricted to the active Signpost Mini App.", "signpost_forbidden");
  }
  const versionRow = db.prepare("SELECT bindings FROM mini_app_versions WHERE app_id = ? AND version = ?")
    .get(row.id, row.template_version) as { bindings?: string } | undefined;
  let bindings: MiniAppDataBinding[] = [];
  if (typeof versionRow?.bindings === "string") {
    try {
      const parsed: unknown = JSON.parse(versionRow.bindings);
      if (Array.isArray(parsed)) bindings = parsed as MiniAppDataBinding[];
    } catch {
      bindings = [];
    }
  }
  return { id: row.id, slug: row.slug, templateVersion: row.template_version, bindings };
}

export class SignpostHostBridge {
  private readonly localDir: string;
  private readonly cliPath: string;
  private readonly dbAccess: { database(): DatabaseSync };
  private readonly data?: Pick<DataEngine, "forDataset">;
  private readonly runner: SignpostBridgeRunner;

  constructor(options: {
    localDir?: string;
    dbAccess: { database(): DatabaseSync };
    data?: Pick<DataEngine, "forDataset">;
    runner?: SignpostBridgeRunner;
  }) {
    this.localDir = resolve(options.localDir ?? process.env.OMB_SIGNPOST_LOCAL_DIR ?? SIGNPOST_DEFAULT_LOCAL_DIR);
    this.cliPath = join(this.localDir, "src", "cli.mjs");
    this.dbAccess = options.dbAccess;
    this.data = options.data;
    this.runner = options.runner ?? createDefaultSignpostRunner();
  }

  private assertCliInstalled(): void {
    if (!existsSync(this.cliPath)) {
      throw appFailure(503, "Signpost local CLI is not installed on this computer.", "signpost_cli_missing");
    }
  }

  private async runCli(args: string[], timeoutMs = CLI_TIMEOUT_MS): Promise<SignpostCommandResult> {
    this.assertCliInstalled();
    return this.runner.execFile(process.execPath, [this.cliPath, ...args], {
      timeoutMs,
      cwd: this.localDir,
    });
  }

  private async readConnectionsList(): Promise<SignpostConnectionSummary[]> {
    const overview = await this.runner.probeConsoleOverview(SIGNPOST_CONSOLE_BASE_URL, 1_000);
    if (overview.online && Array.isArray(overview.data?.connections)) {
      return overview.data.connections.map(sanitizeConnection).filter((c): c is SignpostConnectionSummary => c !== null);
    }
    const statusRes = await this.runCli(["status", "--json"]);
    const statusJson = parseJsonOutput(statusRes.stdout);
    if (Array.isArray(statusJson?.connections)) {
      return statusJson.connections.map(sanitizeConnection).filter((c): c is SignpostConnectionSummary => c !== null);
    }
    // `cli.mjs status --json` omits the connections array when the loopback daemon is offline;
    // readFormalStateSnapshotReadOnly inspects local state.json without creating or modifying files.
    const helperRes = await this.runner.execFile(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import { readFormalStateSnapshotReadOnly } from './src/dashboard-export.mjs'; const snap = readFormalStateSnapshotReadOnly(); const conns = snap.exists && Array.isArray(snap.state?.connections) ? snap.state.connections.filter((c) => c && c.connectionState !== 'removed').map((c) => ({ id: c.id, platformId: c.platformId, accountNo: c.accountNo, connectionState: c.connectionState, healthStatus: c.healthStatus, adapterId: c.adapterId, renewalState: c.renewalState, autoRenewEnabled: Boolean(c.autoRenewEnabled) })) : []; process.stdout.write(JSON.stringify({ connections: conns }));",
      ],
      { timeoutMs: 5_000, cwd: this.localDir },
    );
    const parsed = parseJsonOutput(helperRes.stdout);
    return Array.isArray(parsed?.connections)
      ? parsed.connections.map(sanitizeConnection).filter((c): c is SignpostConnectionSummary => c !== null)
      : [];
  }

  private async collectSnapshot(): Promise<SignpostSnapshot> {
    const [statusRes, tsvRes, taskRes, notifRes] = await Promise.all([
      this.runCli(["status", "--json"]),
      this.runCli(["dashboard", "export", "--tsv"]),
      this.runCli(["task", "status", "--status", "paused_pending_approval", "--json"]),
      this.runCli(["notifications", "--status", "open", "--json"]),
    ]);

    if (!tsvRes.ok) {
      throw appFailure(502, sanitizeSignpostHint(tsvRes.stderr || "Failed to export Signpost dashboard TSV.", 240), "signpost_cli_failed");
    }
    const rows = parseDashboardTsv(tsvRes.stdout);
    const statusJson = parseJsonOutput(statusRes.stdout) ?? {};
    const sourceRaw = statusJson.source;
    const source: SignpostServiceStatus["source"] = sourceRaw === "online" || sourceRaw === "offline" || sourceRaw === "uninitialized"
      ? sourceRaw
      : (rows[0]?.source_state === "online" || rows[0]?.source_state === "offline" || rows[0]?.source_state === "uninitialized"
          ? rows[0].source_state
          : "offline");

    let connections: SignpostConnectionSummary[] = [];
    if (Array.isArray(statusJson.connections)) {
      connections = statusJson.connections.map(sanitizeConnection).filter((c): c is SignpostConnectionSummary => c !== null);
    } else if (source === "offline") {
      connections = await this.readConnectionsList();
    }

    const tasksJson = parseJsonOutput(taskRes.stdout);
    const pendingTasks = Array.isArray(tasksJson?.tasks)
      ? tasksJson.tasks.map(sanitizePendingTask).filter((t): t is SignpostPendingTaskSummary => t !== null)
      : [];

    const notifJson = parseJsonOutput(notifRes.stdout);
    const openNotifications = Array.isArray(notifJson?.notifications)
      ? notifJson.notifications.map(sanitizeNotification).filter((n): n is SignpostNotificationSummary => n !== null)
      : [];

    const summary = statusJson.summary && typeof statusJson.summary === "object"
      ? statusJson.summary as Record<string, unknown>
      : null;
    const connectionCount = Number.isFinite(Number(statusJson.connectionCount))
      ? Number(statusJson.connectionCount)
      : Number.isFinite(Number(summary?.totalConnections))
        ? Number(summary?.totalConnections)
        : connections.length;
    const taskCount = Number.isFinite(Number(statusJson.taskCount))
      ? Number(statusJson.taskCount)
      : Array.isArray(statusJson.tasks)
        ? statusJson.tasks.length
        : pendingTasks.length;
    const openAlertCount = Number.isFinite(Number(statusJson.openAlertCount))
      ? Number(statusJson.openAlertCount)
      : Number.isFinite(Number(summary?.openAlertCount))
        ? Number(summary?.openAlertCount)
        : openNotifications.length;

    const updatedAt = typeof statusJson.updatedAt === "string"
      ? statusJson.updatedAt
      : (rows.find((row) => row.snapshot_at)?.snapshot_at ?? "");

    return {
      rows,
      connections,
      service: {
        online: source === "online",
        baseUrl: SIGNPOST_CONSOLE_BASE_URL,
        mode: "local",
        source,
        updatedAt,
        connectionCount,
        taskCount,
        openAlertCount,
      },
      pendingTasks,
      openNotifications,
    };
  }

  private async syncRowsToBoundTable(
    bindings: readonly MiniAppDataBinding[],
    rows: readonly SignpostDashboardRow[],
  ): Promise<{ synced: boolean; datasetId?: string; rowCount: number; syncNote?: string }> {
    const binding = bindings.find(
      (candidate) => candidate.source?.schema === SIGNPOST_DASHBOARD_SCHEMA && candidate.source?.table === SIGNPOST_DASHBOARD_TABLE,
    );
    if (!binding || !this.data) {
      return { synced: false, rowCount: rows.length, syncNote: "No bound main.signpost_dashboard_v1 table on this Mini App." };
    }
    try {
      const database = await this.data.forDataset(binding.datasetId, MINI_APPS_OWNER);
      const target = `${quoteIdentifier(SIGNPOST_DASHBOARD_SCHEMA)}.${quoteIdentifier(SIGNPOST_DASHBOARD_TABLE)}`;
      const columnDefs = SIGNPOST_DASHBOARD_COLUMNS.map((col) =>
        `${quoteIdentifier(col)} ${NUMERIC_DASHBOARD_COLUMNS.has(col) ? "INTEGER" : "VARCHAR"}`,
      ).join(", ");
      let sql: string;
      if (rows.length === 0) {
        sql = `CREATE OR REPLACE TABLE ${target} (${columnDefs})`;
      } else {
        const valueTuples = rows.map((row) =>
          `(${SIGNPOST_DASHBOARD_COLUMNS.map((col) => sqlLiteral(row[col])).join(", ")})`,
        ).join(", ");
        const colNames = SIGNPOST_DASHBOARD_COLUMNS.map((col) => quoteIdentifier(col)).join(", ");
        const castSelect = SIGNPOST_DASHBOARD_COLUMNS.map((col) =>
          `CAST(${quoteIdentifier(col)} AS ${NUMERIC_DASHBOARD_COLUMNS.has(col) ? "INTEGER" : "VARCHAR"}) AS ${quoteIdentifier(col)}`,
        ).join(", ");
        sql = `CREATE OR REPLACE TABLE ${target} AS SELECT ${castSelect} FROM (VALUES ${valueTuples}) AS v(${colNames})`;
      }
      await database.run(sql, { connection: "bot", businessMutation: true });
      return { synced: true, datasetId: binding.datasetId, rowCount: rows.length };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        synced: false,
        datasetId: binding.datasetId,
        rowCount: rows.length,
        syncNote: sanitizeSignpostHint(`DuckDB write-back skipped: ${message}`, 200),
      };
    }
  }

  private async resolveConnectionId(target: { connectionId?: string; platform?: string; accountNo?: number }): Promise<string> {
    if (target.connectionId) return target.connectionId;
    if (!target.platform) {
      throw appFailure(400, "Specify connectionId or platform.", "signpost_missing_target");
    }
    const connections = await this.readConnectionsList();
    let matched = connections.filter((conn) => conn.platformId === target.platform);
    if (target.accountNo !== undefined) {
      matched = matched.filter((conn) => conn.accountNo === target.accountNo);
    }
    if (matched.length === 0) {
      throw appFailure(
        404,
        `No active Signpost connection matched platform "${target.platform}"${target.accountNo !== undefined ? ` account #${target.accountNo}` : ""}.`,
        "signpost_connection_not_found",
      );
    }
    if (matched.length > 1) {
      throw appFailure(
        409,
        `Platform "${target.platform}" has ${matched.length} connections; specify connectionId or accountNo.`,
        "signpost_ambiguous_connection",
      );
    }
    return matched[0]!.id;
  }

  private async probeSingleCli(platform: "github" | "microsoft" | "google"): Promise<SignpostCliProbeEntry> {
    const started = Date.now();
    if (platform === "github") {
      const res = await this.runner.execFile("gh", ["auth", "status"], { timeoutMs: PROBE_TIMEOUT_MS });
      const durationMs = Date.now() - started;
      if (res.code === "ENOENT") {
        return { platform, cli: "gh", installed: false, authenticated: false, hint: "gh CLI is not installed on this machine.", durationMs };
      }
      if (res.ok) {
        const who = await this.runner.execFile("gh", ["api", "user", "--jq", ".login"], { timeoutMs: PROBE_TIMEOUT_MS });
        const login = who.ok ? sanitizeSignpostHint(who.stdout, 64) : "";
        return {
          platform,
          cli: "gh",
          installed: true,
          authenticated: true,
          hint: login ? `gh authenticated (${login})` : "gh authenticated",
          durationMs: Date.now() - started,
        };
      }
      return {
        platform,
        cli: "gh",
        installed: true,
        authenticated: false,
        hint: sanitizeSignpostHint(res.stderr || res.stdout || "gh is not logged in; run `gh auth login`."),
        durationMs,
      };
    }

    if (platform === "microsoft") {
      const res = await this.runner.execFile("az", ["account", "show", "--output", "json"], { timeoutMs: PROBE_TIMEOUT_MS });
      const durationMs = Date.now() - started;
      if (res.code === "ENOENT") {
        return { platform, cli: "az", installed: false, authenticated: false, hint: "Azure CLI (az) is not installed on this machine.", durationMs };
      }
      if (res.ok) {
        const parsed = parseJsonOutput(res.stdout);
        const state = typeof parsed?.state === "string" ? parsed.state : "Enabled";
        const envName = typeof parsed?.environmentName === "string" ? parsed.environmentName : "AzureCloud";
        return {
          platform,
          cli: "az",
          installed: true,
          authenticated: true,
          hint: sanitizeSignpostHint(`az authenticated (${envName}, ${state})`),
          durationMs,
        };
      }
      return {
        platform,
        cli: "az",
        installed: true,
        authenticated: false,
        hint: sanitizeSignpostHint(res.stderr || res.stdout || "az is not logged in; run `az login`."),
        durationMs,
      };
    }

    const res = await this.runner.execFile("gcloud", ["auth", "list", "--filter=status:ACTIVE", "--format=json"], { timeoutMs: PROBE_TIMEOUT_MS });
    const durationMs = Date.now() - started;
    if (res.code === "ENOENT") {
      return { platform, cli: "gcloud", installed: false, authenticated: false, hint: "Google Cloud CLI (gcloud) is not installed on this machine.", durationMs };
    }
    if (res.ok) {
      let activeCount = 0;
      try {
        const list: unknown = JSON.parse(res.stdout || "[]");
        if (Array.isArray(list)) activeCount = list.length;
      } catch {
        activeCount = 0;
      }
      return {
        platform,
        cli: "gcloud",
        installed: true,
        authenticated: activeCount > 0,
        hint: activeCount > 0
          ? `gcloud authenticated (${activeCount} active account)`
          : "gcloud installed but no active account; run `gcloud auth login`.",
        durationMs,
      };
    }
    return {
      platform,
      cli: "gcloud",
      installed: true,
      authenticated: false,
      hint: sanitizeSignpostHint(res.stderr || res.stdout || "gcloud auth list failed."),
      durationMs,
    };
  }

  private async runCheck(connectionId: string, mode: "check" | "auto" | "renew"): Promise<Record<string, unknown>> {
    const args = ["check", "--connection", connectionId, "--json"];
    if (mode === "auto") args.push("--auto");
    else if (mode === "renew") args.push("--renew");
    const started = Date.now();
    const res = await this.runCli(args, CLI_TIMEOUT_MS);
    const durationMs = Date.now() - started;
    const parsed = parseJsonOutput(res.stdout);
    // Signpost CLI exits with code 2 when check executed and reported ok=false (e.g. manual_only_adapter / needs_login).
    if (parsed && (res.ok || res.code === 2)) {
      return sanitizeCheckOutcome(parsed, durationMs);
    }
    throw appFailure(502, sanitizeSignpostHint(res.stderr || res.stdout || "Signpost check failed.", 240), "signpost_check_failed");
  }

  async snapshot(actor: MiniAppActor, appId: string): Promise<SignpostSnapshot> {
    const db = this.dbAccess.database();
    ensureMiniApps(db);
    assertSignpostMiniApp(db, actor, appId);
    return this.collectSnapshot();
  }

  async run(actor: MiniAppActor, appId: string, rawBody: unknown): Promise<Record<string, unknown>> {
    if (!actor.writeAllowed) {
      throw appFailure(403, "This actor cannot execute Signpost host bridge operations.", "signpost_owner_only");
    }
    const db = this.dbAccess.database();
    ensureMiniApps(db);
    const app = assertSignpostMiniApp(db, actor, appId);
    const req = parseSignpostPostRequest(rawBody);

    switch (req.op) {
      case "sync": {
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: true,
          op: "sync",
          snapshot,
          summary: {
            rowCount: snapshot.rows.length,
            connectionCount: snapshot.service.connectionCount,
            pendingCount: snapshot.pendingTasks.length,
            openAlertCount: snapshot.service.openAlertCount,
            tableSynced: dbSync.synced,
            ...(dbSync.datasetId ? { datasetId: dbSync.datasetId } : {}),
          },
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "probe-local-cli": {
        const targets: Array<"github" | "microsoft" | "google"> = req.platform && req.platform !== "all"
          ? [req.platform]
          : ["github", "microsoft", "google"];
        const probes = await Promise.all(targets.map((platform) => this.probeSingleCli(platform)));
        return { ok: true, op: "probe-local-cli", probes, checkedAt: new Date().toISOString() };
      }

      case "check": {
        const connectionId = await this.resolveConnectionId(req);
        const mode = req.mode ?? "check";
        const result = await this.runCheck(connectionId, mode);
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: result.ok === true,
          op: "check",
          connectionId,
          mode,
          result,
          snapshot,
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "connect": {
        let subject = req.subject;
        if (!subject) {
          if (req.adapter === "github-gh") {
            const who = await this.runner.execFile("gh", ["api", "user", "--jq", ".id"], { timeoutMs: PROBE_TIMEOUT_MS });
            const uid = who.ok ? who.stdout.trim() : "";
            if (!/^\d{1,20}$/.test(uid)) {
              throw appFailure(
                409,
                "Could not derive GitHub user id via `gh api user`; authenticate `gh` or pass an opaque subject.",
                "signpost_subject_unavailable",
              );
            }
            subject = `github:uid:${uid}`;
          } else {
            subject = `local:${req.platform}:acct:${randomUUID().replace(/-/g, "").slice(0, 8)}`;
          }
        }
        const args = ["connect", "--platform", req.platform, "--subject", subject, "--adapter", req.adapter, "--json"];
        if (req.label) args.push("--label", req.label);
        if (req.expectedLogin) args.push("--expected-login", req.expectedLogin);
        if (req.testRepo) args.push("--test-repo", req.testRepo);
        if (req.clientKind) args.push("--client-kind", req.clientKind);
        if (req.expectedAccount) args.push("--expected-account", req.expectedAccount);
        if (req.readonlyProbe) args.push("--readonly-probe", req.readonlyProbe);
        if (req.subscriptionId) args.push("--subscription-id", req.subscriptionId);
        if (req.projectId) args.push("--project-id", req.projectId);
        if (req.org) args.push("--org", req.org);
        if (req.autoRenew) args.push("--auto-renew");
        if (req.renewLeadSeconds !== undefined) args.push("--renew-lead-seconds", String(req.renewLeadSeconds));

        const connectRes = await this.runCli(args, CLI_TIMEOUT_MS);
        const connectJson = parseJsonOutput(connectRes.stdout);
        if (!connectRes.ok || !connectJson) {
          throw appFailure(400, sanitizeSignpostHint(connectRes.stderr || connectRes.stdout || "Failed to connect platform in Signpost.", 240), "signpost_connect_failed");
        }
        const connection = sanitizeConnection(connectJson.connection);
        let checkResult: Record<string, unknown> | undefined;
        if (connection && (req.adapter === "github-gh" || req.adapter === "official-client")) {
          try {
            checkResult = await this.runCheck(connection.id, "check");
          } catch (err) {
            checkResult = {
              ok: false,
              reasonCode: "post_connect_check_failed",
              detail: sanitizeSignpostHint(err instanceof Error ? err.message : String(err), 200),
            };
          }
        }
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: true,
          op: "connect",
          result: { connection, ...(checkResult ? { check: checkResult } : {}) },
          snapshot,
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "disable": {
        const connectionId = await this.resolveConnectionId(req);
        const args = ["disable", "--connection", connectionId, "--json"];
        if (req.note) args.push("--note", req.note);
        const res = await this.runCli(args, CLI_TIMEOUT_MS);
        const parsed = parseJsonOutput(res.stdout);
        if (!res.ok || !parsed) {
          throw appFailure(400, sanitizeSignpostHint(res.stderr || res.stdout || "Failed to disable connection.", 240), "signpost_disable_failed");
        }
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: true,
          op: "disable",
          connectionId,
          result: { connection: sanitizeConnection(parsed.connection) },
          snapshot,
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "remove": {
        const connectionId = await this.resolveConnectionId(req);
        const args = ["remove", "--connection", connectionId, "--json"];
        if (req.note) args.push("--note", req.note);
        const res = await this.runCli(args, CLI_TIMEOUT_MS);
        const parsed = parseJsonOutput(res.stdout);
        if (!res.ok || !parsed) {
          throw appFailure(400, sanitizeSignpostHint(res.stderr || res.stdout || "Failed to remove connection.", 240), "signpost_remove_failed");
        }
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: true,
          op: "remove",
          connectionId,
          result: {
            connectionId: typeof parsed.connectionId === "string" ? parsed.connectionId : connectionId,
            platformRevocationNote: typeof parsed.platformRevocationNote === "string"
              ? sanitizeSignpostHint(parsed.platformRevocationNote, 240)
              : "",
          },
          snapshot,
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "dismiss-notification": {
        const res = await this.runCli(["notifications", "--dismiss", req.notificationId, "--json"], CLI_TIMEOUT_MS);
        const parsed = parseJsonOutput(res.stdout);
        if (!res.ok || !parsed) {
          throw appFailure(400, sanitizeSignpostHint(res.stderr || res.stdout || "Failed to dismiss notification.", 240), "signpost_dismiss_failed");
        }
        const snapshot = await this.collectSnapshot();
        const dbSync = await this.syncRowsToBoundTable(app.bindings, snapshot.rows);
        return {
          ok: true,
          op: "dismiss-notification",
          notificationId: req.notificationId,
          result: { notification: sanitizeNotification(parsed.notification) },
          snapshot,
          ...(dbSync.syncNote ? { syncNote: dbSync.syncNote } : {}),
        };
      }

      case "ensure-console": {
        const targetPath = req.path ?? "/";
        const targetUrl = `${SIGNPOST_CONSOLE_BASE_URL}${targetPath}`;
        let probe = await this.runner.probeConsoleOverview(SIGNPOST_CONSOLE_BASE_URL);
        let started = false;
        if (!probe.online) {
          this.assertCliInstalled();
          this.runner.spawnDetachedServe(this.cliPath, this.localDir);
          started = true;
          const deadline = Date.now() + CONSOLE_START_WAIT_MS;
          while (Date.now() < deadline) {
            await this.runner.sleep(CONSOLE_POLL_INTERVAL_MS);
            probe = await this.runner.probeConsoleOverview(SIGNPOST_CONSOLE_BASE_URL, 600);
            if (probe.online) break;
          }
        }
        let opened = false;
        let launcher: string | undefined;
        if (probe.online && req.openBrowser !== false) {
          const openRes = await this.runner.openBrowserUrl(targetUrl);
          opened = openRes.opened;
          launcher = openRes.launcher;
        }
        const snapshot = await this.collectSnapshot();
        return {
          ok: probe.online,
          op: "ensure-console",
          started,
          online: probe.online,
          url: targetUrl,
          opened,
          ...(launcher ? { launcher } : {}),
          snapshot,
        };
      }
    }
  }
}
