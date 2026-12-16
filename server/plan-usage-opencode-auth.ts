import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function openCodeDataDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  return [
    env.XDG_DATA_HOME || join(home, ".local", "share"),
    process.platform === "darwin" ? join(home, "Library", "Application Support") : "",
    process.platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local") : "",
  ].filter(Boolean).map((root) => join(root, "opencode"));
}

/** The CLI is xdg-flavoured on every platform, so the xdg data folder comes first. */
export function openCodeAuthText(env: NodeJS.ProcessEnv, readText: (path: string) => string | null): string | null {
  for (const dir of openCodeDataDirs(env)) { const text = readText(join(dir, "auth.json")); if (text) return text; }
  return null;
}

export function openCodeStoreText(env: NodeJS.ProcessEnv, readStore?: (path: string) => string | null): string | null {
  if (!readStore) return null;
  for (const dir of openCodeDataDirs(env)) { const text = readStore(join(dir, "opencode.db")); if (text) return text; }
  return null;
}

/** OpenCode v2's active logins, newest first per provider, as v1's auth.json shape. Read-only; null when the database
 * or its credential table is missing, or it cannot be read. */
export function readOpenCodeDatabase(path: string): string | null {
  let db: DatabaseSync | undefined;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    const rows = db.prepare("SELECT integration_id AS provider, value FROM credential WHERE active = 1 ORDER BY time_updated DESC").all() as Array<{ provider: unknown; value: unknown }>;
    const stored: Record<string, unknown> = {};
    for (const { provider, value } of rows) {
      if (typeof provider !== "string" || typeof value !== "string" || provider in stored) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { continue; }
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) stored[provider] = parsed;
    }
    return Object.keys(stored).length ? JSON.stringify(stored) : null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}
