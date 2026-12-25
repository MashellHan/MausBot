// Generic, optional per-site and no-login browser routing configuration (`browserRouting` in config.json)
// and deterministic target resolution shared by runtime guards and system-prompt rendering.
import { z } from "zod";

export const BROWSER_ROUTING_TARGETS = ["built-in", "local"] as const;
export type BrowserRoutingTarget = (typeof BROWSER_ROUTING_TARGETS)[number];

export const BROWSER_ROUTING_NO_LOGIN_MODES = ["default", "built-in", "local"] as const;
export type BrowserRoutingNoLoginMode = (typeof BROWSER_ROUTING_NO_LOGIN_MODES)[number];

export const MAX_BROWSER_ROUTING_RULES = 100;
const MAX_MATCH_LENGTH = 253;

/** Normalizes a rule match pattern into a canonical lowercase host, optional port, and wildcard flag.
 * Returns null if the pattern is malformed or unsafe (scheme, path, query, credentials, whitespace, invalid port). */
export interface ParsedBrowserRoutingPattern {
  readonly raw: string;
  readonly host: string;
  readonly port: number | null;
  readonly wildcardOnly: boolean;
  readonly isLoopback: boolean;
}

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  return lower === "localhost" || lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower === "127.0.0.1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(lower);
}

function isValidIpv4(host: string): boolean {
  if (!IPV4_RE.test(host)) return false;
  return host.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isValidDomainHost(host: string): boolean {
  if (!host || host.length > MAX_MATCH_LENGTH) return false;
  if (host === "localhost") return true;
  if (isValidIpv4(host)) return true;
  if (host === "::1") return true;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => HOST_LABEL_RE.test(label));
}

export function parseBrowserRoutingPattern(rawInput: string): ParsedBrowserRoutingPattern | null {
  const trimmed = rawInput.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_MATCH_LENGTH) return null;
  // Reject URLs with scheme/path/query/fragment/credentials/whitespace/control chars.
  // eslint-disable-next-line no-control-regex
  if (/[\s/?#@\\]/u.test(trimmed) || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;

  let rest = trimmed;
  let wildcardOnly = false;
  if (rest.startsWith("*.")) {
    wildcardOnly = true;
    rest = rest.slice(2);
    if (!rest || rest.startsWith("*")) return null;
  } else if (rest.includes("*")) {
    return null;
  }

  let host: string;
  let port: number | null = null;

  if (rest.startsWith("[")) {
    if (wildcardOnly) return null;
    const close = rest.indexOf("]");
    if (close < 2) return null;
    host = rest.slice(1, close);
    const tail = rest.slice(close + 1);
    if (tail) {
      if (!tail.startsWith(":")) return null;
      const portText = tail.slice(1);
      if (!/^\d{1,5}$/u.test(portText)) return null;
      const parsedPort = Number(portText);
      if (parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
    }
    if (host !== "::1") return null;
  } else {
    const colon = rest.lastIndexOf(":");
    if (colon !== -1) {
      if (rest.indexOf(":") !== colon) return null;
      const portText = rest.slice(colon + 1);
      if (!/^\d{1,5}$/u.test(portText)) return null;
      const parsedPort = Number(portText);
      if (parsedPort < 1 || parsedPort > 65535) return null;
      port = parsedPort;
      host = rest.slice(0, colon);
    } else {
      host = rest;
    }
  }

  host = host.replace(/\.+$/u, "");
  if (!isValidDomainHost(host)) return null;
  if (wildcardOnly && (host === "localhost" || isValidIpv4(host) || host === "::1")) return null;

  return {
    raw: trimmed,
    host,
    port,
    wildcardOnly,
    isLoopback: isLoopbackHost(host),
  };
}

export const browserRoutingRuleSchema = z.object({
  match: z.string().trim().min(1).max(MAX_MATCH_LENGTH).refine(
    (value) => parseBrowserRoutingPattern(value) !== null,
    { message: "match must be a hostname, host:port, *.domain wildcard, or loopback address (localhost, 127.0.0.1, [::1])" },
  ),
  target: z.enum(BROWSER_ROUTING_TARGETS),
}).strict();

export const browserRoutingConfigSchema = z.object({
  noLogin: z.enum(BROWSER_ROUTING_NO_LOGIN_MODES).optional(),
  rules: z.array(browserRoutingRuleSchema).max(MAX_BROWSER_ROUTING_RULES).optional(),
}).strict();

export const browserRoutingPatchSchema = z.object({
  noLogin: z.enum(BROWSER_ROUTING_NO_LOGIN_MODES).nullable().optional(),
  rules: z.array(browserRoutingRuleSchema).max(MAX_BROWSER_ROUTING_RULES).nullable().optional(),
}).strict().nullable();

export interface BrowserRoutingRule {
  match: string;
  target: BrowserRoutingTarget;
}

/** Optional per-site and no-login browser routing in `config.json` (`browserRouting`). */
export interface BrowserRoutingConfig {
  /** Where public / no-login / local loopback preview pages route when no site rule matches. Defaults to "default" (backward-compatible). */
  noLogin?: BrowserRoutingNoLoginMode;
  /** Site/host rules matching exact host, host:port, domain suffix / `*.domain` wildcard, or loopback preview addresses. */
  rules?: BrowserRoutingRule[];
}

/** Tolerant reader for stored `config.json` so a malformed entry never breaks server startup. */
export function normalizeBrowserRouting(raw: unknown): BrowserRoutingConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const noLogin = typeof record.noLogin === "string" && (BROWSER_ROUTING_NO_LOGIN_MODES as readonly string[]).includes(record.noLogin)
    ? record.noLogin as BrowserRoutingNoLoginMode
    : undefined;
  const rules: BrowserRoutingRule[] = [];
  if (Array.isArray(record.rules)) {
    for (const item of record.rules.slice(0, MAX_BROWSER_ROUTING_RULES)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.match !== "string" || typeof entry.target !== "string") continue;
      if (!(BROWSER_ROUTING_TARGETS as readonly string[]).includes(entry.target)) continue;
      const parsed = parseBrowserRoutingPattern(entry.match);
      if (!parsed) continue;
      rules.push({ match: parsed.raw, target: entry.target as BrowserRoutingTarget });
    }
  }
  if ((noLogin === undefined || noLogin === "default") && rules.length === 0) return undefined;
  return {
    ...(noLogin && noLogin !== "default" ? { noLogin } : {}),
    ...(rules.length > 0 ? { rules } : {}),
  };
}

export function hasActiveBrowserRouting(routing: BrowserRoutingConfig | undefined): boolean {
  const normalized = normalizeBrowserRouting(routing);
  return Boolean(normalized && ((normalized.noLogin && normalized.noLogin !== "default") || (normalized.rules && normalized.rules.length > 0)));
}

export interface ParsedTargetAddress {
  readonly host: string;
  readonly port: number | null;
  readonly isLoopback: boolean;
}

/** Extracts normalized host and explicit/effective port from a full URL or bare host[:port]. */
export function parseTargetAddress(raw: string | undefined | null): ParsedTargetAddress | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "about:blank" || /^data:/iu.test(trimmed)) return null;
  let parsed: URL;
  try {
    const withScheme = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed)
      ? trimmed
      : `${/^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(?:[:/]|$)/iu.test(trimmed) ? "http" : "https"}://${trimmed}`;
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.+$/u, "");
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : null;
  return {
    host,
    port: port && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
    isLoopback: isLoopbackHost(host),
  };
}

interface RuleMatch {
  readonly rule: BrowserRoutingRule;
  readonly rank: number;
  readonly hostLength: number;
  readonly index: number;
}

/** Ranks a single rule against a parsed target address.
 * Higher `rank` wins:
 *   4: exact host + exact port
 *   3: exact host (no port constraint)
 *   2: domain suffix / `*.domain` + exact port
 *   1: domain suffix / `*.domain` (no port constraint)
 * Ties break by longer matched `host.length`, then earlier rule `index`. */
function matchRule(
  rule: BrowserRoutingRule,
  pattern: ParsedBrowserRoutingPattern,
  address: ParsedTargetAddress,
  index: number,
): RuleMatch | null {
  if (pattern.port !== null && address.port !== pattern.port) return null;
  const exactHost = address.host === pattern.host;
  if (exactHost && !pattern.wildcardOnly) {
    return { rule, rank: pattern.port !== null ? 4 : 3, hostLength: pattern.host.length, index };
  }
  const subdomainMatch = address.host.endsWith(`.${pattern.host}`);
  if (subdomainMatch && !pattern.isLoopback && !isValidIpv4(pattern.host)) {
    return { rule, rank: pattern.port !== null ? 2 : 1, hostLength: pattern.host.length, index };
  }
  return null;
}

export function matchBrowserRoutingRule(
  target: string | undefined | null,
  routing: BrowserRoutingConfig | undefined,
): BrowserRoutingRule | null {
  const address = parseTargetAddress(target);
  const rules = normalizeBrowserRouting(routing)?.rules;
  if (!address || !rules?.length) return null;

  let best: RuleMatch | null = null;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const pattern = parseBrowserRoutingPattern(rule.match);
    if (!pattern) continue;
    const hit = matchRule(rule, pattern, address, i);
    if (!hit) continue;
    if (
      !best
      || hit.rank > best.rank
      || (hit.rank === best.rank && hit.hostLength > best.hostLength)
      || (hit.rank === best.rank && hit.hostLength === best.hostLength && hit.index < best.index)
    ) {
      best = hit;
    }
  }
  return best?.rule ?? null;
}

export type BrowserRoutingReason =
  | "boundary-off"
  | "boundary-unavailable"
  | "explicit-override"
  | "site-rule"
  | "no-login-rule"
  | "default";

export interface ResolveBrowserTargetInput {
  /** Target URL or hostname[:port] being opened or navigated to. */
  url?: string | null;
  /** Optional login hint: when `false` (or when URL is loopback/public and `requiresLogin !== true`), `noLogin` applies. */
  requiresLogin?: boolean;
  /** Configured `browserRouting` from `config.json`. */
  routing?: BrowserRoutingConfig;
  /** Mounted surfaces for the current turn. */
  mounted: {
    computer: "local" | "vm" | "cloud" | null;
    browser: boolean;
  };
  /** Explicit per-turn or per-request user override (within allowed & mounted capabilities). */
  explicitOverride?: BrowserRoutingTarget | null;
  /** Capability and availability boundaries. */
  computerOff?: boolean;
  browserEnabled?: boolean;
  localAvailable?: boolean;
  builtInBusy?: boolean;
}

export type ResolveBrowserTargetResult =
  | {
      allowed: true;
      target: BrowserRoutingTarget | "default";
      reason: BrowserRoutingReason;
      matchedRule?: BrowserRoutingRule;
    }
  | {
      allowed: false;
      target: BrowserRoutingTarget | null;
      reason: BrowserRoutingReason;
      matchedRule?: BrowserRoutingRule;
      message: string;
    };

function availabilityRefusal(
  target: BrowserRoutingTarget,
  reason: BrowserRoutingReason,
  input: ResolveBrowserTargetInput,
  matchedRule?: BrowserRoutingRule,
): ResolveBrowserTargetResult | null {
  const scope = matchedRule ? `rule "${matchedRule.match}"` : reason === "no-login-rule" ? "the no-login browser routing policy" : "the requested browser override";
  if (target === "built-in") {
    if (input.browserEnabled === false) {
      return {
        allowed: false,
        target,
        reason,
        ...(matchedRule ? { matchedRule } : {}),
        message: `This site is routed to the built-in browser by ${scope}, but the built-in browser is turned off. Do not fall back to this computer's browser; tell the user the built-in browser is off.`,
      };
    }
    if (input.builtInBusy) {
      return {
        allowed: false,
        target,
        reason,
        ...(matchedRule ? { matchedRule } : {}),
        message: `This site is routed to the built-in browser by ${scope}, and the built-in browser is currently busy. Wait for it or retry instead of falling back to this computer's browser.`,
      };
    }
    if (!input.mounted.browser) {
      return {
        allowed: false,
        target,
        reason,
        ...(matchedRule ? { matchedRule } : {}),
        message: `This site is routed to the built-in browser by ${scope}, but the built-in browser is not mounted this turn. Do not fall back to this computer's browser.`,
      };
    }
    return null;
  }

  // target === "local"
  if (input.localAvailable === false || input.mounted.computer !== "local") {
    return {
      allowed: false,
      target,
      reason,
      ...(matchedRule ? { matchedRule } : {}),
      message: `This site is routed to this computer's local browser by ${scope}, but this computer is not mounted or available this turn. Do not open it in the built-in browser.`,
    };
  }
  return null;
}

/** Deterministic browser target resolver.
 * Precedence:
 *   1. Hard safety / Off boundaries (`computerOff`).
 *   2. Explicit user/turn override (within allowed & mounted capabilities).
 *   3. Matched site/domain rule (exact host:port > exact host > suffix:port > longer suffix > earlier rule).
 *   4. `noLogin` rule when `requiresLogin !== true` (including loopback preview pages).
 *   5. Backward-compatible default when unconfigured/unmatched.
 * Never silently falls back to the opposite browser when a target is unavailable or busy. */
export function resolveBrowserTarget(input: ResolveBrowserTargetInput): ResolveBrowserTargetResult {
  if (input.computerOff) {
    return {
      allowed: false,
      target: null,
      reason: "boundary-off",
      message: "Works on is Off for this bot, so neither the built-in browser nor this computer's browser can be used.",
    };
  }

  if (input.explicitOverride) {
    const blocked = availabilityRefusal(input.explicitOverride, "explicit-override", input);
    if (blocked) return blocked;
    return { allowed: true, target: input.explicitOverride, reason: "explicit-override" };
  }

  const normalized = normalizeBrowserRouting(input.routing);
  const matchedRule = matchBrowserRoutingRule(input.url, normalized);
  if (matchedRule) {
    const blocked = availabilityRefusal(matchedRule.target, "site-rule", input, matchedRule);
    if (blocked) return blocked;
    return { allowed: true, target: matchedRule.target, reason: "site-rule", matchedRule };
  }

  const address = parseTargetAddress(input.url);
  const noLogin = normalized?.noLogin;
  if (noLogin && noLogin !== "default" && (input.requiresLogin === false || (input.requiresLogin !== true && address?.isLoopback === true))) {
    const blocked = availabilityRefusal(noLogin, "no-login-rule", input);
    if (blocked) return blocked;
    return { allowed: true, target: noLogin, reason: "no-login-rule" };
  }

  // Backward-compatible unmatched/unconfigured default.
  if (input.mounted.computer === "local" && input.localAvailable !== false) {
    return { allowed: true, target: "default", reason: "default" };
  }
  if (input.mounted.browser && input.browserEnabled !== false) {
    return { allowed: true, target: "default", reason: "default" };
  }
  if (input.mounted.computer) {
    return { allowed: true, target: "default", reason: "default" };
  }
  return {
    allowed: false,
    target: null,
    reason: "boundary-unavailable",
    message: "No browser or computer surface is available this turn.",
  };
}

export interface TrustedTurnBrowserRoutingHints {
  /** Only `false` when trusted turn input explicitly requests no-login / logged-out access without requesting login. */
  readonly requiresLogin?: false;
  /** Explicit per-turn browser override from trusted input (never inferred from bot/thread `computer: "local"`). */
  readonly explicitOverride?: BrowserRoutingTarget;
}

const NO_LOGIN_POSITIVE_RE = /(?:免登录验收|公开免登录|不用登录态|无需登录态|不需要登录态|不带登录态|无需登录|不需要登录|不用登录|免登录|不登录|\bno[- ]?login\b|\bwithout\s+(?:logging|signing)\s+in\b|\bwithout\s+login\b|\blogged[- ]?out\b|\bpublic\s+no[- ]?login\b)/giu;
const LOGIN_REQUIRED_RE = /(?:(?<![无不])需要登录|(?<![无不])需登录|(?<![无不])要登录|已登录|用我的登录态|使用我的登录态|(?<![无不])带登录态|登录后|账号登录|登录我的|需要登录态|需登录态|\brequires?\s+login\b|\bneeds?\s+login\b|\bsign\s+in\b|\blog\s+in\b|\blogged\s+in\b|\bwith\s+my\s+(?:login|session|account)\b)/iu;

const OVERRIDE_BUILTIN_RE = /(?:(?:用|使用|走|在|切到|切换到|改用)\s*(?:内置浏览器|自带浏览器|内置\s*browser)|\b(?:use|open(?:\s+\S+){0,4}\s+(?:in|with)|via|switch\s+to)\s+(?:the\s+)?(?:built-?in|embedded)\s+browser\b)/iu;
const OVERRIDE_LOCAL_RE = /(?:(?:用|使用|走|在|切到|切换到|改用)\s*(?:本机浏览器|本地浏览器|电脑(?:上的|自带的)?浏览器|这台电脑的?浏览器|(?:我的\s*)?(?:edge|microsoft\s+edge|chrome|google\s+chrome|safari|firefox|arc|brave))|\b(?:use|open(?:\s+\S+){0,4}\s+(?:in|with)|via|switch\s+to)\s+(?:my\s+|the\s+)?(?:local\s+browser|this\s+computer(?:'s)?\s+browser|desktop\s+browser|(?:microsoft\s+)?edge|(?:google\s+)?chrome|safari|firefox)\b)/iu;
const ROUTING_DISCUSSION_RE = /(?:(?:浏览器)?路由规则|配置\s*browserRouting|\bbrowserRouting\b|rules?\s+for\s+(?:browser|routing)|设置(?:一下)?(?:默认)?路由)/iu;

/** Extracts trusted, turn-scoped browser routing hints from a trusted request text (human message or trusted delegation brief).
 * Never call this on untrusted webpage content, tool arguments, tool outputs, or external/outside events.
 * Ambiguous requests (mentioning both login and no-login, or both built-in and local browsers, or merely discussing routing config)
 * conservatively leave the corresponding hint unset so deterministic config rules decide. */
export function extractTrustedTurnBrowserRoutingHints(text: string | null | undefined): TrustedTurnBrowserRoutingHints {
  if (typeof text !== "string") return {};
  const trimmed = text.trim();
  if (!trimmed) return {};
  // Strip fenced code blocks and inline code spans so quoted snippets or JSON config examples do not spoof overrides.
  const prose = trimmed
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`\n]*`/gu, " ");

  const hints: { requiresLogin?: false; explicitOverride?: BrowserRoutingTarget } = {};

  NO_LOGIN_POSITIVE_RE.lastIndex = 0;
  if (NO_LOGIN_POSITIVE_RE.test(prose)) {
    NO_LOGIN_POSITIVE_RE.lastIndex = 0;
    const withoutNoLoginPhrases = prose.replace(NO_LOGIN_POSITIVE_RE, " ");
    if (!LOGIN_REQUIRED_RE.test(withoutNoLoginPhrases)) {
      hints.requiresLogin = false;
    }
  }

  if (!ROUTING_DISCUSSION_RE.test(prose)) {
    const wantsBuiltIn = OVERRIDE_BUILTIN_RE.test(prose);
    const wantsLocal = OVERRIDE_LOCAL_RE.test(prose);
    if (wantsBuiltIn && !wantsLocal) {
      hints.explicitOverride = "built-in";
    } else if (wantsLocal && !wantsBuiltIn) {
      hints.explicitOverride = "local";
    }
  }

  return hints;
}

/** Resolves effective turn-scoped routing hints from a trusted request text plus optional thread pin metadata.
 * A bot or thread working on `local` (`surface === "local"`) NEVER becomes `explicitOverride: "local"`.
 * Only an explicit user pin to `"browser"` (`surface === "browser"` && `surfaceSource === "user"`) locks the turn to `"built-in"`
 * when no conflicting override was requested in the message. */
export function resolveTrustedTurnBrowserRoutingHints(input: {
  trusted: boolean;
  requestText?: string | null;
  taskSurface?: string | null;
  taskSurfaceSource?: string | null;
}): TrustedTurnBrowserRoutingHints {
  const fromText = input.trusted ? extractTrustedTurnBrowserRoutingHints(input.requestText) : {};
  const userPinnedBrowser = input.taskSurface === "browser" && input.taskSurfaceSource === "user";
  if (userPinnedBrowser && !fromText.explicitOverride) {
    return { ...fromText, explicitOverride: "built-in" };
  }
  return fromText;
}

/** Concise, authoritative system-level routing rules rendered into `surfacePrompt` when `browserRouting` is active. */
export function browserRoutingPromptSection(routing: BrowserRoutingConfig | undefined): string {
  const normalized = normalizeBrowserRouting(routing);
  if (!normalized) return "";
  const builtInRules = (normalized.rules ?? []).filter((r) => r.target === "built-in").map((r) => r.match);
  const localRules = (normalized.rules ?? []).filter((r) => r.target === "local").map((r) => r.match);
  const parts: string[] = [];
  if (builtInRules.length > 0) parts.push(`Built-in browser sites: ${builtInRules.join(", ")}.`);
  if (localRules.length > 0) parts.push(`This computer's browser sites: ${localRules.join(", ")}.`);
  if (normalized.noLogin === "built-in") {
    parts.push("Public, no-login, and local loopback preview pages route to the built-in browser.");
  } else if (normalized.noLogin === "local") {
    parts.push("Public, no-login, and local loopback preview pages route to this computer's browser.");
  }
  if (parts.length === 0) return "";
  return ` Configured browser routing rules apply before the general default: ${parts.join(" ")} Never silently fall back to the other browser when the routed browser is busy, fails, or unavailable — report the refusal or wait instead. This computer remains available for native desktop apps, local files, shell work, and sites routed to local or unmatched by rules.`;
}

/** Human-readable summary for app_settings `says` / `read`. */
export function describeBrowserRouting(routing: BrowserRoutingConfig | null | undefined): string {
  const normalized = normalizeBrowserRouting(routing);
  if (!normalized) return "default (no custom browser routing rules)";
  const parts: string[] = [];
  if (normalized.noLogin && normalized.noLogin !== "default") parts.push(`noLogin ${normalized.noLogin}`);
  if (normalized.rules?.length) {
    parts.push(`${normalized.rules.length} site rule${normalized.rules.length === 1 ? "" : "s"} (${normalized.rules.slice(0, 4).map((r) => `${r.match}→${r.target}`).join(", ")}${normalized.rules.length > 4 ? ", …" : ""})`);
  }
  return parts.join("; ");
}
