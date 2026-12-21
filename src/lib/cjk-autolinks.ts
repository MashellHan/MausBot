type MdPos = { start?: { offset?: number }; end?: { offset?: number } };
type MdNode = { type: string; value?: string; url?: string; title?: string | null; children?: MdNode[]; position?: MdPos };

const SKIP = new Set(["linkReference", "definition", "code", "inlineCode", "html", "math", "inlineMath", "image", "imageReference"]);
const CJK_OR_FULLWIDTH_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF\u2014\u2018\u2019\u201C\u201D\u2026]/u;
const BARE_URL_RE = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
const TRAILING_ASCII_PUNCT = /[.,:;!?*_'~]/;
const ATTACHED_PREFIX_CHAR = /[A-Za-z0-9_./@-]/;

function isValidBareUrl(raw: string): string | null {
  const href = /^www\./i.test(raw) ? `http://${raw}` : raw;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname;
  if (!host || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  if (host !== "localhost" && !host.includes(".") && !host.startsWith("[")) return null;
  return href;
}

function trimTrailingAscii(candidate: string): string {
  let end = candidate.length;
  while (end > 0) {
    const ch = candidate[end - 1]!;
    if (TRAILING_ASCII_PUNCT.test(ch)) { end -= 1; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      let opens = 0, closes = 0;
      for (let i = 0; i < end; i += 1) {
        if (candidate[i] === open) opens += 1;
        else if (candidate[i] === ch) closes += 1;
      }
      if (closes > opens) { end -= 1; continue; }
    }
    break;
  }
  return candidate.slice(0, end);
}

function splitBareUrlsInText(text: string): MdNode[] {
  const out: MdNode[] = [];
  let cursor = 0;
  BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const start = match.index;
    if (start > 0 && ATTACHED_PREFIX_CHAR.test(text[start - 1]!)) {
      BARE_URL_RE.lastIndex = start + 1;
      continue;
    }
    const raw = match[0];
    const cut = raw.search(CJK_OR_FULLWIDTH_RE);
    const cleaned = trimTrailingAscii(cut >= 0 ? raw.slice(0, cut) : raw);
    const href = cleaned ? isValidBareUrl(cleaned) : null;
    if (!href) {
      BARE_URL_RE.lastIndex = start + (cut > 0 ? cut : 1);
      continue;
    }
    if (start > cursor) out.push({ type: "text", value: text.slice(cursor, start) });
    out.push({ type: "link", url: href, children: [{ type: "text", value: cleaned }] });
    cursor = start + cleaned.length;
    BARE_URL_RE.lastIndex = cursor;
  }
  if (cursor < text.length) out.push({ type: "text", value: text.slice(cursor) });
  return out;
}

function isGfmAutolinkLiteral(node: MdNode): string | null {
  if (node.type !== "link" || node.title != null || typeof node.url !== "string" || node.children?.length !== 1) return null;
  const child = node.children[0]!;
  if (child.type !== "text" || typeof child.value !== "string" || !/^(?:https?:\/\/|www\.)/i.test(child.value)) return null;
  if (node.url !== (/^www\./i.test(child.value) ? `http://${child.value}` : child.value)) return null;
  // GFM autolink literals have no `[...](...)` or `<...>` wrapper, so link and text offsets match.
  const ls = node.position?.start?.offset, le = node.position?.end?.offset;
  const ts = child.position?.start?.offset, te = child.position?.end?.offset;
  if (typeof ls === "number" && typeof le === "number" && typeof ts === "number" && typeof te === "number" && (ls !== ts || le !== te)) {
    return null;
  }
  return child.value;
}

/** Splits GFM autolink literals at CJK and full-width punctuation boundaries and re-scans trailing bare URLs. */
export function remarkCjkAutolinks() {
  return (tree: MdNode) => {
    const visit = (node: MdNode) => {
      if (!node.children) return;
      node.children = node.children.flatMap((child): MdNode[] => {
        if (SKIP.has(child.type)) return [child];
        if (child.type === "link") {
          const literal = isGfmAutolinkLiteral(child);
          if (!literal || !CJK_OR_FULLWIDTH_RE.test(literal)) return [child];
          const split = splitBareUrlsInText(literal);
          return split.length ? split : [child];
        }
        if (child.type === "text" && typeof child.value === "string") {
          if (/(?:https?:\/\/|www\.)/i.test(child.value) && CJK_OR_FULLWIDTH_RE.test(child.value)) {
            const split = splitBareUrlsInText(child.value);
            if (split.some((part) => part.type === "link")) return split;
          }
          return [child];
        }
        visit(child);
        return [child];
      });
    };
    visit(tree);
  };
}
