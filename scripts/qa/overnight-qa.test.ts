import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIT_RULES,
  DEFAULT_SKINS,
  DEFAULT_VIEWPORTS,
  browserSessionEnv,
  createOvernightGitHubApi,
  extractConsoleErrors,
  overnightSignature,
  parseOvernightArgs,
  publishOvernightIssues,
  resolveGitHubRepository,
  runSecurityContracts,
  runUiJourney,
  stopProcessGroup,
  summarizeOvernightReport,
} from "./overnight-qa.mjs";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("overnight QA runner", () => {
  it("matches control-omb ui launch env on Linux so agent-browser does not relaunch Chrome on viewport commands", () => {
    const linuxEnv = browserSessionEnv(
      { home: "/tmp/h", session: "omb-ui-1234", chrome: "/opt/chrome" },
      { PATH: "/usr/bin" },
      "linux",
    );
    expect(linuxEnv.AGENT_BROWSER_HEADLESS).toBe("1");
    expect(linuxEnv.AGENT_BROWSER_ARGS).toBe("--password-store=basic");
    expect(linuxEnv.AGENT_BROWSER_EXECUTABLE_PATH).toBe("/opt/chrome");

    const ownedEnv = browserSessionEnv(
      { home: "/tmp/h", session: "omb-ui-1234", chrome: "/opt/chrome", ownedChrome: { endpoint: "ws://127.0.0.1:9222/devtools/browser/1", pid: 42 } },
      { PATH: "/usr/bin" },
      "darwin",
    );
    expect(ownedEnv.AGENT_BROWSER_ARGS).toBeUndefined();
    expect(ownedEnv.AGENT_BROWSER_HEADLESS).toBeUndefined();
  });

  it("parses CLI flags cleanly and rejects missing/flag-like --out values and unknown options", () => {
    expect(parseOvernightArgs(["--publish-issues", "--skip-ui", "--dry-run", "--out", "/tmp/qa-out"])).toMatchObject({
      outDir: "/tmp/qa-out",
      publishIssues: true,
      skipUi: true,
      skipSecurity: false,
      skipAudit: false,
      dryRun: true,
    });
    expect(() => parseOvernightArgs(["--out"])).toThrow(/--out requires a directory path/);
    expect(() => parseOvernightArgs(["--out", "--skip-ui"])).toThrow(/--out requires a directory path/);
    expect(() => parseOvernightArgs(["--bogus"])).toThrow(/Unknown option/);
  });

  it("extracts console errors from messages (and fails closed when messages array is absent)", () => {
    expect(extractConsoleErrors({ ok: true, messages: [{ type: "log", text: "ok" }] })).toEqual({ valid: true, errors: [] });
    expect(
      extractConsoleErrors({
        ok: true,
        messages: [
          { type: "warning", text: "warn" },
          { type: "error", text: "Uncaught TypeError" },
          { type: "pageerror", text: "Chunk failed" },
        ],
      }),
    ).toEqual({
      valid: true,
      errors: [
        { type: "error", text: "Uncaught TypeError" },
        { type: "pageerror", text: "Chunk failed" },
      ],
    });
    expect(extractConsoleErrors({ ok: true })).toEqual({ valid: false, errors: [] });
  });

  it("renders a readable markdown morning report with layers, failures, screenshots, and audit counts", () => {
    const md = summarizeOvernightReport({
      date: "2026-12-04",
      sha: "abcdef1234567890",
      branch: "main",
      startedAt: "2026-12-04T17:00:00Z",
      finishedAt: "2026-12-04T17:02:00Z",
      durationMs: 120_000,
      ok: false,
      layers: [
        { name: "Isolated Real-UI Journey", status: "FAIL", passed: 3, failed: 1, notes: "overflow on mobile" },
      ],
      failures: [
        { category: "ui-layout", severity: "p1", title: "Mobile overflow", detail: "overflow=12" },
      ],
      screenshots: [
        { name: "chat-mobile-pwa.png", path: "/tmp/chat-mobile-pwa.png", viewport: "390x844" },
      ],
      auditSummary: { total: 4, p1Count: 1, byRule: { "security-unsafe-html": 1, "ui-listener-leak": 3 } },
      publishedIssues: [{ number: 1900, title: "[Overnight QA] Mobile overflow", url: "https://example.test/1900" }],
    });
    expect(md).toContain("# Overnight QA Report (2026-12-04)");
    expect(md).toContain("FAILURES FOUND");
    expect(md).toContain("Mobile overflow");
    expect(md).toContain("chat-mobile-pwa.png");
    expect(md).toContain("`security-unsafe-html`: 1");
    expect(md).toContain("#1900");
    expect(AUDIT_RULES).toEqual(["fetch-no-timeout", "unguarded-json-parse", "silent-catch-cluster", "untested-hot-module"]);
  });

  it("resizes viewports to 1440x900 + 390x844, covers Mini Apps, Settings, and Daylight skin, captures step errors, and awaits stop()", async () => {
    expect(DEFAULT_VIEWPORTS).toEqual([
      { name: "desktop", width: 1440, height: 900 },
      { name: "mobile-pwa", width: 390, height: 844 },
    ]);
    expect(DEFAULT_SKINS).toEqual(["midnight", "daylight"]);

    const outDir = mkdtempSync(join(tmpdir(), "omb-overnight-ui-"));
    tempDirs.push(outDir);
    const viewportCalls: string[][] = [];
    let currentWidth = 800;
    let currentHeight = 600;
    let currentSkin = "midnight";
    let consoleCalls = 0;
    let stopResolved = false;

    const result = await runUiJourney({
      cwd: outDir,
      outDir,
      launch: async () => ({
        child: new EventEmitter(),
        info: { ui: join(outDir, "ui.json") },
        stop: async () => {
          await new Promise((r) => setTimeout(r, 10));
          stopResolved = true;
        },
      }),
      setViewport: async (_handle, args) => {
        viewportCalls.push(args);
        currentWidth = Number(args[2]);
        currentHeight = Number(args[3]);
      },
      runUi: async (verb, ...args) => {
        if (verb === "snapshot") return { snapshot: "Pepper: hello from fake claude" };
        if (verb === "console") {
          consoleCalls += 1;
          // Emit one error on the initial chat console check and none on the Mini Apps check.
          return consoleCalls === 1
            ? { ok: true, messages: [{ type: "error", text: "Boom in renderer" }] }
            : { ok: true, messages: [] };
        }
        if (verb === "eval") {
          const js = args[1] || "";
          if (js.includes("innerWidth: window.innerWidth") && !js.includes("composerVisible") && !js.includes("panelVisible")) {
            return { result: { innerWidth: currentWidth, innerHeight: currentHeight } };
          }
          if (js.includes("panelVisible")) {
            return { result: { overflow: 0, innerWidth: currentWidth, innerHeight: currentHeight, panelVisible: true } };
          }
          if (js.includes("composerVisible")) {
            return {
              result: {
                skin: currentSkin,
                overflow: 0,
                innerWidth: currentWidth,
                innerHeight: currentHeight,
                composerVisible: true,
              },
            };
          }
          if (js.includes('localStorage.setItem("omb-skin"')) {
            currentSkin = "daylight";
            return { result: currentSkin };
          }
          if (js === "document.documentElement.dataset.skin") {
            return { result: currentSkin };
          }
          if (
            js.includes('data-testid="mini-apps-panel"')
            || js.includes('data-menu-key="settings"')
            || js.includes("data-settings-page-body")
            || js.includes('!dialog || !dialog.checkVisibility?.()')
          ) {
            return { result: true };
          }
        }
        return { ok: true };
      },
    });

    expect(stopResolved).toBe(true);
    expect(viewportCalls).toEqual([
      ["set", "viewport", "1440", "900"],
      ["set", "viewport", "1440", "900"],
      ["set", "viewport", "390", "844"],
      ["set", "viewport", "1440", "900"],
      ["set", "viewport", "1440", "900"],
      ["set", "viewport", "1440", "900"],
    ]);
    expect(result.screenshots.map((s) => `${s.name}:${s.viewport}`)).toEqual([
      "chat-desktop.png:1440x900",
      "chat-mobile-pwa.png:390x844",
      "mini-apps-desktop.png:1440x900",
      "settings-desktop.png:1440x900",
      "settings-desktop-daylight.png:1440x900 (daylight)",
      "chat-desktop-daylight.png:1440x900 (daylight)",
    ]);
    expect(result.passed).toBe(6);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({
      category: "ui-console",
      title: "Renderer emitted 1 console/page error(s) during chat journey",
    });
  });

  it("captures runtime errors in UI chat/viewport/mini-apps/settings/daylight steps into failures instead of crashing", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "omb-overnight-ui-err-"));
    tempDirs.push(outDir);
    let stopped = false;

    const result = await runUiJourney({
      cwd: outDir,
      outDir,
      launch: async () => ({
        child: new EventEmitter(),
        info: { ui: join(outDir, "ui.json") },
        stop: async () => { stopped = true; },
      }),
      setViewport: async () => {
        throw new Error("set viewport failed");
      },
      runUi: async (verb) => {
        if (verb === "console") return { ok: true, messages: [] };
        throw new Error(`unexpected ${verb}`);
      },
    });

    expect(stopped).toBe(true);
    expect(result.failures.map((f) => f.category)).toEqual([
      "ui-chat",
      "ui-layout",
      "ui-layout",
      "ui-mini-apps",
      "ui-settings",
      "ui-layout",
    ]);
  });

  it("waits for child exit on SIGINT and escalates to SIGKILL on process group after grace timeout", async () => {
    const signals: Array<{ pid: number; sig: string }> = [];
    const child = Object.assign(new EventEmitter(), {
      pid: 43210,
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill(sig: string) {
        signals.push({ pid: 43210, sig });
      },
    });
    const stopPromise = stopProcessGroup(child, {
      signal: "SIGINT",
      graceMs: 30,
      platform: "darwin",
      kill: (pid, sig) => {
        signals.push({ pid, sig });
        if (sig === "SIGKILL") {
          child.signalCode = "SIGKILL";
          queueMicrotask(() => child.emit("close", null, "SIGKILL"));
        }
      },
    });
    await stopPromise;
    expect(signals).toEqual([
      { pid: -43210, sig: "SIGINT" },
      { pid: -43210, sig: "SIGKILL" },
    ]);
  });

  it("runs security contracts through local-concurrency slot locking, returns SKIP when vitest is missing, and surfaces timeout errors", () => {
    const missing = runSecurityContracts({
      cwd: "/tmp/no-deps",
      fileExists: (p) => p.endsWith(".test.ts"),
    });
    expect(missing).toMatchObject({ status: "SKIP", passed: 0, failures: [] });

    let receivedLabel = "";
    const passed = runSecurityContracts({
      cwd: "/tmp/ok",
      fileExists: () => true,
      runWithSlot: ({ label }) => {
        receivedLabel = label;
        return { status: 0 };
      },
    });
    expect(receivedLabel).toBe("overnight-security");
    expect(passed).toMatchObject({ status: "PASS", passed: 5, failures: [] });

    const timedOut = runSecurityContracts({
      cwd: "/tmp/timeout",
      fileExists: () => true,
      runWithSlot: () => {
        const err = new Error("spawnSync vitest ETIMEDOUT");
        throw err;
      },
    });
    expect(timedOut.status).toBe("FAIL");
    expect(timedOut.notes).toContain("ETIMEDOUT");
    expect(timedOut.failures[0]!.detail).toContain("ETIMEDOUT");
  });

  it("deduplicates published overnight issues with non-blocking qa:overnight + qa:process labels and supports local gh fallback", async () => {
    const dupKey = overnightSignature("ui-layout", "mobile-pwa");
    const freshKey = overnightSignature("ui-console", "TypeError");
    const posted: Array<Record<string, unknown>> = [];
    const api = vi.fn(async (path: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
      if (path.startsWith("/issues?state=open&labels=qa:overnight")) {
        return [{ number: 88, body: `<!-- mausbot-overnight-qa:${dupKey} -->` }];
      }
      if (path === "/issues" && opts.method === "POST") {
        posted.push(opts.body!);
        return { number: 89, html_url: "https://example.test/89", title: opts.body!.title };
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const out = await publishOvernightIssues(
      [
        { category: "ui-layout", severity: "p1", key: dupKey, title: "Dup", detail: "d", scope: "pwa", owner: "front" },
        { category: "ui-console", severity: "p1", key: freshKey, title: "Console error", detail: "err", scope: "global", owner: "front" },
      ],
      { api, sha: "1234567890abcdef", at: "2026-12-04T18:00:00Z" },
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ number: 89, key: freshKey });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.labels).toEqual([
      "qa:overnight",
      "qa:process",
      "qa:p1",
      "qa:scope:global",
      "owner:front",
      "qa:untriaged",
    ]);

    expect(resolveGitHubRepository(process.cwd(), { GITHUB_REPOSITORY: "MashellHan/MausBot" })).toBe("MashellHan/MausBot");
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const fallbackApi = createOvernightGitHubApi({
      env: { GITHUB_REPOSITORY: "MashellHan/MausBot" },
      exec: ((cmd: string, args: string[]) => {
        execCalls.push({ cmd, args });
        if (args[0] === "--version") return "gh version 2.0.0";
        return Buffer.from(JSON.stringify([{ number: 1 }]));
      }) as never,
    });
    const issues = await fallbackApi("/issues?state=open&labels=qa:overnight");
    expect(issues).toEqual([{ number: 1 }]);
    expect(execCalls[1]).toEqual({
      cmd: "gh",
      args: ["api", "--method", "GET", "/repos/MashellHan/MausBot/issues?state=open&labels=qa:overnight"],
    });
  });
});
