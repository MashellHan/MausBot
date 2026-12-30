import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { Coordinator, HandoffView } from "../coordinator.ts";
import { applicationDatabase, withApplicationWrite } from "../message-db.ts";
import type { WorkOrigin } from "../peer-provenance.ts";
import {
  buildRecoveryBlockedNotice,
  buildRecoveryWakeupPrompt,
  classifyBackgroundTool,
  RestartRecoveryStore,
  sanitizeRecoveryText,
  type BackgroundTaskRecord,
} from "../restart-recovery.ts";
import { type RestartRecoveryConfig } from "../restart-recovery-config.ts";
import type { RestartRecoveryMeta } from "../runtime/types.ts";
import { conversationLanguage, serverLine } from "../server-lines.ts";
import type { BotRecord, Store, StoreChange } from "../store.ts";

export interface RestartRecoveryEventInput {
  type: string;
  threadId: string;
  turnId?: string;
  itemType?: string;
  itemId?: string;
  title?: string;
  input?: unknown;
  ok?: boolean;
  stopReason?: string | null;
  message?: string;
  output?: string;
}

export interface RestartRecoveryHostDeps {
  dataDir: string;
  store: Pick<Store, "bot" | "botByThread" | "taskByThread" | "appendMessage" | "patchTask">;
  coordinator(): Pick<Coordinator, "active" | "continuesAfterRestart" | "inThread" | "all">;
  burstActiveThreadIds(): Set<string>;
  config(): RestartRecoveryConfig;
  isShuttingDown(): boolean;
  isThreadBlocked(botId: string, threadId: string): boolean;
  isThreadBusy(botId: string, threadId: string): boolean;
  canStartTurn(botId: string, threadId: string): boolean;
  startRecoveryTurn(botId: string, threadId: string, prompt: string): Promise<void>;
  queueRecoveryTurn(botId: string, threadId: string, prompt: string): void;
  originOf?(threadId: string): WorkOrigin;
  notify?(bot: BotRecord, threadId: string, text: string): void;
  onChanged?(): void;
  log?: (line: string) => void;
  now?: () => number;
}

export interface RestartRecoveryHost {
  readonly store: RestartRecoveryStore;
  resolveWorkingDir(botId: string, threadId?: string): string;
  onRuntimeEvent(event: RestartRecoveryEventInput, resolvedTitle?: string, opts?: { clientStopped?: boolean }): void;
  onSelfThreadOpened(input: {
    parentBotId: string;
    parentThreadId: string;
    childThreadId: string;
    summary: string;
    state: "running" | "queued";
  }): void;
  onUserStoppedThread(threadId: string): void;
  onStoreChange(change: StoreChange): void;
  runtimeRestartMeta(node: HandoffView, children: readonly HandoffView[]): RestartRecoveryMeta | undefined;
  reconcileOnBoot(): Promise<void>;
  close(): void;
}

const RESCHEDULE_DELAY_MS = 2_000;

export function createRestartRecoveryHost(deps: RestartRecoveryHostDeps): RestartRecoveryHost {
  const recoveryStore = new RestartRecoveryStore({
    database: () => applicationDatabase(),
    write: (fn) => withApplicationWrite(fn),
    now: deps.now,
  });
  const log = deps.log ?? ((line: string) => console.warn(`restart-recovery: ${line}`));
  const pendingWakeups = new Map<ReturnType<typeof setTimeout>, readonly BackgroundTaskRecord[]>();
  const asyncLaunchTasksByThread = new Map<string, { botId: string; taskIds: Set<string> }>();
  let closed = false;

  function clearAsyncLaunches(threadId: string): void {
    asyncLaunchTasksByThread.delete(threadId);
  }

  function clearAsyncLaunchesByBot(botId: string): void {
    for (const [threadId, entry] of asyncLaunchTasksByThread) {
      if (entry.botId === botId) asyncLaunchTasksByThread.delete(threadId);
    }
  }

  function resolveWorkingDir(botId: string, threadId?: string): string {
    const task = threadId ? deps.store.taskByThread(botId, threadId) : undefined;
    const bot = deps.store.bot(botId);
    const configured = task?.cwd ?? bot?.cwd;
    if (configured) return configured;
    let base = deps.dataDir;
    try {
      if (existsSync(deps.dataDir)) base = realpathSync(deps.dataDir);
    } catch {
      base = deps.dataDir;
    }
    return threadId ? join(base, "task-workspaces", botId, threadId) : base;
  }

  function postBlockedNotice(parentBotId: string, parentThreadId: string, text: string): void {
    const bot = deps.store.bot(parentBotId);
    if (!bot || !deps.store.taskByThread(parentBotId, parentThreadId)) return;
    deps.store.appendMessage(parentThreadId, {
      role: "bot",
      kind: "activity",
      tool: { name: `notice: ${text}`, ok: false },
    });
    deps.store.patchTask(parentBotId, parentThreadId, { unread: true });
    deps.notify?.(bot, parentThreadId, text);
  }

  function ownedThreadIds(): Set<string> {
    const owned = new Set<string>(deps.burstActiveThreadIds());
    const coord = deps.coordinator();
    for (const node of coord.active()) {
      owned.add(node.threadId);
      if (coord.continuesAfterRestart(node.threadId)) owned.add(node.threadId);
    }
    // Only a Runtime node whose turn was actually restarted/settled here owns recovery of this boot cleanly.
    const bootCutThreshold = (deps.now?.() ?? Date.now()) - 60_000;
    for (const node of coord.all()) {
      if (
        (node.restart !== undefined || (node.outcome === "interrupted" && (node.lastProgressAt ?? node.createdAt) >= bootCutThreshold))
        && !node.parentId
      ) {
        owned.add(node.threadId);
      }
    }
    return owned;
  }

  function safeRevert(tasks: readonly BackgroundTaskRecord[]): void {
    try {
      recoveryStore.revertRecovered(tasks.map(t => t.id));
    } catch (error) {
      log(`revertRecovered failed: ${String(error)}`);
    }
  }

  async function dispatchGroup(botId: string, threadId: string, tasks: readonly BackgroundTaskRecord[]): Promise<void> {
    if (closed || deps.isShuttingDown()) {
      safeRevert(tasks);
      return;
    }
    const bot = deps.store.bot(botId);
    if (!bot || !deps.store.taskByThread(botId, threadId)) return;
    if (deps.isThreadBlocked(botId, threadId)) {
      safeRevert(tasks);
      return;
    }
    const prompt = buildRecoveryWakeupPrompt(tasks);
    const language = conversationLanguage(threadId);
    if (deps.isThreadBusy(botId, threadId) || !deps.canStartTurn(botId, threadId)) {
      try {
        deps.queueRecoveryTurn(botId, threadId, prompt);
        deps.store.appendMessage(threadId, {
          role: "bot",
          kind: "activity",
          tool: { name: `notice: ${serverLine(language, "server.restartRecovery.queued", { count: tasks.length })}`, ok: true },
        });
      } catch (error) {
        log(`queue failed for ${threadId}: ${String(error)}`);
        safeRevert(tasks);
      }
      return;
    }
    try {
      deps.store.appendMessage(threadId, {
        role: "bot",
        kind: "activity",
        tool: { name: `notice: ${serverLine(language, "server.restartRecovery.resuming", { count: tasks.length })}`, ok: true },
      });
    } catch (error) {
      log(`appendMessage failed for ${threadId}: ${String(error)}`);
    }
    try {
      await deps.startRecoveryTurn(botId, threadId, prompt);
    } catch (error) {
      log(`wakeup failed for ${threadId}: ${String(error)}`);
      if (closed || deps.isShuttingDown()) {
        safeRevert(tasks);
        return;
      }
      try {
        deps.queueRecoveryTurn(botId, threadId, prompt);
      } catch (queueError) {
        log(`fallback queue failed for ${threadId}: ${String(queueError)}`);
        safeRevert(tasks);
      }
      return;
    }
    try {
      deps.store.patchTask(botId, threadId, { unread: true });
    } catch (error) {
      log(`patchTask failed for ${threadId}: ${String(error)}`);
    }
  }

  return {
    store: recoveryStore,
    resolveWorkingDir,

    onRuntimeEvent(event, resolvedTitle, opts) {
      if (deps.isShuttingDown()) return;
      try {
        if (event.type === "item.started" && event.itemType === "tool" && event.itemId) {
          const title = resolvedTitle ?? event.title ?? "tool";
          const classified = classifyBackgroundTool(title, event.input);
          if (!classified) return;
          const owner = deps.store.botByThread(event.threadId);
          if (!owner) return;
          const cfg = deps.config();
          const taskId = `tool:${event.threadId}:${event.itemId}`;
          recoveryStore.trackStart({
            id: taskId,
            parentBotId: owner.id,
            parentThreadId: event.threadId,
            turnId: event.turnId ?? null,
            itemId: event.itemId,
            kind: classified.kind,
            role: classified.role,
            taskSummary: classified.taskSummary,
            workingDir: resolveWorkingDir(owner.id, event.threadId),
            maxAutoRecoveries: cfg.maxAutoRecoveries,
          });
          if (classified.asyncLaunch) {
            let entry = asyncLaunchTasksByThread.get(event.threadId);
            if (!entry) {
              entry = { botId: owner.id, taskIds: new Set() };
              asyncLaunchTasksByThread.set(event.threadId, entry);
            } else {
              entry.botId = owner.id;
            }
            entry.taskIds.add(taskId);
          }
          return;
        }
        if (event.type === "item.completed" && event.itemType === "tool" && event.itemId) {
          const taskId = `tool:${event.threadId}:${event.itemId}`;
          const launched = asyncLaunchTasksByThread.get(event.threadId)?.taskIds;
          if (event.ok === false) {
            launched?.delete(taskId);
            if (launched?.size === 0) asyncLaunchTasksByThread.delete(event.threadId);
            recoveryStore.trackFail(taskId, typeof event.output === "string" ? event.output : undefined);
          } else if (!launched?.has(taskId)) {
            recoveryStore.trackComplete(taskId);
          }
          return;
        }
        if (event.type === "turn.completed") {
          const stopped = event.stopReason === "interrupted" || opts?.clientStopped === true;
          const launched = asyncLaunchTasksByThread.get(event.threadId)?.taskIds;
          clearAsyncLaunches(event.threadId);
          if (stopped) {
            recoveryStore.dismissThreadTasks(event.threadId);
            return;
          }
          const keepTaskIds = event.ok !== false && launched?.size ? launched : undefined;
          recoveryStore.markTurnSettled(
            event.threadId,
            event.ok !== false,
            event.ok === false ? event.message : undefined,
            undefined,
            keepTaskIds ? { keepTaskIds } : undefined,
          );
        }
      } catch (error) {
        log(`onRuntimeEvent(${event.type}) failed for ${event.threadId}: ${String(error)}`);
      }
    },

    onSelfThreadOpened({ parentBotId, parentThreadId, childThreadId, summary }) {
      if (deps.isShuttingDown()) return;
      try {
        const cfg = deps.config();
        recoveryStore.trackStart({
          id: `self:${childThreadId}`,
          parentBotId,
          parentThreadId,
          childBotId: parentBotId,
          childThreadId,
          kind: "self_thread",
          role: "parallel-thread",
          taskSummary: sanitizeRecoveryText(summary, 280),
          workingDir: resolveWorkingDir(parentBotId, childThreadId),
          maxAutoRecoveries: cfg.maxAutoRecoveries,
        });
      } catch (error) {
        log(`onSelfThreadOpened failed for ${childThreadId}: ${String(error)}`);
      }
    },

    onUserStoppedThread(threadId) {
      try {
        clearAsyncLaunches(threadId);
        recoveryStore.dismissThreadTasks(threadId);
      } catch (error) {
        log(`onUserStoppedThread failed for ${threadId}: ${String(error)}`);
      }
    },

    onStoreChange(change) {
      try {
        if (change.type === "bot.deleted") {
          clearAsyncLaunchesByBot(change.botId);
          recoveryStore.deleteByBot(change.botId);
        } else if (change.type === "thread.deleted") {
          clearAsyncLaunches(change.threadId);
          recoveryStore.deleteByThread(change.threadId);
        }
      } catch (error) {
        log(`onStoreChange(${change.type}) failed: ${String(error)}`);
      }
    },

    runtimeRestartMeta(node, children) {
      if (!node.restart) return undefined;
      try {
        const cfg = deps.config();
        const consumed = recoveryStore.consumeInterruptedForThread(node.threadId, cfg);
        const workingDir = resolveWorkingDir(node.botId, node.threadId);
        const brief = sanitizeRecoveryText(node.text, 200);
        const interruptedTasks = [
          ...children
            .filter(c => c.restarts > 0 || c.outcome === "interrupted")
            .map(c => ({
              role: deps.store.bot(c.botId)?.name ?? c.botId,
              kind: "teammate",
              summary: sanitizeRecoveryText(c.text, 160),
              workingDir: resolveWorkingDir(c.botId, c.threadId),
            })),
          ...consumed.map(t => ({
            role: t.role || t.kind,
            kind: t.kind,
            summary: sanitizeRecoveryText(t.taskSummary, 160),
            workingDir: t.workingDir || workingDir,
          })),
        ];
        return {
          workingDir,
          ...(brief ? { brief } : {}),
          ...(interruptedTasks.length ? { interruptedTasks } : {}),
        };
      } catch (error) {
        log(`runtimeRestartMeta failed for ${node.threadId}: ${String(error)}`);
        return undefined;
      }
    },

    async reconcileOnBoot() {
      if (closed || deps.isShuttingDown()) return;
      try {
        recoveryStore.pruneOldTasks();
        const cfg = deps.config();
        const owned = ownedThreadIds();
        const plan = recoveryStore.planBootReconciliation({
          config: cfg,
          ownedThreadIds: owned,
          threadExists: (botId, threadId) => Boolean(deps.store.bot(botId) && deps.store.taskByThread(botId, threadId)),
        });

        for (const notice of plan.notices) {
          if (closed || deps.isShuttingDown()) {
            for (const remaining of plan.wakeups) safeRevert(remaining.tasks);
            return;
          }
          try {
            const text = buildRecoveryBlockedNotice(notice.tasks, notice.reason, conversationLanguage(notice.parentThreadId));
            postBlockedNotice(notice.parentBotId, notice.parentThreadId, text);
          } catch (error) {
            log(`postBlockedNotice failed for ${notice.parentThreadId}: ${String(error)}`);
          }
        }

        for (let i = 0; i < plan.wakeups.length; i += 1) {
          const group = plan.wakeups[i]!;
          if (closed || deps.isShuttingDown()) {
            for (let j = i; j < plan.wakeups.length; j += 1) {
              safeRevert(plan.wakeups[j]!.tasks);
            }
            return;
          }
          if (i === 0) {
            await dispatchGroup(group.parentBotId, group.parentThreadId, group.tasks).catch((error) => {
              log(`dispatchGroup failed for ${group.parentThreadId}: ${String(error)}`);
            });
          } else {
            const timer = setTimeout(() => {
              pendingWakeups.delete(timer);
              void dispatchGroup(group.parentBotId, group.parentThreadId, group.tasks).catch((error) => {
                log(`scheduled dispatchGroup failed for ${group.parentThreadId}: ${String(error)}`);
              });
            }, i * RESCHEDULE_DELAY_MS);
            timer.unref?.();
            pendingWakeups.set(timer, group.tasks);
          }
        }
        if (plan.wakeups.length > 0 || plan.notices.length > 0 || plan.expiredCount > 0) {
          deps.onChanged?.();
        }
      } catch (error) {
        log(`reconcileOnBoot failed: ${String(error)}`);
      }
    },

    close() {
      closed = true;
      for (const [timer, tasks] of pendingWakeups) {
        clearTimeout(timer);
        pendingWakeups.delete(timer);
        safeRevert(tasks);
      }
    },
  };
}
