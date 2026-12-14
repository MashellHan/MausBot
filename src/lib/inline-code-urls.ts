type MdNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
};

const SKIP = new Set([
  "link",
  "linkReference",
  "definition",
  "code",
  "html",
  "math",
  "inlineMath",
  "image",
  "imageReference",
]);

const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const IPV6 = /^\[[0-9a-fA-F:]+\]$/;
const DISALLOWED_CHARS = /[\s<>"{}|\\^`\u2026]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isClickableHostname(hostname: string, hasPort: boolean): boolean {
  if (!hostname || hostname.startsWith(".") || hostname.endsWith(".") || hostname.includes("..")) {
    return false;
  }
  if (hostname === "localhost" || IPV4.test(hostname) || IPV6.test(hostname)) return true;
  if (!hostname.includes(".")) return hasPort && DNS_LABEL.test(hostname);
  const labels = hostname.split(".");
  const tld = labels.at(-1) ?? "";
  if (!/^(?:[a-zA-Z]{2,}|xn--[a-zA-Z0-9-]{2,})$/.test(tld)) return false;
  return labels.every((label) => DNS_LABEL.test(label));
}

/** Returns a clickable http(s) URL when an inline code span holds only a single valid web URL. */
export function parseInlineCodeHttpUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || !/^https?:\/\//i.test(value) || DISALLOWED_CHARS.test(value) || hasControlChar(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isClickableHostname(parsed.hostname, parsed.port.length > 0)) return null;
  return value;
}

/** Turns bare http(s) URLs written inside inline backticks into clickable links while preserving the code chip. */
export function remarkInlineCodeUrls() {
  return (tree: MdNode) => {
    const visit = (node: MdNode) => {
      if (!node.children) return;
      node.children = node.children.map((child): MdNode => {
        if (SKIP.has(child.type)) return child;
        if (child.type === "inlineCode") {
          const url = parseInlineCodeHttpUrl(child.value ?? "");
          return url ? { type: "link", url, children: [child] } : child;
        }
        visit(child);
        return child;
      });
    };
    visit(tree);
  };
}
