// Strips leaked internal <thought>/<thinking> monologue blocks from visible assistant text and
// splits streamed chunks so internal monologue routes to reasoning instead of chat replies.

export interface ThoughtStreamOutput {
  assistant: string;
  reasoning: string;
}

const THOUGHT_OPEN_TAGS = ["<thought", "<thinking"] as const;
const THOUGHT_CLOSE_TAGS: Record<"thought" | "thinking", string> = {
  thought: "</thought",
  thinking: "</thinking",
};

const OPEN_TAG_RE = /^<\s*(thought|thinking)\b[^>]*>/i;
const MARKER_HINT_RE = /<\s*\/?\s*(?:thought|thinking)\b/i;

function advanceFence(line: string, currentFence: { char: "`" | "~"; len: number } | null): { char: "`" | "~"; len: number } | null {
  const indent = line.match(/^\s{0,3}/)?.[0].length ?? 0;
  const ch = line[indent];
  if (ch !== "`" && ch !== "~") return currentFence;
  let len = 0;
  while (line[indent + len] === ch) len++;
  if (len < 3) return currentFence;
  if (!currentFence) {
    // Backtick fences cannot contain backticks in the info string per CommonMark.
    if (ch === "`" && line.slice(indent + len).includes("`")) return currentFence;
    return { char: ch, len };
  }
  if (ch === currentFence.char && len >= currentFence.len && /^\s*$/.test(line.slice(indent + len))) {
    return null;
  }
  return currentFence;
}

/** Counts consecutive backticks starting at `index`. */
function countBackticks(text: string, index: number): number {
  let count = 0;
  while (text[index + count] === "`") count++;
  return count;
}

/** Finds matching closing tag `</name>` respecting whitespace, returns bounds if closed. */
function findClosingThoughtTag(text: string, from: number, tag: "thought" | "thinking"): { contentEnd: number; tagEnd: number } | null {
  const needle = `</${tag}`;
  let idx = from;
  while (idx < text.length) {
    const lt = text.indexOf("<", idx);
    if (lt === -1) return null;
    const candidate = text.slice(lt, lt + needle.length);
    if (candidate.toLowerCase() === needle) {
      let cursor = lt + needle.length;
      while (cursor < text.length && /\s/.test(text[cursor]!)) cursor++;
      if (text[cursor] === ">") {
        return { contentEnd: lt, tagEnd: cursor + 1 };
      }
    }
    idx = lt + 1;
  }
  return null;
}

/** Trailing partial tag prefix length (e.g. `<`, `<t`, `<tho`, `</`, `</thou`) when streaming. */
function trailingPartialTagLength(text: string, candidates: readonly string[]): number {
  const lastLt = text.lastIndexOf("<");
  if (lastLt === -1) return 0;
  const tail = text.slice(lastLt);
  if (tail.includes(">") || tail.includes("\n")) return 0;
  const compact = tail.toLowerCase().replace(/^<\s+/, "<").replace(/^<\/\s+/, "</");
  for (const candidate of candidates) {
    if (candidate.startsWith(compact) || compact.startsWith(candidate)) {
      return tail.length;
    }
  }
  return 0;
}

function cleanStrippedBoundary(before: string, after: string): { before: string; after: string } {
  if (!before) {
    return { before, after: after.replace(/^[ \t]*(?:\r?\n[ \t]*)+|^[ \t]+/, "") };
  }
  if (!after) {
    return { before: before.replace(/[ \t]+$/, ""), after };
  }
  const trailingSpaceMatch = before.match(/[ \t]+$/);
  const leadingNewlines = after.match(/^(?:[ \t]*\r?\n)+/);
  if (leadingNewlines) {
    const trimmedBefore = before.replace(/[ \t]+$/, "");
    const beforeEndsWithNewlines = trimmedBefore.match(/(?:\r?\n)+$/)?.[0].length ?? 0;
    const keepNewlines = beforeEndsWithNewlines === 0 ? "\n\n" : beforeEndsWithNewlines === 1 ? "\n" : "";
    const trimmedAfter = after.replace(/^(?:[ \t]*\r?\n)+[ \t]*/, "");
    return { before: trimmedBefore + (trimmedAfter ? keepNewlines : ""), after: trimmedAfter };
  }
  if (trailingSpaceMatch) {
    return { before, after: after.replace(/^[ \t]+/, "") };
  }
  return { before, after };
}

/**
 * Removes `<thought>...</thought>` and `<thinking>...</thinking>` blocks (and unclosed trailing
 * blocks) outside markdown code spans and fenced code blocks.
 */
export function stripThoughtTags(
  text: string | null | undefined,
  options?: { streaming?: boolean },
): string {
  if (!text || typeof text !== "string") return "";
  const streaming = options?.streaming === true;
  if (!streaming && !MARKER_HINT_RE.test(text)) return text;

  let out = "";
  let i = 0;
  let lineStart = true;
  let fence: { char: "`" | "~"; len: number } | null = null;
  let inlineTicks = 0;

  while (i < text.length) {
    if (lineStart) {
      const nl = text.indexOf("\n", i);
      const lineEnd = nl === -1 ? text.length : nl;
      const line = text.slice(i, lineEnd);
      const nextFence = advanceFence(line, fence);
      if (nextFence !== fence) {
        fence = nextFence;
        out += line + (nl === -1 ? "" : "\n");
        i = nl === -1 ? text.length : nl + 1;
        lineStart = nl !== -1;
        inlineTicks = 0;
        continue;
      }
      if (fence) {
        out += line + (nl === -1 ? "" : "\n");
        i = nl === -1 ? text.length : nl + 1;
        lineStart = nl !== -1;
        continue;
      }
      lineStart = false;
    }

    const ch = text[i]!;
    if (ch === "\n") {
      out += ch;
      i++;
      lineStart = true;
      continue;
    }

    if (ch === "`") {
      const len = countBackticks(text, i);
      if (inlineTicks === 0) inlineTicks = len;
      else if (inlineTicks === len) inlineTicks = 0;
      out += text.slice(i, i + len);
      i += len;
      continue;
    }

    if (inlineTicks === 0 && ch === "<") {
      const openMatch = OPEN_TAG_RE.exec(text.slice(i));
      if (openMatch) {
        const tag = openMatch[1]!.toLowerCase() as "thought" | "thinking";
        const bodyStart = i + openMatch[0].length;
        const closed = findClosingThoughtTag(text, bodyStart, tag);
        if (!closed) {
          // Unclosed trailing <thought>/<thinking> block is stripped completely.
          out = out.replace(/[ \t\r\n]+$/, "");
          return out.trim() ? out : "";
        }
        const remaining = text.slice(closed.tagEnd);
        const cleaned = cleanStrippedBoundary(out, remaining);
        out = cleaned.before;
        text = text.slice(0, closed.tagEnd) + cleaned.after;
        i = closed.tagEnd;
        lineStart = out.length === 0 || out.endsWith("\n");
        continue;
      }
    }

    out += ch;
    i++;
  }

  if (streaming && inlineTicks === 0 && !fence) {
    const hold = trailingPartialTagLength(out, [...THOUGHT_OPEN_TAGS, "</thought", "</thinking"]);
    if (hold > 0) out = out.slice(0, out.length - hold);
  }
  return out;
}

/** Returns true when `text` has a `<thought>`/`<thinking>` marker and leaves nothing visible after stripping. */
export function isPureThoughtMessage(text: string | null | undefined): boolean {
  if (!text || typeof text !== "string" || !MARKER_HINT_RE.test(text)) return false;
  return stripThoughtTags(text).trim().length === 0;
}

/**
 * Stateful streaming parser that separates `<thought>` / `<thinking>` spans across arbitrary chunk
 * boundaries into `reasoning` while emitting visible prose (and code-fenced `<thought>` examples)
 * into `assistant`.
 */
export class ThoughtTagStreamParser {
  private mode: "assistant" | "thought" = "assistant";
  private activeTag: "thought" | "thinking" | null = null;
  private hold = "";
  private linePrefix = "";
  private fence: { char: "`" | "~"; len: number } | null = null;
  private inlineTicks = 0;
  private hasEmittedAssistant = false;
  private trimLeadingAssistantWhitespace = false;
  private suppressedSpace = false;

  resetForNextMessage(): void {
    this.hold = "";
    this.mode = "assistant";
    this.activeTag = null;
    this.linePrefix = "";
    this.fence = null;
    this.inlineTicks = 0;
    this.hasEmittedAssistant = false;
    this.trimLeadingAssistantWhitespace = false;
    this.suppressedSpace = false;
  }

  push(chunk: string): ThoughtStreamOutput {
    if (!chunk) return { assistant: "", reasoning: "" };
    let assistant = "";
    let reasoning = "";
    const data = this.hold + chunk;
    this.hold = "";
    let pos = 0;

    const emitAssistant = (segment: string) => {
      if (!segment) return;
      let text = segment;
      if (!this.hasEmittedAssistant) {
        const stripped = text.replace(/^[ \t\r\n]+/, "");
        if (!stripped) return;
        text = stripped;
        this.hasEmittedAssistant = true;
        this.trimLeadingAssistantWhitespace = false;
        this.suppressedSpace = false;
      } else if (this.trimLeadingAssistantWhitespace) {
        const stripped = text.replace(/^[ \t]+/, "");
        if (stripped !== text) this.suppressedSpace = true;
        if (!stripped) return;
        const prevEndsWhitespace = !this.linePrefix || /\s$/.test(this.linePrefix);
        if (this.suppressedSpace && !prevEndsWhitespace && !/^[\r\n]/.test(stripped)) {
          text = " " + stripped;
        } else {
          text = stripped;
        }
        this.trimLeadingAssistantWhitespace = false;
        this.suppressedSpace = false;
      }
      assistant += text;
      // Track linePrefix & markdown fence state over emitted assistant text cleanly.
      const combined = this.linePrefix + text;
      const lastNl = combined.lastIndexOf("\n");
      if (lastNl === -1) {
        this.linePrefix = combined;
      } else {
        let cursor = 0;
        let nl = combined.indexOf("\n", cursor);
        while (nl !== -1) {
          const nextFence = advanceFence(combined.slice(cursor, nl), this.fence);
          if (nextFence !== this.fence) {
            this.fence = nextFence;
            this.inlineTicks = 0;
          }
          cursor = nl + 1;
          nl = combined.indexOf("\n", cursor);
        }
        this.linePrefix = combined.slice(cursor);
      }
    };

    while (pos < data.length) {
      if (this.mode === "thought") {
        const tag = this.activeTag!;
        const lt = data.indexOf("<", pos);
        if (lt === -1) {
          reasoning += data.slice(pos);
          pos = data.length;
          break;
        }
        reasoning += data.slice(pos, lt);
        const rest = data.slice(lt);
        const closeRe = new RegExp(`^<\\/\\s*${tag}\\s*>`, "i");
        const closeMatch = closeRe.exec(rest);
        if (closeMatch) {
          this.mode = "assistant";
          this.activeTag = null;
          this.trimLeadingAssistantWhitespace = true;
          pos = lt + closeMatch[0].length;
          continue;
        }
        const closePartial = trailingPartialTagLength(rest, [THOUGHT_CLOSE_TAGS[tag]]);
        if (closePartial === rest.length) {
          this.hold = rest;
          break;
        }
        reasoning += data[lt];
        pos = lt + 1;
        continue;
      }

      // mode === "assistant"
      const ch = data[pos]!;
      if (ch === "\n") {
        // Check fence transition on the line ending here before emitting.
        const currentFenceNow = advanceFence(this.linePrefix, this.fence);
        if (currentFenceNow !== this.fence) {
          this.inlineTicks = 0;
        }
        emitAssistant("\n");
        pos++;
        continue;
      }

      // Compute effective fence for the current line (whether this line opens/closes a fence).
      const pendingFence = advanceFence(this.linePrefix, this.fence);
      if (pendingFence) {
        const nl = data.indexOf("\n", pos);
        const end = nl === -1 ? data.length : nl + 1;
        emitAssistant(data.slice(pos, end));
        pos = end;
        continue;
      }

      if (ch === "`") {
        let end = pos;
        while (end < data.length && data[end] === "`") end++;
        if (end === data.length && data.length - pos <= 4) {
          this.hold = data.slice(pos);
          break;
        }
        const len = end - pos;
        // Wait for closing/newline if a line begins with 3+ backticks so `<thought>` on the first code line sees the fence.
        const atFenceStart = this.inlineTicks === 0 && len >= 3 && /^\s{0,3}$/.test(this.linePrefix);
        if (atFenceStart) {
          const rest = data.slice(pos);
          const nl = rest.indexOf("\n");
          if (nl === -1) {
            this.hold = rest;
            break;
          }
          const infoString = data.slice(end, pos + nl);
          // Opening a fenced code block must not leave `inlineTicks` set after the fence closes.
          if (!infoString.includes("`")) {
            emitAssistant(data.slice(pos, end));
            pos = end;
            continue;
          }
        }
        if (this.inlineTicks === 0) this.inlineTicks = len;
        else if (this.inlineTicks === len) this.inlineTicks = 0;
        emitAssistant(data.slice(pos, end));
        pos = end;
        continue;
      }

      if (this.inlineTicks === 0 && ch === "~" && /^\s{0,3}$/.test(this.linePrefix)) {
        const rest = data.slice(pos);
        if (!rest.includes("\n") && /^~+$/.test(rest)) {
          this.hold = rest;
          break;
        }
      }

      if (this.inlineTicks === 0 && ch === "<") {
        const rest = data.slice(pos);
        const openMatch = OPEN_TAG_RE.exec(rest);
        if (openMatch) {
          const afterName = openMatch[1]!.toLowerCase() as "thought" | "thinking";
          this.mode = "thought";
          this.activeTag = afterName;
          pos += openMatch[0].length;
          continue;
        }
        if (!rest.includes(">") && !rest.includes("\n")) {
          const partialLen = trailingPartialTagLength(rest, THOUGHT_OPEN_TAGS);
          if (partialLen === rest.length || (/^<\s*(?:thought|thinking)(?:\s+[^>]*)?$/i.test(rest) && rest.length < 128)) {
            this.hold = rest;
            break;
          }
        }
      }

      // Fast-forward up to the next interesting character (`<`, `` ` ``, `\n`).
      let next = pos + 1;
      while (next < data.length) {
        const c = data[next]!;
        if (c === "<" || c === "`" || c === "\n") break;
        next++;
      }
      emitAssistant(data.slice(pos, next));
      pos = next;
    }

    return { assistant, reasoning };
  }

  flush(): ThoughtStreamOutput {
    const held = this.hold;
    this.hold = "";
    if (this.mode === "thought") {
      this.mode = "assistant";
      this.activeTag = null;
      return { assistant: "", reasoning: held };
    }
    if (!held) return { assistant: "", reasoning: "" };
    if ((this.trimLeadingAssistantWhitespace || !this.hasEmittedAssistant) && !held.trim()) {
      return { assistant: "", reasoning: "" };
    }
    this.hasEmittedAssistant = true;
    this.trimLeadingAssistantWhitespace = false;
    return { assistant: held, reasoning: "" };
  }
}
