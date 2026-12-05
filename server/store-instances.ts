import { approvalModeFor, modelSwitchNeedsAsk } from "../shared/approval-mode.ts";
import { REMOVED_COMPUTER_DRIVER, type ComputerEngineMove } from "./computer-engine-removal.ts";
import type { ModelSelection } from "./contracts.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

const ASK_NOW = { approvalMode: "ask" as const, autoApprove: false, alwaysAllow: [] as string[] };

export interface RetireInstancesOptions {
  driverKind?: string;
  canWorkOnCloud: boolean;
  keepCloud: (bot: BotRecord) => boolean;
}

export interface RetiredBotChange {
  bot: BotRecord;
  patch: Partial<BotRecord>;
  tasks: Partial<TaskRecord>[];
}

export function renameBotInstances(bots: readonly BotRecord[], ids: ReadonlyMap<string, string>): BotRecord[] {
  const touches = (record?: Record<string, unknown>) => Boolean(record && Object.keys(record).some(key => ids.has(key)));
  const rename = <T>(record: Record<string, T>): Record<string, T> => {
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(record)) {
      const target = ids.get(key);
      if (!target) next[key] = value;
      else if (!Object.prototype.hasOwnProperty.call(record, target)) next[target] = value;
    }
    return next;
  };
  const changed: BotRecord[] = [];
  for (const bot of bots) {
    let dirty = false;
    const selected = ids.get(bot.modelSelection.instanceId);
    if (selected) { bot.modelSelection = { ...bot.modelSelection, instanceId: selected }; dirty = true; }
    const startsOn = bot.newThreadModel && ids.get(bot.newThreadModel.instanceId);
    if (startsOn) { bot.newThreadModel = { ...bot.newThreadModel!, instanceId: startsOn }; dirty = true; }
    if (touches(bot.resumeCursors)) { bot.resumeCursors = rename(bot.resumeCursors); dirty = true; }
    for (const task of bot.tasks ?? []) {
      const taskSelected = task.modelSelection && ids.get(task.modelSelection.instanceId);
      if (task.modelSelection && taskSelected) { task.modelSelection = { ...task.modelSelection, instanceId: taskSelected }; dirty = true; }
      if (touches(task.resumeCursors)) { task.resumeCursors = rename(task.resumeCursors); dirty = true; }
      if (task.handedMessages && touches(task.handedMessages)) { task.handedMessages = rename(task.handedMessages); dirty = true; }
      const last = task.lastInstanceId && ids.get(task.lastInstanceId);
      if (last) { task.lastInstanceId = last; dirty = true; }
    }
    if (dirty) changed.push(bot);
  }
  return changed;
}

export function planRetireInstances(
  bots: readonly BotRecord[],
  ids: ReadonlySet<string>,
  replacement: ModelSelection,
  options: RetireInstancesOptions,
  projectBotForTask: (botId: string, threadId: string) => BotRecord | null,
): { changes: RetiredBotChange[]; moves: ComputerEngineMove[] } {
  const retired = (selection?: { instanceId: string }) => Boolean(selection && ids.has(selection.instanceId));
  const without = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !ids.has(key)));
  const touches = (record?: Record<string, unknown>) => Boolean(record && Object.keys(record).some(key => ids.has(key)));
  const needsAsk = (target: Parameters<typeof approvalModeFor>[0]) =>
    modelSwitchNeedsAsk(approvalModeFor(target), REMOVED_COMPUTER_DRIVER, options.driverKind);
  const changes: RetiredBotChange[] = [];
  const moves: ComputerEngineMove[] = [];
  for (const bot of bots) {
    const patch: Partial<BotRecord> = retired(bot.imageModelSelection) ? { imageModelSelection: undefined } : {};
    const tasks = (bot.tasks ?? []).map((): Partial<TaskRecord> => ({}));
    const botMoved = retired(bot.modelSelection);
    const keepsCloud = options.canWorkOnCloud && options.keepCloud(bot);
    let botAsk = false;
    if (botMoved) {
      if (bot.computer === undefined && keepsCloud) patch.computer = "cloud";
      if (needsAsk(bot)) { Object.assign(patch, structuredClone(ASK_NOW)); botAsk = true; }
      patch.modelSelection = structuredClone(replacement);
    }
    if (bot.fallback?.some(retired)) {
      const kept = bot.fallback.filter(candidate => !retired(candidate));
      patch.fallback = kept.length ? kept : undefined;
    }
    if (touches(bot.resumeCursors)) patch.resumeCursors = without(bot.resumeCursors);
    if (retired(bot.newThreadModel)) patch.newThreadModel = undefined;
    const computer = patch.computer ?? bot.computer;
    const cloudAfterMove = (pin: TaskRecord["surface"], pinSource: TaskRecord["surfaceSource"]): Pick<ComputerEngineMove, "cloud" | "noComputer"> => {
      const place = pin ?? bot.computer;
      const wasCloud = place === "cloud" || (place === undefined && options.keepCloud(bot));
      if (!wasCloud || options.canWorkOnCloud) return { cloud: wasCloud, noComputer: false };
      const personPin = pin !== undefined && pinSource !== "auto";
      const still = personPin ? pin : bot.computer;
      return { cloud: false, noComputer: still !== "cloud" ? "auto" : personPin ? "pin" : "works-on" };
    };
    (bot.tasks ?? []).forEach((task, index) => {
      const taskPatch = tasks[index]!;
      // Read before anything changes: a thread that follows the bot's level has it here.
      const before = projectBotForTask(bot.id, task.threadId)!;
      if (botAsk) {
        Object.assign(taskPatch, {
          approvalMode: before.approvalMode, autoApprove: before.autoApprove, alwaysAllow: structuredClone(before.alwaysAllow ?? []),
        });
      }
      const moved = task.modelSelection ? retired(task.modelSelection) : botMoved;
      if (moved) {
        if (!botMoved && computer === undefined && task.surface === undefined && keepsCloud) {
          taskPatch.surface = "cloud";
          taskPatch.surfaceSource = "auto";
        }
        if (!options.canWorkOnCloud && task.surface === "cloud" && task.surfaceSource === "auto") {
          taskPatch.surface = undefined;
          taskPatch.surfaceSource = undefined;
        }
        const ask = needsAsk(before);
        if (ask) Object.assign(taskPatch, structuredClone(ASK_NOW));
        if (task.modelSelection) taskPatch.modelSelection = structuredClone(replacement);
        const scope = botMoved && task.threadId === bot.threadId ? "bot" : "conversation";
        moves.push({
          botId: bot.id, threadId: task.threadId, scope, ...cloudAfterMove(task.surface, task.surfaceSource),
          askNow: ask || (scope === "bot" && botAsk),
        });
      } else if (botMoved && task.threadId === bot.threadId) {
        moves.push({ botId: bot.id, threadId: task.threadId, scope: "bot-only", ...cloudAfterMove(undefined, undefined), askNow: botAsk });
      }
      if (touches(task.resumeCursors)) taskPatch.resumeCursors = without(task.resumeCursors);
      if (task.handedMessages && touches(task.handedMessages)) taskPatch.handedMessages = without(task.handedMessages);
    });
    if (Object.keys(patch).length || tasks.some(taskPatch => Object.keys(taskPatch).length)) changes.push({ bot, patch, tasks });
  }
  return { changes, moves };
}
