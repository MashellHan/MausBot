import type { AppState } from "@/state/store";

type ShownChatState = Pick<AppState, "activeView" | "selectedId" | "bots" | "groups" | "manualUnreadThreads">;

export function shownChatIsUnread(state: ShownChatState): boolean {
  if (state.activeView !== "chat" || !state.selectedId) return false;
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  if (group) return group.tasks?.find((task) => task.threadId === group.threadId)?.unread ?? group.unread;
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  if (!bot) return false;
  const shown = bot.switchingTo ?? bot.threadId;
  const task = bot.tasks?.find((candidate) => candidate.threadId === shown);
  const manual = state.manualUnreadThreads;
  if (manual) {
    if (shown in manual) return false;
    if (task && (task.routineRunId || task.archivedAt !== undefined) && bot.tasks?.some((candidate) => candidate.threadId in manual)) {
      return false;
    }
  }
  return Boolean(task ? task.unread : bot.unread);
}
