import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { LOCAL_AGENT_PANE_ID, LOCAL_AGENT_TEAM_ID, type LocalAgentConfigurationDocument, type LocalAgentConfigurationResponse, type LocalAgentConfigurationSkill,
  type LocalAgentRoleDocumentTarget, type LocalAgentRoleDocumentWrite, type LocalAgentRoleSaveResult,
  type LocalAgentSkillDocumentResponse, type LocalAgentTeamRulesResponse } from "../shared/local-dashboard.ts";
import { herdrRows, runHerdr, type HerdrRunner } from "./local-agent-teams.ts";
import { localAgentOccupantId } from "./local-agent-occupant.ts";
import { discoverCodexSkills, type CodexSkillDiscovery } from "./local-agent-skill-discovery.ts";
import { inside, MAX_PLAYBOOK_DOCUMENT_BYTES, memberRole, readDocument, teamRoleRoster, teamSource, verifiedLocalAgentMembers, type TeamSource } from "./local-agent-association.ts";
import { getLocalAgentRoleDocument, roleFrontMatter, saveLocalAgentRoleDocument,
  type LocalAgentRoleSource, type RoleFileExchange } from "./local-agent-role-document.ts";

const PANE_ID = LOCAL_AGENT_PANE_ID;
const TEAM_ID = LOCAL_AGENT_TEAM_ID;
const SKILL_ID = /^s[0-9a-f]{16}$/;
const DEFAULT_TEAM_RULES_CACHE_TTL_MS = 2_500;
const empty = (status: LocalAgentConfigurationDocument["status"]): LocalAgentConfigurationDocument => ({ status, markdown: null });
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

type LiveRows = { workspaces: Record<string, unknown>[]; agents: Record<string, unknown>[] };
type SkillReference = { path: string; association: "agent" | "team" | "codex"; name?: string; codexAvailable?: boolean };
type CachedFileStat = {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  dev: number;
  ino: number;
};
type TeamRulesCacheEntry = {
  root: string;
  playbook: string;
  playbookStat: CachedFileStat;
  session?: { path: string; stat: CachedFileStat };
  cachedAt: number;
  result: LocalAgentTeamRulesResponse;
};

async function liveRows(run: HerdrRunner): Promise<LiveRows | null> {
  try {
    const [workspaces, agents] = await Promise.all([
      run(["--session", "default", "workspace", "list"]),
      run(["--session", "default", "agent", "list"]),
    ]);
    return { workspaces: herdrRows(workspaces, "workspaces"), agents: herdrRows(agents, "agents") };
  } catch { return null; }
}

async function agentDocument(source: TeamSource, role: { label: string; file: string | null } | null): Promise<{ doc: LocalAgentConfigurationDocument; file?: string }> {
  if (!role) return { doc: empty("unverified") };
  if (role.file) {
    const file = join(dirname(source.playbook), role.file);
    return { doc: await readDocument(source.root, file), file };
  }
  let names: string[];
  try {
    if (!inside(await realpath(source.root), await realpath(source.roles))) return { doc: empty("error") };
    names = (await readdir(source.roles)).filter((name) => /^[a-z][a-z0-9-]*\.md$/.test(name));
    if (names.length > 40) return { doc: empty("error") };
  }
  catch { return { doc: empty("error") }; }
  const matches: Array<{ doc: LocalAgentConfigurationDocument; file: string }> = [];
  for (const name of names) {
    const file = join(source.roles, name);
    const doc = await readDocument(source.root, file);
    if (doc.status === "error" || doc.status === "too_large") return { doc };
    const declaredName = /^name:\s*(.+)$/m.exec(doc.markdown ?? "")?.[1]?.toLowerCase();
    if (declaredName && declaredName.includes(role.label.toLowerCase())) matches.push({ doc, file });
  }
  return matches.length === 1 ? matches[0]! : { doc: empty("unverified") };
}

function skillPaths(markdown: string): string[] {
  return [...markdown.matchAll(/`([^`\r\n]+\/SKILL\.md)`/g)].map((match) => match[1]!);
}

function skillReferences(role: { label: string; file: string | null } | null, agent: LocalAgentConfigurationDocument,
  playbook: LocalAgentConfigurationDocument, home: string): SkillReference[] {
  const paths: SkillReference[] = [];
  for (const path of skillPaths(agent.markdown ?? "")) paths.push({ path, association: "agent" });
  if (playbook.markdown) {
    for (const line of playbook.markdown.split("\n")) {
      if (role && new RegExp(`\\b${role.label}\\b`, "i").test(line)) {
        for (const path of skillPaths(line)) paths.push({ path, association: "team" });
      }
    }
    if (/Use the Herdr skill for Herdr operations|Herdr 技能/.test(playbook.markdown)) {
      paths.push({ path: join(home, ".agents/skills/herdr/SKILL.md"), association: "team" });
    }
    if (/Consult the github-accounts skill/.test(playbook.markdown)) {
      paths.push({ path: join(home, ".codex/skills/github-accounts/SKILL.md"), association: "team" });
    }
  }
  const seen = new Set<string>();
  return paths.filter(({ path }) => { if (seen.has(path)) return false; seen.add(path); return true; })
    .sort((a, b) => basename(dirname(a.path)).localeCompare(basename(dirname(b.path))));
}

function skillHandle(occupantId: string, path: string): string { return `s${digest(`${occupantId}\0${path}`)}`; }

function skillRoot(home: string, cwd: string, path: string): { root: string; base: string } | undefined {
  return [{ root: join(home, ".agents/skills"), base: home }, { root: join(home, ".codex/skills"), base: home },
    { root: join(cwd, ".agents/skills"), base: cwd }, { root: join(cwd, ".codex/skills"), base: cwd }]
    .find(({ root }) => inside(resolve(root), resolve(path)));
}

async function readSkill(home: string, cwd: string, path: string): Promise<LocalAgentConfigurationDocument> {
  const allowed = skillRoot(home, cwd, path);
  if (!allowed || basename(path) !== "SKILL.md") return empty("error");
  try {
    const canonicalBase = await realpath(allowed.base);
    const expectedRoot = join(canonicalBase, relative(allowed.base, allowed.root));
    if (await realpath(allowed.root) !== expectedRoot) return empty("error");
  } catch (error) { return empty((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "error"); }
  return readDocument(allowed.root, path);
}

export function createLocalAgentConfigurationProvider({
  run = runHerdr,
  home = homedir(),
  discoverSkills = discoverCodexSkills,
  roleFileExchange,
  now = Date.now,
  teamRulesCacheTtlMs = DEFAULT_TEAM_RULES_CACHE_TTL_MS,
}: {
  run?: HerdrRunner;
  home?: string;
  discoverSkills?: (cwd: string) => Promise<CodexSkillDiscovery>;
  roleFileExchange?: RoleFileExchange;
  now?: () => number;
  teamRulesCacheTtlMs?: number;
} = {}) {
  const teamRulesCache = new Map<string, TeamRulesCacheEntry>();

  async function readVerifiedFileStat(root: string, file: string): Promise<CachedFileStat | null> {
    if (!isAbsolute(root) || !isAbsolute(file) || !inside(resolve(root), resolve(file))) return null;
    try {
      const base = await realpath(root);
      const entry = await lstat(file);
      if (entry.isSymbolicLink() || !entry.isFile()) return null;
      const canonical = await realpath(file);
      if (!inside(base, canonical)) return null;
      return { mtimeMs: entry.mtimeMs, ctimeMs: entry.ctimeMs, size: entry.size, dev: entry.dev, ino: entry.ino };
    } catch { return null; }
  }

  const sameFileStat = (left: CachedFileStat, right: CachedFileStat) =>
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
    && left.size === right.size && left.dev === right.dev && left.ino === right.ino;

  async function context(teamId: string, agentId?: string, options: { includeWorktrees?: boolean } = {}) {
    const live = await liveRows(run);
    if (!live || live.workspaces.filter((workspace) => workspace.workspace_id === teamId).length !== 1) return null;
    const agents = verifiedLocalAgentMembers(live.agents);
    const member = agentId ? agents.filter((agent) => agent.pane_id === agentId && agent.workspace_id === teamId) : [];
    if (agentId && member.length !== 1) return null;
    const selected = await teamSource(agents, teamId, home, undefined, options);
    const playbook = selected.source
      ? await readDocument(selected.source.root, selected.source.playbook, { maxBytes: MAX_PLAYBOOK_DOCUMENT_BYTES })
      : empty(selected.error ? "error" : "unverified");
    return { source: selected.source, sourceError: selected.error, playbook, member: member[0] ?? null,
      team: agents.filter((agent) => agent.workspace_id === teamId) };
  }

  async function roleSource(target: LocalAgentRoleDocumentTarget): Promise<LocalAgentRoleSource | null> {
    const { agentId, occupantId } = target;
    if (!PANE_ID.test(agentId) || !/^o[0-9a-f]{16}$/.test(occupantId)) return null;
    const found = await context(agentId.split(":")[0]!, agentId);
    if (!found?.source || found.sourceError || !found.member || found.playbook.status !== "ready"
        || localAgentOccupantId(found.member, agentId) !== occupantId) return null;
    const { source, playbook, member } = found;
    const readme = dirname(source.playbook) === source.root ? await readDocument(source.root, join(source.root, "README.md")) : empty("unverified");
    if (readme.status === "error" || readme.status === "too_large") return null;
    const roster = teamRoleRoster(playbook, readme, true);
    const resolved = new Map<string, ReturnType<typeof resolveRole>>();
    async function resolveRole(role: NonNullable<ReturnType<typeof memberRole>>) {
      const { doc, file } = await agentDocument(source, role);
      if (doc.status !== "ready" || !file) return null;
      if (!role.file) {
        const frontMatter = roleFrontMatter(doc.markdown ?? "");
        const name = /^name:[ \t]*(.+?)\s*$/m.exec(frontMatter ?? "")?.[1]?.toLowerCase();
        if (name !== role.label.toLowerCase()) return null;
      }
      return file;
    }
    const binding = (agent: Record<string, unknown>) => {
      const role = memberRole(source, agent, roster);
      if (!role) return Promise.resolve(null);
      const key = role.file ?? role.label.toLowerCase();
      let file = resolved.get(key);
      if (!file) { file = resolveRole(role); resolved.set(key, file); }
      return file;
    };
    const file = await binding(member);
    if (!file) return null;
    const names = await Promise.all(found.team.map(async (agent) => await binding(agent) === file && typeof agent.name === "string" ? agent.name : null));
    const memberNames = names.filter((name): name is string => name !== null).sort();
    const current = await liveRows(run);
    const stillBound = current && current.workspaces.filter(({ workspace_id }) => workspace_id === member.workspace_id).length === 1
      && verifiedLocalAgentMembers(current.agents).some((agent) => agent.pane_id === agentId && agent.cwd === member.cwd
        && agent.name === member.name && localAgentOccupantId(agent, agentId) === occupantId);
    if (!stillBound) return null;
    const sources: Array<readonly [string, LocalAgentConfigurationDocument, number | undefined]> = [
      [source.playbook, playbook, MAX_PLAYBOOK_DOCUMENT_BYTES],
    ];
    if (dirname(source.playbook) === source.root) sources.push([join(source.root, "README.md"), readme, undefined]);
    if (source.sessionDocument) sources.push([join(source.root, "session.json"), source.sessionDocument, undefined]);
    for (const [path, before, maxBytes] of sources) {
      const after = await readDocument(source.root, path, maxBytes === undefined ? undefined : { maxBytes });
      if (before.status !== after.status || before.markdown !== after.markdown) return null;
    }
    return { root: source.root, roles: source.roles, file, agentName: String(member.name),
      memberNames, runtime: String(member.agent) };
  }

  async function memberConfiguration(agentId: string) {
    const teamId = agentId.split(":")[0]!;
    const unavailable: LocalAgentConfigurationResponse = { agentId, teamId, occupantId: null,
      agent: empty("unavailable"), skillReferences: "unverified", skillDiscovery: "unavailable", skills: [] };
    if (!PANE_ID.test(agentId)) return { response: unavailable, references: [] as SkillReference[], cwd: null };
    const found = await context(teamId, agentId);
    if (!found?.member) return { response: unavailable, references: [] as SkillReference[], cwd: null };
    const occupantId = localAgentOccupantId(found.member, agentId);
    if (!occupantId) return { response: { ...unavailable, agent: empty("unverified") }, references: [] as SkillReference[], cwd: null };
    const cwd = typeof found.member.cwd === "string" && isAbsolute(found.member.cwd) &&
      found.member.cwd.length < 4096 && !found.member.cwd.includes("\0") ? found.member.cwd : null;
    const discovered = found.member.agent === "codex" && cwd
      ? await discoverSkills(cwd).catch((): CodexSkillDiscovery => ({ status: "error", skills: [] }))
      : { status: "unavailable", skills: [] } as CodexSkillDiscovery;
    const readme = found.source && dirname(found.source.playbook) === found.source.root
      ? await readDocument(found.source.root, join(found.source.root, "README.md")) : empty("unverified");
    const roleFile = found.source?.roleFiles?.get(agentId);
    const role = found.source ? memberRole(found.source, found.member, teamRoleRoster(found.playbook, readme)) : null;
    const agent = found.source ? (await agentDocument(found.source, role)).doc : empty(found.playbook.status);
    const references = found.source && (!found.source.roleFiles || roleFile)
      ? skillReferences(role, agent, found.playbook, home) : [];
    const combined = new Map(references.map((reference) => [reference.path, reference]));
    let skillDiscovery = discovered.status;
    for (const skill of discovered.skills) {
      if (!cwd || !isAbsolute(skill.path) || !skillRoot(home, cwd, skill.path)) { skillDiscovery = "partial"; continue; }
      const current = combined.get(skill.path);
      combined.set(skill.path, current ? { ...current, codexAvailable: true }
        : { path: skill.path, name: skill.name, association: "codex", codexAvailable: true });
    }
    const verifiedReferences = [...combined.values()].sort((a, b) =>
      (a.name ?? basename(dirname(a.path))).localeCompare(b.name ?? basename(dirname(b.path))));
    const skills: LocalAgentConfigurationSkill[] = verifiedReferences.map(({ path, name, association, codexAvailable }) => ({
      id: skillHandle(occupantId, path), name: name ?? basename(dirname(path)), association,
      ...(codexAvailable ? { codexAvailable: true } : {}), loadedState: "unknown",
    }));
    const response: LocalAgentConfigurationResponse = { agentId, teamId, occupantId, agent,
      skillReferences: found.source && (!found.source.roleFiles || roleFile) &&
        (found.playbook.status === "ready" || agent.status === "ready") ? "verified" : "unverified",
      skillDiscovery, skills };
    return { response, references: verifiedReferences, cwd };
  }

  return {
    async getRoleDocument(target: LocalAgentRoleDocumentTarget) {
      const source = await roleSource(target);
      return source && getLocalAgentRoleDocument(source);
    },
    async saveRoleDocument(input: LocalAgentRoleDocumentWrite, assertCurrent: () => void): Promise<LocalAgentRoleSaveResult> {
      const teamId = input.agentId.split(":")[0];
      if (teamId) teamRulesCache.delete(teamId);
      const source = await roleSource(input);
      if (!source) return { status: "unavailable" };
      assertCurrent();
      const result = saveLocalAgentRoleDocument(source, input, roleFileExchange);
      if (teamId) teamRulesCache.delete(teamId);
      return result;
    },
    async getAgent(agentId: string): Promise<LocalAgentConfigurationResponse> {
      return (await memberConfiguration(agentId)).response;
    },
    async getSkill(agentId: string, skillId: string): Promise<LocalAgentSkillDocumentResponse> {
      const { response, references, cwd } = await memberConfiguration(agentId);
      const base = { agentId: response.agentId, teamId: response.teamId, occupantId: response.occupantId, skillId };
      const reference = SKILL_ID.test(skillId) && response.occupantId
        ? references.find(({ path }) => skillHandle(response.occupantId!, path) === skillId) : null;
      return { ...base, ...(reference && cwd ? await readSkill(home, cwd, reference.path) : empty("unavailable")) };
    },
    async getTeamRules(teamId: string): Promise<LocalAgentTeamRulesResponse> {
      if (!TEAM_ID.test(teamId)) return { teamId, ...empty("unavailable") };
      const nowMs = now();
      if (teamRulesCacheTtlMs > 0) {
        const cached = teamRulesCache.get(teamId);
        if (cached) {
          if (nowMs - cached.cachedAt < teamRulesCacheTtlMs) {
            const currentPlaybook = await readVerifiedFileStat(cached.root, cached.playbook);
            const sessionValid = !cached.session || await (async () => {
              try {
                if (!inside(await realpath(home), await realpath(cached.root))) return false;
              } catch { return false; }
              const currentSession = await readVerifiedFileStat(cached.root, cached.session!.path);
              return Boolean(currentSession && sameFileStat(currentSession, cached.session!.stat));
            })();
            if (currentPlaybook && sameFileStat(currentPlaybook, cached.playbookStat) && sessionValid) {
              return cached.result;
            }
          }
          teamRulesCache.delete(teamId);
        }
      }
      const found = await context(teamId, undefined, { includeWorktrees: false });
      const result: LocalAgentTeamRulesResponse = { teamId, ...(found?.playbook ?? empty("unavailable")) };
      if (teamRulesCacheTtlMs > 0 && found?.source && !found.sourceError
          && (result.status === "ready" || result.status === "too_large")) {
        const playbookStat = await readVerifiedFileStat(found.source.root, found.source.playbook);
        const sessionPath = found.source.sessionDocument ? join(found.source.root, "session.json") : null;
        const sessionStat = sessionPath ? await readVerifiedFileStat(found.source.root, sessionPath) : null;
        if (playbookStat && (!sessionPath || sessionStat)) {
          teamRulesCache.set(teamId, {
            root: found.source.root,
            playbook: found.source.playbook,
            playbookStat,
            ...(sessionPath && sessionStat ? { session: { path: sessionPath, stat: sessionStat } } : {}),
            cachedAt: now(),
            result,
          });
        } else {
          teamRulesCache.delete(teamId);
        }
      } else {
        teamRulesCache.delete(teamId);
      }
      return result;
    },
  };
}
