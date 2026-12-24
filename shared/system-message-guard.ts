// Guards against internal runtime harness notifications leaking into user-facing
// assistant responses. When background tasks or subagents finish, ACP runtimes
// (like Google Antigravity or Anthropic harness) inject notifications into the model
// context using <SYSTEM_MESSAGE> wrappers. Confused or echoing models can sometimes
// regurgitate these blocks into the assistant message stream.

const PREAMBLE_REGEX = /^(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n?/gim;
const SYSTEM_TAG_BLOCK_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*?<\/SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
const UNCLOSED_SYSTEM_TAG_REGEX = /(?:(?:The following is a|Notice: This is a)\s*<SYSTEM_(?:MESSAGE|NOTIFICATION)>[^\n]*\n*)?<SYSTEM_(?:MESSAGE|NOTIFICATION)>[\s\S]*$/gi;
const ORPHANED_TAG_REGEX = /<\/?SYSTEM_(?:MESSAGE|NOTIFICATION)>/gi;
// Single-token UPPER_SNAKE_CASE wait markers (e.g. WAIT_FOR_FIN_TRADER_0950_PATROL, WAITING_FOR_TASK) emitted by
// agents pausing for a background task; never user-facing prose.
const INTERNAL_WAIT_MARKER_REGEX = /^(?:WAIT|WAITING)_FOR_[A-Z0-9]+(?:_[A-Z0-9]+)*$/;

/** Returns true when text is solely a synthetic internal wait-marker token emitted while waiting on an async tool. */
export function isInternalWaitMarker(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  return INTERNAL_WAIT_MARKER_REGEX.test(text.trim());
}

function stripDigests(text: string): string {
  if (!text.includes("[What ")) return text;
  let fence = "";
  return text.split(/(?<=\n)/).filter(line => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      return true;
    }
    if (mark) fence = mark;
    if (!line.startsWith("[What ") || !line.trimEnd().endsWith("]")) return true;
    return line.indexOf(" did in an earlier turn: ") <= 6;
  }).join("");
}

/** Strips leaked harness system messages and prompt injection preambles from text. */
export function stripLeakedSystemHarnessMessages(text: string | null | undefined): string {
  if (!text || typeof text !== "string") return "";
  let result = text.replace(SYSTEM_TAG_BLOCK_REGEX, "");
  result = result.replace(UNCLOSED_SYSTEM_TAG_REGEX, "");
  result = result.replace(PREAMBLE_REGEX, "");
  result = result.replace(ORPHANED_TAG_REGEX, "");
  result = stripDigests(result);
  const trimmed = result.trim();
  return INTERNAL_WAIT_MARKER_REGEX.test(trimmed) ? "" : trimmed;
}

/** Returns true if the message text consists entirely of leaked system harness messages or internal wait markers. */
export function isPureLeakedSystemHarnessMessage(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string") return false;
  if (isInternalWaitMarker(text)) return true;
  const hasMarkers = /<SYSTEM_(?:MESSAGE|NOTIFICATION)>/i.test(text) || /The following is a <SYSTEM_/i.test(text) || text.includes("[What ");
  if (!hasMarkers) return false;
  return stripLeakedSystemHarnessMessages(text).length === 0;
}
