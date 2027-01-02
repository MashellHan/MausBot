// Pi's own slash commands: extension commands, prompt templates and skills. Pi lists them over RPC (`get_commands`,
// pi-coding-agent docs/rpc-commands.md) and runs one only when a prompt message starts with its `/name`.
import type { SessionSlashCommand } from "../../shared/runtime-events.ts";
import type { SendTurnInput } from "../contracts.ts";
import { normalizeSlashCommands, sameSessionCommands } from "./acp/session-commands.ts";
import { promptHalves } from "./prompt-split.ts";

const COMMANDS_TIMEOUT_MS = 10_000;
const MAX_SHOWN_COMMAND_THREADS = 500;
/** How long a turn that starts with `/` waits for a new process's list before sending its words as they are. */
export const SLASH_TURN_WAIT_MS = 3_000;

export interface PiCommandRequester {
  request(command: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  commands: Promise<SessionSlashCommand[]>;
}

/** Bounded cache of the command list last emitted per thread (matching the host and client 500-thread stores), so a
 * thread whose entry was evicted from the shared store or whose process restarted publishes its commands again.
 * Suppressed hits do not reorder entries, keeping eviction order aligned with downstream stores. */
export function createPiCommandCache(maxThreads = MAX_SHOWN_COMMAND_THREADS) {
  const shown = new Map<string, SessionSlashCommand[]>();
  return {
    shouldEmit(threadId: string, commands: SessionSlashCommand[], options: { force?: boolean; clearIfMissing?: boolean } = {}): boolean {
      const { force = false, clearIfMissing = false } = options;
      if (commands.length === 0) return shown.delete(threadId) || clearIfMissing;
      const prev = shown.get(threadId);
      if (!force && prev && sameSessionCommands(prev, commands)) return false;
      shown.delete(threadId);
      shown.set(threadId, commands);
      while (shown.size > maxThreads) {
        const oldest = shown.keys().next().value;
        if (oldest === undefined) break;
        shown.delete(oldest);
      }
      return true;
    },
  };
}

/** Asks a new process for its commands; a pi or fork that refuses or never answers `get_commands` has none. */
export function loadPiCommands(proc: PiCommandRequester): void {
  proc.commands = proc.request("get_commands", { type: "get_commands" }, COMMANDS_TIMEOUT_MS).then(
    (data) => {
      const commands = (data as { commands?: unknown } | undefined)?.commands;
      return Array.isArray(commands) ? normalizeSlashCommands(commands) : [];
    },
    () => [],
  );
}

/** The process's commands, waited for up to `ms`. */
export function piCommandsWithin(proc: Pick<PiCommandRequester, "commands">, ms: number): Promise<SessionSlashCommand[]> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve([]), ms);
    timer.unref?.();
    void proc.commands.then((commands) => { clearTimeout(timer); resolve(commands); });
  });
}

/** The advertised command `text` starts with, matched by name whatever its case. */
export function leadingPiCommand(text: string, commands: readonly SessionSlashCommand[]): string | null {
  const name = /^\/(\S+)/.exec(text)?.[1]?.toLowerCase();
  if (!name) return null;
  return commands.find((command) => command.name.toLowerCase() === name)?.name ?? null;
}

/** The person's words: `userText` when the harness passed it separately from injected prefixes (recall, unread thread
 * posts, turn clock), otherwise the turn's text without the recall block the harness put in front of it. */
export function piUserWords(turn: Pick<SendTurnInput, "text" | "recalled" | "userText">): string {
  if (turn.userText !== undefined) return turn.userText;
  return turn.recalled && turn.text.startsWith(`${turn.recalled}\n\n`) ? turn.text.slice(turn.recalled.length + 2) : turn.text;
}

/** Whether a slash command can go to pi as typed: only when the standing prompt is split. */
export function piSendsCommandsAsTyped(turn: SendTurnInput): boolean {
  return promptHalves(turn).stable !== null;
}
