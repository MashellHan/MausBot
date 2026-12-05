import type { MiniAppSummary, MiniAppUpdateStatus } from "../../shared/mini-apps.ts";
import type { MiniAppActor, MiniApps } from "./registry.ts";

export const DEFAULT_AUTO_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS = 60 * 1000;

export interface MiniAppAutoUpdateItemResult {
  appId: string;
  slug: string;
  outcome: "updated" | "skipped" | "failed" | "rolled-back";
  status?: MiniAppUpdateStatus;
  fromVersion?: string | null;
  toVersion?: string;
  error?: string;
}

export interface MiniAppAutoUpdateRunResult {
  checked: number;
  updated: number;
  skipped: number;
  failed: number;
  rolledBack: number;
  items: MiniAppAutoUpdateItemResult[];
}

export interface MiniAppAutoUpdaterDeps {
  apps: Pick<MiniApps, "list" | "updatePolicy" | "checkUpdate" | "applyUpdate" | "rollback" | "document">;
  enabled(): boolean;
  intervalMs?: number;
  initialDelayMs?: number;
  verifyApplied?: (app: MiniAppSummary) => Promise<void> | void;
  onError?: (appId: string, error: unknown) => void;
}

export function isAppAutoUpdateEnabled(app: Pick<MiniAppSummary, "autoUpdate">, workspaceAutoUpdate: boolean): boolean {
  if (app.autoUpdate === true) return true;
  if (app.autoUpdate === false) return false;
  return workspaceAutoUpdate;
}

function ownerActor(enabled: () => boolean): MiniAppActor {
  return {
    writeAllowed: true,
    assertActive() {
      if (!enabled()) {
        throw Object.assign(new Error("Mini App auto-updater is inactive."), { status: 403 });
      }
    },
    canBind: () => false,
  };
}

/**
 * Compensating rollback actor used only after applyUpdate has already committed
 * a new revision and post-apply verification failed, so transient enabled() flips
 * or pause/stop transitions cannot leave an app stuck on an unverified version.
 */
const rollbackOwnerActor: MiniAppActor = {
  writeAllowed: true,
  assertActive: () => undefined,
  canBind: () => false,
};

function releaseKey(appId: string, appVersion: string, sourceCommit: string): string {
  return `${appId}:${appVersion}:${sourceCommit}`;
}

/**
 * Periodically checks and applies verified releases for active local Mini Apps
 * explicitly opted in by the workspace owner. Does zero release-source work
 * when no app is opted in, never overwrites custom apps, skips releases that
 * previously failed post-apply verification, and rolls back if verification fails.
 */
export class MiniAppAutoUpdater {
  private readonly apps: MiniAppAutoUpdaterDeps["apps"];
  private readonly enabled: () => boolean;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly verifyApplied?: (app: MiniAppSummary) => Promise<void> | void;
  private readonly onError?: (appId: string, error: unknown) => void;
  private readonly rolledBackReleases = new Set<string>();
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<MiniAppAutoUpdateRunResult> | null = null;
  private inflightGeneration = -1;
  private generation = 0;
  private abortController: AbortController | null = null;
  private stopped = false;

  constructor(deps: MiniAppAutoUpdaterDeps) {
    this.apps = deps.apps;
    this.enabled = deps.enabled;
    this.intervalMs = deps.intervalMs ?? DEFAULT_AUTO_UPDATE_INTERVAL_MS;
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_AUTO_UPDATE_INITIAL_DELAY_MS;
    this.verifyApplied = deps.verifyApplied;
    this.onError = deps.onError;
  }

  start(): void {
    if (!this.stopped && (this.initialTimer || this.intervalTimer)) return;
    this.stopped = false;
    this.generation += 1;
    const startedGeneration = this.generation;
    const tick = () => {
      if (this.stopped || this.generation !== startedGeneration) return;
      void this.runOnce().catch(() => undefined);
    };
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (this.stopped || this.generation !== startedGeneration) return;
      tick();
      this.intervalTimer = setInterval(tick, this.intervalMs);
      this.intervalTimer.unref?.();
    }, this.initialDelayMs);
    this.initialTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
  }

  runOnce(signal?: AbortSignal): Promise<MiniAppAutoUpdateRunResult> {
    const gen = this.generation;
    if (this.inflight && this.inflightGeneration === gen) return this.inflight;
    const prior = this.inflight;
    const run = (async () => {
      if (prior) {
        await prior.catch(() => undefined);
      }
      return this.execute(gen, signal);
    })().finally(() => {
      if (this.inflight === run) {
        this.inflight = null;
        this.inflightGeneration = -1;
      }
    });
    this.inflight = run;
    this.inflightGeneration = gen;
    return run;
  }

  private async execute(gen: number, externalSignal?: AbortSignal): Promise<MiniAppAutoUpdateRunResult> {
    const empty: MiniAppAutoUpdateRunResult = { checked: 0, updated: 0, skipped: 0, failed: 0, rolledBack: 0, items: [] };
    if (this.stopped || gen !== this.generation || externalSignal?.aborted || !this.enabled()) return empty;

    const actor = ownerActor(this.enabled);
    const policy = this.apps.updatePolicy(actor);
    const candidates = this.apps.list(actor).filter(
      (app) => app.status === "active" && isAppAutoUpdateEnabled(app, policy.autoUpdate),
    );
    if (candidates.length === 0) return empty;

    const runAbort = new AbortController();
    this.abortController = runAbort;
    const signal = externalSignal ? AbortSignal.any([externalSignal, runAbort.signal]) : runAbort.signal;
    const items: MiniAppAutoUpdateItemResult[] = [];
    let checked = 0;
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    let rolledBack = 0;

    try {
      for (const app of candidates) {
        if (signal.aborted || this.stopped || gen !== this.generation || !this.enabled()) break;
        checked += 1;
        try {
          const check = await this.apps.checkUpdate(actor, app.id, signal);
          if (check.status !== "available" || !check.available) {
            skipped += 1;
            items.push({
              appId: app.id,
              slug: app.slug,
              outcome: "skipped",
              status: check.status,
              fromVersion: check.installedVersion,
            });
            continue;
          }
          const target = check.available;
          const candidateKey = releaseKey(app.id, target.appVersion, target.sourceCommit);
          if (this.rolledBackReleases.has(candidateKey)) {
            skipped += 1;
            items.push({
              appId: app.id,
              slug: app.slug,
              outcome: "skipped",
              status: "unavailable",
              fromVersion: check.installedVersion,
              toVersion: target.appVersion,
              error: "Release previously failed verification and was rolled back.",
            });
            continue;
          }
          const previousTemplateVersion = app.templateVersion;
          const applied = await this.apps.applyUpdate(
            actor,
            app.id,
            {
              appVersion: target.appVersion,
              sourceCommit: target.sourceCommit,
              expectedRevision: app.revision,
              requestKey: `auto-update:${app.id}:${app.revision}:${target.appVersion}:${target.sourceCommit.slice(0, 12)}`,
            },
            signal,
          );
          try {
            this.apps.document(rollbackOwnerActor, app.id);
            await this.verifyApplied?.(applied.app);
          } catch (verifyError) {
            this.onError?.(app.id, verifyError);
            this.rolledBackReleases.add(candidateKey);
            const message = verifyError instanceof Error ? verifyError.message : "Post-update verification failed.";
            if (applied.app.templateVersion !== previousTemplateVersion) {
              try {
                await this.apps.rollback(rollbackOwnerActor, app.id, {
                  expectedRevision: applied.app.revision,
                  templateVersion: previousTemplateVersion,
                  requestKey: `auto-rollback:${app.id}:${applied.app.revision}:${previousTemplateVersion}`,
                });
                rolledBack += 1;
                items.push({
                  appId: app.id,
                  slug: app.slug,
                  outcome: "rolled-back",
                  fromVersion: check.installedVersion,
                  toVersion: target.appVersion,
                  error: message,
                });
                continue;
              } catch (rollbackError) {
                this.onError?.(app.id, rollbackError);
              }
            }
            failed += 1;
            items.push({
              appId: app.id,
              slug: app.slug,
              outcome: "failed",
              fromVersion: check.installedVersion,
              toVersion: target.appVersion,
              error: message,
            });
            continue;
          }
          updated += 1;
          items.push({
            appId: app.id,
            slug: app.slug,
            outcome: "updated",
            fromVersion: check.installedVersion,
            toVersion: target.appVersion,
          });
        } catch (error) {
          if (signal.aborted || this.stopped || gen !== this.generation) break;
          this.onError?.(app.id, error);
          failed += 1;
          items.push({
            appId: app.id,
            slug: app.slug,
            outcome: "failed",
            error: error instanceof Error ? error.message : "Mini App auto-update failed.",
          });
        }
      }
      return { checked, updated, skipped, failed, rolledBack, items };
    } finally {
      if (this.abortController === runAbort) this.abortController = null;
    }
  }
}
