import { ANTIGRAVITY_CLI_TOOL_BUDGET } from "../tool-list-budget.ts";
import { versionAtLeast } from "./acp/version-probe.ts";

export const runtimeVersion = (value: unknown) => typeof value === "string" ? value.replace(/^agy_acp_server_/u, "").trim() : "";

/** The first native CLI release that lazy-loads client MCP servers via `call_mcp_tool` unless `_meta.antigravity.eagerMcpServers` names them eager. */
export const ANTIGRAVITY_EAGER_MCP_RELEASE = [1, 5, 26] as const;

/** The first CLI release that takes a `session/prompt` sent during a running turn as a steer: it answers the running
 * prompt `end_turn` and carries the turn on under the new one, its tools and subagents left running. 1.4 queued it. */
export const ANTIGRAVITY_PROMPT_STEER_RELEASE = [1, 5, 0] as const;

/** Antigravity's native CLI (1.5.x over ACP) supports HTTP MCP servers without advertising `mcpCapabilities.http`. */
export function antigravityCliTakesHttpMcp(initialized: unknown): boolean {
  return (initialized as { agentInfo?: { name?: unknown } } | null | undefined)?.agentInfo?.name === "Antigravity ACP Server";
}

function antigravityCliVersionAtLeast(initialized: unknown, floor: readonly [number, number, number]): boolean {
  if (!antigravityCliTakesHttpMcp(initialized)) return false;
  const version = (initialized as { agentInfo?: { version?: unknown } } | null)?.agentInfo?.version;
  const match = typeof version === "string" ? /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim()) : null;
  if (!match) return false;
  return versionAtLeast([Number(match[1]), Number(match[2]), Number(match[3])], [...floor]);
}

/** agy_acp_server 1.4.2 to 1.4.5 create or overwrite skills/system/run-workflow/SKILL.md in the session's folder unless
 * the session turns its `run_workflow` tool off. Native CLI 1.5.26+ lazy-loads client MCP servers unless named eager;
 * only `"agents"` is marked eager when mounted so other MCP tools do not consume the shared prompt budget.
 * Sent with session/new, session/load and session/resume. */
export function antigravitySessionSetup(
  initialized: any,
  system?: string,
  mcpServers?: ReadonlyArray<{ name?: unknown }>,
): { _meta?: { antigravity: { disabledTools?: string[]; systemPrompt?: { append: string }; eagerMcpServers?: string[] } } } {
  const match = /^1\.4\.(\d+)(?!\d)/u.exec(runtimeVersion(initialized?.agentInfo?.version));
  const patch = match ? Number(match[1]) : -1;
  const eagerAgents = antigravityCliVersionAtLeast(initialized, ANTIGRAVITY_EAGER_MCP_RELEASE)
    && Array.isArray(mcpServers)
    && mcpServers.some((server) => server?.name === "agents");
  const antigravity = {
    ...(patch >= 2 && patch <= 5 ? { disabledTools: ["run_workflow"] } : {}),
    ...(system === undefined ? {} : { systemPrompt: { append: system } }),
    ...(eagerAgents ? { eagerMcpServers: ["agents"] } : {}),
  };
  return Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {};
}

/** The native CLI (1.5.14) advertises `_meta.antigravity.systemPrompt.append` in initialize: session/new, session/load and
 * session/resume then take the system prompt there, kept with the conversation, and it never reaches the scan that turns
 * a `/word` anywhere in a prompt's first text block into that command. */
export function antigravityTakesSystemPrompt(initialized: any): boolean {
  return initialized?.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
}

/** The native CLI shows the model every MCP tool of a session and, past one budget for all their definitions, leaves out
 * the largest silently (google-antigravity/antigravity-cli#1530); agy_acp_server lists them lazily and has none. */
export function antigravityCliToolBudget(initialized: unknown): number | undefined {
  return antigravityCliTakesHttpMcp(initialized) ? ANTIGRAVITY_CLI_TOOL_BUDGET : undefined;
}

/** Whether this process steers with a second prompt: Google's native CLI, by the version its `initialize` reports. A
 * version that names no release does not, since a steer it queued would run as a turn of its own after this one; nor does
 * the packaged `agy_acp_server`, whose 1.5.2 restarts the reply on a second prompt and stops answering Stop. */
export function antigravitySteersWithPrompt(initialized: unknown): boolean {
  return antigravityCliVersionAtLeast(initialized, ANTIGRAVITY_PROMPT_STEER_RELEASE);
}
