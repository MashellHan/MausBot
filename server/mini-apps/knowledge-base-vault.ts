import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { MINI_APPS_OWNER, ensureMiniApps, type MiniAppActor } from "./registry.ts";
import { appFailure } from "./validation.ts";

const IGNORED_DIRS = new Set([".git", ".obsidian", ".trash", ".kb", "node_modules", "__pycache__"]);
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const MAX_DOCS = 2000;
const ALLOWED_SLUGS = new Set(["knowledge-base"]);

export interface KnowledgeBaseDoc {
  id: string;
  slug: string;
  title: string;
  folder: string;
  tags: string[];
  wikilinks: string[];
  author: string;
  source: string;
  summary: string;
  content: string;
  pinned: number;
  word_count: number;
  created_at: string;
  updated_at: string;
  file_path: string;
}

export interface KnowledgeBaseMeta {
  key: "vault";
  vault_label: string;
  doc_count: number;
  folder_count: number;
  tag_count: number;
  link_count: number;
  synced_at: string;
  last_sync_summary: string;
}

export interface KnowledgeBaseSnapshot {
  docs: KnowledgeBaseDoc[];
  meta: KnowledgeBaseMeta;
}

export interface KnowledgeBaseWriteInput {
  filePath: string;
  title?: string;
  folder?: string;
  tags?: string[];
  author?: string;
  source?: string;
  summary?: string;
  pinned?: number | boolean;
  content: string;
}

function parseScalarValue(raw: string): string | boolean {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  return trimmed;
}

export function parseFrontmatter(markdown: string): { meta: Record<string, string | boolean | string[]>; body: string } {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { meta: {}, body: normalized };
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return { meta: {}, body: normalized };
  const header = normalized.slice(4, end);
  const body = normalized.slice(end + 4).replace(/^\n+/, "");
  const meta: Record<string, string | boolean | string[]> = {};
  let activeListKey: string | null = null;

  for (const line of header.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem && activeListKey) {
      const current = meta[activeListKey];
      const list = Array.isArray(current) ? current : [];
      list.push(String(parseScalarValue(listItem[1]!)));
      meta[activeListKey] = list;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) {
      activeListKey = null;
      continue;
    }
    const key = kv[1]!.trim();
    const rawVal = kv[2]!.trim();
    if (!rawVal) {
      meta[key] = [];
      activeListKey = key;
      continue;
    }
    activeListKey = null;
    if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      meta[key] = rawVal
        .slice(1, -1)
        .split(",")
        .map((part) => String(parseScalarValue(part)).replace(/^#/, "").trim())
        .filter(Boolean);
    } else {
      meta[key] = parseScalarValue(rawVal);
    }
  }
  return { meta, body };
}

function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(clean);
    }
  }
  return out;
}

function extractWikilinks(markdown: string): string[] {
  const links: string[] = [];
  const re = /\[\[([^[\]|#]+)(?:#[^[\]|]+)?(?:\|[^[\]]+)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    if (match[1]) links.push(match[1].trim());
  }
  return uniqueStrings(links);
}

function extractTags(markdown: string, frontmatterTags: unknown): string[] {
  const tags: string[] = [];
  if (Array.isArray(frontmatterTags)) {
    tags.push(...frontmatterTags.map((t) => String(t).replace(/^#/, "")));
  } else if (typeof frontmatterTags === "string" && frontmatterTags.trim()) {
    tags.push(...frontmatterTags.split(/[,，\s]+/).map((t) => t.replace(/^#/, "")));
  }
  const stripped = markdown.replace(/```[\s\S]*?```/g, "");
  const re = /(?:^|[\s(（])#([A-Za-z0-9_\-/\u4e00-\u9fff]{1,40})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    if (match[1]) tags.push(match[1]);
  }
  return uniqueStrings(tags);
}

function countWords(markdown: string): number {
  const text = markdown.trim();
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_]+/g) ?? []).length;
  return cjk + latin;
}

function inferTitle(body: string, slug: string): string {
  const match = /^#\s+(.+)$/m.exec(body);
  return match?.[1] ? match[1].trim() : slug;
}

function inferSummary(body: string): string {
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("---") || line.startsWith("```") || line.startsWith("|")) continue;
    const cleaned = line.replace(/^>\s?/, "").replace(/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, "").trim();
    if (cleaned.length >= 8) return cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
  }
  return "";
}

function formatTimestamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

function normalizeRelativeMdPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!normalized || normalized.includes("\0") || normalized.length > 300) {
    throw appFailure(400, "Invalid knowledge-base document path.", "invalid_vault_path");
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    throw appFailure(400, "Knowledge-base document path cannot traverse parent or hidden directories.", "invalid_vault_path");
  }
  if (!normalized.toLowerCase().endsWith(".md")) {
    throw appFailure(400, "Knowledge-base documents must end with .md.", "invalid_vault_path");
  }
  return normalized;
}

function resolveContainedPath(vaultRoot: string, relPath: string): string {
  mkdirSync(vaultRoot, { recursive: true });
  const realRoot = realpathSync(vaultRoot);
  const full = resolve(realRoot, relPath);
  if (full !== realRoot && !full.startsWith(`${realRoot}${sep}`)) {
    throw appFailure(403, "Path escapes the knowledge-base vault.", "vault_path_escape");
  }
  let ancestor = dirname(full);
  while (ancestor !== realRoot && !existsSync(ancestor)) {
    const next = dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync(ancestor);
    if (realAncestor !== realRoot && !realAncestor.startsWith(`${realRoot}${sep}`)) {
      throw appFailure(403, "Path symlink escapes the knowledge-base vault.", "vault_path_escape");
    }
  }
  return full;
}

function walkMarkdownFiles(rootDir: string, currentDir = rootDir, acc: string[] = []): string[] {
  if (!existsSync(currentDir)) return acc;
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (acc.length >= MAX_DOCS) break;
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(rootDir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      acc.push(full);
    }
  }
  return acc;
}

function serializeFrontmatter(fields: Record<string, string | number | string[] | undefined>): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      lines.push(`${key}: [${value.map((item) => JSON.stringify(item)).join(", ")}]`);
    } else if (typeof value === "number") {
      lines.push(`${key}: ${value}`);
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  lines.push("---", "");
  return lines.join("\n");
}

function assertKnowledgeBaseApp(db: DatabaseSync, actor: MiniAppActor, appId: string): void {
  actor.assertActive();
  if (actor.botId) {
    throw appFailure(403, "Only the local workspace owner can access the knowledge-base vault.", "vault_owner_only");
  }
  const row = db.prepare("SELECT slug, status FROM mini_apps WHERE owner_id = ? AND id = ?").get(MINI_APPS_OWNER, appId) as
    { slug: string; status: string } | undefined;
  if (!row) throw appFailure(404, "Mini App not found.");
  if (row.status !== "active") throw appFailure(409, "Archived Mini Apps cannot access the knowledge-base vault.", "app_archived");
  if (!ALLOWED_SLUGS.has(row.slug)) {
    throw appFailure(403, "Knowledge-base vault access is restricted to the knowledge-base Mini App.", "vault_forbidden");
  }
}

export function scanKnowledgeBaseVault(vaultDir: string): KnowledgeBaseSnapshot {
  const files = walkMarkdownFiles(vaultDir).sort();
  const docs: KnowledgeBaseDoc[] = [];
  const allTags = new Set<string>();
  const allFolders = new Set<string>();
  let totalLinks = 0;

  for (const file of files) {
    const stat = statSync(file);
    if (stat.size > MAX_DOC_BYTES) continue;
    const relPath = relative(vaultDir, file).split(sep).join("/");
    const withoutExt = relPath.replace(/\.md$/i, "");
    const parts = withoutExt.split("/");
    const slug = parts[parts.length - 1] ?? withoutExt;
    const folder = parts.length > 1 ? parts.slice(0, -1).join("/") : "根目录";
    const raw = readFileSync(file, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    const title = meta.title ? String(meta.title) : inferTitle(body, slug);
    const tags = extractTags(body, meta.tags);
    const wikilinks = extractWikilinks(body);
    const summary = meta.summary ? String(meta.summary) : inferSummary(body);
    const pinned = meta.pinned === true || String(meta.pinned) === "1" || String(meta.pinned) === "true" ? 1 : 0;
    const createdAt = meta.created_at ? String(meta.created_at) : formatTimestamp(stat.birthtimeMs || stat.mtimeMs);
    const updatedAt = meta.updated_at ? String(meta.updated_at) : formatTimestamp(stat.mtimeMs);

    for (const tag of tags) allTags.add(tag.toLowerCase());
    allFolders.add(folder);
    totalLinks += wikilinks.length;

    docs.push({
      id: withoutExt,
      slug,
      title,
      folder,
      tags,
      wikilinks,
      author: meta.author ? String(meta.author) : "Owner",
      source: meta.source ? String(meta.source) : "local-vault",
      summary,
      content: body,
      pinned,
      word_count: countWords(body),
      created_at: createdAt,
      updated_at: updatedAt,
      file_path: relPath,
    });
  }

  docs.sort((a, b) => (b.pinned - a.pinned) || b.updated_at.localeCompare(a.updated_at) || a.title.localeCompare(b.title));

  return {
    docs,
    meta: {
      key: "vault",
      vault_label: "OpenMausBot Vault",
      doc_count: docs.length,
      folder_count: allFolders.size,
      tag_count: allTags.size,
      link_count: totalLinks,
      synced_at: formatTimestamp(Date.now()),
      last_sync_summary: `已实时读取 ${docs.length} 篇 Markdown 文档（${allFolders.size} 个目录，${allTags.size} 个标签，${totalLinks} 条双链）`,
    },
  };
}

export class KnowledgeBaseVaultStore {
  private readonly vaultDir: string;
  private readonly dbAccess: { database(): DatabaseSync };

  constructor(vaultDir: string, dbAccess: { database(): DatabaseSync }) {
    this.vaultDir = vaultDir;
    this.dbAccess = dbAccess;
  }

  snapshot(actor: MiniAppActor, appId: string): KnowledgeBaseSnapshot {
    const db = this.dbAccess.database();
    ensureMiniApps(db);
    assertKnowledgeBaseApp(db, actor, appId);
    return scanKnowledgeBaseVault(this.vaultDir);
  }

  writeDoc(actor: MiniAppActor, appId: string, input: KnowledgeBaseWriteInput): KnowledgeBaseSnapshot {
    if (!actor.writeAllowed) throw appFailure(403, "This actor cannot modify the knowledge-base vault.");
    const db = this.dbAccess.database();
    ensureMiniApps(db);
    assertKnowledgeBaseApp(db, actor, appId);

    const relPath = normalizeRelativeMdPath(input.filePath);
    const body = String(input.content ?? "").replace(/\r\n/g, "\n");
    if (Buffer.byteLength(body, "utf8") > MAX_DOC_BYTES) {
      throw appFailure(413, "Document exceeds the 2 MB vault limit.", "vault_doc_too_large");
    }

    const fullPath = resolveContainedPath(this.vaultDir, relPath);
    const now = formatTimestamp(Date.now());
    let existingCreatedAt: string | undefined;
    let existingAuthor: string | undefined;
    let existingSource: string | undefined;
    if (existsSync(fullPath)) {
      const parsed = parseFrontmatter(readFileSync(fullPath, "utf8"));
      if (parsed.meta.created_at) existingCreatedAt = String(parsed.meta.created_at);
      if (parsed.meta.author) existingAuthor = String(parsed.meta.author);
      if (parsed.meta.source) existingSource = String(parsed.meta.source);
    }

    const tags = uniqueStrings(Array.isArray(input.tags) ? input.tags.map((t) => String(t).replace(/^#/, "")) : []);
    const pinned = input.pinned === true || input.pinned === 1 ? 1 : 0;
    const header = serializeFrontmatter({
      title: input.title?.trim() || undefined,
      tags,
      author: input.author?.trim() || existingAuthor || "Owner",
      source: input.source?.trim() || existingSource || "local-vault",
      summary: input.summary?.trim() || undefined,
      pinned,
      created_at: existingCreatedAt ?? now,
      updated_at: now,
    });

    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, `${header}${body.replace(/^\n+/, "")}`, "utf8");
    return scanKnowledgeBaseVault(this.vaultDir);
  }

  deleteDoc(actor: MiniAppActor, appId: string, filePath: string): KnowledgeBaseSnapshot {
    if (!actor.writeAllowed) throw appFailure(403, "This actor cannot modify the knowledge-base vault.");
    const db = this.dbAccess.database();
    ensureMiniApps(db);
    assertKnowledgeBaseApp(db, actor, appId);

    const relPath = normalizeRelativeMdPath(filePath);
    const fullPath = resolveContainedPath(this.vaultDir, relPath);
    if (!existsSync(fullPath)) throw appFailure(404, "Document not found in vault.", "vault_doc_not_found");
    unlinkSync(fullPath);
    return scanKnowledgeBaseVault(this.vaultDir);
  }
}
