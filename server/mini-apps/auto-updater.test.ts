import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MiniAppReleaseManifestV1 } from "../../shared/mini-apps.ts";
import { AppDocs } from "../app-docs.ts";
import { isAppAutoUpdateEnabled, MiniAppAutoUpdater } from "./auto-updater.ts";
import { clearImportedMiniAppGrants } from "./backup.ts";
import { ensureMiniApps, MiniApps, type MiniAppActor } from "./registry.ts";
import {
  ADOPTABLE_AGENT_TEAM_HTML_SHA256,
  MiniAppReleaseSource,
  type MiniAppReleaseDescriptor,
  type MiniAppReleaseReader,
  type MiniAppReleaseSummary,
} from "./release-source.ts";

const COMMIT_1 = "1111111111111111111111111111111111111111";
const COMMIT_2 = "2222222222222222222222222222222222222222";
const COMMIT_3 = "3333333333333333333333333333333333333333";

const owner: MiniAppActor = { writeAllowed: true, assertActive: () => undefined, canBind: () => true };
const bot = (botId = "publisher"): MiniAppActor => ({ ...owner, botId });
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

interface ReleaseFixture {
  tagName: string;
  tagCommitSha: string;
  assets: Record<string, Uint8Array>;
}

function buildRelease(params: {
  slug?: string;
  packageId?: string;
  appVersion: string;
  sourceCommit: string;
  html?: string;
  corruptHtml?: boolean;
}): ReleaseFixture {
  const slug = params.slug ?? "agent-team";
  const packageId = params.packageId ?? "mashellhan.agent-team";
  const html = params.html ?? `<!doctype html><html><meta charset="utf-8"><body><h1>${slug} v${params.appVersion}</h1></body></html>`;
  const queries = JSON.stringify({ contractVersion: "0.1-draft", dataSlots: [] });
  const htmlBytes = Buffer.from(html, "utf8");
  const queriesBytes = Buffer.from(queries, "utf8");
  const manifest: MiniAppReleaseManifestV1 = {
    formatVersion: 1,
    packageId,
    appVersion: params.appVersion,
    sourceCommit: params.sourceCommit,
    requires: ["agent-team-v1"],
    artifacts: {
      "index.html": { bytes: htmlBytes.byteLength, sha256: sha256(htmlBytes) },
      "queries.json": { bytes: queriesBytes.byteLength, sha256: sha256(queriesBytes) },
    },
  };
  const tamperedBytes = Buffer.from(htmlBytes);
  if (params.corruptHtml && tamperedBytes.byteLength > 0) {
    tamperedBytes[tamperedBytes.byteLength - 1] = tamperedBytes[tamperedBytes.byteLength - 1]! ^ 0x01;
  }
  return {
    tagName: `mini-app/${slug}/v${params.appVersion}`,
    tagCommitSha: params.sourceCommit,
    assets: {
      "manifest.json": Buffer.from(JSON.stringify(manifest), "utf8"),
      "index.html": params.corruptHtml ? tamperedBytes : htmlBytes,
      "queries.json": queriesBytes,
    },
  };
}

function createHarness(releases: ReleaseFixture[], options: { onReadAsset?: (tagName: string, assetName: string, callIndex: number) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-mini-app-autoupdate-"));
  const db = new DatabaseSync(join(dir, "app.db"));
  ensureMiniApps(db);
  const docs = new AppDocs(join(dir, "docs"));
  const listCalls = vi.fn();
  const assetCalls = new Map<string, number>();
  const reader: MiniAppReleaseReader = {
    async listReleases(_repo, slug): Promise<MiniAppReleaseSummary[]> {
      listCalls(slug);
      return releases
        .filter((release) => release.tagName.startsWith(`mini-app/${slug}/v`))
        .map((release) => ({ tagName: release.tagName, isDraft: false, isPrerelease: false }));
    },
    async viewRelease(_repo, tagName): Promise<MiniAppReleaseDescriptor | null> {
      const found = releases.find((release) => release.tagName === tagName);
      if (!found) return null;
      return {
        tagName: found.tagName,
        tagCommitSha: found.tagCommitSha,
        targetCommitish: "main",
        isDraft: false,
        isPrerelease: false,
        assets: Object.entries(found.assets).map(([name, bytes]) => ({ name, size: bytes.byteLength })),
      };
    },
    async readAsset(_repo, tagName, assetName): Promise<Uint8Array> {
      const key = `${tagName}:${assetName}`;
      const callIndex = (assetCalls.get(key) ?? 0) + 1;
      assetCalls.set(key, callIndex);
      options.onReadAsset?.(tagName, assetName, callIndex);
      const found = releases.find((release) => release.tagName === tagName);
      const bytes = found?.assets[assetName];
      if (!bytes) throw new Error(`Asset ${assetName} missing for ${tagName}`);
      return bytes;
    },
  };
  const releaseSource = new MiniAppReleaseSource({ reader });
  const apps = new MiniApps({
    docs,
    data: {
      validateBinding: async () => undefined,
      readNamed: async () => ({ rows: [], columns: [], revision: 0 }),
      listDatasets: async () => [],
    },
    validPublisher: (id) => id === "publisher",
    access: { database: () => db, write: (work) => work(db) },
    releaseSource,
  });

  const installAdoptableAgentTeam = async (slug = "agent-team") => {
    const html = `<!doctype html><html><body>adoptable-agent-team</body></html>`;
    const hash = sha256(html);
    (ADOPTABLE_AGENT_TEAM_HTML_SHA256 as string[]).push(hash);
    const created = await apps.publish(owner, {
      requestKey: `install-${slug}`,
      expectedRevision: 0,
      slug,
      title: "Agent Team",
      description: "Live roster",
      html,
      bindings: [],
      dashboardKind: "agent-team",
    });
    return {
      app: created.app,
      cleanupHash: () => {
        const idx = (ADOPTABLE_AGENT_TEAM_HTML_SHA256 as string[]).indexOf(hash);
        if (idx >= 0) (ADOPTABLE_AGENT_TEAM_HTML_SHA256 as string[]).splice(idx, 1);
      },
    };
  };

  return {
    dir,
    db,
    apps,
    listCalls,
    installAdoptableAgentTeam,
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("MiniAppAutoUpdater and opt-in update policy", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("defaults auto-update policy and per-app setting to off and performs zero release calls when disabled", async () => {
    const harness = createHarness([buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 })]);
    cleanups.push(harness.cleanup);
    const installed = await harness.installAdoptableAgentTeam();
    cleanups.push(installed.cleanupHash);

    expect(harness.apps.updatePolicy(owner)).toEqual({ autoUpdate: false });
    expect(installed.app.autoUpdate).toBeNull();
    expect(isAppAutoUpdateEnabled(installed.app, false)).toBe(false);

    const updater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => true });
    const result = await updater.runOnce();
    expect(result).toEqual({ checked: 0, updated: 0, skipped: 0, failed: 0, rolledBack: 0, items: [] });
    expect(harness.listCalls).not.toHaveBeenCalled();

    // Bots cannot view or change workspace or per-app auto-update settings, nor check/apply updates.
    expect(() => harness.apps.updatePolicy(bot())).toThrow(/workspace owner/i);
    expect(() => harness.apps.setUpdatePolicy(bot(), { autoUpdate: true })).toThrow(/workspace owner/i);
    expect(() => harness.apps.setAppAutoUpdate(bot(), installed.app.id, { autoUpdate: true })).toThrow(/workspace owner/i);
    await expect(harness.apps.checkUpdate(bot(), installed.app.id)).rejects.toThrow(/workspace owner/i);
    await expect(harness.apps.applyUpdate(bot(), installed.app.id, {
      appVersion: "1.1.0",
      sourceCommit: COMMIT_1,
      expectedRevision: installed.app.revision,
      requestKey: "bot-apply-1",
    })).rejects.toThrow(/workspace owner/i);
  });

  it("upgrades opted-in apps with verified releases, preserves rollback history, and respects per-app opt-out", async () => {
    const releases = [
      buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 }),
    ];
    const harness = createHarness(releases);
    cleanups.push(harness.cleanup);
    const installed = await harness.installAdoptableAgentTeam();
    cleanups.push(installed.cleanupHash);

    const optedIn = harness.apps.setAppAutoUpdate(owner, installed.app.id, { autoUpdate: true });
    expect(optedIn.autoUpdate).toBe(true);

    const updater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => true });
    const first = await updater.runOnce();
    expect(first.checked).toBe(1);
    expect(first.updated).toBe(1);
    expect(first.failed).toBe(0);
    expect(first.items[0]).toMatchObject({
      appId: installed.app.id,
      outcome: "updated",
      toVersion: "1.1.0",
    });

    const docAfterFirst = harness.apps.document(owner, installed.app.id);
    expect(docAfterFirst.app.release?.appVersion).toBe("1.1.0");
    expect(docAfterFirst.app.release?.previousTemplateVersion).toBe(1);
    expect(docAfterFirst.html).toContain("agent-team v1.1.0");
    expect(docAfterFirst.versions.length).toBe(2);

    // Subsequent run finds current release and makes no mutation.
    const second = await updater.runOnce();
    expect(second.checked).toBe(1);
    expect(second.updated).toBe(0);
    expect(second.skipped).toBe(1);
    expect(second.items[0]?.status).toBe("current");

    // Workspace auto-update can be enabled while per-app autoUpdate=false opts this app out.
    releases.push(buildRelease({ appVersion: "1.2.0", sourceCommit: COMMIT_2 }));
    harness.apps.setUpdatePolicy(owner, { autoUpdate: true });
    harness.apps.setAppAutoUpdate(owner, installed.app.id, { autoUpdate: false });
    harness.listCalls.mockClear();
    const optedOutRun = await updater.runOnce();
    expect(optedOutRun.checked).toBe(0);
    expect(harness.listCalls).not.toHaveBeenCalled();

    // Resetting per-app override to null inherits workspace autoUpdate=true.
    harness.apps.setAppAutoUpdate(owner, installed.app.id, { autoUpdate: null });
    const inheritedRun = await updater.runOnce();
    expect(inheritedRun.updated).toBe(1);
    expect(harness.apps.document(owner, installed.app.id).app.release?.appVersion).toBe("1.2.0");

    // Importing a backup clears both workspace and per-app auto-update opt-ins.
    clearImportedMiniAppGrants(harness.db);
    expect(harness.apps.updatePolicy(owner)).toEqual({ autoUpdate: false });
    expect(harness.apps.list(owner)[0]?.autoUpdate).toBeNull();
  });

  it("never overwrites custom locally modified apps even when auto-update is opted in", async () => {
    const harness = createHarness([buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 })]);
    cleanups.push(harness.cleanup);
    const customHtml = "<!doctype html><html><body><h1>My custom edits</h1></body></html>";
    const customApp = await harness.apps.publish(owner, {
      requestKey: "custom-agent-team",
      expectedRevision: 0,
      slug: "agent-team",
      title: "Custom Agent Team",
      description: "Edited locally",
      html: customHtml,
      bindings: [],
      dashboardKind: "agent-team",
    });

    harness.apps.setAppAutoUpdate(owner, customApp.app.id, { autoUpdate: true });
    const updater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => true });
    const result = await updater.runOnce();
    expect(result.checked).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.items[0]).toMatchObject({
      appId: customApp.app.id,
      outcome: "skipped",
      status: "custom",
    });
    expect(harness.apps.document(owner, customApp.app.id).html).toBe(customHtml);
    expect(harness.apps.document(owner, customApp.app.id).app.revision).toBe(1);
  });

  it("keeps the previous version on SHA-256 verification failure and automatically rolls back on post-apply failure", async () => {
    const releases = [
      buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1, corruptHtml: true }),
    ];
    let tamperAfterReads = 0;
    const harness = createHarness(releases, {
      onReadAsset: (tagName, assetName) => {
        if (tamperAfterReads > 0 && tagName === "mini-app/agent-team/v1.1.0" && assetName === "index.html") {
          tamperAfterReads -= 1;
          if (tamperAfterReads === 0) {
            releases[0] = buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1, corruptHtml: true });
          }
        }
      },
    });
    cleanups.push(harness.cleanup);
    const installed = await harness.installAdoptableAgentTeam();
    cleanups.push(installed.cleanupHash);
    harness.apps.setAppAutoUpdate(owner, installed.app.id, { autoUpdate: true });

    const onError = vi.fn();
    const updater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => true, onError });
    // Corrupt SHA-256 caught during checkUpdate skips cleanly as unavailable without mutating the app.
    const corruptCheckRun = await updater.runOnce();
    expect(corruptCheckRun.checked).toBe(1);
    expect(corruptCheckRun.updated).toBe(0);
    expect(corruptCheckRun.skipped).toBe(1);
    expect(corruptCheckRun.items[0]).toMatchObject({
      appId: installed.app.id,
      outcome: "skipped",
      status: "unavailable",
    });
    expect(harness.apps.document(owner, installed.app.id).app.revision).toBe(installed.app.revision);

    // Tampering between checkUpdate and applyUpdate fails SHA-256 verification on apply and preserves the previous version.
    releases[0] = buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 });
    tamperAfterReads = 2;
    const toctouRun = await updater.runOnce();
    tamperAfterReads = 0;
    expect(toctouRun.checked).toBe(1);
    expect(toctouRun.updated).toBe(0);
    expect(toctouRun.failed).toBe(1);
    expect(toctouRun.items[0]?.outcome).toBe("failed");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(harness.apps.document(owner, installed.app.id).app.revision).toBe(installed.app.revision);
    expect(harness.apps.document(owner, installed.app.id).app.templateVersion).toBe(1);

    // Replace with valid 1.1.0, upgrade cleanly, then simulate post-apply verification failure on 1.2.0.
    releases[0] = buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 });
    const validRun = await updater.runOnce();
    expect(validRun.updated).toBe(1);
    const stableBefore = harness.apps.document(owner, installed.app.id);
    expect(stableBefore.app.release?.appVersion).toBe("1.1.0");
    expect(stableBefore.app.templateVersion).toBe(2);

    releases.push(buildRelease({ appVersion: "1.2.0", sourceCommit: COMMIT_3 }));
    const rollbackUpdater = new MiniAppAutoUpdater({
      apps: harness.apps,
      enabled: () => true,
      verifyApplied: () => {
        throw new Error("Rendered smoke check failed");
      },
      onError,
    });
    const rolledBackRun = await rollbackUpdater.runOnce();
    expect(rolledBackRun.checked).toBe(1);
    expect(rolledBackRun.updated).toBe(0);
    expect(rolledBackRun.rolledBack).toBe(1);
    expect(rolledBackRun.items[0]).toMatchObject({
      appId: installed.app.id,
      outcome: "rolled-back",
      fromVersion: "1.1.0",
      toVersion: "1.2.0",
    });

    const afterRollback = harness.apps.document(owner, installed.app.id);
    expect(afterRollback.app.templateVersion).toBe(2);
    expect(afterRollback.app.release?.appVersion).toBe("1.1.0");
    expect(afterRollback.html).toBe(stableBefore.html);

    // Subsequent tick skips the previously rolled-back release instead of looping or hitting 409 idempotency_conflict.
    const skipFailedRun = await rollbackUpdater.runOnce();
    expect(skipFailedRun.checked).toBe(1);
    expect(skipFailedRun.updated).toBe(0);
    expect(skipFailedRun.failed).toBe(0);
    expect(skipFailedRun.rolledBack).toBe(0);
    expect(skipFailedRun.skipped).toBe(1);
    expect(skipFailedRun.items[0]).toMatchObject({
      appId: installed.app.id,
      outcome: "skipped",
      toVersion: "1.2.0",
    });

    // A newer fixed release (1.2.1) applies cleanly without conflict.
    releases.push(buildRelease({ appVersion: "1.2.1", sourceCommit: "4444444444444444444444444444444444444444" }));
    const fixedUpdater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => true });
    const fixedRun = await fixedUpdater.runOnce();
    expect(fixedRun.updated).toBe(1);
    expect(harness.apps.document(owner, installed.app.id).app.release?.appVersion).toBe("1.2.1");

    // Manual rollback followed by re-applying the same release succeeds with a fresh revision-scoped requestKey (no 409).
    const beforeManualRollback = harness.apps.document(owner, installed.app.id);
    await harness.apps.rollback(owner, installed.app.id, {
      expectedRevision: beforeManualRollback.app.revision,
      templateVersion: 2,
      requestKey: "manual-rollback-to-1.1.0",
    });
    const reappliedRun = await fixedUpdater.runOnce();
    expect(reappliedRun.updated).toBe(1);
    expect(reappliedRun.failed).toBe(0);
    expect(harness.apps.document(owner, installed.app.id).app.release?.appVersion).toBe("1.2.1");
  });

  it("completes compensating rollback even if enabled() flips or stop() is called mid-verify, and isolates stop/start generations", async () => {
    const releases = [
      buildRelease({ appVersion: "1.1.0", sourceCommit: COMMIT_1 }),
    ];
    const harness = createHarness(releases);
    cleanups.push(harness.cleanup);
    const installed = await harness.installAdoptableAgentTeam();
    cleanups.push(installed.cleanupHash);
    harness.apps.setAppAutoUpdate(owner, installed.app.id, { autoUpdate: true });

    // First upgrade cleanly to 1.1.0.
    let enabled = true;
    const baseUpdater = new MiniAppAutoUpdater({ apps: harness.apps, enabled: () => enabled });
    expect((await baseUpdater.runOnce()).updated).toBe(1);
    const stable = harness.apps.document(owner, installed.app.id);

    // Next release 1.2.0 fails verifyApplied right as enabled() turns false and stop() is called (e.g. moveFreeze).
    releases.push(buildRelease({ appVersion: "1.2.0", sourceCommit: COMMIT_2 }));
    let releaseVerifyGate!: () => void;
    let enteredVerify!: () => void;
    const verifyEntered = new Promise<void>((resolve) => { enteredVerify = resolve; });
    const verifyGate = new Promise<void>((resolve) => { releaseVerifyGate = resolve; });

    const racingUpdater = new MiniAppAutoUpdater({
      apps: harness.apps,
      enabled: () => enabled,
      initialDelayMs: 60_000,
      intervalMs: 60_000,
      verifyApplied: async () => {
        enteredVerify();
        await verifyGate;
        throw new Error("Verification failed during freeze");
      },
    });
    cleanups.push(() => racingUpdater.stop());

    const inflightRun = racingUpdater.runOnce();
    await verifyEntered;

    // Simulate moveFreeze: enabled flips to false and stop() is invoked, then immediately restarted.
    enabled = false;
    racingUpdater.stop();
    enabled = true;
    racingUpdater.start();

    // A new generation runOnce() queues cleanly behind the draining run rather than returning the old aborted run.
    const nextGenRunPromise = racingUpdater.runOnce();
    expect(nextGenRunPromise).not.toBe(inflightRun);

    // Let verifyApplied throw; compensating rollback must still succeed despite transient stop/enabled flip.
    releaseVerifyGate();
    const firstResult = await inflightRun;
    expect(firstResult.rolledBack).toBe(1);
    expect(firstResult.failed).toBe(0);
    expect(harness.apps.document(owner, installed.app.id).app.templateVersion).toBe(stable.app.templateVersion);
    expect(harness.apps.document(owner, installed.app.id).app.release?.appVersion).toBe("1.1.0");

    // The queued next-generation run observes the rolled-back 1.2.0 and skips it cleanly.
    const nextGenResult = await nextGenRunPromise;
    expect(nextGenResult.checked).toBe(1);
    expect(nextGenResult.skipped).toBe(1);
    expect(nextGenResult.updated).toBe(0);
    expect(nextGenResult.failed).toBe(0);
  });
});
