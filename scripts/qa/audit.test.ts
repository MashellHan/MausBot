import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { auditMarker, auditSignature, classifyAuditScope, isPureTypeModule, publishDailyAudit, scanCodebaseFindings } from "./audit.mjs";

describe("proactive QA audit", () => {
  it("classifies scopes and owners across fork subsystems", () => {
    expect(classifyAuditScope("server/mini-apps/actions.ts")).toEqual({ scope: "mini-apps", owner: "front" });
    expect(classifyAuditScope("src/lib/pwa-cache.ts")).toEqual({ scope: "pwa", owner: "front" });
    expect(classifyAuditScope("server/memory-graph.ts")).toEqual({ scope: "memory", owner: "back" });
    expect(classifyAuditScope("server/drivers/antigravity.ts")).toEqual({ scope: "drivers", owner: "back" });
    expect(classifyAuditScope("server/routes/tasks.ts")).toEqual({ scope: "global", owner: "back" });
  });

  it("detects bare fetch calls, unguarded JSON.parse, silent catch clusters, and untested hot modules", () => {
    const files: Record<string, string> = {
      "server/routes/sample.ts": [
        "export async function run(raw: string) {",
        "  const res = await fetch('https://example.com/api');",
        "  const data = JSON.parse(raw);",
        "  try { a(); } catch {}",
        "  try { b(); } catch {}",
        "  return { res, data };",
        "}",
      ].join("\n"),
      "server/mini-apps/big.ts": Array.from({ length: 180 }, (_, i) => `export const v${i} = ${i};`).join("\n"),
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: Object.keys(files),
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.map((f) => f.rule)).toEqual([
      "fetch-no-timeout",
      "unguarded-json-parse",
      "silent-catch-cluster",
      "untested-hot-module",
    ]);
    expect(findings[0]).toMatchObject({ priority: "p1", file: "server/routes/sample.ts", line: 2 });
    expect(findings[1]).toMatchObject({ priority: "p1", file: "server/routes/sample.ts" });
    expect(findings[2]).toMatchObject({ priority: "p2", file: "server/routes/sample.ts" });
    expect(findings[3]).toMatchObject({ priority: "p2", scope: "mini-apps", file: "server/mini-apps/big.ts" });
  });

  it("keeps fetch-no-timeout dedup keys stable when blank lines are inserted above the call", () => {
    const base = [
      "export async function run() {",
      "  return await fetch('https://example.com/api');",
      "}",
    ].join("\n");
    const shifted = `\n\n\n${base}`;
    const first = scanCodebaseFindings({
      allFiles: ["server/routes/sample.ts"],
      recentFiles: [],
      readText: () => base,
      fileExists: () => true,
    });
    const second = scanCodebaseFindings({
      allFiles: ["server/routes/sample.ts"],
      recentFiles: [],
      readText: () => shifted,
      fileExists: () => true,
    });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].line).toBe(first[0].line + 3);
    expect(second[0].key).toBe(first[0].key);
  });

  it("ignores multiline fetch() calls guarded by AbortSignal and still flags unguarded multiline fetch()", () => {
    const files: Record<string, string> = {
      "server/tts/fish.ts": [
        "export async function synthesize(url: string, key: string, signal?: AbortSignal) {",
        "  return await fetch(url, {",
        "    method: \"POST\",",
        "    headers: {",
        "      authorization: `Bearer ${key}`,",
        "      \"content-type\": \"application/json\",",
        "      accept: \"audio/mpeg\",",
        "    },",
        "    body: JSON.stringify({",
        "      text: \"hello (world)\",",
        "      format: \"mp3\",",
        "      sample_rate: 44_100,",
        "      mp3_bitrate: 64,",
        "      latency: \"normal\",",
        "      temperature: 0.7,",
        "      top_p: 0.9,",
        "    }),",
        "    redirect: \"error\",",
        "    signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]),",
        "  });",
        "}",
      ].join("\n"),
      "server/routes/no-timeout.ts": [
        "export async function push(url: string, payload: unknown) {",
        "  return await fetch(url, {",
        "    method: \"POST\",",
        "    headers: {",
        "      \"content-type\": \"application/json\",",
        "      \"x-client\": \"openmausbot\",",
        "    },",
        "    body: JSON.stringify({",
        "      payload,",
        "      nested: { a: 1, b: 2 },",
        "      flags: [1, 2, 3],",
        "    }),",
        "  });",
        "}",
      ].join("\n"),
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: [],
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.filter((f) => f.rule === "fetch-no-timeout")).toEqual([
      expect.objectContaining({ file: "server/routes/no-timeout.ts", line: 2 }),
    ]);
  });

  it("recognizes hyphen-prefixed and directly importing tests for hot modules while still flagging uncovered modules", () => {
    const body = (prefix: string) => Array.from({ length: 170 }, (_, i) => `export const ${prefix}${i} = ${i};`).join("\n");
    const files: Record<string, string> = {
      "server/routes/threads.ts": body("t"),
      "server/routes/threads-export.test.ts": "import { expect, it } from 'vitest';\nit('runs', () => expect(1).toBe(1));\n",
      "server/host/skills-library.ts": body("s"),
      "server/skills-library.test.ts": "import { s0 } from './host/skills-library.ts';\nexport const used = s0;\n",
      "src/components/bot-panel/pages.tsx": body("p"),
      "src/components/bot-panel/MemoryPage.text.test.ts": "const { p0 } = await import('./pages');\nexport const used = p0;\n",
      "shared/report-mini-app-template.ts": body("r"),
      "src/components/mini-apps/report-template.test.ts": "import { r0 } from '../../../shared/report-mini-app-template';\nexport const used = r0;\n",
      "server/type-only-covered.ts": body("u"),
      "server/unrelated.test.ts": "import type { u0 } from './type-only-covered.ts';\nexport type T = typeof u0;\n",
      "server/contracts.ts": body("c"),
      "server/driver.test.ts": "import { c0, type c1, type c2 } from './contracts.ts';\nexport const used = c0;\n",
      "src/lib/pwa-auth-store.ts": body("a"),
      "src/lib/other.test.ts": "import { expect, it } from 'vitest';\nit('unrelated', () => expect(true).toBe(true));\n",
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: [
        "server/routes/threads.ts",
        "server/host/skills-library.ts",
        "src/components/bot-panel/pages.tsx",
        "shared/report-mini-app-template.ts",
        "server/type-only-covered.ts",
        "server/contracts.ts",
        "src/lib/pwa-auth-store.ts",
      ],
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.filter((f) => f.rule === "untested-hot-module").map((f) => f.file)).toEqual([
      "server/contracts.ts",
      "server/type-only-covered.ts",
      "src/lib/pwa-auth-store.ts",
    ]);
  });

  it("skips preview harnesses, type-dominated contracts with test imports, and server/host prefix tests without masking real gaps", () => {
    const logicBody = (prefix: string) => Array.from({ length: 170 }, (_, i) => `export const ${prefix}${i} = ${i};`).join("\n");
    const typeContractBody = [
      "export interface DashboardRow {",
      ...Array.from({ length: 165 }, (_, i) => `  field${i}: string;`),
      "}",
      "export const DASHBOARD_VERSION = 1;",
    ].join("\n");
    const files: Record<string, string> = {
      "src/mascot-preview.tsx": logicBody("m"),
      "shared/local-dashboard.ts": typeContractBody,
      "server/routes/local-dashboard.test.ts": "import type { DashboardRow } from '../../shared/local-dashboard.ts';\nexport type R = DashboardRow;\n",
      "server/runtime/types.ts": typeContractBody,
      "server/job-view.test.ts": "import type { DashboardRow } from './runtime/types.ts';\nexport type R = DashboardRow;\n",
      "shared/unreferenced-types.ts": typeContractBody,
      "server/host/bot-link-rooms.ts": logicBody("b"),
      "server/bot-link/link.test.ts": "import { b0 } from '../host/bot-link-rooms.ts';\nexport const used = b0;\n",
      "electron/boot.mjs": logicBody("e"),
      "electron/boot-head-start.mjs": "export const start = 1;\n",
      "electron/boot-head-start.node-test.mjs": "import { start } from './boot-head-start.mjs';\nexport const used = start;\n",
      "server/typeof-only.ts": logicBody("q"),
      "server/typeof-consumer.test.ts": "type Mod = typeof import('./typeof-only.ts');\nexport type T = Mod;\n",
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: [
        "src/mascot-preview.tsx",
        "shared/local-dashboard.ts",
        "server/runtime/types.ts",
        "shared/unreferenced-types.ts",
        "server/host/bot-link-rooms.ts",
        "electron/boot.mjs",
        "server/typeof-only.ts",
      ],
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.filter((f) => f.rule === "untested-hot-module").map((f) => f.file)).toEqual([
      "electron/boot.mjs",
      "server/typeof-only.ts",
      "shared/unreferenced-types.ts",
    ]);
  });

  it("skips pure TypeScript type/interface-only modules for untested-hot-module while still auditing modules with runtime exports", () => {
    const pureTypesBody = [
      "// Type-only config status declarations",
      "import type { Foo } from './foo';",
      "import type {",
      "  Bar,",
      "  Baz,",
      "} from './bar';",
      "export type { Foo, Bar };",
      "export interface ConfigStatus {",
      ...Array.from({ length: 165 }, (_, i) => `  prop${i}?: string | number;`),
      "}",
      "export type StatusKind =",
      "  | 'ok'",
      "  | 'error';",
    ].join("\n");
    const outboxWithConstantsBody = [
      "import type { Action } from './store';",
      "export const OUTBOX_TIMEOUT_MS = 5_000;",
      "export interface OutboxRecord {",
      ...Array.from({ length: 165 }, (_, i) => `  field${i}: string;`),
      "}",
      "export function classifyError(msg: string): string { return msg; }",
    ].join("\n");
    const themeTokensBody = [
      "export const THEME_ASSET_PREFIX = '/api/theme-assets/';",
      "export interface ThemeFile {",
      ...Array.from({ length: 165 }, (_, i) => `  token${i}?: string;`),
      "}",
      "export function themeUrlAllowed(url: string) { return url.startsWith('/'); }",
    ].join("\n");

    expect(isPureTypeModule("src/state/config-status.ts", pureTypesBody)).toBe(true);
    expect(isPureTypeModule("src/state/pwa-outbox-types.ts", outboxWithConstantsBody)).toBe(false);
    expect(isPureTypeModule("shared/theme-tokens.ts", themeTokensBody)).toBe(false);
    expect(isPureTypeModule("src/components/View.tsx", pureTypesBody)).toBe(false);
    expect(isPureTypeModule("src/types/empty.ts", "// comments only\n/* block */\n;;;")).toBe(false);

    // Positive boundary: multi-line object union types (each member ends with `}`)
    expect(isPureTypeModule("shared/inspector.ts", [
      "import type { Base } from './base';",
      "export type InspectorEvent =",
      "  | { kind: 'open'; base: Base }",
      "  | { kind: 'close'; reason?: string };",
    ].join("\n"))).toBe(true);

    // Positive boundary: multibyte non-ASCII characters (→, é, CJK, emoji) replaced by Unicode whitespace in strip mode
    expect(isPureTypeModule("src/state/multibyte-types.ts", [
      "/** 中文说明 → café 🚀 */",
      "export type Label = '→' | 'é' | '中文' | '🚀';",
      "export interface StatusMap {",
      "  /** 路径 A → B (résumé) */",
      "  label: Label;",
      "}",
    ].join("\n"))).toBe(true);
    expect(
      isPureTypeModule(
        "src/state/config-status.ts",
        readFileSync(resolve(process.cwd(), "src/state/config-status.ts"), "utf8"),
      ),
    ).toBe(true);

    // Negative boundaries: runtime statements after or alongside type declarations must fail closed
    expect(isPureTypeModule("src/string-brace.ts", [
      "export type OpenBrace = \"{\";",
      "export const X = 1;",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/trailing-comment.ts", [
      "export interface Foo {",
      "  a: string;",
      "} // end",
      "export const Y = 2;",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/trailing-semi-comment.ts", [
      "export type Kind =",
      "  | 'a'",
      "  | 'b'; // end",
      "export function run() { return 1; }",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/no-semicolon.ts", [
      "export type Foo = string",
      "export function run() { return 1; }",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/block-comment-inline.ts", [
      "export type A = string;",
      "/* note */ export const X = 1;",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/block-comment-close.ts", [
      "export type A = string;",
      "/* multi",
      "line */ export function run() { return 1; }",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/same-line.ts", "export type A = string; export const X = 1;\n")).toBe(false);
    expect(isPureTypeModule("src/runtime-enum.ts", [
      "export type A = string;",
      "export enum Mode { Fast = 'fast', Slow = 'slow' }",
    ].join("\n"))).toBe(false);
    expect(isPureTypeModule("src/runtime-namespace.ts", [
      "export namespace Ns { export const x = 1; }",
    ].join("\n"))).toBe(false);

    const files: Record<string, string> = {
      "src/state/config-status.ts": pureTypesBody,
      "src/state/pwa-outbox-types.ts": outboxWithConstantsBody,
      "shared/theme-tokens.ts": themeTokensBody,
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: Object.keys(files),
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.filter((f) => f.rule === "untested-hot-module").map((f) => f.file)).toEqual([
      "src/state/pwa-outbox-types.ts",
      "shared/theme-tokens.ts",
    ]);
  });

  it("publishes deduplicated audit issues up to the daily floor without refiling existing keys", async () => {
    const now = Date.parse("2026-11-30T13:00:00Z");
    const existingKey = auditSignature("fetch-no-timeout", "server/a.ts:10");
    const posted: any[] = [];
    const api = vi.fn(async (path: string, options: any = {}) => {
      if (path.startsWith("/issues?state=all&labels=qa:audit")) {
        return [{ number: 10, state: "open", created_at: "2026-11-29T00:00:00Z", labels: [{ name: "qa:audit" }], body: auditMarker(existingKey) }];
      }
      if (path.startsWith("/issues?state=open&labels=qa")) {
        return [{ number: 11, state: "open", created_at: "2026-11-30T03:55:00Z", labels: [{ name: "qa" }], body: "" }];
      }
      if (path === "/issues" && options.method === "POST") {
        const created = { number: 20 + posted.length, html_url: `https://github.com/example/r/issues/${20 + posted.length}`, ...options.body };
        posted.push(created);
        return created;
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    const findings = [
      { key: existingKey, rule: "fetch-no-timeout", priority: "p1", scope: "global", owner: "back", file: "server/a.ts", line: 10, title: "A", summary: "s", next: "n", snippet: "" },
      { key: auditSignature("unguarded-json-parse", "server/b.ts"), rule: "unguarded-json-parse", priority: "p1", scope: "mini-apps", owner: "front", file: "server/b.ts", line: 5, title: "B", summary: "s", next: "n", snippet: "" },
      { key: auditSignature("untested-hot-module", "server/c.ts"), rule: "untested-hot-module", priority: "p2", scope: "memory", owner: "back", file: "server/c.ts", line: 1, title: "C", summary: "s", next: "n", snippet: "" },
    ];
    const result = await publishDailyAudit({ api, sha: "a".repeat(40), now, minDailyIssues: 3, findings });
    expect(result.needed).toBe(2);
    expect(result.created).toHaveLength(2);
    expect(result.skippedCount).toBe(1);
    expect(posted[0].labels).toEqual(["qa:audit", "qa:p1", "qa:scope:mini-apps", "owner:front", "qa:untriaged"]);
    expect(posted[1].labels).toEqual(["qa:audit", "qa:p2", "qa:scope:memory", "owner:back", "qa:untriaged"]);
  });

  it("detects UI listener leaks, client unguarded JSON.parse, shell:true, and unsanitized HTML sinks without false positives", () => {
    const files: Record<string, string> = {
      "src/components/LeakyPanel.tsx": [
        "export function LeakyPanel() {",
        "  window.addEventListener('resize', () => {});",
        "  const raw = localStorage.getItem('panel-state') ?? '{}';",
        "  const parsed = JSON.parse(raw);",
        "  return <div dangerouslySetInnerHTML={{ __html: parsed.html }} />;",
        "}",
      ].join("\n"),
      "src/components/SafePanel.tsx": [
        "import { highlightFence } from '@/lib/highlight';",
        "export function SafePanel(code: string, spec: { a: number }) {",
        "  const specText = JSON.stringify(spec);",
        "  const parsed = JSON.parse(specText);",
        "  const markup = { __html: highlightFence(code, 'ts') };",
        "  const pad1 = 1;",
        "  const pad2 = 2;",
        "  const pad3 = 3;",
        "  const pad4 = 4;",
        "  const pad5 = 5;",
        "  const pad6 = 6;",
        "  window.addEventListener('resize', () => {}, { once: true });",
        "  return <div data-p={parsed.a + pad1 + pad2 + pad3 + pad4 + pad5 + pad6} dangerouslySetInnerHTML={markup} />;",
        "}",
      ].join("\n"),
      "src/components/StaticSvgAvatar.tsx": [
        "export function StaticSvgAvatar(silhouette: { body: string; clip: string }) {",
        "  const body = { __html: silhouette.body };",
        "  const clip = { __html: silhouette.clip };",
        "  const gap1 = 1; const gap2 = 2; const gap3 = 3; const gap4 = 4; const gap5 = 5; const gap6 = 6;",
        "  return <svg data-g={gap1 + gap2 + gap3 + gap4 + gap5 + gap6}><clipPath dangerouslySetInnerHTML={clip} /><g dangerouslySetInnerHTML={body} /></svg>;",
        "}",
      ].join("\n"),
      "src/components/mini-apps/mini-app-document.ts": [
        "export function buildIframeDoc() {",
        "  return `<script>window.addEventListener('message', () => {});</script>`;",
        "}",
      ].join("\n"),
      "src/hooks/useLeakyResize.ts": [
        "export function useLeakyResize() {",
        "  window.addEventListener('resize', () => {});",
        "}",
      ].join("\n"),
      "src/lib/guarded-storage.ts": [
        "export function loadLongTry() {",
        "  try {",
        ...Array.from({ length: 18 }, (_, i) => `    const step${i} = ${i};`),
        "    const raw = localStorage.getItem('k') ?? '{}';",
        "    return JSON.parse(raw);",
        "  } catch {",
        "    return null;",
        "  }",
        "}",
      ].join("\n"),
      "server/unsafe-exec.ts": "import { spawn } from 'node:child_process';\nexport const run = (cmd: string) => spawn(cmd, { shell: true });\n",
    };
    const findings = scanCodebaseFindings({
      allFiles: Object.keys(files),
      recentFiles: [],
      readText: (file) => files[file],
      fileExists: (file) => file in files,
    });
    expect(findings.map((f) => [f.rule, f.file, f.priority])).toEqual([
      ["security-shell-true", "server/unsafe-exec.ts", "p1"],
      ["security-unsafe-html", "src/components/LeakyPanel.tsx", "p1"],
      ["ui-listener-leak", "src/components/LeakyPanel.tsx", "p2"],
      ["ui-listener-leak", "src/hooks/useLeakyResize.ts", "p2"],
      ["unguarded-json-parse", "src/components/LeakyPanel.tsx", "p2"],
    ]);
  });
});
