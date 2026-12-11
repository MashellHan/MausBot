import { describe, expect, it } from "vitest";
import { computeBadgeUnreadBreakdown } from "./badge-unread.ts";
import { SEES_EVERYTHING, VisibleSet } from "./bot-visibility.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import type { WireBot, WireGroup } from "../shared/wire.ts";

function makeBot(id: string, overrides: Partial<BotRecord> = {}): BotRecord {
  return {
    id,
    name: id,
    threadId: `t-${id}`,
    modelSelection: { instanceId: "claude", model: "sonnet" },
    ...overrides,
  } as BotRecord;
}

function makeGroup(id: string, memberIds: string[], overrides: Partial<GroupRecord> = {}): GroupRecord {
  return {
    id,
    name: id,
    threadId: `g-${id}`,
    memberIds,
    ...overrides,
  } as GroupRecord;
}

describe("computeBadgeUnreadBreakdown", () => {
  it("matches canonical bot + ask + group unread formula and skips hidden or invisible items", () => {
    const bots = [
      makeBot("b1", { unread: true }),
      makeBot("b2", {
        tasks: [
          { threadId: "t-b2-1", unread: true, openAsks: 2 } as NonNullable<BotRecord["tasks"]>[number],
          { threadId: "t-b2-2", unread: true, routineRunId: "r1" } as NonNullable<BotRecord["tasks"]>[number],
        ],
      }),
      makeBot("b3", { hidden: true, unread: true }),
      makeBot("b4", { visibility: "admins", unread: true }),
    ];
    const groups = [
      makeGroup("g1", ["b1"], { unread: true }),
      makeGroup("g2", ["b4"], { unread: true }),
    ];

    const visible = new VisibleSet(bots, groups, { kind: "member", email: "ada@example.com" });
    const result = computeBadgeUnreadBreakdown({
      bots,
      groups,
      visible,
      wireBot: (bot) => ({ ...bot, mainThreadId: bot.threadId, avatarUrl: null } as WireBot),
      groupFor: (group) => group as unknown as WireGroup,
    });

    // b1: 1 unread bot; b2: max(1, 2 asks) = 2; b3: hidden; b4: admin-only invisible.
    // g1: 1 unread group; g2: depends on invisible b4 so invisible.
    expect(result).toEqual({
      total: 4,
      bots: 2,
      groups: 1,
      asks: 2,
    });

    const adminVisible = new VisibleSet(bots, groups, SEES_EVERYTHING);
    const adminResult = computeBadgeUnreadBreakdown({
      bots,
      groups,
      visible: adminVisible,
      wireBot: (bot) => ({ ...bot, mainThreadId: bot.threadId, avatarUrl: null } as WireBot),
      groupFor: (group) => group as unknown as WireGroup,
    });
    expect(adminResult).toEqual({
      total: 6,
      bots: 3,
      groups: 2,
      asks: 2,
    });
  });
});
