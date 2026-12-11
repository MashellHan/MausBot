// Only a live turn blocked on the person shows as "Waiting for you" in the sidebar.
// Resting leftover cards (busy === false) remain accessible in the inbox and chat without keeping the sidebar amber.

export interface WaitingLike {
  activity?: string;
  busy?: boolean;
}

export interface WaitingBotLike extends WaitingLike {
  tasks?: readonly (WaitingLike & { routineRunId?: unknown; archivedAt?: unknown })[];
}

/** True while an active turn is blocked waiting on the person, never for a finished turn's resting card (`busy === false`). */
export function isBlockingWait(item: WaitingLike | null | undefined): boolean {
  return item?.activity === "waiting-on-you" && item.busy !== false;
}

/** True when any active thread or room turn of `bot` is currently blocked waiting on the person. */
export function botHasBlockingWait(bot: WaitingBotLike | null | undefined): boolean {
  if (!bot) return false;
  const tasks = bot.tasks;
  if (tasks && tasks.length > 0) {
    if (tasks.some((task) => !task.routineRunId && isBlockingWait(task))) return true;
    // A room turn blocked on the person sets `bot.activity` via roomActivities while no direct task holds waiting-on-you.
    return isBlockingWait(bot) && !tasks.some((task) => task.activity === "waiting-on-you");
  }
  return isBlockingWait(bot);
}
