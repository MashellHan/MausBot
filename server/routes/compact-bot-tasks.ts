// Shared server-side compact bot-task trimmer for remote PWA endpoints and SSE frames.

export const COMPACT_BOT_TASK_LIMIT = 24;

export interface CompactableTask {
  threadId: string;
  routineRunId?: string;
  pinned?: boolean;
  busy?: boolean;
  unread?: boolean;
  waitingForTeammates?: boolean;
  activity?: string;
  updatedAt?: number;
  createdAt?: number;
}

export interface CompactableBot<TTask extends CompactableTask = CompactableTask> {
  threadId?: string;
  mainThreadId?: string;
  tasks?: TTask[];
}

function isActiveTask(task: CompactableTask, bot: Pick<CompactableBot, "threadId">): boolean {
  return (
    task.threadId === bot.threadId ||
    task.busy === true ||
    task.waitingForTeammates === true ||
    task.activity === "working" ||
    task.activity === "waiting-on-you" ||
    task.activity === "running" ||
    task.activity === "parked.computer"
  );
}

function isRetainedPriorityTask(task: CompactableTask, bot: Pick<CompactableBot, "threadId" | "mainThreadId">): boolean {
  return (
    task.threadId === bot.threadId ||
    task.threadId === bot.mainThreadId ||
    task.pinned === true ||
    task.busy === true ||
    task.unread === true ||
    task.waitingForTeammates === true ||
    task.activity === "working" ||
    task.activity === "waiting-on-you" ||
    task.activity === "running" ||
    task.activity === "parked.computer"
  );
}

/**
 * Trims completed historical `routineRunId` tasks and caps inactive historical tasks to `limit`
 * while always preserving current, main, pinned, unread, busy, working, and waiting tasks.
 */
export function compactBotTasks<TTask extends CompactableTask, TBot extends CompactableBot<TTask>>(
  bot: TBot,
  limit = COMPACT_BOT_TASK_LIMIT,
): TBot {
  if (!Array.isArray(bot.tasks)) return bot;
  const filtered = bot.tasks.filter((task) => !task.routineRunId || isActiveTask(task, bot) || task.pinned === true || task.unread === true);
  if (filtered.length <= limit) {
    return filtered.length === bot.tasks.length ? bot : { ...bot, tasks: filtered };
  }
  const priority = filtered.filter((task) => isRetainedPriorityTask(task, bot));
  const keptIds = new Set(priority.map((task) => task.threadId));
  const recent = filtered
    .filter((task) => !keptIds.has(task.threadId))
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
    .slice(0, Math.max(0, limit - priority.length));
  return { ...bot, tasks: [...priority, ...recent] };
}

/**
 * Trims whole-bot SSE frames (`kind: "bot"` without `tasksPartial`) for `?compact=1` streams.
 * Partial thread frames (`tasksPartial: true`) already carry only changed threads and pass through untouched.
 */
export function compactBotStreamPayload(
  payload: Record<string, unknown>,
  limit = COMPACT_BOT_TASK_LIMIT,
): Record<string, unknown> {
  if (payload.kind !== "bot" || payload.tasksPartial === true) return payload;
  const bot = payload.bot;
  if (!bot || typeof bot !== "object" || Array.isArray(bot)) return payload;
  const candidate = bot as CompactableBot;
  if (!Array.isArray(candidate.tasks)) return payload;
  const trimmed = compactBotTasks(candidate, limit);
  return trimmed === candidate ? payload : { ...payload, bot: trimmed };
}
