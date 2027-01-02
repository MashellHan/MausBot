import { isWebLink } from "./paste-link";
import {
  isThreadUuid,
  looksLikeThreadRefUrl,
  parseBotRefUrl,
  parseThreadRefUrl,
  takePwaNotificationTargetFromLocation,
  takeThreadLinkFromLocation,
  threadLinkServer,
  threadRefUrl,
  threadWebRefUrl,
  type PwaNotificationTarget,
  type ThreadRefAddress,
} from "./thread-ref-urls";

export {
  isThreadUuid,
  looksLikeThreadRefUrl,
  parseBotRefUrl,
  parseThreadRefUrl,
  takePwaNotificationTargetFromLocation,
  takeThreadLinkFromLocation,
  threadLinkServer,
  threadRefUrl,
  threadWebRefUrl,
  type PwaNotificationTarget,
  type ThreadRefAddress,
};

export interface ThreadRefCandidate {
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  activeAt?: number;
}

export interface ResolvedThreadRef {
  botId: string;
  botName: string;
  threadId: string;
  title: string;
  ambiguous: boolean;
}

export interface ThreadRefSpan {
  text: string;
  ref?: ResolvedThreadRef;
}

interface TitleGroup {
  lower: string;
  candidates: ThreadRefCandidate[];
  crossBot: boolean;
}

interface CompiledTitleIndex {
  byFirst: Map<string, TitleGroup[]>;
  byThreadId: Map<string, ThreadRefCandidate[]>;
  hasCrossBotAmbiguity: boolean;
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;
const NOT_WORD_START = /[\p{L}\p{N}_#&]/u;

export function threadTokenSpacing(text: string, start: number, end: number): { lead: string; trail: string } {
  return {
    lead: start > 0 && NOT_WORD_START.test(text[start - 1] ?? "") ? " " : "",
    trail: end < text.length && WORD_CHAR.test(text[end] ?? "") ? " " : "",
  };
}

function linkable(title: string): boolean {
  return title.length > 0 && !/^\d+$/.test(title);
}

const compiledTitleIndices = new WeakMap<readonly ThreadRefCandidate[], CompiledTitleIndex>();

function compileTitleIndex(threads: readonly ThreadRefCandidate[]): CompiledTitleIndex {
  const cached = compiledTitleIndices.get(threads);
  if (cached) return cached;
  const groups = new Map<string, TitleGroup>();
  const byThreadId = new Map<string, ThreadRefCandidate[]>();
  const seen = new Set<string>();
  for (const thread of threads) {
    const idList = byThreadId.get(thread.threadId);
    if (idList) idList.push(thread);
    else byThreadId.set(thread.threadId, [thread]);

    const title = thread.title.trim();
    const key = `${thread.botId}/${thread.threadId}`;
    if (!linkable(title) || seen.has(key)) continue;
    seen.add(key);
    const lower = title.toLowerCase();
    const group = groups.get(lower);
    if (group) {
      if (!group.crossBot && group.candidates[0]!.botId !== thread.botId) group.crossBot = true;
      group.candidates.push({ ...thread, title });
    } else {
      groups.set(lower, { lower, candidates: [{ ...thread, title }], crossBot: false });
    }
  }
  const byFirst = new Map<string, TitleGroup[]>();
  let hasCrossBotAmbiguity = false;
  for (const group of groups.values()) {
    if (group.crossBot) hasCrossBotAmbiguity = true;
    const first = group.lower[0]!;
    const bucket = byFirst.get(first);
    if (bucket) bucket.push(group);
    else byFirst.set(first, [group]);
  }
  for (const bucket of byFirst.values()) {
    bucket.sort((a, b) => b.lower.length - a.lower.length);
  }
  const compiled: CompiledTitleIndex = { byFirst, byThreadId, hasCrossBotAmbiguity };
  compiledTitleIndices.set(threads, compiled);
  return compiled;
}

function pick(candidates: ThreadRefCandidate[], currentBotId: string | undefined): ResolvedThreadRef {
  const resolved = (thread: ThreadRefCandidate, ambiguous: boolean): ResolvedThreadRef => ({
    botId: thread.botId, botName: thread.botName, threadId: thread.threadId, title: thread.title, ambiguous,
  });
  if (candidates.length === 1) return resolved(candidates[0], false);
  const own = candidates.filter((thread) => thread.botId === currentBotId);
  if (own.length === 1) return resolved(own[0], false);
  const pool = own.length > 1 ? own : candidates;
  const stamps = pool.map((thread) => thread.activeAt);
  if (stamps.every((stamp) => typeof stamp === "number")) {
    const newest = Math.max(...stamps);
    const latest = pool.filter((thread) => thread.activeAt === newest);
    if (latest.length === 1) return resolved(latest[0], false);
  }
  return resolved(pool[0], true);
}

function matchGroupAt(text: string, start: number, byFirst: Map<string, TitleGroup[]>): { end: number; group: TitleGroup } | null {
  const first = text[start];
  if (!first) return null;
  const bucket = byFirst.get(first.toLowerCase());
  if (!bucket) return null;
  for (const group of bucket) {
    const end = start + group.lower.length;
    if (end > text.length) continue;
    if (text.slice(start, end).toLowerCase() !== group.lower) continue;
    const after = text[end] ?? "";
    if (after && WORD_CHAR.test(after)) continue;
    return { end, group };
  }
  return null;
}

export function resolveThreadRefs(text: string, threads: ThreadRefCandidate[], currentBotId?: string): ThreadRefSpan[] {
  if (!threads.length || !text.includes("#")) return [{ text }];
  const index = compileTitleIndex(threads);
  if (!index.byFirst.size) return [{ text }];
  const spans: ThreadRefSpan[] = [];
  let last = 0;
  let at = text.indexOf("#");
  while (at !== -1) {
    const before = at > 0 ? text[at - 1] : "";
    const start = at + 1;
    let matched: { end: number; ref: ResolvedThreadRef } | null = null;
    if (!before || !NOT_WORD_START.test(before)) {
      const hit = matchGroupAt(text, start, index.byFirst);
      if (hit) matched = { end: hit.end, ref: pick(hit.group.candidates, currentBotId) };
    }
    if (matched) {
      if (at > last) spans.push({ text: text.slice(last, at) });
      spans.push({ text: text.slice(at, matched.end), ref: matched.ref });
      last = matched.end;
      at = text.indexOf("#", matched.end);
    } else {
      at = text.indexOf("#", at + 1);
    }
  }
  if (last < text.length) spans.push({ text: text.slice(last) });
  return spans.length ? spans : [{ text }];
}

/** Whether any `#title` match in `text` spans multiple bots, so its resolution depends on `currentBotId`. */
export function textHasCrossBotThreadRef(text: string, threads: readonly ThreadRefCandidate[]): boolean {
  if (!threads.length || !text.includes("#")) return false;
  const index = compileTitleIndex(threads);
  if (!index.hasCrossBotAmbiguity) return false;
  let at = text.indexOf("#");
  while (at !== -1) {
    const before = at > 0 ? text[at - 1] : "";
    if (!before || !NOT_WORD_START.test(before)) {
      const hit = matchGroupAt(text, at + 1, index.byFirst);
      if (hit) {
        if (hit.group.crossBot) return true;
        at = text.indexOf("#", hit.end);
        continue;
      }
    }
    at = text.indexOf("#", at + 1);
  }
  return false;
}

const PLACED_KEY = /^(cloud|s[0-9a-f]{8}):(?=.)/;

export function resolveChatLink(threads: ThreadRefCandidate[], href: string, origin?: string) {
  const chatId = /^\/chat\/([\w-]+)$/.exec(href)?.[1];
  if (!chatId) return null;
  const key = PLACED_KEY.exec(origin ?? "")?.[1] ?? null;
  const targetId = key ? `${key}:${chatId}` : chatId;
  const matches = threads.filter((thread) => thread.threadId === targetId);
  return matches.length === 1 ? matches[0] : null;
}

export function resolveThreadRefAddress(
  threads: ThreadRefCandidate[],
  address: ThreadRefAddress,
  currentBotId?: string,
): ResolvedThreadRef | null {
  if (!threads.length) return null;
  const candidates = compileTitleIndex(threads).byThreadId.get(address.threadId);
  if (!candidates?.length) return null;
  const pinned = address.botId ? candidates.filter((thread) => thread.botId === address.botId) : [];
  if (pinned.length === 1) return { ...pinned[0], title: pinned[0].title.trim(), ambiguous: false };
  if (pinned.length > 1) return pick(pinned, currentBotId);
  // A pinned owner missing from the visible threads is a dead reference; never fall through to another bot's thread.
  if (address.botId) return null;
  return pick(candidates, currentBotId);
}

const escapeThreadLabel = (title: string): string =>
  title.replace(/[[\]\\]/g, "\\$&");
const unescapeThreadLabel = (label: string): string => label.replace(/\\(.)/g, "$1");

export function threadRefMarkdown(ref: ResolvedThreadRef): string {
  return "[" + escapeThreadLabel(ref.title) + "](" + threadRefUrl(ref) + ")";
}

interface MarkdownLinkSpan {
  raw: string;
  link?: { label: string; destination: string; address: ThreadRefAddress | null };
  code?: boolean;
}

const MARKDOWN_LINK_LABEL = /\[((?:\\.|[^\\\]])*)\]\(/y;
const INLINE_LINK_SPACE = " \t\n\r";

/** The CommonMark inline-link tail after "[label](", or null when no complete link closes here. */
function inlineLinkTail(rest: string, from: number): { tail: number; destination: string } | null {
  let at = from;
  while (at < rest.length && INLINE_LINK_SPACE.includes(rest.charAt(at))) at += 1;
  const destStart = at;
  let destination = "";
  if (rest.charAt(at) === "<") {
    const close = rest.indexOf(">", at + 1);
    if (close === -1) return null;
    destination = rest.slice(at + 1, close);
    at = close + 1;
  } else {
    let depth = 0;
    while (at < rest.length) {
      const ch = rest.charAt(at);
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        if (depth === 0) break;
        depth -= 1;
      } else if (INLINE_LINK_SPACE.includes(ch)) break;
      at += 1;
    }
    if (depth !== 0) return null;
    destination = rest.slice(destStart, at);
  }
  while (at < rest.length && INLINE_LINK_SPACE.includes(rest.charAt(at))) at += 1;
  const titleQuote = rest.charAt(at);
  if (titleQuote === '"' || titleQuote === "'") {
    const close = rest.indexOf(titleQuote, at + 1);
    if (close === -1) return null;
    at = close + 1;
  } else if (titleQuote === "(") {
    let depth = 1;
    at += 1;
    while (at < rest.length && depth > 0) {
      const ch = rest.charAt(at);
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      at += 1;
    }
    if (depth !== 0) return null;
  }
  while (at < rest.length && INLINE_LINK_SPACE.includes(rest.charAt(at))) at += 1;
  if (rest.charAt(at) !== ")") return null;
  return { tail: at + 1 - from, destination };
}

function splitThreadLinkMarkdown(text: string): MarkdownLinkSpan[] {
  if (!text.includes("](") && !text.includes("`")) return [{ raw: text }];
  const spans: MarkdownLinkSpan[] = [];
  let plain = "";
  const flush = () => {
    if (plain) spans.push({ raw: plain });
    plain = "";
  };
  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const guarded = (end: number) => {
      flush();
      spans.push({ raw: text.slice(at, end), code: true });
      at = end;
    };
    if (rest.startsWith("```")) {
      const close = rest.indexOf("```", 3);
      guarded(close === -1 ? text.length : at + close + 3);
      continue;
    }
    const ticks = /^`+/.exec(rest)?.[0];
    if (ticks) {
      const close = rest.indexOf(ticks, ticks.length);
      // A backtick run with no closing run is literal text, so a link after it still reads as a link.
      if (close === -1) {
        plain += ticks;
        at += ticks.length;
      } else {
        guarded(at + close + ticks.length);
      }
      continue;
    }
    MARKDOWN_LINK_LABEL.lastIndex = 0;
    const open = MARKDOWN_LINK_LABEL.exec(rest);
    const tail = open && inlineLinkTail(rest, open[0].length);
    if (open && tail) {
      flush();
      const raw = rest.slice(0, open[0].length + tail.tail);
      spans.push({ raw, link: { label: open[1], destination: tail.destination, address: parseThreadRefUrl(tail.destination) } });
      at += raw.length;
      continue;
    }
    plain += text[at];
    at += 1;
  }
  flush();
  return spans.length ? spans : [{ raw: text }];
}


export function serializeThreadRefs(text: string, threads: ThreadRefCandidate[], currentBotId?: string): string {
  if (!threads.length || !compileTitleIndex(threads).byFirst.size) return text;
  return splitThreadLinkMarkdown(text)
    .map((span) => (span.link || span.code) ? span.raw : resolveThreadRefs(span.raw, threads, currentBotId)
      .map((run) => run.ref ? threadRefMarkdown(run.ref) : run.text)
      .join(""))
    .join("");
}

export interface ThreadRefDisplaySpan {
  text: string;
  ref?: ResolvedThreadRef;
  /** Security: only ever an http or https address, so a pasted `javascript:` link stays text. */
  href?: string;
}

export function splitThreadRefsForDisplay(text: string, threads: ThreadRefCandidate[], currentBotId?: string): ThreadRefDisplaySpan[] {
  const spans: ThreadRefDisplaySpan[] = [];
  for (const span of splitThreadLinkMarkdown(text)) {
    if (span.link) {
      const { label, destination, address } = span.link;
      const ref = address ? resolveThreadRefAddress(threads, address, currentBotId) : null;
      if (ref) spans.push({ text: unescapeThreadLabel(label), ref });
      else if (!address && label.trim() && isWebLink(destination)) spans.push({ text: unescapeThreadLabel(label), href: destination });
      else spans.push({ text: span.raw });
    } else if (span.code) {
      spans.push({ text: span.raw });
    } else {
      spans.push(...resolveThreadRefs(span.raw, threads, currentBotId));
    }
  }
  return spans.length ? spans : [{ text }];
}

export function threadTokenFromPaste(
  pasted: string,
  threads: ThreadRefCandidate[],
  currentBotId?: string,
): { token: string; ref: ResolvedThreadRef } | null {
  const trimmed = pasted.trim();
  if (!trimmed) return null;
  const wrapped = /^\[((?:\\.|[^\\\]])*)\]\((openmausbot:\/\/thread\/[^()\s]*)\)$/.exec(trimmed);
  const address = wrapped
    ? parseThreadRefUrl(wrapped[2])
    : parseThreadRefUrl(trimmed) ?? (isThreadUuid(trimmed) ? { threadId: trimmed } : null);
  if (!address) return null;
  const ref = resolveThreadRefAddress(threads, address, currentBotId);
  if (!ref) return null;
  const title = ref.title.trim();
  const token = linkable(title) && !title.startsWith("#") ? `#${title}` : threadRefMarkdown(ref);
  return { token, ref };
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

const OPAQUE = new Set(["link", "linkReference", "image", "imageReference", "definition", "html", "mention"]);

export const THREAD_REF_NODE = "threadRef";

function linkNode(text: string, ref: ResolvedThreadRef): MdNode {
  return {
    type: THREAD_REF_NODE,
    data: {
      hName: "span",
      hProperties: {
        "data-thread-bot": ref.botId,
        "data-thread-bot-name": ref.botName,
        "data-thread-id": ref.threadId,
        "data-thread-title": ref.title,
        "data-thread-ambiguous": ref.ambiguous ? "true" : "false",
      },
    },
    children: [{ type: "text", value: text }],
  };
}

export function remarkThreadRefs(threads: ThreadRefCandidate[], currentBotId?: string) {
  return () => (tree: MdNode) => {
    if (!threads.length) return;
    const visit = (node: MdNode) => {
      if (!node.children || OPAQUE.has(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || typeof child.value !== "string") {
          visit(child);
          return [child];
        }
        const spans = resolveThreadRefs(child.value, threads, currentBotId);
        if (!spans.some((span) => span.ref)) return [child];
        return spans.map((span) => (span.ref ? linkNode(span.text, span.ref) : { type: "text", value: span.text }));
      });
    };
    visit(tree);
  };
}
