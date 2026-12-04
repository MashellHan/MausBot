import { existsSync } from "node:fs";

import { AVATAR_FOCUS_CENTER, AVATAR_ZOOM_MIN, botAvatarProfile, clampAvatarFocus, clampAvatarZoom } from "../shared/bot-avatar.ts";
import { chiefScope } from "../shared/bot-owner.ts";
import { grantScopedApps } from "../shared/connector-scopes.ts";
import { trimOutboundPolicy } from "../shared/outbound.ts";
import { sameModelSelection } from "../shared/thread-model.ts";
import { isApprovalMode } from "../shared/approval-mode.ts";
import { soulFile, soulHash, writeSoulMirror } from "./bot-folder.ts";
import { migrateGroupTaskRead } from "./group-task-state.ts";
import { peerAllowKey, type PeerAction } from "./peer-approval-key.ts";
import { dropRetiredApps } from "./retired-apps.ts";
import { normalizeGroupDefaultResponder, pruneRoomHolds } from "./room-response.ts";
import { UNTITLED_TASK } from "./thread-title.ts";
import type { BotRecord, GroupRecord, GroupTaskRecord, TaskRecord } from "./store.ts";

export function taskCountsAsBotUnread(task: { unread?: boolean; routineRunId?: string; archivedAt?: number }): boolean {
  return Boolean(task.unread) && !task.routineRunId && task.archivedAt === undefined;
}

export function mirrorActiveTaskOnBot(bot: BotRecord, task: TaskRecord): void {
  bot.threadId = task.threadId;
  bot.resumeCursors = structuredClone(task.resumeCursors);
  bot.rewound = task.rewound;
  bot.pinnedMessageId = task.pinnedMessageId;
}

export function normalizeLoadedBots(
  bots: BotRecord[],
  options: {
    browserProfileAliases: ReadonlyMap<string, string>;
    ensureSoulMirror?: (botId: string, soul: string) => void;
  },
): boolean {
  let migrated = false;
  const chiefSectionsSeen = new Set<string>();
  const ensureSoulMirror = options.ensureSoulMirror ?? ((botId, soul) => {
    if (!existsSync(soulFile(botId))) {
      try { writeSoulMirror(botId, soul, false); } catch (e) {
        console.warn(`[bot-folder] could not create SOUL.md for ${botId}: ${(e as Error).message}`);
      }
    }
  });

  for (const b of bots) {
    if (b.busy || (b.activity !== undefined && b.activity !== "idle")) migrated = true;
    b.busy = false;
    b.activity = "idle";
    if (dropRetiredApps(b)) migrated = true;
    if (grantScopedApps(b)) migrated = true;
    if (trimOutboundPolicy(b)) migrated = true;
    if (typeof b.soul !== "string") {
      b.soul = "";
      migrated = true;
    }
    if (b.soulHash !== soulHash(b.soul)) {
      b.soulHash = soulHash(b.soul);
      migrated = true;
    }
    ensureSoulMirror(b.id, b.soul);
    if (b.browserProfile) {
      const browserProfile = options.browserProfileAliases.get(b.browserProfile);
      if (browserProfile && browserProfile !== b.browserProfile) {
        b.browserProfile = browserProfile;
        migrated = true;
      }
    }
    if (b.cloudBackend !== undefined && b.cloudBackend !== "box" && b.cloudBackend !== "vps") {
      delete b.cloudBackend;
      migrated = true;
    }
    if (b.sharedComputerId !== undefined && (typeof b.sharedComputerId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.sharedComputerId))) {
      delete b.sharedComputerId;
      delete b.sharedComputerName;
      migrated = true;
    }
    if (b.sharedComputerName !== undefined && (!b.sharedComputerId || typeof b.sharedComputerName !== "string" || !b.sharedComputerName.trim() || b.sharedComputerName.length > 120)) {
      delete b.sharedComputerName;
      migrated = true;
    }
    if (b.autoStartVps !== undefined && b.autoStartVps !== true && b.autoStartVps !== false) {
      delete b.autoStartVps;
      migrated = true;
    }
    if (b.managedSections !== undefined && (!b.chiefOfStaff || !Array.isArray(b.managedSections) ||
        b.managedSections.length > 100 || b.managedSections.some(section => typeof section !== "string" || section.length > 60))) {
      delete b.managedSections;
      migrated = true;
    }
    if (b.approvalMode !== undefined && !isApprovalMode(b.approvalMode)) {
      delete b.approvalMode;
      migrated = true;
    }
    // Revoke an unactivated elevation before schedulers, listeners or HTTP can start any new work.
    if (b.approvalGrant !== undefined) {
      const threadOnly = b.approvalGrant.threadOnly === true;
      if (threadOnly) {
        const target = b.tasks?.find(task => task.threadId === b.approvalGrant?.threadId);
        if (target) { target.approvalMode = "ask"; target.autoApprove = false; }
      }
      if (!threadOnly) {
        b.approvalMode = "ask";
        b.autoApprove = false;
        for (const task of b.tasks ?? []) {
          if (task.approvalMode === "full" || task.approvalMode === "custom") {
            task.approvalMode = "ask";
            task.autoApprove = false;
          }
        }
      }
      delete b.approvalGrant;
      migrated = true;
    }
    const avatar = botAvatarProfile(b);
    if (b.avatarUrl !== undefined && avatar.avatarUrl !== b.avatarUrl) {
      delete b.avatarUrl;
      migrated = true;
    }
    if (b.avatarCrop !== undefined && avatar.avatarCrop !== b.avatarCrop) {
      delete b.avatarCrop;
      migrated = true;
    }
    if (b.avatarZoom !== undefined) {
      const zoom = clampAvatarZoom(b.avatarZoom);
      if (zoom === AVATAR_ZOOM_MIN) {
        delete b.avatarZoom;
        migrated = true;
      } else if (b.avatarZoom !== zoom) {
        b.avatarZoom = zoom;
        migrated = true;
      }
    }
    for (const key of ["avatarFocusX", "avatarFocusY"] as const) {
      if (b[key] === undefined) continue;
      const focus = clampAvatarFocus(b[key]);
      if (focus === AVATAR_FOCUS_CENTER) {
        delete b[key];
        migrated = true;
      } else if (b[key] !== focus) {
        b[key] = focus;
        migrated = true;
      }
    }
  }

  for (const b of bots) {
    if (!b.chiefOfStaff) continue;
    const key = chiefScope(b);
    if (!chiefSectionsSeen.has(key)) {
      chiefSectionsSeen.add(key);
      if (b.hidden) {
        b.hidden = false;
        migrated = true;
      }
      continue;
    }
    b.chiefOfStaff = false;
    delete b.managedSections;
    migrated = true;
  }

  for (const b of bots) {
    const savedPeers: unknown = b.peers;
    if (savedPeers === null) {
      delete b.peers;
      migrated = true;
    } else if (savedPeers !== undefined && (!Array.isArray(savedPeers) || savedPeers.some((id) => typeof id !== "string"))) {
      b.peers = [];
      migrated = true;
    }
    if (!b.alwaysAllow?.length) continue;
    let changed = false;
    const migratedAllow = b.alwaysAllow.map((key) => {
      const match = key.match(/^(ask_bot|delegate_bot):@(.+)$/);
      if (!match) return key;
      const candidates = bots.filter((candidate) => candidate.name === match[2]);
      if (candidates.length !== 1) return key;
      changed = true;
      return peerAllowKey(match[1] as PeerAction, candidates[0]!.id);
    });
    if (changed) {
      b.alwaysAllow = [...new Set(migratedAllow)];
      migrated = true;
    }
  }

  return migrated;
}

export function normalizeLoadedGroups(
  groups: GroupRecord[],
  options: {
    botsLoaded: boolean;
    botIds: ReadonlySet<string>;
    firstUserLine: (threadId: string) => string | null;
  },
): boolean {
  let migrated = false;
  for (const g of groups) {
    g.busyBotId = null;
    delete g.turnStartedAt;
    if (options.botsLoaded && !g.dm && g.memberIds.some((id) => !options.botIds.has(id) && !id.startsWith("link-"))) {
      // A member that lives in another of the person's places (server/bot-link/) is no bot of bots.json: the link, which starts later, says whether it is still there.
      g.memberIds = g.memberIds.filter((id) => options.botIds.has(id) || id.startsWith("link-"));
      migrated = true;
    }
    const normalized = normalizeGroupDefaultResponder(g.defaultResponder, g.memberIds, Boolean(g.dm));
    if (JSON.stringify(normalized) !== JSON.stringify(g.defaultResponder)) migrated = true;
    g.defaultResponder = normalized;
    if (g.holds !== undefined || g.heldMessages !== undefined) {
      const before = JSON.stringify([g.holds, g.heldMessages]);
      pruneRoomHolds(g);
      if (JSON.stringify([g.holds, g.heldMessages]) !== before) migrated = true;
    }
    if (g.dm) {
      if (g.tasks !== undefined) {
        delete g.tasks;
        migrated = true;
      }
      continue;
    }
    if (!g.tasks?.length) {
      const initialTask: GroupTaskRecord = {
        threadId: g.threadId,
        title: options.firstUserLine(g.threadId) ?? UNTITLED_TASK,
        createdAt: g.createdAt,
        updatedAt: g.createdAt,
      };
      if (g.pinnedCwd !== undefined) initialTask.pinnedCwd = g.pinnedCwd;
      if (g.pinnedMessageId) initialTask.pinnedMessageId = g.pinnedMessageId;
      g.tasks = [initialTask];
      migrated = true;
    }
    let active = g.tasks.find((task) => task.threadId === g.threadId);
    if (!active) {
      active = g.tasks[0]!;
      g.threadId = active.threadId;
      migrated = true;
    }
    g.pinnedCwd = active.pinnedCwd;
    g.pinnedMessageId = active.pinnedMessageId;
    if (migrateGroupTaskRead(g, active)) migrated = true;
  }
  return migrated;
}

export function normalizeLoadedBotTasks(
  bots: BotRecord[],
  options: {
    clearModelCopies: boolean;
    isProjectEmoji: (value: unknown) => value is string;
    firstUserLine: (threadId: string) => string | null;
  },
): boolean {
  let migrated = false;
  for (const b of bots) {
    if (b.projects?.some((project) => "modelSelection" in project)) {
      b.projects = b.projects.map(({ id, name, emoji }) => ({ id, name, ...(options.isProjectEmoji(emoji) ? { emoji } : {}) }));
      migrated = true;
    }
    b.tasks ??= [];
    let active = b.tasks.find((task) => task.threadId === b.threadId);
    if (!active) {
      active = {
        threadId: b.threadId,
        title: options.firstUserLine(b.threadId) ?? UNTITLED_TASK,
        createdAt: b.createdAt,
        updatedAt: b.createdAt,
        resumeCursors: b.resumeCursors ?? {},
      };
      b.tasks.unshift(active);
      migrated = true;
    }
    for (const task of b.tasks) {
      if (options.clearModelCopies && task.modelSelection !== undefined && sameModelSelection(task.modelSelection, b.modelSelection)) {
        delete task.modelSelection;
        migrated = true;
      }
      if (!task.resumeCursors) {
        task.resumeCursors = task === active ? (b.resumeCursors ?? {}) : {};
        migrated = true;
      }
      if (task.unread === undefined) {
        task.unread = task === active && b.unread;
        migrated = true;
      }
      if (task.routineRunId && task.unread) {
        task.unread = false;
        migrated = true;
      }
      if (task === active) {
        if (task.rewound === undefined && b.rewound !== undefined) {
          task.rewound = b.rewound;
          migrated = true;
        }
        if (task.pinnedMessageId === undefined && b.pinnedMessageId !== undefined) {
          task.pinnedMessageId = b.pinnedMessageId;
          migrated = true;
        }
      }
      if (task.approvalMode !== undefined && !isApprovalMode(task.approvalMode)) {
        delete task.approvalMode;
        migrated = true;
      }
      if (task.busy !== undefined || task.activity !== undefined || task.turnStartedAt !== undefined) migrated = true;
      task.busy = false;
      task.activity = "idle";
      task.turnStartedAt = undefined;
    }
    mirrorActiveTaskOnBot(b, active);
    b.unread = b.tasks.some(taskCountsAsBotUnread);
  }
  return migrated;
}
