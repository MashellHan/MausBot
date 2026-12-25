// Runtime enforcement helpers for configurable browser routing on both MCP boundaries:
// 1. Built-in browser MCP (`/api/internal/browser/mcp`): pre-navigation URL guard + authoritative post-navigation
//    tab-scoped redirect guard (never scrapes arbitrary page body/snapshot links).
// 2. Local computer MCP (`/api/internal/computer-control`): pre-call multi-URL batch guard that blocks any batch
//    containing a `"built-in"`-routed or boundary-off URL while leaving native desktop apps, files, shell, and
//    `"local"`/default sites intact.
import {
  hasActiveBrowserRouting,
  matchBrowserRoutingRule,
  parseTargetAddress,
  resolveBrowserTarget,
  type BrowserRoutingConfig,
  type BrowserRoutingTarget,
} from "./browser-routing.ts";
import { sanitizeUrl } from "./browser-tool-shape.ts";

const BUILTIN_URL_TOOLS: ReadonlySet<string> = new Set([
  "agent_browser_open",
  "agent_browser_navigate",
  "agent_browser_read",
  "agent_browser_tab_new",
]);

export const MAX_LOCAL_CALL_URLS = 16;
const TAB_ID_RE = /^t[1-9]\d{0,8}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeTabId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed) && Number(trimmed) >= 1) return `t${trimmed}`;
  return TAB_ID_RE.test(trimmed) ? trimmed : undefined;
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

/** Extracts the explicit target tab ID (`t1`, `t2`, …) from a built-in browser `tools/call` params object, if any.
 * Returns `undefined` when omitted or when `tab: "new"` requests a freshly allocated tab. */
export function builtInCallTargetTab(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined;
  const args = isRecord(params.arguments) ? params.arguments : null;
  return normalizeTabId(args?.tab);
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
  if (params.name === "agent_browser_tabs") {
    const args = isRecord(params.arguments) ? params.arguments : null;
    return args?.action === "new" || args?.action === "switch";
  }
  return BUILTIN_NAVIGATING_TOOLS.has(params.name);
}

/** Extracts ONLY authoritative structured page URLs from a legacy agent-browser result (`structuredContent.response.data.url`).
 * Never scrapes page body, snapshot text, or free-form prose lines. */
export function extractStructuredResultUrls(result: unknown): string[] {
  if (!isRecord(result) || result.isError === true) return [];
  if (!isRecord(result.structuredContent)) return [];
  const response = isRecord(result.structuredContent.response) ? result.structuredContent.response : null;
  const data = response && isRecord(response.data) ? response.data : null;
  if (!data) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const value of [data.url, data.origin]) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (parseTargetAddress(trimmed)) {
      seen.add(trimmed);
      found.push(trimmed);
    }
  }
  return found;
}

/** Extracts the authoritative single-URL answer from an explicit `agent_browser_get_url` probe result.
 * Only parses the structured field or the exact single-line URL answer of `agent_browser_get_url`, never page prose. */
export function parseGetUrlProbeResult(result: unknown): string | null {
  if (!isRecord(result) || result.isError === true) return null;
  const structured = extractStructuredResultUrls(result)[0];
  if (structured) return structured;
  if (!Array.isArray(result.content)) return null;
  for (const part of result.content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const trimmed = part.text.trim();
    if (!trimmed || trimmed.includes("\n") || trimmed.includes(" ")) continue;
    if (trimmed === "about:blank") return null;
    if (parseTargetAddress(trimmed)) return trimmed;
  }
  return null;
}

export interface AuthoritativeTabState {
  tab: string | null;
  url: string;
}

export interface ParsedBrowserStatus {
  tab: string | null;
  url: string | null;
  tabs: Array<{ tab: string; url: string; active: boolean; openedBy?: string }>;
}

/** Parses the authoritative JSON payload returned by `agent_browser_status`. Returns null if not structured JSON. */
export function parseBrowserStatusResult(result: unknown): ParsedBrowserStatus | null {
  if (!isRecord(result) || result.isError === true || !Array.isArray(result.content)) return null;
  for (const part of result.content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const trimmed = part.text.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed) || !Array.isArray(parsed.tabs)) continue;
      const tabs: ParsedBrowserStatus["tabs"] = [];
      for (const entry of parsed.tabs) {
        if (!isRecord(entry) || typeof entry.tab !== "string" || typeof entry.url !== "string") continue;
        const tabId = normalizeTabId(entry.tab);
        if (!tabId) continue;
        tabs.push({
          tab: tabId,
          url: entry.url.trim(),
          active: entry.active === true,
          ...(typeof entry.openedBy === "string" && normalizeTabId(entry.openedBy) ? { openedBy: normalizeTabId(entry.openedBy) } : {}),
        });
      }
      const tab = normalizeTabId(parsed.tab) ?? null;
      const url = typeof parsed.url === "string" && parsed.url.trim() && parsed.url.trim() !== "about:blank"
        ? parsed.url.trim()
        : null;
      return { tab, url, tabs };
    } catch {
      continue;
    }
  }
  return null;
}

/** Extracts any newly opened tab IDs explicitly announced by ChromeEngine's `openedNote` or `agent_browser_open` / `agent_browser_tabs` lead status line.
 * Only matches the exact engine status prefix (`Opened ... in tN`, `Opened tN at ...`, `The page opened a new tab tN at ...`), never URLs. */
export function extractReportedTabIds(result: unknown): { createdTab?: string; popupTabs: string[] } {
  const popupTabs: string[] = [];
  let createdTab: string | undefined;
  if (!isRecord(result) || result.isError === true || !Array.isArray(result.content)) return { popupTabs };
  const seenPopups = new Set<string>();
  for (const part of result.content) {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue;
    const text = part.text;
    if (!createdTab) {
      const openedIn = /^Opened [^\n]+ in (t[1-9]\d{0,8})(?:[;.]|\s|$)/u.exec(text);
      const openedAt = /^Opened (t[1-9]\d{0,8}) at /u.exec(text);
      const matched = openedIn?.[1] ?? openedAt?.[1];
      if (matched) createdTab = matched;
    }
    for (const match of text.matchAll(/(?:^|; take a snapshot to act on it\. )The page opened a new tab (t[1-9]\d{0,8}) at /gu)) {
      const id = match[1];
      if (id && !seenPopups.has(id)) {
        seenPopups.add(id);
        popupTabs.push(id);
      }
    }
  }
  return { ...(createdTab ? { createdTab } : {}), popupTabs };
}

export interface BuiltInRoutingGuardInput {
  url: string;
  routing: BrowserRoutingConfig | undefined;
  localMounted: boolean;
  localAvailable?: boolean;
  requiresLogin?: boolean;
  explicitOverride?: BrowserRoutingTarget | null;
  redirected?: boolean;
  /** Optional exact tab ID (`t1`, `t2`, …) that landed on the disallowed URL during post-navigation detection. */
  tab?: string | null;
  /** Whether post-navigation detection successfully reset the tab to `about:blank`. */
  resetApplied?: boolean;
}

/** Checks whether a URL is forbidden inside the built-in browser because `browserRouting` or an explicit user override routes it to `"local"`.
 * Clearly distinguishes pre-navigation blocks (`redirected: false`) from post-redirect detection & tab reset (`redirected: true`). */
export function builtInBrowserRoutingRefusal(input: BuiltInRoutingGuardInput): string | null {
  const hasOverride = Boolean(input.explicitOverride);
  if (!hasOverride && !hasActiveBrowserRouting(input.routing)) return null;
  const decision = resolveBrowserTarget({
    url: input.url,
    routing: input.routing,
    mounted: { computer: input.localMounted ? "local" : null, browser: true },
    browserEnabled: true,
    localAvailable: input.localAvailable ?? input.localMounted,
    requiresLogin: input.requiresLogin,
    explicitOverride: input.explicitOverride ?? null,
  });
  if (decision.target !== "local") return null;

  const displayUrl = sanitizeUrl(input.url) || parseTargetAddress(input.url)?.host || "that address";
  const matched = decision.reason === "explicit-override"
    ? "the user's explicit request to use this computer's local browser"
    : decision.matchedRule
      ? `rule "${decision.matchedRule.match}"`
      : "the configured browser routing policy";

  if (input.redirected) {
    const tabLabel = input.tab ? `tab ${input.tab}` : "the built-in browser tab";
    const resetClause = input.resetApplied === false
      ? `Attempted to reset ${tabLabel} to about:blank to stop interacting with it.`
      : `Reset ${tabLabel} to about:blank to stop interacting with it.`;
    if (!decision.allowed) {
      return `Detected after redirect that ${tabLabel} landed on ${displayUrl}, which is routed to this computer's local browser by ${matched}, and this computer is not mounted or available this turn. ${resetClause} Do not continue in the built-in browser; tell the user this site requires their local browser.`;
    }
    return `Detected after redirect that ${tabLabel} landed on ${displayUrl}, which is routed to this computer's local browser by ${matched}. ${resetClause} Use this computer's browser tools (launch_app with urls) instead.`;
  }

  if (!decision.allowed) {
    return `Blocked before navigation: ${displayUrl} is routed to this computer's local browser by ${matched}, and this computer is not mounted or available this turn. It was not opened in the built-in browser; tell the user this site requires their local browser.`;
  }
  return `Blocked before navigation: ${displayUrl} is routed to this computer's local browser by ${matched}. It was not opened in the built-in browser — use this computer's browser tools (launch_app with urls) instead.`;
}

export interface ExtractedLocalComputerCallUrls {
  readonly urls: string[];
  readonly truncated: boolean;
}

/** Extracts all unique valid http(s) origins (`scheme//host[:port]`) from a local-computer MCP `tools/call` frame
 * (both `arguments.urls[]` and `arguments.url`), recording `truncated: true` when more than `MAX_LOCAL_CALL_URLS`
 * distinct valid origins appear so the routing gate can fail closed instead of silently dropping tail URLs. */
export function extractLocalComputerCallUrlsDetailed(frame: unknown): ExtractedLocalComputerCallUrls {
  const params = (frame as { params?: { name?: unknown; arguments?: Record<string, unknown> } } | null)?.params;
  const args = params?.arguments;
  if (!args || typeof args !== "object") return { urls: [], truncated: false };
  const urls = Array.isArray(args.urls) ? args.urls : [];
  const found: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const candidate of [...urls, args.url]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed || trimmed.length > 2_048) continue;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        // Send only scheme + host[:port] (no path, query, credentials, or fragment) to the loopback gate.
        const origin = `${parsed.protocol}//${parsed.host}`;
        if (!seen.has(origin)) {
          if (found.length >= MAX_LOCAL_CALL_URLS) {
            truncated = true;
            break;
          }
          seen.add(origin);
          found.push(origin);
        }
      }
    } catch {
      continue;
    }
  }
  return { urls: found, truncated };
}

/** Extracts all unique valid http(s) origins (`scheme//host[:port]`) from a local-computer MCP `tools/call` frame
 * (both `arguments.urls[]` and `arguments.url`), bounded to `MAX_LOCAL_CALL_URLS`. */
export function extractLocalComputerCallUrls(frame: unknown): string[] {
  return extractLocalComputerCallUrlsDetailed(frame).urls;
}

/** Backward-compatible single-URL extractor: returns the first valid http(s) origin in a local-computer MCP call frame. */
export function extractLocalComputerCallUrl(frame: unknown): string | undefined {
  return extractLocalComputerCallUrls(frame)[0];
}

/** Encodes a list of validated origins into a compact comma-separated query value for `/api/internal/computer-control`. */
export function encodeTargetUrlsQuery(urls: readonly string[]): string {
  return urls.slice(0, MAX_LOCAL_CALL_URLS).join(",");
}

export interface DecodedTargetUrlsQuery {
  readonly urls: string[];
  readonly truncated: boolean;
}

/** Decodes `targetUrls`, `targetUrl`, and `targetUrlsTruncated` query parameters from `/api/internal/computer-control`,
 * marking `truncated: true` if either the caller reported overflow or more than `MAX_LOCAL_CALL_URLS` unique origins were sent. */
export function decodeTargetUrlsQueryDetailed(params: URLSearchParams): DecodedTargetUrlsQuery {
  const result: string[] = [];
  const seen = new Set<string>();
  let truncated = params.get("targetUrlsTruncated") === "1";
  const push = (raw: string | null) => {
    if (!raw) return;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      if (result.length >= MAX_LOCAL_CALL_URLS) {
        truncated = true;
        return;
      }
      seen.add(trimmed);
      result.push(trimmed);
    }
  };
  for (const value of params.getAll("targetUrls")) push(value);
  for (const value of params.getAll("targetUrl")) push(value);
  return { urls: result, truncated };
}

/** Decodes `targetUrls` and/or `targetUrl` query parameters from `/api/internal/computer-control` into deduplicated candidates. */
export function decodeTargetUrlsQuery(params: URLSearchParams): string[] {
  return decodeTargetUrlsQueryDetailed(params).urls;
}

export interface LocalComputerRoutingGuardInput {
  /** All origins/URLs (`targetUrls` query param) from a batch call such as `launch_app({ urls: [...] })`. */
  targetUrls?: readonly string[] | null;
  /** True when the batch carried more than `MAX_LOCAL_CALL_URLS` distinct origins (fail-closed when routing/override/Off applies). */
  targetUrlsTruncated?: boolean;
  /** Single origin/URL (`targetUrl` query param) for backward compatibility. */
  targetUrl?: string | null;
  /** Bare host (`site` query param) fallback when no `targetUrls`/`targetUrl` was sent. */
  site?: string | null;
  routing: BrowserRoutingConfig | undefined;
  computerOff?: boolean;
  browserEnabled: boolean;
  browserMounted: boolean;
  builtInBusy?: boolean;
  requiresLogin?: boolean;
  explicitOverride?: BrowserRoutingTarget | null;
}

/** Checks whether a local-computer URL launch/navigation (single or multi-URL batch) is forbidden because
 * `browserRouting`, an explicit user override, or the `Off` boundary blocks any URL in the batch.
 * Non-URL desktop calls (apps without URLs, files, screenshots, clicks, native apps) always return null (allowed). */
export function localComputerRoutingRefusal(input: LocalComputerRoutingGuardInput): string | null {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim() ?? "";
    if (!trimmed || seen.has(trimmed)) return;
    if (!parseTargetAddress(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  if (input.targetUrls) for (const item of input.targetUrls) add(item);
  add(input.targetUrl);
  if (candidates.length === 0) add(input.site);

  const hasOverride = Boolean(input.explicitOverride);
  const routingActive = Boolean(input.computerOff || hasOverride || hasActiveBrowserRouting(input.routing));
  if (candidates.length === 0 && !input.targetUrlsTruncated) return null;
  if (!routingActive) return null;

  for (const candidate of candidates) {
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
      if (!decision.allowed && decision.reason === "boundary-off") return decision.message;
      continue;
    }

    const rule = decision.matchedRule ?? matchBrowserRoutingRule(candidate, input.routing);
    const scope = decision.reason === "explicit-override"
      ? "the user's explicit request to use the built-in browser"
      : rule
        ? `rule "${rule.match}"`
        : "the no-login browser routing policy";
    const parsed = parseTargetAddress(candidate);
    const display = parsed ? `${parsed.host}${parsed.port !== null ? `:${parsed.port}` : ""}` : candidate;
    if (!decision.allowed) {
      return `Opening ${display} in this computer's browser was refused before launch: ${decision.message}`;
    }
    return `Opening ${display} in this computer's browser was refused before launch because ${scope} routes it to the built-in browser. Use the built-in browser tools (agent_browser_open) instead; do not launch this computer's browser for it.`;
  }

  if (input.targetUrlsTruncated) {
    if (input.computerOff) {
      return "Works on is Off for this bot, so neither the built-in browser nor this computer's browser can be used.";
    }
    return `Opening more than ${MAX_LOCAL_CALL_URLS} distinct sites in one local browser batch was refused before launch because browser routing must verify every destination. Split the call into smaller batches of at most ${MAX_LOCAL_CALL_URLS} sites.`;
  }

  return null;
}

/** Runs authoritative post-navigation redirect protection on the built-in browser MCP response:
 * - Reads the real active/target tab URL (and any popup/new tab created by the call) via `probeTabs` rather than scraping page text.
 * - If any affected tab landed on a URL routed to `"local"`, resets ONLY that exact tab to `about:blank` (preserving other tabs and threads)
 *   and returns an `isError: true` refusal clearly labeled as post-redirect detection + reset. */
export async function enforceBuiltInPostNavigationRouting(input: {
  params: unknown;
  result: unknown;
  routing: BrowserRoutingConfig | undefined;
  localMounted: boolean;
  localAvailable?: boolean;
  requiresLogin?: boolean;
  explicitOverride?: BrowserRoutingTarget | null;
  /** Authoritative tab/URL probe for the tab(s) touched by this call. */
  probeTabs?: (targetTab: string | undefined, reported: { createdTab?: string; popupTabs: string[] }) => Promise<AuthoritativeTabState[]>;
  /** Legacy fallback single-URL probe (used only when `probeTabs` is not provided). */
  currentPageUrl?: (targetTab?: string) => string | null | Promise<string | null>;
  /** Resets the offending tab (`tab` when known, or active tab on single-tab engines) to `about:blank`. */
  resetToBlank?: (tab?: string) => Promise<void>;
}): Promise<unknown> {
  const hasOverride = Boolean(input.explicitOverride);
  if ((!hasOverride && !hasActiveBrowserRouting(input.routing)) || !builtInCallMayNavigate(input.params)) return input.result;
  if (isRecord(input.result) && input.result.isError === true) return input.result;

  const targetTab = builtInCallTargetTab(input.params);
  const reported = extractReportedTabIds(input.result);
  const inspected: AuthoritativeTabState[] = [];
  const seen = new Set<string>();
  const addState = (tab: string | null, url: string | null | undefined) => {
    if (!url) return;
    const trimmed = url.trim();
    if (!trimmed || trimmed === "about:blank" || !parseTargetAddress(trimmed)) return;
    const key = `${tab ?? ""}::${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    inspected.push({ tab, url: trimmed });
  };

  if (input.probeTabs) {
    const probed = await input.probeTabs(targetTab, reported).catch(() => [] as AuthoritativeTabState[]);
    for (const state of probed) addState(state.tab, state.url);
  } else if (input.currentPageUrl) {
    const effectiveTab = targetTab ?? reported.createdTab;
    const liveUrl = await Promise.resolve(input.currentPageUrl(effectiveTab)).catch(() => null);
    addState(effectiveTab ?? null, liveUrl);
  }

  // Fallback for legacy agent-browser structured metadata only (never page body text).
  if (inspected.length === 0) {
    for (const structuredUrl of extractStructuredResultUrls(input.result)) {
      addState(targetTab ?? reported.createdTab ?? null, structuredUrl);
    }
  }

  const violations: Array<{ tab: string | null; url: string }> = [];
  for (const state of inspected) {
    const refusal = builtInBrowserRoutingRefusal({
      url: state.url,
      routing: input.routing,
      localMounted: input.localMounted,
      localAvailable: input.localAvailable,
      requiresLogin: input.requiresLogin,
      explicitOverride: input.explicitOverride,
      redirected: true,
      tab: state.tab,
    });
    if (refusal) violations.push(state);
  }

  if (violations.length === 0) return input.result;

  let resetApplied = true;
  const resetTabs = new Set<string | undefined>();
  for (const violation of violations) {
    const resetTarget = violation.tab ?? targetTab ?? reported.createdTab;
    if (resetTabs.has(resetTarget)) continue;
    resetTabs.add(resetTarget);
    if (input.resetToBlank) {
      const ok = await input.resetToBlank(resetTarget).then(() => true, () => false);
      if (!ok) resetApplied = false;
    }
  }

  const primary = violations[0]!;
  const refusal = builtInBrowserRoutingRefusal({
    url: primary.url,
    routing: input.routing,
    localMounted: input.localMounted,
    localAvailable: input.localAvailable,
    requiresLogin: input.requiresLogin,
    explicitOverride: input.explicitOverride,
    redirected: true,
    tab: primary.tab ?? targetTab ?? reported.createdTab ?? null,
    resetApplied,
  });
  return { isError: true, content: [{ type: "text", text: refusal ?? "Redirected to a local-routed site and reset tab to about:blank." }] };
}

/** Builds an authoritative `probeTabs` callback over any `agentRpc` bridge (Chrome CDP `agent_browser_status` or legacy `agent_browser_get_url`).
 * Keeps multi-tab / popup tab inspection isolated to the touched tab(s) only, never inspecting unrelated tabs. */
export function createBuiltInTabProber(options: {
  multiTab: boolean;
  rpc: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}): (targetTab: string | undefined, reported: { createdTab?: string; popupTabs: string[] }) => Promise<AuthoritativeTabState[]> {
  return async (targetTab, reported) => {
    const states: AuthoritativeTabState[] = [];
    const seenTabs = new Set<string>();
    const addTab = (tab: string | null, url: string | null | undefined) => {
      if (!url || url === "about:blank") return;
      const key = `${tab ?? ""}::${url}`;
      if (seenTabs.has(key)) return;
      seenTabs.add(key);
      states.push({ tab, url });
    };

    if (options.multiTab) {
      const primaryTab = targetTab ?? reported.createdTab;
      const statusRaw = await options.rpc("agent_browser_status", primaryTab ? { tab: primaryTab } : {}).catch(() => null);
      const status = parseBrowserStatusResult(statusRaw);
      if (status) {
        const resolvedPrimary = primaryTab ?? status.tab;
        const primaryEntry = resolvedPrimary ? status.tabs.find((entry) => entry.tab === resolvedPrimary) : undefined;
        addTab(resolvedPrimary ?? null, primaryEntry?.url ?? status.url);
        for (const popupId of reported.popupTabs) {
          const popupEntry = status.tabs.find((entry) => entry.tab === popupId);
          if (popupEntry) {
            addTab(popupEntry.tab, popupEntry.url);
          } else {
            const popupStatus = parseBrowserStatusResult(
              await options.rpc("agent_browser_status", { tab: popupId }).catch(() => null),
            );
            if (popupStatus) addTab(popupId, popupStatus.url);
          }
        }
        return states;
      }
      // Fallback to tab-preserving agent_browser_get_url if status was not structured JSON.
      const probedUrl = parseGetUrlProbeResult(
        await options.rpc("agent_browser_get_url", primaryTab ? { tab: primaryTab } : {}).catch(() => null),
      );
      addTab(primaryTab ?? null, probedUrl);
      for (const popupId of reported.popupTabs) {
        const popupUrl = parseGetUrlProbeResult(
          await options.rpc("agent_browser_get_url", { tab: popupId }).catch(() => null),
        );
        addTab(popupId, popupUrl);
      }
      return states;
    }

    // Legacy single-tab agent-browser engine: query dedicated agent_browser_get_url tool (never page body).
    const legacyUrl = parseGetUrlProbeResult(
      await options.rpc("agent_browser_get_url", {}).catch(() => null),
    );
    addTab(null, legacyUrl);
    return states;
  };
}
