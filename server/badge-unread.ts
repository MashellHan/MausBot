import { botShowsUnread, botUnreadCount, openAsksOf } from "../src/lib/bot-unread.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { memberBot, type VisibleSet } from "./bot-visibility.ts";
import type { WireBot, WireGroup } from "../shared/wire.ts";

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
