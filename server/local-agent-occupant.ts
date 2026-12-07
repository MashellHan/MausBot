import { createHash } from "node:crypto";

/**
 * Returns the canonical seat name for a Herdr agent row: `agent.name` when present,
 * otherwise `paneId` when Herdr leaves an agent pane unnamed (for example after a Herdr daemon restart).
 */
export function localAgentSeatName(agent: Record<string, unknown>, paneId: string): string {
  return typeof agent.name === "string" && agent.name ? agent.name : paneId;
}

export function localAgentOccupantId(agent: Record<string, unknown>, paneId: string): string | null {
  const session = agent.agent_session;
  if (!session || typeof session !== "object" || Array.isArray(session)) return null;
  const { source, value } = session as Record<string, unknown>;
  if (typeof source !== "string" || !source || typeof value !== "string" || !value ||
      typeof paneId !== "string" || !paneId) return null;
  const seat = localAgentSeatName(agent, paneId);
  const digest = createHash("sha256").update(`${paneId}\0${seat}\0${source}\0${value}`).digest("hex").slice(0, 16);
  return `o${digest}`;
}
