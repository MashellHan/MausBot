import type { BotRecord, GroupRecord } from "./store.ts";
import { memberBot, type VisibleSet } from "./bot-visibility.ts";
import type { WireBot, WireGroup } from "../shared/wire.ts";

type UnreadBot = {
  unread?: boolean;
  tasks?: ReadonlyArray<{ unread?: boolean; routineRunId?: string; archivedAt?: number; openAsks?: number }> | null;
};

function botVisibleUnreadCount(bot: UnreadBot): number {
  if (!bot.tasks?.length) return bot.unread ? 1 : 0;
  return bot.tasks.filter((task) => Boolean(task.unread) && !task.routineRunId && task.archivedAt === undefined).length;
}

function botShowsUnread(bot: UnreadBot): boolean {
  return botVisibleUnreadCount(bot) > 0;
}

function openAsksOf(bot: Pick<UnreadBot, "tasks">): number {
  return (bot.tasks ?? []).reduce((sum, task) => sum + (task.openAsks ?? 0), 0);
}

function botUnreadCount(bot: UnreadBot): number {
  return Math.max(botShowsUnread(bot) ? 1 : 0, openAsksOf(bot));
}

export interface BadgeUnreadBreakdown {
  total: number;
  bots: number;
  groups: number;
  asks: number;
}

export function computeBadgeUnreadBreakdown(options: {
  bots: readonly BotRecord[];
  groups: readonly GroupRecord[];
  visible: VisibleSet;
  wireBot: (bot: BotRecord) => WireBot;
  groupFor: (group: GroupRecord) => Pick<WireGroup, "unread">;
}): BadgeUnreadBreakdown {
  const { bots, groups, visible, wireBot, groupFor } = options;
  let botCount = 0;
  let groupCount = 0;
  let askCount = 0;
  let total = 0;

  for (const bot of bots) {
    if (bot.hidden || !visible.bot(bot.id)) continue;
    const shown = memberBot(wireBot(bot), visible);
    if (botShowsUnread(shown)) botCount += 1;
    askCount += openAsksOf(shown);
    total += botUnreadCount(shown);
  }

  for (const group of groups) {
    if (!visible.group(group.id)) continue;
    if (groupFor(group).unread) {
      groupCount += 1;
      total += 1;
    }
  }

  return {
    total,
    bots: botCount,
    groups: groupCount,
    asks: askCount,
  };
}
