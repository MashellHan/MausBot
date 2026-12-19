// Drives the real <App/> through `control-omb ui` to verify Sidebar section/department
// and project-folder collapse persistence across reload, plus collapsed attention dots.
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
  console.info("skipping sidebar collapse UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
}

(enabled ? it : it.skip)("persists section and project folder collapse across reload and keeps collapsed attention dots visible", async () => {
  let child: ChildProcess | undefined;
  let info: { ui: string; url: string; botId: string } | undefined;
  try {
    let stdout = "", stderr = "";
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

    // Seed a department ("Research"), a bot inside it, a project folder, and a thread in that folder.
    await api("POST", "/api/sidebar-sections", { name: "Research" });
    const { bot: deptBot } = await api("POST", "/api/bots", { name: "Sage", section: "Research" });
    const deptBotId = String(deptBot.id);
    const { project } = await api("POST", `/api/bots/${deptBotId}/projects`, { name: "Taxes" });
    const projectId = String(project.id);
    const { task: folderTask } = await api("POST", `/api/bots/${deptBotId}/tasks`, { select: false });
    const folderThreadId = String(folderTask.threadId);
    await api("PATCH", `/api/bots/${deptBotId}/tasks/${folderThreadId}`, {
      title: "Filed chat",
      projectId,
    });

    const sectionSel = '[data-sidebar-section-id="section:Research"]';
    const sectionToggleSel = `${sectionSel} [data-section="Research"] button[aria-expanded]`;
    const botRowSel = `[data-sidebar-bot-row=${JSON.stringify(deptBotId)}]`;
    const folderToggleSel = `[data-sidebar-folder-label=${JSON.stringify(projectId)}]`;

    const waitForRow = (selector: string) =>
      expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), { timeout: 60_000 }).toBe(true);
    const reloadAndWait = async (selector: string) => {
      await evaluate("location.reload(); true");
      await waitForRow(selector);
    };

    await waitForRow(info!.botId ? `[data-sidebar-bot-row=${JSON.stringify(info!.botId)}]` : botRowSel);
    await waitForRow(botRowSel);
    await evaluate(ENABLE_ADVANCED_UI);

    // (a) Collapse the Research department via its header button -> bot row hides -> persists across reload.
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("true");
    await evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)}).click(); true`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("false");
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(botRowSel)}))`), { timeout: 5_000 }).toBe(false);

    await reloadAndWait(`[data-sidebar-bot-row=${JSON.stringify(info!.botId)}]`);
    expect(await evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`)).toBe("false");
    expect(await evaluate(`Boolean(document.querySelector(${JSON.stringify(botRowSel)}))`)).toBe(false);

    // (b) Mark the collapsed department's bot unread via server PATCH (SSE) -> unread dot appears on header and survives reload.
    await api("PATCH", `/api/bots/${deptBotId}`, { unread: true });
    await expect.poll(
      () => evaluate(`document.querySelector(${JSON.stringify(`${sectionSel} [data-section-mark]`)})?.getAttribute('data-section-mark')`),
      { timeout: 5_000 },
    ).toBe("unread");

    await reloadAndWait(`[data-sidebar-bot-row=${JSON.stringify(info!.botId)}]`);
    expect(await evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`)).toBe("false");
    expect(await evaluate(`document.querySelector(${JSON.stringify(`${sectionSel} [data-section-mark]`)})?.getAttribute('data-section-mark')`)).toBe("unread");

    // (c) Expand the department -> bot row returns -> reload keeps it expanded.
    await evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)}).click(); true`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("true");
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(botRowSel)}))`), { timeout: 5_000 }).toBe(true);

    await reloadAndWait(botRowSel);
    expect(await evaluate(`document.querySelector(${JSON.stringify(sectionToggleSel)})?.getAttribute('aria-expanded')`)).toBe("true");
    expect(await evaluate(`Boolean(document.querySelector(${JSON.stringify(botRowSel)}))`)).toBe(true);

    // (d) Expand the department bot's thread list so its project folder renders, collapse the folder, and verify reload persistence.
    const expandBotThreads = async () => {
      await evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(botRowSel)});
        row?.click();
        const expandBtn = row?.parentElement?.querySelector('button[aria-expanded="false"]');
        expandBtn?.click();
        return true;
      })()`);
      await waitForRow(folderToggleSel);
    };
    await expandBotThreads();
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("true");
    await expect.poll(() => evaluate(`document.querySelector('[data-sidebar-project=${JSON.stringify(projectId)}]')?.textContent?.includes('Filed chat')`), { timeout: 5_000 }).toBe(true);

    await evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)}).click(); true`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("false");
    await expect.poll(() => evaluate(`document.querySelector('[data-sidebar-project=${JSON.stringify(projectId)}]')?.textContent?.includes('Filed chat')`), { timeout: 5_000 }).toBe(false);

    await reloadAndWait(botRowSel);
    await expandBotThreads();
    expect(await evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)})?.getAttribute('aria-expanded')`)).toBe("false");
    expect(await evaluate(`document.querySelector('[data-sidebar-project=${JSON.stringify(projectId)}]')?.textContent?.includes('Filed chat')`)).toBe(false);

    await evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)}).click(); true`);
    await expect.poll(() => evaluate(`document.querySelector(${JSON.stringify(folderToggleSel)})?.getAttribute('aria-expanded')`), { timeout: 5_000 }).toBe("true");
    await expect.poll(() => evaluate(`document.querySelector('[data-sidebar-project=${JSON.stringify(projectId)}]')?.textContent?.includes('Filed chat')`), { timeout: 5_000 }).toBe(true);
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, binary ? 420_000 : 720_000);
