#!/usr/bin/env node
/**
 * Overnight isolated QA runner for MausBot.
 * Launches zero-touch isolated UI/API/security/audit verification against the latest checkout
 * (never touching the user's live app or ~/.openmausbot data), captures desktop + mobile PWA
 * screenshots, checks console/page errors and horizontal overflow, runs codebase security/UI
 * audits, and writes a structured morning report (JSON + Markdown) under `.omb-scratch/overnight-qa/`.
 *
 * Optional `--publish-issues` files deduplicated GitHub issues (`qa:overnight`) when real
 * runtime UI/security/layout failures are found.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { github, pages } from "./github.mjs";
import { scanCodebaseFindings } from "./audit.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DEFAULT_OUT_BASE = join(ROOT, ".omb-scratch", "overnight-qa");
const LAUNCH_TIMEOUT_MS = 180_000;
const STEP_TIMEOUT_MS = 60_000;
const OVERNIGHT_MARKER_PREFIX = "mausbot-overnight-qa:";

export const DEFAULT_VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "mobile-pwa", width: 390, height: 844 },
];

export const DEFAULT_SECURITY_TESTS = [
  "server/browser-upload-security.test.ts",
  "server/request-auth.test.ts",
  "server/web-push.test.ts",
  "server/routes/presence.test.ts",
  "server/pwa-bridge.test.ts",
];

export function parseOvernightArgs(argv) {
  let outDir = null;
  let publishIssues = false;
  let skipUi = false;
  let skipSecurity = false;
  let skipAudit = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) outDir = resolve(argv[++i]);
    else if (arg === "--publish-issues") publishIssues = true;
    else if (arg === "--skip-ui") skipUi = true;
    else if (arg === "--skip-security") skipSecurity = true;
    else if (arg === "--skip-audit") skipAudit = true;
    else if (arg === "--dry-run") dryRun = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { outDir, publishIssues, skipUi, skipSecurity, skipAudit, dryRun };
}

export function overnightSignature(category, key) {
  return createHash("sha256").update(`overnight:${category}\0${key}`).digest("hex").slice(0, 24);
}

export function summarizeOvernightReport(report) {
  const lines = [
    `# Overnight QA Report (${report.date})`,
    "",
    `- **Commit**: \`${report.sha.slice(0, 12)}\` (\`${report.branch}\`)`,
    `- **Started**: ${report.startedAt}`,
    `- **Finished**: ${report.finishedAt} (${(report.durationMs / 1000).toFixed(1)}s)`,
    `- **Overall Status**: **${report.ok ? "PASS" : "FAILURES FOUND"}**`,
    "",
    "## Summary",
    "",
    "| Layer | Status | Passed | Failed | Notes |",
    "| --- | --- | ---: | ---: | --- |",
  ];
  for (const layer of report.layers) {
    lines.push(`| ${layer.name} | ${layer.status} | ${layer.passed} | ${layer.failed} | ${layer.notes || "-"} |`);
  }
  if (report.failures.length > 0) {
    lines.push("", "## Failures & Actionable Findings", "");
    for (const item of report.failures) {
      lines.push(`- **[${item.severity.toUpperCase()}] ${item.category}**: ${item.title}`);
      if (item.detail) lines.push(`  - ${item.detail}`);
    }
  } else {
    lines.push("", "## Failures", "", "- None (all executed overnight checks passed).");
  }
  if (report.screenshots.length > 0) {
    lines.push("", "## Captured Screenshots", "");
    for (const shot of report.screenshots) {
      lines.push(`- \`${shot.name}\`: \`${shot.path}\` (${shot.viewport})`);
    }
  }
  if (report.auditSummary) {
    lines.push("", "## Codebase Audit Breakdown", "");
    const entries = Object.entries(report.auditSummary.byRule);
    if (entries.length === 0) {
      lines.push("- 0 static audit findings.");
    } else {
      for (const [rule, count] of entries) {
        lines.push(`- \`${rule}\`: ${count}`);
      }
    }
  }
  if (report.publishedIssues?.length) {
    lines.push("", "## Filed GitHub Issues", "");
    for (const issue of report.publishedIssues) {
      lines.push(`- #${issue.number ?? "dry-run"}: ${issue.title}${issue.url ? ` (${issue.url})` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function gitHeadInfo(cwd) {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" }).trim();
    return { sha, branch };
  } catch {
    return { sha: "unknown", branch: "unknown" };
  }
}

function runControlOmbCommand(args, { cwd = ROOT, timeoutMs = STEP_TIMEOUT_MS } = {}) {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(cwd, "scripts", "control-omb.ts"), ...args],
    { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const stdout = (result.stdout || "").trim();
  const stderr = (result.stderr || "").trim();
  if (result.status !== 0) {
    throw new Error(`control-omb ${args.slice(0, 2).join(" ")} exited ${result.status}: ${stderr || stdout}`);
  }
  const start = stdout.startsWith("{") ? 0 : stdout.indexOf("\n{") + 1;
  return start >= 0 && stdout.slice(start).startsWith("{") ? JSON.parse(stdout.slice(start)) : { raw: stdout };
}

function launchIsolatedUi({ cwd = ROOT, launchArgs = ["--simple"] } = {}) {
  return new Promise((resolveLaunch, rejectLaunch) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", join(cwd, "scripts", "control-omb.ts"), "ui", "launch", ...launchArgs],
      { cwd, env: { ...process.env, OMB_UI_E2E: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    const killGroup = (signal) => {
      if (child.pid && process.platform !== "win32") {
        try { process.kill(-child.pid, signal); return; } catch { /* already gone */ }
      }
      child.kill(signal);
    };
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killGroup("SIGINT");
      setTimeout(() => killGroup("SIGKILL"), 10_000).unref();
      rejectLaunch(new Error(`ui launch timed out after ${LAUNCH_TIMEOUT_MS}ms: ${stderr.slice(-1000)}`));
    }, LAUNCH_TIMEOUT_MS);
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (settled) return;
      const start = stdout.startsWith("{") ? 0 : stdout.indexOf("\n{") + 1;
      if (start < 0 || !stdout.slice(start).startsWith("{")) return;
      try {
        const info = JSON.parse(stdout.slice(start));
        settled = true;
        clearTimeout(timer);
        resolveLaunch({ child, info, stop: () => killGroup("SIGINT") });
      } catch {
        // Wait for complete JSON line.
      }
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectLaunch(new Error(`ui launch exited ${code} before ready: ${stderr.slice(-1000)}`));
    });
  });
}

async function runUiJourney({ cwd, outDir }) {
  const shotsDir = join(outDir, "screenshots");
  mkdirSync(shotsDir, { recursive: true });
  const failures = [];
  const screenshots = [];
  let passed = 0;

  let launched;
  try {
    launched = await launchIsolatedUi({ cwd, launchArgs: ["--simple"] });
  } catch (error) {
    failures.push({
      category: "ui-launch",
      severity: "p0",
      key: overnightSignature("ui-launch", "isolated-fixture"),
      title: "Overnight UI fixture failed to launch",
      detail: error instanceof Error ? error.message : String(error),
      scope: "global",
      owner: "front",
    });
    return { passed, failures, screenshots, notes: "fixture launch failed" };
  }

  const handle = launched.info.ui;
  const ui = (verb, ...args) => runControlOmbCommand(["ui", verb, "--ui", handle, ...args], { cwd });

  try {
    // 1. Send a message & verify reply settles in Raw/Simple mode.
    ui("type", "--name", "Message Pepper", "--text", "Overnight QA check: reply cleanly");
    ui("press", "--keys", "Enter");
    ui("wait-settle", "--timeout", "45");
    const snap = ui("snapshot");
    if (String(snap.snapshot || "").includes("hello from fake claude")) {
      passed++;
    } else {
      failures.push({
        category: "ui-chat",
        severity: "p0",
        key: overnightSignature("ui-chat", "send-and-reply"),
        title: "Chat turn did not render expected reply in isolated UI",
        detail: "Snapshot missing expected reply text after wait-settle.",
        scope: "global",
        owner: "front",
      });
    }

    // 2. Verify no console errors or pageerrors occurred during chat interaction.
    const consoleRes = ui("console");
    const errorEntries = (Array.isArray(consoleRes.entries) ? consoleRes.entries : [])
      .filter((entry) => entry?.type === "error" || entry?.type === "pageerror");
    if (errorEntries.length === 0) {
      passed++;
    } else {
      failures.push({
        category: "ui-console",
        severity: "p1",
        key: overnightSignature("ui-console", String(errorEntries[0]?.text || "error").slice(0, 80)),
        title: `Renderer emitted ${errorEntries.length} console/page error(s) during chat journey`,
        detail: errorEntries.slice(0, 3).map((e) => e.text || JSON.stringify(e)).join(" | "),
        scope: "global",
        owner: "front",
      });
    }

    // 3. Verify layout geometry (no horizontal overflow) and capture screenshots for desktop + mobile PWA viewports.
    for (const vp of DEFAULT_VIEWPORTS) {
      ui("eval", "--js", `(() => { window.resizeTo?.(${vp.width}, ${vp.height}); return true; })()`);
      const layout = ui("eval", "--js", `(() => {
        const doc = document.documentElement;
        const overflow = doc.scrollWidth - doc.clientWidth;
        const composer = document.querySelector('textarea, [contenteditable="true"]');
        const rect = composer ? composer.getBoundingClientRect() : null;
        return {
          overflow,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          composerVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
        };
      })()`);
      const res = layout.result || {};
      const shotPath = join(shotsDir, `chat-${vp.name}.png`);
      ui("screenshot", "--out", shotPath);
      screenshots.push({ name: `chat-${vp.name}.png`, path: shotPath, viewport: `${vp.width}x${vp.height}` });
      if (typeof res.overflow === "number" && res.overflow <= 2 && res.composerVisible) {
        passed++;
      } else {
        failures.push({
          category: "ui-layout",
          severity: "p1",
          key: overnightSignature("ui-layout", vp.name),
          title: `UI layout/overflow check failed on ${vp.name} viewport`,
          detail: JSON.stringify(res),
          scope: vp.name === "mobile-pwa" ? "pwa" : "global",
          owner: "front",
        });
      }
    }

    // 4. Open Settings menu -> Settings dialog -> verify renders without crash + capture screenshot.
    try {
      ui("click", "--name", "You");
      const openSettings = ui("eval", "--js", `(() => {
        const btn = document.querySelector('[role="menu"] [data-menu-key="settings"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (openSettings.result) {
        const shotPath = join(shotsDir, "settings-desktop.png");
        ui("screenshot", "--out", shotPath);
        screenshots.push({ name: "settings-desktop.png", path: shotPath, viewport: "1280x900" });
        passed++;
      } else {
        failures.push({
          category: "ui-settings",
          severity: "p1",
          key: overnightSignature("ui-settings", "open-settings"),
          title: "Settings menu item not reachable from profile menu",
          detail: "Could not locate [role=menu] [data-menu-key=settings].",
          scope: "global",
          owner: "front",
        });
      }
    } catch (error) {
      failures.push({
        category: "ui-settings",
        severity: "p1",
        key: overnightSignature("ui-settings", "click-settings"),
        title: "Settings navigation failed in overnight UI check",
        detail: error instanceof Error ? error.message : String(error),
        scope: "global",
        owner: "front",
      });
    }
  } finally {
    launched.stop();
  }

  return {
    passed,
    failures,
    screenshots,
    notes: `${passed} UI assertions passed, ${screenshots.length} screenshots saved`,
  };
}

function runSecurityContracts({ cwd }) {
  const existing = DEFAULT_SECURITY_TESTS.filter((file) => existsSync(join(cwd, file)));
  if (existing.length === 0) {
    return { passed: 0, failures: [], notes: "no security test files found" };
  }
  const vitestBin = join(cwd, "node_modules", ".bin", "vitest");
  if (!existsSync(vitestBin)) {
    return { passed: 0, failures: [], notes: "skipped (node_modules not installed in checkout)" };
  }
  const run = spawnSync(vitestBin, ["run", ...existing, "--reporter=default"], {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.status === 0) {
    return { passed: existing.length, failures: [], notes: `${existing.length} security/auth test suites passed` };
  }
  return {
    passed: 0,
    failures: [{
      category: "security-tests",
      severity: "p0",
      key: overnightSignature("security-tests", existing.join(",")),
      title: "Overnight security/auth contract suite failed",
      detail: `${run.stdout || ""}\n${run.stderr || ""}`.trim().slice(-600),
      scope: "global",
      owner: "back",
    }],
    notes: `exit ${run.status}`,
  };
}

export async function publishOvernightIssues(failures, { api = github, sha = "HEAD", at = new Date().toISOString(), dryRun = false } = {}) {
  if (!failures.length) return [];
  const existing = dryRun
    ? []
    : (await pages("/issues?state=open&labels=qa:overnight", null, api)).filter((issue) => !issue.pull_request);
  const openKeys = new Set();
  for (const issue of existing) {
    const match = issue.body?.match(/<!-- mausbot-overnight-qa:([a-f\d]{24}) -->/);
    if (match) openKeys.add(match[1]);
  }
  const published = [];
  for (const item of failures) {
    if (openKeys.has(item.key)) continue;
    const labels = [
      "qa:overnight",
      `qa:${item.severity}`,
      `qa:scope:${item.scope || "global"}`,
      `owner:${item.owner || "front"}`,
      "qa:untriaged",
    ];
    const body = [
      `<!-- ${OVERNIGHT_MARKER_PREFIX}${item.key} -->`,
      `Category: \`${item.category}\` | Severity: \`qa:${item.severity}\` | Commit: \`${sha.slice(0, 12)}\` (${at})`,
      item.detail ? `\`\`\`text\n${item.detail}\n\`\`\`` : "",
      `QA-Owner: mausbot-${item.owner || "front"}`,
      "Filed automatically by `scripts/qa/overnight-qa.mjs` against an isolated fixture.",
    ].filter(Boolean).join("\n\n");
    if (dryRun) {
      published.push({ title: `[Overnight QA] ${item.title}`, labels, key: item.key });
      continue;
    }
    const created = await api("/issues", { method: "POST", body: { title: `[Overnight QA] ${item.title}`, body, labels } });
    published.push({ number: created.number, url: created.html_url, title: created.title, key: item.key });
    openKeys.add(item.key);
  }
  return published;
}

async function main() {
  const opts = parseOvernightArgs(process.argv.slice(2));
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const date = startedAt.slice(0, 10);
  const outDir = opts.outDir ?? join(DEFAULT_OUT_BASE, date);
  mkdirSync(outDir, { recursive: true });
  const { sha, branch } = gitHeadInfo(ROOT);

  const layers = [];
  const failures = [];
  let screenshots = [];
  let auditSummary = null;

  if (!opts.skipUi) {
    const uiRes = await runUiJourney({ cwd: ROOT, outDir });
    screenshots = uiRes.screenshots;
    failures.push(...uiRes.failures);
    layers.push({
      name: "Isolated Real-UI Journey (Desktop + Mobile PWA)",
      status: uiRes.failures.length === 0 ? "PASS" : "FAIL",
      passed: uiRes.passed,
      failed: uiRes.failures.length,
      notes: uiRes.notes,
    });
  }

  if (!opts.skipSecurity) {
    const secRes = runSecurityContracts({ cwd: ROOT });
    failures.push(...secRes.failures);
    layers.push({
      name: "Security & Auth Contracts",
      status: secRes.failures.length === 0 ? "PASS" : "FAIL",
      passed: secRes.passed,
      failed: secRes.failures.length,
      notes: secRes.notes,
    });
  }

  if (!opts.skipAudit) {
    const findings = scanCodebaseFindings({ cwd: ROOT });
    const byRule = {};
    let p1Count = 0;
    for (const f of findings) {
      byRule[f.rule] = (byRule[f.rule] || 0) + 1;
      if (f.priority === "p0" || f.priority === "p1") p1Count++;
    }
    auditSummary = { total: findings.length, p1Count, byRule };
    layers.push({
      name: "Codebase Security / UI / Coverage Audit",
      status: p1Count === 0 ? "PASS" : "WARN",
      passed: Math.max(0, 6 - Object.keys(byRule).length),
      failed: p1Count,
      notes: `${findings.length} total findings (${p1Count} P1)`,
    });
  }

  const finishedMs = Date.now();
  const finishedAt = new Date(finishedMs).toISOString();
  const publishedIssues = opts.publishIssues
    ? await publishOvernightIssues(failures, { sha, at: finishedAt, dryRun: opts.dryRun })
    : [];

  const report = {
    date,
    sha,
    branch,
    startedAt,
    finishedAt,
    durationMs: finishedMs - startedMs,
    ok: failures.length === 0,
    layers,
    failures,
    screenshots,
    auditSummary,
    publishedIssues,
  };

  writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const md = summarizeOvernightReport(report);
  writeFileSync(join(outDir, "report.md"), md);
  process.stdout.write(md);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
