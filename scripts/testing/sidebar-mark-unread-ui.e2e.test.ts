// Drives the real <App/> through `control-omb ui` to verify Sidebar bot
// mark-as-unread and mark-as-read persistence.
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
  console.info("skipping sidebar mark-unread UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
}

const ENABLE_SIMPLE_UI = `(async () => {
  const { setInterfaceMode } = await import("/src/lib/interface-mode.ts");
  setInterfaceMode("simple");
  return true;
})()`;

(enabled ? it : it.skip)("persists mark-as-unread across focus/sync and clears unread when switching or marking read", async () => {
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

    // Seed a second bot so we can test switching away/back and marking an unselected bot unread.
    const { bot: secondBot } = await api("POST", "/api/bots", { name: "Sage" });
    const primaryId = info!.botId;
    const secondaryId = String(secondBot.id);

    const rowSelector = (botId: string) => `[data-sidebar-bot-row=${JSON.stringify(botId)}]`;
    const hasUnreadIndicator = (botId: string) =>
      evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSelector(botId))});
        if (!row) return false;
        return Boolean(
          row.querySelector('[data-testid="unread-dot"]')
          || row.querySelector('[aria-label="Unread threads"]')
          || row.querySelector('[aria-label="Unread"]')
        );
      })()`);
    const isSelectedRow = (botId: string) =>
      evaluate(`document.querySelector(${JSON.stringify(rowSelector(botId))})?.getAttribute('aria-current') === 'page'`);
    const openBotContextMenu = async (botId: string) => {
      await evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSelector(botId))});
        if (!row) throw new Error('missing bot row');
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: Math.round(rect.left + 20),
          clientY: Math.round(rect.top + 12),
        }));
        return true;
      })()`);
      await expect.poll(() => evaluate("Boolean(document.querySelector('[role=\"menu\"]'))"), { timeout: 5_000 }).toBe(true);
    };
    const menuItemLabels = () =>
      evaluate(`Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).map((el) => el.textContent.trim())`);
    const clickMenuItem = async (exactLabel: string) => {
      const clicked = await evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]'));
        const target = items.find((el) => el.textContent.trim() === ${JSON.stringify(exactLabel)});
        if (!target) return false;
        target.click();
        return true;
      })()`);
      expect(clicked).toBe(true);
    };

    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(rowSelector(primaryId))}))`), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(rowSelector(secondaryId))}))`), { timeout: 15_000 }).toBe(true);

    // Ensure Simple mode and primaryId selected.
    await evaluate(ENABLE_SIMPLE_UI);
    await expect.poll(() => isSelectedRow(primaryId), { timeout: 5_000 }).toBe(true);

    // (a) Simple mode: right-click currently selected bot -> "Mark as unread":
    // indicator appears immediately, menu flips to "Mark as read", and unread state
    // survives real window blur+focus and a server sync broadcast.
    await openBotContextMenu(primaryId);
    await clickMenuItem("Mark as unread");
    await expect.poll(() => hasUnreadIndicator(primaryId), { timeout: 5_000 }).toBe(true);

    await openBotContextMenu(primaryId);
    expect((await menuItemLabels()) as string[]).toContain("Mark as read");
    await ui("press", "--keys", "Escape");
    await expect.poll(() => evaluate("Boolean(document.querySelector('[role=\"menu\"]'))"), { timeout: 5_000 }).toBe(false);

    await evaluate(`(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      return true;
    })()`);
    await api("PATCH", `/api/bots/${primaryId}`, { title: "Sync check" });
    await evaluate("new Promise((resolve) => setTimeout(resolve, 400))");
    expect(await hasUnreadIndicator(primaryId)).toBe(true);

    // (b) Switch to another bot, then click back: unread clears automatically.
    await evaluate(`(() => {
      document.querySelector(${JSON.stringify(rowSelector(secondaryId))}).click();
      return true;
    })()`);
    await expect.poll(() => isSelectedRow(secondaryId), { timeout: 5_000 }).toBe(true);
    expect(await hasUnreadIndicator(primaryId)).toBe(true);

    await evaluate(`(() => {
      document.querySelector(${JSON.stringify(rowSelector(primaryId))}).click();
      return true;
    })()`);
    await expect.poll(() => isSelectedRow(primaryId), { timeout: 5_000 }).toBe(true);
    await expect.poll(() => hasUnreadIndicator(primaryId), { timeout: 5_000 }).toBe(false);

    // (c) Mark an unselected bot unread (with primaryId selected): persists across server sync & reload.
    await openBotContextMenu(secondaryId);
    await clickMenuItem("Mark as unread");
    await expect.poll(() => hasUnreadIndicator(secondaryId), { timeout: 5_000 }).toBe(true);

    await api("PATCH", `/api/bots/${secondaryId}`, { title: "Persisted unread" });
    await evaluate("location.reload(); true");
    await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(rowSelector(secondaryId))}))`), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => isSelectedRow(primaryId), { timeout: 5_000 }).toBe(true);
    await expect.poll(() => hasUnreadIndicator(secondaryId), { timeout: 5_000 }).toBe(true);

    // (d) Right-click "Mark as read" in Simple mode clears unread, then verify Advanced mode
    // exposes "Mark as Unread" and "Mark all conversations as read".
    await openBotContextMenu(secondaryId);
    await clickMenuItem("Mark as read");
    await expect.poll(() => hasUnreadIndicator(secondaryId), { timeout: 5_000 }).toBe(false);

    await evaluate(ENABLE_ADVANCED_UI);
    await openBotContextMenu(secondaryId);
    await clickMenuItem("Mark as Unread");
    await expect.poll(() => hasUnreadIndicator(secondaryId), { timeout: 5_000 }).toBe(true);

    await openBotContextMenu(secondaryId);
    await clickMenuItem("Mark all conversations as read");
    await expect.poll(() => hasUnreadIndicator(secondaryId), { timeout: 5_000 }).toBe(false);
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, binary ? 420_000 : 720_000);
