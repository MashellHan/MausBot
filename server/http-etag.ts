// RFC 9110 §13.1.2 / §8.8.3.2 weak comparison for If-None-Match.
const QUOTED_ETAG = /^"[^"]*"$/;
const stripWeak = (tag: string): string | null => {
  const v = tag.startsWith("W/") ? tag.slice(2) : tag;
  return QUOTED_ETAG.test(v) ? v : null;
};

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const target = header ? stripWeak(etag.trim()) : null;
  if (!header || !target) return false;
  const combined = Array.isArray(header) ? header.join(",") : header;
  if (combined.trim() === "*") return true;
  for (let i = 0, start = 0, inQuotes = false; i <= combined.length; i++) {
    const ch = combined[i];
    if (ch === "\"") inQuotes = !inQuotes;
    else if (i === combined.length || (ch === "," && !inQuotes)) {
      const item = combined.slice(start, i).trim();
      start = i + 1;
      if (item === "*" || (item && stripWeak(item) === target)) return true;
    }
  }
  return false;
}
