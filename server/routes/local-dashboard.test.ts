import { describe, expect, it } from "vitest";

import type { LocalAgentActivityResponse, LocalAgentConfigurationResponse, LocalAgentSkillDocumentResponse, LocalAgentTeamRulesResponse, LocalAgentTeamsResponse, LocalTeamPrSnapshot, LocalUsageResponse } from "../../shared/local-dashboard.ts";
import type { RouteContext } from "./table.ts";
import { PASS } from "./table.ts";
import { createLocalDashboardRoutes } from "./local-dashboard.ts";

const snapshot: LocalAgentTeamsResponse = { status: "ready", updatedAt: 1000, teamCount: 0, teams: [] };
const activitySnapshot: LocalAgentActivityResponse = { agentId: "w6:p1", status: "ready", updatedAt: 1000, truncated: false, events: [] };
const configurationSnapshot: LocalAgentConfigurationResponse = { agentId: "w6:p1", teamId: "w6", occupantId: "o1", agent: { status: "ready", markdown: "# Agent" }, skillReferences: "verified", skillDiscovery: "ready", skills: [] };
const skillSnapshot: LocalAgentSkillDocumentResponse = { agentId: "w6:p1", teamId: "w6", occupantId: "o1", skillId: "s1234567890abcdef", status: "ready", markdown: "# Skill" };
const teamRulesSnapshot: LocalAgentTeamRulesResponse = { teamId: "w6", status: "ready", markdown: "# Rules" };
const usageSnapshot: LocalUsageResponse = { status: "unavailable", asOf: null, timeZone: "Asia/Shanghai",
  sourceCoverage: null, prSourceCoverage: null, prCoverage: null, windows: null, trend: [] };
const teamPrSnapshot: LocalTeamPrSnapshot = { status: "ready", asOf: 1000, timeZone: "Asia/Shanghai",
  defaultScopeId: "team-alpha", defaultCohort: "fte", scopes: [], unavailableReason: null, error: null };

function route() {
  let reads = 0;
  let refreshes = 0;
  const handler = createLocalDashboardRoutes({
    agents: { get: async () => { reads++; return snapshot; } },
    activity: { get: async (agentId) => { reads++; return { ...activitySnapshot, agentId }; } },
    configuration: {
      getAgent: async (agentId) => { reads++; return { ...configurationSnapshot, agentId }; },
      getSkill: async (agentId, skillId) => { reads++; return { ...skillSnapshot, agentId, skillId }; },
      getTeamRules: async (teamId) => { reads++; return { ...teamRulesSnapshot, teamId }; },
    },
    usage: { get: async () => { reads++; return usageSnapshot; } },
    teamPr: {
      get: async () => { reads++; return teamPrSnapshot; },
      refresh: async () => { refreshes++; return teamPrSnapshot; },
    },
  });
  const request = async ({ auth = { kind: "loopback", scopes: ["admin"] }, peer = "127.0.0.1", path = "/api/local-dashboard/agents", method = "GET", search = "" }: {
    auth?: unknown; peer?: string; path?: string; method?: string; search?: string;
  } = {}) => {
    const replies: Array<{ status: number; body: unknown }> = [];
    const headers: Record<string, string> = {};
    const out = await handler({
      auth, path, method, url: new URL(`http://127.0.0.1${path}${search}`),
      req: { socket: { remoteAddress: peer } },
      res: { setHeader: (name: string, value: string) => { headers[name] = value; } },
      json: (_res: unknown, status: number, body: unknown) => { replies.push({ status, body }); },
    } as RouteContext);
    return { out, replies, headers, reads, refreshes };
  };
  return request;
}

describe("GET /api/local-dashboard/agents", () => {
  it("serves only the local owner and does not accept query parameters", async () => {
    const request = route();
    expect(await request()).toMatchObject({ replies: [{ status: 200, body: snapshot }], reads: 1, headers: { "cache-control": "private, no-store" } });
    expect(await request({ path: "/api/local-dashboard/usage" })).toMatchObject({ replies: [{ status: 200, body: usageSnapshot }], reads: 2 });
    expect(await request({ path: "/api/local-dashboard/team-pr" })).toMatchObject({ replies: [{ status: 200, body: teamPrSnapshot }], reads: 3 });
    expect(await request({ path: "/api/local-dashboard/team-pr/refresh", method: "POST" })).toMatchObject({ replies: [{ status: 200, body: teamPrSnapshot }], refreshes: 1 });
    expect((await request({ path: "/api/local-dashboard/team-pr/refresh", method: "GET" })).out).toBe(PASS);
    expect(await request({ path: "/api/local-dashboard/agents/w6%3Ap1/activity" })).toMatchObject({ replies: [{ status: 200, body: activitySnapshot }], reads: 4 });
    expect(await request({ path: "/api/local-dashboard/agents/w6%3Ap1/configuration" })).toMatchObject({ replies: [{ status: 200, body: configurationSnapshot }], reads: 5 });
    expect(await request({ path: "/api/local-dashboard/agents/w6%3Ap1/skills/s1234567890abcdef" })).toMatchObject({ replies: [{ status: 200, body: skillSnapshot }], reads: 6 });
    expect(await request({ path: "/api/local-dashboard/teams/w6/rules" })).toMatchObject({ replies: [{ status: 200, body: teamRulesSnapshot }], reads: 7 });
    expect(await request({ path: "/api/local-dashboard/agents/w6:p1/configuration", search: "?path=/private" })).toMatchObject({ replies: [{ status: 400 }], reads: 7 });
    expect(await request({ search: "?path=/private" })).toMatchObject({ replies: [{ status: 400 }], reads: 7 });
    expect((await request({ path: "/api/local-dashboard/agents/../activity" })).out).toBe(PASS);
    expect(await route()({ path: "/api/local-dashboard/agents/w6%3ApF/configuration" }))
      .toMatchObject({ replies: [{ status: 200, body: { agentId: "w6:pF" } }], reads: 1 });
    expect(await route()({ path: "/api/local-dashboard/agents/wA%3Ap3/activity" }))
      .toMatchObject({ replies: [{ status: 200, body: { agentId: "wA:p3" } }], reads: 1 });
    expect(await route()({ path: "/api/local-dashboard/agents/wA%3Ap3/configuration" }))
      .toMatchObject({ replies: [{ status: 200, body: { agentId: "wA:p3" } }], reads: 1 });
    expect(await route()({ path: "/api/local-dashboard/agents/wA%3Ap3/skills/s1234567890abcdef" }))
      .toMatchObject({ replies: [{ status: 200, body: { agentId: "wA:p3" } }], reads: 1 });
    expect(await route()({ path: "/api/local-dashboard/teams/wA/rules" }))
      .toMatchObject({ replies: [{ status: 200, body: { teamId: "wA" } }], reads: 1 });
    expect((await request({ path: "/api/local-dashboard/agents/w6%2Fp1/configuration" })).out).toBe(PASS);
    expect((await request({ path: "/api/local-dashboard/agents/w6:p1/skills/../../private" })).out).toBe(PASS);
    expect((await request({ path: "/api/local-dashboard/teams/%2E%2E/rules" })).out).toBe(PASS);
    expect((await request({ method: "POST" })).out).toBe(PASS);
  });

  it.each([
    [{ kind: "session", scopes: ["admin"] }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["client"] }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"], trust: "service" }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"], companionDevice: "phone" }, "127.0.0.1"],
    [{ kind: "loopback", scopes: ["admin"] }, "203.0.113.8"],
  ])("rejects paired, non-owner and remote callers before reading the host", async (auth, peer) => {
    for (const [path, method] of [
      ["/api/local-dashboard/agents", "GET"],
      ["/api/local-dashboard/usage", "GET"],
      ["/api/local-dashboard/team-pr", "GET"],
      ["/api/local-dashboard/team-pr/refresh", "POST"],
      ["/api/local-dashboard/agents/w6:p1/activity", "GET"],
      ["/api/local-dashboard/agents/w6:p1/configuration", "GET"],
      ["/api/local-dashboard/agents/w6:p1/skills/s1234567890abcdef", "GET"],
      ["/api/local-dashboard/teams/w6/rules", "GET"],
    ] as const) {
      const result = await route()({ auth, peer, path, method });
      expect(result).toMatchObject({ replies: [{ status: 403, body: { error: "local owner only" } }], reads: 0, refreshes: 0 });
    }
  });
});
