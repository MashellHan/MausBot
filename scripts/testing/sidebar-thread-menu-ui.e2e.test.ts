// Drives the real <App/> through `control-omb ui` to verify Sidebar thread context menu
// actions (Rename, Pin/Unpin, Archive/Unarchive) persist across backend sync and reload.
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { runControlOmb } from "../control-omb.ts";
import { ENABLE_ADVANCED_UI, UI_TOOLS_DIR } from "./control-omb-ui.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const enabled = process.env.OMB_UI_E2E === "1" || Boolean(binary);
if (!enabled) {
  console.info("skipping sidebar thread menu UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
}

(enabled ? it : it.skip)("persists thread rename, pin/unpin, and archive/unarchive via sidebar thread menu", async () => {
  let child: ChildProcess | undefined;
  let info: { ui: string; url: string; botId: string } | undefined;
  try {
    let stdout = "";
    let stderr = "";
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "scripts/control-omb.ts"), "ui", "launch"], {
      cwd: ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk: Buffer) => { stdout += String(chunk); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.on("error", (error) => { stderr += error.message; });
    await expect.poll(() => {
      if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`UI launcher exited: ${stderr}`);
      try {
        info = JSON.parse(stdout);
        return Boolean(info?.ui);
      } catch {
        return false;
      }
    }, { timeout: binary ? 300_000 : 600_000, interval: 250 }).toBe(true);

    const ui = (verb: string, ...args: string[]) =>
      runControlOmb(["ui", verb, "--ui", info!.ui, ...args]) as Promise<Record<string, any>>;
    const evaluate = async (js: string) => (await ui("eval", "--js", js)).result;
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${info!.url}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${await res.text()}`);
      return res.json() as Promise<Record<string, any>>;
    };
    const fetchTask = async (threadId: string) => {
      const { bots } = await api("GET", "/api/bots?messages=0");
      const bot = (bots as Array<Record<string, any>>).find((b) => String(b.id) === info!.botId);
      const tasks = (bot?.tasks ?? []) as Array<Record<string, any>>;
      return tasks.find((task) => String(task.threadId) === threadId);
    };

    const botSel = `[data-sidebar-bot-row=${JSON.stringify(info!.botId)}]`;
    const threadSel = (threadId: string) => `[data-sidebar-thread-row=${JSON.stringify(threadId)}]`;
    const waitForBot = () =>
      expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(botSel)}))`), { timeout: 30_000 }).toBe(true);

    const ensureThreadsExpanded = async (threadId: string) => {
      const present = await evaluate(`Boolean(document.querySelector(${JSON.stringify(threadSel(threadId))}))`);
      if (present) return;
      await evaluate(`(() => {
        const botRow = document.querySelector(${JSON.stringify(botSel)});
        const toggle = botRow?.parentElement?.querySelector('button[aria-expanded="false"]');
        if (toggle) toggle.click();
        return true;
      })()`);
      await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(threadSel(threadId))}))`), { timeout: 10_000 }).toBe(true);
    };

    const reloadAndWait = async (expectedThreadId?: string) => {
      await evaluate("location.reload(); true");
      await waitForBot();
      if (expectedThreadId) await ensureThreadsExpanded(expectedThreadId);
    };

    const openThreadMenu = async (threadId: string) => {
      await evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(threadSel(threadId))});
        if (!row) throw new Error('missing thread row: ' + ${JSON.stringify(threadId)});
        row.scrollIntoView({ block: 'nearest' });
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2,
          clientX: Math.round(rect.left + 20), clientY: Math.round(rect.top + 12),
        }));
        return true;
      })()`);
      await expect.poll(() => evaluate("Boolean(document.querySelector('[data-thread-overlay]'))"), { timeout: 5_000 }).toBe(true);
    };

    const clickThreadMenuItem = async (exactLabel: string) => {
      const clicked = await evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('[data-thread-overlay] button'));
        const target = items.find((el) => el.textContent.trim() === ${JSON.stringify(exactLabel)});
        if (!target) return false;
        target.click();
        return true;
      })()`);
      expect(clicked).toBe(true);
    };

    // Seed two threads so one can become active while archiving the target (main and active threads stay unarchived).
    const { task: targetTask } = await api("POST", `/api/bots/${info!.botId}/tasks`, { title: "Audit Thread" });
    const { task: siblingTask } = await api("POST", `/api/bots/${info!.botId}/tasks`, { title: "Active Sibling" });
    const targetId = String(targetTask.threadId);
    const siblingId = String(siblingTask.threadId);

    await waitForBot();
    await evaluate(ENABLE_ADVANCED_UI);
    await ensureThreadsExpanded(targetId);

    // (a) Rename thread via context menu -> verify backend & DOM update -> persists across reload.
    await openThreadMenu(targetId);
    await clickThreadMenuItem("Rename thread");
    const renameInput = 'input[aria-label="Rename thread"]';
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(renameInput)}))`), { timeout: 5_000 }).toBe(true);
    await evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(renameInput)});
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Renamed QA Thread');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(threadSel(targetId))})?.textContent?.includes('Renamed QA Thread')`), { timeout: 5_000 }).toBe(true);
    await expect.poll(async () => (await fetchTask(targetId))?.title, { timeout: 5_000 }).toBe("Renamed QA Thread");

    await reloadAndWait(targetId);
    expect(await evaluate(`document.querySelector(${JSON.stringify(threadSel(targetId))})?.textContent?.includes('Renamed QA Thread')`)).toBe(true);
    expect((await fetchTask(targetId))?.title).toBe("Renamed QA Thread");

    // (b) Pin thread -> shows in Pinned Threads panel & persists across reload -> Unpin -> disappears & persists.
    await openThreadMenu(targetId);
    await clickThreadMenuItem("Pin");
    await expect.poll(() => evaluate("document.querySelector('[data-testid=\"sidebar-pinned-threads-panel\"]')?.textContent?.includes('Renamed QA Thread') ?? false"), { timeout: 5_000 }).toBe(true);
    await expect.poll(async () => (await fetchTask(targetId))?.pinned, { timeout: 5_000 }).toBe(true);

    await reloadAndWait(targetId);
    await expect.poll(() => evaluate("document.querySelector('[data-testid=\"sidebar-pinned-threads-panel\"]')?.textContent?.includes('Renamed QA Thread') ?? false"), { timeout: 5_000 }).toBe(true);

    await openThreadMenu(targetId);
    await clickThreadMenuItem("Unpin");
    await expect.poll(() => evaluate("document.querySelector('[data-testid=\"sidebar-pinned-threads-panel\"]')?.textContent?.includes('Renamed QA Thread') ?? false"), { timeout: 5_000 }).toBe(false);
    await expect.poll(async () => Boolean((await fetchTask(targetId))?.pinned), { timeout: 5_000 }).toBe(false);

    await reloadAndWait(targetId);
    expect(await evaluate("document.querySelector('[data-testid=\"sidebar-pinned-threads-panel\"]')?.textContent?.includes('Renamed QA Thread') ?? false")).toBe(false);
    expect(Boolean((await fetchTask(targetId))?.pinned)).toBe(false);

    // (c) Switch to sibling thread -> Archive target -> moves into folded Archived group -> reload -> expand & Unarchive.
    await evaluate(`document.querySelector(${JSON.stringify(threadSel(siblingId))})?.click(); true`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(threadSel(siblingId))})?.getAttribute('aria-current')`), { timeout: 5_000 }).toBe("page");

    await openThreadMenu(targetId);
    await clickThreadMenuItem("Archive");
    await expect.poll(async () => typeof (await fetchTask(targetId))?.archivedAt === "number", { timeout: 5_000 }).toBe(true);
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-sidebar-archived-threads]')) && !document.querySelector(${JSON.stringify(threadSel(targetId))})`), { timeout: 5_000 }).toBe(true);

    await reloadAndWait(siblingId);
    await expect.poll(() => evaluate(`Boolean(document.querySelector('[data-sidebar-archived-threads]')) && !document.querySelector(${JSON.stringify(threadSel(targetId))})`), { timeout: 5_000 }).toBe(true);

    await evaluate("document.querySelector('[data-sidebar-archived-threads] > button')?.click(); true");
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-archived-threads] ${threadSel(targetId)}`)}))`), { timeout: 5_000 }).toBe(true);

    await openThreadMenu(targetId);
    await clickThreadMenuItem("Unarchive");
    await expect.poll(async () => (await fetchTask(targetId))?.archivedAt, { timeout: 5_000 }).toBeUndefined();
    await expect.poll(() => evaluate(`!document.querySelector('[data-sidebar-archived-threads]') && Boolean(document.querySelector(${JSON.stringify(threadSel(targetId))}))`), { timeout: 5_000 }).toBe(true);

    await reloadAndWait(targetId);
    expect(await evaluate(`!document.querySelector('[data-sidebar-archived-threads]') && Boolean(document.querySelector(${JSON.stringify(threadSel(targetId))}))`)).toBe(true);
    expect((await fetchTask(targetId))?.archivedAt).toBeUndefined();
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, binary ? 420_000 : 720_000);
