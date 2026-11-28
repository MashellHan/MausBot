// Full-app regression through the existing disposable browser harness. No
// real provider, OAuth account, MCP package, or user data is used.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { BOT_ROLES } from "../../src/lib/bot-roles.ts";
import { LAST_CONVERSATION_KEY } from "../../src/lib/last-conversation.ts";
import { runControlOmb } from "../control-omb.ts";
import { agentBrowser, sessionEnv, UI_TOOLS_DIR, type UiHandle } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const forced = process.env.OMB_UI_E2E === "1";
const enabled = forced || Boolean(binary);
if (!enabled) console.log("skipping bot tools UI e2e: no agent-browser; set OMB_UI_E2E=1 to install the pinned release");
const LAUNCH_TIMEOUT_MS = forced && !binary ? 600_000 : 180_000;
const PHASE_PREFIX = "QA507_PHASE:";
const LAUNCH_PHASES = new Set([
  "browser-ensure", "browser-ready", "fixture-start", "fixture-ready", "fixture-configured",
  "preview-start", "preview-ready", "browser-open-start", "chrome-start", "chrome-ready",
  "browser-cdp-ready", "preview-mounted", "browser-opened",
]);

function readLaunchPhases(onPhase: (phase: string) => void): (chunk: string) => void {
  let tail = "";
  return (chunk) => {
    const lines = (tail + chunk).split("\n");
    tail = (lines.pop() ?? "").slice(-64);
    for (const line of lines) {
      const phase = line.startsWith(PHASE_PREFIX) ? line.slice(PHASE_PREFIX.length).trim() : "";
      if (LAUNCH_PHASES.has(phase)) onPhase(phase);
    }
  };
}

function boundedOriginalStack(original: unknown): { kind: string; stack: string[] } {
  const kind = original instanceof Error && /^(?:Error|AssertionError|ControlOmbError|TypeError|TimeoutError)$/.test(original.name)
    ? original.name : "Error";
  const frames: string[] = [];
  if (!(original instanceof Error) || original.name !== kind || original.message.length > 2_048) return { kind, stack: frames };
  const stack = original.stack ?? "";
  const prefix = original.message ? `${kind}: ${original.message}\n` : `${kind}\n`;
  if (!stack.startsWith(prefix)) return { kind, stack: frames };
  const inspected = stack.slice(prefix.length, prefix.length + 8_192);
  const truncated = stack.length > prefix.length + inspected.length;
  const location = /(?:scripts[\\/](?:testing[\\/](?:bot-tools-ui\.e2e\.test|control-omb-ui)\.ts|control-omb\.ts)|server[\\/]testing[\\/]cleanup\.ts):[0-9]{1,6}:[0-9]{1,6}\)?$/;
  for (let start = 0; start < inspected.length && frames.length < 8;) {
    const newline = inspected.indexOf("\n", start);
    if (newline < 0 && truncated) break;
    const end = newline < 0 ? inspected.length : newline;
    if (end - start <= 512) {
      const line = inspected.slice(start, end).trimEnd();
      if (/^\s+at /.test(line)) {
        const match = line.match(location);
        if (match) {
          const frame = match[0].replaceAll("\\", "/").replace(/\)$/, "");
          if (frame.length <= 120) frames.push(frame);
        }
      }
    }
    if (newline < 0) break;
    start = newline + 1;
  }
  return { kind, stack: frames };
}

it("keeps renderer phase and failure diagnostics bounded", () => {
  const phases: string[] = [];
  const read = readLaunchPhases((phase) => phases.push(phase));
  read("unrelated output\nQA507_PH");
  read("ASE:fixture-ready\nQA507_PHASE:private-value\n");
  expect(phases).toEqual(["fixture-ready"]);
  const original = new Error("private chat and token must not enter the diagnostic");
  original.stack = `Error: ${original.message}\n    at probe (/tmp/root/scripts/testing/bot-tools-ui.e2e.test.ts:83:4)\n    at private DOM content`;
  expect(boundedOriginalStack(original)).toEqual({ kind: "Error", stack: ["scripts/testing/bot-tools-ui.e2e.test.ts:83:4"] });
  const forged = new Error("private text\n    at forged (/tmp/root/scripts/testing/bot-tools-ui.e2e.test.ts:7:1)");
  forged.stack = `Error: ${forged.message}\n    at actual (/tmp/root/scripts/testing/control-omb-ui.ts:84:2)`;
  expect(boundedOriginalStack(forged)).toEqual({ kind: "Error", stack: ["scripts/testing/control-omb-ui.ts:84:2"] });
  const oversized = new Error(`private scripts/testing/bot-tools-ui.e2e.test.ts:${"9".repeat(10_000)}:1`);
  oversized.stack = `Error: ${oversized.message}\n    at actual (/tmp/root/scripts/testing/control-omb-ui.ts:84:2)`;
  expect(boundedOriginalStack(oversized)).toEqual({ kind: "Error", stack: [] });
  const many = new Error("bounded");
  many.stack = `Error: bounded\n    at invalid (/tmp/root/scripts/testing/bot-tools-ui.e2e.test.ts:${"9".repeat(200)}:1)\n${Array.from({ length: 20 }, (_, i) => `    at frame (/tmp/root/scripts/testing/bot-tools-ui.e2e.test.ts:${i + 1}:2)`).join("\n")}`;
  expect(boundedOriginalStack(many).stack).toEqual(Array.from({ length: 8 }, (_, i) => `scripts/testing/bot-tools-ui.e2e.test.ts:${i + 1}:2`));
  many.stack = `Error: bounded\n${"x".repeat(8_192)}\n    at hidden (/tmp/root/scripts/testing/control-omb-ui.ts:84:2)`;
  expect(boundedOriginalStack(many)).toEqual({ kind: "Error", stack: [] });
});

interface FixtureInfo { ui: string; url: string; dataDir: string; logPath: string }
interface SavedBot { id: string; name: string; soul?: string; mcpServers?: string[]; computer?: string; browser?: boolean }

const DIAGNOSTIC_LIMIT = 64 * 1024;

function launcherExitKind(stderr: string): string {
  if (/agent-browser open did not finish within \d{1,6}ms\b/.test(stderr)) return "browser-open-deadline";
  if (stderr.includes("agent-browser open failed: Operation timed out.")) return "browser-open-timeout";
  if (stderr.includes("agent-browser open failed:")) return "browser-open-failed";
  return "launcher-exit";
}

function waitForUiLauncher(child: Pick<ChildProcess, "stdout" | "stderr" | "once" | "off">,
  deadlineMs: number, onPhase: (phase: string) => void): Promise<FixtureInfo> {
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", phase = "launcher-spawned";
    const readPhases = readLaunchPhases((name) => { phase = name; onPhase(name); });
    const cleanup = () => {
      clearTimeout(deadline);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const fail = (kind: string, exit?: number | NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`UI launcher ${kind} at ${phase}${exit == null ? "" : ` (${exit})`}`));
    };
    const onStdout = (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (stdout.length > DIAGNOSTIC_LIMIT) { fail("invalid-handle"); return; }
      let info: Partial<FixtureInfo> | null;
      try { info = JSON.parse(stdout); } catch { return; }
      if (!info || typeof info.ui !== "string" || typeof info.url !== "string"
        || typeof info.dataDir !== "string" || typeof info.logPath !== "string") { fail("invalid-handle"); return; }
      cleanup();
      resolve({ ui: info.ui, url: info.url, dataDir: info.dataDir, logPath: info.logPath });
    };
    const onStderr = (chunk: Buffer | string) => {
      const text = String(chunk);
      readPhases(text);
      stderr = (stderr + text).slice(-4_096);
    };
    const onError = () => fail("launcher-spawn-failed");
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => fail(launcherExitKind(stderr), signal ?? code);
    const deadline = setTimeout(() => fail("readiness-deadline"), deadlineMs);
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

it.each(["handle", "exit", "spawn", "deadline"] as const)("releases renderer readiness resources on %s", async (end) => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  try {
    const pending = waitForUiLauncher(child, 100, () => {});
    const handle = { ui: "fixture.json", url: "http://127.0.0.1:1", dataDir: "fixture-data", logPath: "fixture.log" };
    const expected = { handle: "", exit: "browser-open-failed at browser-open-start (1)", spawn: "launcher-spawn-failed at browser-open-start", deadline: "readiness-deadline at browser-open-start" };
    const result = end === "handle" ? expect(pending).resolves.toEqual(handle)
      : expect(pending).rejects.toThrow(new Error(`UI launcher ${expected[end]}`));
    child.stderr.write("QA507_PHASE:browser-open-start\nagent-browser open failed: private fixture text\n");
    if (end === "handle") {
      child.stdout.write("{");
      child.stdout.write(JSON.stringify(handle).slice(1));
    } else if (end === "exit") child.emit("exit", 1, null);
    else if (end === "spawn") child.emit("error", new Error("private fixture text"));
    else await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(child.stdout.listenerCount("data")).toBe(0);
    expect(child.stderr.listenerCount("data")).toBe(0);
    expect(child.listenerCount("error")).toBe(0);
    expect(child.listenerCount("exit")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(launcherExitKind("agent-browser open failed: Operation timed out. Private suffix")).toBe("browser-open-timeout");
    expect(launcherExitKind("agent-browser open did not finish within 120000ms; private suffix")).toBe("browser-open-deadline");
    expect(launcherExitKind("private launcher text")).toBe("launcher-exit");
  } finally {
    vi.useRealTimers();
  }
});

async function boundedFixtureJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
  if (!response.ok || !response.body) return { status: response.status };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > DIAGNOSTIC_LIMIT) { void reader.cancel().catch(() => {}); return { unavailable: "too-large" }; }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function boundedFixtureFile(path: string): unknown {
  if (statSync(path).size > DIAGNOSTIC_LIMIT) return { unavailable: "too-large" };
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function grantState(raw: unknown, botId: string) {
  if (raw && typeof raw === "object" && ("status" in raw || "unavailable" in raw)) return raw;
  const rows = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? (raw as { bots?: unknown }).bots : null;
  const bot = Array.isArray(rows) ? rows.find((row) => row && typeof row === "object" && row.id === botId) as Record<string, unknown> | undefined : undefined;
  if (!bot) return { found: false };
  const grants = !Object.hasOwn(bot, "mcpServers") ? "inherit"
    : bot.mcpServers === null ? "null"
      : Array.isArray(bot.mcpServers) ? bot.mcpServers.filter((name): name is string => typeof name === "string").slice(0, 4)
        : "invalid";
  return { found: true, busy: bot.busy === true, grants };
}

describe("bot setup and tools in the real renderer", () => {
  let child: ChildProcess | undefined;
  let info: FixtureInfo;
  afterAll(async () => {
    if (child?.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
  });

  (enabled ? it : it.skip)("makes bots at once, configures per-bot MCP access, and recovers a rejected ready-made bot", async () => {
    const startedAt = performance.now();
    const elapsedMs = () => Math.min(900_000, Math.max(0, Math.round(performance.now() - startedAt)));
    let lastPhase = "launcher-spawned";
    let ready = false;
    const reported = new Set<string>();
    const phase = (name: string) => {
      if (reported.has(name) || (ready && name !== "handle-ready")
        || (name !== "launcher-spawned" && name !== "handle-ready" && !LAUNCH_PHASES.has(name))) return;
      reported.add(name);
      lastPhase = name;
      ready = name === "handle-ready";
      try {
        console.error("QA507 renderer phase", JSON.stringify({ phase: name, elapsedMs: elapsedMs(), ready,
          binaryResolvedAtStart: Boolean(binary) }));
      } catch {}
    };
    try {
    // Windows kill("SIGINT") terminates immediately instead of delivering a
    // catchable signal. Ask the disposable launcher to run its normal cleanup.
    const launcher = new URL("./control-omb-ui.ts", import.meta.url).href;
    const bootstrap = `import { launchUi } from ${JSON.stringify(launcher)};
      process.on('message', message => { if (message === 'stop') process.emit('SIGINT'); });
      const onPhase = (phase) => process.stderr.write('QA507_PHASE:' + phase + '\\n');
      try { await launchUi(["--simple"], process.env, process, { onPhase }); } finally { process.disconnect(); }`;
    child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", bootstrap], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    phase("launcher-spawned");
    info = await waitForUiLauncher(child, LAUNCH_TIMEOUT_MS + 120_000, phase);
    phase("handle-ready");
    const browser = JSON.parse(readFileSync(info.ui, "utf8")) as UiHandle;
    await agentBrowser(browser.binary, sessionEnv(browser), ["set", "viewport", "1280", "900"], 60_000);
    const ui = (verb: string, ...args: string[]) => runControlOmb(["ui", verb, "--ui", info.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const click = (name: string) => ui("click", "--name", name);
    const press = (keys: string) => ui("press", "--keys", keys);
    const bots = async (): Promise<SavedBot[]> => (await fetch(`${info.url}/api/bots`).then((response) => response.json())).bots;
    const diagnosticEval = async (js: string): Promise<unknown> => {
      const handle = JSON.parse(readFileSync(info.ui, "utf8")) as UiHandle;
      return (await agentBrowser(handle.binary, sessionEnv(handle), ["eval", js], 2_000)).result;
    };
    const snapshot = async () => (await ui("snapshot")).snapshot as string;
    const computerSettings = '[data-computer-panel] button[aria-label="Bot settings"]';
    const botPanelVisible = () => evaluate("Boolean(document.querySelector('#bot-panel')?.getClientRects().length)");
    const openBotSettings = async () => {
      if (await botPanelVisible()) return;
      try {
        await expect.poll(() => evaluate(`(() => {
          const pill = document.querySelector('[data-chathead-pill]');
          if (pill && pill.getAttribute('aria-expanded') !== 'true') pill.click();
          const button = document.querySelector(${JSON.stringify(computerSettings)});
          const panel = button?.closest('[data-computer-panel]');
          if (!button || !panel || panel.getAnimations().some(animation => animation.playState === 'running')) return false;
          const { x, y, width, height } = button.getBoundingClientRect();
          return width > 0 && height > 0 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        })()`), { timeout: 10_000 }).toBe(true);
      } catch (original) {
        const probe = await diagnosticEval(`(() => {
          const button = document.querySelector(${JSON.stringify(computerSettings)});
          const panel = button?.closest('[data-computer-panel]');
          const rect = button?.getBoundingClientRect();
          const hit = rect && rect.width > 0 && rect.height > 0 ? document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) : null;
          return {
            hasButton: Boolean(button),
            panelCount: document.querySelectorAll('[data-computer-panel]').length,
            runningAnims: panel ? panel.getAnimations().filter(a => a.playState === 'running').length : null,
            rect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : null,
            hitTag: hit?.tagName?.toLowerCase() ?? null,
            hitInButton: Boolean(button && hit && button.contains(hit)),
          };
        })()`).catch((err: unknown) => ({ unavailable: err instanceof Error ? err.name : "ProbeError" }));
        console.error("openBotSettings pre-click diagnostic", JSON.stringify(probe));
        throw original;
      }
      await agentBrowser(browser.binary, sessionEnv(browser), ["click", computerSettings]);
      await expect.poll(botPanelVisible, { timeout: 10_000 }).toBe(true);
      await expect.poll(() => evaluate(`(() => {
        const panel = document.querySelector('#bot-panel');
        if (!panel || panel.getAnimations().some(animation => animation.playState === 'running')) return false;
        const { x, y, width, height } = panel.getBoundingClientRect();
        return width > 0 && height > 0 && x >= 0 && x + width <= innerWidth;
      })()`), { timeout: 10_000 }).toBe(true);
    };
    const appsEntryState = (expectedBotName: string) => diagnosticEval(`(() => {
      const panel = document.querySelector('#bot-panel');
      const gear = document.querySelector('[data-panel-gear]');
      const pill = document.querySelector('[data-chathead-pill]');
      const page = panel?.querySelector('[data-panel-page-view]')?.getAttribute('data-panel-page-view') ?? null;
      const tab = panel?.querySelector('[data-panel-tab][aria-selected="true"]')?.getAttribute('data-panel-tab') ?? null;
      const mode = localStorage.getItem('omb-interface-mode');
      return {
        mode: mode === 'raw' || mode === 'simple' || mode === 'advanced' ? mode : null,
        viewport: { width: innerWidth, height: innerHeight },
        panel: { exists: !!panel, visible: !!panel?.getClientRects().length,
          botMatchesExpected: panel?.querySelector('#bot-settings-title')?.textContent?.trim() === ${JSON.stringify(expectedBotName)} },
        pill: { expanded: pill?.getAttribute('aria-expanded') ?? null,
          botMatchesExpected: pill?.querySelector(':scope > span[dir="auto"]')?.textContent?.trim() === ${JSON.stringify(expectedBotName)} },
        gear: { count: document.querySelectorAll('[data-panel-gear]').length, inPanel: !!panel?.contains(gear), visible: !!gear?.getClientRects().length },
        page: page?.slice(0, 32) ?? null, tab: tab?.slice(0, 32) ?? null,
        settings: !!panel?.querySelector('[data-panel-settings]'), apps: !!panel?.querySelector('[data-panel-page="apps"]'),
        computerPanel: !!document.querySelector('[data-computer-panel]')?.getClientRects().length,
      };
    })()`);
    const openApps = async (expectedBotName: string) => {
      let afterGear: unknown;
      try {
        await openBotSettings();
        await expect.poll(() => evaluate("(() => { const gear = document.querySelector('[data-panel-gear]'); gear?.click(); return Boolean(gear); })()"), { timeout: 10_000 }).toBe(true);
        afterGear = await appsEntryState(expectedBotName).catch((error: unknown) => ({ unavailable: error instanceof Error ? error.name : "UiReadError" }));
        await expect.poll(() => evaluate("Boolean(document.querySelector('[data-panel-page=\"apps\"]'))"), { timeout: 10_000 }).toBe(true);
      } catch (original) {
        try {
          const afterWait = await appsEntryState(expectedBotName).catch((error: unknown) => ({ unavailable: error instanceof Error ? error.name : "UiReadError" }));
          console.error("Apps entry failure diagnostic", JSON.stringify({ afterGear, afterWait }));
        } catch {}
        throw original;
      }
      await evaluate("document.querySelector('[data-panel-page=\"apps\"]').click(); true");
      await expect.poll(snapshot, { timeout: 10_000 }).toContain("Connect another app");
    };
    const reviewReadyBot = async (name: string, title: string) => {
      await click("New or share");
      await click("Templates");
      await expect.poll(snapshot, { timeout: 20_000 }).toContain(`Add ${name}, ${title}`);
      await click(`Add ${name}, ${title}`);
      await expect.poll(snapshot, { timeout: 10_000 }).toContain("Starting role");
    };
    const dialogCount = () => evaluate("document.querySelectorAll('[role=dialog]').length");
    const original = await bots();

    // Hold creation in this disposable browser: New bot again while the first
    // is in flight must not make a second bot, and no dialog opens either time.
    await evaluate(`(() => {
      const fetch = window.fetch.bind(window);
      window.botCreateRequests = 0;
      window.fetch = (input, init) => {
        if (String(input) === '/api/bots' && init?.method === 'POST') {
          window.botCreateRequests++;
          return new Promise(resolve => {
            window.releaseBotCreation = () => { window.fetch = fetch; resolve(fetch(input, init)); };
          });
        }
        return fetch(input, init);
      };
      return true;
    })()`);
    await press("Control+n");
    await expect.poll(() => evaluate("window.botCreateRequests"), { timeout: 10_000 }).toBe(1);
    await press("Control+n");
    expect(await dialogCount()).toBe(0);
    await evaluate("window.releaseBotCreation(); true");
    await expect.poll(async () => (await bots()).length, { timeout: 10_000 }).toBe(original.length + 1);
    expect(await evaluate("window.botCreateRequests")).toBe(1);
    const created = (await bots()).filter((bot) => !original.some((old) => old.id === bot.id));
    expect(created).toHaveLength(1);
    expect(original.map((bot) => bot.name)).not.toContain(created[0].name);
    expect(created[0].computer).toBe(original[0].computer);
    expect(created[0].browser).toBe(original[0].browser);
    // Its chat is open, ready for the first message.
    await expect.poll(() => evaluate("document.activeElement?.getAttribute('aria-label')"), { timeout: 10_000 }).toBe(`Message ${created[0].name}`);
    expect(await dialogCount()).toBe(0);

    // Give the selected disposable bot real usage so its header shortcut
    // exercises the same external open action as the shipped chat header.
    await runControlOmb(["send", "--bot", created[0].id, "--text", "Reply briefly for the sidebar test.", "--url", info.url]);
    expect((await runControlOmb(["wait", "--bot", created[0].id, "--timeout", "20", "--url", info.url]) as { status: string }).status).toBe("settled");
    await openApps(created[0].name);
    expect(await evaluate("Boolean(document.querySelector('[data-simple-mcp]'))")).toBe(false);
    const settingsPage = () => evaluate("document.querySelector('[data-settings-page][aria-current=\"page\"]')?.getAttribute('data-settings-page') ?? null");
    const searchValue = () => evaluate("document.querySelector('[data-settings-search]')?.value ?? null");
    const settleButton = async (
      surfaceSelector: string | null,
      buttonSelector: string,
      match?: string,
    ) => {
      await evaluate("delete window.__qa507SettleRect; true");
      await expect.poll(() => evaluate(`(() => {
        const surface = ${surfaceSelector ? `document.querySelector(${JSON.stringify(surfaceSelector)})` : "null"};
        if (surface && surface.getAnimations().some((animation) => animation.playState === 'running')) {
          window.__qa507SettleRect = null;
          return false;
        }
        const matches = ${match
          ? `[...document.querySelectorAll(${JSON.stringify(buttonSelector)})].filter((node) => node.textContent.trim() === ${JSON.stringify(match)} && node instanceof HTMLElement && !node.disabled && node.checkVisibility())`
          : `[...document.querySelectorAll(${JSON.stringify(buttonSelector)})].filter((node) => node instanceof HTMLElement && !node.disabled && node.checkVisibility())`};
        if (matches.length !== 1) {
          window.__qa507SettleRect = null;
          return false;
        }
        const button = matches[0];
        const { left, top, width, height } = button.getBoundingClientRect();
        if (width <= 0 || height <= 0 || top < 0 || top + height > innerHeight) {
          window.__qa507SettleRect = null;
          return false;
        }
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        if (hit !== button && !button.contains(hit)) {
          window.__qa507SettleRect = null;
          return false;
        }
        const next = [Math.round(left), Math.round(top), Math.round(width), Math.round(height)].join(',');
        const stable = window.__qa507SettleRect === next;
        window.__qa507SettleRect = next;
        return stable;
      })()`), { timeout: 10_000, interval: 50 }).toBe(true);
    };
    // The panel's Usage row shows what this bot has spent and opens Settings on Spending, in Advanced mode.
    const openPanelUsage = async () => {
      await openBotSettings();
      // Back out of any page to the panel's tabs, then to Details.
      await expect.poll(() => evaluate(`(() => {
        const back = document.querySelector('[data-panel-back]');
        if (back) { back.click(); return false; }
        if (document.querySelector('[data-panel-tabpanel="details"]')) return true;
        [...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim() === 'Details')?.click();
        return false;
      })()`), { timeout: 10_000 }).toBe(true);
      await expect.poll(() => evaluate(`Boolean(document.querySelector('#bot-panel [data-panel-item="usage"]')?.textContent?.includes('$0.01'))`), { timeout: 10_000 }).toBe(true);
      await settleButton("#bot-panel", '#bot-panel [data-panel-item="usage"]');
      const state = await ui("snapshot", "--interactive");
      const cost = Object.entries(state.refs as Record<string, { role: string; name: string }>)
        .filter(([, entry]) => entry.role === "button" && entry.name.startsWith("Usage") && entry.name.includes("$0.01"));
      expect(cost).toHaveLength(1);
      await ui("click", "--ref", `@${cost[0][0]}`);
      try {
        await expect.poll(settingsPage, { timeout: 15_000 }).toBe("usage");
      } catch (original) {
        const diag = await diagnosticEval(`(() => ({
          usagePage: document.querySelector('[data-settings-page-open]')?.getAttribute('data-settings-page-open') ?? null,
          settingsSheet: Boolean(document.querySelector('[data-settings-sheet]')),
          screenUnavailable: Boolean(document.querySelector('[data-screen-unavailable]')),
          panelOpen: Boolean(document.querySelector('#bot-panel')?.getClientRects().length),
          detailsPanel: Boolean(document.querySelector('[data-panel-tabpanel="details"]')),
          mode: localStorage.getItem('omb-interface-mode'),
        }))()`).catch(() => null);
        console.error("Usage navigation failure diagnostic", JSON.stringify({ costRef: cost[0][0], diag }));
        throw original;
      }
    };
    // The bot panel's close button has the same name, so press the one in the Settings dialog.
    const closeSettings = async () => {
      await evaluate("document.querySelector('[data-settings-search]').closest('[role=dialog]').querySelector('button[aria-label=\"Close settings\"]').click(); true");
      await expect.poll(() => evaluate("Boolean(document.querySelector('[data-settings-search]'))"), { timeout: 10_000 }).toBe(false);
      await evaluate(`(async () => {
        const { setInterfaceMode } = await import('/src/lib/interface-mode.ts');
        setInterfaceMode('simple');
        return true;
      })()`);
    };
    await openPanelUsage();
    await ui("screenshot", "--out", `${info.logPath}.settings.png`);
    const search = await ui("snapshot", "--interactive");
    const searchRef = Object.entries(search.refs as Record<string, { role: string; name: string }>)
      .find(([, entry]) => entry.role === "textbox" && entry.name === "Search settings");
    expect(searchRef).toBeDefined();
    await ui("type", "--ref", `@${searchRef![0]}`, "--text", "standing");
    expect(await searchValue()).toBe("standing");
    await closeSettings();
    await openPanelUsage(); // a stale search must not hide an external target
    expect(await searchValue()).toBe("");
    await closeSettings();

    // Add the server where every app is added, from the panel's Connect another app.
    await openApps(created[0].name);
    await evaluate(`document.querySelector('[data-panel-link="add-app"]').click(); true`);
    const mcpFilter = () => evaluate("document.querySelector('[data-apps-filter=mcp]')?.getAttribute('aria-pressed')");
    await expect.poll(mcpFilter, { timeout: 10_000 }).toMatch(/^(?:true|false)$/);
    if ((await mcpFilter()) !== "true") {
      await settleButton('[data-tour="apps-panel"]', '[data-apps-filter="mcp"]');
      await click("MCP servers");
    }
    await expect.poll(mcpFilter, { timeout: 10_000 }).toBe("true");
    await settleButton('[data-tour="apps-panel"]', '[data-mcp-servers] button', "Add MCP server");
    await click("Add MCP server");
    await expect.poll(() => evaluate("Boolean(document.querySelector('textarea[aria-label=\"Server link or setup command\"]'))"), { timeout: 10_000 }).toBe(true);
    const pasted = await ui("snapshot", "--interactive");
    const textarea = Object.entries(pasted.refs as Record<string, { role: string; name: string }>)
      .find(([, entry]) => entry.role === "textbox" && entry.name === "Server link or setup command");
    expect(textarea).toBeDefined();
    await ui("type", "--ref", `@${textarea![0]}`, "--text", JSON.stringify({ mcpServers: {
      fixture: { command: process.execPath, args: ["-e", "process.exit(0)"] },
    } }));
    // The composer's Add shares the name: press the one beside the pasted setup.
    await evaluate(`(() => {
      for (let box = document.querySelector('textarea[aria-label="Server link or setup command"]'); box; box = box.parentElement) {
        const add = [...box.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Add');
        if (add) { add.click(); return true; }
      }
      return false;
    })()`);
    const registry = async () => (await fetch(`${info.url}/api/mcp/servers`).then((response) => response.json())).servers;
    // It exits before answering, so it is saved but stays off, with the reason on its row.
    await expect.poll(registry, { timeout: 10_000 }).toMatchObject([{ name: "fixture", enabled: false }]);
    await expect.poll(() => evaluate("document.body.textContent.includes(\"Saved, but off: the test failed.\")"), { timeout: 20_000 }).toBe(true);
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("Turn fixture on");
    await settleButton('[data-tour="apps-panel"]', '[data-mcp-servers] button[aria-label="Turn fixture on"]');
    await click("Turn fixture on");
    await expect.poll(registry, { timeout: 10_000 }).toMatchObject([{ name: "fixture", enabled: true }]);
    await press("Escape");
    const useFixture = `${created[0].name} can use fixture`;
    const fixtureSwitch = () => evaluate(`document.querySelector(${JSON.stringify(`[aria-label="${useFixture}"]`)})?.getAttribute('aria-checked') ?? null`);
    await openApps(created[0].name);
    await expect.poll(fixtureSwitch, { timeout: 10_000 }).toBe("true");
    const tapInstalled = await diagnosticEval(`(() => {
      const original = window.fetch;
      const events = [];
      const tap = (input, init) => {
        const response = original.call(window, input, init);
        try {
          const path = input instanceof Request ? input.url : String(input);
          const targetBotId = path.startsWith('/api/bots/') ? path.slice('/api/bots/'.length) : '';
          if (targetBotId !== ${JSON.stringify(created[0].id)} || init?.method !== 'PATCH' || typeof init.body !== 'string' || init.body.length > 512 || events.length >= 2) return response;
          const body = JSON.parse(init.body);
          if (!Object.hasOwn(body, 'mcpServers')) return response;
          const grants = Array.isArray(body.mcpServers) && body.mcpServers.length <= 4 && body.mcpServers.every((name) => typeof name === 'string' && name.length <= 64)
            ? body.mcpServers : 'invalid';
          const event = { targetBotId, grants, status: null, errorCode: null };
          events.push(event);
          void response.then((value) => {
            event.status = value.status;
            if (window.fetch === tap) window.fetch = original;
          }, (error) => {
            event.errorCode = typeof error?.name === 'string' ? error.name.slice(0, 40) : 'FetchError';
            if (window.fetch === tap) window.fetch = original;
          });
        } catch {}
        return response;
      };
      window.fetch = tap;
      window.__qa507McpProbe = { events, restore: () => { if (window.fetch === tap) window.fetch = original; } };
      return true;
    })()`).then((value) => value === true, () => false);
    let clicked: Record<string, unknown> | null = null;
    try {
      await settleButton("#bot-panel", `[aria-label=${JSON.stringify(useFixture)}]`);
      clicked = await click(useFixture);
      await expect.poll(async () => (await bots()).find((bot) => bot.id === created[0].id)?.mcpServers, { timeout: 10_000 }).toEqual([]);
    } catch (original) {
      try {
        const [uiState, apiState] = await Promise.all([
          diagnosticEval(`(() => {
            const node = document.querySelector(${JSON.stringify(`[aria-label="${useFixture}"]`)});
            const events = window.__qa507McpProbe?.events ?? [];
            let selectedBotId = null;
            try { selectedBotId = localStorage.getItem(${JSON.stringify(LAST_CONVERSATION_KEY)}); } catch {}
            return { selectedBotId,
              selectedBot: document.querySelector('[data-chathead-pill]')?.getAttribute('aria-label') ?? null,
              switch: { exists: !!node, checked: node?.getAttribute('aria-checked') ?? null, disabled: node instanceof HTMLButtonElement ? node.disabled : null },
              patch: { attempted: events.length > 0, events: events.slice(0, 2) } };
          })()`).catch((error: unknown) => ({ unavailable: error instanceof Error ? error.name : "UiReadError" })),
          boundedFixtureJson(`${info.url}/api/bots?messages=0`).then((raw) => grantState(raw, created[0].id))
            .catch((error: unknown) => ({ unavailable: error instanceof Error ? error.name : "ApiReadError" })),
        ]);
        const disk = (() => { try { return grantState(boundedFixtureFile(join(info.dataDir, "bots.json")), created[0].id); } catch (error) { return { unavailable: error instanceof Error ? error.name : "DiskReadError" }; } })();
        const config = (() => { try { const raw = boundedFixtureFile(join(info.dataDir, "config.json")) as { unavailable?: string; mcpServers?: { fixture?: { enabled?: unknown } } }; return raw.unavailable ? { unavailable: raw.unavailable } : { fixtureEnabled: raw.mcpServers?.fixture?.enabled === true ? true : raw.mcpServers?.fixture?.enabled === false ? false : null }; } catch (error) { return { unavailable: error instanceof Error ? error.name : "ConfigReadError" }; } })();
        console.error("MCP grant failure diagnostic", JSON.stringify({ expectedBot: { id: created[0].id, name: created[0].name }, tapInstalled,
          click: clicked ? { ok: clicked.ok === true, target: typeof clicked.target === "string" ? clicked.target : null, name: typeof clicked.name === "string" ? clicked.name : null } : null,
          clickErrorCode: original instanceof Error ? original.name : "UnknownError", uiState, apiState, disk, config }));
      } catch {}
      throw original;
    } finally {
      await diagnosticEval("window.__qa507McpProbe?.restore(); true").catch(() => {});
    }
    await press("Escape");
    await openApps(created[0].name);
    await expect.poll(fixtureSwitch, { timeout: 10_000 }).toBe("false");

    // New bot from above settings puts the new bot's chat in front: no
    // modal is left behind to hold the focus.
    const beforeShortcut = await bots();
    await press("Control+n");
    await expect.poll(async () => (await bots()).length, { timeout: 10_000 }).toBe(beforeShortcut.length + 1);
    await expect.poll(dialogCount, { timeout: 10_000 }).toBe(0);

    // A failed profile step must roll back the incomplete ready-made bot and
    // leave its review open, over Templates, for a single successful retry.
    const beforeFailure = await bots();
    await evaluate(`(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const path = input instanceof Request ? input.url : String(input);
        if (init?.method === 'PATCH' && /\\/api\\/bots\\/[^/]+$/.test(path) && typeof init.body === 'string' && JSON.parse(init.body).soul) {
          window.fetch = fetch;
          return Promise.resolve(new Response(JSON.stringify({error:'Fixture preset rejected'}), {status:409, headers:{'content-type':'application/json'}}));
        }
        return fetch(input, init);
      };
      return true;
    })()`);
    const ops = BOT_ROLES.find((role) => role.id === "ops")!;
    await reviewReadyBot(ops.name, ops.title);
    await click("Create bot");
    await expect.poll(snapshot, { timeout: 10_000 }).toContain("Fixture preset rejected");
    expect((await bots()).map(bot => bot.id)).toEqual(beforeFailure.map(bot => bot.id));
    expect(await dialogCount()).toBe(2);
    await click("Create bot");
    await expect.poll(async () => (await bots()).length, { timeout: 10_000 }).toBe(beforeFailure.length + 1);
    await expect.poll(dialogCount, { timeout: 10_000 }).toBe(0);
    expect((await bots()).filter(bot => !beforeFailure.some(old => old.id === bot.id))).toMatchObject([{ name: ops.name, soul: ops.soul }]);
    const logs = await ui("console");
    expect((logs.messages as Array<{ type: string; text: string }>).filter((entry) => entry.type === "error")).toEqual([]);
    if (child?.connected) child.send("stop");
    await waitForExit(child, { graceMs: 30_000 });
    expect(child.exitCode).toBe(0);
    expect(existsSync(info.dataDir)).toBe(false);
    expect(existsSync(info.logPath)).toBe(true);
    } catch (original) {
      try {
        console.error("QA507 renderer original failure", JSON.stringify({ phase: lastPhase,
          elapsedMs: elapsedMs(), ready, binaryResolvedAtStart: Boolean(binary),
          failure: boundedOriginalStack(original) }));
      } catch {}
      throw original;
    }
  }, LAUNCH_TIMEOUT_MS + 300_000);
});
