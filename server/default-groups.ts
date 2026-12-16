// Auto-managed default groups (per-department and all-team/cross-department) plus cross-department sync room helper.
import type { GrantedLevel } from "../shared/bot-access.ts";
import {
  canCoordinateAcrossDepartments,
  departmentsAllLinked,
  departmentSectionKey,
  type DepartmentPerson,
} from "../shared/departments.ts";
import { narrowestAudience, sameAudience } from "./bot-visibility.ts";
import { readDepartmentCoordination, writeEveryoneRemoved } from "./section-context.ts";
import type { BotRecord, GroupRecord, Store } from "./store.ts";

export interface DefaultGroupsDeps {
  store: Store;
  /** Optional hook called after creating/updating a group (e.g. to broadcast or update audiences). */
  afterChange?: (group: GroupRecord, created: boolean) => void;
  /** Checks whether a group with `memberIds` has an audience conflict; returns null when allowed. */
  roomAudienceConflict: (memberIds: string[]) => string | null;
  /** Called when opening "Everyone" again clears the team's earlier delete of it (e.g. to rebroadcast department meta). */
  everyoneRestored?: () => void;
}

const eligibleTeamBots = (store: Store): BotRecord[] =>
  store.bots.filter((bot) => !bot.hidden && !bot.defaultBot);

/** Selects the largest mutually compatible subset of `bots` for a single room (respecting cross-department coordination). */
function compatibleMembers(
  bots: readonly BotRecord[],
  roomAudienceConflict: (memberIds: string[]) => string | null,
): { memberIds: string[]; crossDepartment: boolean } {
  if (bots.length === 0) return { memberIds: [], crossDepartment: false };
  const allIds = bots.map((b) => b.id);
  const coordination = readDepartmentCoordination();
  const hasMixedAudience = bots.some((a) => bots.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility)));
  if (!roomAudienceConflict(allIds)) {
    const crossDept = hasMixedAudience && bots.some((a) =>
      bots.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility) && canCoordinateAcrossDepartments(a, b, coordination)));
    return { memberIds: allIds, crossDepartment: crossDept };
  }
  // Fallback when some bots have incompatible audiences: pick the largest same-audience cluster (preferring chiefs/first bot).
  let best: BotRecord[] = [];
  for (const seed of bots) {
    const cluster = bots.filter((b) => sameAudience(seed.visibility, b.visibility));
    if (cluster.length > best.length) best = cluster;
  }
  return { memberIds: best.map((b) => b.id), crossDepartment: false };
}

function defaultResponderFor(bots: readonly BotRecord[]): GroupRecord["defaultResponder"] {
  const chief = bots.find((b) => b.chiefOfStaff);
  if (chief) return { kind: "member", botId: chief.id };
  return { kind: "auto" };
}

function uniqueRoomName(store: Store, preferred: string): string {
  const existing = new Set(store.groups.filter((g) => !g.dm).map((g) => g.name.trim().toLowerCase()));
  if (!existing.has(preferred.trim().toLowerCase())) return preferred;
  const withSuffix = `${preferred} Group`;
  if (!existing.has(withSuffix.trim().toLowerCase())) return withSuffix;
  let i = 2;
  while (existing.has(`${preferred} ${i}`.trim().toLowerCase())) i += 1;
  return `${preferred} ${i}`;
}

/** Ensures a default group exists for `section` and keeps its members synced with the department's bots. */
export function ensureDepartmentDefaultGroup(
  deps: DefaultGroupsDeps,
  rawSection: string,
): { group: GroupRecord; created: boolean } | { error: string; status: number } {
  const section = departmentSectionKey(rawSection);
  if (!section) return { error: "Department name is required", status: 400 };
  const bots = eligibleTeamBots(deps.store).filter((b) => departmentSectionKey(b.section) === section);
  const existing = deps.store.groups.find((g) => !g.dm && g.defaultKind === "department" && departmentSectionKey(g.section) === section);

  if (bots.length === 0) {
    if (existing) return { group: existing, created: false };
    return { error: `Add at least one bot to ${section} before opening its default group`, status: 400 };
  }

  const { memberIds } = compatibleMembers(bots, deps.roomAudienceConflict);
  if (memberIds.length === 0) return { error: `No compatible bots available in ${section}`, status: 409 };

  if (existing) {
    const desired = [...new Set([...memberIds, ...existing.memberIds.filter((id) => bots.some((b) => b.id === id))])];
    const unchanged = desired.length === existing.memberIds.length && desired.every((id, idx) => existing.memberIds[idx] === id);
    if (!unchanged && !deps.roomAudienceConflict(desired)) {
      const updated = deps.store.patchGroup(existing.id, { memberIds: desired });
      if (updated) {
        deps.afterChange?.(updated, false);
        return { group: updated, created: false };
      }
    }
    return { group: existing, created: false };
  }

  const memberBots = memberIds.map((id) => bots.find((b) => b.id === id)!).filter(Boolean);
  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, section),
    memberIds,
    false,
    section,
    {
      completed: true,
      defaultKind: "department",
      defaultResponder: defaultResponderFor(memberBots),
      bulletin: `Default team group for the ${section} department. Start a new thread for each project, request, or discussion.`,
    },
  );
  const floor = narrowestAudience(memberBots.map((b) => b.visibility));
  if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh, created: true };
}

/** The bots everyone on the team can see, the only ones "Everyone" seats: a room is seen only by people who see every
 * bot in it, so one restricted bot would narrow it. Past 8, each department's Chiefs (else its first two). */
function teamWideBots(store: Store): BotRecord[] {
  const open = eligibleTeamBots(store).filter((bot) => (bot.visibility ?? "everyone") === "everyone");
  if (open.length <= 8) return open;
  const bySection = new Map<string, BotRecord[]>();
  for (const bot of open) bySection.set(departmentSectionKey(bot.section), [...(bySection.get(departmentSectionKey(bot.section)) ?? []), bot]);
  return [...bySection.values()].flatMap((list) => {
    const chiefs = list.filter((bot) => bot.chiefOfStaff);
    return chiefs.length > 0 ? chiefs : list.slice(0, 2);
  });
}

function narrowedEarlier(store: Store, group: GroupRecord): boolean {
  if (group.audienceFloor !== undefined && group.audienceFloor !== "everyone") return true;
  const bots = group.memberIds.map((id) => store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot));
  return Boolean(group.crossDepartment) && bots.length > 0 && !bots.some((bot) => (bot.visibility ?? "everyone") === "everyone");
}

/** Ensures the Organization's all-team default group ("Everyone") exists and stays everyone's: it seats only bots everyone
 * can see, none when there are none (a room for people alone), and never keeps a narrower audience.
 * Security invariant: a group an older server narrowed (an audience floor) is never widened, since its threads were
 * written for that narrower audience; it stays as it is under another name and a new "Everyone" takes its place. */
export function ensureTeamDefaultGroup(
  deps: DefaultGroupsDeps,
): { group: GroupRecord; created: boolean } | { error: string; status: number } {
  const seated = teamWideBots(deps.store);
  const memberIds = seated.map((bot) => bot.id);
  let existing = deps.store.groups.find((g) => !g.dm && g.defaultKind === "team");

  if (existing && narrowedEarlier(deps.store, existing)) {
    const retired = deps.store.patchGroup(existing.id, { defaultKind: undefined, name: uniqueRoomName(deps.store, `${existing.name} (earlier)`) });
    if (retired) deps.afterChange?.(retired, false);
    existing = undefined;
  }

  if (existing) {
    const kept = existing.memberIds.filter((id) => {
      const bot = deps.store.bot(id);
      return Boolean(bot && !bot.hidden && !bot.defaultBot && (bot.visibility ?? "everyone") === "everyone");
    });
    const desired = [...new Set([...memberIds, ...kept])];
    const current = existing;
    const unchanged = desired.length === current.memberIds.length && desired.every((id, idx) => current.memberIds[idx] === id)
      && !current.crossDepartment;
    if (!unchanged) {
      const responder = current.defaultResponder.kind === "member" && !desired.includes(current.defaultResponder.botId)
        ? defaultResponderFor(desired.map((id) => deps.store.bot(id)).filter((bot): bot is BotRecord => Boolean(bot))) : current.defaultResponder;
      const updated = deps.store.patchGroup(current.id, { memberIds: desired, crossDepartment: false, defaultResponder: responder });
      if (updated) {
        deps.afterChange?.(updated, false);
        clearEveryoneRemoved(deps);
        return { group: updated, created: false };
      }
    }
    clearEveryoneRemoved(deps);
    return { group: existing, created: false };
  }

  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, "Everyone"),
    memberIds,
    false,
    undefined,
    {
      completed: true,
      defaultKind: "team",
      defaultResponder: memberIds.length ? defaultResponderFor(seated) : { kind: "mentions" },
      bulletin: "Default all-team coordination group. Use threads here to coordinate across departments and keep everyone aligned.",
    },
  );
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  clearEveryoneRemoved(deps);
  return { group: fresh, created: true };
}

function clearEveryoneRemoved(deps: DefaultGroupsDeps): void {
  if (writeEveryoneRemoved(false)) deps.everyoneRestored?.();
}

/** Keeps already-created default groups in sync when department membership or coordination changes. Does NOT create new groups unexpectedly. */
export function syncExistingDefaultGroups(deps: DefaultGroupsDeps, section?: string): void {
  const targetSection = departmentSectionKey(section);
  if (targetSection) {
    const existingDept = deps.store.groups.find((g) => !g.dm && g.defaultKind === "department" && departmentSectionKey(g.section) === targetSection);
    if (existingDept) ensureDepartmentDefaultGroup(deps, targetSection);
  }
  const existingTeam = deps.store.groups.find((g) => !g.dm && g.defaultKind === "team");
  if (existingTeam) ensureTeamDefaultGroup(deps);
}

/** Whether a non-admin caller is allowed to bridge `sections` into a cross-department room. */
export function crossDepartmentAuthorized(sections: readonly string[], isAdmin: boolean): boolean {
  if (isAdmin) return true;
  return departmentsAllLinked(readDepartmentCoordination(), sections);
}

/** Creates an explicit cross-department sync group spanning 2+ departments. */
export function createCrossDepartmentGroup(
  deps: DefaultGroupsDeps,
  input: { sections: string[]; botIds?: string[]; name?: string; bulletin?: string; isAdmin?: boolean },
): { group: GroupRecord } | { error: string; status: number } {
  const sections = [...new Set(input.sections.map(departmentSectionKey).filter(Boolean))];
  if (sections.length < 2) return { error: "Pick at least two departments to coordinate", status: 400 };

  const allBots = eligibleTeamBots(deps.store);
  const requested = input.botIds?.length
    ? allBots.filter((b) => input.botIds!.includes(b.id))
    : allBots.filter((b) => sections.includes(departmentSectionKey(b.section)));

  if (requested.length < 2) {
    return { error: "Select at least two bots across the chosen departments", status: 400 };
  }

  const coveredSections = [...new Set([...sections, ...requested.map((b) => departmentSectionKey(b.section)).filter(Boolean)])];
  if (!crossDepartmentAuthorized(coveredSections, input.isAdmin ?? true)) {
    return { error: "Inter-department coordination is not enabled for those departments.", status: 403 };
  }

  const memberIds = requested.map((b) => b.id);
  const conflict = deps.roomAudienceConflict(memberIds);
  if (conflict) return { error: conflict, status: 409 };

  const hasMixedAudience = requested.some((a) => requested.some((b) => a.id !== b.id && !sameAudience(a.visibility, b.visibility)));
  const preferredName = input.name?.trim() || sections.join(" ↔ ");
  const group = deps.store.createGroup(
    uniqueRoomName(deps.store, preferredName),
    memberIds,
    false,
    undefined,
    {
      completed: true,
      crossDepartment: hasMixedAudience || sections.length >= 2,
      defaultResponder: defaultResponderFor(requested),
      bulletin: input.bulletin?.trim() || `Inter-department coordination between ${sections.join(", ")}.`,
    },
  );
  if (!hasMixedAudience) {
    const floor = narrowestAudience(requested.map((b) => b.visibility));
    if (floor !== "everyone") deps.store.patchGroup(group.id, { audienceFloor: floor });
  }
  const fresh = deps.store.group(group.id) ?? group;
  deps.afterChange?.(fresh, true);
  return { group: fresh };
}

/** Grants Team Cloud bot access to emails listed in a department roster when bots are not already open to everyone. */
export function syncDepartmentBotAccess(
  bots: readonly BotRecord[],
  section: string,
  people: readonly DepartmentPerson[],
  level: GrantedLevel,
  grant: (bot: BotRecord, next: { everyone: "none" | "view" | "chat" | "edit"; people: Record<string, GrantedLevel> }) => void,
): void {
  const emails = [...new Set(people.map((p) => p.email?.trim().toLowerCase() ?? "").filter((email) => email.includes("@")))];
  if (emails.length === 0) return;
  for (const bot of bots) {
    if (bot.hidden || bot.defaultBot || departmentSectionKey(bot.section) !== section) continue;
    const current = bot.access;
    if (current?.everyone && current.everyone !== "none") continue;
    const nextPeople: Record<string, GrantedLevel> = { ...current?.people };
    let changed = false;
    for (const email of emails) {
      if (!nextPeople[email]) { nextPeople[email] = level; changed = true; }
    }
    if (changed) grant(bot, { everyone: current?.everyone ?? "none", people: nextPeople });
  }
}
