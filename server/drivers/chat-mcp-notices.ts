import { CHAT_TOOL_LIMIT, type ToolBudget } from "../../shared/tool-budget.ts";

export interface SkippedChatMcpServer {
  server: string;
  reason: string;
}

/** Configured servers at the same address with the same sign-in as `server`, mounted once under its name. */
export interface MergedChatMcpServers {
  server: string;
  same: string[];
}

/** A built-in server that listed only its first `listed` of `of` tools, so the turn fits the model's tool limit. */
export interface TrimmedChatMcpServer {
  server: string;
  listed: number;
  of: number;
}

export interface ChatToolNoticeSession {
  skipped: SkippedChatMcpServer[];
  trimmed: TrimmedChatMcpServer[];
  merged: MergedChatMcpServers[];
  budget: ToolBudget;
}

export function trimmedToolsNotice(trimmed: readonly TrimmedChatMcpServer[], limit: number | null = CHAT_TOOL_LIMIT): string | undefined {
  if (!trimmed.length) return undefined;
  const servers = trimmed.map(({ server, listed, of }) => `"${server}" listed ${listed} of ${of} tools`).join(", ");
  return `${servers} to fit the model's ${limit}-tool limit; the rest are left out of this turn.`;
}

function quotedList(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length === 1 ? quoted[0]! : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
}

export function mergedServersNotice({ server, same }: MergedChatMcpServers): string {
  return `MCP ${same.length === 1 ? "server" : "servers"} ${quotedList(same)} ${same.length === 1 ? "connects" : "connect"} to the same address with the same sign-in as "${server}", so their tools are listed once, under "${server}".`;
}

export function searchedServersNotice(budget: ToolBudget): string | undefined {
  const names = budget.servers.filter((server) => !server.direct).map((server) => server.name);
  if (!names.length) return undefined;
  return `To fit the model's ${budget.limit}-tool limit, the tools of ${quotedList(names)} are reached through the tool search this turn.`;
}

/** What the tool limit did to a turn's servers, one line each. */
export function toolLimitNotices(session: Pick<ChatToolNoticeSession, "trimmed" | "budget">): string[] {
  return [trimmedToolsNotice(session.trimmed, session.budget.limit), searchedServersNotice(session.budget)].filter((line): line is string => line !== undefined);
}

export function skippedServerNotice({ server, reason }: SkippedChatMcpServer): string {
  return `MCP server "${server}" was skipped for this turn: ${reason}`;
}

/** What the person hears about a turn's MCP servers before the model runs, one line each. */
export function chatToolNotices(session: Pick<ChatToolNoticeSession, "skipped" | "trimmed" | "budget"> & Partial<Pick<ChatToolNoticeSession, "merged">>): string[] {
  return [
    ...(session.merged ?? []).map(mergedServersNotice),
    ...session.skipped.map(skippedServerNotice),
    ...toolLimitNotices(session),
  ];
}
