// Drives the real <App/> through `control-omb ui` to verify Sidebar Pin/Unpin,
// Bot notifications toggle, and Move to department persistence across sync and reload.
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
  console.info("skipping sidebar persistence UI e2e: set OMB_UI_E2E=1 to install the pinned browser");
}

const ENABLE_SIMPLE_UI = `(async () => {
  const { setInterfaceMode } = await import("/src/lib/interface-mode.ts");
  setInterfaceMode("simple");
  return true;
})()`;

(enabled ? it : it.skip)("persists pin/unpin, notifications toggle, and move-to-department across sync and reload", async () => {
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
    const fetchBot = async (botId: string) => {
      const { bots } = await api("GET", "/api/bots?messages=0");
      return (bots as Array<Record<string, any>>).find((b) => String(b.id) === botId);
    };

    // Seed a second bot to avoid single-bot special cases (primary tile / archive guards).
    const { bot: secondBot } = await api("POST", "/api/bots", { name: "Sage" });
    const secondaryId = String(secondBot.id);
    const rowSelector = (botId: string) => `[data-sidebar-bot-row=${JSON.stringify(botId)}]`;

    const waitForRow = (botId: string) =>
      expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(rowSelector(botId))}))`), { timeout: 30_000 }).toBe(true);
    const reloadAndWait = async (expectedBotId = secondaryId) => {
      await evaluate("location.reload(); true");
      await waitForRow(expectedBotId);
    };
    const openBotContextMenu = async (botId: string) => {
      await evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(rowSelector(botId))});
        if (!row) throw new Error('missing bot row');
        const rect = row.getBoundingClientRect();
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, button: 2,
          clientX: Math.round(rect.left + 20), clientY: Math.round(rect.top + 12),
        }));
        return true;
      })()`);
      await expect.poll(() => evaluate("Boolean(document.querySelector('[role=\"menu\"]'))"), { timeout: 5_000 }).toBe(true);
    };
    const clickMenuItem = async (exactLabel: string, scope = '[role="menu"]') => {
      const clicked = await evaluate(`(() => {
        const items = Array.from(document.querySelectorAll(${JSON.stringify(`${scope} [role="menuitem"]`)}));
        const target = items.find((el) => el.textContent.trim() === ${JSON.stringify(exactLabel)});
        if (!target) return false;
        target.click();
        return true;
      })()`);
      expect(clicked).toBe(true);
    };
    const isInPinnedArea = (botId: string) =>
      evaluate(`Boolean(
        document.querySelector('[data-sidebar-universal-pins] ' + ${JSON.stringify(rowSelector(botId))})
        || document.querySelector('[data-sidebar-section-id="builtin:pinned"] ' + ${JSON.stringify(rowSelector(botId))})
        || document.querySelector('[data-sidebar-tile="pinned"]' + ${JSON.stringify(rowSelector(botId))})
        || document.querySelector(${JSON.stringify(`[data-sidebar-pinned-circle=${JSON.stringify(botId)}]`)})
      )`);
    const sectionBotIds = (section: string) =>
      evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(`[data-sidebar-section-id=${JSON.stringify(`section:${section}`)}] [data-sidebar-bot-row]`)})).map((el) => el.getAttribute('data-sidebar-bot-row'))`);

    await waitForRow(info!.botId);
    await waitForRow(secondaryId);
    await evaluate(ENABLE_ADVANCED_UI);

    // (a) Right-click Pin -> moves into Pinned & persists across reload -> Unpin -> moves out & persists.
    await openBotContextMenu(secondaryId);
    await clickMenuItem("Pin");
    await expect.poll(() => isInPinnedArea(secondaryId), { timeout: 5_000 }).toBe(true);
    await expect.poll(async () => (await fetchBot(secondaryId))?.pinned, { timeout: 5_000 }).toBe(true);

    await reloadAndWait();
    await expect.poll(() => isInPinnedArea(secondaryId), { timeout: 5_000 }).toBe(true);

    await openBotContextMenu(secondaryId);
    await clickMenuItem("Unpin");
    await expect.poll(() => isInPinnedArea(secondaryId), { timeout: 5_000 }).toBe(false);
    await expect.poll(async () => Boolean((await fetchBot(secondaryId))?.pinned), { timeout: 5_000 }).toBe(false);

    await reloadAndWait();
    expect(await isInPinnedArea(secondaryId)).toBe(false);
    expect(Boolean((await fetchBot(secondaryId))?.pinned)).toBe(false);

    // (b) Toggle bot.notifications in UI (Advanced VoiceSection) -> syncs without bounce & persists across reload.
    const notifSwitch = "[data-bot-settings-section=\"voice\"] [role=\"switch\"][aria-label=\"Agent notifications\"]";
    const openVoiceSection = async () => {
      await openBotContextMenu(secondaryId);
      await clickMenuItem("Edit Profile");
      await expect.poll(() => evaluate("Boolean(document.querySelector('[data-bot-settings-section=\"voice\"] > button'))"), { timeout: 5_000 }).toBe(true);
      await evaluate(`(() => {
        const btn = document.querySelector('[data-bot-settings-section="voice"] > button');
        if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
        return true;
      })()`);
      await expect.poll(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(notifSwitch)}))`), { timeout: 5_000 }).toBe(true);
    };

    await openVoiceSection();
    const initialNotif = Boolean(await evaluate(`document.querySelector(${JSON.stringify(notifSwitch)}).getAttribute('aria-checked') === 'true'`));
    await evaluate(`document.querySelector(${JSON.stringify(notifSwitch)}).click(); true`);
    await expect.poll(
      () => evaluate(`document.querySelector(${JSON.stringify(notifSwitch)})?.getAttribute('aria-checked') === 'true'`),
      { timeout: 5_000 },
    ).toBe(!initialNotif);
    await expect.poll(async () => (await fetchBot(secondaryId))?.notifications, { timeout: 5_000 }).toBe(!initialNotif);

    // Trigger SSE sync via an unrelated patch and ensure UI state does not bounce back.
    await api("PATCH", `/api/bots/${secondaryId}`, { title: "Notif sync check" });
    await evaluate("new Promise((resolve) => setTimeout(resolve, 400))");
    expect(await evaluate(`document.querySelector(${JSON.stringify(notifSwitch)})?.getAttribute('aria-checked') === 'true'`)).toBe(!initialNotif);

    await reloadAndWait();
    expect((await fetchBot(secondaryId))?.notifications).toBe(!initialNotif);
    await openVoiceSection();
    expect(await evaluate(`document.querySelector(${JSON.stringify(notifSwitch)})?.getAttribute('aria-checked') === 'true'`)).toBe(!initialNotif);
    await ui("press", "--keys", "Escape");

    // (c) Move to department: create & assign in Advanced SectionPicker, then switch department via Simple flyout.
    await evaluate(ENABLE_ADVANCED_UI);
    await openBotContextMenu(secondaryId);
    await clickMenuItem("Move to department");
    await expect.poll(() => evaluate("Boolean(document.querySelector('[data-section-picker] input'))"), { timeout: 5_000 }).toBe(true);
    await evaluate(`(() => {
      const input = document.querySelector('[data-section-picker] input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Research');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await expect.poll(() => evaluate("document.querySelector('[data-section-picker] button[type=\"submit\"]')?.disabled === false"), { timeout: 5_000 }).toBe(true);
    await evaluate("document.querySelector('[data-section-picker] button[type=\"submit\"]').click(); true");
    await expect.poll(() => sectionBotIds("Research"), { timeout: 5_000 }).toContain(secondaryId);
    await expect.poll(async () => (await fetchBot(secondaryId))?.section, { timeout: 5_000 }).toBe("Research");

    await reloadAndWait();
    await expect.poll(() => sectionBotIds("Research"), { timeout: 5_000 }).toContain(secondaryId);

    // Seed an empty department so Simple flyout has a second target, then move via [data-bot-menu-flyout="move"].
    await api("POST", "/api/sidebar-sections", { name: "Operations" });
    await evaluate(ENABLE_SIMPLE_UI);
    await openBotContextMenu(secondaryId);
    await evaluate("document.querySelector('[data-bot-menu-move]').click(); true");
    await expect.poll(() => evaluate("Boolean(document.querySelector('[data-bot-menu-flyout=\"move\"]'))"), { timeout: 5_000 }).toBe(true);
    await clickMenuItem("Operations", '[data-bot-menu-flyout="move"]');
    await expect.poll(async () => (await fetchBot(secondaryId))?.section, { timeout: 5_000 }).toBe("Operations");
    await expect.poll(() => sectionBotIds("Operations"), { timeout: 5_000 }).toContain(secondaryId);

    // Reload in Advanced mode so department rows stay expanded and verify Operations persists.
    await evaluate(ENABLE_ADVANCED_UI);
    await evaluate("location.reload(); true");
    await waitForRow(secondaryId);
    await expect.poll(() => sectionBotIds("Operations"), { timeout: 5_000 }).toContain(secondaryId);
    expect((await fetchBot(secondaryId))?.section).toBe("Operations");
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
  }
}, binary ? 420_000 : 720_000);
