import { z } from "zod";

import type { GrantedLevel } from "../../shared/bot-access.ts";
import { DEPARTMENT_REACHES, departmentSectionKey, normalizeDepartmentPeople, type DepartmentCoordination, type DepartmentMetaSnapshot, type DepartmentPerson, type DepartmentReach } from "../../shared/departments.ts";
import { EFFORT_LEVELS } from "../../shared/model-selection.ts";
import type { WireBot } from "../../shared/wire.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { MAX_MCP_SERVERS_TOTAL } from "../mcp-registry.ts";
import { readDepartmentCoordination, readDepartmentMembers, readDepartmentMeta, writeDepartmentCoordination, writeDepartmentDefaults, writeDepartmentMembers } from "../section-context.ts";
import type { BotRecord, Store } from "../store.ts";
import type { TeamComputers } from "../team-computers.ts";
import { USER_ERROR, userError, type UserErrorKey } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const STORE_REFUSALS: readonly UserErrorKey[] = ["serverError.department.notFound", "serverError.department.nameRule",
  "serverError.department.duplicate", "serverError.department.renameBusy", "serverError.department.emptyFirst", "serverError.department.deleteBusy", "serverError.department.generalChief"];

const personSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(120),
  email: z.string().max(200).optional(),
  role: z.string().max(80).optional(),
  lead: z.boolean().optional(),
}).strict();

const membersBodySchema = z.object({
  people: z.array(personSchema).max(200),
  syncBotAccess: z.boolean().optional(),
  accessLevel: z.enum(["view", "chat", "edit"]).optional(),
}).strict();

const coordinationBodySchema = z.object({
  reach: z.enum(DEPARTMENT_REACHES as [DepartmentReach, ...DepartmentReach[]]).optional(),
  coordinator: z.boolean().optional(),
  enabled: z.boolean(),
  mode: z.enum(["all", "chiefs"]).optional(),
  links: z.array(z.tuple([z.string().min(1), z.string().min(1)])).optional(),
  autoDelegate: z.boolean().optional(),
}).strict();

const defaultsBodySchema = z.object({
  modelSelection: z.object({
    instanceId: z.string().min(1).max(120),
    model: z.string().min(1).max(120),
    effort: z.enum(EFFORT_LEVELS).optional(),
  }).strict().nullable().optional(),
  approvalMode: z.enum(["ask", "auto"]).nullable().optional(),
  mcpServers: z.array(z.string().min(1).max(80)).max(MAX_MCP_SERVERS_TOTAL).nullable().optional(),
  soul: z.string().max(12_000).nullable().optional(),
}).strict();

export function storeRefusal(error: string): { error: string; errorKey?: UserErrorKey } {
  const key = STORE_REFUSALS.find((candidate) => USER_ERROR[candidate] === error);
  return key ? userError(key) : { error };
}

export interface SidebarSectionRouteDeps {
  store: Store;
  teamComputers: TeamComputers;
  maxBots: number;
  assertTeamComputerChangeIdle(before: BotRecord, after: BotRecord): void;
  wireBot(bot: BotRecord): WireBot;
  /** The same filter the live department list (the `sections` frame) applies to this caller. */
  visibleFor(auth: RequestAuth): Pick<VisibleSet, "sections" | "everything" | "member">;
  /** A department was renamed (`to`) or deleted (null): what is kept about it by name follows. */
  renamed?(from: string, to: string | null): void;
  /** Broadcasts updated department people & coordination metadata to live sessions. */
  broadcastDepartmentMeta?(): void;
  /** Optional hook to sync Team Cloud bot access only when explicitly requested via `syncBotAccess: true`. */
  syncDepartmentBotAccess?(section: string, people: DepartmentPerson[], level: GrantedLevel): void;
  /** Keeps existing default groups synced after department changes, or creates one when requested. */
  syncDefaultGroups?(section?: string, createIfMissing?: boolean): void;
  /** Optional hook notified when inter-department coordination policy changes. */
  coordinationChanged?(coordination: DepartmentCoordination): void;
}

const departmentMetaFor = (deps: SidebarSectionRouteDeps, auth: RequestAuth): DepartmentMetaSnapshot => {
  const visible = deps.visibleFor(auth);
  return visible.everything || !visible.member
    ? readDepartmentMeta()
    : readDepartmentMeta(visible.sections(deps.store.sections));
};

export function createSidebarSectionRoutes(deps: SidebarSectionRouteDeps): RouteHandler {
  const { store, teamComputers, assertTeamComputerChangeIdle, wireBot } = deps;
  const MAX_WORKSPACE_BOTS = deps.maxBots;
  const createSidebarSectionSchema = z.object({
    name: z.string(),
    botIds: z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS).default([]),
    people: z.array(personSchema).max(200).optional(),
    syncBotAccess: z.boolean().optional(),
    createDefaultGroup: z.boolean().optional(),
  }).strict();

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === "/api/sidebar-sections" && method === "GET") {
      return json(res, 200, { sections: store.sections });
    }
    if (path === "/api/sidebar-sections/meta" && method === "GET") {
      return json(res, 200, departmentMetaFor(deps, auth));
    }
    if (path === "/api/sidebar-sections/members" && method === "PUT") {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (!store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const parsed = membersBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "people must be a list of department members" });
      const people = writeDepartmentMembers(section, parsed.data.people);
      if (parsed.data.syncBotAccess) {
        deps.syncDepartmentBotAccess?.(section, people, parsed.data.accessLevel ?? "chat");
      }
      deps.broadcastDepartmentMeta?.();
      return json(res, 200, { section, people, departmentMeta: readDepartmentMeta() });
    }
    if (path === "/api/sidebar-sections/defaults" && method === "PUT") {
      const section = departmentSectionKey(url.searchParams.get("section"));
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (!store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const parsed = defaultsBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "invalid department defaults" });
      const raw = parsed.data;
      const defaults = writeDepartmentDefaults(section, {
        ...(raw.modelSelection ? { modelSelection: raw.modelSelection } : {}),
        ...(raw.approvalMode ? { approvalMode: raw.approvalMode } : {}),
        ...(raw.mcpServers ? { mcpServers: raw.mcpServers } : {}),
        ...(raw.soul ? { soul: raw.soul } : {}),
      });
      deps.broadcastDepartmentMeta?.();
      return json(res, 200, { section, defaults, departmentMeta: readDepartmentMeta() });
    }
    if (path === "/api/sidebar-sections/coordination" && method === "PUT") {
      const parsed = coordinationBodySchema.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "coordination must specify enabled, optional mode, and optional links" });
      const { reach, coordinator } = readDepartmentCoordination();
      const coordination = writeDepartmentCoordination({ reach, coordinator, ...parsed.data });
      deps.coordinationChanged?.(coordination);
      deps.broadcastDepartmentMeta?.();
      deps.syncDefaultGroups?.();
      return json(res, 200, { coordination, departmentMeta: readDepartmentMeta() });
    }
    if (path === "/api/sidebar-sections" && (method === "PATCH" || method === "DELETE")) {
      const section = url.searchParams.get("section")?.trim();
      if (!section) return json(res, 400, { error: "Choose a named department" });
      if (method === "DELETE" && teamComputers.forSection(section)) return json(res, 409, userError("serverError.department.unassignComputer"));
      let nextName: string | null = null;
      if (method === "PATCH") {
        const parsed = z.object({ name: z.string().trim().min(1).max(60) }).strict().safeParse(await readBody(req));
        if (!parsed.success) return json(res, 400, userError("serverError.department.nameLength"));
        nextName = parsed.data.name;
      }
      const error = nextName === null ? store.deleteSection(section) : store.renameSection(section, nextName, teamComputers);
      if (error) return json(res, error === "No such department" ? 404 : 409, storeRefusal(error));
      deps.renamed?.(section, nextName);
      deps.broadcastDepartmentMeta?.();
      if (nextName) deps.syncDefaultGroups?.(nextName);
      return json(res, 200, { sections: store.sections });
    }
    if (method === "PUT" && path === "/api/sidebar-sections") {
      const section = url.searchParams.get("section")?.trim();
      if (!section || !store.sections.includes(section)) return json(res, 404, userError("serverError.department.notFound"));
      const ids = z.array(z.string().regex(/^[\w-]+$/)).max(MAX_WORKSPACE_BOTS);
      const parsed = z.object({ addBotIds: ids, removeBotIds: ids, syncBotAccess: z.boolean().optional() }).strict().safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Provide addBotIds and removeBotIds" });
      for (const [botIds, destination] of [[parsed.data.addBotIds, section], [parsed.data.removeBotIds, undefined]] as const) {
        for (const id of botIds) {
          const bot = store.bot(id);
          if (bot) assertTeamComputerChangeIdle(bot, { ...bot, section: destination });
        }
      }
      const result = store.updateTeamMembers(section, parsed.data.addBotIds, parsed.data.removeBotIds);
      if (!result.ok) return json(res, result.reason === "unavailable" ? 404 : 409, result.reason === "chief-conflict" ? userError("serverError.department.moveChiefConflict")
          : result.reason === "membership-changed" ? userError("serverError.department.membershipChanged")
          : { error: "One or more bots are unavailable" });
      if (parsed.data.addBotIds.length > 0 && parsed.data.syncBotAccess === true) {
        const deptPeople = readDepartmentMembers(section);
        if (deptPeople.some((p) => p.email?.includes("@"))) {
          deps.syncDepartmentBotAccess?.(section, deptPeople, "chat");
        }
      }
      deps.syncDefaultGroups?.(section);
      return json(res, 200, { sections: store.sections, bots: result.bots.map(wireBot) });
    }
    if (method === "POST" && path === "/api/sidebar-sections") {
      const parsed = createSidebarSectionSchema.safeParse(await readBody(req));
      if (!parsed.success) {
        return json(res, 400, { error: "Provide a department name and up to 100 valid botIds" });
      }
      const name = parsed.data.name.trim();
      if (name.length > 60) {
        return json(res, 400, { error: "name must be at most 60 characters" });
      }
      const botIds = [...new Set(parsed.data.botIds)];
      if (!name && !botIds.length) return json(res, 400, { error: "Department name is required" });
      for (const botId of botIds) {
        const bot = store.bot(botId);
        if (bot) assertTeamComputerChangeIdle(bot, { ...bot, section: name || undefined });
      }
      const result = store.setBotsSection(botIds, name);
      if (!result.ok) {
        if (result.reason === "chief-conflict") {
          return json(res, 409, {
            ...userError("serverError.department.oneChief"),
          });
        }
        return json(res, 404, { error: "one or more bots are unavailable" });
      }
      if (name && parsed.data.people?.length) {
        const people = writeDepartmentMembers(name, normalizeDepartmentPeople(parsed.data.people));
        if (parsed.data.syncBotAccess === true && people.some((p) => p.email?.includes("@"))) {
          deps.syncDepartmentBotAccess?.(name, people, "chat");
        }
        deps.broadcastDepartmentMeta?.();
      }
      if (name) deps.syncDefaultGroups?.(name, Boolean(parsed.data.createDefaultGroup));
      return json(res, 200, { section: name, sections: store.sections, bots: result.bots.map(wireBot) });
    }
    return PASS;
  };
}
