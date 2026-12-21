// A chat app runs in a srcdoc iframe sandboxed with "allow-scripts allow-forms", so its origin is opaque.
// The sandbox stops it from navigating the window or opening one, but not from navigating itself, which
// would fetch any URL: a subframe whose origin is opaque may only load its own document, about:srcdoc or
// about:blank.
//
// Electron 43.7.9: a frame's self-navigation fires will-frame-navigate with frame.origin === "null" and an
// empty frame.url, and preventDefault() stops it before any request leaves.
//
// A frame that has not loaded anything yet reads "null" as well, so the published-site preview beside the chat
// (a frame with a real origin once loaded) is let through when the page that holds it gives it its address:
// the initiator is the frame's parent and the parent's origin is not opaque.

import { mojoPoetryHostNavigationAllowed } from "./mojo-poetry-frame.mjs";

const OWN_DOCUMENTS = new Set(["about:srcdoc", "about:blank"]);
export const PDF_PREVIEW_FRAME_NAME = "openmausbot-pdf-preview";
export const CHROMIUM_PDF_VIEWER_ORIGIN = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
const CHROMIUM_PDF_VIEWER_PREFIX = `${CHROMIUM_PDF_VIEWER_ORIGIN}/`;

// Chromium 150 permits DNS hints from opaque frames despite connect-src 'none'; normal request resolution remains enabled.
export function appFrameBlinkSettings(value = "") {
  return [...value.split(",").map(setting => setting.trim()).filter(setting => setting && !setting.startsWith("dnsPrefetchingEnabled=")), "dnsPrefetchingEnabled=false"].join(",");
}

/**
 * @param {{ isMainFrame?: boolean, url?: string, frame?: { origin?: string, parent?: { frameTreeNodeId?: number } | null } | null, initiator?: { frameTreeNodeId?: number, origin?: string } | null } | null | undefined} details
 * @returns {boolean} false when the navigation must be cancelled
 */
export function appFrameNavigationAllowed(details) {
  if (!details || details.isMainFrame) return true;
  // A link to a fragment of the page itself stays inside its own document.
  const url = typeof details.url === "string" ? details.url.split("#")[0] : "";
  if (OWN_DOCUMENTS.has(url)) return true;
  let origin;
  try {
    origin = details.frame?.origin;
  } catch {
    // Electron throws reading a frame whose render frame is gone ("Render frame was disposed…"), as for a
    // frame that navigates again right after a cancelled navigation. A frame nobody can read is not let through.
    return false;
  }
  return origin !== "null" || givenByOpenParent(details);
}

/** @param {{ frame?: { parent?: { frameTreeNodeId?: number } | null } | null, initiator?: { frameTreeNodeId?: number, origin?: string } | null }} details */
function givenByOpenParent(details) {
  try {
    const parent = details.frame?.parent;
    const initiator = details.initiator;
    if (!parent || !initiator || typeof parent.frameTreeNodeId !== "number") return false;
    return initiator.frameTreeNodeId === parent.frameTreeNodeId && typeof initiator.origin === "string" && initiator.origin !== "null";
  } catch {
    return false;
  }
}

function sameFrame(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return typeof a.frameTreeNodeId === "number" && a.frameTreeNodeId === b.frameTreeNodeId;
}

/** Electron 43 / Chromium 150: a direct main-frame blob: PDF preview iframe gets blocked as same-origin unless exempted here. */
function pdfBlobPreviewNavigationAllowed(details, parsedUrl, mainFrame, serverOriginAllowed) {
  if (parsedUrl.protocol !== "blob:" || parsedUrl.origin === "null" || !mainFrame) return false;
  try {
    const frame = details.frame;
    const initiator = details.initiator;
    if (!frame || frame.name !== PDF_PREVIEW_FRAME_NAME) return false;
    if (!sameFrame(frame.parent, mainFrame) || !sameFrame(initiator, mainFrame)) return false;
    const hostOrigin = initiator?.origin;
    if (typeof hostOrigin !== "string" || hostOrigin === "null" || hostOrigin !== mainFrame.origin) return false;
    return parsedUrl.origin === hostOrigin && serverOriginAllowed(hostOrigin);
  } catch {
    return false;
  }
}

/** Chromium 150's built-in PDF viewer mounts chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai subframes inside the PDF blob iframe. */
function isPdfViewerExtensionUrl(parsedUrl) {
  return parsedUrl.protocol === "chrome-extension:" && parsedUrl.href.startsWith(CHROMIUM_PDF_VIEWER_PREFIX);
}

function pdfViewerExtensionFrameAllowed(details, parsedUrl, mainFrame, serverOriginAllowed) {
  if (!isPdfViewerExtensionUrl(parsedUrl) || !mainFrame) return false;
  try {
    const parent = details.frame?.parent;
    if (!parent) return false;
    const pdfFrame = parent.origin === CHROMIUM_PDF_VIEWER_ORIGIN ? parent.parent : parent;
    if (!pdfFrame || pdfFrame.name !== PDF_PREVIEW_FRAME_NAME || !sameFrame(pdfFrame.parent, mainFrame)) return false;
    if (parent.origin === CHROMIUM_PDF_VIEWER_ORIGIN && !sameFrame(details.initiator, parent)) return false;
    const pdfOrigin = new URL(pdfFrame.url).origin;
    return pdfFrame.url.startsWith("blob:") && pdfOrigin !== "null"
      && pdfOrigin === mainFrame.origin && serverOriginAllowed(pdfOrigin);
  } catch {
    return false;
  }
}

export function createAppFrameFallback({ webContents, localOrigin, hostOriginAllowed, serverOrigins, log }) {
  const allowHost = typeof hostOriginAllowed === "function" ? hostOriginAllowed : (origin) => origin === localOrigin();
  const isServerOrigin = (origin) => origin === localOrigin() || serverOrigins().has(origin);
  return (details, explicitUrl) => {
    if (details.isMainFrame) return;
    const isRedirect = explicitUrl !== undefined;
    const url = isRedirect ? explicitUrl : details.url;
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      details.preventDefault();
      return;
    }
    if (parsedUrl.protocol === "chrome-extension:") {
      if (isRedirect || !pdfViewerExtensionFrameAllowed(details, parsedUrl, webContents.mainFrame, isServerOrigin)) {
        details.preventDefault();
        log(`blocked subframe navigation to ${url}`);
      }
      return;
    }
    if (!appFrameNavigationAllowed(details)
      && !mojoPoetryHostNavigationAllowed(details, webContents.mainFrame, allowHost)) {
      details.preventDefault();
      return;
    }
    if (parsedUrl.protocol === "blob:" && parsedUrl.origin === "null") {
      details.preventDefault();
      log(`blocked subframe navigation to ${url}`);
      return;
    }
    if (isServerOrigin(parsedUrl.origin)) {
      if (!isRedirect && pdfBlobPreviewNavigationAllowed(details, parsedUrl, webContents.mainFrame, isServerOrigin)) {
        return;
      }
      details.preventDefault();
      log(`blocked subframe navigation to ${url}`);
    }
  };
}
