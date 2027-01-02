import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

import nativeText from "./native-text.cjs";
import { pasteMenuItem } from "./paste-menu-item.mjs";

async function inspectCopy(file) {
  const { stdout } = await promisify(execFile)("/usr/bin/file", ["-b", "--mime-type", "--", file], { timeout: 5000, windowsHide: true });
  return stdout.trim();
}

/** The only types "Open in Default App" hands to the operating system, each with the extension the copy is given. */
const OPENABLE = Object.freeze({
  "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/bmp": ".bmp", "image/avif": ".avif",
  "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov", "video/x-m4v": ".m4v",
  "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/aac": ".aac", "audio/wav": ".wav", "audio/x-wav": ".wav",
  "audio/wave": ".wav", "audio/ogg": ".ogg", "audio/opus": ".opus", "audio/flac": ".flac", "audio/x-flac": ".flac",
});
const INSPECTOR_ALIASES = Object.freeze({
  ".opus": "audio/ogg",
  ".aac": "audio/x-hx-aac-adts",
  ".m4v": "video/mp4",
});
const MEDIA_SAVE_LABEL = Object.freeze({ image: "native.context.saveImageAs", video: "native.context.saveVideoAs", audio: "native.context.saveAudioAs" });
const MEDIA_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp|avif|mp4|webm|mov|m4v|mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const PAGE_EXTENSION = /\.(?:html?|php|aspx?|jsp)$/i;
const PENDING_MS = 60_000;
const OPENED_COPY_MS = 24 * 60 * 60 * 1000;

/** A URL the window's own session can download: what the page itself loaded, never a file: path. */
export function downloadableUrl(url) {
  try {
    return ["http:", "https:", "blob:", "data:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** A link that names a file (report.pdf, a chat file route), not a web page. */
export function fileLink(url) {
  try {
    const target = new URL(url);
    if (target.protocol !== "http:" && target.protocol !== "https:") return false;
    if (/^\/api\/(?:attachments\/[^/]+|threads\/[^/]+\/messages\/[^/]+\/file)$/.test(target.pathname)) return true;
    const last = decodeURIComponent(target.pathname).split("/").pop() ?? "";
    return /\.[a-z0-9]{1,8}$/i.test(last) && !PAGE_EXTENSION.test(last);
  } catch {
    return false;
  }
}

/** A file link to a picture, video or audio, by its name or a chat player's link; the download's type is checked again. */
export function mediaLink(url) {
  if (!fileLink(url)) return false;
  const target = new URL(url);
  if (target.pathname.endsWith("/file") && target.searchParams.has("media")) return true;
  try { return MEDIA_EXTENSION.test(decodeURIComponent(target.pathname)); } catch { return false; }
}

/** A name safe to write in our own folder: no folders, control or reserved characters, no Windows device name. */
export function mediaCopyName(suggested, extension) {
  const kept = [...String(suggested ?? "").split(/[\\/]/).pop()].filter((ch) => ch > "\u001f" && ch !== "\u007f" && !'<>:"|?*'.includes(ch));
  const base = kept.join("").replace(/^[.\s]+|[.\s]+$/g, "");
  const stem = (base.replace(/\.[A-Za-z0-9]{1,8}$/, "") || "media").slice(0, 80);
  return `${/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) ? "_" : ""}${stem}${extension}`;
}

function mimeOf(item) {
  return String(item.getMimeType?.() ?? "").split(";", 1)[0].trim().toLowerCase();
}

/** Chromium's suggested name, with the extension its type implies when it has none (a chat video link ends in /file). */
export function savedName(item) {
  const name = item.getFilename() || "download";
  const extension = OPENABLE[mimeOf(item)];
  return extension && !/\.[A-Za-z0-9]{1,8}$/.test(name) ? `${name}${extension}` : name;
}

/**
 * Save As and Open in Default App go through `webContents.downloadURL`, so each request carries exactly what the page's
 * own request would (the Cloud's session cookie, the desktop's owner header) and streams to disk, never into memory.
 * `claim(item)` runs first in the session's will-download handler and takes only the downloads this menu started.
 */
export function createMediaDownloads({ dialog, shell, openDir, downloadsDir, t = nativeText.englishText.t, now = Date.now, fsSync = fs, inspectMedia = inspectCopy, log = () => {} }) {
  const pending = new Map();
  const forget = (url) => pending.delete(url);
  const sweepOpened = () => {
    const dir = openDir();
    let entries = [];
    try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("m-")) continue;
      const old = path.join(dir, entry.name);
      try {
        if (now() - fsSync.statSync(old).mtimeMs > OPENED_COPY_MS) fsSync.rmSync(old, { recursive: true, force: true });
      } catch {}
    }
  };
  const tell = (message, detail) => void Promise.resolve(dialog.showMessageBox({ type: "warning", message, ...(detail ? { detail } : {}) })).catch(() => {});

  const openCopy = (item, allowed) => {
    const extension = OPENABLE[mimeOf(item)];
    if (!extension) {
      item.cancel();
      tell(t("native.context.cannotOpen"));
      return;
    }
    sweepOpened();
    fsSync.mkdirSync(openDir(), { recursive: true, mode: 0o700 });
    const file = path.join(fsSync.mkdtempSync(path.join(openDir(), "m-")), mediaCopyName(item.getFilename(), extension));
    item.setSavePath(file);
    item.once("done", async (_event, state) => {
      if (state !== "completed") {
        if (state === "interrupted" && allowed?.()) tell(t("native.context.openFailed"));
        return;
      }
      if (allowed) {
        try {
          const type = await inspectMedia(file);
          if (!allowed()) return;
          if (!type || (OPENABLE[type] !== extension && INSPECTOR_ALIASES[extension] !== type)) return tell(t("native.context.cannotOpen"));
        } catch {
          return tell(t("native.context.cannotOpen"));
        }
      }
      void Promise.resolve(shell.openPath(file)).then((error) => {
        if (error) tell(t("native.context.openFailed"), String(error).slice(0, 300));
      }, (error) => tell(t("native.context.openFailed"), String(error?.message ?? error).slice(0, 300)));
    });
  };

  return {
    /** Only the opaque route issued by the local message file handler. */
    openMessage(webContents, origin, route, allowed) {
      if (typeof allowed !== "function" || !allowed()) return false;
      if (typeof route !== "string" || !/^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file\?media=[\w-]{43}$/.test(route)) return false;
      return this.start(webContents, new URL(route, origin).href, "message", allowed);
    },
    start(webContents, url, mode, allowed) {
      if (!downloadableUrl(url)) return false;
      const at = now();
      for (const [key, request] of pending) {
        if (at - request.at > PENDING_MS) forget(key);
      }
      if (pending.has(url) && (mode === "message" || pending.get(url).mode === "message")) return false;
      const target = mode === "message" ? url + "&ombOpen=" + randomUUID() : url;
      pending.set(url, { mode, at, allowed, target, sender: mode === "message" ? webContents : null });
      try {
        webContents.downloadURL(target);
        return true;
      } catch (error) {
        forget(url);
        log(`context menu download failed: ${error?.message ?? error}`);
        return false;
      }
    },
    claim(item, sender) {
      const url = item.getURLChain?.()[0] ?? item.getURL();
      const key = pending.has(url) ? url : url.replace(/(\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file\?media=[\w-]{43})&ombOpen=[0-9a-f-]{36}$/, "$1");
      const intent = pending.get(key);
      if (key !== url && (intent?.target !== url || intent.sender !== sender)) {
        item.cancel();
        return true;
      }
      if (intent?.target !== url) return false;
      forget(key);
      const expired = now() - intent.at > PENDING_MS;
      if (expired && intent.mode !== "message") return false;
      try {
        if (intent.mode === "message" && (expired || !intent.allowed?.() || item.getURLChain()?.length !== 1 || item.getURL() !== url)) item.cancel();
        else if (intent.mode === "open" || intent.mode === "message") openCopy(item, intent.allowed);
        else item.setSaveDialogOptions({ defaultPath: path.join(downloadsDir(), savedName(item)) });
      } catch (error) {
        item.cancel();
        log(`context menu download failed: ${error?.message ?? error}`);
        tell(t("native.context.openFailed"), String(error?.message ?? error).slice(0, 300));
      }
      return true;
    },
  };
}

function editItems(params, paste, copy, t) {
  return [
    { label: t("native.role.undo"), role: "undo", enabled: params.editFlags.canUndo },
    { label: t("native.role.redo"), role: "redo", enabled: params.editFlags.canRedo },
    { type: "separator" },
    { label: t("native.role.cut"), role: "cut", enabled: params.editFlags.canCut },
    copy,
    paste,
    { label: t("native.role.pasteAndMatchStyle"), role: "pasteAndMatchStyle", enabled: params.editFlags.canPaste },
    { type: "separator" },
    { label: t("native.role.selectAll"), role: "selectAll", enabled: params.editFlags.canSelectAll },
  ];
}

function copyMenuItem(params, clipboard, webContents, t) {
  const hasSelection = typeof params?.selectionText === "string" && params.selectionText.length > 0;
  const enabled = Boolean(params?.editFlags?.canCopy || hasSelection);
  if (hasSelection && isSubframe(resolveContextFrame(params, webContents), webContents)) {
    const selected = params.selectionText;
    return {
      label: t("native.role.copy"),
      enabled,
      click: () => {
        try {
          clipboard.writeText(selected);
        } catch {}
      },
    };
  }
  return { label: t("native.role.copy"), role: "copy", enabled };
}

function mediaItems(params, { webContents, downloads, t }) {
  const kind = Object.hasOwn(MEDIA_SAVE_LABEL, params.mediaType) ? params.mediaType : null;
  if (!kind) return [];
  const items = kind === "image" && params.hasImageContents
    ? [{ label: t("native.context.copyImage"), click: () => webContents.copyImageAt(params.x, params.y) }]
    : [];
  if (downloadableUrl(params.srcURL)) {
    items.push(
      { label: t(MEDIA_SAVE_LABEL[kind]), click: () => downloads.start(webContents, params.srcURL, "save") },
      { label: t("native.context.openInDefaultApp"), click: () => downloads.start(webContents, params.srcURL, "open") },
    );
  }
  return items;
}

const MINI_APP_FRAME_NAME_PREFIX = "maus-mini-app:";
const MINI_APP_FRAME_NAMES = new Set([
  "openmausbot-daily-x",
  "openmausbot-github-activity",
  "openmausbot-mojo-poetry",
]);
const miniAppSurfaceByContents = new WeakMap();
const trackedMiniAppSurfaceContents = new WeakSet();

export function isSubframe(frame, webContents) {
  if (!frame) return false;
  if (webContents?.mainFrame && frame === webContents.mainFrame) return false;
  return Boolean(frame.parent) || (Boolean(webContents?.mainFrame) && frame !== webContents.mainFrame);
}

export function isSubframeReloadInput(input, platform = process.platform) {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat) return false;
  const key = String(input.key ?? "").toLowerCase();
  if (key === "f5") return !input.alt;
  if (key !== "r") return false;
  const mod = platform === "darwin" ? Boolean(input.meta && !input.control) : Boolean(input.control && !input.meta);
  return mod && !input.alt;
}

export function isMiniAppHostUrl(url) {
  if (typeof url !== "string" || !url) return false;
  try {
    const pathname = new URL(url, "https://omb.invalid").pathname;
    return pathname === "/mini-app-frame" || pathname === "/mini-app-frame.html" || pathname.endsWith("/mini-app-frame.html");
  } catch {
    return url.includes("/mini-app-frame");
  }
}

function findMiniAppAncestor(frame, webContents) {
  const seen = new Set();
  for (let current = frame; current && !seen.has(current); current = current.parent) {
    seen.add(current);
    if (webContents?.mainFrame && current === webContents.mainFrame) break;
    const url = typeof current.url === "string" ? current.url : "";
    const name = typeof current.name === "string" ? current.name : "";
    if (name.startsWith(MINI_APP_FRAME_NAME_PREFIX) || MINI_APP_FRAME_NAMES.has(name) || isMiniAppHostUrl(url)) {
      return { url, name };
    }
  }
  return null;
}

export function resolveContextFrame(params, webContents) {
  if (isSubframe(params?.frame, webContents)) return params.frame;
  const frameURL = typeof params?.frameURL === "string" ? params.frameURL : "";
  if (!frameURL) return params?.frame;
  const subtree = webContents?.mainFrame?.framesInSubtree;
  if (Array.isArray(subtree)) {
    const match = subtree.find((candidate) => candidate !== webContents.mainFrame && candidate?.url === frameURL);
    if (match) return match;
  }
  return params?.frame;
}

export function setMiniAppSurfaceActive(webContents, active) {
  if (!webContents || typeof webContents !== "object") return false;
  const next = active === true;
  miniAppSurfaceByContents.set(webContents, next);
  return next;
}

export function isMiniAppSurfaceActive(webContents) {
  if (!webContents || typeof webContents !== "object") return false;
  return miniAppSurfaceByContents.get(webContents) === true;
}

export function trackMiniAppSurface(webContents) {
  if (!webContents || typeof webContents.on !== "function" || trackedMiniAppSurfaceContents.has(webContents)) return;
  trackedMiniAppSurfaceContents.add(webContents);
  const clear = () => miniAppSurfaceByContents.set(webContents, false);
  webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) clear();
  });
  webContents.on("render-process-gone", clear);
  webContents.on("destroyed", () => miniAppSurfaceByContents.delete(webContents));
}

export function hitTestMiniAppSurface(webContents, x, y, timeoutMs = 150) {
  if (!webContents || typeof webContents.executeJavaScript !== "function" || !Number.isFinite(x) || !Number.isFinite(y)) {
    return Promise.resolve(false);
  }
  let zoom = 1;
  try {
    const rawZoom = typeof webContents.getZoomFactor === "function" ? webContents.getZoomFactor() : webContents.zoomFactor;
    if (typeof rawZoom === "number" && Number.isFinite(rawZoom) && rawZoom > 0) zoom = rawZoom;
  } catch {}
  const cssX = Math.round(x / zoom);
  const cssY = Math.round(y / zoom);
  const probe = webContents.executeJavaScript(
    `(() => { const el = document.elementFromPoint(${cssX}, ${cssY}); const s = el?.closest?.('[data-mini-app-surface="true"]'); return Boolean(s && !s.closest('[hidden],[inert]')); })()`,
    true,
  );
  return Promise.race([
    Promise.resolve(probe).then((hit) => hit === true, () => false),
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs).unref?.()),
  ]);
}

export function reloadSubframeTarget(frame, webContents) {
  if (!isSubframe(frame, webContents)) return false;
  const miniApp = findMiniAppAncestor(frame, webContents);
  if (miniApp && typeof webContents?.send === "function") {
    webContents.send("mini-app:reload-active", miniApp);
    return true;
  }
  if (typeof frame.reload === "function") {
    frame.reload();
    return true;
  }
  return false;
}

export function reloadMiniAppOrSubframe(webContents, { url = "", name = "" } = {}) {
  if (!webContents) return false;
  if (reloadSubframeTarget(webContents.focusedFrame, webContents)) return true;
  if (isMiniAppSurfaceActive(webContents) && typeof webContents.send === "function") {
    webContents.send("mini-app:reload-active", { url, name });
    return true;
  }
  return false;
}

export function reloadWindowOrMiniApp(webContents, { ignoreCache = false } = {}) {
  if (!webContents || webContents.isDestroyed?.()) return false;
  if (reloadMiniAppOrSubframe(webContents)) return true;
  if (ignoreCache) webContents.reloadIgnoringCache();
  else webContents.reload();
  return true;
}

export function registerMiniAppSurfaceIpc(ipcMain) {
  if (!ipcMain || typeof ipcMain.on !== "function") return;
  ipcMain.on("mini-app:surface-active", (event, active) => {
    if (event?.sender && event.senderFrame === event.sender.mainFrame) setMiniAppSurfaceActive(event.sender, active === true);
  });
}

function reloadContextTarget(params, webContents, onReloadSubframe, probeMiniAppSurface) {
  const frame = resolveContextFrame(params, webContents);
  if (isSubframe(frame, webContents)) {
    if (typeof onReloadSubframe === "function") {
      onReloadSubframe(frame);
      return;
    }
    reloadSubframeTarget(frame, webContents);
    return;
  }
  const frameURL = typeof params?.frameURL === "string" ? params.frameURL : "";
  if ((isMiniAppHostUrl(frameURL) || isMiniAppSurfaceActive(webContents)) && typeof webContents?.send === "function") {
    webContents.send("mini-app:reload-active", { url: frameURL, name: "" });
    return;
  }
  if (typeof probeMiniAppSurface === "function") {
    return Promise.resolve(probeMiniAppSurface()).then((hit) => {
      if (hit && typeof webContents?.send === "function") {
        setMiniAppSurfaceActive(webContents, true);
        webContents.send("mini-app:reload-active", { url: frameURL, name: "" });
        return;
      }
      webContents.reload();
    });
  }
  webContents.reload();
}

/** The window's right-click menu, built from Electron's context-menu params: never empty, so right-click always answers. */
export function contextMenuTemplate(params, { webContents, clipboard, downloads, onReloadSubframe, probeMiniAppSurface, probeSurface = false, platform = process.platform, t = nativeText.englishText.t }) {
  let activeProbe = probeMiniAppSurface;
  if (!activeProbe && probeSurface && !isSubframe(resolveContextFrame(params, webContents), webContents)
    && typeof params?.x === "number" && typeof params?.y === "number") {
    const pendingHit = hitTestMiniAppSurface(webContents, params.x, params.y);
    activeProbe = () => pendingHit;
  }
  const sections = [];
  if (params.misspelledWord) {
    sections.push((params.dictionarySuggestions ?? []).slice(0, 5).map((suggestion) => ({
      label: suggestion,
      click: () => webContents.replaceMisspelling(suggestion),
    })));
  }
  if (params.linkURL) {
    sections.push([
      { label: t("native.context.copyLink"), click: () => clipboard.writeText(params.linkURL) },
      ...(fileLink(params.linkURL) ? [{ label: t("native.context.saveLinkAs"), click: () => downloads.start(webContents, params.linkURL, "save") }] : []),
      ...(mediaLink(params.linkURL) ? [{ label: t("native.context.openInDefaultApp"), click: () => downloads.start(webContents, params.linkURL, "open") }] : []),
    ]);
  }
  const media = mediaItems(params, { webContents, downloads, t });
  sections.push(media);
  if (params.isEditable || params.linkURL || params.misspelledWord || params.selectionText) {
    sections.push(editItems(params, pasteMenuItem(params, clipboard, webContents, t), copyMenuItem(params, clipboard, webContents, t), t));
  } else if (media.length === 0) {
    sections.push([
      copyMenuItem(params, clipboard, webContents, t),
      { label: t("native.role.selectAll"), role: "selectAll" },
      { type: "separator" },
      { label: t("native.role.reload"), click: () => reloadContextTarget(params, webContents, onReloadSubframe, activeProbe) },
    ]);
  }
  if (params.isEditable && (platform === "win32" || platform === "linux")) {
    const { session } = webContents;
    const checked = session.isSpellCheckerEnabled();
    sections.push([{
      label: t("native.context.checkSpelling"),
      type: "checkbox",
      checked,
      click: () => session.setSpellCheckerEnabled(!checked),
    }]);
  }
  return sections.filter((section) => section.length > 0).flatMap((section, index) => index === 0 ? section : [{ type: "separator" }, ...section]);
}

export function installMediaClicks({ ipcMain, guard, downloads, origin, current, local, platform = process.platform }) {
  const channel = "desktop:open-message-media";
  ipcMain.handle(channel, guard(channel, (event, route) => {
    const server = current();
    const frame = event.senderFrame;
    const allowed = () => platform === "darwin" && !!server && current() === server && local(event)
      && frame === event.sender.mainFrame && event.sender.isFocused() && new URL(frame.url).origin === origin();
    if (!allowed()) return false;
    return route === undefined || downloads.openMessage(event.sender, origin(), route, allowed);
  }));
}
