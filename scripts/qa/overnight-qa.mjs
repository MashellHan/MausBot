#!/usr/bin/env node
/**
 * Overnight isolated QA runner for MausBot.
 * Launches zero-touch isolated UI/API/security/audit verification against the latest checkout
 * (never touching the user's live app or ~/.openmausbot data), captures desktop + mobile PWA
 * screenshots, checks console/page errors, horizontal overflow, and Settings reachability,
 * runs security/auth contracts and codebase audits, and writes a structured morning report
 * (JSON + Markdown) under `.omb-scratch/overnight-qa/`.
 *
 * Optional `--publish-issues` files deduplicated non-blocking GitHub issues
 * (`qa:overnight` + `qa:process`) when real runtime UI/security/layout failures are found.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runWithLocalTestSlot } from "../local-concurrency.mjs";
import { github, pages } from "./github.mjs";
import { scanCodebaseFindings } from "./audit.mjs";
import { runDaylightSkinPass, runMiniAppsDesktopCheck } from "./overnight-qa-passes.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const DEFAULT_OUT_BASE = join(ROOT, ".omb-scratch", "overnight-qa");
const LAUNCH_TIMEOUT_MS = 180_000;
const STEP_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 15_000;
const OVERNIGHT_MARKER_PREFIX = "mausbot-overnight-qa:";
const PLATFORM_ENV = ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"];

export const AUDIT_RULES = [
  "fetch-no-timeout",
  "unguarded-json-parse",
  "silent-catch-cluster",
  "untested-hot-module",
];

export const DEFAULT_VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile-pwa", width: 390, height: 844 },
];

export const DEFAULT_SKINS = ["midnight", "daylight"];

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
    if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--out requires a directory path");
      }
      outDir = resolve(value);
      i++;
    } else if (arg === "--publish-issues") publishIssues = true;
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

export function extractConsoleErrors(consoleRes) {
  const raw = Array.isArray(consoleRes?.messages)
    ? consoleRes.messages
    : Array.isArray(consoleRes?.entries)
      ? consoleRes.entries
      : null;
  if (!raw) {
    return { valid: false, errors: [] };
  }
  const errors = raw.filter((entry) => entry?.type === "error" || entry?.type === "pageerror");
  return { valid: true, errors };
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

export function resolveGitHubRepository(cwd = ROOT, env = process.env) {
  const fromEnv = env.GITHUB_REPOSITORY?.trim();
  if (fromEnv && /^[\w.-]+\/[\w.-]+$/.test(fromEnv)) return fromEnv;
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8" }).trim();
    const match = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(remote);
    if (match) return match[1];
  } catch {
    // Fall through to null.
  }
  return null;
}

export function createOvernightGitHubApi({ cwd = ROOT, env = process.env, exec = execFileSync } = {}) {
  if (env.GITHUB_REPOSITORY && (env.GH_TOKEN || env.MAUSBOT_GH_COMMAND)) {
    return github;
  }
  const repository = resolveGitHubRepository(cwd, env);
  if (!repository) {
    throw new Error(
      "Cannot publish overnight QA issues: set GITHUB_REPOSITORY=owner/repo (and GH_TOKEN or MAUSBOT_GH_COMMAND, or run from a GitHub git checkout with `gh` authenticated).",
    );
  }
  let ghCmd = null;
  if (env.MAUSBOT_GH_COMMAND) {
    ghCmd = JSON.parse(env.MAUSBOT_GH_COMMAND);
  } else if (!env.GH_TOKEN) {
    try {
      exec("gh", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 });
      ghCmd = ["gh"];
    } catch {
      throw new Error(
        `Cannot publish overnight QA issues to ${repository}: set GH_TOKEN or MAUSBOT_GH_COMMAND, or install and authenticate GitHub CLI (\`gh auth login\`).`,
      );
    }
  }
  if (!ghCmd && env.GH_TOKEN) {
    const prevRepo = process.env.GITHUB_REPOSITORY;
    return async (path, options) => {
      process.env.GITHUB_REPOSITORY = repository;
      try {
        return await github(path, options);
      } finally {
        if (prevRepo === undefined) delete process.env.GITHUB_REPOSITORY;
        else process.env.GITHUB_REPOSITORY = prevRepo;
      }
    };
  }
  const [command, ...prefix] = ghCmd;
  return async (path, { method = "GET", body, raw = false } = {}) => {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid GitHub path");
    const endpoint = `/repos/${repository}${path}`;
    const result = exec(
      command,
      [...prefix, "api", "--method", method, endpoint, ...(body === undefined ? [] : ["--input", "-"])],
      {
        input: body === undefined ? undefined : JSON.stringify(body),
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    return raw ? result : result.length ? JSON.parse(result.toString("utf8")) : null;
  };
}

function runControlOmbCommand(args, { cwd = ROOT, timeoutMs = STEP_TIMEOUT_MS } = {}) {
  let stdout = "";
  try {
    stdout = execFileSync(
      process.execPath,
      ["--experimental-strip-types", join(cwd, "scripts", "control-omb.ts"), ...args],
      { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
    ).trim();
  } catch (error) {
    const detail = `${error?.stderr || ""}\n${error?.stdout || ""}`.trim() || (error instanceof Error ? error.message : String(error));
    throw new Error(`control-omb ${args.slice(0, 2).join(" ")} failed (exit ${error?.status ?? "error"}): ${detail}`);
  }
  const start = stdout.startsWith("{") ? 0 : stdout.indexOf("\n{") + 1;
  return start >= 0 && stdout.slice(start).startsWith("{") ? JSON.parse(stdout.slice(start)) : { raw: stdout };
}

export function browserSessionEnv(handle, parentEnv = process.env, platform = process.platform) {
  const temp = join(handle.home, "tmp");
  const env = {
    HOME: handle.home,
    USERPROFILE: handle.home,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    PATH: parentEnv.PATH ?? "",
    AGENT_BROWSER_SESSION: handle.session,
    AGENT_BROWSER_NO_WEBMCP: "1",
  };
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value && PLATFORM_ENV.includes(key.toUpperCase())) env[key.toUpperCase()] = value;
  }
  if (!handle.ownedChrome) {
    env.AGENT_BROWSER_HEADLESS = "1";
    // Match `control-omb ui`'s `sessionEnv` launch flags so agent-browser never sees
    // launch-env drift and relaunches Chrome (dropping the mounted page) on Linux.
    env.AGENT_BROWSER_ARGS = platform === "darwin"
      ? "--use-mock-keychain"
      : platform === "linux"
        ? "--password-store=basic"
        : "";
    if (handle.chrome) env.AGENT_BROWSER_EXECUTABLE_PATH = handle.chrome;
  }
  return env;
}

function runAgentBrowserCommand(handlePath, args, { timeoutMs = STEP_TIMEOUT_MS } = {}) {
  const handle = JSON.parse(readFileSync(handlePath, "utf8"));
  const env = browserSessionEnv(handle);
  const attach = handle.ownedChrome?.endpoint ? ["--cdp", handle.ownedChrome.endpoint] : [];
  const output = execFileSync(handle.binary, [...attach, ...args, "--json"], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const parsed = JSON.parse(output);
  if (!parsed?.success) {
    throw new Error(`agent-browser ${args[0]} failed: ${typeof parsed?.error === "string" ? parsed.error : JSON.stringify(parsed?.error)}`);
  }
  return parsed.data;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function waitForCondition(check, { timeoutMs = 10_000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() <= deadline) {
    lastValue = await check();
    if (lastValue) return lastValue;
    await sleep(intervalMs);
  }
  return lastValue;
}

export function stopProcessGroup(child, { signal = "SIGINT", graceMs = STOP_GRACE_MS, platform = process.platform, kill = process.kill } = {}) {
  const send = (sig) => {
    if (child?.pid && platform !== "win32") {
      try {
        kill(-child.pid, sig);
        return;
      } catch {
        // Group may already be gone; fall back to direct child kill.
      }
    }
    try {
      child?.kill?.(sig);
    } catch {
      // Already exited.
    }
  };
  return new Promise((resolveStop) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolveStop();
      return;
    }
    let settled = false;
    let graceTimer;
    let killTimer;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (killTimer) clearTimeout(killTimer);
      child.off?.("close", finish);
      child.off?.("exit", finish);
      resolveStop();
    };
    child.once?.("close", finish);
    child.once?.("exit", finish);
    send(signal);
    graceTimer = setTimeout(() => {
      send("SIGKILL");
      killTimer = setTimeout(finish, 2_000);
      killTimer.unref?.();
    }, graceMs);
    graceTimer.unref?.();
  });
}

function launchIsolatedUi({ cwd = ROOT, launchArgs = ["--simple"] } = {}) {
  return new Promise((resolveLaunch, rejectLaunch) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", join(cwd, "scripts", "control-omb.ts"), "ui", "launch", ...launchArgs],
      { cwd, env: { ...process.env, OMB_UI_E2E: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    let stopPromise = null;
    const stop = () => {
      if (!stopPromise) stopPromise = stopProcessGroup(child, { signal: "SIGINT", graceMs: STOP_GRACE_MS });
      return stopPromise;
    };
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void stop().finally(() => {
        rejectLaunch(new Error(`ui launch timed out after ${LAUNCH_TIMEOUT_MS}ms: ${stderr.slice(-1000)}`));
      });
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
        resolveLaunch({ child, info, stop });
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

async function setAndVerifyViewport({ handle, vp, ui, setViewport = runAgentBrowserCommand }) {
  await setViewport(handle, ["set", "viewport", String(vp.width), String(vp.height)]);
  const observed = await waitForCondition(async () => {
    const probe = await ui("eval", "--js", "({ innerWidth: window.innerWidth, innerHeight: window.innerHeight })");
    const width = probe?.result?.innerWidth;
    return width === vp.width ? probe.result : null;
  }, { timeoutMs: 10_000, intervalMs: 150 });
  if (!observed || observed.innerWidth !== vp.width) {
    const actual = await ui("eval", "--js", "({ innerWidth: window.innerWidth, innerHeight: window.innerHeight })");
    throw new Error(`Viewport resize to ${vp.width}x${vp.height} did not apply (observed ${JSON.stringify(actual?.result ?? null)})`);
  }
  return observed;
}

function viewportLabel(vp) {
  return `${vp.width}x${vp.height}`;
}

export async function runUiJourney({
  cwd,
  outDir,
  launch = launchIsolatedUi,
  runUi,
  setViewport = runAgentBrowserCommand,
  signalTarget = process,
} = {}) {
  const shotsDir = join(outDir, "screenshots");
  mkdirSync(shotsDir, { recursive: true });
  const failures = [];
  const screenshots = [];
  let passed = 0;

  let launched;
  try {
    launched = await launch({ cwd, launchArgs: ["--simple"] });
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
  const ui = runUi ?? ((verb, ...args) => runControlOmbCommand(["ui", verb, "--ui", handle, ...args], { cwd }));

  let handlingSignal = false;
  const onSignal = (signal) => {
    if (handlingSignal) return;
    handlingSignal = true;
    const exitCode = signal === "SIGINT" ? 130 : 143;
    void launched.stop().finally(() => {
      process.exit(exitCode);
    });
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  signalTarget?.once?.("SIGINT", onSigint);
  signalTarget?.once?.("SIGTERM", onSigterm);

  try {
    try {
      await setAndVerifyViewport({ handle, vp: DEFAULT_VIEWPORTS[0], ui, setViewport });
      await ui("type", "--name", "Message Pepper", "--text", "Overnight QA check: reply cleanly");
      await ui("press", "--keys", "Enter");
      await ui("wait-settle", "--timeout", "45");
      const snap = await ui("snapshot");
      if (String(snap?.snapshot || "").includes("hello from fake claude")) {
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
    } catch (error) {
      failures.push({
        category: "ui-chat",
        severity: "p0",
        key: overnightSignature("ui-chat", "send-and-reply-error"),
        title: "Chat journey threw a runtime error in isolated UI",
        detail: error instanceof Error ? error.message : String(error),
        scope: "global",
        owner: "front",
      });
    }

    try {
      const consoleRes = await ui("console");
      const { valid, errors } = extractConsoleErrors(consoleRes);
      if (!valid) {
        failures.push({
          category: "ui-console",
          severity: "p1",
          key: overnightSignature("ui-console", "missing-messages"),
          title: "UI console probe returned no messages array",
          detail: JSON.stringify(consoleRes ?? null).slice(0, 400),
          scope: "global",
          owner: "front",
        });
      } else if (errors.length === 0) {
        passed++;
      } else {
        failures.push({
          category: "ui-console",
          severity: "p1",
          key: overnightSignature("ui-console", String(errors[0]?.text || "error").slice(0, 80)),
          title: `Renderer emitted ${errors.length} console/page error(s) during chat journey`,
          detail: errors.slice(0, 3).map((e) => e.text || JSON.stringify(e)).join(" | "),
          scope: "global",
          owner: "front",
        });
      }
    } catch (error) {
      failures.push({
        category: "ui-console",
        severity: "p1",
        key: overnightSignature("ui-console", "probe-error"),
        title: "UI console error probe failed",
        detail: error instanceof Error ? error.message : String(error),
        scope: "global",
        owner: "front",
      });
    }

    for (const vp of DEFAULT_VIEWPORTS) {
      try {
        await setAndVerifyViewport({ handle, vp, ui, setViewport });
        const layout = await ui("eval", "--js", `(() => {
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
        const res = layout?.result || {};
        const shotPath = join(shotsDir, `chat-${vp.name}.png`);
        await ui("screenshot", "--out", shotPath);
        screenshots.push({ name: `chat-${vp.name}.png`, path: shotPath, viewport: `${vp.width}x${vp.height}` });
        if (res.innerWidth === vp.width && typeof res.overflow === "number" && res.overflow <= 2 && res.composerVisible) {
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
      } catch (error) {
        failures.push({
          category: "ui-layout",
          severity: "p1",
          key: overnightSignature("ui-layout", `${vp.name}-error`),
          title: `UI viewport/layout check failed on ${vp.name}`,
          detail: error instanceof Error ? error.message : String(error),
          scope: vp.name === "mobile-pwa" ? "pwa" : "global",
          owner: "front",
        });
      }
    }

    const desktopVp = DEFAULT_VIEWPORTS[0];
    const desktopViewportText = viewportLabel(desktopVp);

    passed += await runMiniAppsDesktopCheck({
      handle,
      desktopVp,
      desktopViewportText,
      shotsDir,
      ui,
      setViewport,
      setAndVerifyViewport,
      waitForCondition,
      extractConsoleErrors,
      overnightSignature,
      screenshots,
      failures,
    });

    let settingsDialogMounted = false;
    try {
      await setAndVerifyViewport({ handle, vp: desktopVp, ui, setViewport });
      await ui("click", "--name", "You");
      const menuReady = await waitForCondition(async () => {
        const probe = await ui("eval", "--js", `(() => {
          const btn = document.querySelector('[role="menu"] [data-menu-key="settings"]');
          return Boolean(btn && btn.checkVisibility?.());
        })()`);
        return Boolean(probe?.result);
      }, { timeoutMs: 10_000, intervalMs: 150 });
      if (!menuReady) {
        failures.push({
          category: "ui-settings",
          severity: "p1",
          key: overnightSignature("ui-settings", "open-settings"),
          title: "Settings menu item not reachable from profile menu",
          detail: "Timed out waiting for visible [role=menu] [data-menu-key=settings].",
          scope: "global",
          owner: "front",
        });
      } else {
        await ui("eval", "--js", `(() => {
          const btn = document.querySelector('[role="menu"] [data-menu-key="settings"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        const dialogReady = await waitForCondition(async () => {
          const probe = await ui("eval", "--js", `(() => {
            const dialog = document.querySelector('[role="dialog"][data-look="settings"], [data-settings-sheet] [role="dialog"]');
            return Boolean(dialog && dialog.checkVisibility?.() && dialog.querySelector('[data-settings-page-body]'));
          })()`);
          return Boolean(probe?.result);
        }, { timeoutMs: 10_000, intervalMs: 150 });
        if (dialogReady) {
          settingsDialogMounted = true;
          const shotPath = join(shotsDir, "settings-desktop.png");
          await ui("screenshot", "--out", shotPath);
          screenshots.push({ name: "settings-desktop.png", path: shotPath, viewport: desktopViewportText });
          passed++;
        } else {
          failures.push({
            category: "ui-settings",
            severity: "p1",
            key: overnightSignature("ui-settings", "settings-dialog-mount"),
            title: "Settings dialog did not mount after clicking Settings menu item",
            detail: "Timed out waiting for visible [role=dialog][data-look=settings] with [data-settings-page-body].",
            scope: "global",
            owner: "front",
          });
        }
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

    passed += await runDaylightSkinPass({
      handle,
      desktopVp,
      desktopViewportText,
      shotsDir,
      settingsDialogMounted,
      ui,
      setViewport,
      setAndVerifyViewport,
      waitForCondition,
      overnightSignature,
      screenshots,
      failures,
    });
  } finally {
    signalTarget?.off?.("SIGINT", onSigint);
    signalTarget?.off?.("SIGTERM", onSigterm);
    await launched.stop();
  }

  return {
    passed,
    failures,
    screenshots,
    notes: `${passed} UI assertions passed, ${screenshots.length} screenshots saved`,
  };
}

export function runSecurityContracts({
  cwd = ROOT,
  runWithSlot = runWithLocalTestSlot,
  fileExists = existsSync,
  env = process.env,
} = {}) {
  const existing = DEFAULT_SECURITY_TESTS.filter((file) => fileExists(join(cwd, file)));
  if (existing.length === 0) {
    return { status: "SKIP", passed: 0, failures: [], notes: "no security test files found" };
  }
  const vitestBin = join(cwd, "node_modules", ".bin", "vitest");
  if (!fileExists(vitestBin)) {
    return { status: "SKIP", passed: 0, failures: [], notes: "skipped (node_modules not installed in checkout)" };
  }
  let capturedStdout = "";
  let capturedStderr = "";
  let runError = null;
  let exitStatus = 1;
  try {
    const outcome = runWithSlot({
      commandArgs: [vitestBin, "run", ...existing, "--reporter=default"],
      label: "overnight-security",
      cwd,
      env,
      spawn: (cmd, args, opts) => {
        const res = execCaptured(cmd, args, { ...opts, timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
        capturedStdout = res.stdout || "";
        capturedStderr = res.stderr || "";
        if (res.error) runError = res.error;
        return res;
      },
    });
    exitStatus = outcome.status;
  } catch (error) {
    runError = error;
    exitStatus = null;
  }
  if (exitStatus === 0 && !runError) {
    return { status: "PASS", passed: existing.length, failures: [], notes: `${existing.length} security/auth test suites passed` };
  }
  const detailParts = [
    runError ? (runError instanceof Error ? runError.message : String(runError)) : "",
    `${capturedStdout}\n${capturedStderr}`.trim(),
  ].filter(Boolean);
  return {
    status: "FAIL",
    passed: 0,
    failures: [{
      category: "security-tests",
      severity: "p0",
      key: overnightSignature("security-tests", existing.join(",")),
      title: "Overnight security/auth contract suite failed",
      detail: detailParts.join("\n").slice(-600),
      scope: "global",
      owner: "back",
    }],
    notes: runError ? `error: ${runError instanceof Error ? runError.message : String(runError)}` : `exit ${exitStatus}`,
  };
}

function execCaptured(cmd, args, opts) {
  try {
    const stdout = execFileSync(cmd, args, { ...opts, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error?.status === "number" ? error.status : null,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
      stderr: typeof error?.stderr === "string" ? error.stderr : "",
      error: typeof error?.status === "number" ? undefined : error,
    };
  }
}

export async function publishOvernightIssues(failures, { api, cwd = ROOT, env = process.env, sha = "HEAD", at = new Date().toISOString(), dryRun = false } = {}) {
  if (!failures.length) return [];
  const client = dryRun ? null : (api ?? createOvernightGitHubApi({ cwd, env }));
  const existing = dryRun
    ? []
    : (await pages("/issues?state=open&labels=qa:overnight", null, client)).filter((issue) => !issue.pull_request);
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
      "qa:process",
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
      "Filed automatically by `scripts/qa/overnight-qa.mjs` against an isolated fixture (`qa:overnight` + `qa:process` non-blocking triage lane; does not hold unrelated PR merges until triaged by Lead).",
    ].filter(Boolean).join("\n\n");
    if (dryRun) {
      published.push({ title: `[Overnight QA] ${item.title}`, labels, key: item.key });
      continue;
    }
    const created = await client("/issues", { method: "POST", body: { title: `[Overnight QA] ${item.title}`, body, labels } });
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
      status: secRes.status,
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
    const totalRules = new Set([...AUDIT_RULES, ...Object.keys(byRule)]).size;
    layers.push({
      name: "Codebase Security / UI / Coverage Audit",
      status: p1Count === 0 ? "PASS" : "WARN",
      passed: Math.max(0, totalRules - Object.keys(byRule).length),
      failed: p1Count,
      notes: `${findings.length} total findings (${p1Count} P1)`,
    });
  }

  const finishedMs = Date.now();
  const finishedAt = new Date(finishedMs).toISOString();
  const publishedIssues = opts.publishIssues
    ? await publishOvernightIssues(failures, { cwd: ROOT, sha, at: finishedAt, dryRun: opts.dryRun })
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
