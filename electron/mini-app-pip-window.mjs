import fs from "node:fs";
import path from "node:path";
import { DAILY_X_URL, dailyXPageAllowed } from "./daily-x-frame.mjs";

const DEFAULT_WIDTH = 480;
const DEFAULT_HEIGHT = 640;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const SAVE_DEBOUNCE_MS = 250;

function validBounds(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { width, height, x, y } = raw;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const w = Math.max(MIN_WIDTH, Math.round(width));
  const h = Math.max(MIN_HEIGHT, Math.round(height));
  const out = { width: w, height: h };
  if (Number.isFinite(x) && Number.isFinite(y)) {
    out.x = Math.round(x);
    out.y = Math.round(y);
  }
  return out;
}

export function clampPipBounds(saved, workAreas) {
  const area = Array.isArray(workAreas) && workAreas.length > 0 ? workAreas[0] : null;
  const base = validBounds(saved) ?? { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  if (!area) return base;
  const width = Math.min(Math.max(MIN_WIDTH, base.width), Math.max(MIN_WIDTH, area.width));
  const height = Math.min(Math.max(MIN_HEIGHT, base.height), Math.max(MIN_HEIGHT, area.height));
  if (base.x === undefined || base.y === undefined) {
    return {
      width,
      height,
      x: Math.round(area.x + Math.max(0, area.width - width - 24)),
      y: Math.round(area.y + Math.max(0, area.height - height - 24)),
    };
  }
  const matchingArea = workAreas.find((candidate) => {
    const cx = base.x + width / 2;
    const cy = base.y + height / 2;
    return cx >= candidate.x && cx <= candidate.x + candidate.width && cy >= candidate.y && cy <= candidate.y + candidate.height;
  }) ?? area;
  const clampedW = Math.min(width, Math.max(MIN_WIDTH, matchingArea.width));
  const clampedH = Math.min(height, Math.max(MIN_HEIGHT, matchingArea.height));
  const maxX = matchingArea.x + Math.max(0, matchingArea.width - clampedW);
  const maxY = matchingArea.y + Math.max(0, matchingArea.height - clampedH);
  return {
    width: clampedW,
    height: clampedH,
    x: Math.min(Math.max(matchingArea.x, base.x), maxX),
    y: Math.min(Math.max(matchingArea.y, base.y), maxY),
  };
}

export function createPipStateFile({ file, log = () => {} }) {
  function read() {
    try {
      return validBounds(JSON.parse(fs.readFileSync(file(), "utf8")));
    } catch {
      return null;
    }
  }
  function write(bounds) {
    const parsed = validBounds(bounds);
    if (!parsed) return;
    const target = file();
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temporary, JSON.stringify(parsed), { mode: 0o600 });
      fs.renameSync(temporary, target);
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }); } catch {}
      log(`mini-app pip state save failed: ${error?.message ?? error}`);
    }
  }
  return { read, write };
}

export function resolveDailyXPipUrl(raw) {
  if (typeof raw === "string" && raw.trim() && dailyXPageAllowed(raw.trim())) {
    return raw.trim();
  }
  return DAILY_X_URL;
}

function externalHttpsUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
  } catch {}
  return null;
}

export function createMiniAppPipController({
  createWindow,
  getWorkAreas,
  stateFile,
  openExternal,
  onStateChanged = () => {},
  platform = process.platform,
}) {
  let pipWindow = null;
  let currentUrl = null;
  let saveTimer = null;

  const flushBounds = (win) => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!win || win.isDestroyed?.()) return;
    const bounds = typeof win.getNormalBounds === "function" ? win.getNormalBounds() : win.getBounds?.();
    if (bounds) stateFile.write(bounds);
  };

  const scheduleBounds = (win) => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flushBounds(win), SAVE_DEBOUNCE_MS);
    saveTimer.unref?.();
  };

  function open({ kind, url } = {}) {
    if (kind !== "daily-x") {
      throw new Error("Unsupported Mini App PiP kind");
    }
    const targetUrl = resolveDailyXPipUrl(url);
    if (pipWindow && !pipWindow.isDestroyed?.()) {
      if (targetUrl !== currentUrl) {
        currentUrl = targetUrl;
        void pipWindow.loadURL(targetUrl);
      }
      pipWindow.show?.();
      pipWindow.focus?.();
      onStateChanged({ open: true });
      return true;
    }

    const initialBounds = clampPipBounds(stateFile.read(), getWorkAreas());
    const win = createWindow({
      ...initialBounds,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      resizable: true,
      alwaysOnTop: true,
      title: "Daily X",
      autoHideMenuBar: true,
      ...(platform === "darwin" ? { titleBarStyle: "hiddenInset" } : {}),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        partition: "openmausbot-mini-app-pip",
      },
    });
    pipWindow = win;
    currentUrl = targetUrl;

    if (platform === "darwin" && typeof win.setVisibleOnAllWorkspaces === "function") {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    const wc = win.webContents;
    wc.session?.setPermissionCheckHandler?.((_wc, permission, requestingOrigin) => {
      if (permission !== "fullscreen" || typeof requestingOrigin !== "string") return false;
      try {
        return new URL(requestingOrigin).origin === "https://mxhan.com";
      } catch {
        return false;
      }
    });
    wc.session?.setPermissionRequestHandler?.((webContents, permission, callback, details) => {
      if (permission !== "fullscreen") return callback(false);
      const originUrl = details?.requestingUrl || webContents.getURL?.() || "";
      return callback(dailyXPageAllowed(originUrl));
    });

    wc.setWindowOpenHandler?.(({ url: target }) => {
      const safe = externalHttpsUrl(target);
      if (safe) void openExternal(safe);
      return { action: "deny" };
    });

    wc.on?.("will-navigate", (event, target) => {
      if (dailyXPageAllowed(target)) {
        currentUrl = target;
        return;
      }
      event.preventDefault();
    });

    wc.on?.("will-redirect", (event, target) => {
      if (dailyXPageAllowed(target)) {
        currentUrl = target;
        return;
      }
      event.preventDefault();
    });

    win.on("resize", () => scheduleBounds(win));
    win.on("move", () => scheduleBounds(win));
    win.on("close", () => flushBounds(win));
    win.on("closed", () => {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (pipWindow !== win) return;
      pipWindow = null;
      currentUrl = null;
      onStateChanged({ open: false });
    });

    void win.loadURL(targetUrl);
    onStateChanged({ open: true });
    return true;
  }

  function close() {
    if (!pipWindow || pipWindow.isDestroyed?.()) return false;
    pipWindow.close();
    return true;
  }

  function isOpen() {
    return Boolean(pipWindow && !pipWindow.isDestroyed?.());
  }

  return { open, close, isOpen };
}
