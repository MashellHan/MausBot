import { t } from "@/lib/i18n";

/** An absolute host path the desktop's Show in folder can open. */
export const REVEALABLE_PATH = /^(?:\/(?!\/)|[a-zA-Z]:[\\/])/;

/** Normalises a raw message file link (`file://` URL or percent-encoded path) to a decoded host path for display and Finder reveal. */
export function normalizeHostFilePath(filePath: string): string {
  if (/^file:\/\//i.test(filePath)) {
    try {
      const url = new URL(filePath);
      if (url.username || url.password || url.port || url.search || url.hash) return filePath;
      const decoded = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname !== "localhost") return `//${url.hostname}${decoded}`;
      return /^\/[a-z]:[\\/]/i.test(decoded) ? decoded.slice(1) : decoded;
    } catch {
      return filePath;
    }
  }
  const withoutSuffix = filePath.split(/[?#]/, 1)[0]!;
  try {
    return decodeURIComponent(withoutSuffix);
  } catch {
    return withoutSuffix;
  }
}

export function canRevealHostPath(filePath: string): boolean {
  return !filePath.includes("\0") && REVEALABLE_PATH.test(filePath);
}

/** The desktop's Show in folder; absent in a browser and for a remote client. */
export function revealBridge(): NonNullable<Window["ogb"]>["revealInFolder"] {
  const ogb = typeof window === "undefined" ? undefined : window.ogb;
  return ogb?.remoteClient?.active ? undefined : ogb?.revealInFolder;
}

export type RevealHostPathResult = "shown" | "missing" | "failed" | "unavailable";

export async function revealHostPath(filePath: string): Promise<RevealHostPathResult> {
  const reveal = revealBridge();
  if (!reveal || filePath.includes("\0") || !REVEALABLE_PATH.test(filePath)) return "unavailable";
  try {
    const result = await reveal(filePath);
    if (result === "missing") return "missing";
    if (result !== "shown") return "failed";
    return "shown";
  } catch {
    return "failed";
  }
}

export function revealProblemText(result: RevealHostPathResult): string {
  if (result === "missing") return t("attach.revealMissing");
  if (result === "failed") return t("attach.revealFailed");
  return "";
}
