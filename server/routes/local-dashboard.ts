import { join } from "node:path";

import type { LocalAgentActivityHistoryRequest, LocalAgentActivityResponse, LocalAgentConfigurationResponse,
  LocalAgentRoleDocument, LocalAgentRoleDocumentTarget, LocalAgentRoleDocumentWrite, LocalAgentRoleSaveResult,
  LocalAgentSkillDocumentResponse, LocalAgentTeamRulesResponse, LocalAgentTeamsResponse, LocalTeamPrSnapshot,
  LocalUsageResponse } from "../../shared/local-dashboard.ts";
import { DATA_DIR } from "../config.ts";
import { createLocalAgentActivityProvider } from "../local-agent-activity.ts";
import { createLocalAgentConfigurationProvider } from "../local-agent-configuration.ts";
import { createLocalAgentTeamsProvider } from "../local-agent-teams.ts";
import { createLocalTeamPrProvider } from "../local-team-pr.ts";
import { createLocalUsageProvider } from "../local-usage.ts";
import { PASS, type RouteHandler } from "./pass.ts";

export interface LocalDashboardProviders {
  agents: {
    get(fresh?: boolean): Promise<LocalAgentTeamsResponse>;
    /** Fast live roster check (Herdr workspace/agent list only) for verifying current team/occupant membership without rescanning transcripts or SQLite. */
    getRoster?(): Promise<LocalAgentTeamsResponse>;
  };
  activity: { get(agentId: string, history?: LocalAgentActivityHistoryRequest): Promise<LocalAgentActivityResponse> };
  configuration: {
    getAgent(agentId: string): Promise<LocalAgentConfigurationResponse>;
    getRoleDocument?(target: LocalAgentRoleDocumentTarget): Promise<LocalAgentRoleDocument | null>;
    saveRoleDocument?(input: LocalAgentRoleDocumentWrite, assertCurrent: () => void): Promise<LocalAgentRoleSaveResult>;
    getSkill(agentId: string, skillId: string): Promise<LocalAgentSkillDocumentResponse>;
    getTeamRules(teamId: string): Promise<LocalAgentTeamRulesResponse>;
  };
  usage: { get(): Promise<LocalUsageResponse> };
  teamPr?: {
    get(): Promise<LocalTeamPrSnapshot>;
    refresh(): Promise<LocalTeamPrSnapshot>;
  };
}

const unavailableTeamPr: LocalTeamPrSnapshot = {
  status: "unavailable",
  asOf: null,
  timeZone: "Asia/Shanghai",
  defaultScopeId: null,
  defaultCohort: "fte",
  scopes: [],
  unavailableReason: "not_configured",
  error: null,
};

export function createLocalDashboardRoutes(providers: LocalDashboardProviders): RouteHandler {
  return async ({ req, res, url, path, method, auth, json }) => {
    const activity = /^\/api\/local-dashboard\/agents\/(w[0-9A-Za-z]+(?::|%3A)p[0-9A-Za-z]+)\/activity$/i.exec(path);
    const configuration = /^\/api\/local-dashboard\/agents\/(w[0-9A-Za-z]+(?::|%3A)p[0-9A-Za-z]+)\/configuration$/i.exec(path);
    const skill = /^\/api\/local-dashboard\/agents\/(w[0-9A-Za-z]+(?::|%3A)p[0-9A-Za-z]+)\/skills\/(s[0-9a-f]{16})$/i.exec(path);
    const teamRules = /^\/api\/local-dashboard\/teams\/(w[0-9A-Za-z]+)\/rules$/.exec(path);
    const isTeamPrRefresh = path === "/api/local-dashboard/team-pr/refresh";
    const isTeamPrGet = path === "/api/local-dashboard/team-pr";
    if (isTeamPrRefresh) {
      if (method !== "POST") return PASS;
    } else if (method !== "GET" || (!["/api/local-dashboard/agents", "/api/local-dashboard/usage", "/api/local-dashboard/team-pr"].includes(path) && !activity && !configuration && !skill && !teamRules)) {
      return PASS;
    }
    res.setHeader("cache-control", "private, no-store");
    const peer = req.socket.remoteAddress;
    if (auth.kind !== "loopback" || auth.trust === "service" || auth.companionDevice || !auth.scopes.includes("admin") ||
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer || "")) {
      return json(res, 403, { error: "local owner only" });
    }
    if (url.search) return json(res, 400, { error: "query parameters are not supported" });
    if (activity) return json(res, 200, await providers.activity.get(activity[1]!.replace(/%3A/i, ":")));
    if (configuration) return json(res, 200, await providers.configuration.getAgent(configuration[1]!.replace(/%3A/i, ":")));
    if (skill) return json(res, 200, await providers.configuration.getSkill(skill[1]!.replace(/%3A/i, ":"), skill[2]!));
    if (teamRules) return json(res, 200, await providers.configuration.getTeamRules(teamRules[1]!));
    if (isTeamPrRefresh) return json(res, 200, providers.teamPr ? await providers.teamPr.refresh() : unavailableTeamPr);
    if (isTeamPrGet) return json(res, 200, providers.teamPr ? await providers.teamPr.get() : unavailableTeamPr);
    return json(res, 200, await (path === "/api/local-dashboard/agents" ? providers.agents.get() : providers.usage.get()));
  };
}

const teamPrProvider = createLocalTeamPrProvider();

export const localDashboardProviders: LocalDashboardProviders = {
  agents: createLocalAgentTeamsProvider({
    bindingCachePath: join(DATA_DIR, "local-agent-usage-bindings-v1.json"),
    fastRosterTimeoutMs: 120,
  }),
  activity: createLocalAgentActivityProvider(),
  configuration: createLocalAgentConfigurationProvider(),
  usage: createLocalUsageProvider({ teamPrProvider }),
  teamPr: teamPrProvider,
};
export const localDashboardRoutes = createLocalDashboardRoutes(localDashboardProviders);
