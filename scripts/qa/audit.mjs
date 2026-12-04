import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { github, pages } from "./github.mjs";
import { issueLabels } from "./contracts.mjs";

export const DEFAULT_MIN_DAILY_ISSUES = 20;
const PROD_EXT = /\.(?:ts|tsx|mjs)$/;
const IGNORED_PATH = /(?:\.(?:test|spec|node-test|d)\.|(?:^|\/)(?:testing|fixtures)\/|(?:^|\/)loca(?:les)\/|(?:^|\/)[^/]+-preview\.tsx$)/;
const PROD_ROOTS = /^(?:src|server|electron|shared|pwa-relay)\//;
const AUDIT_MARKER_PREFIX = "mausbot-qa-audit:";

export function auditSignature(rule, target) {
  return createHash("sha256").update(`audit:${rule}\0${target}`).digest("hex").slice(0, 24);
}

export function classifyAuditScope(file) {
  if (/mini-apps?/i.test(file)) return { scope: "mini-apps", owner: "front" };
  if (/(?:^|\/)pwa/i.test(file) || file.startsWith("pwa-relay/")) return { scope: "pwa", owner: "front" };
  if (/memory/i.test(file)) return { scope: "memory", owner: "back" };
  if (file.startsWith("server/drivers/")) return { scope: "drivers", owner: "back" };
  if (/agent-team|AgentTeam|AgentTown/i.test(file)) return { scope: "agents", owner: "front" };
  if (/local-usage|LocalUsage/i.test(file)) return { scope: "usage", owner: "front" };
  if (file.startsWith("src/")) return { scope: "global", owner: "front" };
  if (file.startsWith("electron/")) return { scope: "global", owner: "front" };
  return { scope: "global", owner: "back" };
}

const TEST_FILE = /\.(?:test|spec|node-test)\./;
const MAX_FETCH_CALL_SPAN = 40;

function stripModuleExt(file) {
  return file.replace(/\.[cm]?[jt]sx?$/, "");
}

function isProdSource(file) {
  return PROD_ROOTS.test(file) && PROD_EXT.test(file) && !IGNORED_PATH.test(file);
}

function testStem(file) {
  return file.replace(/\.(?:test|spec|node-test)\.[cm]?[jt]sx?$/, "");
}

function hasSiblingTest(file, allFiles, prodStems) {
  const stem = stripModuleExt(file);
  const dir = dirname(stem);
  const base = basename(stem);
  const dotPrefix = dir === "." ? `${base}.` : `${dir}/${base}.`;
  const dashPrefix = dir === "." ? `${base}-` : `${dir}/${base}-`;
  for (const candidate of allFiles) {
    if (!TEST_FILE.test(candidate)) continue;
    if (candidate.startsWith(dotPrefix)) return true;
    if (candidate.startsWith(dashPrefix)) {
      const candidateStem = testStem(candidate);
      if (candidateStem !== stem && prodStems?.has(candidateStem)) continue;
      return true;
    }
  }
  return false;
}

function extractTestImports(testFile, text) {
  const runtime = new Set();
  const all = new Set();
  const dir = dirname(testFile);
  const normalize = (specifier) => stripModuleExt(posix.normalize(posix.join(dir, specifier)));
  const staticRe = /(?:^|[;\n])\s*import\s+([^;\n"']*(?:\{[^}]*\}[^;\n"']*)?)\s+from\s*["'](\.[^"']+)["']/g;
  for (const match of text.matchAll(staticRe)) {
    const target = normalize(match[2]);
    all.add(target);
    const clause = match[1].trim();
    if (/^type\b/.test(clause)) continue;
    const namedOnly = clause.match(/^\{([\s\S]*)\}$/);
    if (namedOnly) {
      const specifiers = namedOnly[1].split(",").map((part) => part.trim()).filter(Boolean);
      const runtimeCount = specifiers.filter((part) => !/^type\s+/.test(part)).length;
      const typeCount = specifiers.length - runtimeCount;
      if (runtimeCount === 0 || (typeCount > 0 && typeCount >= runtimeCount)) continue;
    }
    runtime.add(target);
  }
  const sideEffectRe = /(?:^|[;\n])\s*import\s*["'](\.[^"']+)["']/g;
  for (const match of text.matchAll(sideEffectRe)) {
    const target = normalize(match[1]);
    all.add(target);
    runtime.add(target);
  }
  const dynamicRe = /(?:\bimport|\brequire)\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
  for (const match of text.matchAll(dynamicRe)) {
    const target = normalize(match[1]);
    all.add(target);
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    if (/\btype\s+[\w$<>,\s]+=\s*$/.test(before) || /:\s*$/.test(before) || /\btypeof\s+$/.test(before)) continue;
    runtime.add(target);
  }
  return { runtime, all };
}

function isNearbyTestDir(modFile, testFile) {
  const modDir = dirname(modFile);
  const testDir = dirname(testFile);
  if (testDir === modDir || testDir === dirname(modDir) || dirname(testDir) === modDir) return true;
  if (modDir === "server/host" && testDir.startsWith("server/")) {
    const base = basename(stripModuleExt(modFile));
    const subDir = testDir.slice("server/".length).split("/")[0];
    if (subDir && (base === subDir || base.startsWith(`${subDir}-`))) return true;
  }
  return false;
}

export function isPureTypeModule(file, text) {
  if (!file.endsWith(".ts")) return false;
  const lines = text.split("\n");
  let nonEmpty = 0;
  let typeDeclLines = 0;
  let inBlockComment = false;
  let inTypeBlock = false;
  let braceDepth = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlockComment = true;
      continue;
    }
    nonEmpty++;
    if (inTypeBlock) {
      typeDeclLines++;
      for (const ch of line) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
      }
      if (braceDepth <= 0 && (line.endsWith(";") || line.endsWith("}"))) {
        inTypeBlock = false;
        braceDepth = 0;
      }
      continue;
    }
    if (/^(?:export\s+)?(?:type|interface)\s+/.test(line)
      || /^import\s+type\b/.test(line)
      || /^export\s+type\s+(?:\{|\*)/.test(line)
      || /^declare\s+(?:global|module|namespace|type|interface)\b/.test(line)) {
      typeDeclLines++;
      for (const ch of line) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
      }
      const endsSingle = (braceDepth <= 0 && line.endsWith(";"))
        || (braceDepth === 0 && line.endsWith("}") && line.includes("{"))
        || (/^(?:import|export)\s+type\b/.test(line) && braceDepth <= 0 && /\bfrom\s*["'][^"']+["']\s*;?$/.test(line));
      if (!endsSingle) inTypeBlock = true;
      else braceDepth = 0;
      continue;
    }
    return false;
  }
  return nonEmpty > 0 && typeDeclLines === nonEmpty;
}

function isTypeDominatedContract(file, text) {
  if (!file.endsWith(".ts")) return false;
  const lines = text.split("\n");
  let nonEmpty = 0;
  let typeDeclLines = 0;
  let runtimeExportFnsClasses = 0;
  let inBlockComment = false;
  let inTypeBlock = false;
  let braceDepth = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlockComment = true;
      continue;
    }
    nonEmpty++;
    if (inTypeBlock) {
      typeDeclLines++;
      for (const ch of line) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
      }
      if (braceDepth <= 0 && (line.endsWith(";") || line.endsWith("}"))) {
        inTypeBlock = false;
        braceDepth = 0;
      }
      continue;
    }
    if (/^(?:export\s+)?(?:type|interface)\s+/.test(line) || /^import\s+type\b/.test(line) || /^export\s+type\s+\{/.test(line)) {
      typeDeclLines++;
      for (const ch of line) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
      }
      const endsSingle = (braceDepth <= 0 && line.endsWith(";")) || (braceDepth === 0 && line.endsWith("}") && line.includes("{"));
      if (!endsSingle) inTypeBlock = true;
      else braceDepth = 0;
      continue;
    }
    if (/^export\s+(?:async\s+)?(?:function|class)\b/.test(line)) runtimeExportFnsClasses++;
  }
  return nonEmpty > 0 && typeDeclLines / nonEmpty > 0.85 && runtimeExportFnsClasses <= 1;
}

function buildTestImportIndex(allFiles, { readText, fileExists }) {
  const runtime = new Map();
  const any = new Map();
  const add = (map, target, candidate) => {
    let importers = map.get(target);
    if (!importers) {
      importers = new Set();
      map.set(target, importers);
    }
    importers.add(candidate);
  };
  for (const candidate of allFiles) {
    if (!TEST_FILE.test(candidate) || !fileExists(candidate)) continue;
    let text;
    try {
      text = readText(candidate);
    } catch {
      continue;
    }
    const imports = extractTestImports(candidate, text);
    for (const target of imports.runtime) add(runtime, target, candidate);
    for (const target of imports.all) add(any, target, candidate);
  }
  return { runtime, any };
}

function importersFor(file, map) {
  const stem = stripModuleExt(file);
  const candidates = new Set();
  for (const tf of map.get(stem) ?? []) candidates.add(tf);
  if (basename(stem) === "index") {
    for (const tf of map.get(dirname(stem)) ?? []) candidates.add(tf);
  }
  return candidates;
}

function hasDirectImportingTest(file, text, testImportIndex) {
  const runtimeCandidates = importersFor(file, testImportIndex.runtime);
  if (runtimeCandidates.size) {
    if (file.startsWith("shared/")) return true;
    for (const tf of runtimeCandidates) {
      if (isNearbyTestDir(file, tf)) return true;
    }
  }
  if (isTypeDominatedContract(file, text)) {
    return importersFor(file, testImportIndex.any).size > 0;
  }
  return false;
}

function collectFetchCallContext(lines, idx, maxSpan = MAX_FETCH_CALL_SPAN) {
  const startLine = Math.max(0, idx - 2);
  const match = /(?<![\w.])(?:globalThis\.)?fetch\s*\(/.exec(lines[idx]);
  if (!match) return lines.slice(startLine, Math.min(lines.length, idx + 8)).join("\n");
  let depth = 0;
  let seenOpen = false;
  let quote = null;
  let escaped = false;
  let inBlockComment = false;
  let endLine = idx;
  const limit = Math.min(lines.length - 1, idx + maxSpan);
  for (let row = idx; row <= limit; row++) {
    const text = lines[row];
    const startCol = row === idx ? match.index + match[0].length - 1 : 0;
    endLine = row;
    for (let col = startCol; col < text.length; col++) {
      const ch = text[col];
      const next = text[col + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          col++;
        }
        continue;
      }
      if (quote) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        col++;
        continue;
      }
      if (ch === "\"" || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") {
        depth++;
        seenOpen = true;
      } else if (ch === ")") {
        depth--;
        if (seenOpen && depth === 0) {
          return lines.slice(startLine, Math.min(lines.length, Math.max(row + 1, idx + 8))).join("\n");
        }
      }
    }
  }
  return lines.slice(startLine, Math.min(lines.length, Math.max(endLine + 1, idx + 8))).join("\n");
}

function isUntrustedClientJsonParse(lines, idx) {
  const line = lines[idx];
  const argMatch = /JSON\.parse\(\s*([A-Za-z_$][\w$]*)\s*\)/.exec(line);
  if (argMatch) {
    const arg = argMatch[1];
    const selfSerialized = new RegExp(`\\b(?:const|let|var)\\s+${arg}\\b[^\\n]*\\bJSON\\.stringify\\s*\\(`);
    const localWindow = lines.slice(Math.max(0, idx - 30), idx).join("\n");
    if (selfSerialized.test(localWindow)) return false;
  }
  const near = lines.slice(Math.max(0, idx - 6), Math.min(lines.length, idx + 2)).join("\n");
  return /\b(?:localStorage|sessionStorage)\b|\bgetItem\s*\(|\bevent\.data\b|\bdataTransfer\.getData\b|\b(?:response|res|file)\.text\s*\(|\b(?:searchParams|URLSearchParams)\b|\blocation\.hash\b/.test(near);
}

function isInsideTryBlock(lines, targetIdx) {
  let depth = 0;
  const tryDepths = [];
  let inBlockComment = false;
  for (let row = 0; row <= targetIdx; row++) {
    const line = lines[row];
    const limit = row === targetIdx ? line.indexOf("JSON.parse(") : line.length;
    const end = limit >= 0 ? limit : line.length;
    let quote = null;
    let escaped = false;
    let token = "";
    for (let col = 0; col < end; col++) {
      const ch = line[col];
      const next = line[col + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          col++;
        }
        continue;
      }
      if (quote) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\") {
          escaped = true;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        col++;
        continue;
      }
      if (ch === "\"" || ch === "'" || ch === "`") {
        quote = ch;
        token = "";
        continue;
      }
      if (/[A-Za-z0-9_$]/.test(ch)) {
        token += ch;
        continue;
      }
      if (ch === "{") {
        depth++;
        if (token === "try") tryDepths.push(depth);
        token = "";
      } else if (ch === "}") {
        if (tryDepths.length && tryDepths[tryDepths.length - 1] === depth) tryDepths.pop();
        depth = Math.max(0, depth - 1);
        token = "";
      } else if (!/\s/.test(ch)) {
        token = "";
      }
    }
    if (row === targetIdx) return tryDepths.length > 0;
  }
  return false;
}

function isSafeHtmlSink(fileText, lines, idx) {
  const line = lines[idx];
  const near = lines.slice(Math.max(0, idx - 8), Math.min(lines.length, idx + 4)).join("\n");
  if (/sanitize|purify|escape|shiki|katex|mermaid|highlight/i.test(near)) return true;
  if (/\/\/\s*Security:/i.test(near)) return true;
  if (/(?:from\s+["'][^"']*(?:shiki|katex|mermaid|dompurify|highlight)[^"']*["']|\bimport\s*\(\s*["'][^"']*(?:shiki|katex|mermaid|dompurify|highlight)[^"']*["']\s*\))/i.test(fileText)) {
    return true;
  }
  const boundMatch = /dangerouslySetInnerHTML=\{\s*([A-Za-z_$][\w$]*)\s*\}|\binnerHTML\s*=\s*([A-Za-z_$][\w$]*)/.exec(line);
  if (boundMatch) {
    const varName = boundMatch[1] ?? boundMatch[2];
    const defWindow = lines.slice(Math.max(0, idx - 60), idx).join("\n");
    const defRe = new RegExp(`\\b${varName}\\b\\s*=[^\\n]*(?:sanitize|purify|escape|shiki|katex|mermaid|highlight|silhouette\\.|spec\\.glyph\\.markup)`, "i");
    if (defRe.test(defWindow)) return true;
  }
  return false;
}

function gitLines(args, cwd) {
  const out = execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  return out.split("\n").map((line) => line.trim()).filter(Boolean);
}

export function scanCodebaseFindings({
  cwd = process.cwd(),
  sinceDays = 14,
  allFiles = null,
  recentFiles = null,
  readText = (file) => readFileSync(resolve(cwd, file), "utf8"),
  fileExists = (file) => existsSync(resolve(cwd, file)),
} = {}) {
  const tracked = allFiles ?? gitLines(["ls-files"], cwd);
  const trackedSet = new Set(tracked);
  const recent = recentFiles ?? [...new Set(gitLines(["log", `--since=${sinceDays} days ago`, "--name-only", "--pretty=format:"], cwd))];
  const findings = [];

  for (const file of tracked) {
    if (!file.startsWith("server/") || !isProdSource(file) || !fileExists(file)) continue;
    const lines = readText(file).split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (!/(?<![\w.])(?:globalThis\.)?fetch\s*\(/.test(line)) continue;
      if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) continue;
      if (/^\s*`/.test(line)) continue;
      if (/=>\s*(?:globalThis\.)?fetch\s*\(\s*\.\.\.|=>\s*(?:globalThis\.)?fetch\s*\(\s*\w+\s*,\s*\{\s*\.\.\./.test(line)) continue;
      const context = collectFetchCallContext(lines, idx);
      if (/\b(?:signal|AbortController|AbortSignal|timeout)\b/i.test(context)) continue;
      if (/\{\s*\.\.\.(?:opts|init)\b/.test(context)) continue;
      const lineNo = idx + 1;
      const { scope, owner } = classifyAuditScope(file);
      const normalizedCall = line.trim().replace(/\s+/g, " ").slice(0, 140);
      findings.push({
        key: auditSignature("fetch-no-timeout", `${file}::${normalizedCall}`),
        rule: "fetch-no-timeout",
        priority: "p1",
        scope,
        owner,
        file,
        line: lineNo,
        title: `[QA Audit] Missing AbortSignal/timeout on server fetch() in ${file}:${lineNo}`,
        summary: `Outbound \`fetch()\` at \`${file}:${lineNo}\` has no nearby \`AbortSignal\` or timeout guard, which can hang server turns or background jobs indefinitely when upstream endpoints stall.`,
        next: `Add a bounded AbortSignal.timeout(...) or caller AbortSignal propagation for ${file}:${lineNo} and add a focused unit test.`,
        snippet: line.trim().slice(0, 140),
      });
    }
  }

  const guardedDirs = /^(?:server\/routes\/|server\/mini-apps\/|pwa-relay\/src\/|src\/components\/|src\/lib\/)/;
  for (const file of tracked) {
    if (!guardedDirs.test(file) || !isProdSource(file) || !fileExists(file)) continue;
    const isClient = file.startsWith("src/");
    const lines = readText(file).split("\n");
    const unguarded = [];
    for (let idx = 0; idx < lines.length; idx++) {
      if (!lines[idx].includes("JSON.parse(")) continue;
      if (/^\s*(?:\*|\/\/|\/\*)/.test(lines[idx])) continue;
      if (isClient && !isUntrustedClientJsonParse(lines, idx)) continue;
      if (isInsideTryBlock(lines, idx)) continue;
      const before = lines.slice(Math.max(0, idx - 14), idx + 1).join("\n");
      if (/\btry\s*\{/.test(before)) continue;
      unguarded.push({ lineNo: idx + 1, text: lines[idx].trim().slice(0, 120) });
    }
    if (!unguarded.length) continue;
    const { scope, owner } = classifyAuditScope(file);
    findings.push({
      key: auditSignature("unguarded-json-parse", file),
      rule: "unguarded-json-parse",
      priority: isClient ? "p2" : "p1",
      scope,
      owner,
      file,
      line: unguarded[0].lineNo,
      title: `[QA Audit] Unguarded JSON.parse() in ${file} (${unguarded.length} site${unguarded.length > 1 ? "s" : ""})`,
      summary: isClient
        ? `Found ${unguarded.length} \`JSON.parse()\` call(s) in \`${file}\` without an enclosing \`try/catch\` guard (first at line ${unguarded[0].lineNo}). Corrupted persisted state or unexpected SSE/storage payloads can crash the UI view.`
        : `Found ${unguarded.length} \`JSON.parse()\` call(s) in \`${file}\` without an enclosing \`try/catch\` guard (first at line ${unguarded[0].lineNo}). Corrupted persisted rows or malformed payloads will throw unhandled exceptions and break request handling.`,
      next: `Wrap JSON parsing in ${file} with a typed safe parser returning a structured fallback/error, and add a corrupted-payload regression test.`,
      snippet: unguarded.slice(0, 3).map((item) => `L${item.lineNo}: ${item.text}`).join("\n"),
    });
  }

  for (const file of tracked) {
    if (!/^(?:src\/hooks\/|src\/components\/)/.test(file) || !isProdSource(file) || !fileExists(file)) continue;
    if (!file.endsWith(".tsx") && !/(?:^|\/)use[^/]*\.ts$/.test(file)) continue;
    const text = readText(file);
    if (!/\baddEventListener\s*\(/.test(text) || /\bremoveEventListener\s*\(/.test(text)) continue;
    if (/\{\s*once\s*:\s*true\b|\bsignal\b/.test(text)) continue;
    const lines = text.split("\n");
    const hitIdx = lines.findIndex((line) => /\baddEventListener\s*\(/.test(line) && !/^\s*(?:\*|\/\/|\/\*)/.test(line));
    if (hitIdx < 0) continue;
    const { scope, owner } = classifyAuditScope(file);
    findings.push({
      key: auditSignature("ui-listener-leak", file),
      rule: "ui-listener-leak",
      priority: "p2",
      scope,
      owner,
      file,
      line: hitIdx + 1,
      title: `[QA Audit] Potential DOM listener leak in ${file} (addEventListener without cleanup)`,
      summary: `\`${file}\` registers an event listener at line ${hitIdx + 1} without calling \`removeEventListener\`, \`{ once: true }\`, or passing an \`AbortSignal\`. Repeated mounts/switches can leak listeners and cause duplicate UI handlers.`,
      next: `Clean up the event listener in the effect teardown (or pass an AbortSignal / { once: true }) and add a mount/unmount test.`,
      snippet: `L${hitIdx + 1}: ${lines[hitIdx].trim().slice(0, 120)}`,
    });
  }

  for (const file of tracked) {
    if (!isProdSource(file) || !fileExists(file)) continue;
    if (file.startsWith("electron/vendor/")) continue;
    const fileText = readText(file);
    const lines = fileText.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) continue;
      if (/shell\s*:\s*true/.test(line) && (file.startsWith("server/") || file.startsWith("electron/"))) {
        const { scope, owner } = classifyAuditScope(file);
        findings.push({
          key: auditSignature("security-shell-true", `${file}::${line.trim().slice(0, 100)}`),
          rule: "security-shell-true",
          priority: "p1",
          scope,
          owner,
          file,
          line: idx + 1,
          title: `[QA Audit] Subprocess spawned with shell: true in ${file}:${idx + 1}`,
          summary: `\`${file}:${idx + 1}\` spawns a subprocess with \`shell: true\`, which risks command injection when arguments include untrusted strings.`,
          next: `Replace \`shell: true\` with argument-array \`execFile\`/\`spawn\` (no shell) or document and test strict allowlist validation.`,
          snippet: `L${idx + 1}: ${line.trim().slice(0, 120)}`,
        });
      }
      if (/(?:dangerouslySetInnerHTML|\binnerHTML\s*=)/.test(line) && file.startsWith("src/")) {
        if (isSafeHtmlSink(fileText, lines, idx)) continue;
        const { scope, owner } = classifyAuditScope(file);
        findings.push({
          key: auditSignature("security-unsafe-html", `${file}::${line.trim().slice(0, 100)}`),
          rule: "security-unsafe-html",
          priority: "p1",
          scope,
          owner,
          file,
          line: idx + 1,
          title: `[QA Audit] Unsanitized HTML sink in ${file}:${idx + 1}`,
          summary: `\`${file}:${idx + 1}\` writes raw HTML via \`dangerouslySetInnerHTML\` or \`innerHTML\` without an obvious sanitizer/highlighter nearby. Untrusted model or tool output reaching this sink can cause XSS.`,
          next: `Sanitize/escape the HTML payload (or render via React elements) and add an XSS regression test for ${file}.`,
          snippet: `L${idx + 1}: ${line.trim().slice(0, 120)}`,
        });
      }
    }
  }

  for (const file of recent) {
    if (!/^(?:server\/mini-apps\/|server\/routes\/|src\/lib\/pwa|src\/components\/mini-apps\/|server\/memory)/.test(file)) continue;
    if (!isProdSource(file) || !fileExists(file)) continue;
    const text = readText(file);
    const hits = [];
    for (const match of text.matchAll(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g)) {
      const lineNo = text.slice(0, match.index).split("\n").length;
      hits.push(lineNo);
    }
    if (hits.length < 2) continue;
    const { scope, owner } = classifyAuditScope(file);
    findings.push({
      key: auditSignature("silent-catch-cluster", file),
      rule: "silent-catch-cluster",
      priority: "p2",
      scope,
      owner,
      file,
      line: hits[0],
      title: `[QA Audit] Silent empty catch blocks in recently changed ${file} (${hits.length} sites)`,
      summary: `\`${file}\` contains ${hits.length} completely empty \`catch {}\` blocks (lines ${hits.slice(0, 6).join(", ")}), which can hide persistence, storage, or I/O regressions during high-velocity development.`,
      next: `Audit the empty catch blocks in ${file}: log or surface unexpected errors and document/handle only expected benign exceptions with tests.`,
      snippet: `Empty catch lines: ${hits.join(", ")}`,
    });
  }

  const prodStems = new Set(tracked.filter((file) => isProdSource(file)).map((file) => stripModuleExt(file)));
  const untestedHot = [];
  let testImportIndex = null;
  for (const file of recent) {
    if (!isProdSource(file) || !fileExists(file)) continue;
    if (hasSiblingTest(file, trackedSet, prodStems)) continue;
    const text = readText(file);
    if (isPureTypeModule(file, text)) continue;
    const loc = text.split("\n").length;
    if (loc < 150) continue;
    testImportIndex ??= buildTestImportIndex(tracked, { readText, fileExists });
    if (hasDirectImportingTest(file, text, testImportIndex)) continue;
    untestedHot.push({ file, loc });
  }
  untestedHot.sort((a, b) => b.loc - a.loc || a.file.localeCompare(b.file));
  for (const { file, loc } of untestedHot) {
    const { scope, owner } = classifyAuditScope(file);
    findings.push({
      key: auditSignature("untested-hot-module", file),
      rule: "untested-hot-module",
      priority: loc >= 500 ? "p1" : "p2",
      scope,
      owner,
      file,
      line: 1,
      loc,
      title: `[QA Audit] Missing direct test coverage for active ${loc}-LOC module ${file}`,
      summary: `\`${file}\` (${loc} LOC) was modified in the last ${sinceDays} days and has no direct sibling unit/integration test file. Fast PR checks rely on direct/area test mapping, leaving regressions in this module undetected until full QA or user reports.`,
      next: `Add focused unit/contract tests for critical paths and error branches in ${file} and wire them into check-policy.json if part of a core subsystem.`,
      snippet: `Module size: ${loc} lines; recent activity within ${sinceDays}d; no sibling *.test.* file.`,
    });
  }

  const rank = { p0: 0, p1: 1, p2: 2 };
  findings.sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || a.rule.localeCompare(b.rule) || (b.loc ?? 0) - (a.loc ?? 0) || a.file.localeCompare(b.file));
  return findings;
}

export function auditMarker(key) {
  return `<!-- ${AUDIT_MARKER_PREFIX}${key} -->`;
}

export function formatAuditBody(finding, { sha, at }) {
  return [
    auditMarker(finding.key),
    `Rule: \`${finding.rule}\` | Severity: \`qa:${finding.priority}\` | Scope: \`qa:scope:${finding.scope}\``,
    `Location: \`${finding.file}:${finding.line}\` (audited at \`${sha.slice(0, 12)}\`, ${at})`,
    finding.summary,
    finding.snippet ? `\`\`\`text\n${finding.snippet}\n\`\`\`` : "",
    `QA-Owner: mausbot-${finding.owner}`,
    `QA-Next: ${finding.next}`,
    "This issue was filed by the proactive QA audit (`scripts/qa/audit.mjs`). It uses `qa:audit` + `qa:p*` without holding unrelated feature PR merges (`qa:process` / non-hold audit lane) while remaining in Lead's prioritized repair queue.",
  ].filter(Boolean).join("\n\n");
}

export async function publishDailyAudit({
  api = github,
  cwd = process.cwd(),
  sha = process.env.GITHUB_SHA || "HEAD",
  now = Date.now(),
  minDailyIssues = (() => {
    const raw = process.env.QA_MIN_DAILY_ISSUES;
    if (raw === undefined || raw.trim() === "") return DEFAULT_MIN_DAILY_ISSUES;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_MIN_DAILY_ISSUES;
  })(),
  dryRun = false,
  findings = null,
} = {}) {
  const candidates = findings ?? scanCodebaseFindings({ cwd });
  const existing = (await pages("/issues?state=all&labels=qa:audit", null, api)).filter((issue) => !issue.pull_request);
  const openQaAll = (await pages("/issues?state=open&labels=qa", null, api)).filter((issue) => !issue.pull_request);
  const existingByKey = new Map();
  for (const issue of existing) {
    const match = issue.body?.match(/<!-- mausbot-qa-audit:([a-f\d]{24}) -->/);
    if (match) existingByKey.set(match[1], issue);
  }

  const dayStart = now - 24 * 60 * 60_000;
  const recentQaCount = openQaAll.filter((issue) => Date.parse(issue.created_at) >= dayStart).length
    + existing.filter((issue) => issue.state === "open" && !issueLabels(issue).includes("qa") && Date.parse(issue.created_at) >= dayStart).length;
  const openAuditCount = existing.filter((issue) => issue.state === "open").length;
  const needed = Math.max(0, minDailyIssues - Math.max(recentQaCount, openAuditCount));

  const byRule = new Map();
  for (const finding of candidates) {
    if (existingByKey.has(finding.key)) continue;
    const bucket = byRule.get(finding.rule) ?? [];
    bucket.push(finding);
    byRule.set(finding.rule, bucket);
  }
  const ordered = [];
  const buckets = [...byRule.values()];
  while (buckets.some((bucket) => bucket.length)) {
    for (const bucket of buckets) {
      if (bucket.length) ordered.push(bucket.shift());
    }
  }
  const skipped = candidates.filter((finding) => existingByKey.has(finding.key))
    .map((finding) => ({ key: finding.key, number: existingByKey.get(finding.key).number, state: existingByKey.get(finding.key).state }));

  const created = [];
  const at = new Date(now).toISOString();

  for (const finding of ordered) {
    if (created.length >= needed) break;
    const labels = [
      "qa:audit",
      `qa:${finding.priority}`,
      `qa:scope:${finding.scope}`,
      `owner:${finding.owner}`,
      "qa:untriaged",
    ];
    const body = formatAuditBody(finding, { sha, at });
    if (dryRun) {
      created.push({ title: finding.title, labels, key: finding.key, file: finding.file });
      continue;
    }
    const issue = await api("/issues", { method: "POST", body: { title: finding.title, body, labels } });
    created.push({ number: issue.number, url: issue.html_url, title: finding.title, labels, key: finding.key });
    existingByKey.set(finding.key, issue);
  }

  return {
    at,
    sha,
    minDailyIssues,
    recentQaCount,
    openAuditCount,
    needed,
    totalCandidates: candidates.length,
    created,
    skippedCount: skipped.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dryRun = process.argv.includes("--dry-run");
  const result = await publishDailyAudit({ dryRun });
  writeFileSync("qa-audit.json", JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({
    minDailyIssues: result.minDailyIssues,
    recentQaCount: result.recentQaCount,
    openAuditCount: result.openAuditCount,
    needed: result.needed,
    totalCandidates: result.totalCandidates,
    createdCount: result.created.length,
    dryRun,
  }, null, 2));
}
