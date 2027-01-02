// ACP's session/request_permission carries a ToolCallUpdate: every field but toolCallId is optional and only changed
// fields are sent (Mistral Vibe 3.1.2 sends the toolCallId alone; Kimi Code 2.4.1 drops kind and rawInput). What the call
// is lives in its earlier tool_call and tool_call_update notifications.
// https://agentclientprotocol.com/protocol/tool-calls
const FIELDS = ["name", "title", "kind", "rawInput", "rawOutput", "args", "locations", "content"] as const;
const MAX_CALLS = 256;
const MAX_LOCATIONS = 64;
const MAX_CONTENT_ITEMS = 64;
const MAX_DETAIL_DEPTH = 6;
const MAX_DETAIL_NODES = 256;
const MAX_DETAIL_ARRAY_ITEMS = 40;
const MAX_DETAIL_OBJECT_KEYS = 40;
const MAX_DETAIL_STRING_CHARS = 4_096;
const MAX_DETAIL_TEXT_BUDGET = 16_384;
const PRESERVED_INPUT_KEYS = new Set(["command", "CommandLine", "justification"]);

export type ToolCallFields = { [field in (typeof FIELDS)[number]]?: any };

interface BoundBudget {
  nodes: number;
  text: number;
}

function truncateString(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…`;
}

function boundDisplayValue(value: unknown, budget: BoundBudget, depth = 0): unknown {
  if (depth > MAX_DETAIL_DEPTH || budget.nodes <= 0) return "[additional data omitted]";
  budget.nodes -= 1;
  if (typeof value === "string") {
    if (budget.text <= 0) return "[large content omitted]";
    const limit = Math.min(MAX_DETAIL_STRING_CHARS, budget.text);
    const kept = truncateString(value, limit);
    budget.text -= kept.length;
    return kept;
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const cap = Math.min(value.length, MAX_DETAIL_ARRAY_ITEMS);
    for (let i = 0; i < cap; i++) {
      if (budget.nodes <= 0) break;
      out.push(boundDisplayValue(value[i], budget, depth + 1));
    }
    return out;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const out: Record<string, unknown> = {};
  let included = 0;
  // Preserve card summary fields even when an object has many keys or a giant preceding field.
  for (const key of keys) {
    if (!PRESERVED_INPUT_KEYS.has(key)) continue;
    const entry = record[key];
    if (typeof entry === "string") {
      out[key] = truncateString(entry, MAX_DETAIL_STRING_CHARS);
    } else if (entry !== undefined) {
      out[key] = boundDisplayValue(entry, budget, depth + 1);
    }
    included += 1;
  }
  for (const key of keys) {
    if (PRESERVED_INPUT_KEYS.has(key)) continue;
    if (included >= MAX_DETAIL_OBJECT_KEYS || budget.nodes <= 0) break;
    const entry = record[key];
    if (entry !== undefined) {
      out[key] = boundDisplayValue(entry, budget, depth + 1);
      included += 1;
    }
  }
  return out;
}

function boundLocations(locations: unknown): unknown {
  if (!Array.isArray(locations)) return locations;
  const out: unknown[] = [];
  const cap = Math.min(locations.length, MAX_LOCATIONS);
  for (let i = 0; i < cap; i++) {
    const loc = locations[i];
    if (loc && typeof loc === "object" && !Array.isArray(loc)) {
      const record = loc as Record<string, unknown>;
      const entry: Record<string, unknown> = {};
      if (typeof record.path === "string") entry.path = truncateString(record.path, MAX_DETAIL_STRING_CHARS);
      if (typeof record.line === "number") entry.line = record.line;
      out.push(Object.keys(entry).length ? entry : boundDisplayValue(loc, { nodes: 16, text: 2_048 }, 0));
    } else {
      out.push(loc);
    }
  }
  return out;
}

function boundContent(content: unknown): unknown {
  if (!Array.isArray(content)) return boundDisplayValue(content, { nodes: MAX_DETAIL_NODES, text: MAX_DETAIL_TEXT_BUDGET }, 0);
  const budget: BoundBudget = { nodes: MAX_DETAIL_NODES, text: MAX_DETAIL_TEXT_BUDGET };
  const out: unknown[] = [];
  const cap = Math.min(content.length, MAX_CONTENT_ITEMS);
  for (let i = 0; i < cap; i++) {
    if (budget.nodes <= 0) break;
    const part = content[i];
    if (part && typeof part === "object" && !Array.isArray(part) && (part as Record<string, unknown>).type === "diff") {
      const diff = part as Record<string, unknown>;
      budget.nodes -= 1;
      const summary: Record<string, unknown> = { type: "diff" };
      if (typeof diff.path === "string") summary.path = truncateString(diff.path, MAX_DETAIL_STRING_CHARS);
      if (typeof diff.oldText === "string") summary.oldBytes = Buffer.byteLength(diff.oldText);
      if (typeof diff.newText === "string") summary.newBytes = Buffer.byteLength(diff.newText);
      out.push(summary);
      continue;
    }
    out.push(boundDisplayValue(part, budget, 0));
  }
  return out;
}

function boundField(field: (typeof FIELDS)[number], value: unknown): unknown {
  switch (field) {
    case "name":
    case "title":
    case "kind":
      return typeof value === "string" ? truncateString(value, MAX_DETAIL_STRING_CHARS) : value;
    case "locations":
      return boundLocations(value);
    case "content":
      return boundContent(value);
    case "rawInput":
    case "rawOutput":
    case "args":
      return boundDisplayValue(value, { nodes: MAX_DETAIL_NODES, text: MAX_DETAIL_TEXT_BUDGET }, 0);
  }
}

/** One turn's tool calls by toolCallId, as their notifications left them. */
export class ToolCallDetails {
  private readonly calls = new Map<string, ToolCallFields>();

  /** A tool_call starts the call afresh; in a tool_call_update a field left out or null keeps its earlier value. */
  record(update: Record<string, any>, isNewCall = false): void {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    const known = isNewCall ? {} : this.calls.get(id) ?? {};
    this.calls.delete(id);
    for (const field of FIELDS) {
      if (update[field] !== undefined && update[field] !== null) {
        known[field] = boundField(field, update[field]);
      }
    }
    this.calls.set(id, known);
    if (this.calls.size > MAX_CALLS) this.calls.delete(this.calls.keys().next().value!);
  }

  /** The call as known so far, with the request's own fields over it. For the card's text, never its policy. */
  merged(toolCall: Record<string, any>): ToolCallFields {
    const known = typeof toolCall.toolCallId === "string" ? this.calls.get(toolCall.toolCallId) : undefined;
    const merged: ToolCallFields = { ...known };
    for (const field of FIELDS) if (toolCall[field] !== undefined && toolCall[field] !== null) merged[field] = toolCall[field];
    return merged;
  }
}
