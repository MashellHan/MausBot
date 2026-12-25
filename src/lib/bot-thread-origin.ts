import type { Bot, Task } from "@/state/store";

export type ThreadModelOwnership = "own" | "follows-bot";

/** Returns the active thread record for `bot.threadId`, or undefined when none matches. */
export function activeBotTask(bot: Pick<Bot, "threadId" | "tasks">): Task | undefined {
  return bot.tasks?.find((candidate) => candidate.threadId === bot.threadId);
}

/** True only when `task` is a same-bot child worker thread spawned from another conversation of the
 * same bot:
 * - Path A (`start_thread` without `report_back`): `openedBy.parentThreadId`
 * - Path B (`start_thread` with `report_back`, legacy `start_thread`, and burst children): `openedBy.threadId`
 * Excludes routine runs, cross-bot threads, `kind: "work" | "pair"`, room lanes, delegation handoffs,
 * one-shot threads, and opener records without a distinct parent conversation id. */
export function isSameBotSubagentThread(
  bot: Pick<Bot, "id" | "peerBotId">,
  task: Pick<Task, "threadId" | "openedBy" | "routineRunId"> | undefined,
): boolean {
  if (!task || task.routineRunId) return false;
  const opener = task.openedBy;
  if (!opener) return false;
  const canonicalBotId = bot.peerBotId ?? bot.id;
  if (opener.botId !== canonicalBotId && opener.botId !== bot.id) return false;
  if (opener.kind !== undefined) return false;
  if (opener.roomLane === true || opener.oneShot === true) return false;
  if (opener.delegationId) return false;
  const hasParent = Boolean(opener.parentThreadId && opener.parentThreadId !== task.threadId);
  const hasSource = Boolean(opener.threadId && opener.threadId !== task.threadId);
  return hasParent || hasSource;
}

/** Returns explicit thread model ownership when wire metadata provides `followsBotModel`; returns
 * null when absent so the UI never guesses on legacy payloads. */
export function threadModelOwnership(
  task: Pick<Task, "followsBotModel"> | undefined,
): ThreadModelOwnership | null {
  if (task?.followsBotModel === false) return "own";
  if (task?.followsBotModel === true) return "follows-bot";
  return null;
}
