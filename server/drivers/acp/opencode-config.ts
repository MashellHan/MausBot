import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS } from "../../../shared/model-selection.ts";
import type { ModelCatalog, ModelVariantOption } from "../../contracts.ts";
import { configuredProviderRoute, loopbackOriginTag } from "../../model-provider-routes.ts";
import { labelForModel } from "./opencode-probe.ts";
import { parseVersionTriple, versionAtLeast } from "./version-probe.ts";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function opencodeConfigDir(env: Record<string, string | undefined>): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
}

/** JSON with comments and trailing commas, as OpenCode reads its config. */
export function parseJsonc(text: string): unknown {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let plain = "";
  let inString = false;
  let hasValue = false;
  let lastCommaAt = -1;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (inString) {
      plain += character;
      if (character === "\\") plain += source[++index] ?? "";
      else if (character === '"') { inString = false; hasValue = true; }
      continue;
    }
    if (character === '"') {
      inString = true;
      lastCommaAt = -1;
      plain += character;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1;
      if (index < source.length) plain += source[index]!;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      index += 2;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "*" && source[index + 1] === "/") { index += 1; closed = true; break; }
        index += 1;
      }
      if (!closed) return undefined;
      plain += " ";
      continue;
    }
    if (/\s/.test(character)) {
      plain += character;
      continue;
    }
    if (character === ",") {
      lastCommaAt = hasValue ? plain.length : -1;
      plain += character;
      hasValue = false;
      continue;
    }
    if (character === "}" || character === "]") {
      if (lastCommaAt !== -1) plain = plain.slice(0, lastCommaAt) + plain.slice(lastCommaAt + 1);
      lastCommaAt = -1;
      plain += character;
      hasValue = true;
      continue;
    }
    lastCommaAt = -1;
    plain += character;
    hasValue = character !== "{" && character !== "[" && character !== ":";
  }
  try {
    return JSON.parse(plain);
  } catch {
    return undefined;
  }
}

export interface OpenCodeConfiguredModel {
  contextWindow?: number;
  variants?: ModelVariantOption[];
}

export interface OpenCodeConfiguredProvider {
  name?: string;
  baseUrl?: string;
  models: Map<string, OpenCodeConfiguredModel>;
}

function extractVariants(modelCfg: Record<string, unknown>): ModelVariantOption[] | undefined {
  const reasoning = record(record(modelCfg.capabilities).reasoning);
  if (Array.isArray(reasoning.effort)) {
    const efforts = [...new Set(
      reasoning.effort
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim()),
    )];
    if (efforts.length) return efforts.map((id) => ({ id, label: labelForModel(id) }));
  }
  if (modelCfg.variants && typeof modelCfg.variants === "object" && !Array.isArray(modelCfg.variants)) {
    const ids = Object.entries(modelCfg.variants as Record<string, unknown>)
      .filter(([, settings]) => (
        settings && typeof settings === "object" && !Array.isArray(settings)
        && (settings as Record<string, unknown>).disabled !== true
      ))
      .map(([id]) => id);
    if (ids.length) return ids.map((id) => ({ id, label: labelForModel(id) }));
  }
  return undefined;
}

function mergeProviderBucket(
  result: Map<string, OpenCodeConfiguredProvider>,
  bucket: unknown,
  urlContainerKey: "options" | "settings",
): void {
  for (const [providerId, rawProvider] of Object.entries(record(bucket))) {
    if (!providerId || FORBIDDEN_KEYS.has(providerId)) continue;
    if (!rawProvider || typeof rawProvider !== "object" || Array.isArray(rawProvider)) continue;
    const cfg = rawProvider as Record<string, unknown>;
    let entry = result.get(providerId);
    if (!entry) {
      entry = { models: new Map() };
      result.set(providerId, entry);
    }
    if (typeof cfg.name === "string" && cfg.name.trim()) entry.name = cfg.name.trim();
    const urlContainer = record(cfg[urlContainerKey]);
    if (typeof urlContainer.baseURL === "string" && urlContainer.baseURL.trim()) {
      entry.baseUrl = urlContainer.baseURL.trim();
    }
    for (const [modelId, rawModel] of Object.entries(record(cfg.models))) {
      if (!modelId || FORBIDDEN_KEYS.has(modelId)) continue;
      if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
      const modelCfg = rawModel as Record<string, unknown>;
      const existing = entry.models.get(modelId) ?? {};
      const limit = record(modelCfg.limit);
      if (typeof limit.context === "number" && Number.isFinite(limit.context) && limit.context > 0) {
        const floored = Math.floor(limit.context);
        if (floored > 0) existing.contextWindow = floored;
      }
      const variants = extractVariants(modelCfg);
      if (variants?.length) existing.variants = variants;
      if (existing.contextWindow !== undefined || existing.variants?.length) {
        entry.models.set(modelId, existing);
      }
    }
  }
}

function forEachOpenCodeConfigText(
  env: Record<string, string | undefined>,
  apply: (raw: string | undefined) => void,
): void {
  const globalDir = opencodeConfigDir(env);
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) {
    apply(readText(join(globalDir, name)));
  }
  if (env.OPENCODE_CONFIG?.trim()) apply(readText(env.OPENCODE_CONFIG));
  const home = env.HOME || env.USERPROFILE || homedir();
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    apply(readText(join(home, ".opencode", name)));
  }
  if (env.OPENCODE_CONFIG_DIR?.trim()) {
    for (const name of ["opencode.json", "opencode.jsonc"]) {
      apply(readText(join(env.OPENCODE_CONFIG_DIR, name)));
    }
  }
  apply(env.OPENCODE_CONFIG_CONTENT);
}

export function readOpenCodeConfiguredProviders(
  env: Record<string, string | undefined>,
): Map<string, OpenCodeConfiguredProvider> {
  const result = new Map<string, OpenCodeConfiguredProvider>();
  forEachOpenCodeConfigText(env, (raw) => {
    if (!raw?.trim()) return;
    const parsed = record(parseJsonc(raw));
    mergeProviderBucket(result, parsed.provider, "options");
    mergeProviderBucket(result, parsed.providers, "settings");
  });
  return result;
}

export function readOpenCodeConfiguredMcpNames(
  env: Record<string, string | undefined>,
): Set<string> {
  const names = new Set<string>();
  forEachOpenCodeConfigText(env, (raw) => {
    if (!raw?.trim()) return;
    const parsed = record(parseJsonc(raw));
    for (const name of Object.keys(record(parsed.mcp))) {
      if (name && !FORBIDDEN_KEYS.has(name)) names.add(name);
    }
  });
  return names;
}

export function enrichOpenCodeCatalog(
  catalog: ModelCatalog,
  env: Record<string, string | undefined>,
): ModelCatalog {
  if (!catalog.options.length) return catalog;
  const providers = readOpenCodeConfiguredProviders(env);
  if (!providers.size) return catalog;
  let changed = false;
  const options = catalog.options.map((option) => {
    const separator = option.id.indexOf("/");
    if (separator <= 0 || separator >= option.id.length - 1) return option;
    const provider = option.id.slice(0, separator);
    const model = option.id.slice(separator + 1);
    const cfg = providers.get(provider);
    if (!cfg) return option;
    const modelCfg = cfg.models.get(model);
    const providerRoute = option.providerRoute
      ?? (cfg.baseUrl || cfg.name ? configuredProviderRoute(provider, cfg.name, cfg.baseUrl) : undefined);
    const loopbackOrigin = option.loopbackOrigin
      ?? (!option.providerRoute && cfg.baseUrl ? loopbackOriginTag(cfg.baseUrl) : undefined);
    const contextWindow = option.contextWindow ?? modelCfg?.contextWindow;
    const variants = option.variants?.length
      ? option.variants
      : modelCfg?.variants?.length ? modelCfg.variants : undefined;
    if (
      providerRoute === option.providerRoute
      && loopbackOrigin === option.loopbackOrigin
      && contextWindow === option.contextWindow
      && variants === option.variants
    ) {
      return option;
    }
    changed = true;
    return {
      ...option,
      ...(providerRoute ? { providerRoute } : {}),
      ...(loopbackOrigin ? { loopbackOrigin } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(variants ? { variants } : {}),
    };
  });
  return changed ? { ...catalog, options } : catalog;
}

/** Merges a per-model context limit into OPENCODE_CONFIG_CONTENT for both v2 (`providers`) and v1 (`provider`) schemas. */
export function applyOpenCodeContextWindow(
  env: Record<string, string | undefined>,
  model: string | undefined,
  contextWindowTokens: number | undefined,
): void {
  if (
    contextWindowTokens === undefined
    || !Number.isSafeInteger(contextWindowTokens)
    || contextWindowTokens < MIN_CONTEXT_WINDOW_TOKENS
    || contextWindowTokens > MAX_CONTEXT_WINDOW_TOKENS
    || typeof model !== "string"
  ) return;
  const separator = model.indexOf("/");
  if (separator <= 0 || separator >= model.length - 1) return;
  const provider = model.slice(0, separator);
  const modelId = model.slice(separator + 1);
  if (FORBIDDEN_KEYS.has(provider) || FORBIDDEN_KEYS.has(modelId)) return;

  let config: Record<string, unknown> = {};
  if (env.OPENCODE_CONFIG_CONTENT?.trim()) {
    const parsed = parseJsonc(env.OPENCODE_CONFIG_CONTENT);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    config = parsed as Record<string, unknown>;
  }

  const mergeBucket = (bucket: unknown): Record<string, unknown> => {
    const all = { ...record(bucket) };
    const existingProvider = Object.hasOwn(all, provider) ? record(all[provider]) : {};
    const existingModels = { ...record(existingProvider.models) };
    const existingModel = Object.hasOwn(existingModels, modelId) ? record(existingModels[modelId]) : {};
    const existingLimit = record(existingModel.limit);
    existingModels[modelId] = {
      ...existingModel,
      limit: { ...existingLimit, context: contextWindowTokens },
    };
    all[provider] = { ...existingProvider, models: existingModels };
    return all;
  };

  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    ...config,
    providers: mergeBucket(config.providers),
    provider: mergeBucket(config.provider),
  });
}

export function isOpenCodeV2OrNewer(version: string | null | undefined): boolean {
  const parsed = version ? parseVersionTriple(version) : null;
  return parsed !== null && parsed[0] >= 2;
}

/** From 2.3.0 OpenCode's own subagents always run in the background; before it, their result comes back in the turn. */
export function openCodeSubagentsRunInBackground(version: string | null | undefined): boolean {
  const parsed = version ? parseVersionTriple(version) : null;
  return parsed !== null && versionAtLeast(parsed, [2, 3, 0]);
}

export function parseOpenCodeConfigContent(raw: string | undefined): Record<string, unknown> | null {
  if (!raw?.trim()) return {};
  const parsed = parseJsonc(raw);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** OpenCode 2.7.0 starts MCP servers declared in user and project configs even on `models`, `auth list`, `api` and
 * `acp` `session/new { mcpServers: [] }` probes; disable every configured MCP and project config for non-turn probes. */
export function disableOpenCodeMcpServers(env: Record<string, string | undefined>): void {
  env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  const names = readOpenCodeConfiguredMcpNames(env);
  if (!names.size) return;
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  const mcp: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(record(config.mcp))) {
    if (!name || FORBIDDEN_KEYS.has(name)) continue;
    mcp[name] = entry;
  }
  for (const name of names) {
    const existing = Object.hasOwn(mcp, name) ? record(mcp[name]) : {};
    mcp[name] = { ...existing, enabled: false };
  }
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, mcp });
}

export function disableOpenCodeMcpServersForMemoryTurn(env: Record<string, string | undefined>, threadId: string): void {
  if (threadId.startsWith("memory-text-")) disableOpenCodeMcpServers(env);
}

/** OpenCode 2.6.4 turns on built-in `automation` tools, `/automation` and its scheduler lease unless `automations` is
 * false in OPENCODE_CONFIG_CONTENT; 2.0.14 ignores unknown keys, while 1.x rejects them. */
export function disableOpenCodeAutomations(env: Record<string, string | undefined>): void {
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...config, automations: false });
}

const SUBAGENT_DENY_RULE = { action: "subagent", resource: "*", effect: "deny" } as const;
const SUBAGENT_DENY_POLICY = { action: "tool.use", resource: "subagent:*", effect: "deny" } as const;

/** `list` with `entry` once, at its end: in one config text OpenCode's last matching entry wins. */
const endingWith = (list: unknown, entry: object): unknown[] =>
  [...(Array.isArray(list) ? list : []).filter((other) => !isDeepStrictEqual(other, entry)), entry];

/** For the turns of OpenCode 2.3.0 and newer, whose own subagents always run in the background and report through a turn
 * nobody prompted: the driver ends and discards such a turn (opencode-background.ts), so the report never reaches the
 * chat. Older versions keep them: there the result comes back in the turn. The permission rule takes the tool off the
 * model's list, also where a policy in the person's own files allows it (for policies the file read first wins, and this
 * text is read last). The policy refuses the call where an agent of theirs allows the tool, and both hold under Full
 * access and a saved approval. Bots have MausBot's threads for side work. */
export function disableOpenCodeSubagents(env: Record<string, string | undefined>): void {
  const config = parseOpenCodeConfigContent(env.OPENCODE_CONFIG_CONTENT);
  if (!config) return;
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    ...config,
    permissions: endingWith(config.permissions, SUBAGENT_DENY_RULE),
    policies: endingWith(config.policies, SUBAGENT_DENY_POLICY),
  });
}
