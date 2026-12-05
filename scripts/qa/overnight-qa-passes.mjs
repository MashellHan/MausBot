import { join } from "node:path";

/**
 * Shared DOM helpers for the overnight isolated UI journey (Mini Apps view
 * and Daylight reference skin visual regression passes).
 */

export async function applyUiSkin({ ui, skin, waitForCondition }) {
  const safeSkin = JSON.stringify(skin);
  await ui("eval", "--js", `(() => {
    try { localStorage.setItem("omb-skin", ${safeSkin}); } catch {}
    document.documentElement.dataset.skin = ${safeSkin};
    return document.documentElement.dataset.skin;
  })()`);
  const applied = await waitForCondition(async () => {
    const probe = await ui("eval", "--js", "document.documentElement.dataset.skin");
    return probe?.result === skin ? skin : null;
  }, { timeoutMs: 5_000, intervalMs: 100 });
  if (applied !== skin) {
    throw new Error(`Skin switch to ${skin} did not apply (observed ${JSON.stringify(applied ?? null)})`);
  }
  return applied;
}

export async function openMiniAppsPanel({ ui, waitForCondition }) {
  const alreadyVisible = await ui("eval", "--js", `(() => {
    const panel = document.querySelector('[data-testid="mini-apps-panel"]');
    return Boolean(panel && panel.checkVisibility?.());
  })()`);
  if (alreadyVisible?.result) return true;

  await ui("eval", "--js", `(() => {
    const existingTab = document.getElementById("computer-panel-tabs-tab-mini-apps");
    if (existingTab && existingTab.checkVisibility?.()) {
      existingTab.click();
      return "tab";
    }
    const toggle = document.querySelector('button[data-tour="computer"]');
    if (toggle && toggle.checkVisibility?.()) {
      toggle.click();
      return "toggle";
    }
    return "missing";
  })()`);

  const tabReady = await waitForCondition(async () => {
    const probe = await ui("eval", "--js", `(() => {
      const panel = document.querySelector('[data-testid="mini-apps-panel"]');
      if (panel && panel.checkVisibility?.()) return "panel";
      const tab = document.getElementById("computer-panel-tabs-tab-mini-apps");
      return tab && tab.checkVisibility?.() ? "tab" : null;
    })()`);
    return probe?.result || null;
  }, { timeoutMs: 10_000, intervalMs: 150 });

  if (!tabReady) return false;
  if (tabReady === "tab") {
    await ui("eval", "--js", `(() => {
      const tab = document.getElementById("computer-panel-tabs-tab-mini-apps");
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
  }

  const panelReady = await waitForCondition(async () => {
    const probe = await ui("eval", "--js", `(() => {
      const panel = document.querySelector('[data-testid="mini-apps-panel"]');
      return Boolean(panel && panel.checkVisibility?.());
    })()`);
    return Boolean(probe?.result);
  }, { timeoutMs: 10_000, intervalMs: 150 });
  return Boolean(panelReady);
}

export async function closeMiniAppsPanel({ ui }) {
  await ui("eval", "--js", `(() => {
    const panel = document.querySelector('[data-testid="mini-apps-panel"]');
    if (!panel || !panel.checkVisibility?.()) return true;
    const toggle = document.querySelector('button[data-tour="computer"][aria-expanded="true"]');
    if (toggle) { toggle.click(); return true; }
    return false;
  })()`);
}

export async function runMiniAppsDesktopCheck({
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
}) {
  try {
    await setAndVerifyViewport({ handle, vp: desktopVp, ui, setViewport });
    const miniAppsReady = await openMiniAppsPanel({ ui, waitForCondition });
    if (!miniAppsReady) {
      failures.push({
        category: "ui-mini-apps",
        severity: "p1",
        key: overnightSignature("ui-mini-apps", "panel-mount"),
        title: "Mini Apps panel did not mount on desktop viewport",
        detail: "Timed out waiting for visible [data-testid=mini-apps-panel] after opening Bot Computer panel.",
        scope: "global",
        owner: "front",
      });
      return 0;
    }
    const layout = await ui("eval", "--js", `(() => {
      const doc = document.documentElement;
      const overflow = doc.scrollWidth - doc.clientWidth;
      const panel = document.querySelector('[data-testid="mini-apps-panel"]');
      const rect = panel ? panel.getBoundingClientRect() : null;
      return {
        overflow,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        panelVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
      };
    })()`);
    const res = layout?.result || {};
    const shotPath = join(shotsDir, "mini-apps-desktop.png");
    await ui("screenshot", "--out", shotPath);
    screenshots.push({ name: "mini-apps-desktop.png", path: shotPath, viewport: desktopViewportText });
    const miniAppsConsole = extractConsoleErrors(await ui("console"));
    const overflowOk = res.innerWidth === desktopVp.width && typeof res.overflow === "number" && res.overflow <= 2 && res.panelVisible;
    let passed = 0;
    if (overflowOk && miniAppsConsole.valid && miniAppsConsole.errors.length === 0) {
      passed = 1;
    } else {
      if (!overflowOk) {
        failures.push({
          category: "ui-mini-apps",
          severity: "p1",
          key: overnightSignature("ui-mini-apps", "desktop-overflow"),
          title: "Mini Apps desktop layout/overflow check failed",
          detail: JSON.stringify(res),
          scope: "global",
          owner: "front",
        });
      }
      if (!miniAppsConsole.valid || miniAppsConsole.errors.length > 0) {
        failures.push({
          category: "ui-console",
          severity: "p1",
          key: overnightSignature("ui-console", "mini-apps-desktop"),
          title: miniAppsConsole.valid
            ? `Renderer emitted ${miniAppsConsole.errors.length} console/page error(s) in Mini Apps view`
            : "Mini Apps console probe returned no messages array",
          detail: miniAppsConsole.valid
            ? miniAppsConsole.errors.slice(0, 3).map((e) => e.text || JSON.stringify(e)).join(" | ")
            : "console probe missing messages array",
          scope: "global",
          owner: "front",
        });
      }
    }
    await closeMiniAppsPanel({ ui });
    return passed;
  } catch (error) {
    failures.push({
      category: "ui-mini-apps",
      severity: "p1",
      key: overnightSignature("ui-mini-apps", "desktop-error"),
      title: "Mini Apps view check threw a runtime error in overnight UI check",
      detail: error instanceof Error ? error.message : String(error),
      scope: "global",
      owner: "front",
    });
    return 0;
  }
}

export async function runDaylightSkinPass({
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
}) {
  try {
    await setAndVerifyViewport({ handle, vp: desktopVp, ui, setViewport });
    await applyUiSkin({ ui, skin: "daylight", waitForCondition });
    if (settingsDialogMounted) {
      const settingsDaylightPath = join(shotsDir, "settings-desktop-daylight.png");
      await ui("screenshot", "--out", settingsDaylightPath);
      screenshots.push({ name: "settings-desktop-daylight.png", path: settingsDaylightPath, viewport: `${desktopViewportText} (daylight)` });
      await ui("press", "--keys", "Escape");
      await waitForCondition(async () => {
        const probe = await ui("eval", "--js", `(() => {
          const dialog = document.querySelector('[role="dialog"][data-look="settings"], [data-settings-sheet] [role="dialog"]');
          return !dialog || !dialog.checkVisibility?.();
        })()`);
        return Boolean(probe?.result);
      }, { timeoutMs: 5_000, intervalMs: 100 });
    }
    const daylightLayout = await ui("eval", "--js", `(() => {
      const doc = document.documentElement;
      const overflow = doc.scrollWidth - doc.clientWidth;
      const composer = document.querySelector('textarea, [contenteditable="true"]');
      const rect = composer ? composer.getBoundingClientRect() : null;
      return {
        skin: doc.dataset.skin,
        overflow,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        composerVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
      };
    })()`);
    const res = daylightLayout?.result || {};
    const chatDaylightPath = join(shotsDir, "chat-desktop-daylight.png");
    await ui("screenshot", "--out", chatDaylightPath);
    screenshots.push({ name: "chat-desktop-daylight.png", path: chatDaylightPath, viewport: `${desktopViewportText} (daylight)` });
    if (res.skin === "daylight" && res.innerWidth === desktopVp.width && typeof res.overflow === "number" && res.overflow <= 2 && res.composerVisible) {
      return 1;
    }
    failures.push({
      category: "ui-layout",
      severity: "p1",
      key: overnightSignature("ui-layout", "desktop-daylight"),
      title: "UI layout/overflow check failed on desktop daylight skin",
      detail: JSON.stringify(res),
      scope: "global",
      owner: "front",
    });
    return 0;
  } catch (error) {
    failures.push({
      category: "ui-layout",
      severity: "p1",
      key: overnightSignature("ui-layout", "desktop-daylight-error"),
      title: "Daylight skin pass failed in overnight UI check",
      detail: error instanceof Error ? error.message : String(error),
      scope: "global",
      owner: "front",
    });
    return 0;
  }
}
