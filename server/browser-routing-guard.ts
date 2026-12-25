// Runtime enforcement helpers for configurable browser routing on both MCP boundaries:
// 1. Built-in browser MCP (`/api/internal/browser/mcp`): pre-navigation URL guard + post-navigation redirect guard.
// 2. Local computer MCP (`/api/internal/computer-control`): pre-call URL guard that blocks `"built-in"`-routed URLs
//    from opening in the host browser while leaving native desktop apps, files, shell, and `"local"`/default sites intact.
import {
  hasActiveBrowserRouting,
  matchBrowserRoutingRule,
  parseTargetAddress,
  resolveBrowserTarget,
  type BrowserRoutingConfig,
} from "./browser-routing.ts";
import { sanitizeUrl } from "./browser-tool-shape.ts";

const BUILTIN_URL_TOOLS: ReadonlySet<string> = new Set([
  "agent_browser_open",
  "agent_browser_navigate",
  "agent_browser_read",
  "agent_browser_tab_new",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Extracts the requested navigation URL from a built-in browser `tools/call` params object, if any. */
export function builtInCallRequestedUrl(params: unknown): string | null {
  if (!isRecord(params) || typeof params.name !== "string") return null;
  const args = isRecord(params.arguments) ? params.arguments : null;
  if (!args) return null;
  if (BUILTIN_URL_TOOLS.has(params.name) && typeof args.url === "string" && args.url.trim()) {
    return args.url.trim();
  }
  if (params.name === "agent_browser_tabs" && args.action === "new" && typeof args.url === "string" && args.url.trim()) {
    return args.url.trim();
  }
  return null;
}

const BUILTIN_NAVIGATING_TOOLS: ReadonlySet<string> = new Set([
  ...BUILTIN_URL_TOOLS,
  "agent_browser_tabs",
  "agent_browser_back",
  "agent_browser_forward",
  "agent_browser_reload",
  "agent_browser_click",
  "agent_browser_press",
  "agent_browser_fill",
  "agent_browser_type",
  "agent_browser_select",
  "agent_browser_check",
  "agent_browser_uncheck",
  "agent_browser_upload",
  "agent_browser_dialog",
  "agent_browser_wait",
  "agent_browser_eval",
]);

/** Whether a built-in browser tool call may change the active page URL (including click/key/form/script redirects). */
export function builtInCallMayNavigate(params: unknown): boolean {
  if (!isRecord(params) || typeof params.name !== "string") return false;
  return BUILTIN_NAVIGATING_TOOLS.has(params.name);
}

const URL_IN_TEXT_RE = /\bhttps?:\/\/[^\s"'<>)\]]+/giu;

/** Extracts candidate final page URLs observed in a built-in browser MCP tool result (for post-redirect checking). */
export function extractResultUrls(result: unknown): string[] {
  if (!isRecord(result) || result.isError === true) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim().replace(/[.,;:!?]+$/u, "");
    if (!trimmed || seen.has(trimmed)) return;
    if (parseTargetAddress(trimmed)) {
      seen.add(trimmed);
      found.push(trimmed);
    }
  };
  if (isRecord(result.structuredContent)) {
    const response = isRecord(result.structuredContent.response) ? result.structuredContent.response : null;
    const data = response && isRecord(response.data) ? response.data : null;
    add(data?.url);
    add(data?.origin);
  }
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
      // Check the lead status/navigation line(s) where agent-browser and ChromeEngine report the final page URL.
      const lead = part.text.split("\n").slice(0, 6).join("\n");
      for (const match of lead.matchAll(URL_IN_TEXT_RE)) add(match[0]);
    }
  }
  return found;
}

export interface BuiltInRoutingGuardInput {
  url: string;
  routing: BrowserRoutingConfig | undefined;
  localMounted: boolean;
  localAvailable?: boolean;
  explicitOverride?: "built-in" | "local" | null;
  redirected?: boolean;
}

/** Checks whether a URL is forbidden inside the built-in browser because `browserRouting` routes it to `"local"`.
 * Returns a plain-language refusal string if blocked, or null if allowed in the built-in browser. */
export function builtInBrowserRoutingRefusal(input: BuiltInRoutingGuardInput): string | null {
  if (!hasActiveBrowserRouting(input.routing)) return null;
  const decision = resolveBrowserTarget({
    url: input.url,
    routing: input.routing,
    mounted: { computer: input.localMounted ? "local" : null, browser: true },
    browserEnabled: true,
    localAvailable: input.localAvailable ?? input.localMounted,
    explicitOverride: input.explicitOverride ?? null,
  });
  if (decision.target !== "local") return null;

  const displayUrl = sanitizeUrl(input.url) || parseTargetAddress(input.url)?.host || "that address";
  const matched = decision.matchedRule ? `rule "${decision.matchedRule.match}"` : "the configured browser routing policy";
  const verb = input.redirected ? `The page redirected to ${displayUrl}, which` : `${displayUrl}`;
  if (!decision.allowed) {
    return `${verb} is configured for this computer's local browser by ${matched}, and this computer is not mounted or available this turn. Do not open or continue it in the built-in browser; tell the user this site requires their local browser.`;
  }
  return `${verb} is configured for this computer's local browser by ${matched}. Do not open it in the built-in browser — use this computer's browser tools (launch_app with urls) instead.`;
}

/** Extracts the raw first http(s) URL from a local-computer MCP `tools/call` frame so port and loopback patterns
 * (e.g. `127.0.0.1:28641`, `localhost:3000`, `[::1]:8080`) survive all the way to the gate. */
export function extractLocalComputerCallUrl(frame: unknown): string | undefined {
  const params = (frame as { params?: { name?: unknown; arguments?: Record<string, unknown> } } | null)?.params;
  const args = params?.arguments;
  if (!args || typeof args !== "object") return undefined;
  const urls = Array.isArray(args.urls) ? args.urls : [];
  for (const candidate of [...urls, args.url]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 2_048) continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        // Send only scheme + host[:port] (no path, query, credentials, or fragment) to the loopback gate.
        return `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface LocalComputerRoutingGuardInput {
  /** Origin/URL (`targetUrl` query param) or bare host (`site` query param) from the computer-control gate request. */
  targetUrl?: string | null;
  site?: string | null;
  routing: BrowserRoutingConfig | undefined;
  computerOff?: boolean;
  browserEnabled: boolean;
  browserMounted: boolean;
  builtInBusy?: boolean;
  requiresLogin?: boolean;
  explicitOverride?: "built-in" | "local" | null;
}

/** Checks whether a local-computer URL launch/navigation is forbidden because `browserRouting` routes it to `"built-in"`.
 * Non-URL desktop calls (apps without URLs, files, screenshots, clicks, native apps) always return null (allowed). */
export function localComputerRoutingRefusal(input: LocalComputerRoutingGuardInput): string | null {
  const candidate = input.targetUrl?.trim() || input.site?.trim() || "";
  if (!candidate || !hasActiveBrowserRouting(input.routing)) return null;
  if (!parseTargetAddress(candidate)) return null;

  const decision = resolveBrowserTarget({
    url: candidate,
    routing: input.routing,
    mounted: { computer: "local", browser: input.browserMounted },
    computerOff: input.computerOff,
    browserEnabled: input.browserEnabled,
    localAvailable: true,
    builtInBusy: input.builtInBusy,
    requiresLogin: input.requiresLogin,
    explicitOverride: input.explicitOverride ?? null,
  });

  if (decision.target !== "built-in") {
    // Also refuse if Works on is Off.
    if (!decision.allowed && decision.reason === "boundary-off") return decision.message;
    return null;
  }

  const rule = decision.matchedRule ?? matchBrowserRoutingRule(candidate, input.routing);
  const scope = rule ? `rule "${rule.match}"` : "the no-login browser routing policy";
  const display = parseTargetAddress(candidate)?.host ?? candidate;
  if (!decision.allowed) {
    return `Opening ${display} in this computer's browser was refused: ${decision.message}`;
  }
  return `Opening ${display} in this computer's browser was refused because ${scope} routes it to the built-in browser. Use the built-in browser tools (agent_browser_open) instead; do not launch this computer's browser for it.`;
}

/** Runs post-navigation redirect protection on the built-in browser MCP response: if the final URL after navigation
 * resolves to `"local"`, resets the tab to `about:blank` (best-effort) and returns an `isError: true` refusal. */
export async function enforceBuiltInPostNavigationRouting(input: {
  params: unknown;
  result: unknown;
  routing: BrowserRoutingConfig | undefined;
  localMounted: boolean;
  localAvailable?: boolean;
  explicitOverride?: "built-in" | "local" | null;
  currentPageUrl?: () => string | null | Promise<string | null>;
  resetToBlank?: () => Promise<void>;
}): Promise<unknown> {
  if (!hasActiveBrowserRouting(input.routing) || !builtInCallMayNavigate(input.params)) return input.result;
  if (isRecord(input.result) && input.result.isError === true) return input.result;

  const candidates = new Set<string>(extractResultUrls(input.result));
  // Only probe the live page URL when the tool result itself did not already report a URL (avoid extra RPC on every click).
  if (candidates.size === 0 && input.currentPageUrl) {
    const liveUrl = await Promise.resolve(input.currentPageUrl()).catch(() => null);
    if (liveUrl) candidates.add(liveUrl);
  }

  for (const finalUrl of candidates) {
    const refusal = builtInBrowserRoutingRefusal({
      url: finalUrl,
      routing: input.routing,
      localMounted: input.localMounted,
      localAvailable: input.localAvailable,
      explicitOverride: input.explicitOverride,
      redirected: true,
    });
    if (refusal) {
      await input.resetToBlank?.().catch(() => undefined);
      return { isError: true, content: [{ type: "text", text: refusal }] };
    }
  }
  return input.result;
}
