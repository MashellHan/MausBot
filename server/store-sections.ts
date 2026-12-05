import { chiefConflict, chiefScope } from "../shared/bot-owner.ts";
import { reshowWhenMoved } from "../shared/default-bot.ts";
import { changeEmptySection as persistSectionChange } from "./section-context.ts";
import type { TeamComputers } from "./team-computers.ts";
import type { BotRecord, GroupRecord, StoreChange } from "./store.ts";

export const sectionKey = (section?: string | null): string => section?.trim() || "";

export interface SectionStoreHost {
  readonly bots: BotRecord[];
  readonly groups: GroupRecord[];
  readonly sections: () => string[];
  readonly own: (id: string) => BotRecord | null;
  readonly saveBots: (bots?: BotRecord[], registerSections?: boolean) => void;
  readonly saveGroups: (groups?: GroupRecord[], registerSections?: boolean) => void;
  readonly rememberSections: (names: (string | undefined)[]) => void;
  readonly emit: (change: StoreChange) => void;
  readonly changeSectionContext?: (name: string, nextName: string | null) => void;
}

export function renameStoreSection(
  host: SectionStoreHost,
  name: string,
  nextName: string,
  computers?: TeamComputers,
): string | undefined {
  const sections = host.sections();
  if (!name || !sections.includes(name)) return "No such department";
  nextName = nextName.trim();
  if (!nextName || nextName.length > 60 || [...nextName].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    return "Department name must be 1 to 60 characters without control characters";
  }
  if (name === nextName) return undefined;
  if (sections.includes(nextName) || computers?.forSection(nextName)) return "A department with that name already exists";
  const members = host.bots.filter(bot => sectionKey(bot.section) === name);
  const rooms = host.groups.filter(group => sectionKey(group.section) === name);
  const affected = host.bots.filter(bot => members.includes(bot) || bot.managedSections?.some(section => sectionKey(section) === name));
  if (affected.some(bot => bot.busy || bot.tasks?.some(task => task.busy)) || rooms.some(group => group.busyBotId)) {
    return "Stop this department's active work before renaming it";
  }
  // Removing an empty identity revokes its old grants, so recreating it cannot restore access.
  if (!members.length && !rooms.length && !computers?.forSection(name)) return changeEmptyStoreSection(host, name, nextName);
  const nextBots = host.bots.map(bot => ({
    ...bot,
    ...(members.includes(bot) ? { section: nextName } : {}),
    ...(bot.managedSections ? { managedSections: [...new Set(bot.managedSections.map(section => sectionKey(section) === name ? nextName : section))] } : {}),
  }));
  const nextGroups = host.groups.map(group =>
    rooms.includes(group)
      ? { ...group, section: nextName, ...(group.defaultKind === "department" && group.name === name ? { name: nextName } : {}) }
      : group,
  );
  const applySectionChange = host.changeSectionContext ?? persistSectionChange;
  let computerChanged = false;
  try {
    // Register the new name only after saving, or the registry's duplicate-name check rejects this rename.
    host.saveBots(nextBots, false);
    host.saveGroups(nextGroups, false);
    computerChanged = computers?.renameSection(name, nextName) ?? false;
    applySectionChange(name, nextName);
  } catch (error) {
    host.saveBots(host.bots, false);
    host.saveGroups(host.groups, false);
    if (computerChanged) computers!.renameSection(nextName, name);
    throw error;
  }
  // Mutate in place: schedulers and other consumers hold these objects.
  for (let i = 0; i < nextBots.length; i++) Object.assign(host.bots[i], nextBots[i]);
  for (let i = 0; i < nextGroups.length; i++) Object.assign(host.groups[i], nextGroups[i]);
  for (const bot of affected) host.emit({ type: "bot", botId: bot.id });
  for (const room of rooms) host.emit({ type: "group", groupId: room.id });
  host.emit({ type: "sections" });
  return undefined;
}

export function changeEmptyStoreSection(
  host: SectionStoreHost,
  name: string,
  nextName: string | null,
): string | undefined {
  const sections = host.sections();
  if (!sections.includes(name)) return "No such department";
  if ([...host.bots, ...host.groups].some((record) => sectionKey(record.section) === name)) {
    return "Move all bots (including archived bots) and group chats out of this department first";
  }
  if (nextName !== null && nextName !== name && sections.includes(nextName)) {
    return "A department with that name already exists";
  }
  if (nextName === name) return undefined;
  const revoked = host.bots.filter((bot) => bot.managedSections?.some((section) => sectionKey(section) === name));
  if (revoked.length) {
    const grants = new Map(revoked.map((bot) => [bot.id, bot.managedSections!.filter((section) => sectionKey(section) !== name)]));
    // Revoke durably before freeing the name, so recreating it can never revive its old grants.
    host.saveBots(host.bots.map((bot) => grants.has(bot.id) ? { ...bot, managedSections: grants.get(bot.id)! } : bot));
    for (const bot of revoked) bot.managedSections = grants.get(bot.id)!;
    for (const bot of revoked) host.emit({ type: "bot", botId: bot.id });
  }
  const applySectionChange = host.changeSectionContext ?? persistSectionChange;
  applySectionChange(name, nextName);
  host.emit({ type: "sections" });
  return undefined;
}

export function deleteStoreSection(host: SectionStoreHost, name: string): string | undefined {
  if (!name || !host.sections().includes(name)) return "No such department";
  const members = host.bots.filter(bot => sectionKey(bot.section) === name);
  const rooms = host.groups.filter(group => sectionKey(group.section) === name);
  if (members.some(bot => bot.busy || bot.tasks?.some(task => task.busy)) || rooms.some(group => group.busyBotId)) {
    return "Stop this department's active work before deleting it";
  }
  const nextBots = host.bots.map(bot => ({
    ...bot,
    ...(sectionKey(bot.section) === name ? reshowWhenMoved(bot, { section: undefined }) : {}),
    ...(bot.managedSections ? { managedSections: bot.managedSections.filter(section => sectionKey(section) !== name) } : {}),
  }));
  if (chiefConflict(nextBots)) {
    return "General already has a Chief of Staff. Move or change this department's Chief before deleting it";
  }
  const nextGroups = host.groups.map(group => sectionKey(group.section) === name ? { ...group, section: undefined } : group);
  const applySectionChange = host.changeSectionContext ?? persistSectionChange;
  try {
    host.saveBots(nextBots);
    host.saveGroups(nextGroups);
    applySectionChange(name, null);
  } catch (error) {
    host.saveBots();
    host.saveGroups();
    throw error;
  }
  for (let i = 0; i < nextBots.length; i++) Object.assign(host.bots[i], nextBots[i]);
  for (let i = 0; i < nextGroups.length; i++) Object.assign(host.groups[i], nextGroups[i]);
  for (const bot of host.bots) host.emit({ type: "bot", botId: bot.id });
  for (const group of rooms) host.emit({ type: "group", groupId: group.id });
  host.emit({ type: "sections" });
  return undefined;
}

export function setStoreBotsSection(
  host: SectionStoreHost,
  botIds: string[],
  section: string,
): { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" } {
  const ids = [...new Set(botIds)];
  const targets = ids.map((id) => host.own(id));
  if (targets.some((bot) => !bot || bot.hidden)) return { ok: false, reason: "unavailable" };

  const targetSection = sectionKey(section);
  const selected = targets as BotRecord[];
  const patches = new Map<string, Partial<BotRecord>>();
  for (const bot of selected) {
    patches.set(bot.id, reshowWhenMoved(bot, { section: targetSection || undefined }));
  }
  if (chiefConflict(host.bots.map((bot) => ({ ...bot, ...patches.get(bot.id) })))) return { ok: false, reason: "chief-conflict" };

  const changedIds = new Set<string>();
  const nextBots = host.bots.map((bot) => {
    const patch = patches.get(bot.id);
    if (!patch) return bot;
    const next = { ...bot, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(bot)) changedIds.add(bot.id);
    return next;
  });
  if (changedIds.size) {
    host.saveBots(nextBots);
    for (const bot of host.bots) {
      const patch = patches.get(bot.id);
      if (patch) Object.assign(bot, patch);
    }
    for (const botId of changedIds) host.emit({ type: "bot", botId });
  }
  host.rememberSections([targetSection]);
  return { ok: true, bots: ids.map((id) => host.own(id)!) };
}

export function updateStoreTeamMembers(
  host: SectionStoreHost,
  section: string,
  addIds: string[],
  removeIds: string[],
): { ok: true; bots: BotRecord[] } | { ok: false; reason: "unavailable" | "chief-conflict" | "membership-changed" } {
  const key = sectionKey(section);
  if (!key || !host.sections().includes(key)) return { ok: false, reason: "unavailable" };
  const adds = new Set(addIds), removes = new Set(removeIds);
  const ids = new Set([...adds, ...removes]);
  for (const id of ids) {
    const bot = host.own(id);
    if (!bot || bot.hidden) return { ok: false, reason: "unavailable" };
    if (adds.has(id) && removes.has(id)) return { ok: false, reason: "membership-changed" };
    if (removes.has(id) && sectionKey(bot.section) !== key) return { ok: false, reason: "membership-changed" };
  }
  const next = host.bots.map(bot =>
    ids.has(bot.id)
      ? { ...bot, ...reshowWhenMoved(bot, { section: adds.has(bot.id) ? key : undefined }) }
      : bot,
  );
  if (chiefConflict(next)) return { ok: false, reason: "chief-conflict" };
  if (ids.size) {
    host.saveBots(next);
    for (let i = 0; i < next.length; i++) if (ids.has(next[i].id)) Object.assign(host.bots[i], next[i]);
    for (const botId of ids) host.emit({ type: "bot", botId });
  }
  return { ok: true, bots: host.bots.filter(bot => ids.has(bot.id)) };
}

export function setStoreChiefOfStaff(
  host: SectionStoreHost,
  id: string | null,
  section?: string | null,
): BotRecord[] | null {
  const selected = id ? host.own(id) : null;
  if (id && !selected) return null;
  const scope = selected ? chiefScope(selected) : chiefScope({ section: section ?? undefined });
  const changed: BotRecord[] = [];
  for (const bot of host.bots) {
    if (chiefScope(bot) !== scope) continue;
    const next = bot.id === id;
    if (Boolean(bot.chiefOfStaff) === next && !(next && bot.hidden)) continue;
    if (next) {
      bot.chiefOfStaff = true;
      bot.hidden = false;
    } else {
      bot.chiefOfStaff = false;
      delete bot.managedSections;
    }
    changed.push(bot);
  }
  if (changed.length) host.saveBots();
  for (const bot of changed) host.emit({ type: "bot", botId: bot.id });
  return changed;
}
