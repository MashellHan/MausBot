import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { augmentedPath } from "../env-path.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ensureMiniApps, MINI_APPS_OWNER, type MiniAppActor } from "./registry.ts";
import {
  SIGNPOST_CONSOLE_BASE_URL,
  SIGNPOST_DASHBOARD_COLUMNS,
  SignpostHostBridge,
  buildSignpostChildEnv,
  createDefaultSignpostRunner,
  parseDashboardTsv,
  parseSignpostPostRequest,
  sanitizeSignpostHint,
  type SignpostBridgeRunner,
  type SignpostCommandResult,
} from "./signpost-bridge.ts";

const OWNER: MiniAppActor = { writeAllowed: true, assertActive: () => {}, canBind: () => true };
const BOT_ACTOR: MiniAppActor = { botId: "bot-1", writeAllowed: true, assertActive: () => {}, canBind: () => false };

const SAMPLE_TSV = [
  SIGNPOST_DASHBOARD_COLUMNS.join("\t"),
  "github:acct:0001\tgithub\t1\tenabled\tverified\tmanaged\t2026-12-23T10:00:00.000Z\t2026-12-23T10:00:00.000Z\t1\t0\t0\t0\t3\t1\t2026-12-23T12:00:00.000Z\tonline\t2026-12-23T10:01:00.000Z",
  "xhs-web:acct:0001\txhs-web\t1\tenabled\tverified\tunsupported\t2026-12-23T09:50:00.000Z\t2026-12-23T09:50:00.000Z\t0\t0\t0\t0\t0\t0\t\tonline\t2026-12-23T10:01:00.000Z",
].join("\n");

let tempDir: string;
let db: DatabaseSync;

function seedMiniApp(options: {
  id: string;
  slug: string;
  status?: "active" | "archived";
  dashboardIdentity?: string | null;
  nativeIdentity?: string | null;
  shippedTemplateKind?: string | null;
  bindings?: unknown[];
}) {
  db.prepare(`
    INSERT INTO mini_apps (
      id, owner_id, slug, title, description, status, revision, template_version, publishers,
      created_at, updated_at, dashboard_identity, native_identity, shipped_template_kind
    )
    VALUES (?, ?, ?, 'Signpost', 'Local Signpost', ?, 1, 1, '[]', 1, 1, ?, ?, ?)
  `).run(
    options.id,
    MINI_APPS_OWNER,
    options.slug,
    options.status ?? "active",
    options.dashboardIdentity ?? null,
    options.nativeIdentity ?? null,
    options.shippedTemplateKind ?? null,
  );
  db.prepare(`
    INSERT INTO mini_app_versions (app_id, version, doc, title, description, bindings, created_at)
    VALUES (?, 1, 'doc-1', 'Signpost', 'Local Signpost', ?, 1)
  `).run(options.id, JSON.stringify(options.bindings ?? []));
}

function makeFakeCliDir(root: string): string {
  const cliDir = join(root, "signpost-local");
  mkdirSync(join(cliDir, "src"), { recursive: true });
  writeFileSync(join(cliDir, "src", "cli.mjs"), "// mock cli marker\n", "utf8");
  return cliDir;
}

function makeRunner(overrides: Partial<SignpostBridgeRunner> = {}): SignpostBridgeRunner & {
  calls: Array<{ command: string; args: string[] }>;
} {
  const calls: Array<{ command: string; args: string[] }> = [];
  const defaultExec = async (command: string, args: string[]): Promise<SignpostCommandResult> => {
    calls.push({ command, args });
    const sub = args[1];
    if (sub === "status") {
      return {
        ok: true,
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          source: "online",
          mode: "local",
          updatedAt: "2026-12-23T10:01:00.000Z",
          summary: { totalConnections: 2, openAlertCount: 1 },
          connections: [
            {
              id: "conn-gh-1",
              platformId: "github",
              accountNo: 1,
              connectionState: "enabled",
              healthStatus: "verified",
              adapterId: "github-gh",
              renewalState: "managed",
              autoRenewEnabled: true,
              accountSubject: "github:uid:999999",
              email: "secret.user@example.com",
            },
            {
              id: "conn-xhs-1",
              platformId: "xhs-web",
              accountNo: 1,
              connectionState: "enabled",
              healthStatus: "verified",
              adapterId: "manual",
              renewalState: "unsupported",
              autoRenewEnabled: false,
            },
          ],
          tasks: [{ id: "task_abc1" }],
        }),
      };
    }
    if (sub === "dashboard" && args[2] === "export") {
      return { ok: true, code: 0, stdout: `${SAMPLE_TSV}\n`, stderr: "" };
    }
    if (sub === "task" && args[2] === "status") {
      return {
        ok: true,
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          tasks: [
            {
              id: "task_abc1",
              platformId: "github",
              connectionId: "conn-gh-1",
              accountNo: 1,
              status: "paused_pending_approval",
              expiresAt: "2026-12-23T12:00:00.000Z",
              approvalNonce: "should-never-leak",
              taskBindingSecret: "should-never-leak",
            },
          ],
        }),
      };
    }
    if (sub === "notifications") {
      if (args.includes("--dismiss")) {
        return {
          ok: true,
          code: 0,
          stderr: "",
          stdout: JSON.stringify({ notification: { id: "notif-1", platformId: "github", status: "dismissed", title: "Done" } }),
        };
      }
      return {
        ok: true,
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          notifications: [
            {
              id: "notif-1",
              platformId: "github",
              connectionId: "conn-gh-1",
              accountSlot: "账号 1",
              status: "open",
              title: "Token alert for alice.dev@example.com with ghp_1234567890abcdef1234567890",
              nextStep: "Re-auth in official CLI",
              occurredCount: 2,
              affectedTaskCount: 1,
              updatedAt: "2026-12-23T10:00:30.000Z",
            },
          ],
        }),
      };
    }
    return { ok: true, code: 0, stdout: "{}", stderr: "" };
  };
  return {
    calls,
    execFile: overrides.execFile ?? defaultExec,
    spawnDetachedServe: overrides.spawnDetachedServe ?? vi.fn(),
    probeConsoleOverview: overrides.probeConsoleOverview ?? vi.fn(async () => ({ online: true, data: {} })),
    openBrowserUrl: overrides.openBrowserUrl ?? vi.fn(async () => ({ opened: true, launcher: "Microsoft Edge" })),
    sleep: overrides.sleep ?? vi.fn(async () => {}),
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "omb-signpost-bridge-"));
  db = new DatabaseSync(":memory:");
  ensureMiniApps(db);
});

afterEach(async () => {
  db.close();
  await removeTempDir(tempDir);
});

describe("SignpostHostBridge security & validation", () => {
  it("rejects forbidden secret keys, credential values, arbitrary shell injection, and invalid console paths", () => {
    expect(() => parseSignpostPostRequest({ op: "connect", platform: "github", adapter: "github-gh", password: "x" }))
      .toThrow(/forbidden sensitive field/i);
    expect(() => parseSignpostPostRequest({ op: "connect", platform: "github", adapter: "github-gh", cookie: "a=b" }))
      .toThrow(/forbidden sensitive field/i);
    expect(() => parseSignpostPostRequest({ op: "connect", platform: "github", adapter: "github-gh", otp: "123456" }))
      .toThrow(/forbidden sensitive field/i);
    expect(() => parseSignpostPostRequest({
      op: "connect",
      platform: "github",
      adapter: "github-gh",
      label: "ghp_1234567890abcdef1234567890",
    })).toThrow(/sensitive credential value/i);
    expect(() => parseSignpostPostRequest({ op: "check", connectionId: "conn; rm -rf /" }))
      .toThrow(/Invalid Signpost request/i);
    expect(() => parseSignpostPostRequest({ op: "disable", connectionId: "conn-1", note: "--demo" }))
      .toThrow(/Invalid Signpost request/i);
    expect(() => parseSignpostPostRequest({ op: "connect", platform: "github", adapter: "manual", label: "--data-dir=/tmp" }))
      .toThrow(/Invalid Signpost request/i);
    expect(() => parseSignpostPostRequest({ op: "approve", taskId: "task_1" }))
      .toThrow(/Invalid Signpost request/i);
    expect(() => parseSignpostPostRequest({ op: "ensure-console", path: "https://evil.example/steal" }))
      .toThrow(/Invalid Signpost request/i);
    expect(() => parseSignpostPostRequest({ op: "ensure-console", path: "/api/ui/tasks/t1/decision" }))
      .toThrow(/Invalid Signpost request/i);
    expect(parseSignpostPostRequest({ op: "ensure-console", path: "/approve/task_abc123" })).toEqual({
      op: "ensure-console",
      path: "/approve/task_abc123",
    });
  });

  it("denies non-signpost slugs, archived apps, dashboard/native apps, and non-owner actors", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const runner = makeRunner();
    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, runner });

    seedMiniApp({ id: "00000000-0000-4000-8000-000000000001", slug: "signpost", status: "active" });
    seedMiniApp({ id: "00000000-0000-4000-8000-000000000002", slug: "other-app", status: "active" });
    seedMiniApp({ id: "00000000-0000-4000-8000-000000000003", slug: "signpost-arch", status: "archived" });
    seedMiniApp({ id: "00000000-0000-4000-8000-000000000004", slug: "signpost-dash", status: "active", dashboardIdentity: "usage" });

    await expect(bridge.snapshot(BOT_ACTOR, "00000000-0000-4000-8000-000000000001")).rejects.toMatchObject({ status: 403 });
    await expect(bridge.snapshot(OWNER, "00000000-0000-4000-8000-000000000002")).rejects.toMatchObject({ status: 403 });
    await expect(bridge.snapshot(OWNER, "00000000-0000-4000-8000-000000000003")).rejects.toMatchObject({ status: 409 });
    await expect(bridge.snapshot(OWNER, "00000000-0000-4000-8000-000000000004")).rejects.toMatchObject({ status: 403 });
    expect(runner.calls).toEqual([]);

    const missingDir = join(tempDir, "missing-secret-host-path");
    const missingBridge = new SignpostHostBridge({ localDir: missingDir, dbAccess: { database: () => db }, runner });
    await expect(missingBridge.snapshot(OWNER, "00000000-0000-4000-8000-000000000001"))
      .rejects.toSatisfy((err: { status?: number; code?: string; message?: string }) =>
        err.status === 503 && err.code === "signpost_cli_missing" && !String(err.message).includes(missingDir));
  });

  it("sanitizes emails and tokens in hints and parses 17-column TSV strictly", () => {
    const clean = sanitizeSignpostHint("Signed in as owner.name@company.com with token ghp_1234567890abcdef1234567890");
    expect(clean).not.toContain("owner.name@company.com");
    expect(clean).not.toContain("ghp_1234567890abcdef1234567890");
    expect(clean).toContain("ow***@company.com");
    expect(parseDashboardTsv(SAMPLE_TSV)).toHaveLength(2);
    expect(() => parseDashboardTsv("bad\theader\n1\t2")).toThrow(/17-column/i);
  });
});

describe("SignpostHostBridge operations", () => {
  it("returns redacted snapshot without raw subjects, emails, tokens, or approval nonces", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const runner = makeRunner();
    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, runner });
    const appId = "00000000-0000-4000-8000-000000000010";
    seedMiniApp({ id: appId, slug: "signpost" });

    const snap = await bridge.snapshot(OWNER, appId);
    expect(snap.rows).toHaveLength(2);
    expect(snap.rows[0]).toMatchObject({ row_key: "github:acct:0001", pending: 1, completed: 3, alerts: 1 });
    expect(snap.service).toMatchObject({ online: true, baseUrl: SIGNPOST_CONSOLE_BASE_URL, mode: "local", connectionCount: 2 });
    expect(snap.connections[0]).toEqual({
      id: "conn-gh-1",
      platformId: "github",
      accountNo: 1,
      connectionState: "enabled",
      healthStatus: "verified",
      adapterId: "github-gh",
      renewalState: "managed",
      autoRenewEnabled: true,
    });
    expect(snap.pendingTasks).toEqual([{
      id: "task_abc1",
      platformId: "github",
      connectionId: "conn-gh-1",
      accountNo: 1,
      status: "paused_pending_approval",
      expiresAt: "2026-12-23T12:00:00.000Z",
      approvalUrl: "http://127.0.0.1:4389/approve/task_abc1",
    }]);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("github:uid:999999");
    expect(serialized).not.toContain("secret.user@example.com");
    expect(serialized).not.toContain("alice.dev@example.com");
    expect(serialized).not.toContain("ghp_1234567890abcdef1234567890");
    expect(serialized).not.toContain("should-never-leak");
  });

  it("sync writes 17-column rows back to bound main.signpost_dashboard_v1 DuckDB table and tolerates write-back failure", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const runner = makeRunner();
    const runSql = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, truncated: false, elapsedMs: 1 }));
    const data = { forDataset: vi.fn(async () => ({ run: runSql })) } as unknown as NonNullable<ConstructorParameters<typeof SignpostHostBridge>[0]["data"]>;
    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, data, runner });
    const appId = "00000000-0000-4000-8000-000000000011";
    seedMiniApp({
      id: appId,
      slug: "signpost",
      bindings: [{ id: "b1", datasetId: "ds-1", source: { schema: "main", table: "signpost_dashboard_v1" }, queries: {} }],
    });

    const synced = await bridge.run(OWNER, appId, { op: "sync" });
    expect(synced.ok).toBe(true);
    expect(synced.summary).toMatchObject({ rowCount: 2, tableSynced: true, datasetId: "ds-1" });
    expect(runSql).toHaveBeenCalledWith(
      expect.stringContaining('CREATE OR REPLACE TABLE "main"."signpost_dashboard_v1"'),
      { connection: "bot", businessMutation: true },
    );

    runSql.mockRejectedValueOnce(new Error("disk busy"));
    const degraded = await bridge.run(OWNER, appId, { op: "sync" });
    expect(degraded.ok).toBe(true);
    expect(degraded.summary).toMatchObject({ tableSynced: false });
    expect(String(degraded.syncNote)).toContain("disk busy");
  });

  it("handles check exit code 2 (manual_only_adapter / needs_login) cleanly without throwing 500 and resolves platform+accountNo", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const base = makeRunner();
    const runner = makeRunner({
      execFile: async (command, args) => {
        if (args[1] === "check") {
          base.calls.push({ command, args });
          return {
            ok: false,
            code: 2,
            stderr: "",
            stdout: JSON.stringify({
              ok: false,
              reasonCode: "manual_only_adapter",
              connection: {
                id: "conn-xhs-1",
                platformId: "xhs-web",
                accountNo: 1,
                connectionState: "enabled",
                healthStatus: "verified",
                adapterId: "manual",
                renewalState: "unsupported",
                lastResultNote: "需本人在官方网页核对登录",
              },
            }),
          };
        }
        return base.execFile(command, args);
      },
      probeConsoleOverview: async () => ({
        online: true,
        data: {
          connections: [{
            id: "conn-xhs-1",
            platformId: "xhs-web",
            accountNo: 1,
            connectionState: "enabled",
            healthStatus: "verified",
            adapterId: "manual",
            renewalState: "unsupported",
          }],
        },
      }),
    });
    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, runner });
    const appId = "00000000-0000-4000-8000-000000000012";
    seedMiniApp({ id: appId, slug: "signpost" });

    const out = await bridge.run(OWNER, appId, { op: "check", platform: "xhs-web", accountNo: 1, mode: "check" });
    expect(out.ok).toBe(false);
    expect(out.connectionId).toBe("conn-xhs-1");
    expect(out.result).toMatchObject({ ok: false, reasonCode: "manual_only_adapter" });
    expect(out.snapshot).toBeTruthy();
  });

  it("probes local official CLIs (gh, az, gcloud) with redacted hints", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const runner = makeRunner({
      execFile: async (command, args) => {
        if (command === "gh" && args[0] === "auth") return { ok: true, code: 0, stdout: "Logged in", stderr: "" };
        if (command === "gh" && args[0] === "api") return { ok: true, code: 0, stdout: "MashellHan\n", stderr: "" };
        if (command === "az") return { ok: false, code: "ENOENT", stdout: "", stderr: "not found" };
        if (command === "gcloud") {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify([{ account: "private.user@gmail.com", status: "ACTIVE" }]),
            stderr: "",
          };
        }
        return { ok: false, code: 1, stdout: "", stderr: "" };
      },
    });
    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, runner });
    const appId = "00000000-0000-4000-8000-000000000013";
    seedMiniApp({ id: appId, slug: "signpost" });

    const out = await bridge.run(OWNER, appId, { op: "probe-local-cli", platform: "all" });
    const probes = out.probes as Array<{ platform: string; installed: boolean; authenticated: boolean; hint: string }>;
    expect(probes).toHaveLength(3);
    expect(probes[0]).toMatchObject({ platform: "github", installed: true, authenticated: true });
    expect(probes[1]).toMatchObject({ platform: "microsoft", installed: false, authenticated: false });
    expect(probes[2]).toMatchObject({ platform: "google", installed: true, authenticated: true });
    expect(JSON.stringify(probes)).not.toContain("private.user@gmail.com");
  });

  it("supports connect (deriving github:uid subject + auto-check), disable, remove, dismiss-notification, and ensure-console", async () => {
    const cliDir = makeFakeCliDir(tempDir);
    const base = makeRunner();
    let overviewCalls = 0;
    const spawnDetachedServe = vi.fn();
    const openBrowserUrl = vi.fn(async () => ({ opened: true, launcher: "Microsoft Edge" }));
    const runner = makeRunner({
      execFile: async (command, args) => {
        if (command === "gh" && args[0] === "api") return { ok: true, code: 0, stdout: "424242\n", stderr: "" };
        if (args[1] === "connect") {
          base.calls.push({ command, args });
          return {
            ok: true,
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              connection: {
                id: "conn-gh-new",
                platformId: "github",
                accountNo: 2,
                connectionState: "enabled",
                healthStatus: "unchecked",
                adapterId: "github-gh",
                renewalState: "managed",
              },
            }),
          };
        }
        if (args[1] === "check") {
          base.calls.push({ command, args });
          return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ ok: true, reasonCode: "verified", readOnlyVerified: true }) };
        }
        if (args[1] === "disable") {
          base.calls.push({ command, args });
          return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ connection: { id: "conn-gh-new", platformId: "github", accountNo: 2, connectionState: "disabled", healthStatus: "verified", adapterId: "github-gh", renewalState: "stopped" } }) };
        }
        if (args[1] === "remove") {
          base.calls.push({ command, args });
          return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ connectionId: "conn-gh-new", platformRevocationNote: "Revoke in GitHub settings." }) };
        }
        return base.execFile(command, args);
      },
      spawnDetachedServe,
      probeConsoleOverview: async () => ({ online: ++overviewCalls >= 2 }),
      openBrowserUrl,
    });

    const bridge = new SignpostHostBridge({ localDir: cliDir, dbAccess: { database: () => db }, runner });
    const appId = "00000000-0000-4000-8000-000000000014";
    seedMiniApp({ id: appId, slug: "signpost" });

    const connected = await bridge.run(OWNER, appId, { op: "connect", platform: "github", adapter: "github-gh", expectedLogin: "MashellHan" });
    expect(connected.ok).toBe(true);
    expect(connected.result).toMatchObject({ connection: { id: "conn-gh-new" }, check: { ok: true, reasonCode: "verified" } });
    expect(base.calls.some((call) => call.args.includes("github:uid:424242"))).toBe(true);

    const disabled = await bridge.run(OWNER, appId, { op: "disable", connectionId: "conn-gh-new", note: "pause" });
    expect(disabled.result).toMatchObject({ connection: { connectionState: "disabled" } });

    const removed = await bridge.run(OWNER, appId, { op: "remove", connectionId: "conn-gh-new" });
    expect(removed.result).toMatchObject({ connectionId: "conn-gh-new" });

    const dismissed = await bridge.run(OWNER, appId, { op: "dismiss-notification", notificationId: "notif-1" });
    expect(dismissed.result).toMatchObject({ notification: { id: "notif-1", status: "dismissed" } });

    const consoleRes = await bridge.run(OWNER, appId, { op: "ensure-console", path: "/approve/task_abc1" });
    expect(spawnDetachedServe).toHaveBeenCalledTimes(1);
    expect(openBrowserUrl).toHaveBeenCalledWith("http://127.0.0.1:4389/approve/task_abc1");
    expect(consoleRes).toMatchObject({ ok: true, started: true, online: true, opened: true, url: "http://127.0.0.1:4389/approve/task_abc1" });
  });

  it("default runner passes ELECTRON_RUN_AS_NODE=1 for process.execPath and augmentedPath() for all child processes", async () => {
    const expectedPath = augmentedPath();

    const nodeEnv = buildSignpostChildEnv(process.execPath, { PATH: "/usr/bin" });
    expect(nodeEnv.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(nodeEnv.PATH).toBe(expectedPath);

    const cliEnv = buildSignpostChildEnv("gh", { PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" });
    expect(cliEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(cliEnv.PATH).toBe(expectedPath);

    const runner = createDefaultSignpostRunner();
    const execOut = await runner.execFile(
      process.execPath,
      ["-e", "process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE, path: process.env.PATH }))"],
      { cwd: tempDir, timeoutMs: 5_000 },
    );
    expect(execOut.ok).toBe(true);
    expect(JSON.parse(execOut.stdout)).toEqual({ runAsNode: "1", path: expectedPath });

    const outFile = join(tempDir, "detached-serve-env.json");
    const fakeCliPath = join(tempDir, "fake-cli.mjs");
    writeFileSync(
      fakeCliPath,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  args: process.argv.slice(2),
  runAsNode: process.env.ELECTRON_RUN_AS_NODE,
  path: process.env.PATH,
}));
`,
      "utf8",
    );
    runner.spawnDetachedServe(fakeCliPath, tempDir);

    const deadline = Date.now() + 5_000;
    while (!existsSync(outFile) && Date.now() < deadline) {
      await runner.sleep(50);
    }
    expect(existsSync(outFile)).toBe(true);
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({
      args: ["serve", "--host", "127.0.0.1", "--port", "4389"],
      runAsNode: "1",
      path: expectedPath,
    });
  });
});
